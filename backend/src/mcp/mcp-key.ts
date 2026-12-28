import {
  BadRequestException, Body, Controller, Delete, Get, Header, Injectable, Post,
  UnauthorizedException, UseGuards,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import { createHash, randomBytes } from 'node:crypto';
import { AuthUser, CurrentUser } from '../auth/current-user.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { PrismaService } from '../prisma/prisma.service';
import { toolCatalog } from './tools';

const publicFields = { suffix: true, createdAt: true, lastUsedAt: true, allowDelete: true };
const digest = (key: string) => createHash('sha256').update(key).digest('hex');
export type McpActor = { userId: number; allowDelete: boolean; digest: string };

@Injectable()
export class McpKeys {
  constructor(private readonly db: PrismaService) {}

  async authenticate(header?: string): Promise<McpActor> {
    const key = /^Bearer (mtl_[A-Za-z0-9_-]{43})$/i.exec(header ?? '')?.[1];
    if (!key) throw new UnauthorizedException();
    const row = await this.db.mcpKey.findFirst({
      where: { digest: digest(key), user: { role: Role.ADMIN, deletedAt: null } },
      select: { userId: true, digest: true, allowDelete: true },
    });
    if (!row) throw new UnauthorizedException();
    await this.db.mcpKey.updateMany({
      where: { digest: row.digest }, data: { lastUsedAt: new Date() },
    });
    return row;
  }

  async check(actor: McpActor) {
    const active = await this.db.mcpKey.count({
      where: { userId: actor.userId, digest: actor.digest, user: { deletedAt: null, role: Role.ADMIN } },
    });
    if (!active) throw new UnauthorizedException();
  }
}

@Controller('admin/mcp')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN)
export class McpKeyController {
  constructor(private readonly db: PrismaService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  async describe(@CurrentUser() user: AuthUser) {
    const key = await this.db.mcpKey.findUnique({ where: { userId: user.id }, select: publicFields });
    return { key, tools: toolCatalog.map(({ name, description, mode }) => ({ name, description, mode })) };
  }

  @Post('key')
  @Header('Cache-Control', 'no-store')
  async issue(@CurrentUser() user: AuthUser, @Body() body: { allowDelete?: boolean }) {
    const allowDelete = body?.allowDelete ?? false;
    if (typeof allowDelete !== 'boolean') throw new BadRequestException();
    const secret = 'mtl_' + randomBytes(32).toString('base64url');
    const data = { digest: digest(secret), suffix: secret.slice(-6), allowDelete, createdAt: new Date(), lastUsedAt: null };
    // Update through the active account so a concurrent demotion cannot reissue a key.
    const { mcpKey } = await this.db.user.update({
      where: { id: user.id, role: Role.ADMIN, deletedAt: null },
      data: { mcpKey: { upsert: { create: data, update: data } } },
      select: { mcpKey: { select: publicFields } },
    });
    return { secret, key: mcpKey };
  }

  @Delete('key')
  async revoke(@CurrentUser() user: AuthUser) {
    await this.db.mcpKey.deleteMany({ where: { userId: user.id } });
    return { revoked: true };
  }
}
