import { PaymentMethod, VehicleType } from '@prisma/client';
import {
  IsEnum,
  IsInt,
  IsLatitude,
  IsLongitude,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class CreateTripDto {
  @IsOptional()
  @IsString()
  @MaxLength(64)
  originPlaceId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  destinationPlaceId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  originZoneId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  destinationZoneId?: string;

  @IsString()
  @MinLength(2)
  @MaxLength(180)
  pickupLabel: string;

  @IsNumber()
  @IsLatitude()
  pickupLat: number;

  @IsNumber()
  @IsLongitude()
  pickupLng: number;

  @IsOptional()
  @IsString()
  @MaxLength(180)
  dropoffLabel?: string;

  @IsOptional()
  @IsNumber()
  @IsLatitude()
  dropoffLat?: number;

  @IsOptional()
  @IsNumber()
  @IsLongitude()
  dropoffLng?: number;

  @IsEnum(PaymentMethod)
  paymentMethod: PaymentMethod;

  @IsOptional()
  @IsEnum(VehicleType)
  vehicleType?: VehicleType;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  preferredBikerId?: string;
}

export class VerifyPinDto {
  @IsString()
  @Length(4, 4)
  @Matches(/^\d{4}$/, { message: 'Trip PIN must be 4 digits' })
  pinCode: string;
}

export class CancelTripDto {
  @IsOptional()
  @IsString()
  @MaxLength(255)
  reason?: string;
}

export class RateTripDto {
  @IsInt()
  @Min(1)
  @Max(5)
  rating: number;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;
}

export class RemindBikerDto {
  @IsOptional()
  @IsString()
  @MaxLength(160)
  message?: string;
}
