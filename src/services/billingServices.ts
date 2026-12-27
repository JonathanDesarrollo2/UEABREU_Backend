import Student from "../database/models/student";
import Transaction, {
  TransactionType,
  TransactionStatus,
  PaymentMethod,
} from "../database/models/transaction";
import sequelize from "../database/config";
import { Op, Transaction as SequelizeTransaction } from "sequelize";
import { BankAPI } from "../bank/bank-api";
import SchoolFee from "../database/models/ScoolFee";
import { getCurrentDate } from "../utility/dateHelper";
import ExchangeRate from "../database/models/exchangeRate";
import FeeItem, { isMigrationMarker } from "../database/models/feeItem";
import PaymentAllocation from "../database/models/paymentAllocation";

export class BillingService {

  private static roundUSD(value: number): number {
    return Math.round((Number(value) || 0) * 100) / 100;
  }

  private static feeItemStatus(amount: number, paid: number): string {
    const remaining = this.roundUSD(amount - paid);
    if (remaining < 0) return 'credit';
    if (remaining === 0) return 'paid';
    if (paid > 0) return 'partial';
    return 'pending';
  }

  public static async ensureFeeItem(params: {
    studentId: string;
    representativeId: string;
    periodKey: string;
    category: string;
    description: string;
    amountUSD: number;
    affectsProntoPago: boolean;
    sourceTransactionId?: string | null;
    transaction?: any;
  }): Promise<FeeItem> {
    const existing = await FeeItem.findOne({
      where: {
        studentId: params.studentId,
        periodKey: params.periodKey,
        category: params.category,
        description: params.description,
        status: { [Op.ne]: 'cancelled' },
      },
      transaction: params.transaction,
    });
    if (existing) return existing;
    if (params.category === 'MENSUALIDAD' && !params.transaction) {
      throw new Error('La creación de mensualidades requiere una transacción');
    }
    const item = await FeeItem.create({
      studentId: params.studentId,
      representativeId: params.representativeId,
      periodKey: params.periodKey,
      category: params.category,
      description: params.description,
      amountUSD: this.roundUSD(params.amountUSD),
      paidUSD: 0,
      affectsProntoPago: params.affectsProntoPago,
      status: params.amountUSD > 0 ? 'pending' : 'paid',
      sourceTransactionId: params.sourceTransactionId || null,
      metadata: {},
    }, { transaction: params.transaction });
    if (params.category === 'MENSUALIDAD') {
      const previous = await FeeItem.findAll({
        where: {
          studentId: params.studentId,
          category: 'MENSUALIDAD',
          status: { [Op.ne]: 'cancelled' },
        },
        order: [['periodKey', 'ASC'], ['id', 'ASC']],
        transaction: params.transaction,
        lock: params.transaction.LOCK.UPDATE,
      });
      if (previous.length > 0) {
        let remaining = this.roundUSD(Number(item.amountUSD) - Number(item.paidUSD));
        for (const source of previous) {
          if (source.id === item.id || (source.periodKey !== 'LEGACY_MENSUALIDAD' && source.periodKey >= item.periodKey)) continue;
          const credit = Math.max(0, this.roundUSD(Number(source.paidUSD) - Number(source.amountUSD)));
          const transfer = Math.min(remaining, credit);
          if (transfer <= 0) continue;
          const sourcePaid = this.roundUSD(Number(source.paidUSD) - transfer);
          const itemPaid = this.roundUSD(Number(item.paidUSD) + transfer);
          await source.update({
            paidUSD: sourcePaid,
            status: this.feeItemStatus(Number(source.amountUSD), sourcePaid),
          }, { transaction: params.transaction });
          await item.update({
            paidUSD: itemPaid,
            status: this.feeItemStatus(Number(item.amountUSD), itemPaid),
          }, { transaction: params.transaction });
          await PaymentAllocation.bulkCreate([
            { studentId: params.studentId, feeItemId: source.id, amountUSD: -transfer,
              metadata: { monthlyCreditTransfer: true, targetFeeItemId: item.id } },
            { studentId: params.studentId, feeItemId: item.id, amountUSD: transfer,
              metadata: { monthlyCreditTransfer: true, sourceFeeItemId: source.id } },
          ], { transaction: params.transaction });
          remaining = this.roundUSD(remaining - transfer);
          if (remaining <= 0) break;
        }
      }
    }
    return item;
  }

  private static async chargeAugust2027Remaining(
    student: Student,
    representativeId: string,
    balance: number,
    usdHalf: number,
    bcvRate: number,
    t: SequelizeTransaction,
    force: boolean = false
  ): Promise<boolean> {
    if (!student.hasPaidInscription && !force) return false;
    const alreadyComplete = await Transaction.findOne({
      where: {
        studentId: student.id,
        type: TransactionType.FEE,
        description: { [Op.in]: [
          "Mensualidad Agosto 2027 (pago completo)",
          "Mensualidad Agosto 2027 (50% restante)",
          "Segundo 50% mensualidad Agosto 2027",
        ] },
      },
      transaction: t,
    });
    if (alreadyComplete) return false;

    const paidHalf = await Transaction.findOne({
      where: {
        studentId: student.id,
        type: TransactionType.FEE,
        description: "Anticipo 50% mensualidad Agosto 2027",
      },
      transaction: t,
    });
    if (!paidHalf && !force) return false;
    if (!Number.isFinite(usdHalf) || usdHalf <= 0) {
      throw new Error("Monto del anticipo de Agosto 2027 inválido");
    }

    const inscriptionTx = await Transaction.create({
      studentId: student.id,
      representativeId,
      type: TransactionType.FEE,
      amount: Math.round(usdHalf * bcvRate * 100) / 100,
      amountUSD: usdHalf,
      bcvRate,
      description: "Mensualidad Agosto 2027 (50% restante)",
      paymentMethod: PaymentMethod.CASH,
      status: TransactionStatus.COMPLETED,
      balanceBefore: balance,
      balanceAfter: balance - usdHalf,
    }, { transaction: t });
    await this.ensureFeeItem({
      studentId: student.id!,
      representativeId,
      periodKey: 'AGOSTO_2027_50',
      category: 'AGOSTO_2027',
      description: 'Mensualidad Agosto 2027 (50% restante)',
      amountUSD: usdHalf,
      affectsProntoPago: false,
      sourceTransactionId: inscriptionTx.id,
      transaction: t,
    });
    return true;
  }

  public static async applyAugust2027Remaining(
    studentId: string,
    usdHalf: number,
    bcvRate: number,
    t: SequelizeTransaction,
    force: boolean = false
  ): Promise<boolean> {
    const student = await Student.findByPk(studentId, { transaction: t, lock: t.LOCK.UPDATE });
    if (!student) throw new Error("Estudiante no encontrado");
    if (!student.representativeId) throw new Error("Estudiante sin representante");
    const balance = student.balance || 0;
    const applied = await this.chargeAugust2027Remaining(
      student, student.representativeId, balance, usdHalf, bcvRate, t, force
    );
    if (applied) await student.update({ balance: balance - usdHalf }, { transaction: t });
    return applied;
  }

