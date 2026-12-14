import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { BluesalesApiService, BS_PAYMENTS_FIELD_ID, customerPayments } from '../bluesales/bluesales-api.service';
import { PrismaService } from '../prisma/prisma.service';

const time = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow', dateStyle: 'short', timeStyle: 'medium',
});
const amount = new Intl.NumberFormat('ru-RU', { useGrouping: false, maximumFractionDigits: 2 });

export function paymentLine(kopecks: number, paidAt: Date, orderNumber: string) {
  return `${amount.format(kopecks / 100)} р. ${time.format(paidAt).replace(',', '')} ${orderNumber}`;
}

function missingLines(value: string, lines: string[]) {
  const recorded = new Set(value.split(/\r?\n/).map(line => line.trim()));
  return lines.filter(line => !recorded.has(line));
}

@Injectable()
export class LeadPaymentsService {
  private readonly logger = new Logger(LeadPaymentsService.name);
  private running = false;

  constructor(private readonly prisma: PrismaService, private readonly api: BluesalesApiService) {}

  async record(tx: Prisma.TransactionClient, bsCustomerId: number, line: string) {
    // The row lock serializes simultaneous payments. Keep any existing worker's lease.
    const count = await tx.$executeRaw`
      UPDATE "Lead"
      SET "payments" = concat_ws(chr(10), NULLIF("payments", ''), ${line}),
          "paymentsSyncAt" = COALESCE("paymentsSyncAt", NOW() AT TIME ZONE 'UTC'),
          "updatedAt" = NOW() AT TIME ZONE 'UTC'
      WHERE "bsCustomerId" = ${bsCustomerId}
    `;
    if (!count) throw new Error('Лид для оплаты не найден');
  }

  private async readField(bsCustomerId: number) {
    const [customer] = await this.api.getCustomersByIds([bsCustomerId], 'interactive');
    if (customer?.id !== bsCustomerId) throw new Error('Клиент BlueSales не найден');
    const value = customerPayments(customer) ?? '';
    if (typeof value !== 'string') throw new Error('Неверный формат поля «Оплаты»');
    return value;
  }

  @Interval(10_000)
  async syncPayments() {
    if (this.running || !this.api.isConfigured) return;
    this.running = true;
    try {
      const due = await this.prisma.lead.findMany({
        where: { paymentsSyncAt: { lte: new Date() }, bsCustomerId: { not: null } },
        select: { bsCustomerId: true, paymentsSyncAt: true },
        orderBy: { paymentsSyncAt: 'asc' }, take: 10,
      });
      for (const lead of due) {
        if (!lead.bsCustomerId || !lead.paymentsSyncAt) continue;
        await this.syncLead(lead.bsCustomerId, lead.paymentsSyncAt);
      }
    } finally {
      this.running = false;
    }
  }

  private async syncLead(bsCustomerId: number, due: Date) {
    const lease = new Date(Date.now() + 10 * 60_000);
    const claimed = await this.prisma.lead.updateMany({
      where: { bsCustomerId, paymentsSyncAt: due }, data: { paymentsSyncAt: lease },
    });
    if (!claimed.count) return;
    const where = { bsCustomerId, paymentsSyncAt: lease };
    try {
      const lead = await this.prisma.lead.findUniqueOrThrow({
        where: { bsCustomerId }, select: { payments: true },
      });
      const attempts = await this.prisma.paymentAttempt.findMany({
        where: { link: { bsCustomerId }, status: 'SUCCEEDED', paidAt: { not: null } },
        orderBy: { paidAt: 'asc' },
        select: {
          yooKassaId: true, paidAt: true, amountKopecks: true,
          link: { select: { yooKassaOrderNumber: true } },
        },
      });
      const lines = attempts.map(attempt => {
        const orderNumber = attempt.link.yooKassaOrderNumber?.toString() ?? attempt.yooKassaId;
        if (!orderNumber || !attempt.paidAt) throw new Error('Нет номера или даты оплаты');
        return paymentLine(attempt.amountKopecks, attempt.paidAt, orderNumber);
      });
      let value = await this.readField(bsCustomerId);
      const missing = missingLines(value, lines);
      if (missing.length) {
        const updated = [value, ...missing].filter(Boolean).join('\n');
        await this.api.send('customers.update', {
          id: bsCustomerId, customFields: [{ fieldId: BS_PAYMENTS_FIELD_ID, value: updated }],
        }, { priority: 'background', respectSyncSchedule: false, label: 'payments' });
        value = await this.readField(bsCustomerId);
      }
      if (missingLines(value, lines).length) {
        throw new Error('Запись оплаты не подтверждена BlueSales');
      }
      // A new payment may have arrived while BlueSales was processing the request.
      const saved = await this.prisma.lead.updateMany({
        where: { ...where, payments: lead.payments }, data: { payments: value, paymentsSyncAt: null },
      });
      if (!saved.count) await this.prisma.lead.updateMany({ where, data: { paymentsSyncAt: new Date() } });
    } catch (error) {
      this.logger.warn(`Оплаты лида ${bsCustomerId}: повтор записи в BlueSales (${error instanceof Error ? error.name : 'ошибка'})`);
      await this.prisma.lead.updateMany({ where, data: { paymentsSyncAt: new Date(Date.now() + 60_000) } });
    }
  }
}
