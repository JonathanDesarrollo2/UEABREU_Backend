import { Request, Response } from 'express';
import { Op, Transaction as SequelizeTransaction } from 'sequelize';
import sequelize from '../database/config';
import UserLogin from '../database/models/userlogin';
import Student from '../database/models/student';
import Transaction, { TransactionType, TransactionStatus } from '../database/models/transaction';
import FeeItem, { isMigrationMarker } from '../database/models/feeItem';
import PaymentAllocation from '../database/models/paymentAllocation';
import AuditLog from '../database/models/auditLog';
import { ErrorLog } from '../utility/ErrorLog';
import { getErrorLocation } from '../utility/callerinfo';

const MONTHS = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
  'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
const MONTHLY = /^Mensualidad (Enero|Febrero|Marzo|Abril|Mayo|Junio|Julio|Agosto|Septiembre|Octubre|Noviembre|Diciembre) (\d{4})$/;
const SURCHARGE = /^Recargo por pronto pago vencido (Enero|Febrero|Marzo|Abril|Mayo|Junio|Julio|Agosto|Septiembre|Octubre|Noviembre|Diciembre) (\d{4})$/;
const REVERSAL = /^Reversión recargo pronto pago (Enero|Febrero|Marzo|Abril|Mayo|Junio|Julio|Agosto|Septiembre|Octubre|Noviembre|Diciembre) (\d{4})$/;

interface PlannedItem {
  periodKey: string;
  category: string;
  description: string;
  amountCents: number;
  paidCents: number;
  sourceIds: string[];
}

interface MigrationPlan {
  studentId: string;
  fullName: string | undefined;
  balanceCents: number;
  items: PlannedItem[];
  differenceCents: number;
  error?: string;
}

function itemKey(item: Pick<PlannedItem, 'periodKey' | 'category' | 'description'>): string {
  return JSON.stringify([item.periodKey, item.category, item.description]);
}

function monthlyPeriod(match: RegExpMatchArray): string {
  const year = Number(match[2]);
  return year < 2027 ? 'LEGACY_MENSUALIDAD' : `${year}-${String(MONTHS.indexOf(match[1]) + 1).padStart(2, '0')}`;
}

