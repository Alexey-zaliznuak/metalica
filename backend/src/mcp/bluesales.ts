import { UnauthorizedException } from '@nestjs/common';
import { BluesalesApiService, BluesalesAuthError, BluesalesBusyError, BluesalesRejectedError,
  BsCustomer, BsOrder, GetCustomersResponse, GetOrdersResponse } from '../bluesales/bluesales-api.service';
import { BluesalesSyncService } from '../bluesales/bluesales-sync.service';
import { socialChannels, socialId } from '../bluesales/social-ids';
import { PrismaService } from '../prisma/prisma.service';
import { checkPage, fingerprint, McpProblem, newer, summary, validId } from './helpers';
import type { McpActor } from './mcp-key';
import type { Identity, Page } from './tools';

export class McpBluesales {
  constructor(protected readonly db: PrismaService, private readonly api: BluesalesApiService,
    protected readonly sync: BluesalesSyncService, protected readonly actor: McpActor,
    private readonly checkKey: () => Promise<void>) {}

  protected send<T>(method: string, data: unknown) {
    return this.api.send<T>(method, data, {
      priority: 'interactive', label: 'mcp', respectSyncSchedule: false, beforeRequest: this.checkKey,
    });
  }

  // A unique DB reservation survives concurrent calls, crashes and ambiguous HTTP failures.
  protected async createOnce(key: string, method: 'customers.add' | 'orders.add', data: object) {
    const hash = fingerprint(data);
    const reserved = await this.db.mcpCreation.createMany({
      data: [{ key, userId: this.actor.userId, fingerprint: hash }], skipDuplicates: true,
    });
    if (!reserved.count) {
      const row = await this.db.mcpCreation.findUnique({ where: { key } });
      if (row && hash !== row.fingerprint) throw new McpProblem('CONFLICT', 'Для этой операции уже переданы другие данные.');
      if (row?.resultId) return { id: row.resultId, created: false };
      throw new McpProblem('PENDING', 'Создание уже начато или ответ потерян. Повторите поиск, не создавайте дубликат.');
    }
    let result: { id?: number };
    try {
      result = await this.send(method, data);
    } catch (error) {
      if (error instanceof BluesalesRejectedError || error instanceof BluesalesAuthError ||
          error instanceof BluesalesBusyError || error instanceof UnauthorizedException) {
        await this.db.mcpCreation.deleteMany({ where: { key, resultId: null } });
      }
      throw error;
    }
    if (!validId(result?.id)) throw new McpProblem('UNKNOWN_RESULT', 'BlueSales не вернул ID. Проверьте результат поиском.');
    await this.db.mcpCreation.update({ where: { key }, data: { resultId: result.id } });
    return { id: result.id, created: true };
  }

  protected async customerById(id: number) {
    const page = await this.send<GetCustomersResponse>('customers.get', { ids: [id], pageSize: 1, startRowNumber: 0 });
    checkPage(page?.customers, page?.notReturnedCount, 1, page?.count);
    if (page.notReturnedCount || page.customers.some(c => c?.id !== id)) {
      throw new McpProblem('MISMATCH', 'BlueSales вернул другого клиента.');
    }
    return page.customers[0] ?? null;
  }

  async getCustomer(id: number) {
    const customer = await this.customerById(id);
    if (!customer) throw new McpProblem('NOT_FOUND', 'Клиент не найден.');
    return customer;
  }

