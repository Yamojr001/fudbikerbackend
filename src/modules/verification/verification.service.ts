import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { UserRole, UserStatus, VehicleType, VerificationStatus } from '@prisma/client';
import { AuditLogService } from '../../common/services/audit-log.service';
import { PrismaService } from '../../prisma/prisma.service';
import { DispatchGateway } from '../dispatch/dispatch.gateway';
import { FileStorageService } from '../files/file-storage.service';
import {
  ApproveBikerDto,
  CreateTrustedContactDto,
  RejectBikerDto,
  SubmitBikerVerificationDto,
  SubmitStudentVerificationDto,
  SuspendUserDto,
  UpdateStudentSettingsDto,
} from './dto/verification.dto';

@Injectable()
export class VerificationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly fileStorage: FileStorageService,
    private readonly auditLog: AuditLogService,
    private readonly dispatchGateway: DispatchGateway,
  ) {}

  async submitStudentVerification(userId: string, dto: SubmitStudentVerificationDto) {
    if (dto.idType === 'NIN' && !/^\d{11}$/.test(dto.idNumber.trim())) {
      throw new BadRequestException('NIN must be exactly 11 digits');
    }

    const normalizedPhone = dto.phone.trim();
    const normalizedId = dto.idNumber.trim().toUpperCase();

    try {
      const updated = await this.prisma.$transaction(async (tx) => {
        await tx.user.update({
          where: { id: userId },
          data: {
            fullName: dto.fullName.trim(),
            phone: normalizedPhone,
          },
        });

        return tx.studentProfile.upsert({
          where: { userId },
          update: {
            faculty: dto.faculty.trim(),
            idType: dto.idType,
            idNumber: normalizedId,
            idPhotoKey: dto.idPhotoKey,
            verificationStatus: VerificationStatus.PENDING,
            rejectionNote: null,
          },
          create: {
            userId,
            faculty: dto.faculty.trim(),
            idType: dto.idType,
            idNumber: normalizedId,
            idPhotoKey: dto.idPhotoKey,
            verificationStatus: VerificationStatus.PENDING,
          },
        });
      });

      return {
        ...updated,
        idPhotoUrl: updated.idPhotoKey
          ? this.fileStorage.createSignedUrl(updated.idPhotoKey, 300).url
          : null,
      };
    } catch (error: unknown) {
      if ((error as { code?: string })?.code === 'P2002') {
        throw new ConflictException('Phone number or Student ID/NIN is already registered');
      }
      throw error;
    }
  }

  async getStudentProfile(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        studentProfile: true,
        trustedContacts: { orderBy: { createdAt: 'asc' } },
      },
    });
    if (!user) throw new NotFoundException('Student account not found');

    return {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      phone: user.phone,
      status: user.status,
      profile: user.studentProfile
        ? {
            ...user.studentProfile,
            idPhotoUrl: user.studentProfile.idPhotoKey
              ? this.fileStorage.createSignedUrl(user.studentProfile.idPhotoKey, 300).url
              : null,
          }
        : null,
      trustedContacts: user.trustedContacts,
    };
  }

  async updateStudentSettings(userId: string, dto: UpdateStudentSettingsDto) {
    return this.prisma.studentProfile.upsert({
      where: { userId },
      update: dto,
      create: {
        userId,
        ...dto,
      },
    });
  }

  async addTrustedContact(studentId: string, dto: CreateTrustedContactDto) {
    const count = await this.prisma.trustedContact.count({ where: { studentId } });
    if (count >= 5) {
      throw new BadRequestException('Maximum of 5 trusted contacts allowed');
    }
    return this.prisma.trustedContact.create({
      data: {
        studentId,
        name: dto.name.trim(),
        relationship: dto.relationship.trim(),
        phone: dto.phone.trim(),
      },
    });
  }

  async removeTrustedContact(studentId: string, contactId: string) {
    const existing = await this.prisma.trustedContact.findFirst({
      where: { id: contactId, studentId },
    });
    if (!existing) throw new NotFoundException('Trusted contact not found');

    await this.prisma.trustedContact.delete({ where: { id: contactId } });
    return { deleted: true };
  }

  async submitBikerVerification(userId: string, dto: SubmitBikerVerificationDto) {
    const normalizedPlate = dto.plateNumber.trim().toUpperCase();
    try {
      const profile = await this.prisma.$transaction(async (tx) => {
        await tx.user.update({
          where: { id: userId },
          data: {
            fullName: dto.fullName.trim(),
            phone: dto.phone.trim(),
            status: UserStatus.PENDING,
          },
        });

        return tx.bikerProfile.upsert({
          where: { userId },
          update: {
            vehicleType: dto.vehicleType ?? VehicleType.MOTORCYCLE,
            plateNumber: normalizedPlate,
            ninNumber: dto.ninNumber.trim(),
            ninPhotoKey: dto.ninPhotoKey,
            papersPhotoKey: dto.papersPhotoKey,
            clearancePhotoKey: dto.clearancePhotoKey ?? null,
            verificationStatus: VerificationStatus.PENDING,
            rejectionNote: null,
          },
          create: {
            userId,
            vehicleType: dto.vehicleType ?? VehicleType.MOTORCYCLE,
            plateNumber: normalizedPlate,
            ninNumber: dto.ninNumber.trim(),
            ninPhotoKey: dto.ninPhotoKey,
            papersPhotoKey: dto.papersPhotoKey,
            clearancePhotoKey: dto.clearancePhotoKey ?? null,
            verificationStatus: VerificationStatus.PENDING,
          },
        });
      });

      this.dispatchGateway.notifyChanged(['bikers', 'overview'], [userId]);
      return this.attachSignedBikerUrls(profile);
    } catch (error: unknown) {
      if ((error as { code?: string })?.code === 'P2002') {
        throw new ConflictException('Phone, plate number, or NIN is already registered');
      }
      throw error;
    }
  }

  async getBikerProfile(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { bikerProfile: true },
    });
    if (!user) throw new NotFoundException('Biker account not found');

    return {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      phone: user.phone,
      status: user.status,
      profile: user.bikerProfile ? this.attachSignedBikerUrls(user.bikerProfile) : null,
    };
  }

  async listBikersForSecurity(statusFilter?: VerificationStatus) {
    const bikers = await this.prisma.user.findMany({
      where: {
        role: UserRole.BIKER,
        bikerProfile: statusFilter ? { verificationStatus: statusFilter } : undefined,
      },
      include: { bikerProfile: true },
      orderBy: { createdAt: 'desc' },
    });

    return bikers.map((biker) => ({
      id: biker.id,
      email: biker.email,
      fullName: biker.fullName,
      phone: biker.phone,
      status: biker.status,
      createdAt: biker.createdAt,
      profile: biker.bikerProfile ? this.attachSignedBikerUrls(biker.bikerProfile) : null,
    }));
  }

  async approveBiker(
    actorUserId: string,
    bikerUserId: string,
    dto: ApproveBikerDto,
    ipAddress?: string,
  ) {
    const biker = await this.prisma.user.findFirst({
      where: { id: bikerUserId, role: UserRole.BIKER },
      include: { bikerProfile: true },
    });
    if (!biker || !biker.bikerProfile) {
      throw new NotFoundException('Biker application not found');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: bikerUserId },
        data: { status: UserStatus.ACTIVE },
      });
      return tx.bikerProfile.update({
        where: { userId: bikerUserId },
        data: {
          securityBadgeNo: dto.securityBadgeNo.trim().toUpperCase(),
          verificationStatus: VerificationStatus.VERIFIED,
          rejectionNote: null,
          verifiedByUserId: actorUserId,
          verifiedAt: new Date(),
        },
      });
    });

    await this.auditLog.record({
      actorUserId,
      action: 'BIKER_VERIFIED',
      targetUserId: bikerUserId,
      reason: dto.note ?? `Cleared with badge ${updated.securityBadgeNo}`,
      ipAddress,
    });

    this.dispatchGateway.notifyChanged(['bikers', 'overview'], [bikerUserId]);

    return this.attachSignedBikerUrls(updated);
  }

  async rejectBiker(
    actorUserId: string,
    bikerUserId: string,
    dto: RejectBikerDto,
    ipAddress?: string,
  ) {
    const biker = await this.prisma.user.findFirst({
      where: { id: bikerUserId, role: UserRole.BIKER },
      include: { bikerProfile: true },
    });
    if (!biker || !biker.bikerProfile) {
      throw new NotFoundException('Biker application not found');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: bikerUserId },
        data: { status: UserStatus.REJECTED },
      });
      return tx.bikerProfile.update({
        where: { userId: bikerUserId },
        data: {
          verificationStatus: VerificationStatus.REJECTED,
          rejectionNote: dto.reason.trim(),
        },
      });
    });

    await this.auditLog.record({
      actorUserId,
      action: 'BIKER_REJECTED',
      targetUserId: bikerUserId,
      reason: dto.reason.trim(),
      ipAddress,
    });

    this.dispatchGateway.notifyChanged(['bikers', 'overview'], [bikerUserId]);

    return updated;
  }

  async suspendUser(
    actorUserId: string,
    targetUserId: string,
    dto: SuspendUserDto,
    ipAddress?: string,
  ) {
    const target = await this.prisma.user.findUnique({ where: { id: targetUserId } });
    if (!target) throw new NotFoundException('User not found');

    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: targetUserId },
        data: { status: UserStatus.SUSPENDED },
      });
      // Immediately revoke all active refresh tokens
      await tx.refreshToken.updateMany({
        where: { userId: targetUserId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    });

    await this.auditLog.record({
      actorUserId,
      action: 'USER_SUSPENDED',
      targetUserId,
      reason: dto.reason.trim(),
      ipAddress,
    });

    // Immediately remove biker from online dispatch pool and sever active sockets
    this.dispatchGateway.forceDisconnectUser(targetUserId, dto.reason.trim());
    this.dispatchGateway.notifyChanged(['bikers', 'overview', 'live-map']);

    return { userId: targetUserId, status: UserStatus.SUSPENDED };
  }

  async approveStudent(actorUserId: string, studentUserId: string, ipAddress?: string) {
    const student = await this.prisma.studentProfile.findUnique({
      where: { userId: studentUserId },
    });
    if (!student) throw new NotFoundException('Student profile not found');

    const updated = await this.prisma.studentProfile.update({
      where: { userId: studentUserId },
      data: {
        verificationStatus: VerificationStatus.VERIFIED,
        rejectionNote: null,
        verifiedAt: new Date(),
      },
    });

    await this.auditLog.record({
      actorUserId,
      action: 'STUDENT_VERIFIED',
      targetUserId: studentUserId,
      reason: 'Student ID / NIN verified by FUD Security',
      ipAddress,
    });

    return updated;
  }

  private attachSignedBikerUrls<
    T extends {
      ninPhotoKey: string | null;
      papersPhotoKey: string | null;
      clearancePhotoKey: string | null;
      ratingAvg: unknown;
    },
  >(profile: T) {
    return {
      ...profile,
      ratingAvg: Number(profile.ratingAvg),
      ninPhotoUrl: profile.ninPhotoKey
        ? this.fileStorage.createSignedUrl(profile.ninPhotoKey, 300).url
        : null,
      papersPhotoUrl: profile.papersPhotoKey
        ? this.fileStorage.createSignedUrl(profile.papersPhotoKey, 300).url
        : null,
      clearancePhotoUrl: profile.clearancePhotoKey
        ? this.fileStorage.createSignedUrl(profile.clearancePhotoKey, 300).url
        : null,
    };
  }
}
