import { Request, Response } from 'express';
import { Op, Transaction as SequelizeTransaction } from 'sequelize';
import sequelize from '../database/config';
import UserLogin from '../database/models/userlogin';
import Student from '../database/models/student';
import Transaction, { TransactionType, TransactionStatus } from '../database/models/transaction';
import FeeItem from '../database/models/feeItem';
import PaymentAllocation from '../database/models/paymentAllocation';
import AuditLog from '../database/models/auditLog';
import { ErrorLog } from '../utility/ErrorLog';
import { getErrorLocation } from '../utility/callerinfo';

const MONTHLY_DESCRIPTIONS = /^Mensualidad (?!Agosto 2027)/;
const RECARGO_DESCRIPTIONS = /^Recargo por pronto pago vencido /;

export class AdminFeeItemsMigrationController {
  static migrateLegacyItems = async (req: Request, res: Response) => {
    const adminId = req.tokenData?.id;
    const { mode, password, studentIds } = req.body || {};

    if (!adminId) return res.status(401).json({ result: false, content: [], error: ['No autenticado'] });
    if (mode !== 'preview' && mode !== 'apply') return res.status(400).json({ result: false, content: [], error: ['mode debe ser "preview" o "apply"'] });
    if (typeof password !== 'string' || password.length < 4) return res.status(400).json({ result: false, content: [], error: ['Contraseña requerida'] });
    if (studentIds !== undefined && (!Array.isArray(studentIds) || studentIds.some((id: unknown) => typeof id !== 'string'))) {
      return res.status(400).json({ result: false, content: [], error: ['studentIds debe ser un array de strings'] });
    }

    try {
      const admin = await UserLogin.findByPk(adminId);
      if (!admin) return res.status(404).json({ result: false, content: [], error: ['Usuario no encontrado'] });
      if (admin.nivel !== 2) return res.status(403).json({ result: false, content: [], error: ['Solo el administrador nivel 2 puede ejecutar la migración'] });
      if (!await admin.comparePassword(password)) return res.status(403).json({ result: false, content: [], error: ['Contraseña incorrecta'] });

      const where: any = {};
      if (studentIds && studentIds.length > 0) where.id = { [Op.in]: studentIds };
      const students = await Student.findAll({ where });

      const preview: any[] = [];
      for (const student of students) {
        if (!student.id || !student.representativeId) continue;
        const fees = await Transaction.findAll({
          where: {
            studentId: student.id,
            type: TransactionType.FEE,
            status: TransactionStatus.COMPLETED,
          },
          order: [['createdAt', 'ASC']],
        });

        let monthlyAmount = 0;
        const additionalItems: any[] = [];
        for (const fee of fees) {
          const description = String(fee.description || '');
          const amount = Math.round((Number(fee.amountUSD) || 0) * 100) / 100;
          if (MONTHLY_DESCRIPTIONS.test(description) || RECARGO_DESCRIPTIONS.test(description)) {
            monthlyAmount = Math.round((monthlyAmount + amount) * 100) / 100;
          } else {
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
            additionalItems.push({ periodKey, category, description, amountUSD: amount });
          }
        }

        const studentBalance = Math.round((Number(student.balance) || 0) * 100) / 100;
        const additionalAmount = Math.round(additionalItems.reduce((sum, item) => sum + item.amountUSD, 0) * 100) / 100;
        const paidMonthly = Math.round((monthlyAmount + studentBalance + additionalAmount) * 100) / 100;
        const monthlyRemaining = Math.round((monthlyAmount - paidMonthly) * 100) / 100;
        const difference = Math.round((monthlyRemaining + additionalAmount + studentBalance) * 100) / 100;

        preview.push({
          studentId: student.id,
          fullName: student.fullName,
          currentBalanceUSD: studentBalance,
          monthly: {
            periodKey: 'LEGACY_MENSUALIDAD',
            category: 'MENSUALIDAD',
            description: 'Mensualidad',
            amountUSD: monthlyAmount,
            paidUSD: paidMonthly,
            remainingUSD: monthlyRemaining,
            status: monthlyRemaining <= 0.01 ? (monthlyRemaining < -0.01 ? 'credit' : 'paid') : monthlyRemaining < monthlyAmount ? 'partial' : 'pending',
          },
          additionalItems,
          differenceUSD: difference,
          consistent: Math.abs(difference) <= 0.01,
        });
      }

      if (mode === 'preview') {
        return res.json({
          result: true,
          content: { mode: 'preview', totalStudents: preview.length, students: preview },
          error: [],
        });
      }

      const results: any[] = [];
      let appliedCount = 0;
      let errorCount = 0;
      for (const studentPreview of preview) {
        let tx: SequelizeTransaction | undefined;
        try {
          tx = await sequelize.transaction();
          const student = await Student.findByPk(studentPreview.studentId, { transaction: tx });
          if (!student || !student.representativeId) throw new Error('Estudiante no encontrado');

          const existingMonthly = await FeeItem.findOne({
            where: {
              studentId: student.id,
              periodKey: 'LEGACY_MENSUALIDAD',
              category: 'MENSUALIDAD',
              status: { [Op.ne]: 'cancelled' },
            },
            transaction: tx,
          });

          let monthlyItem = existingMonthly;
          if (!monthlyItem) {
            monthlyItem = await FeeItem.create({
              studentId: student.id,
              representativeId: student.representativeId,
              periodKey: 'LEGACY_MENSUALIDAD',
              category: 'MENSUALIDAD',
              description: 'Mensualidad',
              amountUSD: studentPreview.monthly.amountUSD,
              paidUSD: studentPreview.monthly.paidUSD,
              affectsProntoPago: true,
              status: studentPreview.monthly.status,
              metadata: { legacyMigration: true },
            }, { transaction: tx });

            if (studentPreview.monthly.paidUSD > 0) {
              await PaymentAllocation.create({
                depositTransactionId: null,
                feeItemId: monthlyItem.id,
                studentId: student.id,
                amountUSD: studentPreview.monthly.paidUSD,
                createdBy: admin.id,
                metadata: { legacyMigration: true, consolidated: true },
              }, { transaction: tx });
            }
          }

          for (const item of studentPreview.additionalItems) {
            const existing = await FeeItem.findOne({
              where: {
                studentId: student.id,
                periodKey: item.periodKey,
                category: item.category,
                description: item.description,
                status: { [Op.ne]: 'cancelled' },
              },
              transaction: tx,
            });
            if (!existing) {
              await FeeItem.create({
                studentId: student.id,
                representativeId: student.representativeId,
                periodKey: item.periodKey,
                category: item.category,
                description: item.description,
                amountUSD: item.amountUSD,
                paidUSD: 0,
                affectsProntoPago: false,
                status: item.amountUSD > 0 ? 'pending' : 'paid',
                metadata: { legacyMigration: true },
              }, { transaction: tx });
            }
          }

          await tx.commit();
          appliedCount++;
          results.push({ studentId: studentPreview.studentId, fullName: studentPreview.fullName, applied: true });
        } catch (error) {
          if (tx) await tx.rollback();
          errorCount++;
          results.push({
            studentId: studentPreview.studentId,
            fullName: studentPreview.fullName,
            applied: false,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      await AuditLog.create({
        userId: admin.id,
        action: 'MIGRATE_LEGACY_FEE_ITEMS',
        details: {
          mode: 'apply',
          totalStudents: preview.length,
          appliedCount,
          errorCount,
          results,
          timestamp: new Date().toISOString(),
        },
      });

      return res.json({
        result: true,
        content: { mode: 'apply', totalStudents: preview.length, appliedCount, errorCount, results },
        error: [],
      });
    } catch (error) {
      ErrorLog.createErrorLog(error, 'AdminFeeItemsMigrationController', getErrorLocation('migrateLegacyItems'));
      return res.status(500).json({
        result: false,
        content: [],
        error: [error instanceof Error ? error.message : String(error)],
      });
    }
  };
}
