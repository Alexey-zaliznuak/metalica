import { Module } from '@nestjs/common';
import { BluesalesModule } from '../bluesales/bluesales.module';
import { PaymentOrdersController, PublicPaymentsController } from './payments.controller';
import { LeadPaymentsService } from './lead-payments.service';
import { PaymentsService } from './payments.service';
import { YooKassaService } from './yookassa.service';

@Module({
  imports: [BluesalesModule],
  controllers: [PublicPaymentsController, PaymentOrdersController],
  providers: [PaymentsService, YooKassaService, LeadPaymentsService],
  exports: [PaymentsService],
})
export class PaymentsModule {}
