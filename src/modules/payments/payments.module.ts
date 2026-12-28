import { Module } from '@nestjs/common';
import { AspfiyService } from './aspfiy.service';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';

@Module({
  controllers: [PaymentsController],
  providers: [PaymentsService, AspfiyService],
  exports: [PaymentsService, AspfiyService],
})
export class PaymentsModule {}
