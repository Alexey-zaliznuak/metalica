import type { BluesalesApiService, BsCustomer, BsOrder, BsTag } from '../bluesales/bluesales-api.service';
import type { BluesalesSyncService } from '../bluesales/bluesales-sync.service';
import { socialId } from '../bluesales/social-ids';
import type { PaymentsService } from '../payments/payments.service';
import type { PrismaService } from '../prisma/prisma.service';
import { McpBluesales } from './bluesales';
import { editCart, readCart } from './cart';
import { catalogUnavailable, GoodsPage, liveProducts } from './catalog';
import { McpProblem, validId, verifyFields } from './helpers';
import type { McpActor } from './mcp-key';
import { McpPayments } from './payments';
import { historicalProducts, listReference } from './reference';
import type { CartChange, CustomerInput, Identity, OrderInput, OrderPatch, Page, Reference } from './tools';

function requireFields(fields: object) {
  if (!Object.keys(fields).length) throw new McpProblem('INVALID_INPUT', 'Нет полей для изменения.');
}

export class McpSession extends McpBluesales {
  readonly payments: McpPayments;

  constructor(db: PrismaService, api: BluesalesApiService, sync: BluesalesSyncService,
    actor: McpActor, checkKey: () => Promise<void>, payments: PaymentsService) {
    super(db, api, sync, actor, checkKey);
    this.payments = new McpPayments(payments, actor.userId);
  }

  reference(kind: Reference, query: string | undefined, page: Page) {
    return listReference(this.db, kind, query, page);
  }

  private catalogPage = (params: object) => this.send<GoodsPage>('goods.get', params);

  async products(input: Page & { source: 'auto' | 'history' | 'bluesales'; query?: string }) {
    if (input.source === 'history') return historicalProducts(this.db, input);
    try {
      return await liveProducts(this.catalogPage, input);
    } catch (error) {
      if (input.source !== 'auto' || !catalogUnavailable(error)) throw error;
      return historicalProducts(this.db, input);
    }
  }

  async createCustomer(identity: Identity, fields: CustomerInput) {
    const existing = await this.resolve(identity);
    if (existing) return { customer: existing, created: false };
    return this.addCustomer(identity, fields);
  }

  private async addCustomer({ channel, userId }: Identity, fields: CustomerInput) {
    const data = { ...fields, [channel]: { id: userId } };
    const result = await this.createOnce('customer:' + channel + ':' + userId, 'customers.add', data);
    const customer = await this.getCustomer(result.id);
    if (socialId(customer[channel]?.id) !== userId) {
      throw new McpProblem('MISMATCH', 'Клиент создан, но BlueSales не подтвердил привязку. Не создавайте ещё одного.',
        { customerId: result.id });
    }
    await this.sync.upsertLead(customer);
    return { customer, created: result.created };
  }

  async updateCustomer(id: number, fields: Partial<CustomerInput>) {
    requireFields(fields);
    await this.getCustomer(id);
    const customer = await this.writeCustomer(id, fields);
    verifyFields(customer, fields);
    return customer;
  }

  private async writeCustomer(id: number, patch: object) {
    await this.send('customers.update', { id, ...patch });
    const updated = await this.getCustomer(id);
    await this.sync.upsertLead(updated);
    return updated;
  }

  private async lookupTag(name: string) {
    const rows = await this.db.bluesalesTag.findMany({ where: { name: { equals: name, mode: 'insensitive' } }, take: 2 });
    if (rows.length > 1) throw new McpProblem('AMBIGUOUS', 'Несколько одноимённых тегов: ' + name);
    if (!rows.length) return null;
    const id = Number(rows[0].bsTagId);
    if (!validId(id)) throw new McpProblem('INVALID_TAG', 'Некорректный ID тега.');
    return { id, name: rows[0].name };
  }

  async createTag(name: string) {
    const tag = await this.lookupTag(name);
    if (tag) return { created: false, tag };
    const result = await this.send<BsTag>('tags.add', { name, addToBeginning: false });
    if (!validId(result?.id)) throw new McpProblem('UNKNOWN_RESULT', 'BlueSales не вернул ID тега. Проверьте справочник перед повтором.');
    await this.db.bluesalesTag.upsert({ where: { bsTagId: String(result.id) },
      create: { bsTagId: String(result.id), name }, update: { name } });
    return { created: true, tag: { name, id: result.id } };
  }

