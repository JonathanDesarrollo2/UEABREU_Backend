import { QueryInterface, DataTypes } from 'sequelize';
import { Migration } from '../migrator';

export const up: Migration = async ({ context: qi }: { context: QueryInterface }) => {
  const feeTable = await qi.describeTable('fee_item').catch(() => null);
  if (!feeTable) {
    await qi.createTable('fee_item', {
      id: { type: DataTypes.UUID, primaryKey: true, allowNull: false, defaultValue: DataTypes.UUIDV4 },
      studentId: { type: DataTypes.UUID, allowNull: false, references: { model: 'student', key: 'id' }, onUpdate: 'CASCADE', onDelete: 'CASCADE' },
      representativeId: { type: DataTypes.UUID, allowNull: false, references: { model: 'representative', key: 'id' }, onUpdate: 'CASCADE', onDelete: 'CASCADE' },
      periodKey: { type: DataTypes.STRING(50), allowNull: false },
      category: { type: DataTypes.STRING(50), allowNull: false },
      description: { type: DataTypes.STRING(255), allowNull: false },
      amountUSD: { type: DataTypes.DECIMAL(12, 2), allowNull: false, defaultValue: 0 },
      paidUSD: { type: DataTypes.DECIMAL(12, 2), allowNull: false, defaultValue: 0 },
      affectsProntoPago: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'pending' },
      sourceTransactionId: { type: DataTypes.UUID, allowNull: true, references: { model: 'transaction', key: 'id' }, onUpdate: 'CASCADE', onDelete: 'SET NULL' },
      metadata: { type: DataTypes.JSONB, allowNull: true },
      createdAt: { type: DataTypes.DATE, allowNull: false },
      updatedAt: { type: DataTypes.DATE, allowNull: false },
    });
  }

  const allocationTable = await qi.describeTable('payment_allocation').catch(() => null);
  if (!allocationTable) {
    await qi.createTable('payment_allocation', {
      id: { type: DataTypes.UUID, primaryKey: true, allowNull: false, defaultValue: DataTypes.UUIDV4 },
      depositTransactionId: { type: DataTypes.UUID, allowNull: true, references: { model: 'transaction', key: 'id' }, onUpdate: 'CASCADE', onDelete: 'SET NULL' },
      feeItemId: { type: DataTypes.UUID, allowNull: false, references: { model: 'fee_item', key: 'id' }, onUpdate: 'CASCADE', onDelete: 'CASCADE' },
      studentId: { type: DataTypes.UUID, allowNull: false, references: { model: 'student', key: 'id' }, onUpdate: 'CASCADE', onDelete: 'CASCADE' },
      amountUSD: { type: DataTypes.DECIMAL(12, 2), allowNull: false },
      createdBy: { type: DataTypes.UUID, allowNull: true, references: { model: 'userlogin', key: 'id' }, onUpdate: 'CASCADE', onDelete: 'SET NULL' },
      metadata: { type: DataTypes.JSONB, allowNull: true },
      createdAt: { type: DataTypes.DATE, allowNull: false },
      updatedAt: { type: DataTypes.DATE, allowNull: false },
    });
  }

  await qi.addIndex('fee_item', ['studentId', 'periodKey', 'category', 'description'], {
    name: 'fee_item_student_period_category_description',
  }).catch(() => undefined);
  await qi.addIndex('fee_item', ['studentId', 'affectsProntoPago'], {
    name: 'fee_item_student_pronto_pago',
  }).catch(() => undefined);
  await qi.addIndex('payment_allocation', ['depositTransactionId'], {
    name: 'payment_allocation_deposit',
  }).catch(() => undefined);
};

export const down: Migration = async ({ context: qi }: { context: QueryInterface }) => {
  await qi.dropTable('payment_allocation').catch(() => undefined);
  await qi.dropTable('fee_item').catch(() => undefined);
};
