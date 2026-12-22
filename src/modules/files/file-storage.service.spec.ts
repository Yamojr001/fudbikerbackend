import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as fs from 'fs/promises';
import * as path from 'path';
import { FileStorageService } from './file-storage.service';

describe('FileStorageService', () => {
  let service: FileStorageService;
  const createdKeys: string[] = [];

  beforeEach(() => {
    const config = {
      get: (key: string) => (key === 'FILE_SIGNING_SECRET' ? 'test-file-signing-secret' : undefined),
    } as unknown as ConfigService;
    service = new FileStorageService(config);
  });

  afterAll(async () => {
    for (const key of createdKeys) {
      await fs.rm(path.resolve(process.cwd(), 'storage', 'uploads', key), { force: true });
    }
  });

  it('rejects non-image payloads even if non-empty', async () => {
    const fakeBuffer = Buffer.from('not-an-image-script');
    await expect(service.saveVerificationImage(fakeBuffer, 'student-id')).rejects.toThrow(
      BadRequestException,
    );
  });

  it('saves valid PNG, serves with valid signature, and blocks expired or tampered URLs', async () => {
    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    const stored = await service.saveVerificationImage(pngHeader, 'student-id');
    createdKeys.push(stored.fileKey);

    const signed = service.createSignedUrl(stored.fileKey, 120);
    const loaded = await service.readSignedFile(stored.fileKey, signed.expiresUnix, signed.signature);
    expect(loaded.mimeType).toBe('image/png');
    expect(loaded.buffer.equals(pngHeader)).toBe(true);

    // Tampered signature must fail
    await expect(
      service.readSignedFile(stored.fileKey, signed.expiresUnix, '0'.repeat(64)),
    ).rejects.toThrow(ForbiddenException);

    // Expired timestamp must fail
    const expired = service.createSignedUrl(stored.fileKey, -10);
    await expect(
      service.readSignedFile(stored.fileKey, expired.expiresUnix, expired.signature),
    ).rejects.toThrow(ForbiddenException);
  });
});
