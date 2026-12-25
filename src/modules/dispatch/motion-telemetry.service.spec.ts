import { ForbiddenException } from '@nestjs/common';
import { UserRole, UserStatus, VerificationStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { LedgerService } from '../ledger/ledger.service';
import { DispatchStoreService } from './dispatch-store.service';
import { MotionTelemetryService } from './motion-telemetry.service';

describe('MotionTelemetryService', () => {
  let service: MotionTelemetryService;
  let prisma: {
    bikerProfile: { findUnique: jest.Mock };
    trip: { findFirst: jest.Mock; findMany: jest.Mock };
    motionTelemetryLog: { findFirst: jest.Mock; createMany: jest.Mock };
  };
  let ledger: { getBikerBalanceKobo: jest.Mock };
  let store: DispatchStoreService;

  beforeEach(() => {
    prisma = {
      bikerProfile: { findUnique: jest.fn() },
      trip: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
      motionTelemetryLog: {
        findFirst: jest.fn().mockResolvedValue(null),
        createMany: jest.fn().mockResolvedValue({ count: 2 }),
      },
    };
    ledger = { getBikerBalanceKobo: jest.fn() };
    store = new DispatchStoreService();
    service = new MotionTelemetryService(
      prisma as unknown as PrismaService,
      store,
      ledger as unknown as LedgerService,
    );
  });

  it('blocks unverified biker from going online', async () => {
    prisma.bikerProfile.findUnique.mockResolvedValueOnce({
      verificationStatus: VerificationStatus.PENDING,
    });

    await expect(
      service.goBikerOnline(
        {
          id: 'b_1',
          email: 'b1@fud.edu.ng',
          fullName: 'Biker',
          phone: null,
          role: UserRole.BIKER,
          status: UserStatus.ACTIVE,
        },
        { lat: 11.7104, lng: 9.3826 },
      ),
    ).rejects.toThrow(ForbiddenException);
  });

  it('blocks verified biker from going online when Fee Wallet is below ₦10 (1000 kobo)', async () => {
    prisma.bikerProfile.findUnique.mockResolvedValueOnce({
      verificationStatus: VerificationStatus.VERIFIED,
      plateNumber: 'JGW-412-QA',
      ratingAvg: 4.9,
    });
    ledger.getBikerBalanceKobo.mockResolvedValueOnce(900n); // ₦9 < ₦10

    await expect(
      service.goBikerOnline(
        {
          id: 'b_1',
          email: 'b1@fud.edu.ng',
          fullName: 'Sadiq',
          phone: null,
          role: UserRole.BIKER,
          status: UserStatus.ACTIVE,
        },
        { lat: 11.7104, lng: 9.3826 },
      ),
    ).rejects.toThrow(ForbiddenException);
  });

  it('allows verified biker to go online with exactly ₦10 (1000 kobo) in Fee Wallet', async () => {
    prisma.bikerProfile.findUnique.mockResolvedValueOnce({
      verificationStatus: VerificationStatus.VERIFIED,
      plateNumber: 'JGW-412-QA',
      ratingAvg: 4.9,
    });
    ledger.getBikerBalanceKobo.mockResolvedValueOnce(1000n); // ₦10 == 1000 kobo

    const res = await service.goBikerOnline(
      {
        id: 'b_1',
        email: 'b1@fud.edu.ng',
        fullName: 'Sadiq',
        phone: null,
        role: UserRole.BIKER,
        status: UserStatus.ACTIVE,
      },
      { lat: 11.707, lng: 9.367 },
    );

    expect(res.online).toBe(true);
    expect(res.walletBalanceKobo).toBe(1000);
  });

  it('computes Haversine distance deltas across sequential motion samples', async () => {
    const res = await service.recordSamples(
      { id: 'b_1', role: UserRole.BIKER },
      [
        {
          lat: 11.7104,
          lng: 9.3826,
          accuracyMeters: 5.2,
          speedMps: 4.5,
          headingDeg: 90,
          recordedAt: '2026-12-22T05:00:00.000Z',
        },
        {
          lat: 11.7114,
          lng: 9.3826,
          accuracyMeters: 4.8,
          speedMps: 6.2,
          headingDeg: 0,
          recordedAt: '2026-12-22T05:00:05.000Z',
        },
      ],
    );

    expect(res.recordedCount).toBe(2);
    // 0.001 deg latitude ≈ 111.19 meters
    expect(res.totalDistanceDeltaMeters).toBeGreaterThan(105);
    expect(res.totalDistanceDeltaMeters).toBeLessThan(118);
    expect(prisma.motionTelemetryLog.createMany).toHaveBeenCalledTimes(1);
  });

  it('deduplicates identical Socket.IO and REST catch-up samples within 1s and < 1m', async () => {
    prisma.motionTelemetryLog.findFirst.mockResolvedValueOnce({
      lat: '11.7070000',
      lng: '9.3670000',
      recordedAt: new Date('2026-12-22T05:00:00.000Z'),
    });

    const res = await service.recordSamples(
      { id: 'b_1', role: UserRole.BIKER },
      [
        {
          lat: 11.707,
          lng: 9.367,
          accuracyMeters: 5.0,
          speedMps: 4.5,
          headingDeg: 90,
          recordedAt: '2026-12-22T05:00:00.400Z',
        },
      ],
    );

    expect(res.recordedCount).toBe(0);
    expect(res.totalDistanceDeltaMeters).toBe(0);
    expect(prisma.motionTelemetryLog.createMany).not.toHaveBeenCalled();
  });

  it('tracks live student GPS presence as strictly anonymous dots even at coarse indoor accuracy', async () => {
    const res = await service.recordSamples(
      { id: 'stu_secret_123', role: UserRole.STUDENT },
      [
        {
          lat: 11.7072,
          lng: 9.3675,
          accuracyMeters: 420,
          speedMps: 0.2,
          recordedAt: '2026-12-23T08:30:00.000Z',
        },
      ],
    );

    expect(res.recordedCount).toBe(1);
    const dots = store.listAnonymizedActiveUsers();
    expect(dots).toHaveLength(1);
    expect(dots[0].lat).toBeCloseTo(11.7072, 4);
    expect(dots[0].lng).toBeCloseTo(9.3675, 4);
    expect(dots[0].accuracyMeters).toBe(420);
    expect(dots[0].onTrip).toBe(false);
    // Zero PII / zero identifiers exposed
    const keys = Object.keys(dots[0]);
    expect(keys).not.toContain('id');
    expect(keys).not.toContain('userId');
    expect(keys).not.toContain('name');
    expect(keys).not.toContain('fullName');
    expect(keys).not.toContain('email');
    expect(keys).not.toContain('phone');
  });

  it('returns top 5 candidate riders including both AVAILABLE and FINISHING_SOON bikers with ETA and rating', async () => {
    store.setBikerOnline({
      bikerId: 'b_avail',
      fullName: 'Musa Available',
      plateNumber: 'JGW-101-AA',
      securityBadgeNo: 'FUD-SEC-01',
      ratingAvg: 4.9,
      completedTripsCount: 42,
      lat: 11.7072,
      lng: 9.3672,
      headingDeg: 90,
      speedMps: 6.0,
      accuracyMeters: 6,
      motionState: 'MOVING',
      activeTripId: null,
      lastSeenAt: new Date(),
    });
    store.setBikerOnline({
      bikerId: 'b_finishing',
      fullName: 'Sadiq Finishing',
      plateNumber: 'JGW-202-BB',
      securityBadgeNo: 'FUD-SEC-02',
      ratingAvg: 4.7,
      completedTripsCount: 18,
      lat: 11.7085,
      lng: 9.3685,
      headingDeg: 180,
      speedMps: 5.5,
      accuracyMeters: 8,
      motionState: 'MOVING',
      activeTripId: 'trip_active_1',
      lastSeenAt: new Date(),
    });
    prisma.trip.findMany.mockResolvedValueOnce([
      {
        id: 'trip_active_1',
        dropoffLat: '11.7075000',
        dropoffLng: '9.3675000',
        dropoffLabel: 'FUD Gate 2',
      },
    ]);

    const res = await service.getCandidateBikersForStudent(11.707, 9.367, 5);
    expect(res.count).toBe(2);
    expect(res.riders[0].bikerId).toBe('b_avail');
    expect(res.riders[0].availabilityStatus).toBe('AVAILABLE');
    expect(res.riders[0].ratingAvg).toBe(4.9);
    expect(res.riders[1].bikerId).toBe('b_finishing');
    expect(res.riders[1].availabilityStatus).toBe('FINISHING_SOON');
    expect(res.riders[1].finishingDropoffLabel).toBe('FUD Gate 2');
    expect(res.riders[1].etaMinutes).toBeGreaterThanOrEqual(2);
  });
});
