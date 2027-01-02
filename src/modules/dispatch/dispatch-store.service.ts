import { Injectable } from '@nestjs/common';
import { MotionState, VehicleType } from '@prisma/client';
import { haversineDistanceMeters } from '../../common/utils/geo.util';

export interface OnlineBikerPresence {
  bikerId: string;
  fullName: string;
  vehicleType?: VehicleType;
  plateNumber: string;
  securityBadgeNo?: string | null;
  ratingAvg: number;
  completedTripsCount?: number;
  lat: number;
  lng: number;
  headingDeg: number;
  speedMps: number;
  accuracyMeters: number;
  motionState: MotionState;
  activeTripId: string | null;
  lastSeenAt: Date;
}

/**
 * Privacy-preserving live presence for active app users (students).
 * Intentionally stores ZERO PII (no name, email, phone, or profile data).
 */
export interface AnonymousUserDot {
  lat: number;
  lng: number;
  accuracyMeters: number;
  motionState: MotionState;
  onTrip: boolean;
  lastSeenAt: Date;
}

export interface BikerPauseState {
  status: string;
  since: Date;
  note?: string;
}

const DEFAULT_ACTIVE_USER_TTL_MS = 30 * 60 * 1000;

@Injectable()
export class DispatchStoreService {
  private readonly onlineBikers = new Map<string, OnlineBikerPresence>();
  private readonly bikerPauseStates = new Map<string, BikerPauseState>();
  private readonly activeUsers = new Map<string, AnonymousUserDot>();
  private readonly userSockets = new Map<string, Set<string>>();

  registerSocket(userId: string, socketId: string): void {
    const existing = this.userSockets.get(userId) ?? new Set<string>();
    existing.add(socketId);
    this.userSockets.set(userId, existing);
  }

  unregisterSocket(userId: string, socketId: string): void {
    const existing = this.userSockets.get(userId);
    if (!existing) return;
    existing.delete(socketId);
    if (existing.size === 0) {
      this.userSockets.delete(userId);
    }
  }

  getSocketIds(userId: string): string[] {
    return Array.from(this.userSockets.get(userId) ?? []);
  }

  listConnectedUserIds(): string[] {
    return Array.from(this.userSockets.keys());
  }

  setBikerOnline(presence: OnlineBikerPresence): void {
    this.bikerPauseStates.delete(presence.bikerId);
    this.onlineBikers.set(presence.bikerId, presence);
  }

  setBikerOffline(bikerId: string, reason = 'OFFLINE', note?: string): void {
    this.onlineBikers.delete(bikerId);
    this.bikerPauseStates.set(bikerId, {
      status: reason,
      since: new Date(),
      note,
    });
  }

  getBikerPauseState(bikerId: string): BikerPauseState | undefined {
    return this.bikerPauseStates.get(bikerId);
  }

  getOnlineBiker(bikerId: string): OnlineBikerPresence | undefined {
    return this.onlineBikers.get(bikerId);
  }

  updateBikerLocation(
    bikerId: string,
    update: {
      lat: number;
      lng: number;
      headingDeg: number;
      speedMps: number;
      accuracyMeters: number;
      motionState: MotionState;
    },
  ): OnlineBikerPresence | null {
    const existing = this.onlineBikers.get(bikerId);
    if (!existing) return null;
    const next: OnlineBikerPresence = {
      ...existing,
      ...update,
      lastSeenAt: new Date(),
    };
    this.onlineBikers.set(bikerId, next);
    return next;
  }

  setBikerActiveTrip(bikerId: string, tripId: string | null): void {
    const existing = this.onlineBikers.get(bikerId);
    if (!existing) return;
    this.onlineBikers.set(bikerId, { ...existing, activeTripId: tripId });
  }

  updateBikerRating(bikerId: string, ratingAvg: number): void {
    const existing = this.onlineBikers.get(bikerId);
    if (!existing) return;
    this.onlineBikers.set(bikerId, { ...existing, ratingAvg });
  }

