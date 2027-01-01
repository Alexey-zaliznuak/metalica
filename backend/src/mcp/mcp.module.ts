import { Module } from '@nestjs/common';
import { BluesalesModule } from '../bluesales/bluesales.module';
import { PaymentsModule } from '../payments/payments.module';
import { McpKeyController, McpKeys } from './mcp-key';
import { McpController } from './mcp.controller';

@Module({
  imports: [BluesalesModule, PaymentsModule],
  controllers: [McpKeyController, McpController],
  providers: [McpKeys],
})
export class McpModule {}
