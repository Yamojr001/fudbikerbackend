import { Module } from '@nestjs/common';
import { DispatchModule } from '../dispatch/dispatch.module';
import { FilesModule } from '../files/files.module';
import { GateQrController } from './gate-qr.controller';
import { GateQrService } from './gate-qr.service';

@Module({
  imports: [FilesModule, DispatchModule],
  controllers: [GateQrController],
  providers: [GateQrService],
  exports: [GateQrService],
})
export class GateQrModule {}
