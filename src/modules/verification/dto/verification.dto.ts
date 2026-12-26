import { PaymentMethod, StudentIdType, VehicleType } from '@prisma/client';
import {
  IsBoolean,
  IsEnum,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';

export class SubmitStudentVerificationDto {
  @IsString()
  @MinLength(2)
  @MaxLength(160)
  fullName: string;

  @IsString()
  @Matches(/^\+?[0-9]{10,15}$/, { message: 'Provide a valid Nigerian or international phone number' })
  phone: string;

  @IsString()
  @MinLength(2)
  @MaxLength(120)
  faculty: string;

  @IsEnum(StudentIdType)
  idType: StudentIdType;

  @IsString()
  @MinLength(6)
  @MaxLength(64)
  idNumber: string;

  @IsString()
  @Matches(/^student-id\/[a-f0-9-]+\.(jpg|png)$/)
  idPhotoKey: string;
}

export class UpdateStudentSettingsDto {
  @IsOptional()
  @IsEnum(PaymentMethod)
  defaultPaymentMethod?: PaymentMethod;

  @IsOptional()
  @IsBoolean()
  notifyArrivalAlerts?: boolean;

  @IsOptional()
  @IsBoolean()
  notifyCampusNotices?: boolean;
}

export class CreateTrustedContactDto {
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name: string;

  @IsString()
  @MinLength(2)
  @MaxLength(64)
  relationship: string;

  @IsString()
  @Matches(/^\+?[0-9]{10,15}$/)
  phone: string;
}

export class SubmitBikerVerificationDto {
  @IsOptional()
  @IsEnum(VehicleType)
  vehicleType?: VehicleType;

  @IsString()
  @MinLength(2)
  @MaxLength(160)
  fullName: string;

  @IsString()
  @Matches(/^\+?[0-9]{10,15}$/)
  phone: string;

  @IsString()
  @MinLength(5)
  @MaxLength(32)
  plateNumber: string;

  @IsString()
  @Matches(/^\d{11}$/, { message: 'NIN must be exactly 11 digits' })
  ninNumber: string;

  @IsString()
  @Matches(/^biker-nin\/[a-f0-9-]+\.(jpg|png)$/)
  ninPhotoKey: string;

  @IsString()
  @Matches(/^biker-papers\/[a-f0-9-]+\.(jpg|png)$/)
  papersPhotoKey: string;

  @IsOptional()
  @IsString()
  @Matches(/^biker-clearance\/[a-f0-9-]+\.(jpg|png)$/)
  clearancePhotoKey?: string;
}

export class ApproveBikerDto {
  @IsString()
  @MinLength(3)
  @MaxLength(64)
  securityBadgeNo: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class RejectBikerDto {
  @IsString()
  @MinLength(5)
  @MaxLength(500)
  reason: string;
}

export class SuspendUserDto {
  @IsString()
  @MinLength(5)
  @MaxLength(500)
  reason: string;
}
