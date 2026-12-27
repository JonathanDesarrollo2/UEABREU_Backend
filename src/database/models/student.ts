// src/database/models/student.ts
import {
  Table, Column, Model, DataType, Default, PrimaryKey,
  IsUUID, AllowNull, Length, ForeignKey, BelongsTo, HasMany
} from "sequelize-typescript";
import { typestudent_full } from "../types/student";
import Representative from "./representative";
import UserLogin from "./userlogin";
import StudentSchedule from "./StudentSchedule";
import FeeItem from "./feeItem";

@Table({
  tableName: 'student',
  freezeTableName: true,
  timestamps: true,
})
export default class Student extends Model<typestudent_full> {
  
  @IsUUID("all")
  @PrimaryKey
  @Default(DataType.UUIDV4)
  @Column({ type: DataType.UUID })
  declare id?: string;

  @AllowNull(false)
  @Length({ min: 3, max: 100 })
  @Column({ type: DataType.STRING(100) })
  declare fullName?: string;

  @AllowNull(true)
  @Length({ min: 6, max: 20 })
  @Column({ type: DataType.STRING(20), unique: true })
  declare identityCard?: string;

  @AllowNull(false)
  @Column({ type: DataType.DATE })
  declare birthDate?: Date;

  @AllowNull(false)
  @Column({ type: DataType.STRING(100) })
  declare nationality?: string;

  @AllowNull(false)
  @Column({ type: DataType.STRING(100) })
  declare birthCountry?: string;

  @AllowNull(false)
  @Column({ type: DataType.STRING(50) })
  declare state?: string;

  @AllowNull(false)
  @Column({ type: DataType.STRING(100) })
  declare zone?: string;

  @AllowNull(false)
  @Column({ type: DataType.TEXT })
  declare addressDescription?: string;

  @AllowNull(true)
  @Column({ type: DataType.STRING(15) })
  declare phone?: string;

  @AllowNull(false)
  @Default(false)
  @Column({ type: DataType.BOOLEAN })
  declare hasAllergies?: boolean;

  @AllowNull(true)
  @Column({ type: DataType.TEXT })
  declare allergiesDescription?: string;

  @AllowNull(false)
  @Default(false)
  @Column({ type: DataType.BOOLEAN })
  declare hasDiseases?: boolean;

  @AllowNull(true)
  @Column({ type: DataType.TEXT })
  declare diseasesDescription?: string;

  @AllowNull(false)
  @Column({ type: DataType.STRING(100) })
  declare emergencyContact?: string;

  @AllowNull(false)
  @Column({ type: DataType.STRING(15) })
  declare emergencyPhone?: string;

  @AllowNull(true)
  @Column({ type: DataType.DATE })
  declare admissionDate?: Date;

  @AllowNull(true)
  @Column({ type: DataType.STRING(20) })
  declare initialSchoolYear?: string;

  @AllowNull(true)
  @Column({ type: DataType.STRING(20) })
  declare currentGrade?: string;

  @AllowNull(true)
  @Column({ type: DataType.STRING(10) })
  declare section?: string;

  @AllowNull(false)
  @Default('pendiente')
  @Column({ 
    type: DataType.ENUM('pendiente', 'regular', 'repitiente', 'condicionado', 'inactivo')
  })
  declare status?: 'pendiente' | 'regular' | 'repitiente' | 'condicionado' | 'inactivo';

  @AllowNull(false)
  @Default(0.00)
  @Column({ 
    type: DataType.DECIMAL(12, 2),
    get() {
      const value = this.getDataValue('balance');
      return value !== null && value !== undefined ? parseFloat(value) : 0.00;
    }
  })
  declare balance?: number;

  // --- NUEVOS CAMPOS ---
  @AllowNull(false)
  @Default(0)
  @Column({ type: DataType.DECIMAL(5, 2) })
  declare exonerationPercent?: number;

  @AllowNull(false)
  @Default(false)
  @Column({ type: DataType.BOOLEAN })
  declare hasPaidInscription?: boolean;
  // --- FIN NUEVOS CAMPOS ---

  @AllowNull(true)
  @Column({ type: DataType.STRING(150) })
  declare previousSchool?: string;

  @AllowNull(true)
  @Column({ type: DataType.STRING(100) })
  declare municipality?: string;

  @ForeignKey(() => Representative)
  @AllowNull(false)
  @Column({ type: DataType.UUID })
  declare representativeId?: string;

  @BelongsTo(() => Representative)
  declare representative?: Representative;

  @ForeignKey(() => UserLogin)
  @AllowNull(true)
  @Column({ type: DataType.UUID })
  declare userId?: string;

  @BelongsTo(() => UserLogin)
  declare user?: UserLogin;

  @AllowNull(true)
  @Column({ type: DataType.TEXT })
  declare comment1?: string;

  @AllowNull(true)
  @Column({ type: DataType.TEXT })
  declare comment2?: string;

  @AllowNull(true)
  @Column({ type: DataType.TEXT })
  declare comment3?: string;

  @AllowNull(true)
  @Column({ type: DataType.STRING(50) })
  declare class?: string;

  @HasMany(() => StudentSchedule)
  declare studentSchedules?: StudentSchedule[];

  @HasMany(() => FeeItem)
  declare feeItems?: FeeItem[];
}