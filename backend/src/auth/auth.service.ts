import { Injectable, UnauthorizedException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcryptjs';
import { PrismaService } from '../prisma/prisma.service';
import { LoginDto } from './dto/login.dto';

@Injectable()
export class AuthService {
  constructor(
    private prisma: PrismaService,
    private jwt: JwtService,
  ) {}

  async login(dto: LoginDto) {
    const username = dto.username.trim().toLowerCase();
    const user = await this.prisma.user.findUnique({ where: { username, deletedAt: null } });
    if (!user) {
      throw new UnauthorizedException('Неверный логин или пароль');
    }
    const ok = await bcrypt.compare(dto.password, user.passwordHash);
    if (!ok) {
      throw new UnauthorizedException('Неверный логин или пароль');
    }

    const payload = {
      sub: user.id,
      username: user.username,
      role: user.role,
      scopes: user.scopes,
    };
    const accessToken = await this.jwt.signAsync(payload);

    return {
      accessToken,
      user: {
        id: user.id,
        name: user.name,
        username: user.username,
        role: user.role,
        scopes: user.scopes,
        directions: user.directions,
        onShift: user.onShift,
        frontendSettings: user.frontendSettings,
      },
    };
  }

  updateFrontendSettings(userId: number, frontendSettings: Record<string, unknown>) {
    return this.prisma.user.update({
      where: { id: userId },
      data: { frontendSettings: frontendSettings as Prisma.InputJsonValue },
      select: {
        id: true,
        username: true,
        name: true,
        role: true,
        scopes: true,
        directions: true,
        onShift: true,
        frontendSettings: true,
      },
    });
  }
}