  async tags(id: number, add: string[], remove: string[]) {
    if (!add.length && !remove.length) throw new McpProblem('INVALID_INPUT', 'Укажите add или remove.');
    const resolveNames = async (names: string[]) => Promise.all(names.map(async name => {
      const tag = await this.lookupTag(name);
      if (!tag) throw new McpProblem('NOT_FOUND', 'Тег не найден: ' + name);
      return tag.id;
    }));
    const added = await resolveNames(add);
    const removed = await resolveNames(remove);
    if (added.some(i => removed.includes(i))) throw new McpProblem('INVALID_INPUT', 'Один тег указан и в add, и в remove.');
    const before = await this.getCustomer(id);
    const current = tagIds(before);
    const next = new Set([...current.filter(i => !removed.includes(i)), ...added]);
    const same = (ids: number[]) => ids.length === next.size && ids.every(i => next.has(i));
    if (same(current)) return { changed: false, customer: before };
    const customer = await this.writeCustomer(id, { tags: [...next].map(id => ({ id })) });
    if (!same(tagIds(customer))) throw new McpProblem('NOT_CONFIRMED', 'BlueSales не подтвердил новый набор тегов.');
    return { changed: true, customer };
  }

  async deleteCustomer(id: number, confirmation: string) {
    if (!this.actor.allowDelete || confirmation !== 'DELETE CUSTOMER ' + id) {
      throw new McpProblem('FORBIDDEN', 'Нет разрешения или подтверждения удаления.');
    }
    await this.getCustomer(id);
    const page = await this.orders({ customerId: id }, 0, 1);
    if (page.orders.length || await this.db.bluesalesOrderInfo.count({ where: { bsCustomerId: id } })) {
      throw new McpProblem('CONFLICT', 'Нельзя удалять клиента с заказами.');
    }
    await this.send('customers.delete', id);
    if (await this.customerById(id)) throw new McpProblem('NOT_CONFIRMED', 'Клиент всё ещё есть в BlueSales.');
    // Preserve local history and payment links but unlink the removed external identity.
    await this.db.$transaction([
      this.db.lead.updateMany({ where: { bsCustomerId: id }, data: { bsCustomerId: null } }),
      this.db.mcpCreation.deleteMany({ where: { key: { startsWith: 'customer:' }, resultId: id } }),
    ]);
    return { customerId: id, deleted: true };
  }

  async ensure(identity: Identity, fields: OrderInput, newCustomer?: CustomerInput) {
    let customer = await this.resolve(identity);
    let customerCreated = false;
    if (!customer) {
      if (!newCustomer) throw new McpProblem('NOT_FOUND', 'Клиент не найден. Укажите newCustomer для создания.');
      const result = await this.addCustomer(identity, newCustomer);
      customer = result.customer;
      customerCreated = result.created;
    }
    const customerId = customer.id!;
    const last = await this.latest(customerId);
    if (last) return { customerId, customerCreated, created: false, order: last };
    return { customerId, customerCreated, ...await this.addOrder(customerId, 'first:' + customerId, fields) };
  }

  async createOrder(customerId: number, requestId: string, fields: OrderInput) {
    await this.getCustomer(customerId);
    return this.addOrder(customerId, 'order:' + customerId + ':' + requestId, fields);
  }

  private async addOrder(customerId: number, key: string, fields: OrderInput) {
    const result = await this.createOnce(key, 'orders.add', { customer: { id: customerId }, ...fields });
    const order = await this.getOrder(result.id);
    if (order.customer?.id !== customerId) throw new McpProblem('MISMATCH', 'Заказ не привязан к нужному клиенту.');
    await this.saveOrder(order);
    if (result.created) verifyFields(order, fields);
    return { order, created: result.created };
  }

