import { QueryInterface, DataTypes, Op } from 'sequelize';
import { Migration } from '../migrator';

function hasIndex(indexes: object, name: string): boolean {
  if (!Array.isArray(indexes)) throw new Error('No se pudo obtener la lista de índices');
  return indexes.some((index: unknown) =>
    typeof index === 'object' && index !== null && 'name' in index && index.name === name);
}

export const up: Migration = async ({ context: qi }: { context: QueryInterface }) => {
  const tables = await qi.showAllTables();
  if (!tables.includes('fee_item')) {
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

  if (!tables.includes('payment_allocation')) {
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

  const feeColumns = await qi.describeTable('fee_item');
  const allocationColumns = await qi.describeTable('payment_allocation');
  for (const column of ['id', 'studentId', 'representativeId', 'periodKey', 'category', 'description', 'amountUSD', 'paidUSD', 'affectsProntoPago', 'status', 'sourceTransactionId', 'metadata', 'createdAt', 'updatedAt']) {
    if (!feeColumns[column]) throw new Error(`La tabla fee_item no contiene la columna ${column}`);
  }
  for (const column of ['id', 'depositTransactionId', 'feeItemId', 'studentId', 'amountUSD', 'createdBy', 'metadata', 'createdAt', 'updatedAt']) {
    if (!allocationColumns[column]) throw new Error(`La tabla payment_allocation no contiene la columna ${column}`);
  }
  const feeIndexes = await qi.showIndex('fee_item');
  if (!hasIndex(feeIndexes, 'fee_item_student_period_category_description')) {
    await qi.addIndex('fee_item', ['studentId', 'periodKey', 'category', 'description'], {
      name: 'fee_item_student_period_category_description',
    });
  }
  if (!hasIndex(feeIndexes, 'fee_item_student_period_category_description_active_unique')) {
    await qi.addIndex('fee_item', ['studentId', 'periodKey', 'category', 'description'], {
      name: 'fee_item_student_period_category_description_active_unique',
      unique: true,
      where: { status: { [Op.ne]: 'cancelled' } },
    });
  }
  if (!hasIndex(feeIndexes, 'fee_item_student_pronto_pago')) {
    await qi.addIndex('fee_item', ['studentId', 'affectsProntoPago'], {
      name: 'fee_item_student_pronto_pago',
    });
  }
  const allocationIndexes = await qi.showIndex('payment_allocation');
  if (!hasIndex(allocationIndexes, 'payment_allocation_deposit')) {
    await qi.addIndex('payment_allocation', ['depositTransactionId'], {
      name: 'payment_allocation_deposit',
    });
  }
};

export const down: Migration = async () => {
  throw new Error('Esta migración es aditiva y no se revierte automáticamente');
};
