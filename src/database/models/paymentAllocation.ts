import {
  Table, Column, Model, DataType, Default, PrimaryKey,
  IsUUID, AllowNull, ForeignKey, BelongsTo
} from 'sequelize-typescript';
import FeeItem from './feeItem';
import Student from './student';
import Transaction from './transaction';
import UserLogin from './userlogin';

@Table({ tableName: 'payment_allocation', freezeTableName: true, timestamps: true })
export default class PaymentAllocation extends Model {
  @IsUUID('all')
  @PrimaryKey
  @Default(DataType.UUIDV4)
  @Column({ type: DataType.UUID })
  declare id?: string;

  @AllowNull(true)
  @ForeignKey(() => Transaction)
  @Column({ type: DataType.UUID })
  declare depositTransactionId?: string | null;

  @BelongsTo(() => Transaction)
  declare depositTransaction?: Transaction;

  @ForeignKey(() => FeeItem)
  @AllowNull(false)
  @Column({ type: DataType.UUID })
  declare feeItemId: string;

  @BelongsTo(() => FeeItem)
  declare feeItem?: FeeItem;

  @ForeignKey(() => Student)
  @AllowNull(false)
  @Column({ type: DataType.UUID })
  declare studentId: string;

  @BelongsTo(() => Student)
  declare student?: Student;

  @AllowNull(false)
  @Column({ type: DataType.DECIMAL(12, 2) })
  declare amountUSD: number;

  @AllowNull(true)
  @ForeignKey(() => UserLogin)
  @Column({ type: DataType.UUID })
  declare createdBy?: string | null;

  @AllowNull(true)
  @Column({ type: DataType.JSONB })
  declare metadata?: any;
}
