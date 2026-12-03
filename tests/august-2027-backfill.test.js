require('ts-node').register({ files: true });
const test = require('node:test');
const assert = require('node:assert/strict');
const { Op } = require('sequelize');
const sequelize = require('../src/database/config').default;
const Student = require('../src/database/models/student').default;
const Transaction = require('../src/database/models/transaction').default;
const SchoolFee = require('../src/database/models/ScoolFee').default;
const UserLogin = require('../src/database/models/userlogin').default;
const AuditLog = require('../src/database/models/auditLog').default;
const dateHelper = require('../src/utility/dateHelper');
const { BillingService } = require('../src/services/billingServices');
const { AdminBackfillAugust2027Controller } = require('../src/controllers/admin-backfill-august-2027-controller');

const first = 'Anticipo 50% mensualidad Agosto 2027';
const remaining = 'Mensualidad Agosto 2027 (50% restante)';
const full = 'Mensualidad Agosto 2027 (pago completo)';
const oldSecond = 'Segundo 50% mensualidad Agosto 2027';
const tx = { LOCK: { UPDATE: 'UPDATE' } };

function setupBilling(t, initial, date = new Date(2026, 11, 1)) {
  const records = [...initial];
  const student = {
    id: 'student', representativeId: 'rep', hasPaidInscription: true,
    balance: 0, admissionDate: new Date(2026, 8, 1),
    async update(values) { Object.assign(this, values); },
  };
  t.mock.method(Student, 'findByPk', async () => student);
  t.mock.method(Transaction, 'findOne', async ({ where }) => {
    const desc = where.description;
    if (typeof desc === 'object' && desc[Op.in]) {
      return records.find((r) => desc[Op.in].includes(r.description)) || null;
    }
    if (desc.startsWith('Mensualidad ') && desc !== full && desc !== remaining) return {};
    return records.find((r) => r.description === desc) || null;
  });
  t.mock.method(Transaction, 'create', async (record) => { records.push(record); return record; });
  t.mock.method(BillingService, 'getSchoolFees', async () => ({
    schoolYear: '2026-2027', monthlyFeeStartDate: '2026-09-01',
    august2027HalfPaymentUSD: '45.00', monthlyFeeUSD: 90,
  }));
  t.mock.method(BillingService, 'getCurrentBCVRate', async () => 40);
  t.mock.method(dateHelper, 'getCurrentDate', async () => date);
  return { student, records };
}

test('admisión cobra una sola mitad desde diciembre y reconoce ambos cobros históricos', async (t) => {
  for (const existing of [null, full, remaining, oldSecond]) {
    await t.test(existing || 'pendiente', async (sub) => {
      const { student, records } = setupBilling(sub, [first, existing].filter(Boolean).map((description) => ({ description })));
      await BillingService.applyFeesBasedOnAdmission('student', 'rep', tx);
      await BillingService.applyFeesBasedOnAdmission('student', 'rep', tx);
      const created = records.filter((r) => r.amountUSD !== undefined);
      assert.equal(created.length, existing ? 0 : 1);
      assert.equal(student.balance, existing ? 0 : -45);
      if (!existing) assert.deepEqual(
        [created[0].description, created[0].amountUSD, created[0].amount, created[0].balanceAfter],
        [remaining, 45, 1800, -45]
      );
    });
  }
  await t.test('con anticipo antes de diciembre no cobra el resto', async (sub) => {
    const { records } = setupBilling(sub, [{ description: first }], new Date(2026, 10, 15));
    await BillingService.applyFeesBasedOnAdmission('student', 'rep', tx);
    assert.equal(records.length, 1);
  });
  await t.test('sin anticipo en diciembre no cobra', async (sub) => {
    const { records } = setupBilling(sub, []);
    await BillingService.applyFeesBasedOnAdmission('student', 'rep', tx);
    assert.equal(records.length, 0);
  });
});