  private async writeOrder(before: BsOrder, patch: Record<string, unknown>) {
    if (!validId(before.customer?.id)) throw new McpProblem('MISMATCH', 'Не определён клиент заказа.');
    await this.send('orders.updateMany', { ids: [before.id], ...patch });
    const order = await this.getOrder(before.id);
    if (before.customer.id !== order.customer?.id) throw new McpProblem('MISMATCH', 'Изменился клиент заказа.');
    await this.saveOrder(order);
    verifyFields(order, patch);
    return order;
  }

  async updateOrder(id: number, fields: OrderPatch) {
    requireFields(fields);
    const before = await this.getOrder(id);
    if (fields.internalComments !== undefined && typeof before.internalComments === 'string') {
      const marker = before.internalComments.match(/^Metavista: MV-\d{6}\s*$/m)?.[0].trim();
      if (marker && !fields.internalComments.split('\n').some(line => line.trim() === marker)) {
        throw new McpProblem('CONFLICT', 'Сохраните служебную строку Metavista в комментарии.');
      }
    }
    return this.writeOrder(before, fields);
  }

  async status(id: number, statusId: number, expected?: number) {
    const before = await this.getOrder(id);
    if (expected !== undefined && before.orderStatus?.id !== expected) {
      throw new McpProblem('CONFLICT', 'Статус изменился. Перечитайте заказ.');
    }
    const pending = await this.db.orderStatusChange.count({ where: {
      order: { bluesalesInfo: { bsOrderId: id } }, state: { in: ['PENDING', 'PROCESSING', 'RETRY'] },
    } });
    if (pending) throw new McpProblem('CONFLICT', 'CRM уже меняет статус этого заказа. Дождитесь синхронизации.');
    if (before.orderStatus?.id === statusId) return before;
    return this.writeOrder(before, { orderStatus: { id: statusId } });
  }

  async amount(id: number, amount: number, expected?: number) {
    const before = await this.getOrder(id);
    if (expected !== undefined && before.totalSumMinusDiscount !== expected) {
      throw new McpProblem('CONFLICT', 'Сумма изменилась. Перечитайте заказ.');
    }
    if (before.totalSumMinusDiscount === amount) return before;
    return this.writeOrder(before, { totalSumMinusDiscount: amount });
  }

  async cart(id: number) {
    return readCart(await this.getOrder(id));
  }

  async addProduct(input: { orderId: number; version: string; productId: number; quantity: number; size?: string; price?: number }) {
    const { orderId, version, productId, quantity, size } = input;
    let price = input.price;
    if (price === undefined) {
      const { items, hasMore } = await liveProducts(this.catalogPage, { productId, offset: 0, limit: 500 })
        .catch(error => {
          if (!catalogUnavailable(error)) throw error;
          throw new McpProblem('PRICE_REQUIRED', 'Каталог BlueSales недоступен. Уточните цену за единицу и передайте price.');
        });
      if (hasMore) throw new McpProblem('INCOMPLETE_RESPONSE', 'Не удалось однозначно определить цену товара.');
      if (!items.length) throw new McpProblem('NOT_FOUND', 'Товар не найден в BlueSales.');
      const matching = size ? items.filter(p => !p.size || p.size === size) : items;
      if (matching.length !== 1 || (!size && matching[0].size)) {
        throw new McpProblem('AMBIGUOUS', 'Уточните вариант товара и размер size.');
      }
      if (matching[0].price === null) throw new McpProblem('PRICE_REQUIRED', 'У товара нет цены. Уточните её и передайте price.');
      price = matching[0].price;
    }
    return this.changeCart(orderId, version, {
      action: 'add', position: { goods: { id: productId }, price, quantity, size },
    });
  }

  async changeCart(id: number, version: string, change: CartChange) {
    const before = await this.getOrder(id);
    const goodsPositions = editCart(before, version, change);
    return readCart(await this.writeOrder(before, { goodsPositions }));
  }
}

function tagIds(customer: BsCustomer) {
  const tags = customer.tags === null ? [] : customer.tags;
  if (!Array.isArray(tags) || tags.some(t => !validId(t?.id))) {
    throw new McpProblem('INCOMPLETE_RESPONSE', 'Нет полного списка тегов. Запись остановлена.');
  }
  return tags.map(t => t.id!);
}