  public static async getCurrentBCVRate(): Promise<number> {
    const today = await this.getCaracasDate();

    // 1) Buscar tasa de HOY en la BD
    const stored = await ExchangeRate.findOne({ where: { effectiveDate: today } });
    if (stored?.rate && Number(stored.rate) > 0) {
      return Number(stored.rate);
    }

    // 2) No existe → consultar al banco y guardar
    try {
      const bankAPI = new BankAPI();
      const bcvRate = await bankAPI.getBCVRate();

      if (!bcvRate.PriceRateBCV || bcvRate.PriceRateBCV <= 0) {
        throw new Error('El banco devolvió una tasa inválida');
      }

      const [record] = await ExchangeRate.findOrCreate({
        where: { effectiveDate: today },
        defaults: {
          effectiveDate: today,
          rate: bcvRate.PriceRateBCV,
          fetchedAt: new Date(),
          source: 'BNC-autofetch',
        },
      });

      console.log(`📈 Tasa BCV auto-guardada para ${today}: ${record.rate} Bs/USD`);
      return Number(record.rate);
    } catch (error: any) {
      console.error('⚠️ Error al auto-consultar tasa BCV:', error.message);
    }

    throw new Error(
      `No existe una tasa registrada para la fecha ${today} y no se pudo consultar al banco`
    );
  }

  private static async getCaracasDate(): Promise<string> {
    const simulated = process.env.SIMULATED_DATE;
    if (simulated) return simulated.slice(0, 10);
    return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Caracas' });
  }

  /** Obtiene la tasa guardada para la fecha valor. Si no existe y es HOY, la consulta al banco y la guarda. */
  public static async getRateForDate(date: string): Promise<number> {
    // 1) Buscar en la BD
    const stored = await ExchangeRate.findOne({ where: { effectiveDate: date } });
    if (stored?.rate && Number(stored.rate) > 0) {
      return Number(stored.rate);
    }

    // 2) Si no existe Y la fecha es HOY → auto-consultar al banco y guardar
    const today = await this.getCaracasDate();
    if (date === today) {
      try {
        const bankAPI = new BankAPI();
        const bcvRate = await bankAPI.getBCVRate();

        if (bcvRate.PriceRateBCV && bcvRate.PriceRateBCV > 0) {
          const [record] = await ExchangeRate.findOrCreate({
            where: { effectiveDate: date },
            defaults: {
              effectiveDate: date,
              rate: bcvRate.PriceRateBCV,
              fetchedAt: new Date(),
              source: 'BNC-autofetch',
            },
          });

          console.log(`📈 Tasa auto-guardada para ${date}: ${record.rate} Bs/USD`);
          return Number(record.rate);
        }
      } catch (err: any) {
        console.error(`⚠️ Error al auto-consultar tasa para ${date}:`, err.message);
      }
    }

    throw new Error(`No existe una tasa registrada para la fecha ${date}`);
  }

