import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { PrismaModule } from './prisma/prisma.module';
import { AuthModule } from './auth/auth.module';
import { UsersModule } from './users/users.module';
import { StorageModule } from './storage/storage.module';
import { OrdersModule } from './orders/orders.module';
import { MessagesModule } from './messages/messages.module';
import { MetricsModule } from './metrics/metrics.module';
import { BluesalesModule } from './bluesales/bluesales.module';
import { RealtimeModule } from './realtime/realtime.module';
import { ChatsModule } from './chats/chats.module';
import { NotificationsModule } from './notifications/notifications.module';
import { AssignmentModule } from './assignment/assignment.module';
import { MetavistaModule } from './metavista/metavista.module';
import { PaymentsModule } from './payments/payments.module';
import { McpModule } from './mcp/mcp.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    ScheduleModule.forRoot(),
    PrismaModule,
    AuthModule,
    UsersModule,
    StorageModule,
    OrdersModule,
    MessagesModule,
    MetricsModule,
    BluesalesModule,
    RealtimeModule,
    ChatsModule,
    NotificationsModule,
    AssignmentModule,
    MetavistaModule,
    PaymentsModule,
    McpModule,
  ],
})
export class AppModule {}

