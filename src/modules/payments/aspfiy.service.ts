import {
  BadRequestException,
  Injectable,
  Logger,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  JournalType,
  LedgerAccountType,
  PaymentProvider,
  PaymentStatus,
} from '@prisma/client';
import * as crypto from 'crypto';
import { AuthenticatedUser } from '../../common/decorators/current-user.decorator';
import { PrismaService } from '../../prisma/prisma.service';
import { DispatchGateway } from '../dispatch/dispatch.gateway';
import { LedgerService } from '../ledger/ledger.service';

const ASPFIY_PALMPAY_PROVIDER = 'ASPFIY_PALMPAY';
const ASPFIY_RESERVE_PALMPAY_URL = 'https://api-v1.aspfiy.com/reserve-palmpay/';
const WEBHOOK_MAX_AGE_SECONDS = 300; // 5-minute replay window

interface AspfiyWebhookPayload {
  event?: string;
  data?: {
    type?: string;
    reference?: string;
    merchant_reference?: string;
    wiaxy_ref?: string;
    aspfiy_ref?: string;
    transaction_ref?: string;
    amount?: string | number;
    created_at?: string;
    account?: {
      account_number?: string;
      account_name?: string;
      bank_name?: string;
      bank?: string;
    };
    payer?: {
      account_number?: string;
      account_name?: string;
      first_name?: string;
      last_name?: string;
    };
  };
}

/**
 * Parses a Naira decimal string (e.g. "25000.00" or "500") into exact integer kobo (BigInt)
 * without ever using IEEE-754 floating-point math.
 */
export function parseNairaStringToKobo(raw: string | number | undefined): bigint {
  if (raw === undefined || raw === null) {
    throw new BadRequestException('Missing Naira amount');
  }
  const str = String(raw).replace(/,/g, '').trim();
  if (!/^\d+(\.\d{1,2})?$/.test(str)) {
    throw new BadRequestException(`Invalid Naira amount format: ${str}`);
  }
  const [whole, frac = ''] = str.split('.');
  const kobo = BigInt(whole) * 100n + BigInt(frac.padEnd(2, '0'));
  if (kobo <= 0n) {
    throw new BadRequestException('Deposit amount must be greater than zero');
  }
  return kobo;
}

@Injectable()
export class AspfiyService {
  private readonly logger = new Logger(AspfiyService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly ledgerService: LedgerService,
    @Optional() private readonly dispatchGateway?: DispatchGateway,
  ) {}

  async getVirtualAccount(userId: string) {
    const existing = await this.prisma.virtualAccount.findUnique({
      where: {
        userId_provider: {
          userId,
          provider: ASPFIY_PALMPAY_PROVIDER,
        },
      },
    });
    return {
      account: existing ? this.serializeAccount(existing) : null,
    };
  }

