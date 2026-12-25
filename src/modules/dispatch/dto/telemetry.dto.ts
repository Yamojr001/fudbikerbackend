import { MotionState, TelemetrySource } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsDateString,
  IsEnum,
  IsInt,
  IsLatitude,
  IsLongitude,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

export enum BikerAvailabilityReason {
  OFFLINE = 'OFFLINE',
  ON_BREAK = 'ON_BREAK',
  ON_PRAYER = 'ON_PRAYER',
  CLOSED_DAY = 'CLOSED_DAY',
}

export class GoOfflineDto {
  @IsOptional()
  @IsEnum(BikerAvailabilityReason)
  reason?: BikerAvailabilityReason;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  note?: string;
}

export class GoOnlineDto {
  @IsNumber()
  @IsLatitude()
  lat: number;

  @IsNumber()
  @IsLongitude()
  lng: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(5000)
  accuracyMeters?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(360)
  headingDeg?: number;
}

export class MotionSampleDto {
  @IsNumber()
  @IsLatitude()
  lat: number;

  @IsNumber()
  @IsLongitude()
  lng: number;

  @IsNumber()
  @Min(0)
  @Max(5000)
  accuracyMeters: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(60)
  speedMps?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(360)
  headingDeg?: number;

  @IsOptional()
  @IsNumber()
  @Min(-500)
  @Max(10000)
  altitudeMeters?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100000)
  distanceDeltaMeters?: number;

  @IsOptional()
  @IsEnum(MotionState)
  motionState?: MotionState;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  batteryPct?: number;

  @IsOptional()
  @IsEnum(TelemetrySource)
  source?: TelemetrySource;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  tripId?: string;

  @IsOptional()
  @IsDateString()
  recordedAt?: string;
}

export class BatchMotionSamplesDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => MotionSampleDto)
  samples: MotionSampleDto[];
}
