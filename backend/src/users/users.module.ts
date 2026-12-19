import { Module } from '@nestjs/common';
import { RealtimeModule } from '../realtime/realtime.module';
import { UsersService } from './users.service';
import { UsersController } from './users.controller';
import { ShiftManagementGuard } from './shift-management.guard';

@Module({
  imports: [RealtimeModule],
  providers: [UsersService, ShiftManagementGuard],
  controllers: [UsersController],
  exports: [UsersService],
})
export class UsersModule {}
