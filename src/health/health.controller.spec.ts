import { Test, TestingModule } from '@nestjs/testing';
import { HealthController } from './health.controller';
import { PrismaService } from '../prisma/prisma.service';

describe('HealthController', () => {
  let controller: HealthController;
  let prisma: { $queryRaw: jest.Mock };

  beforeEach(async () => {
    prisma = { $queryRaw: jest.fn().mockResolvedValue([{ 1: 1 }]) };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [HealthController],
      providers: [{ provide: PrismaService, useValue: prisma }],
    }).compile();

    controller = module.get<HealthController>(HealthController);
  });

  it('reports ok when database responds', async () => {
    const result = await controller.check();
    expect(result.service).toBe('fud-bike-api');
    expect(result.status).toBe('ok');
    expect(result.database).toBe('up');
  });

  it('reports degraded when database query fails', async () => {
    prisma.$queryRaw.mockRejectedValueOnce(new Error('Connection refused'));
    const result = await controller.check();
    expect(result.status).toBe('degraded');
    expect(result.database).toBe('down');
  });
});
