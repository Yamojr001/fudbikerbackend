import { Global, Injectable, Module } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';

export interface AuditRecordInput {
  actorUserId?: string;
  action: string;
  tripId?: string;
  incidentId?: string;
  targetUserId?: string;
  reason?: string;
  ipAddress?: string;
}

@Injectable()
export class AuditLogService {
  constructor(private readonly prisma: PrismaService) {}

  async record(input: AuditRecordInput): Promise<void> {
    await this.prisma.auditLog.create({
      data: {
        actorUserId: input.actorUserId ?? null,
        action: input.action,
        tripId: input.tripId ?? null,
        incidentId: input.incidentId ?? null,
        targetUserId: input.targetUserId ?? null,
        reason: input.reason ?? null,
        ipAddress: input.ipAddress ?? null,
      },
    });
  }
}

@Global()
@Module({
  providers: [AuditLogService],
  exports: [AuditLogService],
})
export class AuditLogModule {}
