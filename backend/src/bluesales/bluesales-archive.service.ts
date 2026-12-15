import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { BluesalesArchiveCursor, Prisma } from '@prisma/client';
import { ARCHIVE_MISSING_DAYS, CLEANUP_TAG } from '../orders/order-lifecycle.policy';
import { PrismaService } from '../prisma/prisma.service';
import { BluesalesApiService, BluesalesSyncPausedError, GetOrdersResponse } from './bluesales-api.service';
import { BluesalesSyncService } from './bluesales-sync.service';
import { DAY_MS, USAGE_TIME_ZONE, usagePeriodStart } from './bluesales-usage';

const BATCH_SIZE = 20;
const WINDOW_MS = 30 * 60_000;
type Candidate = { orderId: number; bsOrderId: number; orderDate: Date; archiveMissingDays: number };

@Injectable()
export class BluesalesArchiveService implements OnModuleDestroy {
  private readonly logger = new Logger(BluesalesArchiveService.name);
  private running = false;
  private stopping = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly api: BluesalesApiService,
    private readonly sync: BluesalesSyncService,
  ) {}

  onModuleDestroy() {
    this.stopping = true;
  }

  private candidates(cursor: BluesalesArchiveCursor | null) {
    // Use the CRM creation date only for records without a BlueSales date.
    // Keep checking missing orders until cleanup so a return can cancel it.
    return this.prisma.$queryRaw<Candidate[]>`
      SELECT i."orderId", i."bsOrderId", i."archiveMissingDays", COALESCE(i."bsCreatedAt", o."createdAt") AS "orderDate"
      FROM "BluesalesOrderInfo" i JOIN "Order" o ON o.id = i."orderId"
      WHERE NOT EXISTS (
        SELECT 1 FROM "OrderSystemTag" t
        WHERE t."orderId" = i."orderId" AND t.kind = ${CLEANUP_TAG}
          AND (t."completedAt" IS NOT NULL OR i."archiveMissingDays" < ${ARCHIVE_MISSING_DAYS})
      )
      ${cursor ? Prisma.sql`AND (COALESCE(i."bsCreatedAt", o."createdAt"), i."orderId")
                            > (${cursor.orderDate}::timestamptz AT TIME ZONE 'UTC', ${cursor.orderId})` : Prisma.empty}
      ORDER BY "orderDate", i."orderId"
      LIMIT ${BATCH_SIZE + 1}
    `;
  }

  private async recordAbsences(batch: Candidate[], result: GetOrdersResponse, observedAt: Date) {
    const returned = new Set(result.orders.map(order => order.id));
    // A positive response is enough to cancel a pending deletion even when
    // importing the customer or the rest of the order subsequently fails.
    const found = batch.filter(row => row.archiveMissingDays && returned.has(row.bsOrderId));
    if (found.length) {
      await this.prisma.bluesalesOrderInfo.updateMany({
        where: { bsOrderId: { in: found.map(row => row.bsOrderId) } },
        data: { archiveMissingDays: 0, archiveLastMissingAt: null },
      });
    }

    // Require a complete page with at least one requested ID as a control.
    if (!returned.size || result.notReturnedCount !== 0 || result.count !== result.orders.length ||
        returned.size !== result.orders.length || result.orders.some(order =>
          !Number.isSafeInteger(order.id) || !batch.some(row => row.bsOrderId === order.id))) return 0;
    const missing = batch.filter(row => !returned.has(row.bsOrderId));
    if (!missing.length || this.stopping || !this.sync.canRefreshFromBluesales) return 0;

    const { count } = await this.prisma.bluesalesOrderInfo.updateMany({
      where: {
        bsOrderId: { in: missing.map(row => row.bsOrderId) },
        lastSyncedAt: { lte: observedAt },
        // The entire 04:30–05:00 window belongs to a single API day.
        OR: [{ archiveLastMissingAt: null }, { archiveLastMissingAt: { lt: usagePeriodStart(observedAt) } }],
        order: { OR: [
          { printPhotos: { some: {} } },
          { messages: { some: { attachments: { some: {} } } } },
        ] },
      },
      data: { archiveMissingDays: { increment: 1 }, archiveLastMissingAt: observedAt },
    });
    return count;
  }

  @Cron('30 4 * * *', { timeZone: USAGE_TIME_ZONE })
  async refreshOldOrders(): Promise<void> {
    const budgetPeriodStart = usagePeriodStart(new Date());
    const end = budgetPeriodStart.getTime() + DAY_MS;
    if (this.running || this.stopping || !this.sync.canRefreshFromBluesales || Date.now() < end - WINDOW_MS) return;
    this.running = true;
    let updated = 0;
    let requested = 0;
    let missingWithMedia = 0;
    // A refreshed creation date can move an order past the current cursor.
    const seen = new Set<number>();
    try {
      let cursor = await this.prisma.bluesalesArchiveCursor.findUnique({ where: { id: 1 } });
      while (!this.stopping && this.sync.canRefreshFromBluesales && Date.now() < end) {
        const rows = await this.candidates(cursor);
        const page = rows.slice(0, BATCH_SIZE);
        const batch = page.filter(row => !seen.has(row.bsOrderId));
        if (batch.length) {
          if (this.stopping || !this.sync.canRefreshFromBluesales || Date.now() >= end) return;
          const observedAt = new Date();
          const result = await this.api.getOrdersByIdsPage(batch.map(row => row.bsOrderId), {
            label: 'order-archive-sync', budgetPeriodStart,
          });
          if (this.stopping || !this.sync.canRefreshFromBluesales) return;
          requested += batch.length;
          if (!Array.isArray(result?.orders)) throw new Error('В ответе BlueSales отсутствует список заказов');
          missingWithMedia += await this.recordAbsences(batch, result, observedAt);
          const byId = new Map(result.orders.map(order => [order.id, order]));
          for (const row of batch) {
            if (this.stopping || !this.sync.canRefreshFromBluesales) return;
            seen.add(row.bsOrderId);
            const order = byId.get(row.bsOrderId);
            if (!order) continue;
            try {
              const leadId = await this.sync.upsertLead(order.customer ?? null);
              await this.sync.upsertOrder(order, leadId, row, observedAt, null);
              updated++;
            } catch (error) {
              this.logger.warn(`Архив BS#${row.bsOrderId}: ${(error as Error).message}`);
            }
          }
        }
        if (this.stopping || !this.sync.canRefreshFromBluesales) return;
        if (rows.length <= BATCH_SIZE) {
          // A complete pass ends the job even when some orders are still active.
          await this.prisma.bluesalesArchiveCursor.deleteMany({ where: { id: 1 } });
          break;
        }
        // Advance over missing IDs as well so they cannot stall subsequent batches.
        const { orderId, orderDate } = page[page.length - 1];
        cursor = await this.prisma.bluesalesArchiveCursor.upsert({
          where: { id: 1 }, create: { id: 1, orderId, orderDate }, update: { orderId, orderDate },
        });
      }
    } catch (error) {
      if (error instanceof BluesalesSyncPausedError) this.logger.log(error.message);
      else this.logger.error(`Синхронизация архива BlueSales: ${(error as Error).message}`);
    } finally {
      this.running = false;
      this.logger.log(`Архив BlueSales: запрошено ${requested}, обновлено ${updated}, пропусков с медиа ${missingWithMedia}`);
    }
  }
}