  protected async resolve({ channel, userId }: Identity) {
    const field = socialChannels.find(c => c.key === channel)!.field;
    const local = await this.db.lead.findMany({
      where: { [field]: userId, bsCustomerId: { not: null } }, select: { bsCustomerId: true }, take: 2,
    });
    if (local.length > 1) throw new McpProblem('AMBIGUOUS', 'Несколько карточек CRM с этим ID.');
    const knownId = local[0]?.bsCustomerId;
    // Some installations do not support maxIds. Use a confirmed mapping when available.
    const page = await this.send<GetCustomersResponse>('customers.get', {
      ...(channel === 'max' && knownId ? { ids: [knownId] } : { [channel + 'Ids']: [userId] }),
      pageSize: 2, startRowNumber: 0,
    });
    checkPage(page?.customers, page?.notReturnedCount, 2, page?.count);
    if (page.customers.some(c => !validId(c?.id) || socialId(c[channel]?.id) !== userId)) {
      throw new McpProblem('MISMATCH', 'BlueSales не подтвердил фильтр по каналу и ID. Создание остановлено.');
    }
    if (page.customers.length > 1 || page.notReturnedCount) {
      throw new McpProblem('AMBIGUOUS', 'Несколько клиентов BlueSales с этим ID.');
    }
    const customer = page.customers[0];
    if (knownId && customer?.id !== knownId) {
      throw new McpProblem('MISMATCH', 'Привязка клиента в CRM и BlueSales различается.');
    }
    return customer ?? null;
  }

  async searchCustomers(query: string, { offset, limit }: Page) {
    const filter = { contains: query, mode: 'insensitive' as const };
    const rows = await this.db.lead.findMany({
      where: { bsCustomerId: { not: null }, OR: [{ fullName: filter }, { email: filter }] },
      select: { bsCustomerId: true, fullName: true, email: true, crmStatus: true },
      orderBy: { id: 'asc' }, skip: offset, take: limit + 1,
    });
    return { items: rows.slice(0, limit), hasMore: rows.length > limit, source: 'crm' };
  }

  protected async orders(filters: { customerId?: number; id?: number; number?: number }, offset: number, limit: number) {
    const { customerId, id, number } = filters;
    const page = await this.send<GetOrdersResponse>('orders.get', {
      dateFrom: null, dateTill: null, orderStatuses: [], customerId: customerId ?? null,
      ids: id ? [id] : null, internalNumbers: number ? [number] : null, startRowNumber: offset, pageSize: limit,
    });
    checkPage(page?.orders, page?.notReturnedCount, limit, page?.count);
    if (page.orders.some(o => !validId(o?.id) || (customerId && o.customer?.id !== customerId) ||
        (id && o.id !== id) || (number && String(o.internalNumber) !== String(number)))) {
      throw new McpProblem('MISMATCH', 'BlueSales не подтвердил фильтр заказов.');
    }
    return page;
  }

  async getOrder(id: number) {
    const page = await this.orders({ id }, 0, 1);
    if (page.notReturnedCount || !page.orders.length) throw new McpProblem('NOT_FOUND', 'Заказ не найден.');
    return page.orders[0];
  }

  async searchOrders(input: Page & { customerId?: number; number?: number }) {
    if (!input.customerId && !input.number) throw new McpProblem('INVALID_INPUT', 'Нужен customerId или number.');
    const result = await this.orders(input, input.offset, input.limit);
    return { orders: result.orders.map(summary), remaining: result.notReturnedCount };
  }

  async find(input: Identity & Page) {
    const customer = await this.resolve(input);
    if (!customer) return { found: false, customer: null, orders: [], remaining: 0 };
    return { found: true, customer, ...await this.searchOrders({
      customerId: customer.id, limit: input.limit, offset: input.offset,
    }) };
  }

  protected async latest(customerId: number) {
    let last: BsOrder | undefined;
    let remaining = Infinity;
    for (let offset = 0; ; ) {
      const page = await this.orders({ customerId }, offset, 500);
      if (page.notReturnedCount >= remaining) throw new McpProblem('INCOMPLETE_RESPONSE', 'Незавершённая выборка заказов.');
      for (const order of page.orders) if (!last || newer(order, last)) last = order;
      remaining = page.notReturnedCount;
      if (!remaining) return last;
      offset += page.orders.length;
    }
  }

  protected async saveOrder(order: BsOrder) {
    if (!validId(order.customer?.id)) throw new McpProblem('MISMATCH', 'У заказа нет клиента BlueSales.');
    const lead = await this.db.lead.findUnique({ where: { bsCustomerId: order.customer.id }, select: { id: true } });
    const leadId = lead?.id ?? await this.sync.upsertLead(await this.getCustomer(order.customer.id));
    if (leadId) await this.sync.upsertOrder(order, leadId, undefined, new Date(), null);
  }
}
