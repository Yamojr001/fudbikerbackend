import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import {
  JournalType,
  LedgerAccountType,
  PaymentMethod,
  UserRole,
  UserStatus,
  VerificationStatus,
} from '@prisma/client';
import * as request from 'supertest';
import { AppModule } from '../src/app.module';
import { DispatchStoreService } from '../src/modules/dispatch/dispatch-store.service';
import { LedgerService } from '../src/modules/ledger/ledger.service';
import { PrismaService } from '../src/prisma/prisma.service';

describe('Phase 3 Dispatch, Motion Telemetry, 4-Digit PIN & SOS Break-Glass (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let jwtService: JwtService;
  let ledgerService: LedgerService;
  let dispatchStore: DispatchStoreService;

  const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  let studentId: string;
  let bikerId: string;
  let securityId: string;
  let studentToken: string;
  let bikerToken: string;
  let securityToken: string;
  let createdTripId: string | null = null;
  let createdIncidentId: string | null = null;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication({ rawBody: true });
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();

    prisma = app.get(PrismaService);
    jwtService = app.get(JwtService);
    ledgerService = app.get(LedgerService);
    dispatchStore = app.get(DispatchStoreService);

    const jwtSecret = process.env.JWT_ACCESS_SECRET ?? 'change-me-access-secret-min-32-chars';

    const student = await prisma.user.create({
      data: {
        email: `student_p3_${suffix}@fud.edu.ng`,
        fullName: 'Yusuf Musa',
        phone: `+23490${suffix.slice(-8)}`,
        role: UserRole.STUDENT,
        status: UserStatus.ACTIVE,
        studentProfile: {
          create: {
            faculty: 'Computing',
            verificationStatus: VerificationStatus.VERIFIED,
          },
        },
      },
    });

    const biker = await prisma.user.create({
      data: {
        email: `biker_p3_${suffix}@fud.edu.ng`,
        fullName: 'Sadiq Abubakar',
        phone: `+23480${suffix.slice(-8)}`,
        role: UserRole.BIKER,
        status: UserStatus.ACTIVE,
        bikerProfile: {
          create: {
            plateNumber: `JGW-${suffix.slice(-5)}`,
            verificationStatus: VerificationStatus.PENDING,
          },
        },
      },
    });

    const security = await prisma.user.findUniqueOrThrow({
      where: { email: 'security@fudbike.edu.ng' },
    });

    studentId = student.id;
    bikerId = biker.id;
    securityId = security.id;

    studentToken = await jwtService.signAsync(
      { sub: student.id, email: student.email, role: student.role },
      { secret: jwtSecret, expiresIn: 900 },
    );
    bikerToken = await jwtService.signAsync(
      { sub: biker.id, email: biker.email, role: biker.role },
      { secret: jwtSecret, expiresIn: 900 },
    );
    securityToken = await jwtService.signAsync(
      { sub: security.id, email: security.email, role: security.role },
      { secret: jwtSecret, expiresIn: 900 },
    );

    // Fund student wallet (₦500) and biker fee wallet (₦200) via balanced double-entry journals
    const [clearing, sWallet, bWallet] = await Promise.all([
      ledgerService.ensureSystemAccount(LedgerAccountType.PAYSTACK_CLEARING),
      ledgerService.ensureUserWallet(studentId, UserRole.STUDENT),
      ledgerService.ensureUserWallet(bikerId, UserRole.BIKER),
    ]);
    await ledgerService.postJournal({
      reference: `p3_seed_student_${suffix}`,
      journalType: JournalType.WALLET_TOPUP,
      entries: [
        { accountId: clearing.id, debitKobo: 50_000n },
        { accountId: sWallet.id, creditKobo: 50_000n },
      ],
    });
    await ledgerService.postJournal({
      reference: `p3_seed_biker_${suffix}`,
      journalType: JournalType.WALLET_TOPUP,
      entries: [
        { accountId: clearing.id, debitKobo: 20_000n },
        { accountId: bWallet.id, creditKobo: 20_000n },
      ],
    });
  });

  afterAll(async () => {
    dispatchStore.setBikerOffline(bikerId);

    if (createdIncidentId) {
      await prisma.incident.deleteMany({ where: { id: createdIncidentId } });
    }
    await prisma.motionTelemetryLog.deleteMany({
      where: { userId: { in: [studentId, bikerId] } },
    });
    if (createdTripId) {
      await prisma.trip.deleteMany({ where: { id: createdTripId } });
    }

    const userAccounts = await prisma.ledgerAccount.findMany({
      where: { ownerUserId: { in: [studentId, bikerId] } },
      select: { id: true },
    });
    const accIds = userAccounts.map((a) => a.id);
    const journals = await prisma.ledgerJournal.findMany({
      where: { entries: { some: { accountId: { in: accIds } } } },
      select: { id: true },
    });
    const journalIds = journals.map((j) => j.id);
    if (journalIds.length > 0) {
      await prisma.ledgerEntry.deleteMany({ where: { journalId: { in: journalIds } } });
      await prisma.ledgerJournal.deleteMany({ where: { id: { in: journalIds } } });
    }
    await prisma.ledgerAccount.deleteMany({ where: { ownerUserId: { in: [studentId, bikerId] } } });
    await prisma.user.deleteMany({ where: { id: { in: [studentId, bikerId] } } });

    // Resync system accounts after test cleanup
    const sysAccounts = await prisma.ledgerAccount.findMany({
      where: { ownerUserId: null },
      select: { id: true },
    });
    for (const acc of sysAccounts) {
      const agg = await prisma.ledgerEntry.aggregate({
        where: { accountId: acc.id },
        _sum: { creditKobo: true, debitKobo: true },
      });
      await prisma.ledgerAccount.update({
        where: { id: acc.id },
        data: { cachedBalanceKobo: (agg._sum.creditKobo ?? 0n) - (agg._sum.debitKobo ?? 0n) },
      });
    }

    await app.close();
  });

  it('executes full trip lifecycle: verification gate -> online -> request -> PIN gate -> motion recording -> SOS break-glass -> settlement -> instant suspension', async () => {
    // 1. Pending biker is blocked from going online
    await request(app.getHttpServer())
      .post('/api/v1/biker/online')
      .set('Authorization', `Bearer ${bikerToken}`)
      .send({ lat: 11.7104, lng: 9.3826, accuracyMeters: 5 })
      .expect(403);

    // 2. Security approves biker
    await request(app.getHttpServer())
      .post(`/api/v1/admin/bikers/${bikerId}/verify`)
      .set('Authorization', `Bearer ${securityToken}`)
      .send({ securityBadgeNo: `FUD-SEC-${suffix.slice(-5)}` })
      .expect(201);

    // 3. Verified biker goes online (Fee Wallet = ₦200 >= ₦100)
    const onlineRes = await request(app.getHttpServer())
      .post('/api/v1/biker/online')
      .set('Authorization', `Bearer ${bikerToken}`)
      .send({ lat: 11.7104, lng: 9.3826, accuracyMeters: 6 })
      .expect(200);
    expect(onlineRes.body.online).toBe(true);

    // 4. Student requests ride: Computing -> Education (₦150 fixed fare)
    const zonesRes = await request(app.getHttpServer()).get('/api/v1/campus/zones').expect(200);
    const comp = zonesRes.body.find((z: { code: string }) => z.code === 'COMPUTING');
    const edu = zonesRes.body.find((z: { code: string }) => z.code === 'EDUCATION');

    const tripRes = await request(app.getHttpServer())
      .post('/api/v1/trips')
      .set('Authorization', `Bearer ${studentToken}`)
      .send({
        originZoneId: comp.id,
        destinationZoneId: edu.id,
        pickupLabel: 'Faculty of Computing Gate',
        pickupLat: 11.7104,
        pickupLng: 9.3826,
        paymentMethod: PaymentMethod.WALLET,
      })
      .expect(201);

    createdTripId = tripRes.body.id;
    const studentPin: string = tripRes.body.pinCode;
    expect(studentPin).toMatch(/^\d{4}$/);
    expect(tripRes.body.fareKobo).toBe(15_000);
    expect(tripRes.body.bikerNetWalletKobo).toBe(14_000);

    // 5. Biker accepts trip — PIN must NEVER be leaked to biker
    const acceptRes = await request(app.getHttpServer())
      .post(`/api/v1/trips/${createdTripId}/accept`)
      .set('Authorization', `Bearer ${bikerToken}`)
      .expect(200);
    expect(acceptRes.body.status).toBe('ASSIGNED');
    expect(acceptRes.body.pinCode).toBeUndefined();

    // 6. Biker arrives & sends continuous high-accuracy motion movement samples
    await request(app.getHttpServer())
      .post(`/api/v1/trips/${createdTripId}/arrived`)
      .set('Authorization', `Bearer ${bikerToken}`)
      .expect(200);

    const wrongPin = studentPin === '0000' ? '1111' : '0000';
    await request(app.getHttpServer())
      .post(`/api/v1/trips/${createdTripId}/verify-pin`)
      .set('Authorization', `Bearer ${bikerToken}`)
      .send({ pinCode: wrongPin })
      .expect(400);

    const startRes = await request(app.getHttpServer())
      .post(`/api/v1/trips/${createdTripId}/verify-pin`)
      .set('Authorization', `Bearer ${bikerToken}`)
      .send({ pinCode: studentPin })
      .expect(200);
    expect(startRes.body.status).toBe('IN_PROGRESS');

    // Record 3 high-precision movement points during the ride
    const motionRes = await request(app.getHttpServer())
      .post('/api/v1/telemetry/motion')
      .set('Authorization', `Bearer ${bikerToken}`)
      .send({
        samples: [
          {
            lat: 11.711,
            lng: 9.3832,
            accuracyMeters: 4.5,
            speedMps: 6.1,
            headingDeg: 45,
            recordedAt: new Date(Date.now() - 10_000).toISOString(),
          },
          {
            lat: 11.712,
            lng: 9.3841,
            accuracyMeters: 5.1,
            speedMps: 7.4,
            headingDeg: 48,
            recordedAt: new Date(Date.now() - 5_000).toISOString(),
          },
          {
            lat: 11.7131,
            lng: 9.3852,
            accuracyMeters: 4.2,
            speedMps: 2.0,
            headingDeg: 42,
            recordedAt: new Date().toISOString(),
          },
        ],
      })
      .expect(200);
    expect(motionRes.body.recordedCount).toBe(3);
    expect(motionRes.body.totalDistanceDeltaMeters).toBeGreaterThan(250);

    // 7. Student triggers SOS -> Security runs break-glass inspection -> motion replay & audit log verified
    const sosRes = await request(app.getHttpServer())
      .post(`/api/v1/trips/${createdTripId}/sos`)
      .set('Authorization', `Bearer ${studentToken}`)
      .send({ description: 'SOS drill test alert', lat: 11.712, lng: 9.3841 })
      .expect(201);
    createdIncidentId = sosRes.body.id;

    const inspectRes = await request(app.getHttpServer())
      .post(`/api/v1/admin/incidents/${createdIncidentId}/inspect-trip`)
      .set('Authorization', `Bearer ${securityToken}`)
      .send({ reason: 'Responding to live campus SOS alert' })
      .expect(200);
    expect(inspectRes.body.trip.student.fullName).toBe('Yusuf Musa');
    expect(inspectRes.body.motionReplay.length).toBeGreaterThanOrEqual(3);

    const auditEntry = await prisma.auditLog.findFirst({
      where: {
        actorUserId: securityId,
        action: 'BREAK_GLASS_TRIP_INSPECTED',
        incidentId: createdIncidentId,
        tripId: createdTripId,
      },
    });
    expect(auditEntry).not.toBeNull();

    // 8. Complete trip -> atomically settles ₦150 wallet ride (Student -15000, Biker +14000 net, Pool +1000)
    const completeRes = await request(app.getHttpServer())
      .post(`/api/v1/trips/${createdTripId}/complete`)
      .set('Authorization', `Bearer ${bikerToken}`)
      .expect(200);
    expect(completeRes.body.status).toBe('COMPLETED');

    const [sWallet, bWallet] = await Promise.all([
      ledgerService.getWalletSummary(studentId, UserRole.STUDENT),
      ledgerService.getWalletSummary(bikerId, UserRole.BIKER),
    ]);
    expect(sWallet.balanceKobo).toBe(35_000); // ₦500 - ₦150
    expect(bWallet.balanceKobo).toBe(34_000); // ₦200 + ₦140 net

    // 9. Admin overview stays aggregated (no raw student PII array)
    const overviewRes = await request(app.getHttpServer())
      .get('/api/v1/admin/overview')
      .set('Authorization', `Bearer ${securityToken}`)
      .expect(200);
    expect(overviewRes.body.kpis.ridesToday).toBeGreaterThanOrEqual(1);
    expect(overviewRes.body.privacyNotice).toContain('aggregated');

    // 10. Instant suspension ejects biker from dispatch store and blocks existing valid JWT immediately
    await request(app.getHttpServer())
      .post(`/api/v1/admin/users/${bikerId}/suspend`)
      .set('Authorization', `Bearer ${securityToken}`)
      .send({ reason: 'E2E immediate suspension test' })
      .expect(201);

    expect(dispatchStore.getOnlineBiker(bikerId)).toBeUndefined();
    await request(app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${bikerToken}`)
      .expect(403);
  });
});