  listOnlineBikers(): OnlineBikerPresence[] {
    return Array.from(this.onlineBikers.values());
  }

  upsertActiveUserLocation(
    userId: string,
    update: {
      lat: number;
      lng: number;
      accuracyMeters: number;
      motionState: MotionState;
      onTrip?: boolean;
    },
  ): void {
    const existing = this.activeUsers.get(userId);
    this.activeUsers.set(userId, {
      lat: update.lat,
      lng: update.lng,
      accuracyMeters: update.accuracyMeters,
      motionState: update.motionState,
      onTrip: update.onTrip ?? existing?.onTrip ?? false,
      lastSeenAt: new Date(),
    });
  }

  setActiveUserOnTrip(userId: string, onTrip: boolean): void {
    const existing = this.activeUsers.get(userId);
    if (!existing) return;
    this.activeUsers.set(userId, {
      ...existing,
      onTrip,
      lastSeenAt: new Date(),
    });
  }

  removeActiveUser(userId: string): void {
    this.activeUsers.delete(userId);
  }

  /**
   * Internal helper returning keyed active user presence entries for server-side
   * deduplication against recent telemetry logs. Never expose keys in API payloads.
   */
  listActiveUserEntries(maxAgeMs = DEFAULT_ACTIVE_USER_TTL_MS): Array<[string, AnonymousUserDot]> {
    const cutoff = Date.now() - maxAgeMs;
    const entries: Array<[string, AnonymousUserDot]> = [];
    for (const [userId, presence] of this.activeUsers.entries()) {
      if (presence.lastSeenAt.getTime() < cutoff) {
        this.activeUsers.delete(userId);
        continue;
      }
      entries.push([
        userId,
        {
          lat: presence.lat,
          lng: presence.lng,
          accuracyMeters: presence.accuracyMeters,
          motionState: presence.motionState,
          onTrip: presence.onTrip,
          lastSeenAt: presence.lastSeenAt,
        },
      ]);
    }
    return entries;
  }

  /**
   * Returns active user dots stripped of every identifier (no userId, name, email, or phone).
   */
  listAnonymizedActiveUsers(maxAgeMs = DEFAULT_ACTIVE_USER_TTL_MS): AnonymousUserDot[] {
    return this.listActiveUserEntries(maxAgeMs).map(([, dot]) => dot);
  }

  findNearestAvailableBikers(
    pickupLat: number,
    pickupLng: number,
    options?: {
      excludeBikerIds?: Set<string>;
      maxDistanceMeters?: number;
      limit?: number;
      vehicleType?: VehicleType;
    },
  ): Array<OnlineBikerPresence & { distanceMeters: number }> {
    // 20 km preferred radius covers FUD campus AND surrounding Dutse off-campus student residences.
    // If no maxDistanceMeters was explicitly forced and no biker is within 20 km (e.g. remote testing),
    // fall back to the nearest available online biker so auto-dispatch matches the candidate list.
    const maxDist = options?.maxDistanceMeters ?? 20_000;
    const strictMaxDist = options?.maxDistanceMeters !== undefined;
    const limit = options?.limit ?? 5;
    const excluded = options?.excludeBikerIds ?? new Set<string>();
    const requestedVehicle = options?.vehicleType;

    const sortedAll = Array.from(this.onlineBikers.values())
      .filter((b) => {
        if (b.activeTripId || excluded.has(b.bikerId)) return false;
        if (requestedVehicle && (b.vehicleType ?? VehicleType.MOTORCYCLE) !== requestedVehicle) {
          return false;
        }
        return true;
      })
      .map((b) => ({
        ...b,
        distanceMeters: haversineDistanceMeters(pickupLat, pickupLng, b.lat, b.lng),
      }))
      .sort((a, b) => a.distanceMeters - b.distanceMeters);

    const withinRadius = sortedAll.filter((b) => b.distanceMeters <= maxDist);
    const pool = withinRadius.length > 0 || strictMaxDist ? withinRadius : sortedAll;
    return pool.slice(0, limit);
  }
}
