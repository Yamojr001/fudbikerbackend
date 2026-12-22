import { IncidentStatus } from '@prisma/client';
import {
  IsEnum,
  IsLatitude,
  IsLongitude,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';

export class TriggerSosDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @IsOptional()
  @IsNumber()
  @IsLatitude()
  lat?: number;

  @IsOptional()
  @IsNumber()
  @IsLongitude()
  lng?: number;
}

export class InspectIncidentTripDto {
  @IsString()
  @MinLength(8, { message: 'Provide a clear security investigation reason (min 8 chars)' })
  @MaxLength(500)
  reason: string;
}

export class UpdateIncidentStatusDto {
  @IsEnum(IncidentStatus)
  status: IncidentStatus;

  @IsString()
  @MinLength(4)
  @MaxLength(500)
  resolutionNote: string;
}
