import {
  BadGatewayException, BadRequestException, ConflictException, Injectable, Logger,
  NotFoundException, ServiceUnavailableException,
} from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { isEmail, isPhoneNumber } from 'class-validator';
import { OrderPaymentLink, PaymentAttempt, PaymentAttemptStatus, Prisma } from '@prisma/client';
import { randomInt, randomUUID } from 'node:crypto';
import { BluesalesSyncService } from '../bluesales/bluesales-sync.service';
import { PrismaService } from '../prisma/prisma.service';
import { LeadPaymentsService, paymentLine } from './lead-payments.service';
import { YooKassaError, YooKassaInvoice, YooKassaPayment, YooKassaService } from './yookassa.service';

const LINK_KINDS = { pre: 'PREPAYMENT', end: 'BALANCE', full: 'FULL' } as const;
const LABELS = { PREPAYMENT: 'Предоплата', BALANCE: 'Остаток оплаты', FULL: 'Полная оплата' };
const THREE_HOURS = 3 * 60 * 60_000;
const MAX_AMOUNT_KOPECKS = 70_000_000;
const RECEIPT_ITEM_NAME = 'Картина на металле';
const DEFAULT_RECEIPT_EMAIL = 'leads@stick-art.ru';
const VAT_5_PERCENT = 7; // YooKassa vat_code for a 5% rate.
const rubles = new Intl.NumberFormat('ru-RU', {
  style: 'currency', currency: 'RUB', minimumFractionDigits: 0, maximumFractionDigits: 2,
});
// YooKassa keeps idempotence keys for 24 hours. Stop retries before that window closes.
const CREATION_RETRY_MS = 23 * 60 * 60_000;
const LEASE_MS = 30_000;
const POLLED_STATUSES: PaymentAttemptStatus[] = ['PENDING', 'WAITING_FOR_CAPTURE'];
const OPEN_STATUSES: PaymentAttemptStatus[] = ['CREATING', ...POLLED_STATUSES];
const PROVIDER_STATUSES = {
  pending: 'PENDING',
  waiting_for_capture: 'WAITING_FOR_CAPTURE',
  succeeded: 'SUCCEEDED',
  canceled: 'CANCELED',
} as const;
const LATEST_ATTEMPT = { attemptNumber: 'desc' } satisfies Prisma.PaymentAttemptOrderByWithRelationInput;
const PAYMENT_SUMMARY = {
  kind: true, amountKopecks: true, createdAt: true,
  attempts: { orderBy: LATEST_ATTEMPT, take: 1, select: { status: true, paidAt: true } },
} satisfies Prisma.OrderPaymentLinkSelect;

function paymentSummary(link: Prisma.OrderPaymentLinkGetPayload<{ select: typeof PAYMENT_SUMMARY }>) {
  return {
    kind: link.kind, amountKopecks: link.amountKopecks, createdAt: link.createdAt,
    status: link.attempts[0]?.status ?? 'READY' as const, paidAt: link.attempts[0]?.paidAt ?? null,
  };
}

function receiptCustomer(contact?: string) {
  const value = contact?.trim();
  if (!value) return { email: DEFAULT_RECEIPT_EMAIL };
  if (isEmail(value)) return { email: value };

  const compact = value.replace(/[\s()-]/g, '');
  const phone = /^\d{10}$/.test(compact) ? '7' + compact
    : /^8\d{10}$/.test(compact) ? '7' + compact.slice(1)
    : compact.replace(/^\+/, '');
  if (!/^(?:\+?7\d{10}|8\d{10}|\d{10}|\+[1-689]\d{7,14})$/.test(compact) ||
      !isPhoneNumber('+' + phone)) {
    throw new BadRequestException('Введите корректный email или телефон с кодом страны');
  }
  return { phone };
}

function parseKopecks(amount?: string): number {
  const parsed = /^(\d{1,6})(?:[.,](\d{1,2}))?$/.exec(amount ?? '');
  const kopecks = parsed ? Number(parsed[1]) * 100 + Number((parsed[2] ?? '').padEnd(2, '0')) : 0;
  if (kopecks < 100 || kopecks > MAX_AMOUNT_KOPECKS) {
    throw new BadRequestException('Введите сумму от 1 до 700 000 ₽, до двух знаков после запятой');
  }
  return kopecks;
}