  /**
   * Solo este método consulta al BNC. El cron lo ejecuta a las 18:00 y la
   * tasa recibida queda vigente desde el día siguiente.
   */
  public static async refreshDailyBCVRate(): Promise<ExchangeRate> {
    const today = await this.getCaracasDate();
    const effective = new Date(`${today}T00:00:00Z`);
    effective.setUTCDate(effective.getUTCDate() + 1);
    const effectiveDate = effective.toISOString().slice(0, 10);
    const existing = await ExchangeRate.findOne({ where: { effectiveDate } });
    if (existing) return existing;

    const bankAPI = new BankAPI();
    const timeoutPromise = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('Timeout al obtener tasa BCV')), 10000)
    );
    const bcvRate = await Promise.race([bankAPI.getBCVRate(), timeoutPromise]);
    if (!bcvRate.PriceRateBCV || bcvRate.PriceRateBCV <= 0) throw new Error('El banco devolvió una tasa inválida');
    return ExchangeRate.create({
      effectiveDate,
      rate: bcvRate.PriceRateBCV,
      fetchedAt: new Date(),
      source: 'BNC'
    });
  }

  /** Inicializa la fecha actual una sola vez si una instalación aún no tiene historial. */
  public static async ensureCurrentRate(): Promise<ExchangeRate> {
    const today = await this.getCaracasDate();
    const existing = await ExchangeRate.findOne({ where: { effectiveDate: today } });
    if (existing) return existing;
    const bankAPI = new BankAPI();
    const bcvRate = await bankAPI.getBCVRate();
    return ExchangeRate.create({ effectiveDate: today, rate: bcvRate.PriceRateBCV, fetchedAt: new Date(), source: 'BNC-bootstrap' });
  }

  private static async getSchoolFees(): Promise<SchoolFee> {
    let fee = await SchoolFee.findOne({ where: { schoolYear: '2026-2027' } });
    if (!fee) {
      fee = await SchoolFee.create({
        schoolYear: '2026-2027',
        inscriptionFeeUSD: 80,
        monthlyFeeUSD: 100,
        prontoPagoDiscount: 10,
        prontoPagoDeadlineDay: 10,
        administrativeFeeUSD: 20,
        august2027HalfPaymentUSD: 45,
        monthlyFeeStartDate: '2026-09-01',
        inscriptionStartDate: '2026-07-15',
        inscriptionEndDate: '2026-10-01',
        schoolYearEndDate: '2027-06-30',
      });
    }
    return fee;
  }

  // ========================================================================
  // FUNCIÓN PRINCIPAL
  // ========================================================================
  public static async applyFeesBasedOnAdmission(
    studentId: string,
    representativeId: string,
    externalTransaction?: any
  ) {
    const t = externalTransaction || await sequelize.transaction();
    try {
      const student = await Student.findByPk(studentId, { transaction: t, lock: t.LOCK.UPDATE });
      if (!student) {
        if (!externalTransaction) await t.rollback();
        throw new Error('Estudiante no encontrado');
      }

      const fees = await this.getSchoolFees();
      const schoolStartDate = new Date(fees.monthlyFeeStartDate!);
      const admissionDate = student.admissionDate ? new Date(student.admissionDate) : new Date();
      const isNewStudent = admissionDate >= schoolStartDate;

      const bcvRate = await this.getCurrentBCVRate();
      let currentBalanceUSD = student.balance || 0;

      const monthNames = [
        "Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio",
        "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre",
      ];

      // ================================================================
      // 🔥 LÓGICA ESPECIAL AÑO 2026-2027
      // ================================================================
      if (fees.schoolYear === '2026-2027') {
        const today = await getCurrentDate();
        const currentYear = today.getFullYear();
        const currentMonth = today.getMonth();

        // ── Septiembre 2026: NADA ────────────────────────────────
        if (currentYear === 2026 && currentMonth === 8) {
          await student.update({ balance: currentBalanceUSD }, { transaction: t });
          if (!externalTransaction) await t.commit();
          return;
        }

        // ── Primeros 10 días de octubre 2026: SOLO mensualidad de octubre ──
        const isFirstWeekOfOctober2026 =
          currentYear === 2026 && currentMonth === 9 && today.getDate() <= 10;

        if (isFirstWeekOfOctober2026) {
          const descOct = `Mensualidad ${monthNames[9]} 2026`;
          const existingOct = await Transaction.findOne({
            where: {
              studentId: student.id,
              type: TransactionType.FEE,
              description: descOct,
              createdAt: {
                [Op.gte]: new Date(2026, 9, 1),
                [Op.lt]: new Date(2026, 10, 1)
              }
            },
            transaction: t,
          });

          if (!existingOct) {
            const exoneration = student.exonerationPercent || 0;
            let monthlyUSD = fees.monthlyFeeUSD! * (1 - exoneration / 100);
            monthlyUSD = Math.round(monthlyUSD * 100) / 100;
            const monthlyBS = Math.round(monthlyUSD * bcvRate * 100) / 100;

            const adminTx = await Transaction.create({
              studentId: student.id,
              representativeId,
              type: TransactionType.FEE,
              amount: monthlyBS,
              amountUSD: monthlyUSD,
              bcvRate,
              description: descOct,
              paymentMethod: PaymentMethod.CASH,
              status: TransactionStatus.COMPLETED,
              balanceBefore: currentBalanceUSD,
              balanceAfter: currentBalanceUSD - monthlyUSD,
            }, { transaction: t });
            currentBalanceUSD -= monthlyUSD;
          }

          await student.update({ balance: currentBalanceUSD }, { transaction: t });
          if (!externalTransaction) await t.commit();
          return;
        }

        // ¿Es diciembre 2026 o posterior? → cobrar 100% agosto 2027
        const isDecOrLater = (currentYear === 2026 && currentMonth >= 11) || currentYear > 2026;

        // ── 1. INSCRIPCIÓN + ADMIN + AGOSTO 2027 ──────────────────
        if (!student.hasPaidInscription) {
          // Inscripción
          const usdInscr = fees.inscriptionFeeUSD!;
          const bsInscr = Math.round(usdInscr * bcvRate * 100) / 100;
          const inscriptionTx = await Transaction.create({
            studentId: student.id,
            representativeId,
            type: TransactionType.FEE,
            amount: bsInscr,
            amountUSD: usdInscr,
            bcvRate,
            description: "Inscripción año escolar 2026-2027",
            paymentMethod: PaymentMethod.CASH,
            status: TransactionStatus.COMPLETED,
            balanceBefore: currentBalanceUSD,
            balanceAfter: currentBalanceUSD - usdInscr,
          }, { transaction: t });
          currentBalanceUSD -= usdInscr;
          await this.ensureFeeItem({
            studentId: student.id!,
            representativeId,
            periodKey: 'INSCRIPCION_2026_2027',
            category: 'INSCRIPCION',
            description: 'Inscripción año escolar 2026-2027',
            amountUSD: usdInscr,
            affectsProntoPago: false,
            sourceTransactionId: inscriptionTx.id,
            transaction: t,
          });

          // Admin (solo NUEVOS)
          if (isNewStudent) {
            const usdAdmin = fees.administrativeFeeUSD!;
            const bsAdmin = Math.round(usdAdmin * bcvRate * 100) / 100;
            const adminTx = await Transaction.create({
              studentId: student.id,
              representativeId,
              type: TransactionType.FEE,
              amount: bsAdmin,
              amountUSD: usdAdmin,
              bcvRate,
              description: "Gasto administrativo (nuevo ingreso)",
              paymentMethod: PaymentMethod.CASH,
              status: TransactionStatus.COMPLETED,
              balanceBefore: currentBalanceUSD,
              balanceAfter: currentBalanceUSD - usdAdmin,
            }, { transaction: t });
            currentBalanceUSD -= usdAdmin;
            await this.ensureFeeItem({
              studentId: student.id!,
              representativeId,
              periodKey: 'ADMIN_2026_2027',
              category: 'ADMINISTRATIVO',
              description: 'Gasto administrativo (nuevo ingreso)',
              amountUSD: usdAdmin,
              affectsProntoPago: false,
              sourceTransactionId: adminTx.id,
              transaction: t,
            });
          }

          // Agosto 2027 (100% si es dic+, 50% si es antes)
          if (isDecOrLater) {
            const usdFull = Math.round(fees.august2027HalfPaymentUSD! * 2 * 100) / 100;
            const bsFull = Math.round(usdFull * bcvRate * 100) / 100;
            const inscriptionTx = await Transaction.create({
              studentId: student.id,
              representativeId,
              type: TransactionType.FEE,
              amount: bsFull,
              amountUSD: usdFull,
              bcvRate,
              description: "Mensualidad Agosto 2027 (pago completo)",
              paymentMethod: PaymentMethod.CASH,
              status: TransactionStatus.COMPLETED,
              balanceBefore: currentBalanceUSD,
              balanceAfter: currentBalanceUSD - usdFull,
            }, { transaction: t });
            currentBalanceUSD -= usdFull;
            await this.ensureFeeItem({
              studentId: student.id!,
              representativeId,
              periodKey: 'AGOSTO_2027_50',
              category: 'AGOSTO_2027',
              description: 'Mensualidad Agosto 2027 (pago completo)',
              amountUSD: usdFull,
              affectsProntoPago: false,
              sourceTransactionId: inscriptionTx.id,
              transaction: t,
            });
          } else {
            const usdHalf = fees.august2027HalfPaymentUSD!;
            const bsHalf = Math.round(usdHalf * bcvRate * 100) / 100;
            const augustHalfTx = await Transaction.create({
              studentId: student.id,
              representativeId,
              type: TransactionType.FEE,
              amount: bsHalf,
              amountUSD: usdHalf,
              bcvRate,
              description: "Anticipo 50% mensualidad Agosto 2027",
              paymentMethod: PaymentMethod.CASH,
              status: TransactionStatus.COMPLETED,
              balanceBefore: currentBalanceUSD,
              balanceAfter: currentBalanceUSD - usdHalf,
            }, { transaction: t });
            currentBalanceUSD -= usdHalf;
            await this.ensureFeeItem({
              studentId: student.id!,
              representativeId,
              periodKey: 'AGOSTO_2027_50',
              category: 'AGOSTO_2027',
              description: 'Anticipo 50% mensualidad Agosto 2027',
              amountUSD: usdHalf,
              affectsProntoPago: false,
              sourceTransactionId: augustHalfTx.id,
              transaction: t,
            });
          }

          await student.update({ hasPaidInscription: true }, { transaction: t });
        }

        if (student.hasPaidInscription && isDecOrLater) {
          const usdHalf = Number(fees.august2027HalfPaymentUSD);
          if (await this.chargeAugust2027Remaining(student, representativeId, currentBalanceUSD, usdHalf, bcvRate, t)) {
            currentBalanceUSD -= usdHalf;
          }
        }

        // ── 2. MENSUALIDADES ──────────────────────────────────────
        const startDate = isNewStudent
          ? new Date(currentYear, currentMonth, 1)
          : new Date(2026, 8, 1);

        const endDate = new Date(currentYear, currentMonth + 1, 0);
        const cursor = new Date(startDate);

        while (cursor <= endDate) {
          const y = cursor.getFullYear();
          const m = cursor.getMonth();

          // Agosto nunca se cobra como mensualidad
          if (m === 7) {
            cursor.setMonth(cursor.getMonth() + 1);
            continue;
          }

          const desc = `Mensualidad ${monthNames[m]} ${y}`;
          const existing = await Transaction.findOne({
            where: {
              studentId: student.id,
              type: TransactionType.FEE,
              description: desc,
              createdAt: {
                [Op.gte]: new Date(y, m, 1),
                [Op.lt]: new Date(y, m + 1, 1)
              }
            },
            transaction: t,
          });

          if (!existing) {
            const exoneration = student.exonerationPercent || 0;
            let monthlyUSD = fees.monthlyFeeUSD! * (1 - exoneration / 100);
            monthlyUSD = Math.round(monthlyUSD * 100) / 100;
            const monthlyBS = Math.round(monthlyUSD * bcvRate * 100) / 100;

             const monthlyTx = await Transaction.create({
              studentId: student.id,
              representativeId,
              type: TransactionType.FEE,
              amount: monthlyBS,
              amountUSD: monthlyUSD,
              bcvRate,
              description: desc,
              paymentMethod: PaymentMethod.CASH,
              status: TransactionStatus.COMPLETED,
              balanceBefore: currentBalanceUSD,
              balanceAfter: currentBalanceUSD - monthlyUSD,
            }, { transaction: t });
            currentBalanceUSD -= monthlyUSD;
            if (y > 2026) {
              await this.ensureFeeItem({
                studentId: student.id!,
                representativeId,
                periodKey: `${y}-${String(m + 1).padStart(2, '0')}`,
                category: 'MENSUALIDAD',
                description: desc,
                amountUSD: monthlyUSD,
                affectsProntoPago: true,
                sourceTransactionId: monthlyTx.id,
                transaction: t,
              });
            }
          }

          cursor.setMonth(cursor.getMonth() + 1);
        }

        await student.update({ balance: currentBalanceUSD }, { transaction: t });
        if (!externalTransaction) await t.commit();
        return;
      }
      // ================================================================

      // ── Lógica de respaldo para otros años ──
      if (isNewStudent) {
        if (!student.hasPaidInscription) {
          const usd = fees.inscriptionFeeUSD!;
          const bs = Math.round(usd * bcvRate * 100) / 100;
           const inscriptionTx = await Transaction.create({
            studentId: student.id,
            representativeId,
            type: TransactionType.FEE,
            amount: bs,
            amountUSD: usd,
            bcvRate,
            description: "Inscripción año escolar 2026-2027",
            paymentMethod: PaymentMethod.CASH,
            status: TransactionStatus.COMPLETED,
            balanceBefore: currentBalanceUSD,
            balanceAfter: currentBalanceUSD - usd,
          }, { transaction: t });
          currentBalanceUSD -= usd;
          await this.ensureFeeItem({
            studentId: student.id!,
            representativeId,
            periodKey: 'INSCRIPCION_2026_2027',
            category: 'INSCRIPCION',
            description: 'Inscripción año escolar 2026-2027',
            amountUSD: usd,
            affectsProntoPago: false,
            sourceTransactionId: inscriptionTx.id,
            transaction: t,
          });

          const usdAdmin = fees.administrativeFeeUSD!;
          const bsAdmin = Math.round(usdAdmin * bcvRate * 100) / 100;
          const adminTx = await Transaction.create({
            studentId: student.id,
            representativeId,
            type: TransactionType.FEE,
            amount: bsAdmin,
            amountUSD: usdAdmin,
            bcvRate,
            description: "Gasto administrativo (nuevo ingreso)",
            paymentMethod: PaymentMethod.CASH,
            status: TransactionStatus.COMPLETED,
            balanceBefore: currentBalanceUSD,
            balanceAfter: currentBalanceUSD - usdAdmin,
          }, { transaction: t });
          currentBalanceUSD -= usdAdmin;
          await this.ensureFeeItem({
            studentId: student.id!,
            representativeId,
            periodKey: 'ADMIN_2026_2027',
            category: 'ADMINISTRATIVO',
            description: 'Gasto administrativo (nuevo ingreso)',
            amountUSD: usdAdmin,
            affectsProntoPago: false,
            sourceTransactionId: adminTx.id,
            transaction: t,
          });

          const usdAgo = fees.august2027HalfPaymentUSD!;
          const bsAgo = Math.round(usdAgo * bcvRate * 100) / 100;
          const augustTx = await Transaction.create({
            studentId: student.id,
            representativeId,
            type: TransactionType.FEE,
            amount: bsAgo,
            amountUSD: usdAgo,
            bcvRate,
            description: "Anticipo 50% mensualidad Agosto 2027",
            paymentMethod: PaymentMethod.CASH,
            status: TransactionStatus.COMPLETED,
            balanceBefore: currentBalanceUSD,
            balanceAfter: currentBalanceUSD - usdAgo,
          }, { transaction: t });
          currentBalanceUSD -= usdAgo;
          await this.ensureFeeItem({
            studentId: student.id!,
            representativeId,
            periodKey: 'AGOSTO_2027_50',
            category: 'AGOSTO_2027',
            description: 'Anticipo 50% mensualidad Agosto 2027',
            amountUSD: usdAgo,
            affectsProntoPago: false,
            sourceTransactionId: augustTx.id,
            transaction: t,
          });

          await student.update({ hasPaidInscription: true }, { transaction: t });
        }

        const today = await getCurrentDate();
        if (today >= schoolStartDate) {
          const year = today.getFullYear();
          const month = today.getMonth();
          const desc = `Mensualidad ${monthNames[month]} ${year}`;
          const existing = await Transaction.findOne({
            where: {
              studentId: student.id,
              type: TransactionType.FEE,
              description: desc,
              createdAt: {
                [Op.gte]: new Date(year, month, 1),
                [Op.lt]: new Date(year, month + 1, 1)
              }
            },
            transaction: t,
          });
          if (!existing) {
            const exoneration = student.exonerationPercent || 0;
            let monthlyUSD = fees.monthlyFeeUSD! * (1 - exoneration / 100);
            monthlyUSD = Math.round(monthlyUSD * 100) / 100;
            const monthlyBS = Math.round(monthlyUSD * bcvRate * 100) / 100;
            const monthlyTx = await Transaction.create({
              studentId: student.id,
              representativeId,
              type: TransactionType.FEE,
              amount: monthlyBS,
              amountUSD: monthlyUSD,
              bcvRate,
              description: desc,
              paymentMethod: PaymentMethod.CASH,
              status: TransactionStatus.COMPLETED,
              balanceBefore: currentBalanceUSD,
              balanceAfter: currentBalanceUSD - monthlyUSD,
            }, { transaction: t });
            currentBalanceUSD -= monthlyUSD;
            if (year > 2026) {
              await this.ensureFeeItem({
                studentId: student.id!,
                representativeId,
                periodKey: `${year}-${String(month + 1).padStart(2, '0')}`,
                category: 'MENSUALIDAD',
                description: desc,
                amountUSD: monthlyUSD,
                affectsProntoPago: true,
                sourceTransactionId: monthlyTx.id,
                transaction: t,
              });
            }
          }
        }

        await student.update({ balance: currentBalanceUSD }, { transaction: t });
      } else {
        const today = await getCurrentDate();
        if (today >= schoolStartDate) {
          const cursor = new Date(schoolStartDate);
          while (cursor <= today) {
            const year = cursor.getFullYear();
            const month = cursor.getMonth();
            const desc = `Mensualidad ${monthNames[month]} ${year}`;
            const existing = await Transaction.findOne({
              where: {
                studentId: student.id,
                type: TransactionType.FEE,
                description: desc,
                createdAt: {
                  [Op.gte]: new Date(year, month, 1),
                  [Op.lt]: new Date(year, month + 1, 1)
                }
              },
              transaction: t,
            });
            if (!existing) {
              const exoneration = student.exonerationPercent || 0;
              let monthlyUSD = fees.monthlyFeeUSD! * (1 - exoneration / 100);
              monthlyUSD = Math.round(monthlyUSD * 100) / 100;
              const monthlyBS = Math.round(monthlyUSD * bcvRate * 100) / 100;
              const monthlyTx = await Transaction.create({
                studentId: student.id,
                representativeId,
                type: TransactionType.FEE,
                amount: monthlyBS,
                amountUSD: monthlyUSD,
                bcvRate,
                description: desc,
                paymentMethod: PaymentMethod.CASH,
                status: TransactionStatus.COMPLETED,
                balanceBefore: currentBalanceUSD,
                balanceAfter: currentBalanceUSD - monthlyUSD,
              }, { transaction: t });
              currentBalanceUSD -= monthlyUSD;
              if (year > 2026) {
                await this.ensureFeeItem({
                  studentId: student.id!,
                  representativeId,
                  periodKey: `${year}-${String(month + 1).padStart(2, '0')}`,
                  category: 'MENSUALIDAD',
                  description: desc,
                  amountUSD: monthlyUSD,
                  affectsProntoPago: true,
                  sourceTransactionId: monthlyTx.id,
                  transaction: t,
                });
              }
            }
            cursor.setMonth(cursor.getMonth() + 1);
          }
        }
        await student.update({ balance: currentBalanceUSD }, { transaction: t });
      }

      if (!externalTransaction) await t.commit();
    } catch (error) {
      if (!externalTransaction) await t.rollback();
      throw error;
    }
  }

  // ========================================================================
  // MÉTODOS ORIGINALES
  // ========================================================================

  public static async applyInscriptionFeesWithTransaction(
    studentId: string,
    representativeId: string,
    isNewStudent: boolean,
    bcvRate: number,
    transaction: any
  ) {
    const student = await Student.findByPk(studentId, { transaction });
    if (!student) return;

    const fees = await this.getSchoolFees();
    let currentBalanceUSD = student.balance || 0;

    if (!student.hasPaidInscription) {
      const usd = fees.inscriptionFeeUSD!;
      const bs = Math.round(usd * bcvRate * 100) / 100;
      await Transaction.create({
        studentId: student.id,
        representativeId,
        type: TransactionType.FEE,
        amount: bs,
        amountUSD: usd,
        bcvRate,
        description: "Inscripción año escolar 2026-2027",
        paymentMethod: PaymentMethod.CASH,
        status: TransactionStatus.COMPLETED,
        balanceBefore: currentBalanceUSD,
        balanceAfter: currentBalanceUSD - usd,
      }, { transaction });
      currentBalanceUSD -= usd;
    }

    if (isNewStudent && !student.hasPaidInscription) {
      const usd = fees.administrativeFeeUSD!;
      const bs = Math.round(usd * bcvRate * 100) / 100;
      await Transaction.create({
        studentId: student.id,
        representativeId,
        type: TransactionType.FEE,
        amount: bs,
        amountUSD: usd,
        bcvRate,
        description: "Gasto administrativo (nuevo ingreso)",
        paymentMethod: PaymentMethod.CASH,
        status: TransactionStatus.COMPLETED,
        balanceBefore: currentBalanceUSD,
        balanceAfter: currentBalanceUSD - usd,
      }, { transaction });
      currentBalanceUSD -= usd;
    }

    if (!student.hasPaidInscription) {
      const usd = fees.august2027HalfPaymentUSD!;
      const bs = Math.round(usd * bcvRate * 100) / 100;
      await Transaction.create({
        studentId: student.id,
        representativeId,
        type: TransactionType.FEE,
        amount: bs,
        amountUSD: usd,
        bcvRate,
        description: "Anticipo 50% mensualidad Agosto 2027",
        paymentMethod: PaymentMethod.CASH,
        status: TransactionStatus.COMPLETED,
        balanceBefore: currentBalanceUSD,
        balanceAfter: currentBalanceUSD - usd,
      }, { transaction });
      currentBalanceUSD -= usd;
    }

    const today = await getCurrentDate();
    const monthlyStart = new Date(fees.monthlyFeeStartDate!);
    if (today >= monthlyStart) {
      const year = today.getFullYear();
      const month = today.getMonth();
      const monthNames = [
        "Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio",
        "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre",
      ];
      const desc = `Mensualidad ${monthNames[month]} ${year}`;
      const existingMonthly = await Transaction.findOne({
        where: {
          studentId: student.id,
          type: TransactionType.FEE,
          description: desc,
          createdAt: {
            [Op.gte]: new Date(year, month, 1),
            [Op.lt]: new Date(year, month + 1, 1)
          }
        },
        transaction,
      });
      if (!existingMonthly) {
        const exoneration = student.exonerationPercent || 0;
        let monthlyUSD = fees.monthlyFeeUSD! * (1 - exoneration / 100);
        monthlyUSD = Math.round(monthlyUSD * 100) / 100;
        const monthlyBS = Math.round(monthlyUSD * bcvRate * 100) / 100;
        await Transaction.create({
          studentId: student.id,
          representativeId,
          type: TransactionType.FEE,
          amount: monthlyBS,
          amountUSD: monthlyUSD,
          bcvRate,
          description: desc,
          paymentMethod: PaymentMethod.CASH,
          status: TransactionStatus.COMPLETED,
          balanceBefore: currentBalanceUSD,
          balanceAfter: currentBalanceUSD - monthlyUSD,
        }, { transaction });
        currentBalanceUSD -= monthlyUSD;
      }
    }

    await student.update({
      balance: currentBalanceUSD,
      hasPaidInscription: true,
    }, { transaction });
  }

  // 🔒 Mutex para evitar doble ejecución
  private static applyMonthlyFeeRunning = false;

  /**
   * Asegura que el estudiante tenga la mensualidad del MES EN CURSO.
   * Idempotente: si ya existe, no hace nada.
   */
  public static async ensureCurrentMonthFee(
    studentId: string,
    representativeId: string,
    externalTransaction?: any
  ): Promise<{ applied: boolean; reason?: string; amountUSD?: number }> {
    const t = externalTransaction || await sequelize.transaction();
    try {
      const student = await Student.findByPk(studentId, { transaction: t, lock: t.LOCK.UPDATE });
      if (!student) {
        if (!externalTransaction) await t.rollback();
        return { applied: false, reason: 'student_not_found' };
      }

      const ACTIVE = ['regular', 'repitiente', 'condicionado'];
      if (!student.status || !ACTIVE.includes(student.status)) {
        if (!externalTransaction) await t.commit();
        return { applied: false, reason: 'status_not_active' };
      }

      const gradeOk = !!student.currentGrade && student.currentGrade.trim() !== '' && student.currentGrade !== 'En asignar';
      const sectionOk = !!student.section && student.section.trim() !== '' && student.section !== 'Pendiente';
      if (!gradeOk || !sectionOk) {
        if (!externalTransaction) await t.commit();
        return { applied: false, reason: 'no_grade_or_section' };
      }

      const today = await getCurrentDate();
      const year = today.getFullYear();
      const month = today.getMonth();

      if (year === 2026 && month === 8) {
        if (!externalTransaction) await t.commit();
        return { applied: false, reason: 'september_2026_skip' };
      }

      const monthNames = [
        'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
        'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre',
      ];
      const desc = `Mensualidad ${monthNames[month]} ${year}`;

      const existing = await Transaction.findOne({
        where: {
          studentId: student.id,
          type: TransactionType.FEE,
          description: desc,
          createdAt: {
            [Op.gte]: new Date(year, month, 1),
            [Op.lt]: new Date(year, month + 1, 1),
          },
        },
        transaction: t,
      });

      if (existing) {
        if (!externalTransaction) await t.commit();
        return { applied: false, reason: 'already_exists' };
      }

      const firstDayOfMonth = `${year}-${String(month + 1).padStart(2, '0')}-01`;
      let bcvRate: number;
      try {
        bcvRate = await this.getRateForDate(firstDayOfMonth);
      } catch {
        bcvRate = await this.getCurrentBCVRate();
      }

      const fees = await this.getSchoolFees();
      const exoneration = student.exonerationPercent || 0;
      let monthlyUSD = fees.monthlyFeeUSD! * (1 - exoneration / 100);
      monthlyUSD = Math.round(monthlyUSD * 100) / 100;
      if (monthlyUSD <= 0) {
        if (!externalTransaction) await t.commit();
        return { applied: false, reason: 'amount_zero_after_exoneration' };
      }
      const monthlyBS = Math.round(monthlyUSD * bcvRate * 100) / 100;

      const currentBalanceUSD = student.balance || 0;

      const monthlyTx = await Transaction.create({
        studentId: student.id,
        representativeId,
        type: TransactionType.FEE,
        amount: monthlyBS,
        amountUSD: monthlyUSD,
        bcvRate,
        description: desc,
        paymentMethod: PaymentMethod.CASH,
        status: TransactionStatus.COMPLETED,
        balanceBefore: currentBalanceUSD,
        balanceAfter: Math.round((currentBalanceUSD - monthlyUSD) * 100) / 100,
      }, { transaction: t });
      if (year > 2026) {
        await this.ensureFeeItem({
          studentId: student.id!,
          representativeId,
          periodKey: `${year}-${String(month + 1).padStart(2, '0')}`,
          category: 'MENSUALIDAD',
          description: desc,
          amountUSD: monthlyUSD,
          affectsProntoPago: true,
          sourceTransactionId: monthlyTx.id,
          transaction: t,
        });
      }

      await student.update(
        { balance: Math.round((currentBalanceUSD - monthlyUSD) * 100) / 100 },
        { transaction: t }
      );

      if (!externalTransaction) await t.commit();
      return { applied: true, amountUSD: monthlyUSD };
    } catch (error) {
      if (!externalTransaction) await t.rollback();
      throw error;
    }
  }

  static async applyMonthlyFee() {
    if (BillingService.applyMonthlyFeeRunning) {
      console.log('⏳ applyMonthlyFee ya está en ejecución, se omite esta llamada');
      return;
    }
    BillingService.applyMonthlyFeeRunning = true;

    try {
      const today = await getCurrentDate();
      const fees = await this.getSchoolFees();
      const startDate = new Date(fees.monthlyFeeStartDate!);
      if (today < startDate) return;

      const year = today.getFullYear();
      const month = today.getMonth();
      const monthNames = [
        "Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio",
        "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre",
      ];

      const bcvRate = await this.getCurrentBCVRate();

      // Septiembre 2026: no aplicar nada
      if (year === 2026 && month === 8) return;

      const students = await Student.findAll({
        where: {
          status: {
            [Op.in]: ['regular', 'repitiente', 'condicionado']
          }
        }
      });

      for (const listedStudent of students) {
        await sequelize.transaction(async t => {
        const student = await Student.findByPk(listedStudent.id, { transaction: t, lock: t.LOCK.UPDATE });
        if (!student) throw new Error('Estudiante no encontrado al aplicar mensualidad');
        let currentBalanceUSD = student.balance || 0;

        // 1. Mensualidad del mes actual (excepto agosto)
        if (month !== 7) {
          const exoneration = student.exonerationPercent || 0;
          let feeUSD = fees.monthlyFeeUSD! * (1 - exoneration / 100);
          feeUSD = Math.round(feeUSD * 100) / 100;

          if (feeUSD > 0) {
            const feeBS = Math.round(feeUSD * bcvRate * 100) / 100;
            const descMensualidad = `Mensualidad ${monthNames[month]} ${year}`;

            const existingMensualidad = await Transaction.findOne({
              where: {
                studentId: student.id,
                type: TransactionType.FEE,
                description: descMensualidad,
                createdAt: {
                  [Op.gte]: new Date(year, month, 1),
                  [Op.lt]: new Date(year, month + 1, 1)
                }
              },
              transaction: t,
            });

            if (!existingMensualidad) {
              const monthlyTx = await Transaction.create({
                studentId: student.id,
                representativeId: student.representativeId!,
                type: TransactionType.FEE,
                amount: feeBS,
                amountUSD: feeUSD,
                bcvRate,
                description: descMensualidad,
                paymentMethod: PaymentMethod.CASH,
                status: TransactionStatus.COMPLETED,
                balanceBefore: currentBalanceUSD,
                balanceAfter: currentBalanceUSD - feeUSD,
              }, { transaction: t });
              currentBalanceUSD -= feeUSD;
              await student.update({ balance: currentBalanceUSD }, { transaction: t });
              if (year > 2026) {
                await this.ensureFeeItem({
                  studentId: student.id!,
                  representativeId: student.representativeId!,
                  periodKey: `${year}-${String(month + 1).padStart(2, '0')}`,
                  category: 'MENSUALIDAD',
                  description: descMensualidad,
                  amountUSD: feeUSD,
                  affectsProntoPago: true,
                  sourceTransactionId: monthlyTx.id,
                  transaction: t,
                });
              }
            }
          }
        }
        });

        // 2. Completar agosto desde diciembre 2026.
        if (fees.schoolYear === '2026-2027' && ((year === 2026 && month >= 11) || year > 2026)) {
          const t = await sequelize.transaction();
          try {
            if (!listedStudent.id) throw new Error("Estudiante sin identificador");
            await this.applyAugust2027Remaining(listedStudent.id, Number(fees.august2027HalfPaymentUSD), bcvRate, t);
            await t.commit();
          } catch (error: any) {
            await t.rollback();
            // 🔥 BLINDAJE: No lanzar el error para que el bucle continúe con los demás estudiantes
            console.error(`⚠️ Error aplicando 50% agosto a estudiante ${listedStudent.id}:`, error.message);
          }
        }
      }
    } finally {
      BillingService.applyMonthlyFeeRunning = false;
    }
  }

    /**
   * Aplica el recargo por pronto pago vencido a todos los estudiantes
   * con deuda en la mensualidad del mes en curso que aún no lo tengan.
   *
   * - Se ejecuta todos los días a las 00:05.
   * - Solo actúa a partir del día siguiente al deadline (ej: día 11).
   * - Idempotente: los que ya tienen el recargo del mes se saltan.
   * - Evalúa el ítem de mensualidad (tolerancia $1), no deudas externas como
   *   50% Agosto 2027, inscripción o administrativo.
   * - El recargo queda visible en transaction, pero se absorbe dentro del
   *   amountUSD del ítem de mensualidad (no crea un ítem nuevo).
   * - Se puede forzar la ejecución con `force=true`.
   */
  static async applyProntoPagoRecargo(force: boolean = false) {
    const today = await getCurrentDate();
    const fees = await this.getSchoolFees();
    const deadlineDay = fees.prontoPagoDeadlineDay || 10;

    if (!force && today.getDate() <= deadlineDay) return;

    const year = today.getFullYear();
    const month = today.getMonth();
    const monthNames = [
      "Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio",
      "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre",
    ];

    // Septiembre 2026: no aplica
    if (year === 2026 && month === 8) return;

    const recargoUSD = fees.prontoPagoDiscount || 0;
    if (recargoUSD <= 0) return;

    const bcvRate = await this.getCurrentBCVRate();
    const recargoBS = Math.round(recargoUSD * bcvRate * 100) / 100;
    const descRecargo = `Recargo por pronto pago vencido ${monthNames[month]} ${year}`;

    const students = await Student.findAll({
      where: {
        status: { [Op.in]: ['regular', 'repitiente', 'condicionado'] }
      }
    });

    let applied = 0;
    let skipped = 0;

    for (const listedStudent of students) {
      try {
        const didApply = await sequelize.transaction(async transaction => {
          const student = await Student.findByPk(listedStudent.id, { transaction, lock: transaction.LOCK.UPDATE });
          if (!student) throw new Error('Estudiante no encontrado al aplicar recargo');

          const currentBalanceUSD = Number(student.balance);

          const items = await FeeItem.findAll({
            where: { studentId: student.id, status: { [Op.ne]: 'cancelled' } },
            order: [['id', 'ASC']],
            transaction,
            lock: transaction.LOCK.UPDATE,
          });

          // Consideramos que el estudiante maneja ítems si tiene cualquier ítem de categoría MENSUALIDAD
          const hasMonthlyItems = items.some(item => item.category === 'MENSUALIDAD');
          const periodKey = year === 2026 && month === 11
            ? 'LEGACY_MENSUALIDAD'
            : `${year}-${String(month + 1).padStart(2, '0')}`;

          const monthlyItem = hasMonthlyItems
            ? items.find(item =>
                item.category === 'MENSUALIDAD' &&
                (item.periodKey === periodKey ||
                  (year === 2026 && month === 11 && isMigrationMarker(item)))
              )
            : undefined;

          if (hasMonthlyItems) {
            const itemBalance = this.roundUSD(
              items.reduce((sum, item) => sum + Number(item.paidUSD) - Number(item.amountUSD), 0)
            );
            if (itemBalance !== this.roundUSD(currentBalanceUSD)) {
              throw new Error(`Los ítems del estudiante ${student.id} no coinciden con su saldo`);
            }

            if (!monthlyItem) {
              // Si no existe el ítem del mes actual, no hay mensualidad que cobrar en este recargo
              return false;
            }

            const pendingMensualidad = this.roundUSD(
              Number(monthlyItem.amountUSD) - Number(monthlyItem.paidUSD)
            );
            if (pendingMensualidad <= 1.00) {
              return false;
            }
          } else {
            // Fallback legado para estudiantes aún sin ítems
            if (currentBalanceUSD >= -1) {
              return false;
            }
          }

          const existingRecargo = await Transaction.findOne({
            where: {
              studentId: student.id,
              type: TransactionType.FEE,
              description: descRecargo,
              createdAt: {
                [Op.gte]: new Date(year, month, 1),
                [Op.lt]: new Date(year, month + 1, 1)
              }
            },
            transaction,
          });
          if (existingRecargo) return false;

          const recargoTx = await Transaction.create({
            studentId: student.id,
            representativeId: student.representativeId!,
            type: TransactionType.FEE,
            amount: recargoBS,
            amountUSD: recargoUSD,
            bcvRate,
            description: descRecargo,
            paymentMethod: PaymentMethod.CASH,
            status: TransactionStatus.COMPLETED,
            balanceBefore: currentBalanceUSD,
            balanceAfter: Math.round((currentBalanceUSD - recargoUSD) * 100) / 100,
          }, { transaction });

          if (monthlyItem) {
            const itemAmount = this.roundUSD(Number(monthlyItem.amountUSD) + recargoUSD);
            await monthlyItem.update({
              amountUSD: itemAmount,
              status: this.feeItemStatus(itemAmount, this.roundUSD(Number(monthlyItem.paidUSD))),
              metadata: { ...(monthlyItem.metadata || {}), lastProntoPagoRecargoTransactionId: recargoTx.id },
            }, { transaction });
          }

          await student.update({
            balance: this.roundUSD(currentBalanceUSD - recargoUSD)
          }, { transaction });

          return true;
        });

        if (didApply) applied++;
        else skipped++;
      } catch (error: any) {
        console.error(
          `⚠️ [pronto-pago] Error procesando estudiante ${listedStudent.id}:`,
          error?.message || error
        );
        skipped++;
        // No relanzar para que el bucle continúe con los demás estudiantes
      }
    }

    console.log(
      `✅ [pronto-pago] Recargo ${monthNames[month]} ${year}: ` +
      `aplicado a ${applied} estudiantes, ${skipped} omitidos/con error.`
    );
  }

  
  static async applyInscriptionFees(
    studentId: string,
    representativeId: string,
    isNewStudent: boolean
  ) {
    const student = await Student.findByPk(studentId);
    if (!student) return;

    const fees = await this.getSchoolFees();
    const bcvRate = await this.getCurrentBCVRate();
    const t = await sequelize.transaction();

    try {
      let currentBalanceUSD = student.balance || 0;

      if (!student.hasPaidInscription) {
        const usd = fees.inscriptionFeeUSD!;
        const bs = Math.round(usd * bcvRate * 100) / 100;
        await Transaction.create({
          studentId: student.id,
          representativeId,
          type: TransactionType.FEE,
          amount: bs,
          amountUSD: usd,
          bcvRate,
          description: "Inscripción año escolar 2026-2027",
          paymentMethod: PaymentMethod.CASH,
          status: TransactionStatus.COMPLETED,
          balanceBefore: currentBalanceUSD,
          balanceAfter: currentBalanceUSD - usd,
        }, { transaction: t });
        currentBalanceUSD -= usd;
      }

      if (isNewStudent && !student.hasPaidInscription) {
        const usd = fees.administrativeFeeUSD!;
        const bs = Math.round(usd * bcvRate * 100) / 100;
        await Transaction.create({
          studentId: student.id,
          representativeId,
          type: TransactionType.FEE,
          amount: bs,
          amountUSD: usd,
          bcvRate,
          description: "Gasto administrativo (nuevo ingreso)",
          paymentMethod: PaymentMethod.CASH,
          status: TransactionStatus.COMPLETED,
          balanceBefore: currentBalanceUSD,
          balanceAfter: currentBalanceUSD - usd,
        }, { transaction: t });
        currentBalanceUSD -= usd;
      }

      if (!student.hasPaidInscription) {
        const usd = fees.august2027HalfPaymentUSD!;
        const bs = Math.round(usd * bcvRate * 100) / 100;
        await Transaction.create({
          studentId: student.id,
          representativeId,
          type: TransactionType.FEE,
          amount: bs,
          amountUSD: usd,
          bcvRate,
          description: "Anticipo 50% mensualidad Agosto 2027",
          paymentMethod: PaymentMethod.CASH,
          status: TransactionStatus.COMPLETED,
          balanceBefore: currentBalanceUSD,
          balanceAfter: currentBalanceUSD - usd,
        }, { transaction: t });
        currentBalanceUSD -= usd;
      }

      const today = await getCurrentDate();
      const monthlyStart = new Date(fees.monthlyFeeStartDate!);
      if (today >= monthlyStart) {
        const year = today.getFullYear();
        const month = today.getMonth();
        const monthNames = [
          "Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio",
          "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre",
        ];
        const desc = `Mensualidad ${monthNames[month]} ${year}`;
        const existingMonthly = await Transaction.findOne({
          where: {
            studentId: student.id,
            type: TransactionType.FEE,
            description: desc,
            createdAt: {
              [Op.gte]: new Date(year, month, 1),
              [Op.lt]: new Date(year, month + 1, 1)
            }
          },
          transaction: t,
        });
        if (!existingMonthly) {
          const exoneration = student.exonerationPercent || 0;
          let monthlyUSD = fees.monthlyFeeUSD! * (1 - exoneration / 100);
          monthlyUSD = Math.round(monthlyUSD * 100) / 100;
          const monthlyBS = Math.round(monthlyUSD * bcvRate * 100) / 100;
          await Transaction.create({
            studentId: student.id,
            representativeId,
            type: TransactionType.FEE,
            amount: monthlyBS,
            amountUSD: monthlyUSD,
            bcvRate,
            description: desc,
            paymentMethod: PaymentMethod.CASH,
            status: TransactionStatus.COMPLETED,
            balanceBefore: currentBalanceUSD,
            balanceAfter: currentBalanceUSD - monthlyUSD,
          }, { transaction: t });
          currentBalanceUSD -= monthlyUSD;
        }
      }

      await student.update({
        balance: currentBalanceUSD,
        hasPaidInscription: true,
      }, { transaction: t });

      await t.commit();
    } catch (error) {
      await t.rollback();
      throw error;
    }
  }

  static async applyEarlyPaymentDiscount(studentId: string, representativeId: string) {
    const today = await getCurrentDate();
    const fees = await this.getSchoolFees();
    if (today.getDate() > fees.prontoPagoDeadlineDay!) return;

    const year = today.getFullYear();
    const month = today.getMonth();
    const monthNames = [
      "Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio",
      "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre",
    ];

    const desc = `Descuento Pronto Pago ${monthNames[month]} ${year}`;
    const existingFee = await Transaction.findOne({
      where: {
        studentId,
        type: TransactionType.FEE,
        description: `Mensualidad ${monthNames[month]} ${year}`,
        createdAt: {
          [Op.gte]: new Date(year, month, 1),
          [Op.lt]: new Date(year, month + 1, 1)
        }
      }
    });

    if (existingFee) {
      const bcvRate = await this.getCurrentBCVRate();
      const discountUSD = fees.prontoPagoDiscount!;
      const discountBS = Math.round(discountUSD * bcvRate * 100) / 100;
      const student = await Student.findByPk(studentId);
      if (!student) return;

      await Transaction.create({
        studentId,
        representativeId,
        type: TransactionType.ADJUSTMENT,
        amount: discountBS,
        amountUSD: discountUSD,
        bcvRate,
        description: desc,
        paymentMethod: PaymentMethod.CASH,
        status: TransactionStatus.COMPLETED,
        balanceBefore: student.balance || 0,
        balanceAfter: (student.balance || 0) + discountUSD,
      });

      await student.update({ balance: (student.balance || 0) + discountUSD });
    }
  }
  /**
 * Revierte el recargo por pronto pago vencido cuando un pago fue realmente
 * realizado ANTES del día límite de pronto pago (según `paymentDate`).
 *
 * Reglas:
 *  - Solo aplica si el día de la `paymentDate` es <= `prontoPagoDeadlineDay`.
 *  - Busca el recargo del MISMO mes/año de la `paymentDate`.
 *  - Solo revierte si luego de aplicar el depósito + reversión el estudiante
 *    queda en balance >= 0. Es decir, si aún queda deuda, NO se le quita
 *    el recargo (debe pagar completo).
 *  - Idempotente: si ya existe "Reversión recargo pronto pago [Mes] [Año]",
 *    no se duplica.
 *
 * @param paymentDateStr Fecha del pago en formato 'YYYY-MM-DD'
 */
