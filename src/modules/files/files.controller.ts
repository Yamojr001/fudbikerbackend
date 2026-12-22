import {
  BadRequestException,
  Controller,
  ForbiddenException,
  Get,
  Param,
  Post,
  Query,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { UserRole } from '@prisma/client';
import { Response } from 'express';
import {
  AuthenticatedUser,
  CurrentUser,
} from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { FileStorageService } from './file-storage.service';

const ALLOWED_FOLDERS = new Set([
  'student-id',
  'biker-nin',
  'biker-papers',
  'biker-clearance',
  'avatar',
] as const);

type AllowedFolder = 'student-id' | 'biker-nin' | 'biker-papers' | 'biker-clearance' | 'avatar';

@Controller('files')
export class FilesController {
  constructor(private readonly fileStorage: FileStorageService) {}

  @Throttle({ default: { limit: 15, ttl: 60_000 } })
  @Post('upload')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 5 * 1024 * 1024 },
    }),
  )
  async uploadVerificationImage(
    @CurrentUser() user: AuthenticatedUser,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Query('folder') folderQuery?: string,
  ) {
    if (!file) {
      throw new BadRequestException('Image file is required');
    }
    const folder = (folderQuery ?? 'student-id') as AllowedFolder;
    if (!ALLOWED_FOLDERS.has(folder)) {
      throw new BadRequestException('Unsupported upload folder');
    }

    const isStaff = user.role === UserRole.SUPER_ADMIN || user.role === UserRole.SECURITY;
    if (!isStaff) {
      if (folder === 'student-id' && user.role !== UserRole.STUDENT) {
        throw new ForbiddenException('Only students can upload student ID documents');
      }
      if (
        (folder === 'biker-nin' || folder === 'biker-papers' || folder === 'biker-clearance') &&
        user.role !== UserRole.BIKER
      ) {
        throw new ForbiddenException('Only bikers can upload biker verification documents');
      }
    }

    return this.fileStorage.saveVerificationImage(file.buffer, folder);
  }

  @Public()
  @Get(':encodedKey')
  async serveSignedFile(
    @Param('encodedKey') encodedKey: string,
    @Query('expires') expires: string,
    @Query('sig') sig: string,
    @Res() res: Response,
  ) {
    const fileKey = decodeURIComponent(encodedKey);
    const { buffer, mimeType } = await this.fileStorage.readSignedFile(
      fileKey,
      Number(expires),
      sig ?? '',
    );

    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Cache-Control', 'private, max-age=60');
    res.send(buffer);
  }
}
