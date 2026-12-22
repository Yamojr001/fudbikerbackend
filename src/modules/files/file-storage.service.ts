import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';

const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB

const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface StoredFileResult {
  fileKey: string;
  mimeType: 'image/jpeg' | 'image/png';
  sizeBytes: number;
  signedUrl: string;
  expiresAt: string;
}

@Injectable()
export class FileStorageService {
  private readonly uploadRoot: string;

  constructor(private readonly configService: ConfigService) {
    this.uploadRoot = path.resolve(process.cwd(), 'storage', 'uploads');
  }

  async saveVerificationImage(
    buffer: Buffer,
    folder: 'student-id' | 'biker-nin' | 'biker-papers' | 'biker-clearance' | 'avatar',
  ): Promise<StoredFileResult> {
    if (!buffer || buffer.length === 0) {
      throw new BadRequestException('File cannot be empty');
    }
    if (buffer.length > MAX_IMAGE_BYTES) {
      throw new BadRequestException('Image exceeds the 5MB maximum limit');
    }

    const detected = this.detectImageType(buffer);
    if (!detected) {
      throw new BadRequestException('Only valid JPG or PNG images are allowed');
    }

    const fileName = `${crypto.randomUUID()}.${detected.ext}`;
    const fileKey = `${folder}/${fileName}`;
    const fullPath = this.resolveSafePath(fileKey);

    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, buffer);

    const signed = this.createSignedUrl(fileKey, 300);
    return {
      fileKey,
      mimeType: detected.mimeType,
      sizeBytes: buffer.length,
      signedUrl: signed.url,
      expiresAt: signed.expiresAt,
    };
  }

  createSignedUrl(
    fileKey: string,
    expiresInSeconds = 300,
  ): { url: string; expiresAt: string; expiresUnix: number; signature: string } {
    this.assertValidFileKey(fileKey);
    const expiresUnix = Math.floor(Date.now() / 1000) + expiresInSeconds;
    const signature = this.sign(fileKey, expiresUnix);
    return {
      url: `/api/v1/files/${encodeURIComponent(fileKey)}?expires=${expiresUnix}&sig=${signature}`,
      expiresAt: new Date(expiresUnix * 1000).toISOString(),
      expiresUnix,
      signature,
    };
  }

  async readSignedFile(
    fileKey: string,
    expiresUnix: number,
    signature: string,
  ): Promise<{ buffer: Buffer; mimeType: string }> {
    this.assertValidFileKey(fileKey);

    if (!Number.isFinite(expiresUnix) || expiresUnix < Math.floor(Date.now() / 1000)) {
      throw new ForbiddenException('Signed file URL has expired');
    }

    const expected = this.sign(fileKey, expiresUnix);
    const valid =
      signature.length === expected.length &&
      crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));

    if (!valid) {
      throw new ForbiddenException('Invalid file signature');
    }

    const fullPath = this.resolveSafePath(fileKey);
    try {
      const buffer = await fs.readFile(fullPath);
      const mimeType = fileKey.endsWith('.png') ? 'image/png' : 'image/jpeg';
      return { buffer, mimeType };
    } catch {
      throw new NotFoundException('File not found');
    }
  }

  private detectImageType(
    buffer: Buffer,
  ): { ext: 'jpg' | 'png'; mimeType: 'image/jpeg' | 'image/png' } | null {
    if (buffer.length >= 3 && buffer.subarray(0, 3).equals(JPEG_MAGIC)) {
      return { ext: 'jpg', mimeType: 'image/jpeg' };
    }
    if (buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_MAGIC)) {
      return { ext: 'png', mimeType: 'image/png' };
    }
    return null;
  }

  private assertValidFileKey(fileKey: string): void {
    if (!/^[a-z-]+\/[a-f0-9-]+\.(jpg|png)$/.test(fileKey)) {
      throw new BadRequestException('Invalid file key format');
    }
  }

  private resolveSafePath(fileKey: string): string {
    const resolved = path.resolve(this.uploadRoot, fileKey);
    if (!resolved.startsWith(this.uploadRoot + path.sep)) {
      throw new ForbiddenException('Invalid file path');
    }
    return resolved;
  }

  private sign(fileKey: string, expiresUnix: number): string {
    const secret =
      this.configService.get<string>('FILE_SIGNING_SECRET') ?? 'fud-bike-dev-file-secret';
    return crypto
      .createHmac('sha256', secret)
      .update(`${fileKey}:${expiresUnix}`)
      .digest('hex');
  }
}
