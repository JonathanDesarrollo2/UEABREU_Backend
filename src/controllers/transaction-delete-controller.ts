// src/controllers/transaction-delete-controller.ts
import { Request, Response } from 'express';
import sequelize from '../database/config';
import Transaction from '../database/models/transaction';
import Student from '../database/models/student';
import UserLogin from '../database/models/userlogin';
import AuditLog from '../database/models/auditLog';
import { ErrorLog } from '../utility/ErrorLog';
import { getErrorLocation } from '../utility/callerinfo';
import { Op, Transaction as SequelizeTransaction } from 'sequelize';
import FeeItem, { isMigrationMarker } from '../database/models/feeItem';
import PaymentAllocation from '../database/models/paymentAllocation';

const cents = (value: number) => Math.round(Number(value) * 100);
const itemStatus = (amount: number, paid: number) =>
  paid > amount ? 'credit' : paid === amount ? 'paid' : paid > 0 ? 'partial' : 'pending';

class ItemSyncError extends Error {}

async function syncItemsForDeletion(
  student: Student,
  deleted: Transaction,
  reverseUSD: number,
  adminId: string,
  dbTransaction: SequelizeTransaction
): Promise<void> {
  const items = await FeeItem.findAll({
    where: { studentId: student.id, status: { [Op.ne]: 'cancelled' } },
    order: [['id', 'ASC']],
    transaction: dbTransaction,
    lock: dbTransaction.LOCK.UPDATE,
  });
  const legacy = items.find(isMigrationMarker);
  if (!legacy) return;
  const before = items.reduce((sum, item) => sum + cents(Number(item.paidUSD)) - cents(Number(item.amountUSD)), 0);
  if (before !== cents(Number(student.balance))) throw new ItemSyncError('Los ítems no coinciden con el saldo; requiere revisión');
  if (deleted.status !== 'completed') throw new ItemSyncError('No se puede sincronizar una transacción que no está completada');

  const allocations = await PaymentAllocation.findAll({
    where: { studentId: student.id },
    order: [['id', 'ASC']],
    transaction: dbTransaction,
    lock: dbTransaction.LOCK.UPDATE,
  });
  const recalculate = async (item: FeeItem) => {
    const records = await PaymentAllocation.findAll({ where: { feeItemId: item.id }, transaction: dbTransaction });
    const paidCents = records.reduce((sum, allocation) => sum + cents(Number(allocation.amountUSD)), 0);
    await item.update({
      paidUSD: paidCents / 100,
      status: itemStatus(cents(Number(item.amountUSD)), paidCents),
    }, { transaction: dbTransaction });
  };
  const metadata = (allocation: PaymentAllocation): Record<string, unknown> => allocation.metadata || {};

  if (deleted.type === 'deposit' || deleted.type === 'payment') {
    const related = allocations.filter(allocation => allocation.depositTransactionId === deleted.id);
    const totalRelated = await PaymentAllocation.count({ where: { depositTransactionId: deleted.id }, transaction: dbTransaction });
    if (related.length !== totalRelated) throw new ItemSyncError('El pago tiene asignaciones de varios estudiantes; requiere revisión manual');
    const allocated = related.reduce((sum, allocation) => sum + cents(Number(allocation.amountUSD)), 0);
    if (allocated !== cents(Number(deleted.amountUSD))) {
      throw new ItemSyncError('El pago no tiene asignaciones trazables completas; requiere revisión manual');
    }
    const affectedIds = new Set(related.map(allocation => allocation.feeItemId));
    for (const id of affectedIds) {
      const item = items.find(row => row.id === id);
      if (!item) throw new ItemSyncError('El pago tiene asignaciones a ítems inexistentes o cancelados');
      const recorded = allocations.filter(allocation => allocation.feeItemId === id)
        .reduce((sum, allocation) => sum + cents(Number(allocation.amountUSD)), 0);
      if (recorded !== cents(Number(item.paidUSD))) throw new ItemSyncError('Las asignaciones del ítem no concilian');
    }
    await PaymentAllocation.destroy({ where: { depositTransactionId: deleted.id }, transaction: dbTransaction });
    for (const id of affectedIds) await recalculate(items.find(item => item.id === id)!);
  } else if (deleted.type === 'fee') {
    const linked = items.filter(item => item.sourceTransactionId === deleted.id ||
      (Array.isArray(item.metadata?.sourceTransactionIds) && item.metadata.sourceTransactionIds.includes(deleted.id)) ||
      item.metadata?.lastProntoPagoRecargoTransactionId === deleted.id);
    if (linked.length !== 1) throw new ItemSyncError('No se encontró un único ítem vinculado al cargo');
    const item = linked[0];
    if (item.metadata?.lastProntoPagoReversalTransactionId === deleted.id) {
      throw new ItemSyncError('El recargo tiene una reversión; requiere revisión manual');
    }
    const newAmount = cents(Number(item.amountUSD)) - cents(Number(deleted.amountUSD));
    if (newAmount < 0) throw new ItemSyncError('El importe del cargo excede el monto del ítem');
    const sourceIds = Array.isArray(item.metadata?.sourceTransactionIds)
      ? item.metadata.sourceTransactionIds.filter((id: unknown) => id !== deleted.id) : [];
    await item.update({
      amountUSD: newAmount / 100,
      status: newAmount === 0 && cents(Number(item.paidUSD)) === 0 && item.category !== 'MENSUALIDAD'
        ? 'cancelled' : itemStatus(newAmount, cents(Number(item.paidUSD))),
      sourceTransactionId: item.sourceTransactionId === deleted.id ? null : item.sourceTransactionId,
      metadata: { ...item.metadata, sourceTransactionIds: sourceIds },
    }, { transaction: dbTransaction });
  } else if (deleted.type === 'withdrawal') {
    const related = allocations.filter(allocation => metadata(allocation).withdrawalTransactionId === deleted.id);
    const debts = items.filter(item => item.category === 'RETIRO' && item.sourceTransactionId === deleted.id);
    const represented = -related.reduce((sum, allocation) => sum + cents(Number(allocation.amountUSD)), 0) +
      debts.reduce((sum, item) => sum + cents(Number(item.amountUSD)), 0);
    if (represented !== cents(Number(deleted.amountUSD))) throw new ItemSyncError('El retiro no tiene ítems trazables completos');
    const affectedIds = new Set(related.map(allocation => allocation.feeItemId));
    if (related.length) {
      await PaymentAllocation.destroy({ where: { id: { [Op.in]: related.map(allocation => allocation.id) } }, transaction: dbTransaction });
      for (const id of affectedIds) {
        const item = items.find(row => row.id === id);
        if (!item) throw new ItemSyncError('El retiro tiene asignaciones a ítems inexistentes');
        await recalculate(item);
      }
    }
    for (const debt of debts) {
      const paid = cents(Number(debt.paidUSD));
      if (paid < 0) throw new ItemSyncError('El ítem del retiro tiene pagos negativos');
      if (paid > 0) {
        await PaymentAllocation.bulkCreate([
          { studentId: student.id, feeItemId: debt.id, amountUSD: -paid / 100, createdBy: adminId, metadata: { deletedWithdrawalId: deleted.id } },
          { studentId: student.id, feeItemId: legacy.id, amountUSD: paid / 100, createdBy: adminId, metadata: { deletedWithdrawalId: deleted.id } },
        ], { transaction: dbTransaction });
        await recalculate(legacy);
      }
      await debt.update({ paidUSD: 0, status: 'cancelled' }, { transaction: dbTransaction });
    }
  } else if (deleted.type === 'adjustment') {
    const match = String(deleted.description || '').match(/^Reversión recargo pronto pago (Enero|Febrero|Marzo|Abril|Mayo|Junio|Julio|Agosto|Septiembre|Octubre|Noviembre|Diciembre) (\d{4})$/);
    if (!match) throw new ItemSyncError('El ajuste no tiene un ítem vinculado identificable');
    const months = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
    const period = Number(match[2]) < 2027 ? 'LEGACY_MENSUALIDAD' : `${match[2]}-${String(months.indexOf(match[1]) + 1).padStart(2, '0')}`;
    const item = items.find(row => row.category === 'MENSUALIDAD' && row.periodKey === period);
    if (!item) throw new ItemSyncError('No existe la mensualidad del ajuste');
    const amount = cents(Number(item.amountUSD)) + cents(Number(deleted.amountUSD));
    await item.update({
      amountUSD: amount / 100,
      status: itemStatus(amount, cents(Number(item.paidUSD))),
      metadata: {
        ...item.metadata,
        ...(item.metadata?.lastProntoPagoReversalTransactionId === deleted.metadata?.revertedTransactionId
          ? { lastProntoPagoReversalTransactionId: null } : {}),
      },
    }, { transaction: dbTransaction });
  } else {
    throw new ItemSyncError('Tipo de transacción sin sincronización de ítems');
  }

  const updated = await FeeItem.findAll({ where: { studentId: student.id, status: { [Op.ne]: 'cancelled' } }, transaction: dbTransaction });
  const after = updated.reduce((sum, item) => sum + cents(Number(item.paidUSD)) - cents(Number(item.amountUSD)), 0);
  if (after !== before + cents(reverseUSD)) throw new ItemSyncError('La eliminación no concilia con el saldo; operación cancelada');
}

