import { ForbiddenException, Injectable } from '@nestjs/common';
import { MotionState, TelemetrySource, TripStatus, UserRole, UserStatus, VerificationStatus } from '@prisma/client';
import { AuthenticatedUser } from '../../common/decorators/current-user.decorator';
import { haversineDistanceMeters } from '../../common/utils/geo.util';
import { PrismaService } from '../../prisma/prisma.service';
import { BIKER_MIN_ONLINE_BALANCE_KOBO } from '../ledger/ledger.constants';
import { LedgerService } from '../ledger/ledger.service';
import { DispatchStoreService } from './dispatch-store.service';
import { GoOnlineDto, MotionSampleDto } from './dto/telemetry.dto';

export interface RecordedMotionSummary {
  recordedCount: number;
  totalDistanceDeltaMeters: number;
  latestLat: number;
  latestLng: number;
  latestMotionState: MotionState;
  activeTripBroadcast?: {
    tripId: string;
    studentId: string;
    lat: number;
    lng: number;
    headingDeg: number;
    speedMps: number;
    accuracyMeters: number;
    motionState: MotionState;
    etaMinutes: number;
  };
}

@Injectable()
export class MotionTelemetryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly dispatchStore: DispatchStoreService,
    private readonly ledgerService: LedgerService,
  ) {}

  async goBikerOnline(user: AuthenticatedUser, dto: GoOnlineDto) {
    if (user.role !== UserRole.BIKER) {
      throw new ForbiddenException('Only verified bikers can go online');
    }
    if (user.status !== UserStatus.ACTIVE) {
      throw new ForbiddenException('Your biker account is not active');
    }

    const profile = await this.prisma.bikerProfile.findUnique({ where: { userId: user.id } });
    if (!profile || profile.verificationStatus !== VerificationStatus.VERIFIED) {
      throw new ForbiddenException('FUD Security must verify your documents before you go online');
    }

    const walletBalanceKobo = await this.ledgerService.getBikerBalanceKobo(user.id);
    if (walletBalanceKobo < BIKER_MIN_ONLINE_BALANCE_KOBO) {
      throw new ForbiddenException(
        'Fee Wallet balance must be at least ₦10 (1,000 kobo) to go online. Top up your Fee Wallet first.',
      );
    }

    const activeTrip = await this.prisma.trip.findFirst({
      where: {
        bikerId: user.id,
        status: { in: [TripStatus.ASSIGNED, TripStatus.ARRIVED, TripStatus.IN_PROGRESS] },
      },
      select: { id: true },
    });

    this.dispatchStore.setBikerOnline({
      bikerId: user.id,
      fullName: user.fullName ?? 'Verified Biker',
      plateNumber: profile.plateNumber ?? 'UNASSIGNED',
      ratingAvg: Number(profile.ratingAvg),
      lat: dto.lat,
      lng: dto.lng,
      headingDeg: dto.headingDeg ?? 0,
      speedMps: 0,
      accuracyMeters: dto.accuracyMeters ?? 10,
      motionState: MotionState.STATIONARY,
      activeTripId: activeTrip?.id ?? null,
      lastSeenAt: new Date(),
    });

    await this.recordSamples(user, [
      {
        lat: dto.lat,
        lng: dto.lng,
        accuracyMeters: dto.accuracyMeters ?? 10,
        speedMps: 0,
        headingDeg: dto.headingDeg ?? 0,
        motionState: MotionState.STATIONARY,
        tripId: activeTrip?.id,
      },
    ]);

    return {
      online: true,
      walletBalanceKobo: Number(walletBalanceKobo),
      activeTripId: activeTrip?.id ?? null,
    };
  }

  goBikerOffline(bikerId: string) {
    this.dispatchStore.setBikerOffline(bikerId);
    return { online: false };
  }

  /**
   * Records every physical movement sample with `DECIMAL(10,7)` accuracy,
   * server-computed Haversine `distanceDeltaMeters`, motion classification,
   * and live biker presence updates.
   */
  async recordSamples(
    user: Pick<AuthenticatedUser, 'id' | 'role'>,
    samples: MotionSampleDto[],
  ): Promise<RecordedMotionSummary> {
    const ordered = [...samples].sort((a, b) => {
      const ta = a.recordedAt ? new Date(a.recordedAt).getTime() : Date.now();
      const tb = b.recordedAt ? new Date(b.recordedAt).getTime() : Date.now();
      return ta - tb;
    });

    const previous = await this.prisma.motionTelemetryLog.findFirst({
      where: { userId: user.id },
      orderBy: { recordedAt: 'desc' },
      select: { lat: true, lng: true, recordedAt: true },
    });

    let prevLat = previous ? Number(previous.lat) : null;
    let prevLng = previous ? Number(previous.lng) : null;
    let prevRecordedMs = previous ? previous.recordedAt.getTime() : null;
    let totalDistanceDeltaMeters = 0;

    // Resolve active trip if biker/student did not explicitly attach tripId
    let fallbackTripId: string | null = null;
    let activeTripMeta: {
      id: string;
      studentId: string;
      status: TripStatus;
      pickupLat: number;
      pickupLng: number;
      dropoffLat: number;
      dropoffLng: number;
    } | null = null;

    let studentOnActiveTrip = false;

    if (user.role === UserRole.BIKER) {
      const trip = await this.prisma.trip.findFirst({
        where: {
          bikerId: user.id,
          status: { in: [TripStatus.ASSIGNED, TripStatus.ARRIVED, TripStatus.IN_PROGRESS] },
        },
        select: {
          id: true,
          studentId: true,
          status: true,
          pickupLat: true,
          pickupLng: true,
          dropoffLat: true,
          dropoffLng: true,
        },
      });
      if (trip) {
        fallbackTripId = trip.id;
        activeTripMeta = {
          id: trip.id,
          studentId: trip.studentId,
          status: trip.status,
          pickupLat: Number(trip.pickupLat),
          pickupLng: Number(trip.pickupLng),
          dropoffLat: Number(trip.dropoffLat),
          dropoffLng: Number(trip.dropoffLng),
        };
      }
    } else if (user.role === UserRole.STUDENT) {
      const studentTrip = await this.prisma.trip.findFirst({
        where: {
          studentId: user.id,
          status: {
            in: [
              TripStatus.MATCHING,
              TripStatus.ASSIGNED,
              TripStatus.ARRIVED,
              TripStatus.IN_PROGRESS,
            ],
          },
        },
        select: { id: true },
      });
      if (studentTrip) {
        fallbackTripId = studentTrip.id;
        studentOnActiveTrip = true;
      }
    }

    const rowsToCreate: Array<{
      userId: string;
      tripId: string | null;
      role: UserRole;
      lat: string;
      lng: string;
      accuracyMeters: string;
      speedMps: string;
      headingDeg: string;
      altitudeMeters: string | null;
      distanceDeltaMeters: string;
      motionState: MotionState;
      batteryPct: number | null;
      source: TelemetrySource;
      recordedAt: Date;
    }> = [];

    for (const sample of ordered) {
      const sampleDate = sample.recordedAt ? new Date(sample.recordedAt) : new Date();
      const sampleMs = sampleDate.getTime();
      const delta =
        prevLat !== null && prevLng !== null
          ? haversineDistanceMeters(prevLat, prevLng, sample.lat, sample.lng)
          : 0;

      // Deduplicate identical Socket.IO + REST catch-up samples (same timestamp within 1s and < 1m)
      if (
        prevRecordedMs !== null &&
        Math.abs(sampleMs - prevRecordedMs) <= 1000 &&
        delta < 1.0
      ) {
        continue;
      }

      const clampedDelta = Math.min(delta, 99_999);
      totalDistanceDeltaMeters += clampedDelta;

      const speedMps = sample.speedMps ?? 0;
      const motionState =
        sample.motionState ??
        (speedMps >= 0.7 || clampedDelta >= 3.0 ? MotionState.MOVING : MotionState.STATIONARY);

      prevLat = sample.lat;
      prevLng = sample.lng;
      prevRecordedMs = sampleMs;

      rowsToCreate.push({
        userId: user.id,
        tripId: sample.tripId ?? fallbackTripId,
        role: user.role,
        lat: sample.lat.toFixed(7),
        lng: sample.lng.toFixed(7),
        accuracyMeters: sample.accuracyMeters.toFixed(2),
        speedMps: speedMps.toFixed(2),
        headingDeg: (sample.headingDeg ?? 0).toFixed(2),
        altitudeMeters: sample.altitudeMeters !== undefined ? sample.altitudeMeters.toFixed(2) : null,
        distanceDeltaMeters: clampedDelta.toFixed(2),
        motionState,
        batteryPct: sample.batteryPct ?? null,
        source: sample.source ?? TelemetrySource.GPS,
        recordedAt: sampleDate,
      });
    }

    const latest = ordered[ordered.length - 1];
    const latestInferredMotionState =
      latest.motionState ??
      ((latest.speedMps ?? 0) >= 0.7 ? MotionState.MOVING : MotionState.STATIONARY);

    // Keep live anonymous presence dot fresh for active mobile users (students & logged-in bikers)
    if (
      (user.role === UserRole.STUDENT || user.role === UserRole.BIKER) &&
      latest.accuracyMeters <= 5000
    ) {
      this.dispatchStore.upsertActiveUserLocation(user.id, {
        lat: latest.lat,
        lng: latest.lng,
        accuracyMeters: latest.accuracyMeters,
        motionState:
          rowsToCreate.length > 0
            ? rowsToCreate[rowsToCreate.length - 1].motionState
            : latestInferredMotionState,
        onTrip: studentOnActiveTrip || activeTripMeta !== null,
      });
    }

    if (rowsToCreate.length === 0) {
      return {
        recordedCount: 0,
        totalDistanceDeltaMeters: 0,
        latestLat: latest.lat,
        latestLng: latest.lng,
        latestMotionState: latestInferredMotionState,
      };
    }

    await this.prisma.motionTelemetryLog.createMany({ data: rowsToCreate });

    const latestRow = rowsToCreate[rowsToCreate.length - 1];

    // Update live biker map position only when reading has acceptable campus precision (<= 50m)
    if (user.role === UserRole.BIKER && latest.accuracyMeters <= 50) {
      this.dispatchStore.updateBikerLocation(user.id, {
        lat: latest.lat,
        lng: latest.lng,
        headingDeg: latest.headingDeg ?? 0,
        speedMps: latest.speedMps ?? 0,
        accuracyMeters: latest.accuracyMeters,
        motionState: latestRow.motionState,
      });
    }

    let activeTripBroadcast: RecordedMotionSummary['activeTripBroadcast'];
    if (activeTripMeta && latest.accuracyMeters <= 50) {
      const targetLat =
        activeTripMeta.status === TripStatus.IN_PROGRESS
          ? activeTripMeta.dropoffLat
          : activeTripMeta.pickupLat;
      const targetLng =
        activeTripMeta.status === TripStatus.IN_PROGRESS
          ? activeTripMeta.dropoffLng
          : activeTripMeta.pickupLng;
      const remainingMeters = haversineDistanceMeters(latest.lat, latest.lng, targetLat, targetLng);
      // Campus motorcycle average speed ~6.5 m/s with 1.3x campus road-circuity factor
      const effectiveSpeed = Math.max(latest.speedMps ?? 0, 5.5);
      const etaMinutes = Math.max(1, Math.ceil((remainingMeters * 1.3) / effectiveSpeed / 60));

      activeTripBroadcast = {
        tripId: activeTripMeta.id,
        studentId: activeTripMeta.studentId,
        lat: latest.lat,
        lng: latest.lng,
        headingDeg: latest.headingDeg ?? 0,
        speedMps: latest.speedMps ?? 0,
        accuracyMeters: latest.accuracyMeters,
        motionState: latestRow.motionState,
        etaMinutes,
      };
    }

    return {
      recordedCount: rowsToCreate.length,
      totalDistanceDeltaMeters: Math.round(totalDistanceDeltaMeters * 100) / 100,
      latestLat: latest.lat,
      latestLng: latest.lng,
      latestMotionState: latestRow.motionState,
      activeTripBroadcast,
    };
  }

  getNearbyAnonymizedBikes(lat: number, lng: number) {
    // 15 km radius allows off-campus students in Dutse to view available FUD campus bikers
    const bikes = this.dispatchStore.findNearestAvailableBikers(lat, lng, {
      maxDistanceMeters: 15_000,
      limit: 25,
    });

    return {
      count: bikes.length,
      bikes: bikes.map((b) => ({
        lat: b.lat,
        lng: b.lng,
        headingDeg: b.headingDeg,
        motionState: b.motionState,
        distanceMeters: Math.round(b.distanceMeters),
      })),
    };
  }

  async getCampusDemandHeatmap() {
    const since = new Date(Date.now() - 60 * 60 * 1000);
    const [zones, recentTrips] = await Promise.all([
      this.prisma.campusZone.findMany({
        where: { isActive: true },
        select: {
          id: true,
          code: true,
          name: true,
          centerLat: true,
          centerLng: true,
          radiusMeters: true,
          polygonJson: true,
        },
      }),
      this.prisma.trip.groupBy({
        by: ['originZoneId'],
        where: { createdAt: { gte: since } },
        _count: { _all: true },
      }),
    ]);

    const countMap = new Map(recentTrips.map((t) => [t.originZoneId, t._count._all]));

    return zones.map((zone) => {
      const ridesLastHour = countMap.get(zone.id) ?? 0;
      const demandLevel = ridesLastHour >= 12 ? 'HIGH' : ridesLastHour >= 5 ? 'BUSY' : 'NORMAL';
      const polygon = Array.isArray(zone.polygonJson)
        ? zone.polygonJson.filter(
            (pt): pt is { lat: number; lng: number } =>
              typeof pt === 'object' &&
              pt !== null &&
              typeof (pt as { lat?: unknown }).lat === 'number' &&
              typeof (pt as { lng?: unknown }).lng === 'number',
          )
        : null;

      return {
        zoneId: zone.id,
        code: zone.code,
        name: zone.name,
        lat: Number(zone.centerLat),
        lng: Number(zone.centerLng),
        radiusMeters: zone.radiusMeters,
        polygon: polygon && polygon.length >= 3 ? polygon : null,
        ridesLastHour,
        demandLevel,
      };
    });
  }
}
