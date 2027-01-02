import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  OnModuleDestroy,
} from '@nestjs/common';
import {
  MotionState,
  PaymentMethod,
  Trip,
  TripStatus,
  UserRole,
  UserStatus,
  VehicleType,
  VerificationStatus,
} from '@prisma/client';
import * as crypto from 'crypto';
import { AuthenticatedUser } from '../../common/decorators/current-user.decorator';
import { haversineDistanceMeters } from '../../common/utils/geo.util';
import { PrismaService } from '../../prisma/prisma.service';
import { DispatchGateway } from '../dispatch/dispatch.gateway';
import { DispatchStoreService } from '../dispatch/dispatch-store.service';
import {
  APP_FEE_KOBO,
  BIKER_MIN_ONLINE_BALANCE_KOBO,
} from '../ledger/ledger.constants';
import { LedgerService } from '../ledger/ledger.service';
import { PlacesService } from '../places/places.service';
import { CancelTripDto, CreateTripDto, RateTripDto, RemindBikerDto } from './dto/trips.dto';

const ACTIVE_TRIP_STATUSES: TripStatus[] = [
  TripStatus.REQUESTED,
  TripStatus.MATCHING,
  TripStatus.ASSIGNED,
  TripStatus.ARRIVED,
  TripStatus.IN_PROGRESS,
];

const OFFER_CASCADE_MS = 3_000;
const OFFER_VALID_SECONDS = 45;
const MATCHING_TIMEOUT_MS = 180_000;
const BIKER_REMINDER_COOLDOWN_MS = 30_000;

interface ActiveOfferPayload {
  tripId: string;
  pickupLabel: string;
  dropoffLabel: string;
  pickupLat: number;
  pickupLng: number;
  pickupDistanceMeters: number;
  fareKobo: number;
  appFeeKobo: number;
  bikerNetWalletKobo: number;
  paymentMethod: PaymentMethod;
  vehicleType: VehicleType;
  offerExpiresInSeconds: number;
  offeredAtMs: number;
  expiresAtMs: number;
}

