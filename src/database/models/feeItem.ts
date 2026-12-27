import {
  Table, Column, Model, DataType, Default, PrimaryKey,
  IsUUID, AllowNull, ForeignKey, BelongsTo, HasMany
} from 'sequelize-typescript';
import Student from './student';
import Representative from './representative';
import Transaction from './transaction';
import PaymentAllocation from './paymentAllocation';

@Table({ tableName: 'fee_item', freezeTableName: true, timestamps: true })
export default class FeeItem extends Model {
  @IsUUID('all')
  @PrimaryKey
  @Default(DataType.UUIDV4)
  @Column({ type: DataType.UUID })
  declare id?: string;

  @ForeignKey(() => Student)
  @AllowNull(false)
  @Column({ type: DataType.UUID })
  declare studentId: string;

  @BelongsTo(() => Student)
  declare student?: Student;

  @ForeignKey(() => Representative)
  @AllowNull(false)
  @Column({ type: DataType.UUID })
  declare representativeId: string;

  @BelongsTo(() => Representative)
  declare representative?: Representative;

  @AllowNull(false)
  @Column({ type: DataType.STRING(50) })
  declare periodKey: string;

  @AllowNull(false)
  @Column({ type: DataType.STRING(50) })
  declare category: string;

  @AllowNull(false)
  @Column({ type: DataType.STRING(255) })
  declare description: string;

  @AllowNull(false)
  @Default(0)
  @Column({ type: DataType.DECIMAL(12, 2) })
  declare amountUSD: number;

  @AllowNull(false)
  @Default(0)
  @Column({ type: DataType.DECIMAL(12, 2) })
  declare paidUSD: number;

  @AllowNull(false)
  @Default(false)
  @Column({ type: DataType.BOOLEAN })
  declare affectsProntoPago: boolean;

  @AllowNull(false)
  @Default('pending')
  @Column({ type: DataType.STRING(20) })
  declare status: string;

  @AllowNull(true)
  @ForeignKey(() => Transaction)
  @Column({ type: DataType.UUID })
  declare sourceTransactionId?: string | null;

  @AllowNull(true)
  @Column({ type: DataType.JSONB })
  declare metadata?: any;

  @HasMany(() => PaymentAllocation)
  declare allocations?: PaymentAllocation[];
}

export function isMigrationMarker(item: FeeItem): boolean {
  return item.periodKey === 'LEGACY_MENSUALIDAD' &&
    item.category === 'MENSUALIDAD' && item.metadata?.legacyMigration === true;
}