export class TransactionDeleteController {
  /**
   * Elimina una transacción (pago/mensualidad/inscripción/etc.) y revierte
   * el saldo del estudiante. Solo el usuario con `nivel === 2` (administrador
   * principal) puede ejecutarlo, y debe confirmar con SU contraseña.
   *
   * Nota de roles:
   *   - nivel 1 = representante
   *   - nivel 2 = administrador principal  ← único autorizado a eliminar
   */
  static deleteTransaction = async (req: Request, res: Response) => {
    const t = await sequelize.transaction();
    try {
      const { transactionId } = req.params;
      const { password } = req.body;
      const adminId = req.tokenData?.id;

      // 1. Admin autenticado
      if (!adminId) {
        await t.rollback();
        return res.status(401).json({ result: false, content: [], error: ['No autenticado'] });
      }

      const admin = await UserLogin.findByPk(adminId, { transaction: t });
      if (!admin) {
        await t.rollback();
        return res.status(404).json({ result: false, content: [], error: ['Usuario no encontrado'] });
      }

      // 2. SOLO admin de nivel 2 (administrador principal)
      if (admin.nivel !== 2) {
        await t.rollback();
        return res.status(403).json({
          result: false,
          content: [],
          error: ['Solo el administrador principal (nivel 2) puede eliminar pagos'],
        });
      }

      // 3. Contraseña requerida
      if (!password || typeof password !== 'string' || password.length < 4) {
        await t.rollback();
        return res.status(400).json({ result: false, content: [], error: ['Contraseña requerida'] });
      }

      const passwordOk = await admin.comparePassword(password);
      if (!passwordOk) {
        await t.rollback();
        return res.status(403).json({ result: false, content: [], error: ['Contraseña incorrecta'] });
      }

      // 4. Buscar la transacción
      const transaction = await Transaction.findByPk(transactionId, { transaction: t, lock: t.LOCK.UPDATE });
      if (!transaction) {
        await t.rollback();
        return res.status(404).json({ result: false, content: [], error: ['Transacción no encontrada'] });
      }

      // 5. Calcular reversión de saldo según el tipo de transacción
      const amtUSD = Number(transaction.amountUSD) || 0;
      let reverseUSD = 0;
      switch (transaction.type) {
        case 'fee':
        case 'withdrawal':
          // Estas reducían el saldo → al eliminar se devuelve
          reverseUSD = amtUSD;
          break;
        case 'deposit':
        case 'payment':
          // Estas aumentaban el saldo → al eliminar se quita
          reverseUSD = -amtUSD;
          break;
        case 'adjustment':
          // Los ajustes actuales son descuentos (suman al saldo) → al eliminar se quita
          reverseUSD = -amtUSD;
          break;
        default:
          await t.rollback();
          return res.status(400).json({
            result: false,
            content: [],
            error: [`Tipo de transacción no soportado para eliminación: ${transaction.type}`],
          });
      }

      // 6. Actualizar saldo del estudiante (si aplica)
      let newBalance: number | null = null;
      let studentUpdated = false;
      if (transaction.studentId) {
        const student = await Student.findByPk(transaction.studentId, { transaction: t, lock: t.LOCK.UPDATE });
        if (student) {
          const currentBalance = Number(student.balance) || 0;
          await syncItemsForDeletion(student, transaction, reverseUSD, adminId, t);
          newBalance = Math.round((currentBalance + reverseUSD) * 100) / 100;
          await student.update({ balance: newBalance }, { transaction: t });
          studentUpdated = true;
        }
      } else {
        const [allocations, linkedItems] = await Promise.all([
          PaymentAllocation.count({ where: { depositTransactionId: transaction.id }, transaction: t }),
          FeeItem.count({ where: { sourceTransactionId: transaction.id }, transaction: t }),
        ]);
        if (allocations || linkedItems) {
          throw new ItemSyncError('La transacción afecta a varios estudiantes; requiere revisión manual');
        }
      }

      // 7. Snapshot para el audit log (antes de borrar)
      const snapshot = {
        id: transaction.id,
        type: transaction.type,
        amount: transaction.amount,
        amountUSD: transaction.amountUSD,
        bcvRate: transaction.bcvRate,
        description: transaction.description,
        reference: transaction.reference,
        studentId: transaction.studentId,
        representativeId: transaction.representativeId,
        createdAt: transaction.createdAt,
      };

      // 8. Eliminar la transacción físicamente
      await transaction.destroy({ transaction: t });

      // 9. Registrar auditoría
      await AuditLog.create(
        {
          userId: admin.id,
          action: 'DELETE_TRANSACTION',
          details: {
            deletedTransaction: snapshot,
            reverseUSD,
            newStudentBalance: newBalance,
            studentUpdated,
            deletedBy: {
              id: admin.id,
              userlogin: admin.userlogin,
              username: admin.username,
              nivel: admin.nivel,
            },
            timestamp: new Date().toISOString(),
          },
        },
        { transaction: t }
      );

      await t.commit();

      return res.json({
        result: true,
        content: {
          deletedId: snapshot.id,
          description: snapshot.description,
          reverseUSD,
          newBalance,
        },
        error: [],
      });
    } catch (error: any) {
      await t.rollback();
      ErrorLog.createErrorLog(
        error,
        'TransactionDeleteController',
        getErrorLocation('deleteTransaction')
      );
      return res.status(error instanceof ItemSyncError ? 409 : 500).json({ result: false, content: [], error: [error.message] });
    }
  };
}