  /**
   * Returns the user's permanent PalmPay virtual account, or reserves one via
   * Aspfiy (`POST https://api-v1.aspfiy.com/reserve-palmpay/`) on first request.
   */
  async getOrCreatePalmPayVirtualAccount(actor: AuthenticatedUser) {
    const existing = await this.prisma.virtualAccount.findUnique({
      where: {
        userId_provider: {
          userId: actor.id,
          provider: ASPFIY_PALMPAY_PROVIDER,
        },
      },
    });
    if (existing) {
      return {
        created: false,
        account: this.serializeAccount(existing),
      };
    }

    const user = await this.prisma.user.findUnique({
      where: { id: actor.id },
      select: { id: true, email: true, fullName: true, phone: true },
    });
    if (!user) {
      throw new BadRequestException('User account not found');
    }

    const { firstName, lastName } = this.splitName(user.fullName, user.email);
    const phone = this.normalizeNigerianPhone(user.phone);
    if (!phone) {
      throw new BadRequestException(
        'Please complete your profile with a valid phone number before generating a PalmPay virtual account.',
      );
    }

    const merchantReference = `fud-va-${user.id}`;
    const secretKey = this.configService.get<string>('ASPFIY_SECRET_KEY')?.trim();

    if (!secretKey) {
      // Deterministic sandbox virtual account when ASPFIY_SECRET_KEY is not configured yet
      const hashDigits = BigInt(
        `0x${crypto.createHash('sha256').update(user.id).digest('hex').slice(0, 12)}`,
      )
        .toString()
        .slice(0, 8)
        .padStart(8, '0');
      const sandboxAccountNumber = `81${hashDigits}`;
      const created = await this.prisma.virtualAccount.create({
        data: {
          userId: user.id,
          provider: ASPFIY_PALMPAY_PROVIDER,
          merchantReference,
          accountNumber: sandboxAccountNumber,
          accountName: `FUD BIKE / ${firstName.toUpperCase()} ${lastName.toUpperCase()}`,
          bankName: 'PalmPay',
          status: 'SANDBOX',
        },
      });
      this.logger.warn(
        `ASPFIY_SECRET_KEY not set — provisioned sandbox PalmPay virtual account ${sandboxAccountNumber} for ${user.email}`,
      );
      return {
        created: true,
        sandbox: true,
        account: this.serializeAccount(created),
      };
    }

    const webhookUrl = this.resolveWebhookUrl();
    const response = await fetch(ASPFIY_RESERVE_PALMPAY_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secretKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        email: user.email.trim().toLowerCase(),
        reference: merchantReference,
        firstName,
        lastName,
        phone,
        webhookUrl,
      }),
    });

    const rawText = await response.text();
    let payload: Record<string, unknown> = {};
    try {
      payload = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
    } catch {
      this.logger.error(`Non-JSON response from Aspfiy reserve-palmpay: ${rawText.slice(0, 200)}`);
    }

    const extracted = this.extractAccountFromAspfiyResponse(payload);
    if (!response.ok || !extracted.accountNumber) {
      const errMsg =
        (typeof payload.message === 'string' && payload.message) ||
        `Aspfiy could not reserve PalmPay account (HTTP ${response.status})`;
      this.logger.error(`Aspfiy reserve-palmpay failed: ${errMsg} | body=${rawText.slice(0, 300)}`);
      throw new BadRequestException(errMsg);
    }

    const created = await this.prisma.virtualAccount.create({
      data: {
        userId: user.id,
        provider: ASPFIY_PALMPAY_PROVIDER,
        merchantReference,
        accountNumber: extracted.accountNumber,
        accountName:
          extracted.accountName ||
          `FUD BIKE / ${firstName.toUpperCase()} ${lastName.toUpperCase()}`,
        bankName: extracted.bankName || 'PalmPay',
        status: 'ACTIVE',
      },
    });

    return {
      created: true,
      sandbox: false,
      account: this.serializeAccount(created),
    };
  }

  /**
   * Handles incoming Aspfiy PalmPay deposit webhooks:
   * 1. Verifies optional secret path token (if ASPFIY_WEBHOOK_TOKEN is set).
   * 2. Verifies HMAC-SHA256 (`x-wiaxy-signature-256` + `x-wiaxy-timestamp` over rawBody),
   *    or optional legacy MD5 (`x-wiaxy-signature`) when `ASPFIY_ALLOW_LEGACY_MD5=true`.
   * 3. Validates `merchant_reference` + `account_number` against `virtual_accounts`.
   * 4. Parses Naira string to exact BigInt kobo and posts an idempotent double-entry journal.
   * 5. Pushes real-time `wallet:updated` over Socket.IO to the user's phone.
   */
  async handleWebhook(
    rawBody: Buffer | undefined,
    headers: {
      signature256?: string;
      timestamp?: string;
      legacySignature?: string;
    },
    pathToken?: string,
  ) {
    const expectedPathToken = this.configService.get<string>('ASPFIY_WEBHOOK_TOKEN')?.trim();
    if (expectedPathToken) {
      if (
        !pathToken ||
        pathToken.length !== expectedPathToken.length ||
        !crypto.timingSafeEqual(Buffer.from(pathToken), Buffer.from(expectedPathToken))
      ) {
        throw new UnauthorizedException('Invalid Aspfiy webhook path token');
      }
    }

    if (!rawBody || rawBody.length === 0) {
      throw new BadRequestException('Missing raw webhook body');
    }

    const secretKey = this.configService.get<string>('ASPFIY_SECRET_KEY')?.trim();
    if (!secretKey) {
      throw new UnauthorizedException('ASPFIY_SECRET_KEY is not configured');
    }

    this.verifySignature(rawBody, secretKey, headers);

    let payload: AspfiyWebhookPayload;
    try {
      payload = JSON.parse(rawBody.toString('utf8')) as AspfiyWebhookPayload;
    } catch {
      throw new BadRequestException('Malformed Aspfiy webhook JSON');
    }

    const eventName = (payload.event ?? '').trim().toUpperCase();
    const isPaymentEvent =
      eventName === 'PAYMENT_NOTIFICATION' || eventName === 'PAYMENT_NOTIFIFICATION';
    const txnType = (payload.data?.type ?? '').trim().toUpperCase();

    if (!isPaymentEvent || txnType !== 'RESERVED_ACCOUNT_TRANSACTION') {
      return { received: true, ignored: true, event: payload.event ?? null };
    }

    const data = payload.data!;
    const providerTxnRef = data.reference?.trim();
    const merchantRef = data.merchant_reference?.trim();
    const accountNumber = data.account?.account_number?.trim();
    const interBankRef =
      data.wiaxy_ref?.trim() || data.aspfiy_ref?.trim() || data.transaction_ref?.trim() || null;

    if (!providerTxnRef || !merchantRef) {
      throw new BadRequestException('Aspfiy webhook missing transaction or merchant reference');
    }

    const amountKobo = parseNairaStringToKobo(data.amount);

    const virtualAccount = await this.prisma.virtualAccount.findUnique({
      where: { merchantReference: merchantRef },
      include: {
        user: { select: { id: true, role: true, email: true } },
      },
    });

    if (!virtualAccount) {
      this.logger.warn(`Aspfiy webhook for unknown merchant_reference=${merchantRef}`);
      return { received: true, ignored: true, reason: 'unknown_virtual_account' };
    }

    if (accountNumber && virtualAccount.accountNumber !== accountNumber) {
      throw new UnauthorizedException('Aspfiy webhook account_number does not match reserved account');
    }

    const paymentReference = `aspfiy:${providerTxnRef}`;
    const rawEventHash = crypto.createHash('sha256').update(rawBody).digest('hex');

    const result = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.payment.findUnique({
        where: { reference: paymentReference },
      });

      if (existing && existing.status === PaymentStatus.SUCCEEDED) {
        return {
          alreadyProcessed: true,
          paymentId: existing.id,
          userId: virtualAccount.user.id,
          role: virtualAccount.user.role,
          amountKobo: existing.amountKobo,
        };
      }

      const payment = existing
        ? await tx.payment.update({
            where: { id: existing.id },
            data: {
              status: PaymentStatus.SUCCEEDED,
              amountKobo,
              rawEventHash,
              processedAt: new Date(),
            },
          })
        : await tx.payment.create({
            data: {
              userId: virtualAccount.user.id,
              reference: paymentReference,
              provider: PaymentProvider.ASPFIY,
              amountKobo,
              status: PaymentStatus.SUCCEEDED,
              rawEventHash,
              processedAt: new Date(),
            },
          });

      const clearing = await this.ledgerService.ensureSystemAccount(
        LedgerAccountType.ASPFIY_CLEARING,
        tx,
      );
      const userWallet = await this.ledgerService.ensureUserWallet(
        virtualAccount.user.id,
        virtualAccount.user.role,
        tx,
      );

      const payerName =
        data.payer?.account_name?.trim() ||
        [data.payer?.first_name, data.payer?.last_name].filter(Boolean).join(' ').trim() ||
        'Bank Transfer';

      const posted = await this.ledgerService.postJournal(
        {
          reference: `TOPUP:ASPFIY:${providerTxnRef}`,
          journalType: JournalType.WALLET_TOPUP,
          description: `PalmPay bank transfer from ${payerName} (${interBankRef ?? providerTxnRef})`,
          metadata: {
            provider: 'ASPFIY_PALMPAY',
            paymentId: payment.id,
            aspfiyReference: providerTxnRef,
            interBankRef,
            accountNumber: virtualAccount.accountNumber,
            payerName,
          },
          entries: [
            { accountId: clearing.id, debitKobo: amountKobo },
            { accountId: userWallet.id, creditKobo: amountKobo },
          ],
        },
        tx,
      );

      return {
        alreadyProcessed: false,
        paymentId: payment.id,
        journalId: posted.journal.id,
        userId: virtualAccount.user.id,
        role: virtualAccount.user.role,
        amountKobo,
      };
    });

    if (!result.alreadyProcessed && this.dispatchGateway) {
      const updatedSummary = await this.ledgerService.getWalletSummary(
        result.userId,
        result.role,
      );
      this.dispatchGateway.emitToUser(result.userId, 'wallet:updated', {
        balanceKobo: updatedSummary.balanceKobo,
        deltaKobo: Number(result.amountKobo),
        reference: paymentReference,
        reason: 'PALMPAY_DEPOSIT',
        at: new Date().toISOString(),
      });
      this.dispatchGateway.notifyChanged(['overview'], [result.userId]);
    }

    return {
      received: true,
      alreadyProcessed: result.alreadyProcessed,
      reference: paymentReference,
      creditedKobo: Number(result.amountKobo),
    };
  }

  private verifySignature(
    rawBody: Buffer,
    secretKey: string,
    headers: { signature256?: string; timestamp?: string; legacySignature?: string },
  ): void {
    const sig256 = headers.signature256?.trim();
    const timestamp = headers.timestamp?.trim();

    if (sig256 && timestamp) {
      const tsNum = Number(timestamp);
      if (Number.isFinite(tsNum)) {
        const tsSec = tsNum > 1e12 ? Math.floor(tsNum / 1000) : tsNum;
        const nowSec = Math.floor(Date.now() / 1000);
        if (Math.abs(nowSec - tsSec) > WEBHOOK_MAX_AGE_SECONDS) {
          throw new UnauthorizedException('Aspfiy webhook timestamp outside allowed 5-minute window');
        }
      }

      const signedPayload = `${timestamp}.${rawBody.toString('utf8')}`;
      const expected = crypto.createHmac('sha256', secretKey).update(signedPayload).digest('hex');
      const ok =
        sig256.length === expected.length &&
        crypto.timingSafeEqual(Buffer.from(sig256.toLowerCase()), Buffer.from(expected.toLowerCase()));
      if (!ok) {
        throw new UnauthorizedException('Invalid Aspfiy x-wiaxy-signature-256');
      }
      return;
    }

    const allowLegacyMd5 =
      (this.configService.get<string>('ASPFIY_ALLOW_LEGACY_MD5') ?? '').trim().toLowerCase() ===
      'true';
    const legacySig = headers.legacySignature?.trim();

    if (allowLegacyMd5 && legacySig) {
      const expectedMd5 = crypto.createHash('md5').update(secretKey).digest('hex');
      const ok =
        legacySig.length === expectedMd5.length &&
        crypto.timingSafeEqual(
          Buffer.from(legacySig.toLowerCase()),
          Buffer.from(expectedMd5.toLowerCase()),
        );
      if (!ok) {
        throw new UnauthorizedException('Invalid Aspfiy legacy x-wiaxy-signature');
      }
      return;
    }

    throw new UnauthorizedException(
      'Missing Aspfiy webhook signature headers (x-wiaxy-signature-256 & x-wiaxy-timestamp)',
    );
  }

  private resolveWebhookUrl(): string {
    const explicit = this.configService.get<string>('ASPFIY_WEBHOOK_URL')?.trim();
    if (explicit) return explicit;
    const token = this.configService.get<string>('ASPFIY_WEBHOOK_TOKEN')?.trim();
    const base =
      this.configService.get<string>('PUBLIC_API_BASE_URL')?.trim() ||
      'https://bike.phronixai.app/api/v1';
    const cleanBase = base.replace(/\/+$/, '');
    return token ? `${cleanBase}/webhooks/aspfiy/${token}` : `${cleanBase}/webhooks/aspfiy`;
  }

  private extractAccountFromAspfiyResponse(payload: Record<string, unknown>): {
    accountNumber: string | null;
    accountName: string | null;
    bankName: string | null;
  } {
    const data =
      payload.data && typeof payload.data === 'object'
        ? (payload.data as Record<string, unknown>)
        : payload;
    const account =
      data.account && typeof data.account === 'object'
        ? (data.account as Record<string, unknown>)
        : data;

    const pickStr = (...vals: unknown[]): string | null => {
      for (const v of vals) {
        if (typeof v === 'string' && v.trim().length > 0) return v.trim();
        if (typeof v === 'number') return String(v);
      }
      return null;
    };

    return {
      accountNumber: pickStr(
        account.account_number,
        account.accountNumber,
        data.account_number,
        data.accountNumber,
      ),
      accountName: pickStr(
        account.account_name,
        account.accountName,
        data.account_name,
        data.accountName,
      ),
      bankName: pickStr(
        account.bank_name,
        account.bankName,
        account.bank,
        data.bank_name,
        'PalmPay',
      ),
    };
  }

  private splitName(fullName: string | null, email: string): { firstName: string; lastName: string } {
    const cleaned = (fullName ?? '').trim().replace(/\s+/g, ' ');
    if (cleaned.length >= 2) {
      const parts = cleaned.split(' ');
      if (parts.length >= 2) {
        return { firstName: parts[0], lastName: parts.slice(1).join(' ') };
      }
      return { firstName: parts[0], lastName: 'FUD' };
    }
    const prefix = email.split('@')[0].replace(/[^a-zA-Z]/g, '') || 'FUDUser';
    return { firstName: prefix.slice(0, 20), lastName: 'User' };
  }

  private normalizeNigerianPhone(phone: string | null): string | null {
    if (!phone) return null;
    const digits = phone.replace(/[^\d]/g, '');
    if (digits.length === 13 && digits.startsWith('234')) {
      return `0${digits.slice(3)}`;
    }
    if (digits.length === 11 && digits.startsWith('0')) {
      return digits;
    }
    if (digits.length >= 10) {
      return digits;
    }
    return null;
  }

  private serializeAccount(row: {
    id: string;
    provider: string;
    merchantReference: string;
    accountNumber: string;
    accountName: string;
    bankName: string;
    status: string;
    createdAt: Date;
  }) {
    return {
      id: row.id,
      provider: row.provider,
      merchantReference: row.merchantReference,
      accountNumber: row.accountNumber,
      accountName: row.accountName,
      bankName: row.bankName,
      status: row.status,
      createdAt: row.createdAt,
    };
  }
}