function paymentPageUrl(token: string, returned: boolean): string {
  const domain = process.env.APP_DOMAIN?.trim() || 'metallity-crm.ru';
  const protocol = (process.env.APP_PROTOCOL?.trim() || 'https').replace(/:$/, '');
  try {
    const url = new URL('/payments', `${protocol}://${domain}`);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error();
    if (returned) url.searchParams.set('returned', '1');
    url.hash = token;
    return url.href;
  } catch {
    throw new ServiceUnavailableException('Адрес страницы оплаты ещё не настроен');
  }
}

function publicDetails(link: OrderPaymentLink, status: PaymentAttemptStatus | 'READY') {
  return {
    orderNumber: link.yooKassaOrderNumber?.toString() ?? link.bsOrderNumber,
    kind: link.kind,
    amountKopecks: link.amountKopecks,
    status,
  };
}

function confirmationUrl(value?: string): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);
  private polling = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly yooKassa: YooKassaService,
    private readonly leadPayments: LeadPaymentsService,
    private readonly bluesales: BluesalesSyncService,
  ) {}

  private async paymentReference(kind: string, leadId: string, amount: string) {
    const bsCustomerId = Number(leadId);
    if (!/^[1-9]\d{0,9}$/.test(leadId) || bsCustomerId > 2147483647 ||
        !Object.prototype.hasOwnProperty.call(LINK_KINDS, kind)) {
      throw new BadRequestException('Ссылка на оплату недействительна');
    }
    const reference = {
      bsCustomerId, kind: LINK_KINDS[kind as keyof typeof LINK_KINDS], amountKopecks: parseKopecks(amount),
    };
    const lead = await this.prisma.lead.findUnique({ where: { bsCustomerId }, select: { id: true } });
    if (!lead) {
      const importedId = await this.bluesales.importLeadById(bsCustomerId).catch(error => {
        this.logger.warn(`Не удалось загрузить клиента BlueSales #${bsCustomerId}: ${error?.constructor?.name}`);
        throw new ServiceUnavailableException('Не удалось проверить данные клиента. Попробуйте обновить страницу позже');
      });
      if (importedId === null) throw new NotFoundException('Клиент не найден. Проверьте ссылку у менеджера');
    }
    this.yooKassa.receiptSettings(reference.kind);
    return reference;
  }

  async open(kind: string, leadId: string, amount: string) {
    const reference = await this.paymentReference(kind, leadId, amount);
    // Each visit owns a token. Checkout reuses it after the customer chooses a receipt address.
    const link = await this.withOrderNumberRetry(() => this.prisma.orderPaymentLink.create({
      data: { ...reference, yooKassaOrderNumber: randomInt(10_000_000, 100_000_000) },
    }));
    return { ...publicDetails(link, 'READY'), token: link.token };
  }

  // Unlike the public visit route, a retried agent request must resolve to the
  // same checkout page, even after the first payment has succeeded.
  async createMcpLink(customerId: number, kind: string, amount: number,
    operation: { key: string; userId: number; fingerprint: string }) {
    const reference = await this.paymentReference(kind, String(customerId), String(amount));
    const { key } = operation;
    return this.withOrderNumberRetry(() => this.prisma.$transaction(async tx => {
      const { count } = await tx.mcpCreation.createMany({ data: [operation], skipDuplicates: true });
      let linkId: number;
      if (count) {
        const link = await tx.orderPaymentLink.create({
          data: { ...reference, yooKassaOrderNumber: randomInt(10_000_000, 100_000_000) },
          select: { id: true },
        });
        linkId = link.id;
        await tx.mcpCreation.update({ where: { key }, data: { resultId: linkId } });
      } else {
        const existing = await tx.mcpCreation.findUniqueOrThrow({ where: { key } });
        if (!existing.resultId || existing.fingerprint !== operation.fingerprint) {
          throw new ConflictException('Этот requestId уже использован для другого платежа.');
        }
        linkId = existing.resultId;
      }
      const link = await tx.orderPaymentLink.findUniqueOrThrow({
        where: { id: linkId, ...reference },
        select: { ...PAYMENT_SUMMARY, token: true, yooKassaOrderNumber: true },
      });
      if (!link.yooKassaOrderNumber) throw new ConflictException('Нет номера платежа.');
      return {
        ...paymentSummary(link), orderNumber: String(link.yooKassaOrderNumber),
        paymentUrl: paymentPageUrl(link.token, false), created: count === 1,
      };
    }));
  }

  async details(token: string) {
    const link = await this.prisma.orderPaymentLink.findUnique({
      where: { token },
      include: { attempts: { orderBy: LATEST_ATTEMPT, take: 1, select: { status: true } } },
    });
    if (!link) throw new NotFoundException('Ссылка на оплату недействительна');
    return publicDetails(link, link.attempts[0]?.status ?? 'READY');
  }

  private orderNumber(input: string) {
    if (!/^[1-9]\d{7}$/.test(input)) throw new BadRequestException('Введите восьмизначный номер заказа');
    return Number(input);
  }

  async findOrder(number: string) {
    const clientFields = { fullName: true, name: true, bsCustomerId: true } as const;
    const link = await this.prisma.orderPaymentLink.findUnique({
      where: { yooKassaOrderNumber: this.orderNumber(number) },
      select: {
        ...PAYMENT_SUMMARY, bsOrderId: true, bsCustomerId: true,
        lead: { select: clientFields },
      },
    });
    if (!link) throw new NotFoundException('Заказ ЮКассы не найден');
    // У старых ссылок получатель определялся по заказу BlueSales.
    const legacy = !link.lead && link.bsOrderId ? await this.prisma.bluesalesOrderInfo.findUnique({
      where: { bsOrderId: link.bsOrderId },
      select: { bsCustomerId: true, order: { select: { lead: { select: clientFields } } } },
    }) : null;
    const client = link.lead ?? legacy?.order.lead;
    return {
      ...paymentSummary(link), orderNumber: number,
      clientName: client?.fullName || client?.name || null,
      bsCustomerId: link.bsCustomerId ?? client?.bsCustomerId ?? legacy?.bsCustomerId ?? null,
    };
  }

  async findCustomerOrders(id: string) {
    const bsCustomerId = Number(id);
    if (!/^[1-9]\d{0,9}$/.test(id) || bsCustomerId > 2_147_483_647) {
      throw new BadRequestException('Введите корректный ID клиента BlueSales');
    }

    const [client, legacyOrders] = await Promise.all([
      this.prisma.lead.findUnique({ where: { bsCustomerId }, select: { fullName: true, name: true } }),
      this.prisma.bluesalesOrderInfo.findMany({
        where: { OR: [
          { bsCustomerId },
          { bsCustomerId: null, order: { lead: { bsCustomerId } } },
        ] },
        select: { bsOrderId: true },
      }),
    ]);
    const links = await this.prisma.orderPaymentLink.findMany({
      where: { OR: [
        { bsCustomerId },
        { bsCustomerId: null, bsOrderId: { in: legacyOrders.map(order => order.bsOrderId) } },
      ] },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { ...PAYMENT_SUMMARY, id: true, yooKassaOrderNumber: true, bsOrderNumber: true },
    });

    return links.map(link => ({
      ...paymentSummary(link),
      id: link.id,
      orderNumber: link.yooKassaOrderNumber?.toString() ?? null,
      bsOrderNumber: link.bsOrderNumber,
      clientName: client?.fullName || client?.name || null,
      bsCustomerId,
    }));
  }

  async refreshOrder(number: string, expectedCustomerId?: number) {
    if (expectedCustomerId !== undefined && (await this.findOrder(number)).bsCustomerId !== expectedCustomerId) {
      throw new NotFoundException('Платёж клиента не найден');
    }
    const attempt = await this.prisma.paymentAttempt.findFirst({
      where: { link: { yooKassaOrderNumber: this.orderNumber(number) } }, orderBy: LATEST_ATTEMPT,
    });
    // Ручная проверка не создаёт платёж и не повторяет checkout.
    const checked = !!attempt && POLLED_STATUSES.includes(attempt.status);
    if (checked) {
      try {
        await this.checkProviderStatus(attempt);
      } catch {
        throw new BadGatewayException('Не удалось подтвердить статус в ЮКассе. Попробуйте позже.');
      }
    }
    return { order: await this.findOrder(number), checked };
  }

  async checkout(token: string, contact?: string) {
    const customer = receiptCustomer(contact);
    const attempt = await this.withOrderNumberRetry(() => this.prepareAttempt(token, customer));
    if (attempt.status === 'CREATING') await this.createProviderPayment(attempt);

    const current = await this.prisma.paymentAttempt.findUniqueOrThrow({ where: { id: attempt.id } });
    return {
      status: current.status,
      confirmationUrl: current.status === 'PENDING' && (!current.expiresAt || current.expiresAt > new Date())
        ? current.confirmationUrl : null,
    };
  }

  private async prepareAttempt(token: string, customer: ReturnType<typeof receiptCustomer>) {
    return this.prisma.$transaction(async tx => {
      const [link] = await tx.$queryRaw<OrderPaymentLink[]>`
        SELECT * FROM "OrderPaymentLink" WHERE "token" = ${token}::uuid FOR UPDATE
      `;
      if (!link) throw new NotFoundException('Ссылка на оплату недействительна');
      const latest = await tx.paymentAttempt.findFirst({ where: { linkId: link.id }, orderBy: LATEST_ATTEMPT });
      if (latest && latest.status !== 'CANCELED' && latest.status !== 'REJECTED') {
        return latest;
      }

      const settings = this.yooKassa.receiptSettings(link.kind);
      if (link.yooKassaOrderNumber === null) {
        link.yooKassaOrderNumber = randomInt(10_000_000, 100_000_000);
        await tx.orderPaymentLink.update({
          where: { id: link.id }, data: { yooKassaOrderNumber: link.yooKassaOrderNumber },
        });
      }
      const id = randomUUID();
      const amount = { value: (link.amountKopecks / 100).toFixed(2), currency: 'RUB' };
      const isLead = link.bsCustomerId !== null;
      const sbp = link.kind !== 'PREPAYMENT';
      const invoice = isLead && (!sbp || Boolean(this.yooKassa.sbpShopId));
      const shopId = invoice && sbp ? this.yooKassa.sbpShopId : this.yooKassa.shopId;
      const expiresAt = isLead ? new Date(Date.now() + THREE_HOURS) : null;
      const description = `${LABELS[link.kind]} заказа №${link.yooKassaOrderNumber}`;
      const metadata = {
        payment_attempt: id,
        order_id: String(link.yooKassaOrderNumber),
        ...(isLead ? { bs_customer_id: String(link.bsCustomerId), kind: link.kind } : { bs_order_id: String(link.bsOrderId) }),
      };
      const payment = {
        amount, capture: true, description, metadata,
        receipt: {
          customer,
          items: [{
            description: RECEIPT_ITEM_NAME, amount, quantity: 1, measure: 'piece',
            vat_code: VAT_5_PERCENT, payment_subject: 'commodity', payment_mode: settings.mode,
          }],
        },
      };
      const requestBody = invoice ? {
        payment_data: payment, metadata, description,
        cart: [{ description: RECEIPT_ITEM_NAME, price: amount, quantity: 1 }],
        delivery_method_data: { type: 'self' }, expires_at: expiresAt!.toISOString(),
      } : {
        ...payment,
        confirmation: { type: 'redirect', return_url: paymentPageUrl(link.token, true) },
        ...(sbp ? { payment_method_data: { type: 'sbp' } } : {}),
      };
      return tx.paymentAttempt.create({
        data: {
          id, linkId: link.id, attemptNumber: (latest?.attemptNumber ?? 0) + 1,
          amountKopecks: link.amountKopecks, shopId, requestBody, expiresAt, nextCheckAt: new Date(),
        },
      });
    });
  }

  private async withOrderNumberRetry<T>(reserve: () => Promise<T>): Promise<T> {
    for (let retry = 0; ; retry++) {
      try {
        return await reserve();
      } catch (error) {
        // A number collision rolls back the transaction before we contact YooKassa.
        if (retry >= 5 || !(error instanceof Prisma.PrismaClientKnownRequestError) ||
            error.code !== 'P2002' || !Array.isArray(error.meta?.target) ||
            !error.meta.target.includes('yooKassaOrderNumber')) throw error;
      }
    }
  }

  private async createProviderPayment(attempt: PaymentAttempt) {
    const now = new Date();
    if (now.getTime() - attempt.createdAt.getTime() >= CREATION_RETRY_MS) return;
    if (!attempt.requestBody || !this.yooKassa.configured || !this.yooKassa.shopIds.includes(attempt.shopId)) {
      throw new ServiceUnavailableException('Не удалось продолжить оплату. Обратитесь к менеджеру');
    }

    const lease = await this.prisma.paymentAttempt.updateMany({
      where: { id: attempt.id, status: 'CREATING', nextCheckAt: { lte: now } },
      data: { nextCheckAt: new Date(now.getTime() + LEASE_MS) },
    });
    if (!lease.count) return;

    try {
      const body = attempt.requestBody;
      const invoice = typeof body === 'object' && 'payment_data' in body;
      if (invoice) {
        const metadata = body.metadata as Prisma.JsonObject;
        if (metadata.kind !== 'PREPAYMENT') await this.yooKassa.checkSbpShop(attempt.shopId);
      }
      const result = await this.yooKassa.create(attempt.shopId, attempt.id, body, invoice);
      if (invoice) await this.saveInvoice(attempt, result);
      else await this.saveStatus(attempt, result);
    } catch (error) {
      if (!(error instanceof YooKassaError)) throw error;
      if (error.rejected) {
        await this.prisma.paymentAttempt.updateMany({
          where: { id: attempt.id, status: 'CREATING' },
          data: { status: 'REJECTED', requestBody: Prisma.DbNull, nextCheckAt: null },
        });
      }
      this.logger.warn(`Платёж ${attempt.id}: ${error.message}`);
      throw new BadGatewayException(error.rejected
        ? 'ЮKassa отклонила создание платежа. Обратитесь к менеджеру'
        : 'ЮKassa пока не подтвердила создание платежа. Попробуйте чуть позже');
    }
  }

  private async saveInvoice(attempt: PaymentAttempt, invoice: YooKassaInvoice) {
    if (typeof invoice.id !== 'string' || !invoice.id || (attempt.invoiceId && attempt.invoiceId !== invoice.id) ||
        invoice.metadata?.payment_attempt !== attempt.id) throw new YooKassaError();
    if (invoice.status === 'succeeded') {
      const paymentId = invoice.payment_details?.id;
      if (!paymentId) throw new YooKassaError();
      const payment = await this.yooKassa.get(attempt.shopId, paymentId);
      if (payment.id !== paymentId || payment.invoice_details?.id !== invoice.id ||
          payment.status !== 'succeeded') throw new YooKassaError();
      await this.saveStatus({ ...attempt, invoiceId: invoice.id }, payment);
      return;
    }
    if (invoice.status !== 'pending' && invoice.status !== 'canceled') throw new YooKassaError();
    const pending = invoice.status === 'pending';
    const url = confirmationUrl(invoice.delivery_method?.url);
    if (pending && !url) throw new YooKassaError();
    await this.prisma.paymentAttempt.updateMany({
      where: { id: attempt.id, status: { in: ['CREATING', 'PENDING'] } },
      data: {
        invoiceId: invoice.id, status: pending ? 'PENDING' : 'CANCELED',
        confirmationUrl: pending ? url : null, requestBody: Prisma.DbNull,
        nextCheckAt: pending ? new Date(Date.now() + this.pollDelay(attempt.createdAt)) : null,
      },
    });
  }

  private async saveStatus(attempt: PaymentAttempt, payment: YooKassaPayment) {
    const status = PROVIDER_STATUSES[payment.status as keyof typeof PROVIDER_STATUSES];
    if (!Object.prototype.hasOwnProperty.call(PROVIDER_STATUSES, payment.status) ||
        payment.metadata?.payment_attempt !== attempt.id ||
        (attempt.yooKassaId && attempt.yooKassaId !== payment.id) ||
        typeof payment.id !== 'string' || !payment.id || payment.amount?.currency !== 'RUB' ||
        payment.amount.value !== (attempt.amountKopecks / 100).toFixed(2)) {
      throw new YooKassaError();
    }
    const active = status === 'PENDING' || status === 'WAITING_FOR_CAPTURE';
    const url = confirmationUrl(payment.confirmation?.confirmation_url);
    const update = {
      where: {
        id: attempt.id,
        status: { in: status === 'PENDING' ? ['CREATING', 'PENDING'] : OPEN_STATUSES },
      },
      data: {
        status,
        yooKassaId: payment.id,
        invoiceId: attempt.invoiceId,
        ...(url ? { confirmationUrl: url } : {}),
        requestBody: Prisma.DbNull,
        nextCheckAt: active ? new Date(Date.now() + this.pollDelay(attempt.createdAt)) : null,
      },
    } satisfies Prisma.PaymentAttemptUpdateManyArgs;
    if (status !== 'SUCCEEDED') {
      await this.prisma.paymentAttempt.updateMany(update);
      return;
    }

    // Commit the ledger entry and the outbox marker with the successful transition.
    const paidAt = payment.captured_at ? new Date(payment.captured_at) : new Date();
    if (!Number.isFinite(paidAt.getTime())) throw new YooKassaError();
    await this.prisma.$transaction(async tx => {
      const { count } = await tx.paymentAttempt.updateMany({ ...update, data: { ...update.data, paidAt } });
      if (!count) return;
      const link = await tx.orderPaymentLink.findUniqueOrThrow({ where: { id: attempt.linkId } });
      if (link.bsCustomerId !== null) {
        const orderNumber = link.yooKassaOrderNumber?.toString() ?? payment.id;
        await this.leadPayments.record(tx, link.bsCustomerId, paymentLine(attempt.amountKopecks, paidAt, orderNumber));
        return;
      }
      if (!link.bsOrderId) return;
      const info = await tx.bluesalesOrderInfo.findUnique({
        where: { bsOrderId: link.bsOrderId },
        select: { orderId: true },
      });
      if (!info) return;
      const label = link.kind === 'PREPAYMENT' ? 'Получена предоплата' : 'Получен остаток оплаты';
      await tx.orderEvent.create({
        data: {
          orderId: info.orderId,
          field: 'paymentSucceeded',
          oldValue: null,
          newValue: `${label} ${rubles.format(attempt.amountKopecks / 100)}`,
          meta: { source: 'yookassa', paymentId: payment.id },
        },
      });
    });
  }

  private pollDelay(createdAt: Date) {
    const minutes = (Date.now() - createdAt.getTime()) / 60_000;
    if (minutes < 2) return 10_000;
    if (minutes < 30) return 30_000;
    return 5 * 60_000;
  }

  @Interval(10_000)
  async pollPayments() {
    if (this.polling || !this.yooKassa.configured) return;
    this.polling = true;
    try {
      const now = new Date();
      await this.prisma.paymentAttempt.updateMany({
        where: {
          status: 'CREATING',
          createdAt: { lte: new Date(now.getTime() - CREATION_RETRY_MS) },
          nextCheckAt: { lte: now },
        },
        data: { status: 'REVIEW_REQUIRED', requestBody: Prisma.DbNull, nextCheckAt: null },
      });
      const attempts = await this.prisma.paymentAttempt.findMany({
        where: {
          status: { in: OPEN_STATUSES }, shopId: { in: this.yooKassa.shopIds },
          nextCheckAt: { lte: now },
        },
        orderBy: { nextCheckAt: 'asc' },
        take: 20,
      });
      await Promise.all(attempts.map(attempt => this.pollAttempt(attempt, now)));
    } catch (error) {
      this.logger.warn(`Не удалось обновить статусы платежей: ${error instanceof Error ? error.name : 'ошибка'}`);
    } finally {
      this.polling = false;
    }
  }

  private async pollAttempt(attempt: PaymentAttempt, now: Date) {
    if (attempt.status === 'CREATING') {
      await this.createProviderPayment(attempt).catch(() => this.logger.warn(`Ожидание создания платежа ${attempt.id}`));
      return;
    }
    const lease = await this.prisma.paymentAttempt.updateMany({
      where: { id: attempt.id, status: { in: POLLED_STATUSES }, nextCheckAt: attempt.nextCheckAt },
      data: { nextCheckAt: new Date(now.getTime() + Math.max(LEASE_MS, this.pollDelay(attempt.createdAt))) },
    });
    if (!lease.count) return;
    try {
      await this.checkProviderStatus(attempt);
    } catch (error) {
      const message = error instanceof YooKassaError ? error.message : 'не удалось сохранить статус';
      this.logger.warn(`Платёж ${attempt.id}: ${message}`);
    }
  }

  private async checkProviderStatus(attempt: PaymentAttempt) {
    if (attempt.invoiceId) {
      await this.saveInvoice(attempt, await this.yooKassa.getInvoice(attempt.shopId, attempt.invoiceId));
    } else if (attempt.yooKassaId) {
      await this.saveStatus(attempt, await this.yooKassa.get(attempt.shopId, attempt.yooKassaId));
    } else {
      throw new YooKassaError();
    }
  }
}
