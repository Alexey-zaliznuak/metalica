import { Module } from '@nestjs/common';
import { OrderPaymentLinksController, PublicPaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { YooKassaService } from './yookassa.service';

@Module({
  controllers: [OrderPaymentLinksController, PublicPaymentsController],
  providers: [PaymentsService, YooKassaService],
})
export class PaymentsModule {}
