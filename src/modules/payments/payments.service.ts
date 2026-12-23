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
  Prisma,
} from '@prisma/client';
import * as crypto from 'crypto';
import { AuthenticatedUser } from '../../common/decorators/current-user.decorator';
import { PrismaService } from '../../prisma/prisma.service';
import { DispatchGateway } from '../dispatch/dispatch.gateway';
import { LedgerService } from '../ledger/ledger.service';
import { InitTopUpDto } from './dto/payments.dto';

interface PaystackWebhookEvent {
  event?: string;
  data?: {
    reference?: string;
    amount?: number;
    status?: string;
  };
}

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly ledgerService: LedgerService,
    @Optional() private readonly dispatchGateway?: DispatchGateway,
  ) {}

  async initTopUp(user: AuthenticatedUser, dto: InitTopUpDto) {
    const reference = `FUD-TOPUP-${Date.now()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

    await this.prisma.payment.create({
      data: {
        userId: user.id,
        reference,
        provider: PaymentProvider.PAYSTACK,
        amountKobo: BigInt(dto.amountKobo),
        status: PaymentStatus.PENDING,
      },
    });

    const paystackSecret = this.configService.get<string>('PAYSTACK_SECRET_KEY')?.trim();

    if (!paystackSecret) {
      return {
        reference,
        amountKobo: dto.amountKobo,
        provider: 'PAYSTACK_DEV_SANDBOX',
        authorizationUrl: `https://checkout.paystack.com/dev-sandbox/${reference}`,
      };
    }

    const response = await fetch('https://api.paystack.co/transaction/initialize', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${paystackSecret}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        email: user.email,
        amount: dto.amountKobo,
        reference,
        metadata: { userId: user.id, role: user.role },
      }),
    });

    const payload = (await response.json()) as {
      status?: boolean;
      message?: string;
      data?: { authorization_url?: string; access_code?: string };
    };

    if (!response.ok || !payload.status || !payload.data?.authorization_url) {
      throw new BadRequestException(payload.message ?? 'Could not initialize Paystack checkout');
    }

    return {
      reference,
      amountKobo: dto.amountKobo,
      provider: 'PAYSTACK',
      authorizationUrl: payload.data.authorization_url,
      accessCode: payload.data.access_code,
    };
  }

  /**
   * Section 8 Rule 3 & Section 9:
   * 1. Verify HMAC-SHA512 signature against RAW request bytes BEFORE parsing JSON.
   * 2. Lock `payments.reference` inside a MySQL transaction.
   * 3. If already SUCCEEDED, return idempotently without crediting twice.
   */
  async handlePaystackWebhook(rawBody: Buffer | undefined, signatureHeader: string | undefined) {
    if (!rawBody || rawBody.length === 0) {
      throw new BadRequestException('Missing raw webhook body');
    }
    if (!signatureHeader) {
      throw new UnauthorizedException('Missing x-paystack-signature header');
    }

    const webhookSecret =
      this.configService.get<string>('PAYSTACK_WEBHOOK_SECRET')?.trim() ||
      this.configService.get<string>('PAYSTACK_SECRET_KEY')?.trim();

    if (!webhookSecret) {
      throw new UnauthorizedException('Paystack webhook secret is not configured');
    }

    const expectedSignature = crypto
      .createHmac('sha512', webhookSecret)
      .update(rawBody)
      .digest('hex');

    const sigMatches =
      signatureHeader.length === expectedSignature.length &&
      crypto.timingSafeEqual(Buffer.from(signatureHeader), Buffer.from(expectedSignature));

    if (!sigMatches) {
      throw new UnauthorizedException('Invalid Paystack webhook signature');
    }

    let event: PaystackWebhookEvent;
    try {
      event = JSON.parse(rawBody.toString('utf8')) as PaystackWebhookEvent;
    } catch {
      throw new BadRequestException('Malformed Paystack webhook JSON');
    }

    if (event.event !== 'charge.success') {
      return { received: true, ignoredEvent: event.event ?? 'unknown' };
    }

    const reference = event.data?.reference?.trim();
    const paidAmount = event.data?.amount;
    if (!reference || typeof paidAmount !== 'number' || !Number.isInteger(paidAmount)) {
      throw new BadRequestException('Invalid charge.success payload');
    }

    const rawEventHash = crypto.createHash('sha256').update(rawBody).digest('hex');

    const txResult = await this.prisma.$transaction(async (tx) => {
      const lockedRows = await tx.$queryRaw<
        Array<{ id: string; user_id: string; amount_kobo: bigint; status: PaymentStatus }>
      >(
        Prisma.sql`SELECT id, user_id, amount_kobo, status FROM payments WHERE reference = ${reference} FOR UPDATE`,
      );

      if (lockedRows.length === 0) {
        this.logger.warn(`Paystack webhook received for unknown reference: ${reference}`);
        return { received: true, ignoredUnknownReference: reference };
      }

      const payment = lockedRows[0];

      // Strict idempotency: never credit the same top-up twice!
      if (payment.status === PaymentStatus.SUCCEEDED) {
        return { received: true, idempotent: true, reference };
      }

      if (BigInt(paidAmount) !== BigInt(payment.amount_kobo)) {
        await tx.payment.update({
          where: { id: payment.id },
          data: { status: PaymentStatus.FAILED, rawEventHash, processedAt: new Date() },
        });
        throw new BadRequestException('Paystack paid amount does not match initialized payment');
      }

      const user = await tx.user.findUniqueOrThrow({
        where: { id: payment.user_id },
        select: { id: true, role: true },
      });

      await tx.payment.update({
        where: { id: payment.id },
        data: {
          status: PaymentStatus.SUCCEEDED,
          rawEventHash,
          processedAt: new Date(),
        },
      });

      const [paystackClearing, userWallet] = await Promise.all([
        this.ledgerService.ensureSystemAccount(LedgerAccountType.PAYSTACK_CLEARING, tx),
        this.ledgerService.ensureUserWallet(user.id, user.role, tx),
      ]);

      const amountKobo = BigInt(payment.amount_kobo);
      await this.ledgerService.postJournal(
        {
          reference: `paystack:${reference}`,
          journalType: JournalType.WALLET_TOPUP,
          description: 'Wallet Top Up (Paystack)',
          metadata: { paymentId: payment.id, reference, amountKobo: Number(amountKobo) },
          entries: [
            { accountId: paystackClearing.id, debitKobo: amountKobo },
            { accountId: userWallet.id, creditKobo: amountKobo },
          ],
        },
        tx,
      );

      return {
        received: true,
        idempotent: false,
        reference,
        creditedKobo: Number(amountKobo),
        _notifyUser: user,
      };
    });

    if ('_notifyUser' in txResult && txResult._notifyUser) {
      await this.dispatchGateway?.notifyWalletUpdated(
        txResult._notifyUser.id,
        txResult._notifyUser.role,
        'WALLET_TOPUP',
      );
      return {
        received: txResult.received,
        idempotent: txResult.idempotent,
        reference: txResult.reference,
        creditedKobo: txResult.creditedKobo,
      };
    }

    return txResult;
  }

  async listUserPayments(userId: string) {
    const payments = await this.prisma.payment.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: 25,
    });

    return payments.map((p) => ({
      id: p.id,
      reference: p.reference,
      provider: p.provider,
      amountKobo: Number(p.amountKobo),
      status: p.status,
      processedAt: p.processedAt,
      createdAt: p.createdAt,
    }));
  }
}
