import {
  IsEmail,
  IsIn,
  IsOptional,
  IsString,
  Length,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';

export type SelfSignupRole = 'STUDENT' | 'BIKER';
export type LoginIntendedRole = 'STUDENT' | 'BIKER' | 'GATE_SECURITY';

export class RequestEmailOtpDto {
  @IsEmail()
  @MaxLength(191)
  email: string;

  @IsString()
  @MinLength(4)
  @MaxLength(128)
  deviceId: string;

  @IsOptional()
  @IsIn(['STUDENT', 'BIKER', 'GATE_SECURITY'])
  intendedRole?: LoginIntendedRole;
}

export class VerifyEmailOtpDto {
  @IsEmail()
  @MaxLength(191)
  email: string;

  @IsString()
  @Length(6, 6)
  @Matches(/^\d{6}$/, { message: 'OTP code must be a 6-digit number' })
  code: string;

  @IsString()
  @MinLength(4)
  @MaxLength(128)
  deviceId: string;

  @IsOptional()
  @IsIn(['STUDENT', 'BIKER', 'GATE_SECURITY'])
  intendedRole?: LoginIntendedRole;
}

export class GoogleAuthDto {
  @IsString()
  @MinLength(20)
  idToken: string;

  @IsOptional()
  @IsString()
  @MinLength(4)
  @MaxLength(128)
  deviceId?: string;

  @IsOptional()
  @IsIn(['STUDENT', 'BIKER', 'GATE_SECURITY'])
  intendedRole?: LoginIntendedRole;
}

export class RefreshTokenDto {
  @IsString()
  @MinLength(20)
  refreshToken: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  deviceId?: string;
}

export class LogoutDto {
  @IsString()
  @MinLength(20)
  refreshToken: string;
}

export class CheckAccountDto {
  @IsEmail()
  @MaxLength(191)
  email: string;
}

export class PinLoginDto {
  @IsEmail()
  @MaxLength(191)
  email: string;

  @IsString()
  @Length(4, 6)
  @Matches(/^\d{4,6}$/, { message: 'PIN must be 4 to 6 numeric digits' })
  pin: string;

  @IsOptional()
  @IsString()
  @MinLength(4)
  @MaxLength(128)
  deviceId?: string;
}

export class SetPinDto {
  @IsString()
  @Length(4, 6)
  @Matches(/^\d{4,6}$/, { message: 'PIN must be 4 to 6 numeric digits' })
  pin: string;

  @IsOptional()
  @IsString()
  @Length(4, 6)
  @Matches(/^\d{4,6}$/, { message: 'Current PIN must be 4 to 6 numeric digits' })
  currentPin?: string;
}
