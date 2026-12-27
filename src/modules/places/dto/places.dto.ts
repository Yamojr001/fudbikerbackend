import { CampusPlaceCategory } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsInt,
  IsLatitude,
  IsLongitude,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

export class LatLngPointDto {
  @IsNumber()
  @IsLatitude()
  lat: number;

  @IsNumber()
  @IsLongitude()
  lng: number;
}

export class CreateCampusZoneDto {
  @IsString()
  @Matches(/^[A-Z0-9_]{2,40}$/, { message: 'Zone code must be uppercase alphanumeric/underscores' })
  code: string;

  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name: string;

  @IsNumber()
  @IsLatitude()
  centerLat: number;

  @IsNumber()
  @IsLongitude()
  centerLng: number;

  @IsOptional()
  @IsInt()
  @Min(20)
  @Max(15000)
  radiusMeters?: number;

  @IsOptional()
  @ValidateIf((_, value) => value !== null && value !== undefined)
  @IsArray()
  @ArrayMinSize(3)
  @ValidateNested({ each: true })
  @Type(() => LatLngPointDto)
  polygon?: LatLngPointDto[] | null;
}

export class UpdateCampusZoneDto {
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsNumber()
  @IsLatitude()
  centerLat?: number;

  @IsOptional()
  @IsNumber()
  @IsLongitude()
  centerLng?: number;

  @IsOptional()
  @IsInt()
  @Min(20)
  @Max(15000)
  radiusMeters?: number;

  @IsOptional()
  @ValidateIf((_, value) => value !== null && value !== undefined)
  @IsArray()
  @ArrayMinSize(3)
  @ValidateNested({ each: true })
  @Type(() => LatLngPointDto)
  polygon?: LatLngPointDto[] | null;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class CreateCampusPlaceDto {
  @IsString()
  @MinLength(4)
  @MaxLength(64)
  zoneId: string;

  @IsString()
  @MinLength(2)
  @MaxLength(160)
  name: string;

  @IsEnum(CampusPlaceCategory)
  category: CampusPlaceCategory;

  @IsNumber()
  @IsLatitude()
  lat: number;

  @IsNumber()
  @IsLongitude()
  lng: number;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  aliases?: string[];

  @IsOptional()
  @IsBoolean()
  isQuickPick?: boolean;
}

export class UpdateCampusPlaceDto {
  @IsOptional()
  @IsString()
  @MinLength(4)
  @MaxLength(64)
  zoneId?: string;

  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(160)
  name?: string;

  @IsOptional()
  @IsEnum(CampusPlaceCategory)
  category?: CampusPlaceCategory;

  @IsOptional()
  @IsNumber()
  @IsLatitude()
  lat?: number;

  @IsOptional()
  @IsLongitude()
  @IsNumber()
  lng?: number;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  aliases?: string[];

  @IsOptional()
  @IsBoolean()
  isQuickPick?: boolean;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class ZoneFareItemDto {
  @IsString()
  @MinLength(4)
  @MaxLength(64)
  originZoneId: string;

  @IsString()
  @MinLength(4)
  @MaxLength(64)
  destinationZoneId: string;

  @IsInt()
  @Min(1000, { message: 'Fare must be at least 1000 kobo (₦10) to cover the app fee' })
  @Max(500_000)
  fareKobo: number;

  @IsOptional()
  @IsInt()
  @Min(1000, { message: 'Tricycle fare must be at least 1000 kobo (₦10) to cover the app fee' })
  @Max(500_000)
  tricycleFareKobo?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(60)
  estMinutes?: number;

  @IsOptional()
  @IsBoolean()
  symmetric?: boolean;
}

export class BulkUpsertFaresDto {
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => ZoneFareItemDto)
  fares: ZoneFareItemDto[];
}
