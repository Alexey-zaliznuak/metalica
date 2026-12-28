import {
  BadGatewayException, BadRequestException, ConflictException, Controller, Get,
  Header, NotFoundException, Query, UseGuards,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { PrismaService } from '../prisma/prisma.service';
import { BluesalesApiService, BluesalesError, GetOrdersResponse } from './bluesales-api.service';
import { parseBluesalesDate } from './bluesales-date';
import { socialChannels, socialId } from './social-ids';

@Controller('bluesales/orders')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN, Role.MANAGER)
export class MessengerOrdersController {
  constructor(private readonly prisma: PrismaService, private readonly api: BluesalesApiService) {}

  @Get('by-messenger')
  @Header('Cache-Control', 'no-store')
  async latest(@Query('channel') channel: string, @Query('userId') userId: string) {
    const account = socialChannels.find(c => c.key === channel);
    if (!account || !['max', 'instagram', 'telegram', 'vk'].includes(channel)) {
      throw new BadRequestException('Укажите channel: max, instagram, telegram или vk');
    }
    if (!socialId(userId)) throw new BadRequestException('Укажите числовой userId');
    const leads = await this.prisma.lead.findMany({
      where: { [account.field]: userId, bsCustomerId: { not: null } },
      select: { bsCustomerId: true }, take: 2,
    });
    const customerId = leads[0]?.bsCustomerId;
    if (!customerId) throw new NotFoundException('Клиент не найден в CRM');
    if (leads.length > 1) throw new ConflictException('Найдено несколько клиентов BlueSales');

    let latestId = 0;
    let latestTime = -Infinity;
    let remaining = Infinity;
    for (let offset = 0; ; ) {
      const page = await this.api.send<GetOrdersResponse>('orders.get', {
        customerId, dateFrom: null, dateTill: null, orderStatuses: [], ids: null,
        internalNumbers: null, startRowNumber: offset, pageSize: 500,
      }, 'interactive').catch(error => {
        if (error instanceof BluesalesError) throw new BadGatewayException('Ошибка запроса к BlueSales');
        throw error;
      });
      if (!Array.isArray(page?.orders) || !Number.isSafeInteger(page.notReturnedCount)
        || page.notReturnedCount < 0 || page.notReturnedCount >= remaining
        || (page.notReturnedCount && !page.orders.length)) {
        throw new BadGatewayException('Неполный ответ BlueSales');
      }
      for (const order of page.orders) {
        if (!Number.isSafeInteger(order?.id) || order.id <= 0 || order.customer?.id !== customerId) {
          throw new BadGatewayException('BlueSales не подтвердил принадлежность заказа клиенту');
        }
        const time = parseBluesalesDate(order.date)?.getTime() ?? -Infinity;
        if (time > latestTime || (time === latestTime && order.id > latestId)) {
          latestTime = time;
          latestId = order.id;
        }
      }
      if (!page.notReturnedCount) break;
      offset += page.orders.length;
      remaining = page.notReturnedCount;
    }
    if (!latestId) throw new NotFoundException('У клиента нет заказов BlueSales');
    return { bsOrderId: latestId };
  }
}
