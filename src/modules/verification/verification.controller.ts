import {
  Body,
  Controller,
  Delete,
  Get,
  Ip,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { UserRole, VerificationStatus } from '@prisma/client';
import {
  AuthenticatedUser,
  CurrentUser,
} from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import {
  ApproveBikerDto,
  CreateTrustedContactDto,
  RejectBikerDto,
  SubmitBikerVerificationDto,
  SubmitStudentVerificationDto,
  SuspendUserDto,
  UpdateStudentSettingsDto,
} from './dto/verification.dto';
import { VerificationService } from './verification.service';

@Controller()
export class VerificationController {
  constructor(private readonly verificationService: VerificationService) {}

  // --- Student Profile, ID Verification & Trusted Contacts ---
  @Roles(UserRole.STUDENT)
  @Get('student/profile')
  getStudentProfile(@CurrentUser() user: AuthenticatedUser) {
    return this.verificationService.getStudentProfile(user.id);
  }

  @Roles(UserRole.STUDENT)
  @Post('student/verification')
  submitStudentVerification(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: SubmitStudentVerificationDto,
  ) {
    return this.verificationService.submitStudentVerification(user.id, dto);
  }

  @Roles(UserRole.STUDENT)
  @Patch('student/settings')
  updateStudentSettings(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpdateStudentSettingsDto,
  ) {
    return this.verificationService.updateStudentSettings(user.id, dto);
  }

  @Roles(UserRole.STUDENT)
  @Post('student/trusted-contacts')
  addTrustedContact(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateTrustedContactDto,
  ) {
    return this.verificationService.addTrustedContact(user.id, dto);
  }

  @Roles(UserRole.STUDENT)
  @Delete('student/trusted-contacts/:contactId')
  removeTrustedContact(
    @CurrentUser() user: AuthenticatedUser,
    @Param('contactId') contactId: string,
  ) {
    return this.verificationService.removeTrustedContact(user.id, contactId);
  }

  // --- Biker Profile & Document Submission ---
  @Roles(UserRole.BIKER)
  @Get('biker/profile')
  getBikerProfile(@CurrentUser() user: AuthenticatedUser) {
    return this.verificationService.getBikerProfile(user.id);
  }

  @Roles(UserRole.BIKER)
  @Post('biker/verification')
  submitBikerVerification(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: SubmitBikerVerificationDto,
  ) {
    return this.verificationService.submitBikerVerification(user.id, dto);
  }

  // --- Security / Super Admin Verification & Suspension ---
  @Roles(UserRole.SECURITY, UserRole.SUPER_ADMIN)
  @Get('admin/bikers')
  listBikers(@Query('status') status?: VerificationStatus) {
    return this.verificationService.listBikersForSecurity(status);
  }

  @Roles(UserRole.SECURITY, UserRole.SUPER_ADMIN)
  @Post('admin/bikers/:bikerId/verify')
  approveBiker(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('bikerId') bikerId: string,
    @Body() dto: ApproveBikerDto,
    @Ip() ip: string,
  ) {
    return this.verificationService.approveBiker(actor.id, bikerId, dto, ip);
  }

  @Roles(UserRole.SECURITY, UserRole.SUPER_ADMIN)
  @Post('admin/bikers/:bikerId/reject')
  rejectBiker(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('bikerId') bikerId: string,
    @Body() dto: RejectBikerDto,
    @Ip() ip: string,
  ) {
    return this.verificationService.rejectBiker(actor.id, bikerId, dto, ip);
  }

  @Roles(UserRole.SECURITY, UserRole.SUPER_ADMIN)
  @Post('admin/users/:userId/suspend')
  suspendUser(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('userId') userId: string,
    @Body() dto: SuspendUserDto,
    @Ip() ip: string,
  ) {
    return this.verificationService.suspendUser(actor.id, userId, dto, ip);
  }

  @Roles(UserRole.SECURITY, UserRole.SUPER_ADMIN)
  @Post('admin/students/:studentId/verify')
  approveStudent(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('studentId') studentId: string,
    @Ip() ip: string,
  ) {
    return this.verificationService.approveStudent(actor.id, studentId, ip);
  }
}
