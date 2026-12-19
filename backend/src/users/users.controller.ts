import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import { UsersService } from './users.service';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdateShiftDto } from './dto/update-shift.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AuthUser, CurrentUser } from '../auth/current-user.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { ShiftManagementGuard } from './shift-management.guard';

@UseGuards(JwtAuthGuard)
@Controller('users')
export class UsersController {
  constructor(private users: UsersService) {}

  @Get()
  @UseGuards(RolesGuard)
  @Roles(Role.ADMIN)
  findAll() {
    return this.users.findAll();
  }

  @Get('shift-artists')
  @UseGuards(ShiftManagementGuard)
  findShiftArtists() {
    return this.users.findShiftArtists();
  }

  @Post()
  @UseGuards(RolesGuard)
  @Roles(Role.ADMIN)
  create(@Body() dto: CreateUserDto) {
    return this.users.create(dto);
  }

  @Patch(':id')
  @UseGuards(RolesGuard)
  @Roles(Role.ADMIN)
  update(@Param('id', ParseIntPipe) id: number, @Body() dto: UpdateUserDto) {
    return this.users.update(id, dto);
  }

  @Delete(':id')
  @HttpCode(204)
  @UseGuards(RolesGuard)
  @Roles(Role.ADMIN)
  remove(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: AuthUser) {
    return this.users.remove(id, user.id);
  }

  // Художник управляет своей сменой сам — единственный метод раздела,
  // доступный не администратору.
  @Patch('me/shift')
  @UseGuards(RolesGuard)
  @Roles(Role.SKETCH_DESIGNER, Role.REVISION_DESIGNER)
  setOwnShift(@CurrentUser() user: AuthUser, @Body() dto: UpdateShiftDto) {
    return this.users.setShift(user.id, dto.onShift);
  }

  @Patch(':id/shift')
  @UseGuards(ShiftManagementGuard)
  setShift(@Param('id', ParseIntPipe) id: number, @Body() dto: UpdateShiftDto) {
    return this.users.setShift(id, dto.onShift);
  }
}