test('el cron completa agosto después de diciembre sin duplicar el cargo', async (t) => {
  const { student, records } = setupBilling(t, [{ description: first }], new Date(2027, 0, 1));
  t.mock.method(Student, 'findAll', async () => [student]);
  let commits = 0;
  t.mock.method(sequelize, 'transaction', async () => ({
    LOCK: { UPDATE: 'UPDATE' },
    async commit() { commits++; },
    async rollback() { throw new Error('rollback inesperado'); },
  }));
  await BillingService.applyMonthlyFee();
  await BillingService.applyMonthlyFee();
  assert.equal(records.filter((r) => r.description === remaining).length, 1);
  assert.equal(student.balance, -45);
  assert.equal(commits, 2);
});

test('preview clasifica sin escribir y apply cobra solo agosto y audita', async (t) => {
  const candidates = [
    { id: 'a', fullName: 'A', balance: 0, representativeId: 'rep' },
    { id: 'b', fullName: 'B', balance: 0, representativeId: 'rep' },
    { id: 'c', fullName: 'C', balance: 0, representativeId: 'rep' },
  ];
  t.mock.method(UserLogin, 'findByPk', async () => ({ id: 'admin', nivel: 2, comparePassword: async () => true }));
  t.mock.method(dateHelper, 'getCurrentDate', async () => new Date(2026, 11, 1));
  t.mock.method(SchoolFee, 'findOne', async () => ({ august2027HalfPaymentUSD: '45.00' }));
  t.mock.method(Student, 'findAll', async () => candidates);
  t.mock.method(Transaction, 'findAll', async () => [
    { studentId: 'a', description: first },
    { studentId: 'b', description: first },
    { studentId: 'b', description: oldSecond },
  ]);
  let commits = 0;
  let writes = 0;
  let rollbacks = 0;
  let fail = false;
  t.mock.method(sequelize, 'transaction', async () => ({
    async commit() { commits++; },
    async rollback() { rollbacks++; },
  }));
  t.mock.method(BillingService, 'getCurrentBCVRate', async () => 40);
  t.mock.method(BillingService, 'applyAugust2027Remaining', async (id, amount, rate) => {
    assert.deepEqual([id, amount, rate], ['a', 45, 40]);
    if (fail) throw new Error('fallo de cobro');
    writes++;
    return true;
  });
  t.mock.method(BillingService, 'applyFeesBasedOnAdmission', async () => { throw new Error('admisión no debe invocarse'); });
  t.mock.method(AuditLog, 'create', async (entry) => { writes++; assert.equal(entry.action, 'BACKFILL_AUGUST_2027_REMAINING'); });

  const response = () => ({
    status(code) { this.code = code; return this; },
    json(value) { this.body = value; return this; },
  });
  const req = { tokenData: { id: 'admin' }, body: { mode: 'preview', password: 'pass' } };
  const preview = response();
  await AdminBackfillAugust2027Controller.backfillAugust2027Remaining(req, preview);
  assert.equal(writes, 0);
  assert.equal(commits, 0);
  assert.equal(preview.body.content.totalCandidates, 3);
  assert.equal(preview.body.content.totalAffected, 1);
  assert.equal(preview.body.content.affected[0].studentId, 'a');
  assert.deepEqual(preview.body.content.anomalies, [{ studentId: 'c', fullName: 'C', reason: 'Sin pago de Agosto 2027 registrado' }]);

  req.body.mode = 'apply';
  const apply = response();
  await AdminBackfillAugust2027Controller.backfillAugust2027Remaining(req, apply);
  assert.equal(apply.body.content.appliedCount, 1);
  assert.equal(apply.body.content.errorCount, 0);
  assert.equal(commits, 1);
  assert.equal(writes, 2);

  fail = true;
  const failed = response();
  await AdminBackfillAugust2027Controller.backfillAugust2027Remaining(req, failed);
  assert.equal(failed.body.content.errorCount, 1);
  assert.equal(failed.body.content.appliedCount, 0);
  assert.equal(failed.body.content.results[0].error, 'fallo de cobro');
  assert.equal(rollbacks, 1);
});
