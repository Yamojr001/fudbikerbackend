import { Global, Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { DispatchStoreService } from './dispatch-store.service';
import { DispatchController } from './dispatch.controller';
import { DispatchGateway } from './dispatch.gateway';
import { MotionTelemetryService } from './motion-telemetry.service';

@Global()
@Module({
  imports: [AuthModule],
  controllers: [DispatchController],
  providers: [DispatchStoreService, MotionTelemetryService, DispatchGateway],
  exports: [DispatchStoreService, MotionTelemetryService, DispatchGateway],
})
export class DispatchModule {}
