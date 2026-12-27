// src/controllers/balance-controller.ts
import type { Request, Response } from "express";
import Representative from "../database/models/representative";
import Student from "../database/models/student";
import Transaction, { PaymentMethod, TransactionType, TransactionStatus } from "../database/models/transaction";
import UserLogin from "../database/models/userlogin";
import { ErrorLog } from "../utility/ErrorLog";
import { getErrorLocation } from "../utility/callerinfo";
import sequelize from "../database/config";
import { Op, fn, col, Transaction as SequelizeTransaction } from "sequelize";
import { BillingService } from "../services/billingServices";
import FeeItem, { isMigrationMarker } from "../database/models/feeItem";
import PaymentAllocation from "../database/models/paymentAllocation";
import AuditLog from "../database/models/auditLog";

class ItemAllocationError extends Error {}

export class BalanceController {

  private static async distributeAmountAmongStudents(
    representativeId: string,
    amountUSD: number,
    transaction: any
  ): Promise<string[]> {
    const students = await Student.findAll({
      where: { representativeId },
      transaction
    });
    if (students.length === 0) return [];

    const perStudentUSD = amountUSD / students.length;
    const updatedIds: string[] = [];

    for (const student of students) {
      await student.update({
        balance: (student.balance || 0) + perStudentUSD
      }, { transaction });
      updatedIds.push(student.id!);
    }
    return updatedIds;
  }

  private static roundUSD(value: number): number {
    return Math.round((Number(value) || 0) * 100) / 100;
  }

  private static itemStatus(amount: number, paid: number): string {
    const remaining = this.roundUSD(amount - paid);
    if (remaining < 0) return 'credit';
    if (remaining === 0) return 'paid';
    if (paid > 0) return 'partial';
    return 'pending';
  }

