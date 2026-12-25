import {
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { LedgerAccountType, UserRole, UserStatus } from '@prisma/client';
import { Namespace, Socket } from 'socket.io';
import { AccessTokenPayload } from '../../common/guards/jwt-auth.guard';
import { PrismaService } from '../../prisma/prisma.service';
import { BIKER_MIN_ONLINE_BALANCE_KOBO } from '../ledger/ledger.constants';
import { LedgerService } from '../ledger/ledger.service';
import { DispatchStoreService } from './dispatch-store.service';
import { MotionSampleDto } from './dto/telemetry.dto';
import { MotionTelemetryService } from './motion-telemetry.service';

interface SocketUserData {
  id: string;
  role: UserRole;
  email: string;
}

const MIN_LOCATION_SOCKET_INTERVAL_MS = 1500;
const WALLET_WATCH_INTERVAL_MS = 5000;

function isAllowedSocketOrigin(origin: string | undefined): boolean {
  // Native Flutter/mobile clients do not send a browser Origin header
  if (!origin) return true;
  const allowed = (process.env.CORS_ORIGINS ?? 'http://localhost:3000')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return allowed.includes(origin);
}

@WebSocketGateway({
  namespace: '/realtime',
  cors: {
    origin: (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => {
      callback(null, isAllowedSocketOrigin(origin));
    },
    credentials: true,
  },
})
export class DispatchGateway
  implements OnGatewayConnection, OnGatewayDisconnect, OnModuleInit, OnModuleDestroy
{
  @WebSocketServer()
  server!: Namespace;

  private readonly logger = new Logger(DispatchGateway.name);
  private readonly lastLocationAtBySocket = new Map<string, number>();
  private lastLiveMapTickAt = 0;
  private lastBikesTickAt = 0;
  private readonly connectedWalletUsers = new Map<
    string,
    { role: UserRole; lastBalanceKobo: bigint | null }
  >();
  private walletWatchTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly prisma: PrismaService,
    private readonly dispatchStore: DispatchStoreService,
    private readonly motionTelemetry: MotionTelemetryService,
    private readonly ledgerService: LedgerService,
  ) {}

  onModuleInit(): void {
    // Automatically detects deposits/credits (webhooks, trips, admin or direct DB top-ups)
    // for all connected mobile clients within <= 5s and pushes `wallet:updated` over Socket.IO.
    this.walletWatchTimer = setInterval(() => {
      void this.pollConnectedWallets();
    }, WALLET_WATCH_INTERVAL_MS);
    this.walletWatchTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.walletWatchTimer) {
      clearInterval(this.walletWatchTimer);
      this.walletWatchTimer = null;
    }
    this.connectedWalletUsers.clear();
  }

  async handleConnection(client: Socket): Promise<void> {
    try {
      const rawToken =
        (client.handshake.auth?.token as string | undefined) ??
        (client.handshake.headers.authorization?.replace(/^Bearer\s+/i, '') as string | undefined);

      if (!rawToken) {
        client.disconnect(true);
        return;
      }

      const payload = await this.jwtService.verifyAsync<AccessTokenPayload>(rawToken, {
        secret: this.configService.get<string>('JWT_ACCESS_SECRET'),
      });

      const user = await this.prisma.user.findUnique({
        where: { id: payload.sub },
        select: { id: true, email: true, role: true, status: true },
      });

      if (!user || user.status === UserStatus.SUSPENDED || user.status === UserStatus.REJECTED) {
        client.emit('account:blocked', { reason: 'Account suspended or inactive' });
        client.disconnect(true);
        return;
      }

      client.data.user = { id: user.id, role: user.role, email: user.email } satisfies SocketUserData;
      this.dispatchStore.registerSocket(user.id, client.id);

      await client.join(`user:${user.id}`);
      await client.join(`role:${user.role}`);

      if (user.role === UserRole.STUDENT || user.role === UserRole.BIKER) {
        const wallet = await this.ledgerService.ensureUserWallet(user.id, user.role);
        this.connectedWalletUsers.set(user.id, {
          role: user.role,
          lastBalanceKobo: wallet.cachedBalanceKobo,
        });
        client.emit('wallet:updated', this.buildWalletEventPayload(user.role, wallet.cachedBalanceKobo, 0n, 'SYNC'));
      }
    } catch {
      client.disconnect(true);
    }
  }

  handleDisconnect(client: Socket): void {
    this.lastLocationAtBySocket.delete(client.id);
    const user = client.data.user as SocketUserData | undefined;
    if (user) {
      this.dispatchStore.unregisterSocket(user.id, client.id);
      if (this.dispatchStore.getSocketIds(user.id).length === 0) {
        this.connectedWalletUsers.delete(user.id);
        this.dispatchStore.removeActiveUser(user.id);
      }
    }
  }

  @SubscribeMessage('wallet:check')
  async handleWalletCheck(@ConnectedSocket() client: Socket) {
    const user = client.data.user as SocketUserData | undefined;
    if (!user || (user.role !== UserRole.STUDENT && user.role !== UserRole.BIKER)) {
      return { ok: false };
    }

    const wallet = await this.ledgerService.ensureUserWallet(user.id, user.role);
    const prev = this.connectedWalletUsers.get(user.id)?.lastBalanceKobo ?? wallet.cachedBalanceKobo;
    const deltaKobo = wallet.cachedBalanceKobo - prev;
    this.connectedWalletUsers.set(user.id, {
      role: user.role,
      lastBalanceKobo: wallet.cachedBalanceKobo,
    });

    const payload = this.buildWalletEventPayload(
      user.role,
      wallet.cachedBalanceKobo,
      deltaKobo,
      deltaKobo !== 0n ? 'BALANCE_CHANGED' : 'SYNC',
    );
    this.emitToUser(user.id, 'wallet:updated', payload);
    return { ok: true, ...payload };
  }

  async notifyWalletUpdated(
    userId: string,
    role: UserRole,
    reason = 'WALLET_UPDATED',
  ): Promise<void> {
    if (role !== UserRole.STUDENT && role !== UserRole.BIKER) return;
    try {
      const wallet = await this.ledgerService.ensureUserWallet(userId, role);
      const prev = this.connectedWalletUsers.get(userId)?.lastBalanceKobo ?? wallet.cachedBalanceKobo;
      const deltaKobo = wallet.cachedBalanceKobo - prev;
      if (this.connectedWalletUsers.has(userId)) {
        this.connectedWalletUsers.set(userId, {
          role,
          lastBalanceKobo: wallet.cachedBalanceKobo,
        });
      }
      this.emitToUser(
        userId,
        'wallet:updated',
        this.buildWalletEventPayload(role, wallet.cachedBalanceKobo, deltaKobo, reason),
      );
    } catch {
      // Non-fatal notification failure
    }
  }

  private async pollConnectedWallets(): Promise<void> {
    if (this.connectedWalletUsers.size === 0) return;

    const userIds = Array.from(this.connectedWalletUsers.keys());
    try {
      const accounts = await this.prisma.ledgerAccount.findMany({
        where: {
          ownerUserId: { in: userIds },
          type: { in: [LedgerAccountType.STUDENT_WALLET, LedgerAccountType.BIKER_WALLET] },
        },
        select: {
          ownerUserId: true,
          cachedBalanceKobo: true,
        },
      });

      for (const acc of accounts) {
        if (!acc.ownerUserId) continue;
        const tracked = this.connectedWalletUsers.get(acc.ownerUserId);
        if (!tracked) continue;

        if (tracked.lastBalanceKobo !== null && tracked.lastBalanceKobo !== acc.cachedBalanceKobo) {
          const deltaKobo = acc.cachedBalanceKobo - tracked.lastBalanceKobo;
          tracked.lastBalanceKobo = acc.cachedBalanceKobo;
          this.emitToUser(
            acc.ownerUserId,
            'wallet:updated',
            this.buildWalletEventPayload(
              tracked.role,
              acc.cachedBalanceKobo,
              deltaKobo,
              deltaKobo > 0n ? 'DEPOSIT_RECEIVED' : 'BALANCE_UPDATED',
            ),
          );
        } else if (tracked.lastBalanceKobo === null) {
          tracked.lastBalanceKobo = acc.cachedBalanceKobo;
        }
      }
    } catch {
      // Ignore transient poll errors during DB reconnect or shutdown
    }
  }

  private buildWalletEventPayload(
    role: UserRole,
    balanceKobo: bigint,
    deltaKobo: bigint,
    reason: string,
  ) {
    const minOnlineBalanceKobo =
      role === UserRole.BIKER ? Number(BIKER_MIN_ONLINE_BALANCE_KOBO) : 0;
    const canGoOnlineByWallet =
      role === UserRole.BIKER ? balanceKobo >= BIKER_MIN_ONLINE_BALANCE_KOBO : true;

    return {
      balanceKobo: Number(balanceKobo),
      deltaKobo: Number(deltaKobo),
      minOnlineBalanceKobo,
      canGoOnlineByWallet,
      reason,
      updatedAt: new Date().toISOString(),
    };
  }

  @UsePipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  )
  @SubscribeMessage('location:update')
  async handleLocationUpdate(
    @ConnectedSocket() client: Socket,
    @MessageBody() sample: MotionSampleDto,
  ) {
    const user = client.data.user as SocketUserData | undefined;
    if (!user) return { ok: false };

    // Per-socket flood guard: max 1 realtime location write every 1.5 seconds
    const now = Date.now();
    const lastAt = this.lastLocationAtBySocket.get(client.id) ?? 0;
    if (now - lastAt < MIN_LOCATION_SOCKET_INTERVAL_MS) {
      return { ok: true, throttled: true };
    }
    this.lastLocationAtBySocket.set(client.id, now);

    // Re-check status on location stream in case suspended mid-connection
    const dbUser = await this.prisma.user.findUnique({
      where: { id: user.id },
      select: { status: true },
    });
    if (!dbUser || dbUser.status === UserStatus.SUSPENDED) {
      this.forceDisconnectUser(user.id, 'Suspended by FUD Security');
      return { ok: false };
    }

    const result = await this.motionTelemetry.recordSamples(user, [sample]);

    // Push live map / nearby-bike changes (throttled) instead of clients polling
    const tickNow = Date.now();
    if (tickNow - this.lastLiveMapTickAt >= 2000) {
      this.lastLiveMapTickAt = tickNow;
      this.emitToAdmins('realtime:changed', { topics: ['live-map'], at: new Date().toISOString() });
    }
    if (user.role === UserRole.BIKER && tickNow - this.lastBikesTickAt >= 3000) {
      this.lastBikesTickAt = tickNow;
      this.server?.to(`role:${UserRole.STUDENT}`).emit('bikes:changed', { at: new Date().toISOString() });
    }
    if (result.activeTripBroadcast) {
      this.emitToUser(result.activeTripBroadcast.studentId, 'trip:biker_location', {
        tripId: result.activeTripBroadcast.tripId,
        lat: result.activeTripBroadcast.lat,
        lng: result.activeTripBroadcast.lng,
        headingDeg: result.activeTripBroadcast.headingDeg,
        speedMps: result.activeTripBroadcast.speedMps,
        accuracyMeters: result.activeTripBroadcast.accuracyMeters,
        motionState: result.activeTripBroadcast.motionState,
        etaMinutes: result.activeTripBroadcast.etaMinutes,
      });
    }

    return { ok: true, recordedCount: result.recordedCount };
  }

  emitToUser(userId: string, event: string, payload: unknown): void {
    this.server?.to(`user:${userId}`).emit(event, payload);
  }

  /** Broadcast to every connected app so zone/place/fare edits show up without a manual refresh. */
  broadcastCatalogUpdated(change: 'zone' | 'place' | 'fare', action: string): void {
    this.server?.emit('catalog:updated', { change, action, at: new Date().toISOString() });
  }

  /**
   * Generic realtime invalidation: tells Security/Admin consoles and the listed users
   * which data topics changed so their screens refetch instantly (no manual refresh).
   */
  notifyChanged(topics: string[], userIds: Array<string | null | undefined> = []): void {
    const payload = { topics, at: new Date().toISOString() };
    this.emitToAdmins('realtime:changed', payload);
    for (const userId of new Set(userIds)) {
      if (userId) this.emitToUser(userId, 'realtime:changed', payload);
    }
  }

  emitToAdmins(event: string, payload: unknown): void {
    this.server?.to(`role:${UserRole.SECURITY}`).to(`role:${UserRole.SUPER_ADMIN}`).emit(event, payload);
  }

  /**
   * Section 9 immediate suspension enforcement:
   * removes biker from online dispatch pool and severs all active sockets instantly.
   */
  forceDisconnectUser(userId: string, reason: string): void {
    this.dispatchStore.setBikerOffline(userId);
    this.dispatchStore.removeActiveUser(userId);
    this.connectedWalletUsers.delete(userId);
    this.emitToUser(userId, 'account:suspended', { reason });

    // Disconnect every active socket in the /realtime namespace for this user
    this.server?.in(`user:${userId}`).disconnectSockets(true);

    const socketIds = this.dispatchStore.getSocketIds(userId);
    const socketsMap = this.server?.sockets;
    for (const socketId of socketIds) {
      const socket = socketsMap instanceof Map ? socketsMap.get(socketId) : undefined;
      if (socket) {
        socket.disconnect(true);
      }
      this.lastLocationAtBySocket.delete(socketId);
      this.dispatchStore.unregisterSocket(userId, socketId);
    }
    this.logger.warn(`Force-disconnected suspended user ${userId}: ${reason}`);
  }
}
