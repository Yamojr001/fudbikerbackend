import { IsInt, Max, Min } from 'class-validator';

export class InitTopUpDto {
  @IsInt()
  @Min(10_000, { message: 'Minimum wallet top-up is 10,000 kobo (₦100)' })
  @Max(5_000_000, { message: 'Maximum single top-up is 5,000,000 kobo (₦50,000)' })
  amountKobo: number;
}