public static async revertProntoPagoIfPaidOnTime(
  studentId: string,
  representativeId: string,
  paymentDateStr: string,
  transaction: any
): Promise<{ reverted: boolean; amountUSD?: number; reason?: string }> {
    // 1. Parsear la fecha SIN usar new Date() para evitar problemas de TZ
    const [yearStr, monthStr, dayStr] = String(paymentDateStr).slice(0, 10).split('-');
    const year = parseInt(yearStr, 10);
    const month = parseInt(monthStr, 10) - 1; // 0-indexed
    const day = parseInt(dayStr, 10);

    if (!year || isNaN(month) || !day) {
      return { reverted: false, reason: 'invalid_payment_date' };
    }

    const fees = await this.getSchoolFees();
    const deadlineDay = fees.prontoPagoDeadlineDay || 10;

    // 2. ¿Se pagó dentro del plazo?
    if (day > deadlineDay) {
      return { reverted: false, reason: 'payment_after_deadline' };
    }

    const monthNames = [
      'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
      'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre',
    ];
    const monthName = monthNames[month];

    // 3. Buscar el recargo de ese mes
    const recargoDesc = `Recargo por pronto pago vencido ${monthName} ${year}`;
    const recargoTx = await Transaction.findOne({
      where: {
        studentId,
        type: TransactionType.FEE,
        description: recargoDesc,
      },
      transaction,
    });

    if (!recargoTx) {
      return { reverted: false, reason: 'no_recargo_found' };
    }

    // 4. ¿Ya fue revertido antes? (idempotencia)
    const reversalDesc = `Reversión recargo pronto pago ${monthName} ${year}`;
    const existingReversal = await Transaction.findOne({
      where: {
        studentId,
        type: TransactionType.ADJUSTMENT,
        description: reversalDesc,
      },
      transaction,
    });

    if (existingReversal) {
      return { reverted: false, reason: 'already_reverted' };
    }

    // 5. ¿El estudiante quedaría sin deuda tras la reversión?
    const student = await Student.findByPk(studentId, { transaction });
    if (!student) {
      return { reverted: false, reason: 'student_not_found' };
    }

    const currentBalance = Number(student.balance) || 0;
    const recargoAmount = Number(recargoTx.amountUSD) || Number(fees.prontoPagoDiscount) || 0;

    if (recargoAmount <= 0) {
      return { reverted: false, reason: 'recargo_amount_zero' };
    }

    const candidateLegacyItem = await FeeItem.findOne({
      where: {
        studentId: student.id,
        periodKey: 'LEGACY_MENSUALIDAD',
        category: 'MENSUALIDAD',
        status: { [Op.ne]: 'cancelled' },
      },
      transaction,
    });
    const legacyItem = candidateLegacyItem && isMigrationMarker(candidateLegacyItem) ? candidateLegacyItem : null;
    let monthlyItem: FeeItem | null = null;
    if (legacyItem && year === 2026 && month === 11) {
      monthlyItem = legacyItem;
    } else if (legacyItem) {
      monthlyItem = await FeeItem.findOne({
        where: {
          studentId: student.id,
          periodKey: `${year}-${String(month + 1).padStart(2, '0')}`,
          category: 'MENSUALIDAD',
          status: { [Op.ne]: 'cancelled' },
        },
        transaction,
      });
    }

    if (monthlyItem) {
      const pendingMensualidad = this.roundUSD(
        Number(monthlyItem.amountUSD) - Number(monthlyItem.paidUSD)
      );
      if (pendingMensualidad > 1.00) {
        return { reverted: false, reason: 'still_has_debt_after_reversal' };
      }
    } else if (legacyItem) {
      return { reverted: false, reason: 'monthly_item_not_found' };
    } else if (currentBalance + recargoAmount < 0) {
      return { reverted: false, reason: 'still_has_debt_after_reversal' };
    }

    // 6. Crear la transacción de reversión
    const bcvRate = Number(recargoTx.bcvRate) ||
      (await this.getRateForDate(String(paymentDateStr).slice(0, 10)));
    const recargoAmountBs = Number(recargoTx.amount) ||
      Math.round(recargoAmount * bcvRate * 100) / 100;

    const balanceBefore = currentBalance;
    const balanceAfter = Math.round((currentBalance + recargoAmount) * 100) / 100;

    await Transaction.create({
      studentId: student.id,
      representativeId,
      type: TransactionType.ADJUSTMENT,
      amount: recargoAmountBs,
      amountUSD: recargoAmount,
      bcvRate,
      description: reversalDesc,
      paymentMethod: recargoTx.paymentMethod || PaymentMethod.CASH,
      status: TransactionStatus.COMPLETED,
      balanceBefore,
      balanceAfter,
      metadata: {
        isProntoPagoReversal: true,
        revertedTransactionId: recargoTx.id,
        reason: 'Pago registrado dentro del plazo de pronto pago',
        paymentDate: String(paymentDateStr).slice(0, 10),
        revertedAt: new Date().toISOString(),
      },
    }, { transaction });

    await student.update({ balance: balanceAfter }, { transaction });

    if (monthlyItem) {
      const itemAmount = this.roundUSD(Number(monthlyItem.amountUSD) - recargoAmount);
      if (itemAmount < 0) throw new Error('El monto del ítem no cubre el recargo a revertir');
      await monthlyItem.update({
        amountUSD: itemAmount,
        status: this.feeItemStatus(itemAmount, this.roundUSD(Number(monthlyItem.paidUSD))),
        metadata: {
          ...(monthlyItem.metadata || {}),
          lastProntoPagoReversalTransactionId: recargoTx.id,
        },
      }, { transaction });
    }

    console.log(
      `🔄 Pronto pago revertido para estudiante ${student.id} ` +
      `(${monthName} ${year}): +${recargoAmount} USD`
    );

    return { reverted: true, amountUSD: recargoAmount };
}
}