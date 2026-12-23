import { Injectable } from '@nestjs/common';
import { MotionState } from '@prisma/client';
import { haversineDistanceMeters } from '../../common/utils/geo.util';

export interface OnlineBikerPresence {
  bikerId: string;
  fullName: string;
  plateNumber: string;
  ratingAvg: number;
  lat: number;
  lng: number;
  headingDeg: number;
  speedMps: number;
  accuracyMeters: number;
  motionState: MotionState;
  activeTripId: string | null;
  lastSeenAt: Date;
}

@Injectable()
export class DispatchStoreService {
  private readonly onlineBikers = new Map<string, OnlineBikerPresence>();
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

  setBikerOnline(presence: OnlineBikerPresence): void {
    this.onlineBikers.set(presence.bikerId, presence);
  }

  setBikerOffline(bikerId: string): void {
    this.onlineBikers.delete(bikerId);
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

  listOnlineBikers(): OnlineBikerPresence[] {
    return Array.from(this.onlineBikers.values());
  }

  findNearestAvailableBikers(
    pickupLat: number,
    pickupLng: number,
    options?: { excludeBikerIds?: Set<string>; maxDistanceMeters?: number; limit?: number },
  ): Array<OnlineBikerPresence & { distanceMeters: number }> {
    // 20 km radius covers FUD campus AND surrounding Dutse off-campus student residences
    const maxDist = options?.maxDistanceMeters ?? 20_000;
    const limit = options?.limit ?? 5;
    const excluded = options?.excludeBikerIds ?? new Set<string>();

    return Array.from(this.onlineBikers.values())
      .filter((b) => !b.activeTripId && !excluded.has(b.bikerId))
      .map((b) => ({
        ...b,
        distanceMeters: haversineDistanceMeters(pickupLat, pickupLng, b.lat, b.lng),
      }))
      .filter((b) => b.distanceMeters <= maxDist)
      .sort((a, b) => a.distanceMeters - b.distanceMeters)
      .slice(0, limit);
  }
}