function planMigration(student: Student, transactions: Transaction[]): MigrationPlan {
  const balance = Number(student.balance);
  const plan: MigrationPlan = {
    studentId: student.id!,
    fullName: student.fullName,
    balanceCents: Math.round(balance * 100),
    items: [],
    differenceCents: 0,
  };
  if (!student.representativeId || !Number.isFinite(balance)) {
    plan.error = 'Estudiante sin representante o saldo válido';
    return plan;
  }
  const grouped = new Map<string, PlannedItem>();
  const legacy: PlannedItem = {
    periodKey: 'LEGACY_MENSUALIDAD', category: 'MENSUALIDAD', description: 'Mensualidad',
    amountCents: 0, paidCents: 0, sourceIds: [],
  };
  grouped.set(itemKey(legacy), legacy);
  const monthlyForPeriod = (periodKey: string, match: RegExpMatchArray): PlannedItem => {
    if (periodKey === 'LEGACY_MENSUALIDAD') return legacy;
    const candidate: PlannedItem = {
      periodKey, category: 'MENSUALIDAD', description: `Mensualidad ${match[1]} ${match[2]}`,
      amountCents: 0, paidCents: 0, sourceIds: [],
    };
    const key = itemKey(candidate);
    if (!grouped.has(key)) grouped.set(key, candidate);
    return grouped.get(key)!;
  };
  const reversals: Array<{ periodKey: string; match: RegExpMatchArray; amountCents: number }> = [];
  const surchargesByMonth = new Map<string, number>();
  const reversedByMonth = new Map<string, number>();
  for (const tx of transactions) {
    const description = String(tx.description || '');
    const amount = Number(tx.amountUSD);
    if (!Number.isFinite(amount) || amount < 0 || !tx.id) {
      plan.error = 'Transacción histórica con monto o identificador inválido';
      return plan;
    }
    const amountCents = Math.round(amount * 100);
    if (tx.type === TransactionType.ADJUSTMENT) {
      const match = description.match(REVERSAL);
      if (match) reversals.push({ periodKey: monthlyPeriod(match), match, amountCents });
      continue;
    }
    const monthlyMatch = description.match(MONTHLY);
    const surchargeMatch = description.match(SURCHARGE);
    if ((monthlyMatch && description !== 'Mensualidad Agosto 2027') || surchargeMatch) {
      const match = (monthlyMatch || surchargeMatch)!;
      const item = monthlyForPeriod(monthlyPeriod(match), match);
      item.amountCents += amountCents;
      item.sourceIds.push(tx.id);
      if (surchargeMatch) {
        const key = `${surchargeMatch[2]}-${surchargeMatch[1]}`;
        surchargesByMonth.set(key, (surchargesByMonth.get(key) || 0) + amountCents);
      }
      continue;
    }
    if ((description.startsWith('Mensualidad ') && !description.includes('Agosto 2027')) ||
        description.startsWith('Recargo por pronto pago vencido ')) {
      plan.error = `No se puede identificar el período del cargo: ${description}`;
      return plan;
    }
    if (!description || description.length > 255) {
      plan.error = 'Concepto histórico vacío o mayor de 255 caracteres';
      return plan;
    }
    let periodKey = 'OTRO';
    let category = 'OTRO';
    if (description.includes('Agosto 2027')) {
      periodKey = 'AGOSTO_2027_50';
      category = 'AGOSTO_2027';
    } else if (description.includes('Inscripción año escolar')) {
      periodKey = 'INSCRIPCION_2026_2027';
      category = 'INSCRIPCION';
    } else if (description.includes('Gasto administrativo')) {
      periodKey = 'ADMIN_2026_2027';
      category = 'ADMINISTRATIVO';
    }
    const candidate: PlannedItem = { periodKey, category, description, amountCents: 0, paidCents: 0, sourceIds: [] };
    const key = itemKey(candidate);
    if (!grouped.has(key)) grouped.set(key, candidate);
    const item = grouped.get(key)!;
    item.amountCents += amountCents;
    item.sourceIds.push(tx.id);
  }
  for (const reversal of reversals) {
    const key = `${reversal.match[2]}-${reversal.match[1]}`;
    const reversed = (reversedByMonth.get(key) || 0) + reversal.amountCents;
    if (reversed > (surchargesByMonth.get(key) || 0)) {
      plan.error = 'Reversión de pronto pago sin recargo suficiente para el período';
      return plan;
    }
    reversedByMonth.set(key, reversed);
    const item = monthlyForPeriod(reversal.periodKey, reversal.match);
    item.amountCents -= reversal.amountCents;
    if (item.amountCents < 0) {
      plan.error = 'Reversión de pronto pago sin cargo suficiente para el período';
      return plan;
    }
  }
  const monthly = Array.from(grouped.values())
    .filter(item => item.category === 'MENSUALIDAD')
    .sort((a, b) => a.periodKey === 'LEGACY_MENSUALIDAD' ? -1 : b.periodKey === 'LEGACY_MENSUALIDAD' ? 1 : a.periodKey.localeCompare(b.periodKey));
  const other = Array.from(grouped.values()).filter(item => item.category !== 'MENSUALIDAD');
  const charges = [...monthly, ...other].reduce((sum, item) => sum + item.amountCents, 0);
  let available = charges + plan.balanceCents;
  if (available < 0) {
    plan.error = 'El pago consolidado sería negativo; requiere revisión manual';
    return plan;
  }
  for (const item of monthly) {
    item.paidCents = Math.min(available, item.amountCents);
    available -= item.paidCents;
  }
  monthly[monthly.length - 1].paidCents += available;
  plan.items = [...monthly, ...other];
  plan.differenceCents = plan.items.reduce((sum, item) => sum + item.amountCents - item.paidCents, 0) + plan.balanceCents;
  return plan;
}

function serializePlan(plan: MigrationPlan) {
  return {
    studentId: plan.studentId,
    fullName: plan.fullName,
    currentBalanceUSD: plan.balanceCents / 100,
    items: plan.items.map(item => ({
      periodKey: item.periodKey,
      category: item.category,
      description: item.description,
      amountUSD: item.amountCents / 100,
      paidUSD: item.paidCents / 100,
      remainingUSD: (item.amountCents - item.paidCents) / 100,
      affectsProntoPago: item.category === 'MENSUALIDAD',
    })),
    differenceUSD: plan.differenceCents / 100,
    consistent: !plan.error && plan.differenceCents === 0,
    error: plan.error || null,
  };
}

async function loadPlan(student: Student, transaction?: SequelizeTransaction): Promise<MigrationPlan> {
  const transactions = await Transaction.findAll({
    where: {
      studentId: student.id,
      type: { [Op.in]: [TransactionType.FEE, TransactionType.ADJUSTMENT] },
      status: TransactionStatus.COMPLETED,
    },
    order: [['createdAt', 'ASC'], ['id', 'ASC']],
    transaction,
  });
  return planMigration(student, transactions);
}

