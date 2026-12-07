import {
  BadGatewayException, BadRequestException, ConflictException, Injectable, Logger,
  NotFoundException, ServiceUnavailableException,
} from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { OrderPaymentKind, OrderPaymentLink, PaymentAttempt, PaymentAttemptStatus, Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { YooKassaError, YooKassaPayment, YooKassaService } from './yookassa.service';

const PREPAYMENT_KOPECKS = 50_000;
const MAX_SBP_KOPECKS = 70_000_000;
const RECEIPT_ITEM_NAME = 'Картина на металле';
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

function balanceKopecks(amount?: string): number {
  const parsed = /^(\d{1,6})(?:[.,](\d{1,2}))?$/.exec(amount ?? '');
  const kopecks = parsed ? Number(parsed[1]) * 100 + Number((parsed[2] ?? '').padEnd(2, '0')) : 0;
  if (kopecks < 100 || kopecks > MAX_SBP_KOPECKS) {
    throw new BadRequestException('Введите сумму от 1 до 700 000 ₽, до двух знаков после запятой');
  }
  return kopecks;
}

function paymentPageUrl(token: string, returned = false): string {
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
    orderNumber: link.bsOrderNumber,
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

  constructor(private readonly prisma: PrismaService, private readonly yooKassa: YooKassaService) {}

  private async getOrderReference(orderId: number) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { orderNumber: true, bluesalesInfo: { select: { bsOrderId: true, bsNumber: true } } },
    });
    if (!order) throw new NotFoundException('Заказ не найден');
    if (!order.bluesalesInfo) throw new BadRequestException('Ссылку можно создать для заказа из BlueSales');
    return {
      bsOrderId: order.bluesalesInfo.bsOrderId,
      bsOrderNumber: order.bluesalesInfo.bsNumber?.trim() || order.orderNumber,
    };
  }

  async listLinks(orderId: number) {
    const { bsOrderId } = await this.getOrderReference(orderId);
    const links = await this.prisma.orderPaymentLink.findMany({
      where: { bsOrderId },
      include: { attempts: { orderBy: LATEST_ATTEMPT, take: 1, select: { status: true } } },
    });
    return links.map(({ attempts, ...link }) => publicDetails(link, attempts[0]?.status ?? 'READY'));
  }

  async createLink(orderId: number, kind: OrderPaymentKind, amount?: string) {
    const amountKopecks = kind === 'PREPAYMENT' ? PREPAYMENT_KOPECKS : balanceKopecks(amount);
    this.yooKassa.receiptSettings(kind);
    const token = randomUUID();
    const url = paymentPageUrl(token);
    const reference = await this.getOrderReference(orderId);

    return this.prisma.$transaction(async tx => {
      // The upsert takes the same row lock as the public checkout before it reads the amount.
      const link = await tx.orderPaymentLink.upsert({
        where: { bsOrderId_kind: { bsOrderId: reference.bsOrderId, kind } },
        create: { ...reference, kind, amountKopecks, token },
        update: { bsOrderId: reference.bsOrderId },
      });
      const latest = await tx.paymentAttempt.findFirst({
        where: { linkId: link.id },
        orderBy: LATEST_ATTEMPT,
        select: { status: true },
      });
      const status = latest?.status ?? 'READY';
      if (link.amountKopecks === amountKopecks) {
        return { ...publicDetails(link, status), url: paymentPageUrl(link.token) };
      }
      if (latest && status !== 'CANCELED' && status !== 'REJECTED') {
        throw new ConflictException('По ссылке уже начата или завершена оплата. Сумму изменить нельзя');
      }
      const updated = await tx.orderPaymentLink.update({
        where: { id: link.id },
        data: { token, amountKopecks, bsOrderNumber: reference.bsOrderNumber },
      });
      return { ...publicDetails(updated, status), url };
    });
  }

  async details(token: string) {
    const link = await this.prisma.orderPaymentLink.findUnique({
      where: { token },
      include: { attempts: { orderBy: LATEST_ATTEMPT, take: 1, select: { status: true } } },
    });
    if (!link) throw new NotFoundException('Ссылка на оплату недействительна');
    return publicDetails(link, link.attempts[0]?.status ?? 'READY');
  }

  async checkout(token: string, email?: string) {
    const attempt = await this.prisma.$transaction(async tx => {
      const [link] = await tx.$queryRaw<OrderPaymentLink[]>`
        SELECT * FROM "OrderPaymentLink" WHERE "token" = ${token}::uuid FOR UPDATE
      `;
      if (!link) throw new NotFoundException('Ссылка на оплату недействительна');
      const latest = await tx.paymentAttempt.findFirst({ where: { linkId: link.id }, orderBy: LATEST_ATTEMPT });
      if (latest && latest.status !== 'CANCELED' && latest.status !== 'REJECTED') return latest;

      const settings = this.yooKassa.receiptSettings(link.kind);
      const id = randomUUID();
      const amount = { value: (link.amountKopecks / 100).toFixed(2), currency: 'RUB' };
      const label = link.kind === 'PREPAYMENT' ? 'Предоплата' : 'Остаток оплаты';
      const description = `${label} заказа №${link.bsOrderNumber}`.slice(0, 128);
      return tx.paymentAttempt.create({
        data: {
          id, linkId: link.id, attemptNumber: (latest?.attemptNumber ?? 0) + 1,
          amountKopecks: link.amountKopecks, shopId: this.yooKassa.shopId,
          nextCheckAt: new Date(),
          requestBody: {
            amount,
            capture: true,
            description,
            confirmation: { type: 'redirect', return_url: paymentPageUrl(link.token, true) },
            ...(link.kind === 'BALANCE' ? { payment_method_data: { type: 'sbp' } } : {}),
            metadata: { payment_attempt: id, order_id: String(link.bsOrderId) },
            receipt: {
              customer: { email: email ?? settings.defaultEmail },
              items: [{
                description: RECEIPT_ITEM_NAME, amount, quantity: 1, measure: 'piece',
                vat_code: VAT_5_PERCENT, payment_subject: 'commodity', payment_mode: settings.mode,
              }],
            },
          },
        },
      });
    });

    if (attempt.status === 'CREATING') await this.createProviderPayment(attempt);

    const current = await this.prisma.paymentAttempt.findUniqueOrThrow({ where: { id: attempt.id } });
    return {
      status: current.status,
      confirmationUrl: current.status === 'PENDING' ? current.confirmationUrl : null,
    };
  }

  private async createProviderPayment(attempt: PaymentAttempt) {
    const now = new Date();
    if (now.getTime() - attempt.createdAt.getTime() >= CREATION_RETRY_MS) return;
    if (!attempt.requestBody || !this.yooKassa.configured || attempt.shopId !== this.yooKassa.shopId) {
      throw new ServiceUnavailableException('Не удалось продолжить оплату. Обратитесь к менеджеру');
    }

    const lease = await this.prisma.paymentAttempt.updateMany({
      where: { id: attempt.id, status: 'CREATING', nextCheckAt: { lte: now } },
      data: { nextCheckAt: new Date(now.getTime() + LEASE_MS) },
    });
    if (!lease.count) return;

    try {
      const payment = await this.yooKassa.create(attempt.id, attempt.requestBody);
      await this.saveStatus(attempt, payment);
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

  private async saveStatus(attempt: PaymentAttempt, payment: YooKassaPayment) {
    const status = PROVIDER_STATUSES[payment.status as keyof typeof PROVIDER_STATUSES];
    if (!Object.prototype.hasOwnProperty.call(PROVIDER_STATUSES, payment.status) ||
        payment.metadata?.payment_attempt !== attempt.id ||
        (attempt.yooKassaId && attempt.yooKassaId !== payment.id) ||
        payment.amount.currency !== 'RUB' ||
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
        ...(url ? { confirmationUrl: url } : {}),
        requestBody: Prisma.DbNull,
        nextCheckAt: active ? new Date(Date.now() + this.pollDelay(attempt.createdAt)) : null,
      },
    } satisfies Prisma.PaymentAttemptUpdateManyArgs;
    if (status !== 'SUCCEEDED') {
      await this.prisma.paymentAttempt.updateMany(update);
      return;
    }

    // The status transition and the chat entry commit together. Only the worker
    // that updates the open attempt can publish its success event.
    await this.prisma.$transaction(async tx => {
      const { count } = await tx.paymentAttempt.updateMany(update);
      if (!count) return;
      const link = await tx.orderPaymentLink.findUniqueOrThrow({ where: { id: attempt.linkId } });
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
          status: { in: POLLED_STATUSES }, shopId: this.yooKassa.shopId,
          yooKassaId: { not: null }, nextCheckAt: { lte: now },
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
    const lease = await this.prisma.paymentAttempt.updateMany({
      where: { id: attempt.id, status: { in: POLLED_STATUSES }, nextCheckAt: attempt.nextCheckAt },
      data: { nextCheckAt: new Date(now.getTime() + Math.max(LEASE_MS, this.pollDelay(attempt.createdAt))) },
    });
    if (!lease.count || !attempt.yooKassaId) return;
    try {
      const payment = await this.yooKassa.get(attempt.yooKassaId);
      await this.saveStatus(attempt, payment);
    } catch (error) {
      const message = error instanceof YooKassaError ? error.message : 'не удалось сохранить статус';
      this.logger.warn(`Платёж ${attempt.id}: ${message}`);
    }
  }
}
