import { GateDirection } from '@prisma/client';
import {
  IsBoolean,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class GenerateQrTagsDto {
  @IsInt()
  @Min(1)
  @Max(200)
  count: number;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  batchName?: string;
}

export class AssignQrTagDto {
  @IsString()
  @MinLength(4)
  @MaxLength(64)
  bikerUserId: string;

  @IsOptional()
  @IsBoolean()
  replaceExisting?: boolean;
}

export class RevokeQrTagDto {
  @IsString()
  @MinLength(3)
  @MaxLength(255)
  reason: string;
}

export class ScanQrTagDto {
  @IsString()
  @MinLength(3)
  @MaxLength(128)
  codeOrToken: string;
}

export class RecordGateLogDto {
  @IsString()
  @MinLength(3)
  @MaxLength(128)
  codeOrToken: string;

  @IsEnum(GateDirection)
  direction: GateDirection;

  @IsString()
  @MinLength(2)
  @MaxLength(80)
  gateName: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  note?: string;
}

export class UpdateGateOfficerProfileDto {
  @IsString()
  @MinLength(2)
  @MaxLength(160)
  fullName: string;

  @IsString()
  @MinLength(10)
  @MaxLength(32)
  phone: string;
}
