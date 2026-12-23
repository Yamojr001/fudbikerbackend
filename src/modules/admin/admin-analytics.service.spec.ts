import { NotFoundException } from '@nestjs/common';
import {
  MotionState,
  PaymentMethod,
  TripStatus,
  UserRole,
  UserStatus,
  VerificationStatus,
} from '@prisma/client';
import { AuditLogService } from '../../common/services/audit-log.service';
import { PrismaService } from '../../prisma/prisma.service';
import { DispatchStoreService } from '../dispatch/dispatch-store.service';
import { MotionTelemetryService } from '../dispatch/motion-telemetry.service';
import { AdminAnalyticsService } from './admin-analytics.service';

describe('AdminAnalyticsService', () => {
  let service: AdminAnalyticsService;
  let dispatchStore: DispatchStoreService;
  let motionTelemetry: { getCampusDemandHeatmap: jest.Mock };
  let auditLog: { record: jest.Mock };
  let prisma: {
    campusZone: {
      findMany: jest.Mock;
    };
    motionTelemetryLog: {
      findMany: jest.Mock;
    };
    refreshToken: {
      findMany: jest.Mock;
    };
    trip: {
      count: jest.Mock;
      findMany: jest.Mock;
      findUnique: jest.Mock;
    };
  };

  beforeEach(() => {
    dispatchStore = new DispatchStoreService();
    motionTelemetry = {
      getCampusDemandHeatmap: jest.fn().mockResolvedValue([]),
    };
    auditLog = {
      record: jest.fn().mockResolvedValue(undefined),
    };
    prisma = {
      campusZone: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'z1', code: 'GATE', name: 'Main Gate' },
          { id: 'z2', code: 'FOC', name: 'Faculty of Computing' },
        ]),
      },
      motionTelemetryLog: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      refreshToken: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      trip: {
        count: jest.fn().mockResolvedValue(1),
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue(null),
      },
    };

    service = new AdminAnalyticsService(
      prisma as unknown as PrismaService,
      dispatchStore,
      motionTelemetry as unknown as MotionTelemetryService,
      auditLog as unknown as AuditLogService,
    );
  });

  it('returns active users strictly as anonymous dots with zero PII on live-map', async () => {
    dispatchStore.upsertActiveUserLocation('student_private_id', {
      lat: 11.7081,
      lng: 9.3682,
      accuracyMeters: 25,
      motionState: MotionState.MOVING,
      onTrip: true,
    });

    const snapshot = await service.getLiveMapSnapshot();

    expect(snapshot.activeUsersCount).toBe(1);
    expect(snapshot.anonymousUsersCount).toBe(1);
    expect(snapshot.anonymousUsers).toHaveLength(1);
    const dot = snapshot.anonymousUsers[0] as Record<string, unknown>;
    expect(dot.lat).toBe(11.7081);
    expect(dot.lng).toBe(9.3682);
    expect(dot.onTrip).toBe(true);

    // Strictly verify NO identifying fields leak to Security map payload
    expect(Object.keys(dot).sort()).toEqual([
      'accuracyMeters',
      'lastSeenAt',
      'lat',
      'lng',
      'motionState',
      'onTrip',
    ]);
    expect(JSON.stringify(snapshot.anonymousUsers)).not.toContain('student_private_id');
  });

  it('hydrates recent DB telemetry & active mobile sessions after server restart with zero PII', async () => {
    const recentAt = new Date(Date.now() - 3 * 60 * 1000);
    prisma.motionTelemetryLog.findMany.mockResolvedValueOnce([
      {
        userId: 'stu_rehydrated_1',
        lat: '11.7070000',
        lng: '9.3670000',
        accuracyMeters: '5.00',
        motionState: MotionState.STATIONARY,
        tripId: null,
        recordedAt: recentAt,
      },
    ]);
    prisma.refreshToken.findMany.mockResolvedValueOnce([
      { userId: 'stu_rehydrated_1' },
      { userId: 'biker_logged_in_2' },
      { userId: 'biker_logged_in_3' },
    ]);

    const snapshot = await service.getLiveMapSnapshot();

    expect(snapshot.activeUsersCount).toBe(3);
    expect(snapshot.anonymousUsersCount).toBe(1);
    expect(snapshot.anonymousUsers[0].lat).toBeCloseTo(11.707, 4);
    expect(JSON.stringify(snapshot.anonymousUsers)).not.toContain('stu_rehydrated_1');
  });

  it('allows Security to inspect any trip and records an append-only audit log entry', async () => {
    const now = new Date('2026-12-23T08:00:00.000Z');
    prisma.trip.findUnique.mockResolvedValueOnce({
      id: 'trip_any_1',
      status: TripStatus.COMPLETED,
      pickupLabel: 'Main Gate',
      pickupLat: '11.7070000',
      pickupLng: '9.3670000',
      dropoffLabel: 'Faculty of Computing',
      dropoffLat: '11.7110000',
      dropoffLng: '9.3720000',
      originZoneId: 'z1',
      destinationZoneId: 'z2',
      fareKobo: 20000n,
      appFeeKobo: 1000n,
      estMinutes: 6,
      paymentMethod: PaymentMethod.WALLET,
      studentRating: 5,
      studentRatingNote: 'Smooth ride',
      cancelReason: null,
      createdAt: now,
      matchedAt: now,
      arrivedAt: now,
      pinVerifiedAt: now,
      startedAt: now,
      completedAt: now,
      cancelledAt: null,
      student: {
        id: 'stu_1',
        fullName: 'Amina Student',
        email: 'amina@fud.edu.ng',
        phone: '08011112222',
        studentProfile: {
          faculty: 'Computing',
          idType: 'MATRIC',
          idNumber: 'FCP/CSC/22/1001',
          verificationStatus: VerificationStatus.VERIFIED,
        },
        trustedContacts: [],
      },
      biker: {
        id: 'bik_1',
        fullName: 'Musa Rider',
        email: 'musa@fud.edu.ng',
        phone: '08033334444',
        bikerProfile: {
          plateNumber: 'BKD-337-UX',
          securityBadgeNo: 'FUD-SEC-01',
          verificationStatus: VerificationStatus.VERIFIED,
        },
      },
      incidents: [],
      motionLogs: [
        {
          id: 10n,
          userId: 'bik_1',
          role: UserRole.BIKER,
          lat: '11.7080000',
          lng: '9.3680000',
          accuracyMeters: '4.50',
          speedMps: '6.00',
          headingDeg: '45.00',
          distanceDeltaMeters: '18.20',
          motionState: MotionState.MOVING,
          batteryPct: 88,
          recordedAt: now,
        },
      ],
    });

    const result = await service.inspectAnyTrip(
      {
        id: 'sec_officer_1',
        email: 'security@fud.edu.ng',
        fullName: 'FUD Security',
        phone: null,
        role: UserRole.SECURITY,
        status: UserStatus.ACTIVE,
      },
      'trip_any_1',
      'Routine route verification',
      '127.0.0.1',
    );

    expect(result.trip.id).toBe('trip_any_1');
    expect(result.trip.fareKobo).toBe(20000);
    expect(result.motionReplay).toHaveLength(1);
    expect(result.motionReplay[0].lat).toBeCloseTo(11.708, 4);
    expect(auditLog.record).toHaveBeenCalledWith({
      actorUserId: 'sec_officer_1',
      action: 'ADMIN_TRIP_VIEWED',
      tripId: 'trip_any_1',
      reason: 'Routine route verification',
      ipAddress: '127.0.0.1',
    });
  });

  it('throws NotFoundException when inspecting a missing trip', async () => {
    prisma.trip.findUnique.mockResolvedValueOnce(null);
    await expect(
      service.inspectAnyTrip(
        {
          id: 'sec_1',
          email: 'security@fud.edu.ng',
          fullName: 'FUD Security',
          phone: null,
          role: UserRole.SECURITY,
          status: UserStatus.ACTIVE,
        },
        'missing_trip_id',
      ),
    ).rejects.toThrow(NotFoundException);
  });
});