@Injectable()
export class TripsService implements OnModuleDestroy {
  private readonly declinedBikersByTrip = new Map<string, Set<string>>();
  private readonly offeredBikersByTrip = new Map<string, Set<string>>();
  private readonly activeOffersByBiker = new Map<string, ActiveOfferPayload>();
  private readonly offerCascadeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly matchingTimeoutTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly lastBikerReminderByTrip = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly placesService: PlacesService,
    private readonly ledgerService: LedgerService,
    private readonly dispatchStore: DispatchStoreService,
    private readonly dispatchGateway: DispatchGateway,
  ) {}

  onModuleDestroy(): void {
    for (const timer of this.offerCascadeTimers.values()) clearTimeout(timer);
    for (const timer of this.matchingTimeoutTimers.values()) clearTimeout(timer);
    this.offerCascadeTimers.clear();
    this.matchingTimeoutTimers.clear();
  }

  async createTrip(student: AuthenticatedUser, dto: CreateTripDto) {
    if (student.role !== UserRole.STUDENT) {
      throw new ForbiddenException('Only student accounts can request a campus bike');
    }

    const existingActive = await this.prisma.trip.findFirst({
      where: { studentId: student.id, status: { in: ACTIVE_TRIP_STATUSES } },
      select: { id: true, status: true },
    });
    if (existingActive) {
      throw new ConflictException('You already have an active ride in progress');
    }

    // Resolve destination coordinates & official pricing zones
    let originZoneId = dto.originZoneId;
    let destinationZoneId = dto.destinationZoneId;
    let dropoffLabel = dto.dropoffLabel?.trim();
    let dropoffLat = dto.dropoffLat;
    let dropoffLng = dto.dropoffLng;

    if (dto.originPlaceId) {
      const originPlace = await this.prisma.campusPlace.findUnique({
        where: { id: dto.originPlaceId },
      });
      if (!originPlace) throw new NotFoundException('Origin campus place not found');
      originZoneId = originPlace.zoneId;
    } else if (!originZoneId) {
      const nearest = await this.placesService.findNearestCampusPlace(dto.pickupLat, dto.pickupLng);
      originZoneId = nearest.zone?.id ?? nearest.place.zoneId;
    }

    if (dto.destinationPlaceId) {
      const destPlace = await this.prisma.campusPlace.findUnique({
        where: { id: dto.destinationPlaceId },
      });
      if (!destPlace) throw new NotFoundException('Destination campus place not found');
      destinationZoneId = destPlace.zoneId;
      dropoffLabel = dropoffLabel || destPlace.name;
      dropoffLat = dropoffLat ?? Number(destPlace.lat);
      dropoffLng = dropoffLng ?? Number(destPlace.lng);
    } else if (destinationZoneId) {
      const destZone = await this.prisma.campusZone.findUnique({
        where: { id: destinationZoneId },
      });
      if (!destZone) throw new NotFoundException('Destination pricing zone not found');
      dropoffLabel = dropoffLabel || destZone.name;
      dropoffLat = dropoffLat ?? Number(destZone.centerLat);
      dropoffLng = dropoffLng ?? Number(destZone.centerLng);
    } else if (dropoffLat !== undefined && dropoffLng !== undefined) {
      // Allows custom off-campus or on-campus map drop-off pins to resolve to their containing zone
      const nearestDest = await this.placesService.findNearestCampusPlace(dropoffLat, dropoffLng);
      destinationZoneId = nearestDest.zone?.id ?? nearestDest.place.zoneId;
      dropoffLabel = dropoffLabel || nearestDest.zone?.name || nearestDest.place.name;
    }

    if (!originZoneId || !destinationZoneId || dropoffLat === undefined || dropoffLng === undefined) {
      throw new BadRequestException('Destination place, zone, or drop-off pin coordinates are required');
    }

    const quote = await this.placesService.getFareQuote({
      originZoneId,
      destinationZoneId,
      vehicleType: dto.vehicleType ?? VehicleType.MOTORCYCLE,
    });

    if (dto.paymentMethod === PaymentMethod.WALLET) {
      const wallet = await this.ledgerService.ensureUserWallet(student.id, UserRole.STUDENT);
      if (wallet.cachedBalanceKobo < BigInt(quote.fareKobo)) {
        throw new BadRequestException(
          'Insufficient Campus Wallet balance. Top up your wallet or switch to Cash.',
        );
      }
    }

    const pinCode = crypto.randomInt(1000, 10_000).toString();
    const shareToken = crypto.randomBytes(18).toString('base64url');

    const trip = await this.prisma.trip.create({
      data: {
        studentId: student.id,
        originZoneId,
        destinationZoneId,
        originPlaceId: dto.originPlaceId ?? null,
        destinationPlaceId: dto.destinationPlaceId ?? null,
        pickupLabel: dto.pickupLabel.trim(),
        pickupLat: dto.pickupLat.toFixed(7),
        pickupLng: dto.pickupLng.toFixed(7),
        dropoffLabel: dropoffLabel ?? 'Campus Destination',
        dropoffLat: dropoffLat.toFixed(7),
        dropoffLng: dropoffLng.toFixed(7),
        fareKobo: BigInt(quote.fareKobo),
        appFeeKobo: APP_FEE_KOBO,
        estMinutes: quote.estMinutes,
        paymentMethod: dto.paymentMethod,
        vehicleType: dto.vehicleType ?? VehicleType.MOTORCYCLE,
        status: TripStatus.MATCHING,
        pinCode,
        shareToken,
      },
    });

    this.dispatchStore.upsertActiveUserLocation(student.id, {
      lat: dto.pickupLat,
      lng: dto.pickupLng,
      accuracyMeters: 15,
      motionState: MotionState.STATIONARY,
      onTrip: true,
    });

    this.dispatchGateway.notifyChanged(['trips', 'overview', 'live-map'], [student.id]);

    const offeredBikerIds = this.dispatchOfferToNearestBikers(
      trip,
      undefined,
      dto.preferredBikerId,
    );
    this.scheduleMatchingTimeout(trip.id);
    // Always schedule 3s cascading check so newly-online or next-nearest bikers get offered automatically
    this.scheduleOfferCascade(trip.id, offeredBikerIds);

    return {
      ...this.serializeTripForRole(trip, UserRole.STUDENT),
      offeredBikersCount: offeredBikerIds.length,
    };
  }

  async getActiveTrip(user: AuthenticatedUser) {
    const where =
      user.role === UserRole.BIKER
        ? { bikerId: user.id, status: { in: ACTIVE_TRIP_STATUSES } }
        : { studentId: user.id, status: { in: ACTIVE_TRIP_STATUSES } };

    const trip = await this.prisma.trip.findFirst({
      where,
      include: {
        student: {
          select: {
            id: true,
            fullName: true,
            phone: true,
            studentProfile: { select: { faculty: true, verificationStatus: true } },
          },
        },
        biker: {
          select: {
            id: true,
            fullName: true,
            phone: true,
            bikerProfile: {
              select: {
                plateNumber: true,
                securityBadgeNo: true,
                ratingAvg: true,
                completedTripsCount: true,
                verificationStatus: true,
              },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (!trip) return { activeTrip: null };

    const bikerPresence = trip.bikerId ? this.dispatchStore.getOnlineBiker(trip.bikerId) : null;
    const motionPoints = await this.prisma.motionTelemetryLog.findMany({
      where: { tripId: trip.id },
      orderBy: { recordedAt: 'asc' },
      take: 300,
      select: {
        lat: true,
        lng: true,
        headingDeg: true,
        speedMps: true,
        motionState: true,
        recordedAt: true,
      },
    });

    return {
      activeTrip: {
        ...this.serializeTripForRole(trip, user.role),
        student: {
          id: trip.student.id,
          fullName: trip.student.fullName,
          phone: trip.student.phone,
          faculty: trip.student.studentProfile?.faculty ?? null,
          verified: trip.student.studentProfile?.verificationStatus === VerificationStatus.VERIFIED,
        },
        biker: trip.biker
          ? {
              id: trip.biker.id,
              fullName: trip.biker.fullName,
              phone: trip.biker.phone,
              plateNumber: trip.biker.bikerProfile?.plateNumber ?? null,
              securityBadgeNo: trip.biker.bikerProfile?.securityBadgeNo ?? null,
              ratingAvg: Number(trip.biker.bikerProfile?.ratingAvg ?? 5),
              completedTripsCount: trip.biker.bikerProfile?.completedTripsCount ?? 0,
              verified:
                trip.biker.bikerProfile?.verificationStatus === VerificationStatus.VERIFIED,
              liveLocation: bikerPresence
                ? {
                    lat: bikerPresence.lat,
                    lng: bikerPresence.lng,
                    headingDeg: bikerPresence.headingDeg,
                    speedMps: bikerPresence.speedMps,
                    motionState: bikerPresence.motionState,
                    lastSeenAt: bikerPresence.lastSeenAt,
                  }
                : null,
            }
          : null,
        motionTrail: motionPoints.map((pt) => ({
          lat: Number(pt.lat),
          lng: Number(pt.lng),
          headingDeg: Number(pt.headingDeg),
          speedMps: Number(pt.speedMps),
          motionState: pt.motionState,
          recordedAt: pt.recordedAt,
        })),
      },
    };
  }

  async acceptTrip(biker: AuthenticatedUser, tripId: string) {
    if (biker.role !== UserRole.BIKER || biker.status !== UserStatus.ACTIVE) {
      throw new ForbiddenException('Only active verified bikers can accept trips');
    }

    const profile = await this.prisma.bikerProfile.findUnique({ where: { userId: biker.id } });
    if (!profile || profile.verificationStatus !== VerificationStatus.VERIFIED) {
      throw new ForbiddenException('Biker verification is required before accepting trips');
    }

    const walletBalance = await this.ledgerService.getBikerBalanceKobo(biker.id);
    if (walletBalance < BIKER_MIN_ONLINE_BALANCE_KOBO) {
      throw new ForbiddenException('Fee Wallet balance must be at least ₦10 (1,000 kobo) to accept trips');
    }

    const existingBikerTrip = await this.prisma.trip.findFirst({
      where: { bikerId: biker.id, status: { in: ACTIVE_TRIP_STATUSES } },
      select: { id: true },
    });
    if (existingBikerTrip) {
      throw new ConflictException('Finish your current active trip before accepting another');
    }

    // Atomic compare-and-swap prevents double assignment across concurrent biker accepts
    const claimed = await this.prisma.trip.updateMany({
      where: { id: tripId, status: TripStatus.MATCHING, bikerId: null },
      data: {
        bikerId: biker.id,
        status: TripStatus.ASSIGNED,
        matchedAt: new Date(),
      },
    });

    if (claimed.count === 0) {
      throw new ConflictException('Trip has already been accepted or cancelled');
    }

    this.dispatchStore.setBikerActiveTrip(biker.id, tripId);
    this.dispatchGateway.notifyChanged(['trips', 'overview', 'live-map'], [biker.id]);
    this.clearTripOffersAndNotifyOthers(tripId, biker.id, 'trip:assigned');
    this.clearTripDispatchTimers(tripId);
    this.declinedBikersByTrip.delete(tripId);

    const trip = await this.prisma.trip.findUniqueOrThrow({ where: { id: tripId } });
    const studentPayload = this.serializeTripForRole(trip, UserRole.STUDENT);
    const bikerPayload = this.serializeTripForRole(trip, UserRole.BIKER);

    this.dispatchGateway.emitToUser(trip.studentId, 'trip:assigned', {
      trip: studentPayload,
      biker: {
        id: biker.id,
        fullName: biker.fullName,
        phone: biker.phone,
        plateNumber: profile.plateNumber,
        ratingAvg: Number(profile.ratingAvg),
      },
    });

    return bikerPayload;
  }

  async declineTrip(biker: AuthenticatedUser, tripId: string) {
    const trip = await this.prisma.trip.findUnique({ where: { id: tripId } });
    if (!trip || trip.status !== TripStatus.MATCHING) {
      return { declined: true, reassignedCount: 0 };
    }

    const declined = this.declinedBikersByTrip.get(tripId) ?? new Set<string>();
    declined.add(biker.id);
    this.declinedBikersByTrip.set(tripId, declined);

    const existingOffer = this.activeOffersByBiker.get(biker.id);
    if (existingOffer?.tripId === tripId) {
      this.activeOffersByBiker.delete(biker.id);
    }

    const exclude = new Set<string>([
      ...declined,
      ...(this.offeredBikersByTrip.get(tripId) ?? []),
    ]);
    const reassignedIds = this.dispatchOfferToNearestBikers(trip, exclude);
    if (reassignedIds.length > 0) {
      this.scheduleOfferCascade(trip.id, reassignedIds);
    }
    return { declined: true, reassignedCount: reassignedIds.length };
  }

  async markArrived(biker: AuthenticatedUser, tripId: string) {
    const trip = await this.prisma.trip.findFirst({
      where: { id: tripId, bikerId: biker.id },
    });
    if (!trip) throw new NotFoundException('Active trip not found');
    if (trip.status !== TripStatus.ASSIGNED) {
      throw new BadRequestException(`Cannot mark arrived from status ${trip.status}`);
    }

    const updated = await this.prisma.trip.update({
      where: { id: trip.id },
      data: { status: TripStatus.ARRIVED, arrivedAt: new Date() },
    });

    this.dispatchGateway.notifyChanged(['trips'], [updated.studentId, updated.bikerId]);
    this.dispatchGateway.emitToUser(updated.studentId, 'trip:updated', {
      trip: this.serializeTripForRole(updated, UserRole.STUDENT),
    });

    return this.serializeTripForRole(updated, UserRole.BIKER);
  }

  async verifyPinAndStart(biker: AuthenticatedUser, tripId: string, pinCode: string) {
    const trip = await this.prisma.trip.findFirst({
      where: { id: tripId, bikerId: biker.id },
    });
    if (!trip) throw new NotFoundException('Active trip not found');
    if (trip.status !== TripStatus.ARRIVED && trip.status !== TripStatus.ASSIGNED) {
      throw new BadRequestException(`Trip cannot be started from status ${trip.status}`);
    }

    const expected = Buffer.from(trip.pinCode);
    const provided = Buffer.from(pinCode);
    const valid = expected.length === provided.length && crypto.timingSafeEqual(expected, provided);

    if (!valid) {
      throw new BadRequestException('Incorrect 4-digit Trip PIN. Ask the student to confirm.');
    }

    const now = new Date();
    const updated = await this.prisma.trip.update({
      where: { id: trip.id },
      data: {
        status: TripStatus.IN_PROGRESS,
        arrivedAt: trip.arrivedAt ?? now,
        pinVerifiedAt: now,
        startedAt: now,
      },
    });

    this.dispatchGateway.notifyChanged(['trips', 'live-map'], [updated.studentId, updated.bikerId]);
    this.dispatchGateway.emitToUser(updated.studentId, 'trip:started', {
      trip: this.serializeTripForRole(updated, UserRole.STUDENT),
    });

    return this.serializeTripForRole(updated, UserRole.BIKER);
  }

  async completeTrip(biker: AuthenticatedUser, tripId: string) {
    const result = await this.prisma.$transaction(async (tx) => {
      const trip = await tx.trip.findFirst({
        where: { id: tripId, bikerId: biker.id },
      });
      if (!trip) throw new NotFoundException('Active trip not found');
      if (trip.status !== TripStatus.IN_PROGRESS) {
        throw new BadRequestException('Only an in-progress PIN-verified trip can be completed');
      }

      const routeLabel = `${trip.pickupLabel} → ${trip.dropoffLabel}`;

      // Atomically execute Phase 2 double-entry kobo ledger settlement (biker-charged ₦10)
      if (trip.paymentMethod === PaymentMethod.WALLET) {
        await this.ledgerService.settleWalletTrip({
          tripId: trip.id,
          studentId: trip.studentId,
          bikerId: biker.id,
          fareKobo: trip.fareKobo,
          appFeeKobo: trip.appFeeKobo,
          routeLabel,
          tx,
        });
      } else {
        await this.ledgerService.chargeCashTripFee({
          tripId: trip.id,
          bikerId: biker.id,
          appFeeKobo: trip.appFeeKobo,
          routeLabel,
          tx,
        });
      }

      const completed = await tx.trip.update({
        where: { id: trip.id },
        data: {
          status: TripStatus.COMPLETED,
          completedAt: new Date(),
        },
      });

      await tx.bikerProfile.update({
        where: { userId: biker.id },
        data: { completedTripsCount: { increment: 1 } },
      });

      return completed;
    });

    this.dispatchStore.setBikerActiveTrip(biker.id, null);
    this.dispatchStore.setActiveUserOnTrip(result.studentId, false);

    this.dispatchGateway.notifyChanged(
      ['trips', 'overview', 'finance', 'live-map'],
      [result.studentId, biker.id],
    );
    this.dispatchGateway.emitToUser(result.studentId, 'trip:completed', {
      trip: this.serializeTripForRole(result, UserRole.STUDENT),
    });
    this.dispatchGateway.emitToUser(biker.id, 'trip:completed', {
      trip: this.serializeTripForRole(result, UserRole.BIKER),
    });

    // Push updated wallet balances live over Socket.IO to both participants
    void this.dispatchGateway.notifyWalletUpdated(
      result.studentId,
      UserRole.STUDENT,
      'TRIP_COMPLETED',
    );
    void this.dispatchGateway.notifyWalletUpdated(biker.id, UserRole.BIKER, 'TRIP_COMPLETED');

    return this.serializeTripForRole(result, UserRole.BIKER);
  }

  async cancelTrip(user: AuthenticatedUser, tripId: string, dto: CancelTripDto) {
    const trip = await this.prisma.trip.findUnique({ where: { id: tripId } });
    if (!trip) throw new NotFoundException('Trip not found');

    const isParticipant = trip.studentId === user.id || trip.bikerId === user.id;
    if (!isParticipant) {
      throw new ForbiddenException('You cannot cancel a trip you are not part of');
    }
    if (
      trip.status === TripStatus.IN_PROGRESS ||
      trip.status === TripStatus.COMPLETED ||
      trip.status === TripStatus.CANCELLED
    ) {
      throw new BadRequestException(`Trip cannot be cancelled once ${trip.status}`);
    }

    const updated = await this.prisma.trip.update({
      where: { id: trip.id },
      data: {
        status: TripStatus.CANCELLED,
        cancelledAt: new Date(),
        cancelReason: dto.reason?.trim() ?? `Cancelled by ${user.role.toLowerCase()}`,
      },
    });

    if (trip.bikerId) {
      this.dispatchStore.setBikerActiveTrip(trip.bikerId, null);
      this.dispatchGateway.emitToUser(trip.bikerId, 'trip:cancelled', {
        tripId: updated.id,
        reason: updated.cancelReason,
      });
    }
    this.dispatchStore.setActiveUserOnTrip(trip.studentId, false);
    this.dispatchGateway.notifyChanged(['trips', 'overview', 'live-map'], [trip.studentId, trip.bikerId]);
    this.dispatchGateway.emitToUser(trip.studentId, 'trip:cancelled', {
      tripId: updated.id,
      reason: updated.cancelReason,
    });
    this.clearTripOffersAndNotifyOthers(trip.id, null, 'trip:cancelled');
    this.clearTripDispatchTimers(trip.id);
    this.declinedBikersByTrip.delete(trip.id);

    return this.serializeTripForRole(updated, user.role);
  }

  async rateTrip(actor: AuthenticatedUser, tripId: string, dto: RateTripDto) {
    if (actor.role === UserRole.BIKER) {
      const trip = await this.prisma.trip.findFirst({
        where: { id: tripId, bikerId: actor.id, status: TripStatus.COMPLETED },
      });
      if (!trip) {
        throw new NotFoundException('Completed trip not found');
      }

      await this.prisma.trip.update({
        where: { id: trip.id },
        data: {
          bikerRating: dto.rating,
          bikerRatingNote: dto.note?.trim() ?? null,
        },
      });

      return { rated: true, target: 'PASSENGER', rating: dto.rating };
    }

    const trip = await this.prisma.trip.findFirst({
      where: { id: tripId, studentId: actor.id, status: TripStatus.COMPLETED },
    });
    if (!trip || !trip.bikerId) {
      throw new NotFoundException('Completed trip not found');
    }

    await this.prisma.trip.update({
      where: { id: trip.id },
      data: {
        studentRating: dto.rating,
        studentRatingNote: dto.note?.trim() ?? null,
      },
    });

    const agg = await this.prisma.trip.aggregate({
      where: { bikerId: trip.bikerId, studentRating: { not: null } },
      _avg: { studentRating: true },
    });

    if (agg._avg.studentRating !== null) {
      await this.prisma.bikerProfile.update({
        where: { userId: trip.bikerId },
        data: { ratingAvg: agg._avg.studentRating.toFixed(2) },
      });
      this.dispatchStore.updateBikerRating(trip.bikerId, agg._avg.studentRating);
    }

    return { rated: true, target: 'RIDER', rating: dto.rating };
  }

  async getHistory(user: AuthenticatedUser) {
    const where =
      user.role === UserRole.BIKER ? { bikerId: user.id } : { studentId: user.id };

    const trips = await this.prisma.trip.findMany({
      where,
      include: {
        student: {
          select: { fullName: true },
        },
        biker: {
          select: {
            fullName: true,
            bikerProfile: { select: { plateNumber: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 40,
    });

    return trips.map((t) => ({
      ...this.serializeTripForRole(t, user.role),
      studentName: t.student?.fullName ?? null,
      bikerName: t.biker?.fullName ?? null,
      bikerPlate: t.biker?.bikerProfile?.plateNumber ?? null,
    }));
  }

  async getSharedLiveTrip(shareToken: string) {
    const trip = await this.prisma.trip.findUnique({
      where: { shareToken },
      include: {
        biker: {
          select: {
            fullName: true,
            bikerProfile: { select: { plateNumber: true, securityBadgeNo: true } },
          },
        },
      },
    });

    if (!trip) throw new NotFoundException('Shared trip link is invalid');
    if (trip.status === TripStatus.COMPLETED || trip.status === TripStatus.CANCELLED) {
      return {
        active: false,
        status: trip.status,
        completedAt: trip.completedAt,
        cancelledAt: trip.cancelledAt,
      };
    }

    const liveBiker = trip.bikerId ? this.dispatchStore.getOnlineBiker(trip.bikerId) : null;
    return {
      active: true,
      status: trip.status,
      pickupLabel: trip.pickupLabel,
      dropoffLabel: trip.dropoffLabel,
      pickup: { lat: Number(trip.pickupLat), lng: Number(trip.pickupLng) },
      dropoff: { lat: Number(trip.dropoffLat), lng: Number(trip.dropoffLng) },
      biker: trip.biker
        ? {
            fullName: trip.biker.fullName,
            plateNumber: trip.biker.bikerProfile?.plateNumber ?? null,
            securityBadgeNo: trip.biker.bikerProfile?.securityBadgeNo ?? null,
            liveLocation: liveBiker
              ? {
                  lat: liveBiker.lat,
                  lng: liveBiker.lng,
                  headingDeg: liveBiker.headingDeg,
                  speedMps: liveBiker.speedMps,
                  motionState: liveBiker.motionState,
                  lastSeenAt: liveBiker.lastSeenAt,
                }
              : null,
          }
        : null,
    };
  }

  private clearTripDispatchTimers(tripId: string): void {
    const cascade = this.offerCascadeTimers.get(tripId);
    if (cascade) {
      clearTimeout(cascade);
      this.offerCascadeTimers.delete(tripId);
    }
    const timeout = this.matchingTimeoutTimers.get(tripId);
    if (timeout) {
      clearTimeout(timeout);
      this.matchingTimeoutTimers.delete(tripId);
    }
  }

  async getPendingOfferForBiker(bikerId: string) {
    const cached = this.activeOffersByBiker.get(bikerId);
    if (!cached) {
      return { pendingOffer: null };
    }

    const now = Date.now();
    const remainingSeconds = Math.ceil((cached.expiresAtMs - now) / 1000);
    if (remainingSeconds <= 0) {
      this.activeOffersByBiker.delete(bikerId);
      return { pendingOffer: null };
    }

    const trip = await this.prisma.trip.findUnique({
      where: { id: cached.tripId },
      select: { id: true, status: true, bikerId: true },
    });
    if (!trip || trip.status !== TripStatus.MATCHING || trip.bikerId) {
      this.activeOffersByBiker.delete(bikerId);
      return { pendingOffer: null };
    }

    return {
      pendingOffer: {
        tripId: cached.tripId,
        pickupLabel: cached.pickupLabel,
        dropoffLabel: cached.dropoffLabel,
        pickupLat: cached.pickupLat,
        pickupLng: cached.pickupLng,
        pickupDistanceMeters: cached.pickupDistanceMeters,
        fareKobo: cached.fareKobo,
        appFeeKobo: cached.appFeeKobo,
        bikerNetWalletKobo: cached.bikerNetWalletKobo,
        paymentMethod: cached.paymentMethod,
        vehicleType: cached.vehicleType,
        offerExpiresInSeconds: Math.max(5, remainingSeconds),
      },
    };
  }

  private clearTripOffersAndNotifyOthers(
    tripId: string,
    winnerBikerId: string | null,
    event: 'trip:assigned' | 'trip:cancelled',
  ): void {
    const offered = this.offeredBikersByTrip.get(tripId);
    if (offered) {
      for (const bikerId of offered) {
        const current = this.activeOffersByBiker.get(bikerId);
        if (current?.tripId === tripId) {
          this.activeOffersByBiker.delete(bikerId);
        }
        if (bikerId !== winnerBikerId) {
          this.dispatchGateway.emitToUser(bikerId, event, { tripId });
        }
      }
      this.offeredBikersByTrip.delete(tripId);
    }
  }

  private scheduleOfferCascade(tripId: string, offeredBikerIds: string[]): void {
    const existing = this.offerCascadeTimers.get(tripId);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      this.offerCascadeTimers.delete(tripId);
      void this.cascadeUnansweredOffer(tripId, offeredBikerIds);
    }, OFFER_CASCADE_MS);
    timer.unref?.();
    this.offerCascadeTimers.set(tripId, timer);
  }

  private async cascadeUnansweredOffer(tripId: string, previousBikerIds: string[]): Promise<void> {
    try {
      const trip = await this.prisma.trip.findUnique({ where: { id: tripId } });
      if (!trip || trip.status !== TripStatus.MATCHING || trip.bikerId) {
        this.clearTripDispatchTimers(tripId);
        return;
      }

      // Track already-offered bikers separately from explicit declines so previously-offered
      // bikers can STILL accept if they tap their notification before someone else claims it.
      const offered = this.offeredBikersByTrip.get(tripId) ?? new Set<string>();
      for (const id of previousBikerIds) offered.add(id);
      this.offeredBikersByTrip.set(tripId, offered);

      const exclude = new Set<string>([
        ...offered,
        ...(this.declinedBikersByTrip.get(tripId) ?? []),
      ]);

      const nextBikerIds = this.dispatchOfferToNearestBikers(trip, exclude);
      // Keep polling every 3s while MATCHING so if another biker comes online or finishes a trip,
      // they receive the offer automatically before the 3-minute matching timeout.
      this.scheduleOfferCascade(tripId, nextBikerIds);
    } catch {
      // Ignore transient timer failure during shutdown
    }
  }

  private scheduleMatchingTimeout(tripId: string): void {
    const existing = this.matchingTimeoutTimers.get(tripId);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      this.matchingTimeoutTimers.delete(tripId);
      void this.expireUnmatchedTrip(tripId);
    }, MATCHING_TIMEOUT_MS);
    timer.unref?.();
    this.matchingTimeoutTimers.set(tripId, timer);
  }

  private async expireUnmatchedTrip(tripId: string): Promise<void> {
    try {
      const expired = await this.prisma.trip.updateMany({
        where: { id: tripId, status: TripStatus.MATCHING, bikerId: null },
        data: {
          status: TripStatus.CANCELLED,
          cancelledAt: new Date(),
          cancelReason: 'No verified campus biker accepted within 3 minutes',
        },
      });
      this.clearTripOffersAndNotifyOthers(tripId, null, 'trip:cancelled');
      this.clearTripDispatchTimers(tripId);
      this.declinedBikersByTrip.delete(tripId);

      if (expired.count > 0) {
        const trip = await this.prisma.trip.findUnique({
          where: { id: tripId },
          select: { studentId: true, cancelReason: true },
        });
        if (trip) {
          this.dispatchStore.setActiveUserOnTrip(trip.studentId, false);
          this.dispatchGateway.notifyChanged(['trips', 'overview'], [trip.studentId]);
          this.dispatchGateway.emitToUser(trip.studentId, 'trip:no_bikers_available', {
            tripId,
            reason: trip.cancelReason,
          });
        }
      }
    } catch {
      // Ignore transient timer failure during shutdown
    }
  }

  private dispatchOfferToNearestBikers(
    trip: Trip,
    exclude?: Set<string>,
    preferredBikerId?: string,
  ): string[] {
    const requestedVehicle = trip.vehicleType ?? VehicleType.MOTORCYCLE;
    const preferred = preferredBikerId
      ? this.dispatchStore.getOnlineBiker(preferredBikerId)
      : undefined;

    const candidates =
      preferred &&
      !exclude?.has(preferred.bikerId) &&
      (preferred.vehicleType ?? VehicleType.MOTORCYCLE) === requestedVehicle
        ? [preferred]
        : this.dispatchStore.findNearestAvailableBikers(
            Number(trip.pickupLat),
            Number(trip.pickupLng),
            { excludeBikerIds: exclude, limit: 1, vehicleType: requestedVehicle },
          );

    const fareKobo = Number(trip.fareKobo);
    const appFeeKobo = Number(trip.appFeeKobo);
    const offeredSet = this.offeredBikersByTrip.get(trip.id) ?? new Set<string>();
    const now = Date.now();

    for (const candidate of candidates) {
      const pickupDistanceMeters = Math.round(
        haversineDistanceMeters(
          candidate.lat,
          candidate.lng,
          Number(trip.pickupLat),
          Number(trip.pickupLng),
        ),
      );
      const offerPayload: ActiveOfferPayload = {
        tripId: trip.id,
        pickupLabel: trip.pickupLabel,
        dropoffLabel: trip.dropoffLabel,
        pickupLat: Number(trip.pickupLat),
        pickupLng: Number(trip.pickupLng),
        pickupDistanceMeters,
        fareKobo,
        appFeeKobo,
        bikerNetWalletKobo: fareKobo - appFeeKobo,
        paymentMethod: trip.paymentMethod,
        vehicleType: requestedVehicle,
        offerExpiresInSeconds: OFFER_VALID_SECONDS,
        offeredAtMs: now,
        expiresAtMs: now + OFFER_VALID_SECONDS * 1000,
      };
      offeredSet.add(candidate.bikerId);
      this.activeOffersByBiker.set(candidate.bikerId, offerPayload);
      this.dispatchGateway.emitToUser(candidate.bikerId, 'trip:offer', {
        tripId: offerPayload.tripId,
        pickupLabel: offerPayload.pickupLabel,
        dropoffLabel: offerPayload.dropoffLabel,
        pickupLat: offerPayload.pickupLat,
        pickupLng: offerPayload.pickupLng,
        pickupDistanceMeters: offerPayload.pickupDistanceMeters,
        fareKobo: offerPayload.fareKobo,
        appFeeKobo: offerPayload.appFeeKobo,
        bikerNetWalletKobo: offerPayload.bikerNetWalletKobo,
        paymentMethod: offerPayload.paymentMethod,
        vehicleType: offerPayload.vehicleType,
        offerExpiresInSeconds: offerPayload.offerExpiresInSeconds,
      });
    }

    if (offeredSet.size > 0) {
      this.offeredBikersByTrip.set(trip.id, offeredSet);
    }

    return candidates.map((c) => c.bikerId);
  }

  private serializeTripForRole(trip: Trip, role: UserRole) {
    const fareKobo = Number(trip.fareKobo);
    const appFeeKobo = Number(trip.appFeeKobo);

    return {
      id: trip.id,
      status: trip.status,
      pickupLabel: trip.pickupLabel,
      pickupLat: Number(trip.pickupLat),
      pickupLng: Number(trip.pickupLng),
      dropoffLabel: trip.dropoffLabel,
      dropoffLat: Number(trip.dropoffLat),
      dropoffLng: Number(trip.dropoffLng),
      originZoneId: trip.originZoneId,
      destinationZoneId: trip.destinationZoneId,
      fareKobo,
      appFeeKobo,
      bikerNetWalletKobo: fareKobo - appFeeKobo,
      estMinutes: trip.estMinutes,
      paymentMethod: trip.paymentMethod,
      vehicleType: trip.vehicleType ?? VehicleType.MOTORCYCLE,
      // Security: 4-digit PIN is strictly visible ONLY to the Student — never sent to Bikers
      ...(role === UserRole.STUDENT ? { pinCode: trip.pinCode, shareToken: trip.shareToken } : {}),
      matchedAt: trip.matchedAt,
      arrivedAt: trip.arrivedAt,
      pinVerifiedAt: trip.pinVerifiedAt,
      startedAt: trip.startedAt,
      completedAt: trip.completedAt,
      cancelledAt: trip.cancelledAt,
      cancelReason: trip.cancelReason,
      studentRating: trip.studentRating,
      bikerRating: trip.bikerRating,
      createdAt: trip.createdAt,
    };
  }

  async remindBiker(student: AuthenticatedUser, tripId: string, dto?: RemindBikerDto) {
    const trip = await this.prisma.trip.findUnique({
      where: { id: tripId },
      include: {
        student: { select: { id: true, fullName: true, phone: true } },
      },
    });
    if (!trip) {
      throw new NotFoundException('Trip not found');
    }
    if (trip.studentId !== student.id) {
      throw new ForbiddenException('You can only remind the biker on your own active trip');
    }
    if (!trip.bikerId) {
      throw new BadRequestException('No biker has been assigned to this ride yet.');
    }
    if (trip.status !== TripStatus.ASSIGNED && trip.status !== TripStatus.ARRIVED) {
      throw new BadRequestException(
        'Reminders can only be sent while your biker is on the way or waiting at pickup.',
      );
    }

    const now = Date.now();
    const lastSentAt = this.lastBikerReminderByTrip.get(trip.id) ?? 0;
    const elapsedMs = now - lastSentAt;
    if (elapsedMs < BIKER_REMINDER_COOLDOWN_MS) {
      const waitSeconds = Math.ceil((BIKER_REMINDER_COOLDOWN_MS - elapsedMs) / 1000);
      throw new BadRequestException(
        `Reminder already sent. Please wait ${waitSeconds}s before sending another.`,
      );
    }

    this.lastBikerReminderByTrip.set(trip.id, now);
    const studentName = trip.student?.fullName?.trim() || 'Your passenger';
    const note =
      dto?.message?.trim() ||
      `${studentName} is waiting at ${trip.pickupLabel} and sent you a reminder.`;

    this.dispatchGateway.emitToUser(trip.bikerId, 'trip:biker_reminder', {
      tripId: trip.id,
      studentName,
      pickupLabel: trip.pickupLabel,
      message: note,
      remindedAt: new Date(now).toISOString(),
    });

    return {
      reminded: true,
      cooldownSeconds: Math.floor(BIKER_REMINDER_COOLDOWN_MS / 1000),
      message: 'Reminder sent to your biker.',
    };
  }
}
