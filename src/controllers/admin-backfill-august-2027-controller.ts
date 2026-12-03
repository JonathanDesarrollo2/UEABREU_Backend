import { Request, Response } from 'express';
import { Op } from 'sequelize';
import sequelize from '../database/config';
import UserLogin from '../database/models/userlogin';
import Student from '../database/models/student';
import Representative from '../database/models/representative';
import Transaction, { TransactionType } from '../database/models/transaction';
import SchoolFee from '../database/models/ScoolFee';
import AuditLog from '../database/models/auditLog';
import { BillingService } from '../services/billingServices';
import { ErrorLog } from '../utility/ErrorLog';
import { getErrorLocation } from '../utility/callerinfo';
import { getCurrentDate } from '../utility/dateHelper';

export class AdminBackfillAugust2027Controller {
  static backfillAugust2027Remaining = async (req: Request, res: Response) => {
    const adminId = req.tokenData?.id;
    const { mode, password, studentIds, forceAnomalies } = req.body || {};
    if (!adminId) {
      return res.status(401).json({ result: false, content: [], error: ['No autenticado'] });
    }
    if (mode !== 'preview' && mode !== 'apply') {
      return res.status(400).json({ result: false, content: [], error: ['mode debe ser "preview" o "apply"'] });
    }
    if (typeof password !== 'string' || password.length < 4) {
      return res.status(400).json({ result: false, content: [], error: ['Contraseña requerida'] });
    }
    if (studentIds !== undefined && (!Array.isArray(studentIds) || studentIds.some((id: unknown) => typeof id !== 'string'))) {
      return res.status(400).json({ result: false, content: [], error: ['studentIds debe ser un array de strings'] });
    }
    if (forceAnomalies !== undefined && typeof forceAnomalies !== 'boolean') {
      return res.status(400).json({ result: false, content: [], error: ['forceAnomalies debe ser booleano'] });
    }

    try {
      const admin = await UserLogin.findByPk(adminId);
      if (!admin) return res.status(404).json({ result: false, content: [], error: ['Usuario no encontrado'] });
      if (admin.nivel !== 2) {
        return res.status(403).json({ result: false, content: [], error: ['Solo el administrador nivel 2 puede ejecutar el backfill'] });
      }
      if (!await admin.comparePassword(password)) {
        return res.status(403).json({ result: false, content: [], error: ['Contraseña incorrecta'] });
      }

      const today = await getCurrentDate();
      const year = today.getFullYear();
      const month = today.getMonth();
      if (!((year === 2026 && month >= 11) || year > 2026)) {
        return res.status(400).json({ result: false, content: [], error: ['El backfill de Agosto 2027 solo aplica desde diciembre 2026'] });
      }

      const fees = await SchoolFee.findOne({ where: { schoolYear: '2026-2027' } });
      if (!fees) throw new Error('No existe la configuración de tarifas para 2026-2027');
      const amountUSD = Number(fees.august2027HalfPaymentUSD);
      if (!Number.isFinite(amountUSD) || amountUSD <= 0) throw new Error('Monto del anticipo de Agosto 2027 inválido');

      const candidates = await Student.findAll({
        where: {
          status: { [Op.in]: ['regular', 'repitiente', 'condicionado'] },
          ...(studentIds && studentIds.length > 0 ? { id: { [Op.in]: studentIds } } : {}),
        },
        attributes: ['id', 'fullName', 'identityCard', 'currentGrade', 'section', 'status', 'balance', 'representativeId'],
        include: [{ model: Representative, as: 'representative', attributes: ['id', 'fullName', 'identityCard'], required: false }],
        order: [['fullName', 'ASC']],
      });

      const descriptions = [
        'Anticipo 50% mensualidad Agosto 2027',
        'Mensualidad Agosto 2027 (pago completo)',
        'Mensualidad Agosto 2027 (50% restante)',
        'Segundo 50% mensualidad Agosto 2027',
      ];
      const transactions = candidates.length ? await Transaction.findAll({
        attributes: ['studentId', 'description'],
        where: {
          studentId: { [Op.in]: candidates.map((student) => student.id) },
          type: TransactionType.FEE,
          description: { [Op.in]: descriptions },
        },
      }) : [];
      const byStudent = new Map<string, Set<string>>();
      for (const transaction of transactions) {
        if (!transaction.studentId || !transaction.description) continue;
        const found = byStudent.get(transaction.studentId) || new Set<string>();
        found.add(transaction.description);
        byStudent.set(transaction.studentId, found);
      }

      const affected: Student[] = [];
      const anomalies: { studentId: string | undefined; fullName: string | undefined; reason: string }[] = [];
      for (const student of candidates) {
        const found = byStudent.get(student.id || '') || new Set<string>();
        if (descriptions.slice(1).some((description) => found.has(description))) continue;
        if (found.has(descriptions[0]) || forceAnomalies) affected.push(student);
        else anomalies.push({ studentId: student.id, fullName: student.fullName, reason: 'Sin pago de Agosto 2027 registrado' });
      }
      const totalCandidates = candidates.length;
      const totalAffected = affected.length;
      if (mode === 'preview') {
        return res.json({
          result: true,
          content: {
            mode: 'preview', totalCandidates, totalAffected,
            affected: affected.map((student) => ({
              studentId: student.id,
              fullName: student.fullName,
              identityCard: student.identityCard,
              currentGrade: student.currentGrade,
              section: student.section,
              balanceUSD: student.balance || 0,
              amountToChargeUSD: amountUSD,
              reason: byStudent.get(student.id || '')?.has(descriptions[0])
                ? 'Anticipo 50% Agosto 2027 pendiente'
                : 'Sin pago de Agosto 2027 registrado; cobro forzado',
              representativeName: student.representative?.fullName || '—',
            })),
            anomalies,
          },
          error: [],
        });
      }

      const results: { studentId: string | undefined; fullName: string | undefined; applied: boolean; error?: string }[] = [];
      let appliedCount = 0;
      let errorCount = 0;
      const bcvRate = affected.length ? await BillingService.getCurrentBCVRate() : 0;
      for (const student of affected) {
        let tx;
        try {
          if (!student.id) throw new Error('Estudiante sin identificador');
          tx = await sequelize.transaction();
          const applied = await BillingService.applyAugust2027Remaining(student.id, amountUSD, bcvRate, tx, !!forceAnomalies);
          await tx.commit();
          if (applied) appliedCount++;
          results.push({ studentId: student.id, fullName: student.fullName, applied });
        } catch (error) {
          if (tx) await tx.rollback();
          errorCount++;
          results.push({
            studentId: student.id, fullName: student.fullName, applied: false,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      await AuditLog.create({
        userId: admin.id,
        action: 'BACKFILL_AUGUST_2027_REMAINING',
        details: {
          month: 'Agosto 2027', forceAnomalies: !!forceAnomalies, totalCandidates, totalAffected, appliedCount, errorCount,
          results, anomalies,
          executedBy: { id: admin.id, userlogin: admin.userlogin, username: admin.username, nivel: admin.nivel },
          timestamp: new Date().toISOString(),
        },
      });
      return res.json({
        result: true,
        content: { mode: 'apply', totalCandidates, totalAffected, appliedCount, errorCount, results, anomalies },
        error: [],
      });
    } catch (error) {
      ErrorLog.createErrorLog(error, 'AdminBackfillAugust2027Controller', getErrorLocation('backfillAugust2027Remaining'));
      return res.status(500).json({
        result: false, content: [], error: [error instanceof Error ? error.message : String(error)],
      });
    }
  };
}
