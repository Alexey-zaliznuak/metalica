import { Module } from '@nestjs/common';
import { BluesalesModule } from '../bluesales/bluesales.module';
import { McpKeyController, McpKeys } from './mcp-key';
import { McpController } from './mcp.controller';

@Module({
  imports: [BluesalesModule],
  controllers: [McpKeyController, McpController],
  providers: [McpKeys],
})
export class McpModule {}
