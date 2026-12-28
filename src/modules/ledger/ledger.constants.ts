import { BadRequestException } from '@nestjs/common';
import { LedgerAccountType } from '@prisma/client';

export const APP_FEE_KOBO = 1000n; // ₦10 flat app fee charged from biker
export const BIKER_MIN_ONLINE_BALANCE_KOBO = 1_000n; // ₦10 (1,000 kobo) minimum biker fee wallet balance

export const SYSTEM_ACCOUNT_CODES: Record<
  Exclude<LedgerAccountType, 'STUDENT_WALLET' | 'BIKER_WALLET'>,
  string
> = {
  APP_FEE_POOL: 'SYSTEM:APP_FEE_POOL',
  SCHOOL_SHARE: 'SYSTEM:SCHOOL_SHARE',
  SECURITY_SHARE: 'SYSTEM:SECURITY_SHARE',
  MAINTENANCE_SHARE: 'SYSTEM:MAINTENANCE_SHARE',
  PROVIDER_SHARE: 'SYSTEM:PROVIDER_SHARE',
  PAYSTACK_CLEARING: 'SYSTEM:PAYSTACK_CLEARING',
  ASPFIY_CLEARING: 'SYSTEM:ASPFIY_CLEARING',
};

export interface FeeSplitResult {
  totalPoolKobo: bigint;
  schoolShareKobo: bigint;
  securityShareKobo: bigint;
  maintenanceShareKobo: bigint;
  providerShareKobo: bigint;
  remainderKobo: bigint;
}

/**
 * Splits integer kobo across 35% School / 15% Security / 15% Maintenance / 35% Provider.
 * Any indivisible remainder kobo is deterministically assigned to Maintenance so
 * total credits ALWAYS equal totalPoolKobo to the exact kobo.
 */
export function computeDailyFeeSplit(totalPoolKobo: bigint): FeeSplitResult {
  if (totalPoolKobo <= 0n) {
    throw new BadRequestException('Settlement pool must be greater than zero kobo');
  }

  const schoolShareKobo = (totalPoolKobo * 35n) / 100n;
  const securityShareKobo = (totalPoolKobo * 15n) / 100n;
  const maintenanceBaseKobo = (totalPoolKobo * 15n) / 100n;
  const providerShareKobo = (totalPoolKobo * 35n) / 100n;

  const distributed =
    schoolShareKobo + securityShareKobo + maintenanceBaseKobo + providerShareKobo;
  const remainderKobo = totalPoolKobo - distributed;
  const maintenanceShareKobo = maintenanceBaseKobo + remainderKobo;

  if (
    schoolShareKobo + securityShareKobo + maintenanceShareKobo + providerShareKobo !==
    totalPoolKobo
  ) {
    throw new Error('Invariant violation: fee split does not sum to totalPoolKobo');
  }

  return {
    totalPoolKobo,
    schoolShareKobo,
    securityShareKobo,
    maintenanceShareKobo,
    providerShareKobo,
    remainderKobo,
  };
}
