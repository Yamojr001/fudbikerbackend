import { Logger } from '@nestjs/common';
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
import { UserRole, UserStatus } from '@prisma/client';
import { Server, Socket } from 'socket.io';
import { AccessTokenPayload } from '../../common/guards/jwt-auth.guard';
import { PrismaService } from '../../prisma/prisma.service';
import { DispatchStoreService } from './dispatch-store.service';
import { MotionSampleDto } from './dto/telemetry.dto';
import { MotionTelemetryService } from './motion-telemetry.service';

interface SocketUserData {
  id: string;
  role: UserRole;
  email: string;
}

@WebSocketGateway({
  namespace: '/realtime',
  cors: { origin: true, credentials: true },
})
export class DispatchGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server!: Server;

  private readonly logger = new Logger(DispatchGateway.name);

  constructor(
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly prisma: PrismaService,
    private readonly dispatchStore: DispatchStoreService,
    private readonly motionTelemetry: MotionTelemetryService,
  ) {}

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
    } catch {
      client.disconnect(true);
    }
  }

  handleDisconnect(client: Socket): void {
    const user = client.data.user as SocketUserData | undefined;
    if (user) {
      this.dispatchStore.unregisterSocket(user.id, client.id);
    }
  }

  @SubscribeMessage('location:update')
  async handleLocationUpdate(
    @ConnectedSocket() client: Socket,
    @MessageBody() sample: MotionSampleDto,
  ) {
    const user = client.data.user as SocketUserData | undefined;
    if (!user) return { ok: false };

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

  emitToAdmins(event: string, payload: unknown): void {
    this.server?.to(`role:${UserRole.SECURITY}`).to(`role:${UserRole.SUPER_ADMIN}`).emit(event, payload);
  }

  /**
   * Section 9 immediate suspension enforcement:
   * removes biker from online dispatch pool and severs all active sockets instantly.
   */
  forceDisconnectUser(userId: string, reason: string): void {
    this.dispatchStore.setBikerOffline(userId);
    this.emitToUser(userId, 'account:suspended', { reason });
    const socketIds = this.dispatchStore.getSocketIds(userId);
    for (const socketId of socketIds) {
      const socket = this.server?.sockets?.sockets?.get(socketId);
      if (socket) {
        socket.disconnect(true);
      }
      this.dispatchStore.unregisterSocket(userId, socketId);
    }
    this.logger.warn(`Force-disconnected suspended user ${userId}: ${reason}`);
  }
}