export class AdminFeeItemsMigrationController {
  static migrateLegacyItems = async (req: Request, res: Response) => {
    const adminId = req.tokenData?.id;
    const { mode, password, studentIds } = req.body || {};
    if (!adminId) return res.status(401).json({ result: false, content: [], error: ['No autenticado'] });
    if (mode !== 'preview' && mode !== 'apply') return res.status(400).json({ result: false, content: [], error: ['mode debe ser "preview" o "apply"'] });
    if (typeof password !== 'string' || password.length < 4) return res.status(400).json({ result: false, content: [], error: ['Contraseña requerida'] });
    if (studentIds !== undefined && (!Array.isArray(studentIds) || studentIds.length === 0 || studentIds.some((id: unknown) => typeof id !== 'string'))) {
      return res.status(400).json({ result: false, content: [], error: ['studentIds debe ser un array no vacío de strings'] });
    }

    try {
      const admin = await UserLogin.findByPk(adminId);
      if (!admin) return res.status(404).json({ result: false, content: [], error: ['Usuario no encontrado'] });
      if (admin.nivel !== 2) return res.status(403).json({ result: false, content: [], error: ['Solo el administrador nivel 2 puede ejecutar la migración'] });
      if (!await admin.comparePassword(password)) return res.status(403).json({ result: false, content: [], error: ['Contraseña incorrecta'] });
      const where = studentIds && studentIds.length ? { id: { [Op.in]: studentIds } } : {};
      const students = await Student.findAll({ where, order: [['id', 'ASC']] });
      if (mode === 'preview') {
        const preview = [];
        for (const student of students) preview.push(serializePlan(await loadPlan(student)));
        return res.json({ result: true, content: { mode, totalStudents: preview.length, students: preview }, error: [] });
      }

      const results: Array<{ studentId: string; applied: boolean; alreadyMigrated?: boolean; error?: string }> = [];
      for (const listedStudent of students) {
        try {
          const result = await sequelize.transaction(async transaction => {
            const student = await Student.findByPk(listedStudent.id, { transaction, lock: transaction.LOCK.UPDATE });
            if (!student || !student.id || !student.representativeId) throw new Error('Estudiante o representante no encontrado');
            const existing = await FeeItem.findAll({
              where: { studentId: student.id, status: { [Op.ne]: 'cancelled' } },
              order: [['id', 'ASC']], transaction, lock: transaction.LOCK.UPDATE,
            });
            const migrated = existing.some(isMigrationMarker);
            if (migrated) {
              const balance = Math.round(existing.reduce((sum, item) => sum + Number(item.paidUSD) - Number(item.amountUSD), 0) * 100);
              if (balance !== Math.round(Number(student.balance) * 100)) throw new Error('Los ítems existentes no coinciden con el saldo');
              return { studentId: student.id, applied: false, alreadyMigrated: true };
            }
            const plan = await loadPlan(student, transaction);
            if (plan.error || plan.differenceCents !== 0) throw new Error(plan.error || 'La migración no concilia con el saldo');
            const allocations = await PaymentAllocation.count({ where: { studentId: student.id }, transaction });
            if (allocations || existing.some(item => Number(item.paidUSD) !== 0)) {
              throw new Error('Existen asignaciones previas sin migración; requiere revisión manual');
            }
            const matched = new Set<string>();
            for (const item of plan.items) {
              const candidates = existing.filter(row => itemKey(row) === itemKey(item));
              if (candidates.length > 1) throw new Error('Existen ítems duplicados; requiere revisión manual');
              const row = candidates[0];
              if (row && row.representativeId !== student.representativeId) throw new Error('Ítem con representante distinto');
              const remaining = item.amountCents - item.paidCents;
              const values = {
                studentId: student.id,
                representativeId: student.representativeId,
                periodKey: item.periodKey,
                category: item.category,
                description: item.description,
                amountUSD: item.amountCents / 100,
                paidUSD: item.paidCents / 100,
                affectsProntoPago: item.category === 'MENSUALIDAD',
                status: remaining < 0 ? 'credit' : remaining === 0 ? 'paid' : item.paidCents > 0 ? 'partial' : 'pending',
                sourceTransactionId: item.sourceIds.length === 1 ? item.sourceIds[0] : null,
                metadata: { legacyMigration: true, sourceTransactionIds: item.sourceIds },
              };
              const saved = row ? await row.update(values, { transaction }) : await FeeItem.create(values, { transaction });
              if (row?.id) matched.add(row.id);
              if (item.paidCents > 0) {
                await PaymentAllocation.create({
                  depositTransactionId: null, feeItemId: saved.id, studentId: student.id,
                  amountUSD: item.paidCents / 100, createdBy: admin.id,
                  metadata: { legacyMigration: true, consolidated: true },
                }, { transaction });
              }
            }
            if (existing.some(row => !row.id || !matched.has(row.id))) {
              throw new Error('Existen ítems sin correspondencia histórica; requiere revisión manual');
            }
            await AuditLog.create({
              userId: admin.id, action: 'MIGRATE_LEGACY_FEE_ITEMS',
              details: { studentId: student.id, balanceUSD: plan.balanceCents / 100, items: serializePlan(plan).items },
            }, { transaction });
            return { studentId: student.id, applied: true };
          });
          results.push(result);
        } catch (error) {
          results.push({
            studentId: listedStudent.id!,
            applied: false,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      return res.json({
        result: true,
        content: {
          mode, totalStudents: results.length,
          appliedCount: results.filter(result => result.applied).length,
          errorCount: results.filter(result => result.error).length,
          results,
        },
        error: [],
      });
    } catch (error) {
      ErrorLog.createErrorLog(error, 'AdminFeeItemsMigrationController', getErrorLocation('migrateLegacyItems'));
      return res.status(500).json({ result: false, content: [], error: [error instanceof Error ? error.message : String(error)] });
    }
  };
}