    private static async applyItemAllocations(
    representativeId: string,
    allocations: Array<{ feeItemId: string; amountUSD: number }>,
    studentPayments: Array<{ studentId: string; amountUSD: number; balanceBefore: number }>,
    depositTransactionId: string | null,
    createdBy: string | null,
    paymentDate: string,
    transaction: SequelizeTransaction
  ): Promise<void> {
    const items = await FeeItem.findAll({
      where: {
        studentId: { [Op.in]: studentPayments.map(payment => payment.studentId) },
        representativeId,
        status: { [Op.ne]: 'cancelled' },
      },
      order: [['id', 'ASC']],
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    const itemsById = new Map(items.map(item => [item.id, item]));
    const allocationsByStudent = new Map<string, Array<{ item: FeeItem; amount: number }>>();

    for (const allocation of allocations) {
      const rawAmount = Number(allocation.amountUSD);
      const amount = this.roundUSD(rawAmount);
      const item = itemsById.get(allocation.feeItemId);
      if (!Number.isFinite(rawAmount) || amount <= 0 || !item) {
        throw new ItemAllocationError('Asignación inválida o ítem ajeno a los estudiantes del depósito');
      }
      const entries = allocationsByStudent.get(item.studentId) || [];
      entries.push({ item, amount });
      allocationsByStudent.set(item.studentId, entries);
    }

    const apply = async (item: FeeItem, amount: number, kind: string) => {
      if (amount <= 0) return;
      const paid = this.roundUSD(Number(item.paidUSD) + amount);
      await item.update({
        paidUSD: paid,
        status: this.itemStatus(this.roundUSD(Number(item.amountUSD)), paid),
      }, { transaction });
      await PaymentAllocation.create({
        depositTransactionId,
        feeItemId: item.id,
        studentId: item.studentId,
        amountUSD: amount,
        createdBy,
        metadata: { allocationType: kind },
      }, { transaction });
    };

    for (const payment of studentPayments) {
      const studentItems = items.filter(item => item.studentId === payment.studentId);
      const hasMonthlyItems = studentItems.some(item => item.category === 'MENSUALIDAD');
      const entries = allocationsByStudent.get(payment.studentId) || [];

      if (!hasMonthlyItems) {
        if (entries.length) throw new ItemAllocationError('El estudiante requiere migración antes de asignar pagos a ítems');
        continue;
      }

      const itemBalance = this.roundUSD(studentItems.reduce(
        (sum, item) => sum + Number(item.paidUSD) - Number(item.amountUSD), 0
      ));
      if (itemBalance !== this.roundUSD(payment.balanceBefore)) {
        throw new ItemAllocationError('Los ítems no coinciden con el saldo del estudiante; se requiere revisión');
      }

      const assigned = this.roundUSD(entries.reduce((sum, entry) => sum + entry.amount, 0));
      if (assigned > payment.amountUSD) {
        throw new ItemAllocationError('Las asignaciones exceden el pago distribuido al estudiante');
      }

      const currentPeriod = paymentDate.slice(0, 7);
      const monthly =
        studentItems.find(item => item.category === 'MENSUALIDAD' && item.periodKey === currentPeriod) ||
        studentItems.find(isMigrationMarker) ||
        studentItems.find(item => item.category === 'MENSUALIDAD')!;

      let excess = this.roundUSD(payment.amountUSD - assigned);
      for (const entry of entries) {
        const remaining = Math.max(0, this.roundUSD(Number(entry.item.amountUSD) - Number(entry.item.paidUSD)));
        const applied = Math.min(entry.amount, remaining);
        await apply(entry.item, applied, 'selected');
        excess = this.roundUSD(excess + entry.amount - applied);
      }
      await apply(monthly, excess, 'monthly');
    }
  }

    private static async applyWithdrawalToItems(
    payments: Array<{ studentId: string; representativeId: string; balanceBefore: number; amountUSD: number }>,
    withdrawalId: string,
    createdBy: string | null,
    transaction: SequelizeTransaction
  ): Promise<void> {
    const items = await FeeItem.findAll({
      where: { studentId: { [Op.in]: payments.map(payment => payment.studentId) }, status: { [Op.ne]: 'cancelled' } },
      order: [['id', 'ASC']],
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    for (const payment of payments) {
      const studentItems = items.filter(item => item.studentId === payment.studentId);
      const hasMonthlyItems = studentItems.some(item => item.category === 'MENSUALIDAD');
      if (!hasMonthlyItems) continue;
      const itemBalance = this.roundUSD(studentItems.reduce((sum, item) => sum + Number(item.paidUSD) - Number(item.amountUSD), 0));
      if (itemBalance !== this.roundUSD(payment.balanceBefore)) {
        throw new ItemAllocationError('Los ítems no coinciden con el saldo del estudiante; se requiere revisión');
      }
      let remaining = payment.amountUSD;
      const credits = studentItems
        .filter(item => Number(item.paidUSD) > Number(item.amountUSD))
        .sort((a, b) => Number(b.category === 'MENSUALIDAD') - Number(a.category === 'MENSUALIDAD'));
      for (const item of credits) {
        const credit = this.roundUSD(Number(item.paidUSD) - Number(item.amountUSD));
        const deduction = Math.min(credit, remaining);
        if (deduction <= 0) continue;
        const paid = this.roundUSD(Number(item.paidUSD) - deduction);
        await item.update({ paidUSD: paid, status: this.itemStatus(Number(item.amountUSD), paid) }, { transaction });
        await PaymentAllocation.create({
          depositTransactionId: null,
          feeItemId: item.id,
          studentId: payment.studentId,
          amountUSD: -deduction,
          createdBy,
          metadata: { withdrawalTransactionId: withdrawalId },
        }, { transaction });
        remaining = this.roundUSD(remaining - deduction);
      }
      if (remaining > 0) {
        await FeeItem.create({
          studentId: payment.studentId,
          representativeId: payment.representativeId,
          periodKey: `WITHDRAWAL_${withdrawalId}`,
          category: 'RETIRO',
          description: 'Deuda generada por retiro de saldo',
          amountUSD: remaining,
          paidUSD: 0,
          affectsProntoPago: false,
          status: 'pending',
          sourceTransactionId: withdrawalId,
          metadata: { withdrawalTransactionId: withdrawalId },
        }, { transaction });
      }
    }
  }

  static listRepresentatives = async (req: Request, res: Response) => {
    try {
      const {
        page = 1, limit = 10, fullName, identityCard, relationship,
        hasDebt, hasCredit, hasStudents, activeOnly = true, search,
        sortBy = 'fullName', sortOrder = 'asc'
      } = req.query;

      const offset = (Number(page) - 1) * Number(limit);
      const where: any = {};

      if (fullName) where.fullName = { [Op.iLike]: `%${fullName}%` };
      if (identityCard) where.identityCard = { [Op.iLike]: `%${identityCard}%` };
      if (relationship) where.relationship = relationship;

      if (search) {
        where[Op.or] = [
          { fullName: { [Op.iLike]: `%${search}%` } },
          { identityCard: { [Op.iLike]: `%${search}%` } },
          { phone: { [Op.iLike]: `%${search}%` } }
        ];
      }

      if (activeOnly === true || activeOnly === 'true') {
        where['$user.userstatus$'] = true;
      }

      const { count, rows: representatives } = await Representative.findAndCountAll({
        where,
        limit: Number(limit),
        offset,
        order: [[sortBy as string, sortOrder === 'asc' ? 'ASC' : 'DESC']],
        include: [
          {
            model: UserLogin,
            as: 'user',
            attributes: ['id', 'userlogin', 'usermail', 'userstatus'],
            required: true
          },
          {
            model: Student,
            as: 'students',
            attributes: ['id', 'fullName', 'status', 'balance'],
            required: false
          }
        ],
        distinct: true
      });

      // El total financiero se calcula desde la FK explícita para no depender
      // de la carga de asociaciones en instalaciones antiguas.
      const studentsForBalance = await Student.findAll({ attributes: ['representativeId', 'balance'], raw: true });
      const balanceByRepresentative = studentsForBalance.reduce((totals: Record<string, number>, student: any) => {
        totals[student.representativeId] = (totals[student.representativeId] || 0) + Number(student.balance || 0);
        return totals;
      }, {});

      const formattedRepresentatives = representatives
        .map((rep: any) => {
          const totalBalanceUSD = balanceByRepresentative[rep.id!] ?? (rep.students?.reduce((sum: number, s: any) => sum + (s.balance || 0), 0) || 0);
          return {
            id: rep.id,
            fullName: rep.fullName,
            identityCard: rep.identityCard,
            phone: rep.phone,
            relationship: rep.relationship,
            balanceUSD: totalBalanceUSD,
            balance: totalBalanceUSD,
            balanceFormatted: new Intl.NumberFormat('es-VE', { style: 'currency', currency: 'USD' }).format(totalBalanceUSD),
            balanceStatus: totalBalanceUSD < 0 ? 'debt' : totalBalanceUSD > 0 ? 'credit' : 'zero',
            debtAmount: totalBalanceUSD < 0 ? Math.abs(totalBalanceUSD) : 0,
            studentCount: rep.students?.length || 0,
            userStatus: rep.user?.userstatus || false,
            email: rep.user?.usermail || '',
            createdAt: rep.createdAt,
            updatedAt: rep.updatedAt
          };
        })
        .filter(rep => {
          if (hasDebt === 'true' && rep.balance >= 0) return false;
          if (hasCredit === 'true' && rep.balance <= 0) return false;
          if (hasStudents === 'true' && rep.studentCount === 0) return false;
          return true;
        });

      res.status(200).json({
        result: true,
        content: {
          representatives: formattedRepresentatives,
          pagination: {
            totalRecords: count,
            currentPage: Number(page),
            totalPages: Math.ceil(count / Number(limit)),
            pageSize: Number(limit)
          }
        },
        error: []
      });

    } catch (error: any) {
      ErrorLog.createErrorLog(error, 'Server', getErrorLocation("listRepresentatives"));
      res.status(500).json({
        result: false,
        content: [],
        error: ['Error al obtener representantes']
      });
    }
  };

    static getTopDebtors = async (req: Request, res: Response) => {
    try {
      const limit = Number(req.query.limit) || 10;

      const students = await Student.findAll({
        attributes: ['id', 'fullName', 'identityCard', 'currentGrade', 'section', 'balance', 'representativeId'],
        include: [
          {
            model: Representative,
            as: 'representative',
            attributes: ['id', 'fullName', 'identityCard'],
            required: true,
          }
        ]
      });

      const debtors = students
        .map((s: any) => {
          const balance = s.balance || 0;
          return {
            id: s.id,
            fullName: s.fullName,
            identityCard: s.identityCard,
            currentGrade: s.currentGrade || 'Sin grado',
            section: s.section || '-',
            balanceUSD: Math.round(balance * 100) / 100,
            debtAmount: balance < 0 ? Math.round(Math.abs(balance) * 100) / 100 : 0,
            representativeId: s.representative?.id,
            representativeName: s.representative?.fullName || '—',
          };
        })
        .filter((s: any) => s.balanceUSD < 0)
        .sort((a: any, b: any) => a.balanceUSD - b.balanceUSD)
        .slice(0, limit);

      res.status(200).json({
        result: true,
        content: {
          debtors,
          totalDebtUSD: debtors.reduce((sum: number, d: any) => sum + d.debtAmount, 0)
        },
        error: []
      });
    } catch (error: any) {
      ErrorLog.createErrorLog(error, 'Server', getErrorLocation("getTopDebtors"));
      res.status(500).json({
        result: false,
        content: [],
        error: ['Error al obtener top deudores']
      });
    }
  };

  static getTopCreditors = async (req: Request, res: Response) => {
    try {
      const limit = Number(req.query.limit) || 10;
      const reps = await Representative.findAll({
        include: [{
          model: Student,
          as: 'students',
          attributes: ['id', 'fullName', 'balance'],
          required: false
        }]
      });

      const creditors = reps
        .map(rep => {
          const totalBalanceUSD = rep.students?.reduce((sum, s) => sum + (s.balance || 0), 0) || 0;
          return {
            id: rep.id,
            fullName: rep.fullName,
            identityCard: rep.identityCard,
            balanceUSD: totalBalanceUSD,
            creditAmount: totalBalanceUSD > 0 ? totalBalanceUSD : 0,
            studentCount: rep.students?.length || 0,
            phone: rep.phone
          };
        })
        .filter(c => c.balanceUSD > 0)
        .sort((a, b) => b.balanceUSD - a.balanceUSD)
        .slice(0, limit);

      res.status(200).json({
        result: true,
        content: {
          creditors,
          totalCreditUSD: creditors.reduce((sum, c) => sum + c.creditAmount, 0)
        },
        error: []
      });
    } catch (error: any) {
      ErrorLog.createErrorLog(error, 'Server', getErrorLocation("getTopCreditors"));
      res.status(500).json({
        result: false,
        content: [],
        error: ['Error al obtener top con saldo']
      });
    }
  };

  static getBalance = async (req: Request, res: Response) => {
    try {
      const { id } = req.params;

      const representative = await Representative.findByPk(id);

      if (!representative) {
        return res.status(404).json({
          result: false,
          content: [],
          error: ['Representante no encontrado']
        });
      }

      const accountUser = representative.userId
        ? await UserLogin.findByPk(representative.userId, { attributes: ['usermail'] })
        : null;
      const students = await Student.findAll({
        where: { representativeId: id },
        attributes: ['id', 'fullName', 'status', 'currentGrade', 'section', 'balance']
      });
      const totalBalanceUSD = students.reduce((sum, s) => sum + (s.balance || 0), 0);

      const recentTransactions = await Transaction.findAll({
        where: { representativeId: id },
        limit: 10,
        order: [['createdAt', 'DESC']],
        attributes: ['id', 'type', 'amount', 'amountUSD', 'bcvRate', 'description', 'paymentMethod', 'reference', 'status', 'createdAt']
      });

      const result = {
        representative: {
          id: representative.id,
          fullName: representative.fullName,
          identityCard: representative.identityCard,
          phone: representative.phone,
          balanceUSD: totalBalanceUSD,
          balance: totalBalanceUSD,
          balanceFormatted: new Intl.NumberFormat('es-VE', { style: 'currency', currency: 'USD' }).format(totalBalanceUSD),
          balanceStatus: totalBalanceUSD < 0 ? 'debt' : totalBalanceUSD > 0 ? 'credit' : 'zero',
          debtAmount: totalBalanceUSD < 0 ? Math.abs(totalBalanceUSD) : 0,
          studentCount: students.length,
          userEmail: accountUser?.usermail || '',
          students: students.map(s => ({
            id: s.id,
            fullName: s.fullName,
            status: s.status,
            currentGrade: s.currentGrade,
            balanceUSD: s.balance || 0,
            balance: s.balance || 0,
            balanceFormatted: new Intl.NumberFormat('es-VE', { style: 'currency', currency: 'USD' }).format(s.balance || 0)
          })) || []
        },
        recentTransactions: recentTransactions.map((t: any) => ({
          id: t.id,
          type: t.type,
          amountUSD: t.amountUSD,
          amount: t.amount,
          bcvRate: t.bcvRate,
          description: t.description,
          paymentMethod: t.paymentMethod,
          reference: t.reference,
          status: t.status,
          createdAt: t.createdAt
        }))
      };

      res.status(200).json({
        result: true,
        content: result,
        error: []
      });

    } catch (error: any) {
      ErrorLog.createErrorLog(error, 'Server', getErrorLocation("getBalance"));
      res.status(500).json({
        result: false,
        content: [],
        error: ['Error al obtener balance']
      });
    }
  };

    static getTransactionHistory = async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const {
        page = 1, limit = 20, type, status, startDate, endDate,
        studentId, search, sortBy = 'createdAt', sortOrder = 'desc'
      } = req.query;

      const offset = (Number(page) - 1) * Number(limit);
      const where: any = { representativeId: id };

      if (type) where.type = type;
      if (status) where.status = status;
      if (studentId) where.studentId = studentId;

      if (startDate || endDate) {
        where.createdAt = {};
        if (startDate) where.createdAt[Op.gte] = new Date(startDate as string);
        if (endDate) where.createdAt[Op.lte] = new Date(endDate as string);
      }

      if (search) {
        where[Op.or] = [
          { description: { [Op.iLike]: `%${search}%` } },
          { reference: { [Op.iLike]: `%${search}%` } },
          { '$student.fullName$': { [Op.iLike]: `%${search}%` } }
        ];
      }

      const order: any = [[String(sortBy), String(sortOrder).toUpperCase() === 'ASC' ? 'ASC' : 'DESC']];

      const { count, rows: transactions } = await Transaction.findAndCountAll({
        where,
        limit: Number(limit),
        offset,
        order,
        attributes: [
          'id', 'type', 'amount', 'amountUSD', 'bcvRate', 'description',
          'paymentMethod', 'reference', 'status', 'createdAt',
          'balanceBefore', 'balanceAfter', 'studentId', 'representativeId',
          'createdBy', 'metadata',
          'transactionDate', 'bankCode', 'paymentTime',
        ],
        include: [
          { model: Student, as: 'student', required: false, attributes: ['id', 'fullName', 'currentGrade', 'section', 'status'] },
          { model: Representative, as: 'representative', attributes: ['id', 'fullName', 'identityCard'] },
          {
            model: UserLogin,
            as: 'creator',
            attributes: ['id', 'userlogin', 'username', 'nivel'],
            required: false,
          }
        ],
        distinct: true,
      });

      const formatted = transactions.map(t => {
        const isDeposit = t.type === TransactionType.DEPOSIT;
        const balanceAfterUSD = t.balanceAfter ?? 0;
        const pendingUSD = balanceAfterUSD < 0 ? Math.abs(balanceAfterUSD) : 0;
        const creditUSD = balanceAfterUSD > 0 ? balanceAfterUSD : 0;
        const displayStatus = (t.type === TransactionType.FEE || t.type === TransactionType.ADJUSTMENT)
          ? 'Pendiente'
          : (t.status === TransactionStatus.COMPLETED ? 'Completado' : t.status);

        const creatorAny = (t as any).creator;

        return {
          id: t.id,
          studentId: t.studentId, // ⬅️ AGREGAR ESTA LÍNEA
          type: t.type,
          amount: t.amount,
          amountUSD: t.amountUSD,
          bcvRate: t.bcvRate,
          description: t.description,
          paymentMethod: t.paymentMethod,
          reference: t.reference,
          status: t.status,
          displayStatus,
          pendingUSD,
          creditUSD,
          balanceAfterUSD,
          balanceBeforeUSD: t.balanceBefore,
          createdAt: t.createdAt,
            transactionDate: t.transactionDate,   // ⬅️ NUEVO
            bankCode: t.bankCode,                 // ⬅️ NUEVO
            paymentTime: t.paymentTime,           // ⬅️ NUEVO
          student: t.student,
          representative: t.representative,
          metadata: (t as any).metadata || null,
          creator: creatorAny ? {
            id: creatorAny.id,
            userlogin: creatorAny.userlogin,
            username: creatorAny.username,
            nivel: creatorAny.nivel,
            role: creatorAny.nivel === 2 ? 'admin' : creatorAny.nivel === 1 ? 'representative' : 'system',
          } : null,
        };
      });

      res.status(200).json({
        result: true,
        content: {
          transactions: formatted,
          pagination: {
            totalRecords: count,
            currentPage: Number(page),
            totalPages: Math.ceil(count / Number(limit)),
            pageSize: Number(limit)
          }
        },
        error: []
      });
    } catch (error: any) {
      ErrorLog.createErrorLog(error, 'Server', getErrorLocation("getTransactionHistory"));
      res.status(500).json({
        result: false,
        content: [],
        error: ['Error al obtener historial']
      });
    }
  };

    static getFinancialStatistics = async (req: Request, res: Response) => {
    try {
      const totalRepresentatives = await Representative.count();

      const students = await Student.findAll({
        attributes: ['id', 'fullName', 'identityCard', 'currentGrade', 'section', 'balance', 'representativeId'],
        include: [
          {
            model: Representative,
            as: 'representative',
            attributes: ['id', 'fullName', 'identityCard'],
            required: true,
          }
        ]
      });

      let totalDebtUSD = 0;
      let totalCreditUSD = 0;
      let debtorsCount = 0;
      let creditorsCount = 0;
      let zeroBalanceCount = 0;

      const debtorsList: any[] = [];
      const creditorsList: any[] = [];
      const zeroBalanceList: any[] = [];

      students.forEach((s: any) => {
        const balance = s.balance || 0;

        const studentData = {
          id: s.id,
          fullName: s.fullName,
          identityCard: s.identityCard,
          currentGrade: s.currentGrade || 'Sin grado',
          section: s.section || '-',
          balanceUSD: Math.round(balance * 100) / 100,
          representativeId: s.representative?.id || null,
          representativeName: s.representative?.fullName || '—',
          representativeIdentityCard: s.representative?.identityCard || '',
        };

        if (balance < 0) {
          totalDebtUSD += Math.abs(balance);
          debtorsCount++;
          debtorsList.push({ ...studentData, debtAmountUSD: Math.round(Math.abs(balance) * 100) / 100 });
        } else if (balance > 0) {
          totalCreditUSD += balance;
          creditorsCount++;
          creditorsList.push({ ...studentData, creditAmountUSD: Math.round(balance * 100) / 100 });
        } else {
          zeroBalanceCount++;
          zeroBalanceList.push(studentData);
        }
      });

      debtorsList.sort((a, b) => b.debtAmountUSD - a.debtAmountUSD);
      creditorsList.sort((a, b) => b.creditAmountUSD - a.creditAmountUSD);

      const now = new Date();
      const firstDayOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
      const lastDayOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0);

      const monthlyTransactions = await Transaction.findAll({
        where: {
          createdAt: { [Op.between]: [firstDayOfMonth, lastDayOfMonth] },
          status: 'completed'
        },
        attributes: ['type', [fn('SUM', col('amountUSD')), 'totalUSD']],
        group: ['type'],
        raw: true
      });

      const totalDepositsUSD = monthlyTransactions
        .filter((t: any) => t.type === 'deposit')
        .reduce((sum: number, t: any) => sum + parseFloat(t.totalUSD || 0), 0);

      const totalWithdrawalsUSD = monthlyTransactions
        .filter((t: any) => t.type === 'withdrawal')
        .reduce((sum: number, t: any) => sum + parseFloat(t.totalUSD || 0), 0);

      const result = {
        general: {
          totalRepresentatives,
          debtorsCount,
          creditorsCount,
          zeroBalanceCount,
          totalDebtUSD: Math.round(totalDebtUSD * 100) / 100,
          totalCreditUSD: Math.round(totalCreditUSD * 100) / 100,
          netBalanceUSD: Math.round((totalCreditUSD - totalDebtUSD) * 100) / 100
        },
        monthlyTransactions: {
          totalDepositsUSD,
          totalWithdrawalsUSD,
          netMonthlyUSD: totalDepositsUSD - totalWithdrawalsUSD,
          transactionCount: monthlyTransactions.length
        },
        percentages: {
          debtorsPercentage: students.length > 0 ? Math.round((debtorsCount / students.length) * 100) : 0,
          creditorsPercentage: students.length > 0 ? Math.round((creditorsCount / students.length) * 100) : 0,
          paymentRate: students.length > 0 ? Math.round(((students.length - debtorsCount) / students.length) * 100) : 0
        },
        chartData: {
          debtors: debtorsList,
          creditors: creditorsList,
          zeroBalance: zeroBalanceList,
        },
        topDebtors: debtorsList.slice(0, 5),
        topCreditors: creditorsList.slice(0, 5),
      };

      res.status(200).json({
        result: true,
        content: result,
        error: []
      });
    } catch (error: any) {
      ErrorLog.createErrorLog(error, 'Server', getErrorLocation("getFinancialStatistics"));
      res.status(500).json({
        result: false,
        content: [],
        error: ['Error al obtener estadísticas financieras']
      });
    }
  };

  // Tasa BCV registrada para una fecha valor exacta (YYYY-MM-DD)
  static getRateByDate = async (req: Request, res: Response) => {
    try {
      const date = String(req.params.date).slice(0, 10);
      const rate = await BillingService.getRateForDate(date);
      return res.status(200).json({ result: true, content: { date, rate }, error: [] });
    } catch (error: any) {
      if (typeof error?.message === 'string' && error.message.startsWith('No existe una tasa registrada')) {
        return res.status(404).json({ result: false, content: [], error: ['No existe tasa para la fecha indicada'] });
      }
      ErrorLog.createErrorLog(error, 'Server', getErrorLocation("getRateByDate"));
      return res.status(500).json({ result: false, content: [], error: ['Error al obtener la tasa de la fecha indicada'] });
    }
  };

    /**
   * Valida que la referencia sea obligatoria, tenga al menos 6 dígitos numéricos,
   * y que sus últimos 6 dígitos NO coincidan con otra transacción existente.
   *
   * Motivo: el banco BNC valida los pagos por los últimos 6 dígitos de la
   * referencia. Si dos pagos comparten esos 6 dígitos, el banco los trata
   * como el mismo movimiento y se pueden duplicar registros.
   *
   * @returns null si todo está bien, o un mensaje de error si algo falla.
   */
  private static validateReferenceKey = async (
    reference: string | undefined | null,
    transaction: any
  ): Promise<string | null> => {
    if (!reference || String(reference).trim() === '') {
      return 'La referencia del pago es obligatoria.';
    }

    const digits = String(reference).replace(/\D/g, '');
    if (digits.length < 6) {
      return 'La referencia debe contener al menos 6 dígitos numéricos.';
    }

    const last6 = digits.slice(-6);

    const existing = await Transaction.findOne({
      where: { reference: { [Op.iLike]: `%${last6}` } },
      transaction,
    });

    if (existing) {
      return `Ya existe un pago registrado con la misma clave de referencia (últimos 6 dígitos: ${last6}). Referencia en sistema: "${existing.reference}".`;
    }

    return null;
  };

  static manualDeposit = async (req: Request, res: Response) => {
  if (Number(req.tokenData?.nivel) === 7) {
    return res.status(403).json({
      result: false,
      content: [],
      error: ['Los usuarios SOCIO no pueden realizar depósitos']
    });
  }
  const transaction = await sequelize.transaction();
  try {
    const { id } = req.params;
    const {
      amount,
      description,
      paymentMethod,
      reference,
      studentId,
      paymentDate,
      paymentTime,
      bankCode,
      payerId,
      payerPhone,
      distribution, // NUEVO: Array<{ studentId, amountUSD }>
      itemAllocations,
    } = req.body;

    if (!amount || amount <= 0) {
      await transaction.rollback();
      return res.status(400).json({ result: false, content: [], error: ['El monto debe ser mayor a 0'] });
    }

    // ✅ Referencia OBLIGATORIA y única por clave (últimos 6 dígitos)
    const refError = await BalanceController.validateReferenceKey(reference, transaction);
    if (refError) {
      await transaction.rollback();
      return res.status(409).json({ result: false, content: [], error: [refError] });
    }

    const cleanReference = String(reference).trim();
    const paymentDateStr = String(paymentDate).slice(0, 10);

    const bcvRate = await BillingService.getRateForDate(paymentDateStr);
    const amountUSD = Math.round((amount / bcvRate) * 100) / 100;

    const representative = await Representative.findByPk(id, {
      transaction,
      include: [{ model: Student, as: 'students' }]
    });
    if (!representative) {
      await transaction.rollback();
      return res.status(404).json({ result: false, content: [], error: ['Representante no encontrado'] });
    }

    const studentsBefore = await Student.findAll({
      where: { representativeId: id },
      order: [['id', 'ASC']],
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    const balanceBeforeByStudent = new Map(studentsBefore.map(student => [student.id, Number(student.balance)]));
    const validCreatedBy = req.tokenData?.id || null;

    if (itemAllocations !== undefined) {
      if (!Array.isArray(itemAllocations)) {
        await transaction.rollback();
        return res.status(400).json({ result: false, content: [], error: ['itemAllocations debe ser un array'] });
      }
      const allocatedUSD = itemAllocations.reduce((sum: number, item: any) =>
        sum + Math.round((Number(item.amountUSD) || 0) * 100) / 100, 0);
      if (allocatedUSD > amountUSD + 0.01) {
        await transaction.rollback();
        return res.status(400).json({
          result: false,
          content: [],
          error: [`La suma de asignaciones (${allocatedUSD} USD) excede el depósito (${amountUSD} USD)`],
        });
      }
    }

    let targetStudentId: string | null = null;
    let updatedStudentIds: string[] = [];
    const totalBeforeUSD = studentsBefore.reduce((sum, s) => sum + (s.balance || 0), 0);

    // ── Determinar la estrategia de distribución ────────────────────
    let distributionPlan: Array<{ studentId: string; amountUSD: number; studentName?: string }> | null = null;

    if (Array.isArray(distribution) && distribution.length > 0) {
      // ── Distribución personalizada (multi-estudiante) ──
      const normalized = distribution.map((d: any) => ({
        studentId: String(d.studentId),
        amountUSD: Math.round(Number(d.amountUSD) * 100) / 100,
      }));

      // Validar suma
      const sumUSD = Math.round(normalized.reduce((s, d) => s + d.amountUSD, 0) * 100) / 100;
      if (Math.abs(sumUSD - amountUSD) > 0.05 ||
          (Array.isArray(itemAllocations) && itemAllocations.length > 0 && sumUSD !== amountUSD)) {
        await transaction.rollback();
        return res.status(400).json({
          result: false,
          content: [],
          error: [`La distribución (${sumUSD} USD) no coincide con el monto total (${amountUSD} USD)`]
        });
      }

      // Validar cada estudiante
      for (const item of normalized) {
        if (item.amountUSD <= 0) {
          await transaction.rollback();
          return res.status(400).json({ result: false, content: [], error: ['Monto inválido en distribución'] });
        }
        const student = await Student.findOne({
          where: { id: item.studentId, representativeId: id },
          transaction,
        });
        if (!student) {
          await transaction.rollback();
          return res.status(400).json({
            result: false,
            content: [],
            error: [`Estudiante ${item.studentId} no encontrado o no pertenece al representante`]
          });
        }
      }

      // Aplicar a cada estudiante
      for (const item of normalized) {
        const student = await Student.findByPk(item.studentId, { transaction });
        if (!student) continue;
        const newBalance = Math.round(((student.balance || 0) + item.amountUSD) * 100) / 100;
        await student.update({ balance: newBalance }, { transaction });
        updatedStudentIds.push(student.id!);
        distributionPlan = distributionPlan || [];
        distributionPlan.push({
          studentId: student.id!,
          amountUSD: item.amountUSD,
          studentName: student.fullName,
        });
      }

      // Si es un único estudiante en la distribución, lo marcamos como target
      if (normalized.length === 1) {
        targetStudentId = normalized[0].studentId;
      }
    } else if (studentId) {
      // ── Un solo estudiante ──
      const student = await Student.findOne({ where: { id: studentId, representativeId: id }, transaction });
      if (!student) {
        await transaction.rollback();
        return res.status(400).json({ result: false, content: [], error: ['Estudiante no encontrado o no pertenece al representante'] });
      }
      const newBalanceUSD = Math.round(((student.balance || 0) + amountUSD) * 100) / 100;
      await student.update({ balance: newBalanceUSD }, { transaction });
      targetStudentId = student.id!;
      updatedStudentIds.push(student.id!);
    } else {
      // ── Distribuir parejo entre todos ──
      updatedStudentIds = await this.distributeAmountAmongStudents(id, amountUSD, transaction);
    }

    // Total después del depósito (sin revertir pronto pago)
    const afterDeposit = await Student.findAll({ where: { representativeId: id }, transaction });
    const totalAfterDepositUSD = afterDeposit.reduce((sum, s) => sum + (s.balance || 0), 0);
    const uniqueUpdatedStudentIds = Array.from(new Set(updatedStudentIds));
    const studentPayments = uniqueUpdatedStudentIds.map(sid => {
      const student = afterDeposit.find(s => s.id === sid);
      const balanceBefore = balanceBeforeByStudent.get(sid);
      if (!student || balanceBefore === undefined) throw new Error('No se pudo determinar la distribución del depósito');
      return {
        studentId: sid,
        balanceBefore,
        amountUSD: BalanceController.roundUSD(Number(student.balance) - balanceBefore),
      };
    });
    const prontoPagoReverted: Array<{ studentId: string; amountUSD: number; description: string }> = [];

    // ── Crear la transacción de depósito ─────────────────────────
    const newTransaction = await Transaction.create({
      representativeId: id,
      studentId: targetStudentId,
      type: TransactionType.DEPOSIT,
      amount: amount,
      amountUSD: amountUSD,
      bcvRate: bcvRate,
      description: description || 'Depósito manual',
      paymentMethod: paymentMethod || PaymentMethod.CASH,
      reference: cleanReference,
      status: TransactionStatus.COMPLETED,
      createdBy: validCreatedBy,
      balanceBefore: totalBeforeUSD,
      balanceAfter: totalAfterDepositUSD,
      transactionDate: paymentDateStr as any,
      paymentTime: paymentTime || null,
      bankCode: bankCode ? String(bankCode) : null,
      metadata: {
        payerId: payerId || null,
        payerPhone: payerPhone || null,
        registeredAt: new Date().toISOString(),
        prontoPagoReverted: prontoPagoReverted.length > 0 ? prontoPagoReverted : null,
        // Guardamos la distribución si aplica (para mostrar en recibos/historial)
        distribution: distributionPlan && distributionPlan.length > 1
          ? distributionPlan.map(d => ({
              studentId: d.studentId,
              studentName: d.studentName,
              amountUSD: d.amountUSD,
              amountBs: Math.round(d.amountUSD * bcvRate * 100) / 100,
            }))
          : null,
      },
    }, { transaction });

    await BalanceController.applyItemAllocations(
      id,
      Array.isArray(itemAllocations) ? itemAllocations : [],
      studentPayments,
      newTransaction.id!,
      validCreatedBy,
      paymentDateStr,
      transaction
    );

    for (const sid of uniqueUpdatedStudentIds) {
      const result = await BillingService.revertProntoPagoIfPaidOnTime(sid, id, paymentDateStr, transaction);
      if (result.reverted && result.amountUSD) {
        prontoPagoReverted.push({
          studentId: sid,
          amountUSD: result.amountUSD,
          description: `+${result.amountUSD} USD`,
        });
      }
    }
    if (prontoPagoReverted.length > 0) {
      await newTransaction.update({
        metadata: { ...newTransaction.metadata, prontoPagoReverted },
      }, { transaction });
    }

    const finalStudents = await Student.findAll({ where: { representativeId: id }, transaction });
    const finalTotalBalanceUSD = finalStudents.reduce((sum, s) => sum + (s.balance || 0), 0);

    await transaction.commit();

    res.status(200).json({
      result: true,
      content: {
        message: 'Depósito registrado exitosamente',
        transactionId: newTransaction.id,
        newBalanceUSD: finalTotalBalanceUSD,
        distributedAmong: updatedStudentIds.length,
        appliedToStudent: targetStudentId,
        distribution: distributionPlan,
        prontoPagoReverted,
      },
      error: []
    });
  } catch (error: any) {
    await transaction.rollback();
    ErrorLog.createErrorLog(error, 'Server', getErrorLocation("manualDeposit"));
    res.status(error instanceof ItemAllocationError ? 400 : 500).json({ result: false, content: [], error: [`Error al realizar depósito: ${error.message}`] });
  }
};

    static manualWithdrawal = async (req: Request, res: Response) => {
    if (Number(req.tokenData?.nivel) === 7) {
      return res.status(403).json({
        result: false,
        content: [],
        error: ['Los usuarios SOCIO no pueden realizar retiros']
      });
    }
    const transaction = await sequelize.transaction();
    try {
      const { id } = req.params;
      const { amount, description, paymentMethod, reference, createdBy, studentId, paymentDate, paymentTime } = req.body;

      if (!amount || amount <= 0) {
        await transaction.rollback();
        return res.status(400).json({ result: false, content: [], error: ['El monto debe ser mayor a 0'] });
      }

      // ✅ Referencia OBLIGATORIA y única por clave (últimos 6 dígitos)
      const refError = await BalanceController.validateReferenceKey(reference, transaction);
      if (refError) {
        await transaction.rollback();
        return res.status(409).json({ result: false, content: [], error: [refError] });
      }

      const cleanReference = String(reference).trim();

      // Tasa registrada para la fecha del pago (igual que en manualDeposit)
      const bcvRate = await BillingService.getRateForDate(String(paymentDate).slice(0, 10));
      const amountUSD = amount / bcvRate;

      const representative = await Representative.findByPk(id, {
        transaction,
        include: [{ model: Student, as: 'students' }]
      });
      if (!representative) {
        await transaction.rollback();
        return res.status(404).json({ result: false, content: [], error: ['Representante no encontrado'] });
      }

      const studentsBefore = await Student.findAll({
        where: { representativeId: id },
        order: [['id', 'ASC']],
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      const balanceBeforeByStudent = new Map(studentsBefore.map(student => [student.id, Number(student.balance)]));
      const totalBalanceUSD = studentsBefore.reduce((sum, s) => sum + (s.balance || 0), 0);

      let validCreatedBy = null;
      if (createdBy) {
        const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        if (uuidRegex.test(createdBy)) validCreatedBy = createdBy;
      }

      let targetStudentId: string | null = null;
      let newTotalBalanceUSD: number;
      let updatedStudentIds: string[] = [];

      if (studentId) {
        const student = await Student.findOne({ where: { id: studentId, representativeId: id }, transaction });
        if (!student) {
          await transaction.rollback();
          return res.status(400).json({ result: false, content: [], error: ['Estudiante no encontrado o no pertenece al representante'] });
        }
        if ((student.balance || 0) < amountUSD) {
          await transaction.rollback();
          return res.status(400).json({ result: false, content: [], error: [`Saldo insuficiente en el estudiante seleccionado. Saldo actual: ${student.balance} USD`] });
        }
        const newBalanceUSD = (student.balance || 0) - amountUSD;
        await student.update({ balance: newBalanceUSD }, { transaction });
        targetStudentId = student.id!;
        updatedStudentIds.push(student.id!);
        const updatedStudents = await Student.findAll({ where: { representativeId: id }, transaction });
        newTotalBalanceUSD = updatedStudents.reduce((sum, s) => sum + (s.balance || 0), 0);
      } else {
        if (totalBalanceUSD < amountUSD) {
          await transaction.rollback();
          return res.status(400).json({ result: false, content: [], error: [`Saldo insuficiente. Saldo actual: ${totalBalanceUSD} USD`] });
        }
        updatedStudentIds = await this.distributeAmountAmongStudents(id, -amountUSD, transaction);
        const updatedStudents = await Student.findAll({ where: { representativeId: id }, transaction });
        newTotalBalanceUSD = updatedStudents.reduce((sum, s) => sum + (s.balance || 0), 0);
      }

      const newTransaction = await Transaction.create({
        representativeId: id,
        studentId: targetStudentId,
        type: TransactionType.WITHDRAWAL,
        amount: amount,
        amountUSD: amountUSD,
        bcvRate: bcvRate,
        description: description || 'Retiro manual',
        paymentMethod: paymentMethod || PaymentMethod.CASH,
        reference: cleanReference,   // ✅ sin fallback
        status: TransactionStatus.COMPLETED,
        createdBy: validCreatedBy,
        balanceBefore: totalBalanceUSD,
        balanceAfter: newTotalBalanceUSD,
        transactionDate: new Date(),
        paymentTime
      }, { transaction });

      const afterWithdrawal = await Student.findAll({ where: { representativeId: id }, transaction });
      const withdrawals = Array.from(new Set(updatedStudentIds)).map(sid => {
        const student = afterWithdrawal.find(row => row.id === sid);
        const balanceBefore = balanceBeforeByStudent.get(sid);
        if (!student || balanceBefore === undefined) throw new Error('No se pudo determinar la distribución del retiro');
        return {
          studentId: sid,
          representativeId: id,
          balanceBefore,
          amountUSD: BalanceController.roundUSD(balanceBefore - Number(student.balance)),
        };
      });
      if (!newTransaction.id) throw new Error('El retiro no tiene identificador');
      await BalanceController.applyWithdrawalToItems(withdrawals, newTransaction.id, req.tokenData?.id || null, transaction);

      await transaction.commit();

      res.status(200).json({
        result: true,
        content: {
          message: 'Retiro registrado exitosamente',
          transactionId: newTransaction.id,
          newBalanceUSD: newTotalBalanceUSD,
          appliedToStudent: targetStudentId
        },
        error: []
      });
    } catch (error: any) {
      await transaction.rollback();
      ErrorLog.createErrorLog(error, 'Server', getErrorLocation("manualWithdrawal"));
      res.status(error instanceof ItemAllocationError ? 400 : 500).json({ result: false, content: [], error: [`Error al realizar retiro: ${error.message}`] });
    }
  };

  // ================== NUEVO MÉTODO: Mover pago entre estudiantes ==================
    // ================== MÉTODO: Mover pago entre estudiantes (parcial o total) ==================
    static movePaymentBetweenStudents = async (req: Request, res: Response) => {
    if (Number(req.tokenData?.nivel) === 7) {
      return res.status(403).json({
        result: false,
        content: [],
        error: ['Los usuarios SOCIO no pueden mover pagos']
      });
    }
    const transaction = await sequelize.transaction();
    try {
      const { transactionId, targetStudentId, amountToMove, sourceAllocations } = req.body;

      if (!transactionId || !targetStudentId || amountToMove === undefined) {
        await transaction.rollback();
        return res.status(400).json({
          result: false,
          content: [],
          error: ['transactionId, targetStudentId y amountToMove son requeridos']
        });
      }

      const amountToMoveBs = parseFloat(amountToMove);
      if (isNaN(amountToMoveBs) || amountToMoveBs <= 0) {
        await transaction.rollback();
        return res.status(400).json({ result: false, content: [], error: ['El monto a mover debe ser mayor a 0'] });
      }

      const sourceTransaction = await Transaction.findByPk(transactionId, { transaction, lock: transaction.LOCK.UPDATE });
      if (!sourceTransaction) {
        await transaction.rollback();
        return res.status(404).json({ result: false, content: [], error: ['Transacción no encontrada'] });
      }

      if (sourceTransaction.type !== TransactionType.DEPOSIT || sourceTransaction.status !== TransactionStatus.COMPLETED) {
        await transaction.rollback();
        return res.status(400).json({ result: false, content: [], error: ['La transacción debe ser un depósito completado'] });
      }
      if (!sourceTransaction.studentId) {
        await transaction.rollback();
        return res.status(400).json({ result: false, content: [], error: ['La transacción no tiene un estudiante asignado'] });
      }

      const sourceBcvRate = sourceTransaction.bcvRate || 0;
      if (sourceBcvRate <= 0) {
        await transaction.rollback();
        return res.status(400).json({ result: false, content: [], error: ['Tasa BCV inválida en la transacción original'] });
      }

      const originalAmountBs = sourceTransaction.amount || 0;
      const originalAmountUSD = sourceTransaction.amountUSD || 0;

      if (amountToMoveBs > originalAmountBs) {
        await transaction.rollback();
        return res.status(400).json({
          result: false,
          content: [],
          error: [`El monto a mover (${amountToMoveBs} Bs) no puede ser mayor al monto original (${originalAmountBs} Bs)`]
        });
      }

      const amountToMoveUSD = Math.round((amountToMoveBs / sourceBcvRate) * 100) / 100;
      const remainingAmountUSD = Math.round((originalAmountUSD - amountToMoveUSD) * 100) / 100;
      const remainingAmountBs = Math.round((originalAmountBs - amountToMoveBs) * 100) / 100;

      if (amountToMoveUSD <= 0) {
        await transaction.rollback();
        return res.status(400).json({ result: false, content: [], error: ['El monto a mover es demasiado pequeño'] });
      }

      const lockedStudents = await Student.findAll({
        where: { id: { [Op.in]: [sourceTransaction.studentId, targetStudentId] } },
        order: [['id', 'ASC']],
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      const sourceStudent = lockedStudents.find(student => student.id === sourceTransaction.studentId);
      if (!sourceStudent) {
        await transaction.rollback();
        return res.status(404).json({ result: false, content: [], error: ['Estudiante origen no encontrado'] });
      }

      const targetStudent = lockedStudents.find(student => student.id === targetStudentId);
      if (!targetStudent) {
        await transaction.rollback();
        return res.status(404).json({ result: false, content: [], error: ['Estudiante destino no encontrado'] });
      }

      if (sourceStudent.representativeId !== targetStudent.representativeId) {
        await transaction.rollback();
        return res.status(400).json({ result: false, content: [], error: ['Los estudiantes deben pertenecer al mismo representante'] });
      }

      if (sourceStudent.id === targetStudent.id) {
        await transaction.rollback();
        return res.status(400).json({ result: false, content: [], error: ['No se puede mover a sí mismo'] });
      }

      const sourceBalanceBefore = sourceStudent.balance || 0;
      const targetBalanceBefore = targetStudent.balance || 0;

      const feeItems = await FeeItem.findAll({
        where: { studentId: { [Op.in]: [sourceStudent.id, targetStudent.id] }, status: { [Op.ne]: 'cancelled' } },
        order: [['id', 'ASC']],
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      const sourceItems = feeItems.filter(item => item.studentId === sourceStudent.id);
      const targetItems = feeItems.filter(item => item.studentId === targetStudent.id);

      const sourceHasMonthly = sourceItems.some(item => item.category === 'MENSUALIDAD');
      const targetHasMonthly = targetItems.some(item => item.category === 'MENSUALIDAD');
      const targetMonthlyFallback =
        targetItems.find(isMigrationMarker) ||
        targetItems.find(item => item.category === 'MENSUALIDAD');

      for (const [student, items, usesMonthly] of [
        [sourceStudent, sourceItems, sourceHasMonthly],
        [targetStudent, targetItems, targetHasMonthly],
      ] as const) {
        if (usesMonthly && BalanceController.roundUSD(items.reduce((sum, item) => sum + Number(item.paidUSD) - Number(item.amountUSD), 0)) !== BalanceController.roundUSD(Number(student.balance))) {
          throw new ItemAllocationError('Los ítems no coinciden con el saldo del estudiante; se requiere revisión');
        }
      }

      const selected: Array<{ item: FeeItem; amount: number }> = [];
      if (sourceHasMonthly) {
        if (!Array.isArray(sourceAllocations) || sourceAllocations.length === 0) {
          throw new ItemAllocationError('Seleccione los ítems de origen del pago');
        }
        const selectedIds = new Set<string>();
        for (const allocation of sourceAllocations) {
          const item = sourceItems.find(row => row.id === allocation.feeItemId);
          const rawAmount = Number(allocation.amountUSD);
          const amount = BalanceController.roundUSD(rawAmount);
          if (!item || !item.id || selectedIds.has(item.id) || !Number.isFinite(rawAmount) || amount <= 0 || amount > Number(item.paidUSD)) {
            throw new ItemAllocationError('Ítem o monto de origen inválido');
          }
          selectedIds.add(item.id);
          selected.push({ item, amount });
        }
        if (BalanceController.roundUSD(selected.reduce((sum, entry) => sum + entry.amount, 0)) !== amountToMoveUSD) {
          throw new ItemAllocationError('Los montos seleccionados deben coincidir con el monto a mover en USD');
        }
      } else if (Array.isArray(sourceAllocations) && sourceAllocations.length > 0) {
        throw new ItemAllocationError('El estudiante requiere migración antes de seleccionar ítems');
      }

      const sourceBalanceAfter = Math.round((sourceBalanceBefore - amountToMoveUSD) * 100) / 100;
      await sourceStudent.update({ balance: sourceBalanceAfter }, { transaction });

      const targetBalanceAfter = Math.round((targetBalanceBefore + amountToMoveUSD) * 100) / 100;
      await targetStudent.update({ balance: targetBalanceAfter }, { transaction });

      await sourceTransaction.update({ status: TransactionStatus.REVERSED }, { transaction });

      if (remainingAmountUSD > 0) {
        await Transaction.create({
          representativeId: sourceTransaction.representativeId,
          studentId: sourceStudent.id,
          type: TransactionType.DEPOSIT,
          amount: remainingAmountBs,
          amountUSD: remainingAmountUSD,
          bcvRate: sourceBcvRate,
          description: `${sourceTransaction.description || 'Depósito'} (remanente)`,
          paymentMethod: sourceTransaction.paymentMethod,
          reference: `${sourceTransaction.reference || 'MOVED'}-REM-${Date.now()}`,
          status: TransactionStatus.COMPLETED,
          createdBy: sourceTransaction.createdBy,
          balanceBefore: Math.round((sourceBalanceBefore - originalAmountUSD) * 100) / 100,
          balanceAfter: sourceBalanceAfter,
          transactionDate: new Date(),
          metadata: {
            isMovedRemainder: true,
            sourceTransactionId: sourceTransaction.id,
            movedToStudentId: targetStudent.id,
            movedToStudentName: targetStudent.fullName,
            movedAmountBs: amountToMoveBs,
            movedAmountUSD: amountToMoveUSD,
            remainingAmountBs,
            remainingAmountUSD,
          },
        }, { transaction });
      }

      const movedTransaction = await Transaction.create({
        representativeId: sourceTransaction.representativeId,
        studentId: targetStudent.id,
        type: TransactionType.DEPOSIT,
        amount: amountToMoveBs,
        amountUSD: amountToMoveUSD,
        bcvRate: sourceBcvRate,
        description: `${sourceTransaction.description || 'Depósito'} (movido)`,
        paymentMethod: sourceTransaction.paymentMethod,
        reference: `${sourceTransaction.reference || 'MOVED'}-MOV-${Date.now()}`,
        status: TransactionStatus.COMPLETED,
        createdBy: sourceTransaction.createdBy,
        balanceBefore: targetBalanceBefore,
        balanceAfter: targetBalanceAfter,
        transactionDate: new Date(),
        metadata: {
          isMoved: true,
          sourceTransactionId: sourceTransaction.id,
          movedFromStudentId: sourceStudent.id,
          movedFromStudentName: sourceStudent.fullName,
          movedToStudentId: targetStudent.id,
          movedToStudentName: targetStudent.fullName,
          movedAmountBs: amountToMoveBs,
          movedAmountUSD: amountToMoveUSD,
        },
      }, { transaction });

      for (const entry of selected) {
        const paid = BalanceController.roundUSD(Number(entry.item.paidUSD) - entry.amount);
        await entry.item.update({
          paidUSD: paid,
          status: BalanceController.itemStatus(Number(entry.item.amountUSD), paid),
        }, { transaction });
        await PaymentAllocation.create({
          depositTransactionId: sourceTransaction.id,
          feeItemId: entry.item.id,
          studentId: sourceStudent.id,
          amountUSD: -entry.amount,
          createdBy: req.tokenData?.id || null,
          metadata: { movedToStudentId: targetStudent.id, movedTransactionId: movedTransaction.id },
        }, { transaction });
      }

      if (targetHasMonthly && targetMonthlyFallback) {
        const today = new Date();
        const currentPeriod = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}`;
        const monthly = targetItems.find(item => item.category === 'MENSUALIDAD' && item.periodKey === currentPeriod) || targetMonthlyFallback;
        const paid = BalanceController.roundUSD(Number(monthly.paidUSD) + amountToMoveUSD);
        await monthly.update({
          paidUSD: paid,
          status: BalanceController.itemStatus(Number(monthly.amountUSD), paid),
        }, { transaction });
        await PaymentAllocation.create({
          depositTransactionId: movedTransaction.id,
          feeItemId: monthly.id,
          studentId: targetStudent.id,
          amountUSD: amountToMoveUSD,
          createdBy: req.tokenData?.id || null,
          metadata: { movedFromStudentId: sourceStudent.id, sourceTransactionId: sourceTransaction.id },
        }, { transaction });
      }

      await transaction.commit();

      res.status(200).json({
        result: true,
        content: {
          message: remainingAmountUSD > 0
            ? `Se movieron ${amountToMoveBs} Bs al estudiante destino. Quedan ${remainingAmountBs} Bs en el estudiante origen.`
            : `Se movió todo el pago (${amountToMoveBs} Bs) al estudiante destino.`,
          sourceTransactionId: sourceTransaction.id,
          sourceStudentId: sourceStudent.id,
          targetStudentId: targetStudent.id,
          movedAmountBs: amountToMoveBs,
          movedAmountUSD: amountToMoveUSD,
          remainingAmountBs,
          remainingAmountUSD,
        },
        error: []
      });
    } catch (error: any) {
      await transaction.rollback();
      ErrorLog.createErrorLog(error, 'Server', getErrorLocation("movePaymentBetweenStudents"));
      res.status(error instanceof ItemAllocationError ? 400 : 500).json({ result: false, content: [], error: [`Error al mover pago: ${error.message}`] });
    }
  };
  // ================== FIN MÉTODO ==================

  // ================== FIN NUEVO MÉTODO ==================

  static checkPaymentExists = async (req: Request, res: Response) => {
    try {
      const { reference, representativeId } = req.query;
      if (!reference || !representativeId) {
        return res.status(400).json({ result: false, content: [], error: ['La referencia y el ID del representante son requeridos'] });
      }
      const existingTransaction = await Transaction.findOne({
        where: {
          reference: reference as string,
          representativeId: representativeId as string,
          status: TransactionStatus.COMPLETED
        }
      });
      res.status(200).json({
        result: true,
        content: { exists: !!existingTransaction, transaction: existingTransaction || null },
        error: []
      });
    } catch (error: any) {
      ErrorLog.createErrorLog(error, 'Server', getErrorLocation("checkPaymentExists"));
      res.status(500).json({ result: false, content: [], error: ['Error al verificar pago'] });
    }
  };

  static getTransactionStatus = async (req: Request, res: Response) => {
    try {
      const { reference, bankCode, accountNumber, amount } = req.query;
      if (!reference || !bankCode) {
        return res.status(400).json({ result: false, content: [], error: ['La referencia y el código de banco son requeridos'] });
      }
      const transaction = await Transaction.findOne({
        where: { reference: reference as string },
        include: [{ model: Representative, as: 'representative', attributes: ['fullName', 'identityCard'] }]
      });
      if (!transaction) {
        return res.status(404).json({ result: false, content: [], error: ['Transacción no encontrada'] });
      }
      res.status(200).json({
        result: true,
        content: {
          id: transaction.id,
          type: transaction.type,
          amount: transaction.amount,
          amountUSD: transaction.amountUSD,
          status: transaction.status,
          reference: transaction.reference,
          description: transaction.description,
          createdAt: transaction.createdAt,
          updatedAt: transaction.updatedAt,
          representative: transaction.representative
        },
        error: []
      });
    } catch (error: any) {
      ErrorLog.createErrorLog(error, 'Server', getErrorLocation("getTransactionStatus"));
      res.status(500).json({ result: false, content: [], error: ['Error al obtener estado de transacción'] });
    }
  };

  static getRepresentativeByEmail = async (req: Request, res: Response) => {
    try {
      const { email } = req.query;
      if (!email) {
        return res.status(400).json({ result: false, content: [], error: ['Email es requerido'] });
      }
      const user = await UserLogin.findOne({ where: { usermail: String(email).trim().toLowerCase() }, attributes: ['id'] });
      if (!user) return res.status(404).json({ result: false, content: [], error: ['Usuario no encontrado'] });
      const representative = await Representative.findOne({ where: { userId: user.id } });
      if (!representative) return res.status(404).json({ result: false, content: [], error: ['No se encontró representante asociado a este usuario'] });
      res.json({
        result: true,
        content: {
          id: representative.id,
          fullName: representative.fullName,
          identityCard: representative.identityCard
        },
        error: []
      });
    } catch (error: any) {
      ErrorLog.createErrorLog(error, 'Server', getErrorLocation("getRepresentativeByEmail"));
      res.status(500).json({ result: false, content: [], error: ['Error al buscar representante'] });
    }
  };

  static getRecentTransactions = async (req: Request, res: Response) => {
    try {
      const limit = Number(req.query.limit) || 10;
      const transactions = await Transaction.findAll({
        limit,
        order: [['createdAt', 'DESC']],
        attributes: [
          'id', 'type', 'amount', 'amountUSD', 'bcvRate', 'description',
          'paymentMethod', 'reference', 'status', 'createdAt',
          'balanceBefore', 'balanceAfter', 'studentId', 'representativeId'
        ],
        include: [
          { model: Representative, as: 'representative', attributes: ['id', 'fullName', 'identityCard'] }
        ]
      });

      const formatted = transactions.map(t => {
        const paymentStatus = (t.type === TransactionType.DEPOSIT && (t.balanceAfter ?? 0) < 0) ? 'incompleto' : 'completo';
        return {
          id: t.id,
          date: t.createdAt ? new Date(t.createdAt).toLocaleDateString('es-VE') : 'N/A',
          representativeName: t.representative?.fullName || 'N/A',
          type: t.type,
          description: t.description,
          amount: t.amount,
          amountUSD: t.amountUSD,
          bcvRate: t.bcvRate,
          balanceAfter: t.balanceAfter,
          paymentStatus,
          status: t.status
        };
      });

      res.status(200).json({ result: true, content: formatted, error: [] });
    } catch (error: any) {
      ErrorLog.createErrorLog(error, 'Server', getErrorLocation("getRecentTransactions"));
      res.status(500).json({ result: false, content: [], error: ['Error al obtener transacciones recientes'] });
    }
  };

     static getAllTransactions = async (req: Request, res: Response) => {
    try {
      const {
        page = 1, limit = 20, representativeId, studentId,
        type, status, startDate, endDate, search, sortBy, sortOrder,
        createdByRole,
        balanceStatus,
        studentGrade,      // nuevo
        studentSection,    // nuevo
        paymentMethod,  // ⬅️ NUEVO
        reference,
      } = req.query;

      const offset = (Number(page) - 1) * Number(limit);
      const where: any = {};

      if (representativeId) where.representativeId = representativeId;
      if (studentId) where.studentId = studentId;
      if (type) where.type = type;
      if (paymentMethod) where.paymentMethod = paymentMethod;  // ⬅️ NUEVO
      if (reference && typeof reference === 'string' && reference.trim() !== '') {
        where.reference = { [Op.iLike]: `%${reference.trim()}%` };
      }
      if (status) where.status = status;

      if (startDate || endDate) {
        where.createdAt = {};
        if (startDate) where.createdAt[Op.gte] = new Date(startDate as string);
        if (endDate) where.createdAt[Op.lte] = new Date(endDate as string);
      }

      if (balanceStatus && balanceStatus !== 'all') {
        const reps = await Representative.findAll({
          include: [{ model: Student, as: 'students', attributes: ['balance'] }]
        });

        const repIds: string[] = [];
        reps.forEach((rep: any) => {
          const total = rep.students?.reduce((sum: number, s: any) => sum + (s.balance || 0), 0) || 0;
          if (balanceStatus === 'debtors' && total < 0) repIds.push(rep.id);
          if (balanceStatus === 'creditors' && total >= 0) repIds.push(rep.id);
        });

        where.representativeId = {
          [Op.in]: repIds.length > 0 ? repIds : ['00000000-0000-0000-0000-000000000000']
        };
      }

      if (search) {
        where[Op.or] = [
          { description: { [Op.iLike]: `%${search}%` } },
          { reference: { [Op.iLike]: `%${search}%` } },
          { '$representative.fullName$': { [Op.iLike]: `%${search}%` } },
          { '$student.fullName$': { [Op.iLike]: `%${search}%` } }
        ];
      }

      const order: any = [];
      if (sortBy && sortOrder) {
        const direction = String(sortOrder).toUpperCase() === 'DESC' ? 'DESC' : 'ASC';
        order.push([sortBy as string, direction]);
      } else {
        order.push(['createdAt', 'DESC']);
      }

      // Include de Student con filtros opcionales por grado y sección
      const studentInclude: any = {
        model: Student,
        as: 'student',
        attributes: ['id', 'fullName', 'currentGrade', 'section', 'balance'],
      };
      if (studentGrade || studentSection) {
        studentInclude.required = true;
        studentInclude.where = {};
        if (studentGrade) studentInclude.where.currentGrade = studentGrade;
        if (studentSection) studentInclude.where.section = studentSection;
      }

      const include: any[] = [
        studentInclude,
        { model: Representative, as: 'representative', attributes: ['id', 'fullName', 'identityCard'] },
        {
          model: UserLogin,
          as: 'creator',
          attributes: ['id', 'userlogin', 'username', 'nivel'],
          required: false,
        }
      ];

      if (createdByRole === 'admin' || createdByRole === 'representative') {
        include[2].required = true;
        include[2].where = {
          nivel: createdByRole === 'admin' ? 2 : 1,
        };
      } else if (createdByRole === 'system') {
        where.createdBy = null;
        where.type = { [Op.in]: ['fee', 'adjustment'] };
      }

      const { count, rows: transactions } = await Transaction.findAndCountAll({
        where,
        limit: Number(limit),
        offset,
        order,
        attributes: [
          'id', 'type', 'amount', 'amountUSD', 'bcvRate', 'description',
          'paymentMethod', 'reference', 'status', 'createdAt',
          'balanceBefore', 'balanceAfter', 'studentId', 'representativeId',
          'createdBy', 'metadata',
          'transactionDate', 'bankCode', 'paymentTime',
        ],
        include,
        distinct: true,
      });

      const formatted = transactions.map(t => {
        const paymentStatus = (t.type === TransactionType.DEPOSIT && (t.balanceAfter ?? 0) < 0) ? 'incompleto' : 'completo';
        const creatorAny = (t as any).creator;
        return {
          id: t.id,
          studentId: t.studentId, // ⬅️ AGREGAR ESTA LÍNEA
          type: t.type,
          amount: t.amount,
          amountUSD: t.amountUSD,
          bcvRate: t.bcvRate,
          description: t.description,
          paymentMethod: t.paymentMethod,
          reference: t.reference,
          status: t.status,
          paymentStatus,
          balanceAfter: t.balanceAfter,
          createdAt: t.createdAt,
          transactionDate: t.transactionDate,   // ⬅️ NUEVO
          bankCode: t.bankCode,                 // ⬅️ NUEVO
          paymentTime: t.paymentTime,           // ⬅️ NUEVO
          student: t.student,
          representative: t.representative,
          metadata: (t as any).metadata || null,
          creator: creatorAny ? {
            id: creatorAny.id,
            userlogin: creatorAny.userlogin,
            username: creatorAny.username,
            nivel: creatorAny.nivel,
            role: creatorAny.nivel === 2 ? 'admin' : creatorAny.nivel === 1 ? 'representative' : 'system',
          } : null,
        };
      });

      res.status(200).json({
        result: true,
        content: {
          transactions: formatted,
          pagination: {
            totalRecords: count,
            currentPage: Number(page),
            totalPages: Math.ceil(count / Number(limit)),
          }
        },
        error: []
      });
    } catch (error: any) {
      ErrorLog.createErrorLog(error, 'Server', getErrorLocation("getAllTransactions"));
      res.status(500).json({ result: false, content: [], error: ['Error al obtener transacciones'] });
    }
  };
    // ==================================================================
  // ESTADO DE CUENTA POR REPRESENTANTE
  // GET /private/balance/representative/:id/account-statement
  // ==================================================================
    static getStudentPendingItems = async (req: Request, res: Response) => {
    try {
      const { studentId } = req.params;
      if (Number(req.tokenData?.nivel) === 1) {
        const student = await Student.findByPk(studentId, {
          include: [{ model: Representative, as: 'representative', where: { userId: req.tokenData?.id } }],
        });
        if (!student) {
          return res.status(403).json({ result: false, content: [], error: ['No tiene acceso a este estudiante'] });
        }
      }
      const items = await FeeItem.findAll({
        where: { studentId, status: { [Op.ne]: 'cancelled' } },
        order: [
          [sequelize.literal("CASE WHEN category = 'MENSUALIDAD' THEN 0 ELSE 1 END"), 'ASC'],
          ['amountUSD', 'DESC'],
        ],
      });
      const hasMonthlyItems = items.some(item => item.category === 'MENSUALIDAD');
      if (!hasMonthlyItems) {
        return res.status(200).json({
          result: true,
          content: { requiresMigration: true, items: [] },
          error: [],
        });
      }
      const formatted = items.map((item: any) => ({
        id: item.id,
        periodKey: item.periodKey,
        category: item.category,
        description: item.description,
        amountUSD: BalanceController.roundUSD(Number(item.amountUSD)),
        paidUSD: BalanceController.roundUSD(Number(item.paidUSD)),
        remainingUSD: BalanceController.roundUSD(Number(item.amountUSD) - Number(item.paidUSD)),
        affectsProntoPago: item.affectsProntoPago,
        status: item.status,
      }));
      return res.status(200).json({
        result: true,
        content: { requiresMigration: false, items: formatted },
        error: [],
      });
    } catch (error: any) {
      ErrorLog.createErrorLog(error, 'Server', getErrorLocation('getStudentPendingItems'));
      return res.status(500).json({ result: false, content: [], error: [error.message] });
    }
  };

  static getRepresentativePendingItems = async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      if (Number(req.tokenData?.nivel) === 1) {
        const representative = await Representative.findOne({ where: { id, userId: req.tokenData?.id } });
        if (!representative) {
          return res.status(403).json({ result: false, content: [], error: ['No tiene acceso a este representante'] });
        }
      }
      const students = await Student.findAll({
        where: { representativeId: id },
        attributes: ['id', 'fullName'],
      });
      const studentsResult: any[] = [];
      for (const student of students) {
        const items = await FeeItem.findAll({
          where: { studentId: student.id, status: { [Op.ne]: 'cancelled' } },
          order: [
            [sequelize.literal("CASE WHEN category = 'MENSUALIDAD' THEN 0 ELSE 1 END"), 'ASC'],
            ['amountUSD', 'DESC'],
          ],
        });
        const hasMonthlyItems = items.some(item => item.category === 'MENSUALIDAD');
        studentsResult.push({
          studentId: student.id,
          fullName: student.fullName,
          requiresMigration: !hasMonthlyItems,
          items: !hasMonthlyItems ? [] : items.map((item: any) => ({
            id: item.id,
            periodKey: item.periodKey,
            category: item.category,
            description: item.description,
            amountUSD: BalanceController.roundUSD(Number(item.amountUSD)),
            paidUSD: BalanceController.roundUSD(Number(item.paidUSD)),
            remainingUSD: BalanceController.roundUSD(Number(item.amountUSD) - Number(item.paidUSD)),
            affectsProntoPago: item.affectsProntoPago,
            status: item.status,
          })),
        });
      }
      return res.status(200).json({
        result: true,
        content: { representativeId: id, students: studentsResult },
        error: [],
      });
    } catch (error: any) {
      ErrorLog.createErrorLog(error, 'Server', getErrorLocation('getRepresentativePendingItems'));
      return res.status(500).json({ result: false, content: [], error: [error.message] });
    }
  };

    static reallocatePaymentToItem = async (req: Request, res: Response) => {
    if (Number(req.tokenData?.nivel) !== 2) {
      return res.status(403).json({ result: false, content: [], error: ['Solo el administrador principal puede reasignar pagos'] });
    }
    const transaction = await sequelize.transaction();
    try {
      const { studentId, sourceItemId, targetFeeItemId, amountUSD, depositTransactionId, description } = req.body;
      const amount = BalanceController.roundUSD(Number(amountUSD));
      if (!studentId || !targetFeeItemId || amount <= 0) {
        await transaction.rollback();
        return res.status(400).json({ result: false, content: [], error: ['studentId, targetFeeItemId y amountUSD válidos son requeridos'] });
      }

      const student = await Student.findByPk(studentId, { transaction, lock: transaction.LOCK.UPDATE });
      if (!student) {
        await transaction.rollback();
        return res.status(404).json({ result: false, content: [], error: ['Estudiante no encontrado'] });
      }
      const items = await FeeItem.findAll({
        where: { studentId, status: { [Op.ne]: 'cancelled' } },
        order: [['id', 'ASC']],
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      const hasMonthlyItems = items.some(item => item.category === 'MENSUALIDAD');
      if (!hasMonthlyItems) {
        await transaction.rollback();
        return res.status(409).json({ result: false, content: [], error: ['El estudiante requiere migración de ítems'] });
      }
      const itemBalance = BalanceController.roundUSD(items.reduce(
        (sum, item) => sum + Number(item.paidUSD) - Number(item.amountUSD), 0
      ));
      if (itemBalance !== BalanceController.roundUSD(Number(student.balance))) {
        await transaction.rollback();
        return res.status(409).json({ result: false, content: [], error: ['Los ítems no coinciden con el saldo del estudiante; se requiere revisión'] });
      }
      const target = items.find(item => item.id === targetFeeItemId);
      if (!target) {
        await transaction.rollback();
        return res.status(400).json({ result: false, content: [], error: ['El ítem destino no existe o no pertenece al estudiante'] });
      }

      let source: FeeItem | undefined;
      if (sourceItemId) {
        source = items.find(item => item.id === sourceItemId);
      } else {
        source = items.find(isMigrationMarker) ||
          items.find(item => item.category === 'MENSUALIDAD' && Number(item.paidUSD) > 0) ||
          items.find(item => item.category === 'MENSUALIDAD');
      }
      if (!source) {
        await transaction.rollback();
        return res.status(400).json({ result: false, content: [], error: ['El ítem origen no existe o no pertenece al estudiante'] });
      }
      if (source.id === target.id) {
        await transaction.rollback();
        return res.status(400).json({ result: false, content: [], error: ['El origen y destino deben ser diferentes'] });
      }

      const sourcePaid = BalanceController.roundUSD(Number(source.paidUSD));
      const sourceAvailable = Math.max(0, sourcePaid);
      if (amount > sourceAvailable) {
        await transaction.rollback();
        return res.status(400).json({
          result: false,
          content: [],
          error: [`El monto excede el disponible en el origen (${sourceAvailable} USD)`],
        });
      }

      const targetRemaining = BalanceController.roundUSD(Number(target.amountUSD) - Number(target.paidUSD));
      if (amount > targetRemaining) {
        await transaction.rollback();
        return res.status(400).json({ result: false, content: [], error: ['El monto excede la deuda pendiente del ítem destino'] });
      }

      if (depositTransactionId) {
        const deposit = await Transaction.findOne({
          where: { id: depositTransactionId, type: TransactionType.DEPOSIT, status: TransactionStatus.COMPLETED },
          transaction,
        });
        const depositAllocations = await PaymentAllocation.findAll({
          where: { depositTransactionId, studentId, feeItemId: source.id },
          transaction,
        });
        const available = BalanceController.roundUSD(depositAllocations.reduce(
          (sum, allocation) => sum + Number(allocation.amountUSD), 0
        ));
        if (!deposit || available < amount) {
          await transaction.rollback();
          return res.status(400).json({ result: false, content: [], error: ['El depósito no tiene suficiente monto asignado al ítem origen'] });
        }
      }

      const newSourcePaid = BalanceController.roundUSD(sourcePaid - amount);
      await source.update({
        paidUSD: newSourcePaid,
        status: BalanceController.itemStatus(BalanceController.roundUSD(Number(source.amountUSD)), newSourcePaid),
      }, { transaction });

      const targetPaid = BalanceController.roundUSD(Number(target.paidUSD) + amount);
      await target.update({
        paidUSD: targetPaid,
        status: BalanceController.itemStatus(BalanceController.roundUSD(Number(target.amountUSD)), targetPaid),
      }, { transaction });

      await PaymentAllocation.create({
        depositTransactionId: depositTransactionId || null,
        feeItemId: source.id,
        studentId,
        amountUSD: -amount,
        createdBy: req.tokenData?.id || null,
        metadata: { reallocation: true, targetFeeItemId: target.id, description: description || null },
      }, { transaction });
      await PaymentAllocation.create({
        depositTransactionId: depositTransactionId || null,
        feeItemId: target.id,
        studentId,
        amountUSD: amount,
        createdBy: req.tokenData?.id || null,
        metadata: { reallocation: true, sourceItemId: source.id, description: description || null },
      }, { transaction });

      await AuditLog.create({
        userId: req.tokenData?.id,
        action: 'REALLOCATE_PAYMENT_TO_ITEM',
        details: {
          studentId,
          sourceItemId: source.id,
          targetFeeItemId: target.id,
          amountUSD: amount,
          depositTransactionId: depositTransactionId || null,
          timestamp: new Date().toISOString(),
        },
      }, { transaction });
      await transaction.commit();
      return res.status(200).json({
        result: true,
        content: {
          message: 'Pago reasignado entre ítems',
          studentId,
          sourceItemId: source.id,
          targetFeeItemId: target.id,
          amountUSD: amount,
          studentBalanceChanged: false,
        },
        error: [],
      });
    } catch (error: any) {
      await transaction.rollback();
      ErrorLog.createErrorLog(error, 'Server', getErrorLocation('reallocatePaymentToItem'));
      return res.status(500).json({ result: false, content: [], error: [error.message] });
    }
  };
  static getAccountStatement = async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { startDate, endDate, studentId } = req.query;

      const representative = await Representative.findByPk(id, {
        include: [
          { model: UserLogin, as: 'user', attributes: ['userlogin', 'usermail'] },
          {
            model: Student,
            as: 'students',
            attributes: ['id', 'fullName', 'identityCard', 'status', 'currentGrade', 'balance']
          }
        ]
      });

      if (!representative) {
        return res.status(404).json({ result: false, content: [], error: ['Representante no encontrado'] });
      }

      const where: any = { representativeId: id };
      if (studentId) where.studentId = studentId;
      if (startDate || endDate) {
        where.createdAt = {};
        if (startDate) where.createdAt[Op.gte] = new Date(startDate as string);
        if (endDate) where.createdAt[Op.lte] = new Date(endDate as string);
      }

      const transactions = await Transaction.findAll({
        where,
        order: [['createdAt', 'ASC']],
        attributes: [
          'id', 'type', 'amount', 'amountUSD', 'bcvRate', 'description',
          'paymentMethod', 'reference', 'status', 'createdAt',
          'balanceBefore', 'balanceAfter', 'studentId'
        ],
        include: [
          { model: Student, as: 'student', attributes: ['id', 'fullName'] }
        ]
      });

      let totalCargosUSD = 0;
      let totalAbonosUSD = 0;
      let totalCargosBs = 0;
      let totalAbonosBs = 0;

      transactions.forEach((t: any) => {
        if (t.type === 'deposit') {
          totalAbonosUSD += t.amountUSD || 0;
          totalAbonosBs += t.amount || 0;
        } else if (t.type === 'fee') {
          totalCargosUSD += t.amountUSD || 0;
          totalCargosBs += t.amount || 0;
        } else if (t.type === 'adjustment') {
          // Ajuste a favor: considerarlo abono
          totalAbonosUSD += t.amountUSD || 0;
          totalAbonosBs += t.amount || 0;
        }
      });

      const totalBalanceUSD =
        representative.students?.reduce((sum, s) => sum + (s.balance || 0), 0) || 0;

      res.status(200).json({
        result: true,
        content: {
          representative: {
            id: representative.id,
            fullName: representative.fullName,
            identityCard: representative.identityCard,
            phone: representative.phone,
            email: representative.user?.usermail || '',
            balanceUSD: Math.round(totalBalanceUSD * 100) / 100,
            students: representative.students || []
          },
          summary: {
            totalCargosUSD: Math.round(totalCargosUSD * 100) / 100,
            totalAbonosUSD: Math.round(totalAbonosUSD * 100) / 100,
            totalCargosBs: Math.round(totalCargosBs * 100) / 100,
            totalAbonosBs: Math.round(totalAbonosBs * 100) / 100,
            saldoFinalUSD: Math.round(totalBalanceUSD * 100) / 100,
            transactionCount: transactions.length,
          },
          transactions: transactions.map((t: any) => ({
            id: t.id,
            type: t.type,
            amount: t.amount,
            amountUSD: t.amountUSD,
            bcvRate: t.bcvRate,
            description: t.description,
            paymentMethod: t.paymentMethod,
            reference: t.reference,
            status: t.status,
            createdAt: t.createdAt,
            balanceAfter: t.balanceAfter,
            student: t.student,
          })),
        },
        error: []
      });
    } catch (error: any) {
      ErrorLog.createErrorLog(error, 'Server', getErrorLocation("getAccountStatement"));
      res.status(500).json({ result: false, content: [], error: ['Error al obtener estado de cuenta'] });
    }
  };
    // ==================================================================
  // RANKING DE ESTUDIANTES (deudores / al día)
  // GET /private/balance/students-ranking
  // ==================================================================
    static getStudentsRanking = async (req: Request, res: Response) => {
    try {
      const {
        type = 'debtors',           // 'debtors' | 'creditors' | 'up_to_date' | 'all'
        search = '',
        representativeId,
        grade,
        section,
        page = 1,
        limit = 20,
        sortOrder = 'desc',          // 'asc' | 'desc' respecto al campo balance
      } = req.query;

      const offset = (Number(page) - 1) * Number(limit);
      const where: any = {};

      if (grade) where.currentGrade = grade;
      if (section) where.section = section;
      if (representativeId) where.representativeId = representativeId;

      // 🔥 AQUÍ ESTÁ LA LÓGICA NUEVA
      if (type === 'debtors') {
        where.balance = { [Op.lt]: -1 }; // Estrictamente deudores (más de $1 de deuda)
      } else if (type === 'creditors') {
        where.balance = { [Op.gt]: 0 }; // Saldo a favor (positivo)
      } else if (type === 'up_to_date') {
        where.balance = { [Op.gte]: -1, [Op.lte]: 0 }; // Al día: entre -1 y 0
      }
      // Si type es 'all', no se aplica filtro de balance.

      if (search && typeof search === 'string' && search.trim()) {
        where[Op.or] = [
          { fullName: { [Op.iLike]: `%${search}%` } },
          { identityCard: { [Op.iLike]: `%${search}%` } },
          { '$representative.fullName$': { [Op.iLike]: `%${search}%` } },
          { '$representative.identityCard$': { [Op.iLike]: `%${search}%` } },
        ];
      }

      const direction = String(sortOrder).toLowerCase() === 'asc' ? 'ASC' : 'DESC';

      const include: any[] = [{
        model: Representative,
        as: 'representative',
        attributes: ['id', 'fullName', 'identityCard'],
        required: true,
      }];

      const { count, rows } = await Student.findAndCountAll({
        where,
        limit: Number(limit),
        offset,
        order: [['balance', direction]],
        attributes: ['id', 'fullName', 'identityCard', 'currentGrade', 'section', 'status', 'balance', 'representativeId'],
        include,
        distinct: true,
      });

      const students = rows.map((s: any) => ({
        id: s.id,
        fullName: s.fullName,
        identityCard: s.identityCard,
        currentGrade: s.currentGrade || 'Sin grado',
        section: s.section || '-',
        status: s.status,
        balanceUSD: Math.round((s.balance || 0) * 100) / 100,
        representativeId: s.representative?.id,
        representativeName: s.representative?.fullName || '—',
        representativeIdentityCard: s.representative?.identityCard || '',
      }));

      // Resumen con los mismos filtros (sin paginación)
      const allFiltered = await Student.findAll({
        where,
        attributes: ['balance'],
        include,
      });

      let totalDebtUSD = 0, totalCreditUSD = 0, countDebtors = 0, countCreditors = 0;
      allFiltered.forEach((s: any) => {
        const b = s.balance || 0;
        if (b < -1) { totalDebtUSD += Math.abs(b); countDebtors++; }
        else if (b > 0) { totalCreditUSD += b; countCreditors++; }
      });

      res.status(200).json({
        result: true,
        content: {
          students,
          pagination: {
            totalRecords: count,
            currentPage: Number(page),
            totalPages: Math.ceil(count / Number(limit)),
            pageSize: Number(limit),
          },
          summary: {
            totalDebtUSD: Math.round(totalDebtUSD * 100) / 100,
            totalCreditUSD: Math.round(totalCreditUSD * 100) / 100,
            countDebtors,
            countCreditors,
          },
        },
        error: [],
      });
    } catch (error: any) {
      ErrorLog.createErrorLog(error, 'Server', getErrorLocation("getStudentsRanking"));
      res.status(500).json({ result: false, content: [], error: ['Error al obtener ranking de estudiantes'] });
    }
  };
}
