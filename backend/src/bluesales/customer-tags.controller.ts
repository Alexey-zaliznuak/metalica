import {
  BadGatewayException, BadRequestException, Body, ConflictException, Controller,
  HttpCode, NotFoundException, Post, UseGuards,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { PrismaService } from '../prisma/prisma.service';
import { BluesalesApiService, BluesalesError, BsCustomer } from './bluesales-api.service';
import { BluesalesSyncService } from './bluesales-sync.service';
import { socialId } from './social-ids';

@Controller('bluesales/customers')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN, Role.MANAGER)
export class CustomerTagsController {
  constructor(
    private readonly api: BluesalesApiService,
    private readonly prisma: PrismaService,
    private readonly sync: BluesalesSyncService,
  ) {}

  @Post('by-vk/tags')
  @HttpCode(200)
  async assign(@Body() body: { vkId?: unknown; tagName?: unknown }) {
    const vkId = socialId(body?.vkId);
    const name = typeof body?.tagName === 'string' ? body.tagName.trim() : '';
    if (!vkId || !name) throw new BadRequestException('Укажите числовой vkId и название тега tagName');

    const matches = await this.prisma.bluesalesTag.findMany({
      where: { name: { equals: name, mode: 'insensitive' } }, take: 2,
    });
    if (!matches.length) throw new NotFoundException('Тег не найден в справочнике CRM');
    if (matches.length > 1) throw new ConflictException('Несколько тегов с таким названием');
    const tag = matches[0];
    const id = Number(tag.bsTagId);
    if (!Number.isSafeInteger(id) || id <= 0) throw new ConflictException('Некорректный ID тега');

    try {
      const result = await this.api.send<{ customers: BsCustomer[]; notReturnedCount?: number }>(
        'customers.get', { vkIds: [vkId], pageSize: 2, startRowNumber: 0 }, 'interactive',
      );
      if (!Array.isArray(result?.customers)) throw new BadGatewayException('Нет списка клиентов BlueSales');
      if (result.customers.length > 1 || result.notReturnedCount) {
        throw new ConflictException('Несколько клиентов с таким VK ID');
      }
      const [customer] = result.customers;
      if (!customer) throw new NotFoundException('Клиент с таким VK ID не найден');
      if (!customer.id || socialId(customer.vk?.id) !== vkId) {
        throw new BadGatewayException('BlueSales не подтвердил VK ID клиента');
      }
      // customers.update replaces the entire tag list.
      const tags = customer.tags === null ? [] : customer.tags;
      if (!Array.isArray(tags) || tags.some(t => !Number.isSafeInteger(t?.id) || !t.id || t.id < 0)) {
        throw new BadGatewayException('Некорректный список тегов BlueSales');
      }
      const added = !tags.some(t => t.id === id);
      if (added) {
        customer.tags = [...tags, { id, name: tag.name, color: tag.color }];
        await this.api.send('customers.update', {
          id: customer.id, tags: customer.tags.map(t => ({ id: t.id })),
        }, 'interactive');
      }
      await this.sync.upsertLead(customer);
      return { ok: true, vkId, customerId: customer.id, tagName: tag.name, added };
    } catch (error) {
      if (error instanceof BluesalesError) throw new BadGatewayException('Ошибка запроса к BlueSales');
      throw error;
    }
  }
}
