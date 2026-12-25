import { BadRequestException, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { OrderSource, OrderStatusChangeState, Prisma } from '@prisma/client';
import { AssignmentService } from '../assignment/assignment.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import { trackRevisionStatusTransition } from '../orders/revision-status.service';
import { BluesalesApiService, BluesalesSyncPausedError, BsCustomer, BsOrder, customerPayments } from './bluesales-api.service';
import { BluesalesInboundSyncService } from './bluesales-inbound-sync';
import { leadSocialIds } from './social-ids';
import {
  computeSketchTimestampUpdate,
  isSketchTrackedStatus,
  SKETCH_READY_STATUS,
  SKETCH_START_STATUS,
  SketchTimestamps,
} from '../orders/sketch-status';
import {
  BLUESALES_SYNC_TIME_ZONE,
  getBluesalesSyncSchedule,
  type BluesalesPauseMultiplier,
} from './bluesales-sync.schedule';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Cron быстрого инкрементального синка заказов. Переопределяется через
 * BLUESALES_FAST_SYNC_CRON (читается на этапе загрузки модуля).
 */
const FAST_SYNC_CRON = process.env.BLUESALES_FAST_SYNC_CRON ?? '*/5 * * * *';

/**
 * Cron инкрементального синка лидов по дате последнего контакта.
 * Переопределяется через BLUESALES_LEAD_SYNC_CRON (читается на этапе загрузки модуля).
 */
const LEAD_SYNC_CRON = process.env.BLUESALES_LEAD_SYNC_CRON ?? '*/30 * * * *';

/** Сравнивает наборы id тегов без учёта порядка. */
function sameTagIdSet(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  const seen = new Set(left);
  return right.every((id) => seen.has(id));
}

/**
 * Cron периодического добора «потеряшек» — заказов и лидов за последние
 * несколько дней по дате создания / первого контакта. Переопределяется через
 * BLUESALES_BACKFILL_CRON (читается на этапе загрузки модуля).
 */
const BACKFILL_CRON = process.env.BLUESALES_BACKFILL_CRON ?? '0 * * * *';

@Injectable()
export class BluesalesSyncService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BluesalesSyncService.name);
  private readonly enabled: boolean;
  private readonly vkGroupId: string;

  // ─── Параметры синка (все из env, значения ниже — дефолты) ────────────────
  /** Выполнить полный синк заказов и лидов за период при старте бэка. */
  private readonly fullSyncOnStartup: boolean;
  /** Период полного синка в днях (заказы + лиды). */
  private readonly fullSyncDays: number;
  /** Размер окна (в днях) при полном синке — дробим период, чтобы не грузить BS API. */
  private readonly fullSyncWindowDays: number;
  /** Перекрытие окна быстрого синка (мин), чтобы не терять заказы на границе. */
  private readonly fastSyncOverlapMinutes: number;
  /** Размер пачки заказов в refresh-loop. */
  private readonly refreshBatchSize: number;
  /** Пауза между итерациями refresh-loop заказов (мс). */
  private readonly refreshPauseMs: number;
  /** Refresh-loop обновляет заказы не старше стольких дней. */
  private readonly refreshLookbackDays: number;
  /** Размер пачки лидов в refresh-loop лидов. */
  private readonly leadsRefreshBatchSize: number;
  /** Пауза между итерациями loop'а лидов (мс). */
  private readonly leadsPauseMs: number;
  /** Refresh-loop лидов обновляет только тех, у кого последний контакт за N дней. */
  private readonly leadsRefreshLookbackDays: number;
  /** Периодический добор новых лидов за столько последних дней (включая сегодня). */
  private readonly backfillDays: number;
  /** Размер пачки в фоновом бэкфилле меток эскиза. */
  private readonly sketchBackfillBatchSize: number;
  /** Пауза между итерациями бэкфилла меток эскиза, когда работы нет (мс). */
  private readonly sketchBackfillIdleMs: number;

  /** Защита от параллельного запуска быстрого синка заказов. */
  private fastSyncRunning = false;
  /** Защита от параллельного запуска инкрементального синка лидов. */
  private leadSyncRunning = false;
  /** Защита от параллельного запуска периодического добора. */
  private backfillRunning = false;
  /** Счётчики позволяют замедлить cron-задачи вместе с постоянными циклами. */
  private readonly slowCronTicks: Partial<Record<'fast' | 'lead' | 'backfill', {
    multiplier: BluesalesPauseMultiplier;
    remaining: number;
  }>> = {};
  /** Флаг остановки фонового цикла (выставляется при shutdown). */
  private loopActive = false;
  /** Ручные обновления с карточки заказа: id заказа → в работе по одному. */
  private readonly pendingManualRefreshIds = new Set<number>();
  private readonly pendingLeadImports = new Map<number, Promise<number | null>>();
  private manualRefreshPumpActive = false;
  private closesSketchStatusCache: { ids: Set<number>; expiresAt: number } | null = null;
  private closesSketchStatusLoad: Promise<Set<number>> | null = null;

  constructor(
    private readonly api: BluesalesApiService,
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly notifications: NotificationsService,
    private readonly assignment: AssignmentService,
    private readonly inboundSync: BluesalesInboundSyncService,
  ) {
    this.enabled = this.config.get<string>('BLUESALES_ENABLED', 'true') !== 'false';
    this.vkGroupId = this.config.get<string>('BLUESALES_VK_GROUP_ID', '');

    this.fullSyncOnStartup = this.envBool('BLUESALES_FULL_SYNC', false);
    this.fullSyncDays = this.envInt('BLUESALES_SYNC_DAYS', 7);
    this.fullSyncWindowDays = this.envInt('BLUESALES_FULL_SYNC_WINDOW_DAYS', 7);
    this.fastSyncOverlapMinutes = this.envInt('BLUESALES_FAST_SYNC_OVERLAP_MINUTES', 70);
    this.refreshBatchSize = this.envInt('BLUESALES_REFRESH_BATCH_SIZE', 50);
    this.refreshPauseMs = this.envInt('BLUESALES_REFRESH_PAUSE_MS', 3000);
    this.refreshLookbackDays = this.envInt('BLUESALES_REFRESH_LOOKBACK_DAYS', 60);
    this.leadsRefreshBatchSize = this.envInt('BLUESALES_LEADS_REFRESH_BATCH_SIZE', 50);
    this.leadsPauseMs = this.envInt('BLUESALES_LEADS_PAUSE_MS', 3000);
    this.leadsRefreshLookbackDays = this.envInt('BLUESALES_LEADS_REFRESH_LOOKBACK_DAYS', 60);
    // 2 = сегодня + вчера. Запас во «вчера» страхует от рассинхрона границы суток
    // (BS фильтрует по дню в МСК, а formatDate считает день по UTC).
    this.backfillDays = this.envInt('BLUESALES_BACKFILL_DAYS', 2);
    this.sketchBackfillBatchSize = this.envInt('SKETCH_BACKFILL_BATCH_SIZE', 500);
    this.sketchBackfillIdleMs = this.envInt('SKETCH_BACKFILL_IDLE_MS', 60000);
  }

  async onModuleInit(): Promise<void> {
    await this.inboundSync.initialize();
    if (!this.enabled) {
      this.logger.warn('BlueSales sync отключён (BLUESALES_ENABLED=false)');
      return;
    }
    if (!this.inboundSyncEnabled) {
      this.logger.warn('Импорт из BlueSales отключён в API-метриках; циклы ожидают включения, исходящие изменения разрешены');
    }
    if (!this.api.isConfigured) {
      this.logger.warn(
        'BlueSales sync включён, но не заданы BLUESALES_LOGIN / BLUESALES_PASSWORD',
      );
      return;
    }
    this.logger.log(
      `BlueSales sync активен: cron заказов "${FAST_SYNC_CRON}" + cron лидов "${LEAD_SYNC_CRON}"` +
        ` + refresh-loop заказов + loop лидов` +
        ` + backfill "${BACKFILL_CRON}" за ${this.backfillDays} дн.` +
        ` + ночные паузы x3 (00:00–01:00 ${BLUESALES_SYNC_TIME_ZONE})` +
        ` + паузы x1.5 с 01:00 до 09:00 ${BLUESALES_SYNC_TIME_ZONE}` +
        (this.fullSyncOnStartup ? ` + полный синк при старте за ${this.fullSyncDays} дн.` : ''),
    );
    this.loopActive = true;
    // Запускаем циклы после небольшой паузы, чтобы приложение успело подняться.
    setTimeout(() => void this.api.withLabel('order-background-sync', () => this.runRefreshLoop()), 5000);
    setTimeout(() => void this.api.withLabel('lead-background-sync', () => this.runLeadsLoop()), 8000);
    // Фоновый бэкфилл меток эскиза (только по БД, без запросов в BlueSales).
    setTimeout(() => void this.runSketchBackfillLoop(), 6000);
    // Полный синк за период выполняется один раз при старте, если включён через env.
    if (this.fullSyncOnStartup && this.inboundSyncEnabled) {
      setTimeout(() => void this.api.withLabel('startup-sync', () => this.runFullSync()), 11000);
    }
  }

  onModuleDestroy(): void {
    this.loopActive = false;
    this.pendingManualRefreshIds.clear();
  }

  get canRefreshFromBluesales(): boolean {
    return this.enabled && this.inboundSyncEnabled && this.api.isConfigured;
  }

  private get inboundSyncEnabled(): boolean {
    return this.inboundSync.enabled;
  }

  // Одновременные открытия ссылок одного клиента ждут общий запрос и запись лида.
  importLeadById(bsCustomerId: number): Promise<number | null> {
    const pending = this.pendingLeadImports.get(bsCustomerId);
    if (pending) return pending;
    const task = this.fetchAndSaveLead(bsCustomerId)
      .finally(() => this.pendingLeadImports.delete(bsCustomerId));
    this.pendingLeadImports.set(bsCustomerId, task);
    return task;
  }

  private async fetchAndSaveLead(bsCustomerId: number): Promise<number | null> {
    if (!this.canRefreshFromBluesales) throw new BluesalesSyncPausedError('Импорт клиента недоступен');
    const customers = await this.api.getCustomersByIds([bsCustomerId], {
      priority: 'interactive', respectSyncSchedule: true, label: 'payments',
    });
    if (customers.length === 0) return null;
    const customer = customers.find(item => item.id === bsCustomerId);
    if (!customer) throw new Error('BlueSales вернул другого клиента');
    const leadId = await this.upsertLead(customer);
    if (leadId === null) throw new BluesalesSyncPausedError('Импорт клиента остановлен');
    return leadId;
  }

  /**
   * Ставит заказ в очередь приоритетного обновления из BlueSales.
   * HTTP-запрос не ждёт ответ BS: качает интерактивная очередь API.
   */
  enqueueOrderRefresh(orderId: number): { queued: true } {
    if (!this.canRefreshFromBluesales) {
      throw new BadRequestException('Входящая синхронизация BlueSales отключена');
    }
    this.pendingManualRefreshIds.add(orderId);
    void this.pumpManualRefreshes();
    return { queued: true };
  }

  private async pumpManualRefreshes(): Promise<void> {
    if (this.manualRefreshPumpActive) return;
    this.manualRefreshPumpActive = true;
    try {
      while (this.pendingManualRefreshIds.size > 0) {
        if (!this.inboundSyncEnabled) {
          this.pendingManualRefreshIds.clear();
          return;
        }
        if (!this.currentSyncSchedule().ordersEnabled) {
          await this.sleepBeforeNextBsRefresh(this.refreshPauseMs);
          continue;
        }
        const orderId = this.pendingManualRefreshIds.values().next().value as number;
        this.pendingManualRefreshIds.delete(orderId);
        try {
          await this.api.withLabel('order-manual-refresh', () => this.refreshSingleOrder(orderId));
        } catch (err) {
          if (err instanceof BluesalesSyncPausedError) {
            this.pendingManualRefreshIds.add(orderId);
            continue;
          }
          this.logger.error(
            `Ручное обновление заказа #${orderId}: ${(err as Error).message}`,
            err instanceof Error ? err.stack : undefined,
          );
        }
      }
    } finally {
      this.manualRefreshPumpActive = false;
      if (this.pendingManualRefreshIds.size > 0) {
        void this.pumpManualRefreshes();
      }
    }
  }

  private async refreshSingleOrder(orderId: number): Promise<void> {
    if (!this.inboundSyncEnabled) return;
    const info = await this.prisma.bluesalesOrderInfo.findUnique({
      where: { orderId },
      select: { bsOrderId: true, orderId: true },
    });
    if (!info) {
      this.logger.warn(`Ручное обновление: у заказа #${orderId} нет связи с BlueSales`);
      return;
    }

    const statusObservedAt = new Date();
    const bsOrders = await this.api.getOrdersByIds([info.bsOrderId], 'interactive', true);
    if (!this.inboundSyncEnabled) return;
    if (!this.currentSyncSchedule().ordersEnabled) {
      this.pendingManualRefreshIds.add(orderId);
      return;
    }
    const bsOrder = bsOrders.find((item) => item.id === info.bsOrderId);
    if (!bsOrder) {
      await this.prisma.bluesalesOrderInfo.update({
        where: { orderId },
        data: { lastSyncedAt: new Date() },
      });
      this.logger.warn(
        `Ручное обновление: BS#${info.bsOrderId} не найден в ответе BlueSales`,
      );
      return;
    }

    await this.syncReferenceDictionaries([bsOrder.customer ?? null]);
    const leadId = await this.upsertLead(bsOrder.customer ?? null, false);
    await this.upsertOrder(bsOrder, leadId, { orderId: info.orderId }, statusObservedAt);
    this.logger.log(`Ручное обновление: заказ #${orderId} (BS#${info.bsOrderId}) актуализирован`);
  }

  private envInt(key: string, def: number): number {
    const raw = this.config.get<string>(key);
    const n = raw != null && raw !== '' ? Number(raw) : NaN;
    return Number.isFinite(n) && n > 0 ? n : def;
  }

  private envBool(key: string, def: boolean): boolean {
    const raw = this.config.get<string>(key);
    if (raw == null || raw === '') return def;
    return raw === 'true' || raw === '1';
  }

  // ─── Быстрый инкрементальный синк заказов ─────────────────────────────────

  /**
   * По cron тянет заказы за последние ~N минут (перекрытие) и досоздаёт новые.
   * Клиента из заказа всё равно upsert'ит; беззаказных лидов здесь нет —
   * их забирает {@link handleLeadSync}.
   * Перекрытие исключает пропуск записей на границе интервалов.
   */
  @Cron(FAST_SYNC_CRON)
  async handleFastSync(): Promise<void> {
    if (!this.enabled || !this.api.isConfigured) return;
    const schedule = this.currentSyncSchedule();
    if (!schedule.ordersEnabled) return;
    if (this.fastSyncRunning) {
      this.logger.debug('Быстрый синк заказов ещё выполняется — пропуск');
      return;
    }
    if (!this.shouldRunScheduledSync('fast', schedule.pauseMultiplier)) return;
    this.fastSyncRunning = true;
    try {
      await this.api.withLabel('fast-sync', () => this.runFastSync());
    } catch (err) {
      this.logger.error(`Быстрый синк заказов BS ошибка: ${(err as Error).message}`);
    } finally {
      this.fastSyncRunning = false;
    }
  }

  async runFastSync(): Promise<{ orders: number }> {
    const schedule = this.currentSyncSchedule();
    if (!schedule.ordersEnabled) return { orders: 0 };
    const now = new Date();
    const dateFrom = new Date(now.getTime() - this.fastSyncOverlapMinutes * 60 * 1000);

    // Ответ описывает состояние BlueSales на момент запроса, поэтому метку
    // наблюдения фиксируем до сетевого вызова, а не после него.
    const statusObservedAt = new Date();
    const bsOrders = await this.api.getOrders(dateFrom, now);
    if (!this.currentSyncSchedule().ordersEnabled) return { orders: 0 };
    const leadIds = new Set<number>();
    let synced = 0;

    // См. refreshBatch: наблюдение датируем началом запроса, иначе постраничная
    // выгрузка «состарит» данные, а метка времени останется свежей.
    const existingInfos = await this.prisma.bluesalesOrderInfo.findMany({
      where: { bsOrderId: { in: bsOrders.map((o) => o.id) } },
      select: { bsOrderId: true, orderId: true },
    });
    const existingByBsId = new Map(existingInfos.map((info) => [info.bsOrderId, info]));

    await this.syncReferenceDictionaries(bsOrders.map((o) => o.customer ?? null));

    const artistUpdates = new Map<number, BsOrder>();
    for (const bsOrder of bsOrders) {
      if (!this.currentSyncSchedule().ordersEnabled) break;
      try {
        const leadId = await this.upsertLead(bsOrder.customer ?? null, false);
        if (leadId) leadIds.add(leadId);
        await this.upsertOrder(
          bsOrder,
          leadId,
          existingByBsId.get(bsOrder.id) ?? null,
          statusObservedAt,
          artistUpdates,
        );
        synced++;
      } catch (err) {
        this.logger.error(
          `Быстрый синк: не удалось обработать BS#${bsOrder.id}: ${(err as Error).message}`,
        );
      }
    }

    await this.syncOrderArtistsToBluesales(artistUpdates);
    this.logger.log(
      `Быстрый синк BS: заказов ${synced}/${bsOrders.length}, лидов из заказов ${leadIds.size}`,
    );
    return { orders: synced };
  }

  // ─── Инкрементальный синк лидов ───────────────────────────────────────────

  /**
   * По cron подтягивает новых/активных лидов по дате последнего контакта
   * (в т.ч. тех, у кого ещё нет заказа). BS фильтрует даты с точностью до дня,
   * поэтому окно перекрытия фактически охватывает текущий (и при переходе
   * через полночь — вчерашний) день.
   */
  @Cron(LEAD_SYNC_CRON)
  async handleLeadSync(): Promise<void> {
    if (!this.enabled || !this.api.isConfigured) return;
    const schedule = this.currentSyncSchedule();
    if (!schedule.leadsEnabled) return;
    if (this.leadSyncRunning) {
      this.logger.debug('Инкрементальный синк лидов ещё выполняется — пропуск');
      return;
    }
    if (!this.shouldRunScheduledSync('lead', schedule.pauseMultiplier)) return;
    this.leadSyncRunning = true;
    try {
      await this.api.withLabel('lead-fast-sync', () => this.runLeadSync());
    } catch (err) {
      this.logger.error(`Инкрементальный синк лидов BS ошибка: ${(err as Error).message}`);
    } finally {
      this.leadSyncRunning = false;
    }
  }

  async runLeadSync(): Promise<{ leads: number }> {
    const schedule = this.currentSyncSchedule();
    if (!schedule.leadsEnabled) return { leads: 0 };
    const now = new Date();
    const dateFrom = new Date(now.getTime() - this.fastSyncOverlapMinutes * 60 * 1000);
    const customers = await this.api.getCustomers({
      lastContactFrom: dateFrom,
      lastContactTo: now,
    });
    if (!this.currentSyncSchedule().leadsEnabled) return { leads: 0 };
    const leads = await this.upsertLeads(customers);
    this.logger.log(`Инкрементальный синк лидов BS: ${leads}/${customers.length}`);
    return { leads };
  }

  // ─── Периодический добор «потеряшек» (раз в час) ──────────────────────────

  /**
   * По cron добирает заказы и лидов за последние {@link backfillDays} дней
   * (по дате создания заказа / первого контакта лида). Закрывает записи, которые
   * пропустил быстрый синк из-за простоя бэка, ошибок BS API или рассинхрона
   * границы суток: инкрементальный синк ищет лидов только по дате последнего
   * контакта в узком скользящем окне, поэтому «потеряшки» иначе не восстановятся.
   */
  @Cron(BACKFILL_CRON)
  async handleRecentBackfill(): Promise<void> {
    if (!this.enabled || !this.api.isConfigured) return;
    const schedule = this.currentSyncSchedule();
    if (!schedule.ordersEnabled && !schedule.leadsEnabled) return;
    if (this.backfillRunning) {
      this.logger.debug('Добор новых лидов ещё выполняется — пропуск');
      return;
    }
    if (!this.shouldRunScheduledSync('backfill', schedule.pauseMultiplier)) return;
    this.backfillRunning = true;
    try {
      await this.api.withLabel('recent-backfill', () => this.runRecentBackfill());
    } catch (err) {
      this.logger.error(`Добор новых лидов ошибка: ${(err as Error).message}`);
    } finally {
      this.backfillRunning = false;
    }
  }

  /**
   * Проходит последние {@link backfillDays} дней отдельными однодневными окнами
   * (сегодня, вчера, …) с паузой между ними. Однодневные окна дают лёгкие запросы
   * к BS (страницы по 500 за один день), а background-приоритет в очереди API
   * пропускает вперёд интерактивные запросы менеджеров.
   */
  private async runRecentBackfill(): Promise<{ orders: number; leads: number }> {
    if (!this.inboundSyncEnabled) return { orders: 0, leads: 0 };
    const now = new Date();
    let orders = 0;
    let leads = 0;

    for (let i = 0; i < this.backfillDays && this.loopActive; i++) {
      const day = new Date(now.getTime() - i * DAY_MS);
      try {
        const schedule = this.currentSyncSchedule();
        if (schedule.ordersEnabled) {
          orders += await this.syncOrdersWindow(day, day);
        }
        if (this.currentSyncSchedule().leadsEnabled) {
          leads += await this.syncLeadsWindow(day, day);
        }
      } catch (err) {
        this.logger.error(
          `Добор: день ${this.formatDate(day)} ошибка: ${(err as Error).message}`,
        );
      }
      // Пауза между днями — не монополизируем единственную сессию BlueSales.
      await this.sleepBeforeNextBsRefresh(this.refreshPauseMs);
    }

    this.logger.log(`Добор новых лидов за ${this.backfillDays} дн.: заказов ${orders}, лидов ${leads}`);
    return { orders, leads };
  }

  // ─── Фоновый refresh-loop ──────────────────────────────────────────────────

  /**
   * Бесконечный цикл: берёт батч из 20 самых давно обновлённых заказов
   * (не старше 2 месяцев) и актуализирует их через ids-фильтр BS API.
   * Между итерациями — пауза 1 с, чтобы другие операции могли использовать API.
   */
  private async runRefreshLoop(): Promise<void> {
    this.logger.log('Фоновый refresh-loop запущен');

    while (this.loopActive) {
      try {
        if (this.currentSyncSchedule().ordersEnabled) {
          await this.refreshBatch();
        }
      } catch (err) {
        this.logger.error(`Refresh-loop ошибка: ${(err as Error).message}`);
      }

      // Пауза даёт другим запросам к BS API (от менеджеров) попасть в очередь.
      await this.sleepBeforeNextBsRefresh(this.refreshPauseMs);
    }

    this.logger.log('Фоновый refresh-loop остановлен');
  }

  private async refreshBatch(): Promise<void> {
    if (!this.inboundSyncEnabled) return;
    // Засекаем время именно одной итерации: выборка из БД + запрос в BS + upsert в нашу БД.
    const startedAt = Date.now();

    // Refresh-loop не трогает старые архивные заказы: обновляем только заказы
    // с датой создания в BS не старше refreshLookbackDays.
    const lookbackDate = new Date(Date.now() - this.refreshLookbackDays * DAY_MS);

    // Берём небольшую пачку заказов, которые дольше всего не обновлялись.
    // lastSyncedAt обновляется после каждого успешного upsert, поэтому такая сортировка
    // равномерно "прокручивает" все актуальные заказы по кругу.
    const batch = await this.prisma.bluesalesOrderInfo.findMany({
      where: {
        bsCreatedAt: { gte: lookbackDate },
      },
      orderBy: { lastSyncedAt: 'asc' },
      take: this.refreshBatchSize,
      select: { bsOrderId: true, lastSyncedAt: true },
    });

    if (batch.length === 0) {
      // Нет заказов для обновления — ждём подольше, чтобы не спамить в БД.
      await this.sleepBeforeNextBsRefresh(10_000);
      return;
    }

    const ids = batch.map((b) => b.bsOrderId);
    // Так как batch отсортирован по lastSyncedAt ASC, первый элемент — самый
    // давно синхронизированный заказ. Этот лаг показывает, за сколько времени
    // refresh-loop делает полный круг по актуальным заказам.
    const oldestSyncLagMs = startedAt - batch[0].lastSyncedAt.getTime();

    // Один лёгкий запрос к BlueSales по ids вместо тяжёлой выгрузки за период.
    // Внутри api.getOrdersByIds всё равно используется общий mutex, поэтому
    // параллельных запросов к BS из нашего бэкенда не будет.
    // Отдельно засекаем время самого запроса к BS (без учёта upsert в нашу БД).
    const apiStartedAt = Date.now();
    // Момент наблюдения — отправка запроса, а не получение ответа: данные в
    // ответе описывают состояние BS на момент выполнения запроса. Иначе ответ,
    // запрошенный до ручной смены статуса, но пришедший после неё, выглядит
    // более свежим и затирает изменение менеджера.
    const statusObservedAt = new Date(apiStartedAt);
    const bsOrders = await this.api.getOrdersByIds(ids);
    if (!this.currentSyncSchedule().ordersEnabled) return;
    const apiMs = Date.now() - apiStartedAt;

    // Нужно понять, какие id BlueSales вернул. Если какого-то id нет в ответе,
    // это может означать удаление/недоступность заказа; обработаем это ниже.
    const returnedIds = new Set(bsOrders.map((o) => o.id));
    let synced = 0;

    // Одним запросом подтягиваем orderId для всех заказов батча (вместо findUnique
    // на каждый заказ внутри upsertOrder).
    const existingInfos = await this.prisma.bluesalesOrderInfo.findMany({
      where: { bsOrderId: { in: bsOrders.map((o) => o.id) } },
      select: { bsOrderId: true, orderId: true },
    });
    const existingByBsId = new Map(existingInfos.map((info) => [info.bsOrderId, info]));

    // Справочники имён (source/salesChannel/tags) обновляем один раз на весь батч.
    await this.syncReferenceDictionaries(bsOrders.map((o) => o.customer ?? null));

    const artistUpdates = new Map<number, BsOrder>();
    for (const bsOrder of bsOrders) {
      if (!this.currentSyncSchedule().ordersEnabled) break;
      try {
        // В ответе заказа лежит customer, поэтому обновляем лида и сам заказ вместе.
        // upsertOrder также обновит BluesalesOrderInfo.lastSyncedAt.
        const leadId = await this.upsertLead(bsOrder.customer ?? null, false);
        await this.upsertOrder(
          bsOrder,
          leadId,
          existingByBsId.get(bsOrder.id) ?? null,
          statusObservedAt,
          artistUpdates,
        );
        synced++;
      } catch (err) {
        this.logger.error(
          `Refresh-loop: не удалось обработать BS#${bsOrder.id}: ${(err as Error).message}`,
        );
      }
    }

    await this.syncOrderArtistsToBluesales(artistUpdates);

    // Для заказов, которые BS не вернул (удалены / недоступны), всё равно
    // обновляем lastSyncedAt, чтобы они не застряли наверху очереди.
    const missingIds = ids.filter((id) => !returnedIds.has(id));
    if (missingIds.length > 0 && this.currentSyncSchedule().ordersEnabled) {
      await this.prisma.bluesalesOrderInfo.updateMany({
        where: { bsOrderId: { in: missingIds } },
        data: { lastSyncedAt: new Date() },
      });
    }

    // Логируем длительность пачки, чтобы видеть, сколько времени API BS и upsert
    // реально занимают на refreshBatchSize заказов.
    const elapsedMs = Date.now() - startedAt;
    this.logger.debug(
      `Refresh-loop: обновлено ${synced}, пропущено (нет в BS) ${missingIds.length}, ` +
        `время запроса ${apiMs} мс, время батча ${elapsedMs} мс, лаг старейшего ${this.formatDuration(oldestSyncLagMs)}`,
    );
  }

  // ─── Фоновый бэкфилл меток эскиза ──────────────────────────────────────────

  /**
   * Бесконечный цикл, который проставляет метки времени эскиза заказам, уже
   * находящимся в соответствующем статусе, но без метки. Работает только по нашей
   * БД (без запросов в BlueSales):
   *  - заказ в статусе «Готовим эскиз» без sketchStartedAt -> ставим sketchStartedAt;
   *  - заказ в статусе «Эскиз готов» без sketchReadyAt      -> ставим sketchReadyAt.
   *
   * Служит первичным бэкфиллом исторических заказов и страховкой на случай, если
   * быстрый синк «проскочил» момент смены статуса между итерациями.
   *
   * Метки выставляются моментом обнаружения (now), т.к. реальное время входа в
   * статус для уже находящихся в нём заказов неизвестно.
   */
  private async runSketchBackfillLoop(): Promise<void> {
    this.logger.log('Фоновый sketch-backfill loop запущен');

    while (this.loopActive) {
      let updated = 0;
      try {
        if (this.currentSyncSchedule().ordersEnabled) {
          updated = await this.sketchBackfillBatch();
        }
      } catch (err) {
        this.logger.error(`Sketch-backfill loop ошибка: ${(err as Error).message}`);
      }
      // Есть работа — продолжаем быстро (могут быть ещё батчи), иначе ждём подольше.
      await this.sleep(updated > 0 ? this.refreshPauseMs : this.sketchBackfillIdleMs);
    }

    this.logger.log('Фоновый sketch-backfill loop остановлен');
  }

  /** Одна итерация бэкфилла меток эскиза. Возвращает число проставленных меток. */
  private async sketchBackfillBatch(): Promise<number> {
    const now = new Date();

    const [needStart, needReady] = await Promise.all([
      this.prisma.order.findMany({
        where: {
          sketchStartedAt: null,
          bluesalesInfo: {
            is: { orderStatus: { equals: SKETCH_START_STATUS, mode: 'insensitive' } },
          },
        },
        select: { id: true },
        take: this.sketchBackfillBatchSize,
      }),
      this.prisma.order.findMany({
        where: {
          sketchReadyAt: null,
          bluesalesInfo: {
            is: { orderStatus: { equals: SKETCH_READY_STATUS, mode: 'insensitive' } },
          },
        },
        select: { id: true },
        take: this.sketchBackfillBatchSize,
      }),
    ]);

    let updated = 0;
    if (needStart.length > 0) {
      const res = await this.prisma.order.updateMany({
        where: { id: { in: needStart.map((o) => o.id) } },
        data: { sketchStartedAt: now },
      });
      updated += res.count;
    }
    if (needReady.length > 0) {
      const res = await this.prisma.order.updateMany({
        where: { id: { in: needReady.map((o) => o.id) } },
        data: { sketchReadyAt: now },
      });
      updated += res.count;
    }

    if (updated > 0) {
      this.logger.debug(
        `Sketch-backfill: проставлено меток ${updated} (старт ${needStart.length}, готов ${needReady.length})`,
      );
    }
    return updated;
  }

  // ─── Полный синк за период (по env, разово при старте) ────────────────────

  /**
   * Разовый полный синк заказов и лидов за последние {@link fullSyncDays} дней.
   * Запускается при старте, если включён BLUESALES_FULL_SYNC. Период дробится на
   * окна по {@link fullSyncWindowDays} дней с паузами, чтобы не монополизировать
   * единственную сессию BlueSales (её делят refresh-loop и запросы менеджеров).
   */
  private async runFullSync(): Promise<void> {
    if (!this.inboundSyncEnabled) return;
    const now = new Date();
    const from = new Date(now.getTime() - this.fullSyncDays * DAY_MS);
    this.logger.log(
      `Полный синк при старте: заказы + лиды с ${this.formatDate(from)} по ${this.formatDate(now)}`,
    );

    let orders = 0;
    let leads = 0;
    let windowTo = now;

    while (this.loopActive && windowTo.getTime() > from.getTime()) {
      if (!this.inboundSyncEnabled) break;
      const windowFrom = new Date(
        Math.max(from.getTime(), windowTo.getTime() - this.fullSyncWindowDays * DAY_MS),
      );
      try {
        orders += await this.syncOrdersWindow(windowFrom, windowTo);
        leads += await this.syncLeadsWindow(windowFrom, windowTo);
      } catch (err) {
        this.logger.error(
          `Полный синк: окно ${this.formatDate(windowFrom)}…${this.formatDate(windowTo)} ошибка: ${(err as Error).message}`,
        );
      }
      windowTo = windowFrom;
      await this.sleepBeforeNextBsRefresh(this.refreshPauseMs);
    }

    this.logger.log(`Полный синк завершён: заказов ${orders}, лидов ${leads}`);
  }

  /** Синк всех заказов за окно [from, to] (вместе с их лидами). */
  private async syncOrdersWindow(from: Date, to: Date): Promise<number> {
    if (!this.currentSyncSchedule().ordersEnabled) return 0;
    // См. refreshBatch: наблюдение датируем началом запроса.
    const statusObservedAt = new Date();
    const bsOrders = await this.api.getOrders(from, to);
    if (!this.currentSyncSchedule().ordersEnabled) return 0;
    let synced = 0;

    const existingInfos = await this.prisma.bluesalesOrderInfo.findMany({
      where: { bsOrderId: { in: bsOrders.map((o) => o.id) } },
      select: { bsOrderId: true, orderId: true },
    });
    const existingByBsId = new Map(existingInfos.map((info) => [info.bsOrderId, info]));

    await this.syncReferenceDictionaries(bsOrders.map((o) => o.customer ?? null));

    const artistUpdates = new Map<number, BsOrder>();
    for (const bsOrder of bsOrders) {
      if (!this.currentSyncSchedule().ordersEnabled) break;
      try {
        const leadId = await this.upsertLead(bsOrder.customer ?? null, false);
        await this.upsertOrder(
          bsOrder,
          leadId,
          existingByBsId.get(bsOrder.id) ?? null,
          statusObservedAt,
          artistUpdates,
        );
        synced++;
      } catch (err) {
        this.logger.error(
          `Полный синк заказов: не удалось обработать BS#${bsOrder.id}: ${(err as Error).message}`,
        );
      }
    }
    await this.syncOrderArtistsToBluesales(artistUpdates);
    this.logger.debug(
      `Полный синк заказов: окно ${this.formatDate(from)}…${this.formatDate(to)}, ` +
        `заказов ${synced}/${bsOrders.length}`,
    );
    return synced;
  }

  /** Синк всех лидов, созданных в окно [from, to] (по дате первого контакта). */
  private async syncLeadsWindow(from: Date, to: Date): Promise<number> {
    if (!this.currentSyncSchedule().leadsEnabled) return 0;
    const customers = await this.api.getCustomers({ firstContactFrom: from, firstContactTo: to });
    const synced = await this.upsertLeads(customers);
    this.logger.debug(
      `Полный синк лидов: окно ${this.formatDate(from)}…${this.formatDate(to)}, ` +
        `лидов ${synced}/${customers.length}`,
    );
    return synced;
  }

  // ─── Синк лидов (клиентов) ────────────────────────────────────────────────

  /**
   * Постоянный refresh-loop лидов «по id» — так же, как refresh-loop заказов.
   * Берёт из нашей БД пачку {@link leadsRefreshBatchSize} лидов, у которых
   * последний контакт был не позже {@link leadsRefreshLookbackDays} дней назад
   * (сортировка по lastSyncedAt asc — прокручиваем «живых» лидов по кругу),
   * и актуализирует их одним запросом customers.get по ids.
   *
   * Исторические и новые лиды попадают в БД через полный синк (см. {@link runFullSync})
   * и синк заказов (customer приходит вместе с заказом).
   */
  private async runLeadsLoop(): Promise<void> {
    this.logger.log('Loop лидов (refresh по id) запущен');

    while (this.loopActive) {
      try {
        if (this.currentSyncSchedule().leadsEnabled) {
          await this.refreshLeadsBatch();
        }
      } catch (err) {
        this.logger.error(`Loop лидов ошибка: ${(err as Error).message}`);
      }
      await this.sleepBeforeNextBsRefresh(this.leadsPauseMs);
    }

    this.logger.log('Loop лидов остановлен');
  }

  /** Один шаг refresh-loop лидов: батч «живых» лидов из БД, обновление по ids. */
  private async refreshLeadsBatch(): Promise<void> {
    if (!this.inboundSyncEnabled) return;
    const startedAt = Date.now();
    const lookbackDate = new Date(Date.now() - this.leadsRefreshLookbackDays * DAY_MS);

    // Обновляем только «живых» лидов: последний контакт не старше lookback.
    // Сортировка по lastSyncedAt asc равномерно прокручивает их по кругу.
    const batch = await this.prisma.lead.findMany({
      where: {
        bsCustomerId: { not: null },
        lastContactAt: { gte: lookbackDate },
      },
      orderBy: { lastSyncedAt: 'asc' },
      take: this.leadsRefreshBatchSize,
      select: { bsCustomerId: true, lastSyncedAt: true },
    });

    if (batch.length === 0) {
      // Нет «живых» лидов для обновления — ждём подольше, чтобы не спамить в БД.
      await this.sleepBeforeNextBsRefresh(10_000);
      return;
    }

    const ids = batch
      .map((b) => b.bsCustomerId)
      .filter((id): id is number => id != null);
    const oldestSyncLagMs = startedAt - batch[0].lastSyncedAt.getTime();

    // Отдельно засекаем время самого запроса к BS (без учёта upsert в нашу БД).
    const apiStartedAt = Date.now();
    const customers = await this.api.getCustomersByIds(ids);
    if (!this.currentSyncSchedule().leadsEnabled) return;
    const apiMs = Date.now() - apiStartedAt;

    const returnedIds = new Set(customers.map((c) => c.id));
    const synced = await this.upsertLeads(customers);

    // Лиды, которых BS не вернул (удалены/недоступны), всё равно двигаем по очереди.
    const missingIds = ids.filter((id) => !returnedIds.has(id));
    if (missingIds.length > 0 && this.currentSyncSchedule().leadsEnabled) {
      await this.prisma.lead.updateMany({
        where: { bsCustomerId: { in: missingIds } },
        data: { lastSyncedAt: new Date() },
      });
    }

    const elapsedMs = Date.now() - startedAt;
    this.logger.debug(
      `Refresh лидов: обновлено ${synced}, пропущено (нет в BS) ${missingIds.length}, ` +
        `время запроса ${apiMs} мс, время батча ${elapsedMs} мс, лаг старейшего ${this.formatDuration(oldestSyncLagMs)}`,
    );
  }

  /** Upsert пачки клиентов в лиды; возвращает число успешно обработанных. */
  private async upsertLeads(customers: BsCustomer[]): Promise<number> {
    if (!this.currentSyncSchedule().leadsEnabled) return 0;
    let synced = 0;
    // Справочники имён обновляем один раз на весь батч (а не на каждого лида).
    await this.syncReferenceDictionaries(customers);
    for (const customer of customers) {
      if (!this.currentSyncSchedule().leadsEnabled) break;
      try {
        const leadId = await this.upsertLead(customer, false);
        if (leadId) synced++;
      } catch (err) {
        this.logger.error(
          `Синк лидов: не удалось обработать клиента #${customer?.id}: ${(err as Error).message}`,
        );
      }
    }
    return synced;
  }

  private formatDate(date: Date): string {
    const y = date.getUTCFullYear();
    const m = `${date.getUTCMonth() + 1}`.padStart(2, '0');
    const d = `${date.getUTCDate()}`.padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  // ─── Upsert-логика (общая для обоих процессов) ────────────────────────────

  /**
   * @param syncReferences обновлять ли справочники имён (source/salesChannel/tags)
   *   сразу для этого лида. В батч-обработке передаём `false`, а справочники
   *   обновляем один раз на весь батч через {@link syncReferenceDictionaries},
   *   чтобы не делать одинаковые upsert'ы по кругу на каждой записи.
   */
  async upsertLead(customer: BsCustomer | null, syncReferences = true): Promise<number | null> {
    if (!this.inboundSyncEnabled) return null;
    if (!customer?.id) return null;

    const fullName = (customer.fullName ?? '').trim() || null;
    // Order responses may omit email: don't erase a previously synced address.
    const email = customer.email === undefined ? undefined
      : typeof customer.email === 'string' ? customer.email.trim().toLowerCase() || null : null;
    const name = fullName ? fullName.split(/\s+/)[0] : null;
    // Менеджер клиента в BlueSales (customer.manager): имя + BS-id.
    const managerName = (customer.manager?.fullName ?? '').trim() || null;
    const managerId =
      typeof customer.manager?.id === 'number' ? customer.manager.id : null;
    const socialIds = leadSocialIds(customer);
    const vkDialogUrl = socialIds.vkUserId === undefined ? undefined
      : socialIds.vkUserId ? this.buildVkDialogUrl(customer) : null;
    const crmStatus = customer.crmStatus?.name ?? null;
    const firstContactAt = this.extractCustomerFirstContactAt(customer);
    const lastContactAt = this.extractCustomerLastContactAt(customer);
    // Источник и канал продаж храним по ID (как теги); имена — в справочниках.
    const sourcePair = this.extractCustomerSourcePair(customer);
    const salesChannelPair = this.extractCustomerSalesChannelPair(customer);
    const source = sourcePair?.bsSourceId ?? null;
    const salesChannel = salesChannelPair?.bsSalesChannelId ?? null;
    const marks = this.extractCustomerMarks(customer);
    const payments = customerPayments(customer);
    const tagReferences = this.extractCustomerTagReferences(customer);

    // При одиночном upsert сначала создаём записи справочника: relation connect
    // ниже должен ссылаться только на уже существующие теги.
    if (syncReferences) {
      await this.upsertTags(tagReferences);
      await this.upsertSourceName(sourcePair);
      await this.upsertSalesChannelName(salesChannelPair);
    }
    const tagConnections = tagReferences.map(({ bsTagId }) => ({ bsTagId }));
    const nextTagIds = tagConnections.map(({ bsTagId }) => bsTagId);
    const previous = await this.prisma.lead.findUnique({
      where: { bsCustomerId: customer.id },
      select: { tagIds: true },
    });

    if (!this.inboundSyncEnabled) return null;
    const lead = await this.prisma.lead.upsert({
      where: { bsCustomerId: customer.id },
      create: {
        bsCustomerId: customer.id,
        payments: typeof payments === 'string' ? payments : undefined,
        name,
        fullName,
        email,
        managerName,
        managerId,
        ...socialIds,
        vkDialogUrl,
        firstContactAt,
        lastContactAt,
        source,
        salesChannel,
        marks,
        tagIds: nextTagIds,
        tags: { connect: tagConnections },
        crmStatus,
        lastSyncedAt: new Date(),
      },
      update: {
        name,
        fullName,
        email,
        managerName,
        managerId,
        ...socialIds,
        vkDialogUrl,
        firstContactAt,
        lastContactAt,
        source,
        salesChannel,
        marks,
        tagIds: nextTagIds,
        tags: { set: tagConnections },
        crmStatus,
        lastSyncedAt: new Date(),
      },
    });

    // Seed existing leads too. A stale incoming snapshot must never hide a local payment.
    if (typeof payments === 'string' && payments) {
      await this.prisma.lead.updateMany({
        where: { id: lead.id, payments: '', paymentsSyncAt: null },
        data: { payments },
      });
    }

    // Менеджер ведения на заказе = менеджер карточки клиента. Loop лидов
    // обновляет клиента и по заказам вне refresh-окна, поэтому копируем сюда,
    // а не ждём следующего orders.get.
    // IS DISTINCT FROM: Prisma `NOT` / `{ not: value }` не выбирает NULL
    // (`NULL = 'имя'` → NULL, строка отбрасывается).
    if (!this.inboundSyncEnabled) return lead.id;
    await this.prisma.$executeRaw`
      UPDATE "Order"
      SET "deliveryManagerName" = ${managerName},
          "updatedAt" = NOW()
      WHERE "leadId" = ${lead.id}
        AND "deliveryManagerName" IS DISTINCT FROM ${managerName}
    `;

    // Назначение смотрит на локальные теги. Если направление появилось уже
    // после входа заказа в статус выдачи, повторно пробуем подобрать художника.
    if (previous && !sameTagIdSet(previous.tagIds, nextTagIds)) {
      await this.tryAutoAssignLeadOrders(lead.id);
    }

    return lead.id;
  }

  /**
   * Батч-обновление справочников имён BlueSales (источники, каналы продаж, теги)
   * для набора клиентов. Пары {id -> name} дедуплицируются по всему батчу, поэтому
   * вместо N×(1 источник + 1 канал + M тегов) upsert'ов на каждого лида делаем лишь
   * по одному upsert на каждый уникальный id. Это резко снижает число обращений к БД.
   */
  private async syncReferenceDictionaries(
    customers: Array<BsCustomer | null | undefined>,
  ): Promise<void> {
    if (!this.inboundSyncEnabled) return;
    const sources = new Map<string, string>();
    const salesChannels = new Map<string, string>();
    const tags = new Map<string, TagReference>();

    for (const customer of customers) {
      if (!customer) continue;
      const sourcePair = this.extractCustomerSourcePair(customer);
      if (sourcePair) sources.set(sourcePair.bsSourceId, sourcePair.name);
      const salesChannelPair = this.extractCustomerSalesChannelPair(customer);
      if (salesChannelPair) salesChannels.set(salesChannelPair.bsSalesChannelId, salesChannelPair.name);
      for (const tag of this.extractCustomerTagReferences(customer)) {
        const previous = tags.get(tag.bsTagId);
        tags.set(tag.bsTagId, {
          bsTagId: tag.bsTagId,
          name: tag.name ?? previous?.name ?? null,
          color: tag.color ?? previous?.color ?? null,
        });
      }
    }

    for (const [bsSourceId, name] of sources) {
      await this.upsertSourceName({ bsSourceId, name });
    }
    for (const [bsSalesChannelId, name] of salesChannels) {
      await this.upsertSalesChannelName({ bsSalesChannelId, name });
    }
    await this.upsertTags([...tags.values()]);
  }

  /** Актуализирует справочник имён источников BlueSales (bsSourceId -> name). */
  private async upsertSourceName(
    pair: { bsSourceId: string; name: string } | null,
  ): Promise<void> {
    if (!this.inboundSyncEnabled) return;
    if (!pair) return;
    await this.prisma.bluesalesSource.upsert({
      where: { bsSourceId: pair.bsSourceId },
      create: { bsSourceId: pair.bsSourceId, name: pair.name },
      update: { name: pair.name },
    });
  }

  /** Актуализирует справочник имён каналов продаж BlueSales (bsSalesChannelId -> name). */
  private async upsertSalesChannelName(
    pair: { bsSalesChannelId: string; name: string } | null,
  ): Promise<void> {
    if (!this.inboundSyncEnabled) return;
    if (!pair) return;
    await this.prisma.bluesalesSalesChannel.upsert({
      where: { bsSalesChannelId: pair.bsSalesChannelId },
      create: { bsSalesChannelId: pair.bsSalesChannelId, name: pair.name },
      update: { name: pair.name },
    });
  }

  /** Актуализирует накопительный справочник тегов BlueSales. */
  private async upsertTags(tags: TagReference[]): Promise<void> {
    if (!this.inboundSyncEnabled) return;
    for (const { bsTagId, name, color } of tags) {
      if (!this.inboundSyncEnabled) return;
      await this.prisma.bluesalesTag.upsert({
        where: { bsTagId },
        create: {
          bsTagId,
          name: name ?? `Тег #${bsTagId}`,
          color,
        },
        update: {
          ...(name ? { name } : {}),
          ...(color ? { color } : {}),
        },
      });
    }
  }

  /**
   * @param existing предвыбранная запись BluesalesOrderInfo (orderId по bsOrderId).
   *   Если передана (в т.ч. `null` = «точно нет»), пропускаем findUnique по bsOrderId.
   *   Если `undefined` — запись подгружается здесь (для одиночных вызовов).
   */
  async upsertOrder(
    bsOrder: BsOrder,
    leadId: number | null,
    existing?: { orderId: number } | null,
    statusObservedAt: Date = new Date(),
    artistUpdates?: Map<number, BsOrder> | null,
  ): Promise<void> {
    if (!this.inboundSyncEnabled) return;
    const orderNumber = this.resolveOrderNumber(bsOrder);
    const title = `Заказ номер ${orderNumber}`;
    const bsCreatedAt = this.parseDate(bsOrder.date);
    const crm = bsOrder.customer?.crmStatus ?? null;

    // Менеджер ведения — менеджер клиента в BlueSales.
    const deliveryManagerName = this.resolveDeliveryManagerName(bsOrder);
    // Менеджер оформления — кастомное поле заказа «Оформление».
    const onboardingManagerName = this.resolveOnboardingManagerName(bsOrder);

    const statusData = {
      orderStatusId: bsOrder.orderStatus?.id ?? null,
      orderStatus: bsOrder.orderStatus?.name ?? null,
      orderStatusObservedAt: statusObservedAt,
    };
    const infoData = {
      archiveMissingDays: 0,
      archiveLastMissingAt: null,
      bsCustomerId: bsOrder.customer?.id ?? null,
      bsNumber: orderNumber,
      crmStatusId: crm?.id ?? null,
      crmStatus: crm?.name ?? null,
      totalSum: bsOrder.totalSumMinusDiscount ?? null,
      prepaymentSum: this.extractPrepaymentSum(bsOrder),
      bsCreatedAt,
      rawPayload: bsOrder as unknown as Prisma.InputJsonValue,
      lastSyncedAt: new Date(),
    };

    const managerData = { deliveryManagerName, onboardingManagerName };

    // A BS read can race the response to orders.add. Attach by the creation
    // comment before the generic importer can create a second local card.
    const mvId = typeof bsOrder.internalComments === 'string'
      ? bsOrder.internalComments.match(/^Metavista: (MV-\d{6})\s*$/m)?.[1] : null;
    if (mvId && this.prisma.metavistaOrder) {
      const mv = await this.prisma.metavistaOrder.findUnique({ where: { externalId: mvId } });
      if (mv?.deletedAt && !mv.orderId) return;
      if (mv?.orderId) {
        if (mv.bsOrderId && mv.bsOrderId !== bsOrder.id) {
          this.logger.error(`Metavista ${mvId}: конфликт ID BlueSales; импорт дубля пропущен`);
          return;
        }
        await this.prisma.$transaction(async tx => {
          const info = await tx.bluesalesOrderInfo.findUnique({ where: { bsOrderId: bsOrder.id } });
          if (info && info.orderId !== mv.orderId) throw new Error(`Metavista ${mvId}: конфликт локальной карточки`);
          await tx.bluesalesOrderInfo.upsert({ where: { orderId: mv.orderId! },
            create: { orderId: mv.orderId!, bsOrderId: bsOrder.id }, update: {} });
          await tx.order.update({ where: { id: mv.orderId! }, data: { source: OrderSource.BLUESALES } });
          await tx.metavistaOrder.update({ where: { externalId: mvId }, data: { bsOrderId: bsOrder.id, exportState: mv.deletedAt ? 'DELETED' : 'EXPORTED' } });
        });
        existing = { orderId: mv.orderId };
      }
    }

    // В батч-режиме existing уже предвыбран (см. refreshBatch), иначе грузим здесь.
    const existingInfo =
      existing !== undefined
        ? existing
        : await this.prisma.bluesalesOrderInfo.findUnique({
            where: { bsOrderId: bsOrder.id },
            select: { orderId: true },
          });

    const statusName = bsOrder.orderStatus?.name ?? null;
    const closesSketch = await this.isClosesSketchStatus(
      bsOrder.orderStatus?.id ?? null,
    );

    if (existingInfo) {
      const sketchData = await this.resolveSketchTimestampUpdate(
        existingInfo.orderId,
        statusName,
        closesSketch,
      );
      const notifyStatus = await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`
          SELECT "orderId"
          FROM "BluesalesOrderInfo"
          WHERE "orderId" = ${existingInfo.orderId}
          FOR UPDATE
        `;
        const [currentInfo, pendingChanges, orderRow] = await Promise.all([
          tx.bluesalesOrderInfo.findUnique({
            where: { bsOrderId: bsOrder.id },
            select: {
              orderStatusObservedAt: true,
              orderStatusId: true,
              orderStatus: true,
            },
          }),
          tx.orderStatusChange.count({
            where: {
              orderId: existingInfo.orderId,
              state: {
                in: [
                  OrderStatusChangeState.PENDING,
                  OrderStatusChangeState.PROCESSING,
                  OrderStatusChangeState.RETRY,
                ],
              },
            },
          }),
          tx.order.findUnique({
            where: { id: existingInfo.orderId },
            select: { orderNumber: true },
          }),
        ]);
        // The admin may have paused import while this transaction waited for
        // a row lock or loaded the current local status.
        if (!this.inboundSyncEnabled) return null;
        const canApplyStatus =
          pendingChanges === 0 &&
          (!currentInfo?.orderStatusObservedAt ||
            currentInfo.orderStatusObservedAt.getTime() < statusObservedAt.getTime());
        // Таймер «сколько заказ в статусе» перезапускаем только на фактическом
        // переходе, а не на каждом синке, который подтверждает тот же статус.
        const statusChanged =
          currentInfo?.orderStatusId !== statusData.orderStatusId;

        await tx.bluesalesOrderInfo.update({
          where: { bsOrderId: bsOrder.id },
          data: {
            ...infoData,
            ...(canApplyStatus
              ? {
                  ...statusData,
                  ...(statusChanged
                    ? { orderStatusEnteredAt: statusObservedAt }
                    : {}),
                }
              : {}),
          },
        });
        if (canApplyStatus) {
          await trackRevisionStatusTransition(tx, existingInfo.orderId,
            currentInfo?.orderStatusId ?? null, statusData.orderStatusId, statusObservedAt);
        }
        await tx.order.update({
          where: { id: existingInfo.orderId },
          data: {
            ...managerData,
            ...(canApplyStatus ? sketchData : {}),
            ...(leadId ? { leadId } : {}),
          },
        });

        // Статус сменился на стороне BlueSales, а не у нас. Без записи в лог
        // такой переход невидим, и перебитое чужой рукой изменение менеджера
        // выглядит как «система не сохранила статус». Первичный импорт заказа
        // (прежнего статуса ещё нет) событием не считаем.
        if (
          canApplyStatus &&
          statusChanged &&
          currentInfo?.orderStatusId != null &&
          statusData.orderStatusId != null
        ) {
          await tx.orderEvent.create({
            data: {
              orderId: existingInfo.orderId,
              actorId: null,
              field: 'orderStatus',
              oldValue: currentInfo.orderStatus,
              newValue: statusData.orderStatus,
              meta: {
                oldId: currentInfo.orderStatusId,
                newId: statusData.orderStatusId,
                source: 'bluesales',
              },
              createdAt: statusObservedAt,
            },
          });
        }

        if (
          canApplyStatus &&
          statusChanged &&
          statusData.orderStatusId != null &&
          statusData.orderStatus &&
          orderRow
        ) {
          return {
            orderId: existingInfo.orderId,
            orderNumber: orderRow.orderNumber,
            statusId: statusData.orderStatusId,
            statusName: statusData.orderStatus,
          };
        }
        return null;
      });

      if (notifyStatus) {
        void this.notifications
          .notifyOrderStatus({
            orderId: notifyStatus.orderId,
            orderNumber: notifyStatus.orderNumber,
            statusId: notifyStatus.statusId,
            statusName: notifyStatus.statusName,
          })
          .catch((err) => {
            this.logger.error(
              `Не удалось создать уведомления о статусе заказа #${notifyStatus.orderId} из BS sync`,
              err instanceof Error ? err.stack : String(err),
            );
          });
        await this.tryAutoAssign(notifyStatus.orderId, notifyStatus.statusId);
      }
      await this.syncOrderArtistToBluesales(existingInfo.orderId, bsOrder, artistUpdates);
      return;
    }

    const sameNumber = await this.prisma.order.findUnique({ where: { orderNumber } });
    if (sameNumber) {
      // Поиск по bsOrderId выше мог вернуть null, хотя у локального заказа уже есть
      // BluesalesOrderInfo: это либо гонка параллельных циклов синка, либо конфликт
      // разных заказов BlueSales с одинаковым номером.
      const existingForOrder = await this.prisma.bluesalesOrderInfo.findUnique({
        where: { orderId: sameNumber.id },
        select: { orderId: true, bsOrderId: true },
      });
      if (existingForOrder) {
        if (existingForOrder.bsOrderId === bsOrder.id) {
          this.logger.warn(
            `Синк BS#${bsOrder.id}: связь с Order#${sameNumber.id} (номер ${orderNumber}) ` +
              'появилась после предварительной выборки; продолжаем как обновление',
          );
          await this.upsertOrder(
            bsOrder,
            leadId,
            { orderId: existingForOrder.orderId },
            statusObservedAt,
            artistUpdates,
          );
          return;
        }

        if (bsOrder.id < existingForOrder.bsOrderId) {
          this.logger.warn(
            `Синк BS#${bsOrder.id}: пропущен устаревший дубль номера ${orderNumber}; ` +
              `Order#${sameNumber.id} уже связан с более новым BS#${existingForOrder.bsOrderId}`,
          );
          return;
        }

        // BlueSales может пересоздать заказ, сохранив его номер. Чтобы два дубля не
        // переключали связь туда-сюда на каждом синке, приоритет детерминированно
        // получает запись с большим (более новым) bsOrderId.
        this.logger.warn(
          `Синк BS#${bsOrder.id}: найден более новый дубль номера ${orderNumber}; ` +
            `перепривязываем Order#${sameNumber.id} с BS#${existingForOrder.bsOrderId} ` +
            `на BS#${bsOrder.id}`,
        );
        if (!this.inboundSyncEnabled) return;
        await this.prisma.bluesalesOrderInfo.update({
          where: { orderId: sameNumber.id },
          data: { bsOrderId: bsOrder.id, archiveMissingDays: 0, archiveLastMissingAt: null },
        });
        await this.upsertOrder(
          bsOrder,
          leadId,
          { orderId: sameNumber.id },
          statusObservedAt,
          artistUpdates,
        );
        this.logger.log(
          `Синк BS#${bsOrder.id}: Order#${sameNumber.id} (номер ${orderNumber}) ` +
            `успешно перепривязан; прежний BS#${existingForOrder.bsOrderId} больше не является источником истины`,
        );
        return;
      }

      const sketchData = await this.resolveSketchTimestampUpdate(
        sameNumber.id,
        statusName,
        closesSketch,
      );
      if (!this.inboundSyncEnabled) return;
      try {
        await this.prisma.$transaction(async (tx) => {
          await tx.bluesalesOrderInfo.create({
            data: { ...infoData, ...statusData, orderStatusEnteredAt: statusObservedAt,
              bsOrderId: bsOrder.id, orderId: sameNumber.id },
          });
          await trackRevisionStatusTransition(tx, sameNumber.id, null,
            statusData.orderStatusId, statusObservedAt);
        });
      } catch (err) {
        if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== 'P2002') {
          throw err;
        }

        // Между findUnique и create другой цикл/экземпляр мог создать строку.
        // Перечитываем оба уникальных ключа и продолжаем только при точном совпадении.
        const [byBsOrderId, byOrderId] = await Promise.all([
          this.prisma.bluesalesOrderInfo.findUnique({
            where: { bsOrderId: bsOrder.id },
            select: { orderId: true, bsOrderId: true },
          }),
          this.prisma.bluesalesOrderInfo.findUnique({
            where: { orderId: sameNumber.id },
            select: { orderId: true, bsOrderId: true },
          }),
        ]);

        const recovered =
          byBsOrderId?.orderId === sameNumber.id &&
          byOrderId?.bsOrderId === bsOrder.id;
        if (recovered) {
          this.logger.warn(
            `Синк BS#${bsOrder.id}: обработана гонка создания BluesalesOrderInfo для ` +
              `Order#${sameNumber.id} (номер ${orderNumber}); продолжаем как обновление`,
          );
          await this.upsertOrder(
            bsOrder,
            leadId,
            { orderId: sameNumber.id },
            statusObservedAt,
            artistUpdates,
          );
          return;
        }

        // Конкурирующий синк мог успеть создать связь с другим дублем номера.
        // Повторный проход применит то же детерминированное правило приоритета.
        if (!byBsOrderId && byOrderId) {
          this.logger.warn(
            `Синк BS#${bsOrder.id}: после P2002 у Order#${sameNumber.id} обнаружен ` +
              `конкурирующий BS#${byOrderId.bsOrderId}; повторно определяем приоритет`,
          );
          await this.upsertOrder(bsOrder, leadId, null, statusObservedAt, artistUpdates);
          return;
        }

        const target = JSON.stringify(err.meta?.target ?? null);
        const message =
          `не удалось безопасно восстановиться после P2002 для BS#${bsOrder.id}, ` +
          `Order#${sameNumber.id} (номер ${orderNumber}, target=${target}): ` +
          `по bsOrderId найден Order#${byBsOrderId?.orderId ?? 'нет'}, ` +
          `по orderId найден BS#${byOrderId?.bsOrderId ?? 'нет'}`;
        this.logger.error(`Синк BlueSales: ${message}; автоматическая перепривязка запрещена`);
        throw new Error(message, { cause: err });
      }
      if (!this.inboundSyncEnabled) return;
      await this.prisma.order.update({
        where: { id: sameNumber.id },
        data: {
          ...managerData,
          ...sketchData,
          ...(leadId && sameNumber.leadId !== leadId ? { leadId } : {}),
        },
      });
      await this.tryAutoAssign(sameNumber.id, statusData.orderStatusId);
      await this.syncOrderArtistToBluesales(sameNumber.id, bsOrder, artistUpdates);
      return;
    }

    // Новый заказ: если он сразу приходит в статусе эскиза — проставляем метку.
    const newSketchData = computeSketchTimestampUpdate(
      statusName,
      {
        sketchStartedAt: null,
        sketchReadyAt: null,
      },
      closesSketch,
    );
    if (!this.inboundSyncEnabled) return;
    const created = await this.prisma.$transaction(async (tx) => {
      const order = await tx.order.create({
        data: {
          orderNumber,
          title,
          source: OrderSource.BLUESALES,
          leadId: leadId ?? undefined,
          ...managerData,
          ...newSketchData,
          bluesalesInfo: {
            create: {
              ...infoData,
              ...statusData,
              orderStatusEnteredAt: statusObservedAt,
              bsOrderId: bsOrder.id,
            },
          },
        },
        select: { id: true, orderNumber: true },
      });
      await trackRevisionStatusTransition(tx, order.id, null,
        statusData.orderStatusId, statusObservedAt);
      return order;
    });

    if (statusData.orderStatusId != null && statusData.orderStatus) {
      void this.notifications
        .notifyOrderStatus({
          orderId: created.id,
          orderNumber: created.orderNumber,
          statusId: statusData.orderStatusId,
          statusName: statusData.orderStatus,
        })
        .catch((err) => {
          this.logger.error(
            `Не удалось создать уведомления о новом заказе #${created.id} из BS sync`,
            err instanceof Error ? err.stack : String(err),
          );
        });
    }

    await this.tryAutoAssign(created.id, statusData.orderStatusId);
    await this.syncOrderArtistToBluesales(created.id, bsOrder, artistUpdates);
  }

  private crmArtistFieldIdCache?: {
    expiresAt: number;
    promise: Promise<number | null>;
  };

  private getCrmArtistFieldId(): Promise<number | null> {
    const configured = Number(this.config.get<string>('BLUESALES_CRM_ARTIST_FIELD_ID'));
    if (Number.isInteger(configured) && configured > 0) return Promise.resolve(configured);
    if (this.crmArtistFieldIdCache && this.crmArtistFieldIdCache.expiresAt > Date.now()) {
      return this.crmArtistFieldIdCache.promise;
    }
    // Пустое поле может отсутствовать в orders.get. Ищем его ID только в нашей БД.
    const promise = this.prisma.$queryRaw<Array<{ fieldId: string }>>`
      SELECT DISTINCT field->>'fieldId' AS "fieldId"
      FROM "BluesalesOrderInfo"
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof("rawPayload"->'customFields') = 'array'
          THEN "rawPayload"->'customFields' ELSE '[]'::jsonb END
      ) AS field
      WHERE LOWER(BTRIM(field->>'fieldName')) IN ('художник срм', 'художник crm')
      LIMIT 2
    `.then((rows) => {
      const id = rows.length === 1 ? Number(rows[0].fieldId) : NaN;
      return Number.isInteger(id) && id > 0 ? id : null;
    }).catch((error: unknown) => {
      this.crmArtistFieldIdCache = undefined;
      throw error;
    });
    this.crmArtistFieldIdCache = { expiresAt: Date.now() + 60_000, promise };
    return promise;
  }

  /** Ручное обновление отправляется сразу; массовый синк собирает пачку. */
  private async syncOrderArtistToBluesales(
    orderId: number,
    bsOrder: BsOrder,
    artistUpdates?: Map<number, BsOrder> | null,
  ): Promise<void> {
    // Archive refresh is inbound only. Never write old assignments back to BS.
    if (artistUpdates === null) return;
    if (artistUpdates) {
      artistUpdates.set(orderId, bsOrder);
      return;
    }
    await this.syncOrderArtistsToBluesales(new Map([[orderId, bsOrder]]));
  }

  /** Локальный художник — источник истины; пустое назначение BS не очищает. */
  private async syncOrderArtistsToBluesales(artistUpdates: Map<number, BsOrder>): Promise<void> {
    if (!artistUpdates.size) return;
    try {
      // Перечитываем назначения после автоназначения сразу для всех заказов.
      const orders = await this.prisma.order.findMany({
        where: { id: { in: [...artistUpdates.keys()] } },
        select: {
          id: true,
          sketchDesigner: { select: { name: true } },
          bluesalesInfo: { select: { bsOrderId: true } },
        },
      });
      const groups = new Map<string, { fieldId: number; name: string; ids: Set<number> }>();
      for (const order of orders) {
        const bsOrder = artistUpdates.get(order.id);
        const name = order.sketchDesigner?.name.trim();
        if (!bsOrder || !name || order.bluesalesInfo?.bsOrderId !== bsOrder.id) continue;
        const field = (bsOrder.customFields ?? []).find(
          (item) => ['художник срм', 'художник crm'].includes((item.fieldName ?? '').trim().toLowerCase()),
        );
        const remoteName = (field?.valueAsText ?? String(field?.value ?? '')).trim();
        if (remoteName === name) continue;
        const fieldId = field?.fieldId ?? await this.getCrmArtistFieldId();
        if (fieldId == null || !Number.isInteger(fieldId) || fieldId <= 0) {
          this.logger.error(`Не найден ID поля «Художник СРМ» для BS#${bsOrder.id}. Задайте BLUESALES_CRM_ARTIST_FIELD_ID`);
          continue;
        }
        const key = JSON.stringify([fieldId, name]);
        const group = groups.get(key) ?? { fieldId, name, ids: new Set<number>() };
        group.ids.add(bsOrder.id);
        groups.set(key, group);
      }
      for (const group of groups.values()) {
        const ids = [...group.ids];
        for (let offset = 0; offset < ids.length; offset += 500) {
          const batch = ids.slice(offset, offset + 500);
          try {
            await this.api.setOrdersCustomField(batch, group.fieldId, group.name, 'background');
          } catch (error) {
            // Следующий синк повторит сверку; другие пачки продолжаем обрабатывать.
            this.logger.error(
              `Не удалось отправить художника «${group.name}» в BS для ${batch.length} заказов`,
              error instanceof Error ? error.stack : String(error),
            );
          }
        }
      }
    } catch (error) {
      this.logger.error('Не удалось подготовить пачки художников для BlueSales',
        error instanceof Error ? error.stack : String(error));
    }
  }

  /**
   * Автоназначение художника не должно ронять синк заказа: заказ важнее, а
   * нераспределённый заказ назначается вручную.
   */
  private async tryAutoAssign(orderId: number, statusId: number | null) {
    try {
      await this.assignment.maybeAssign(orderId, statusId);
    } catch (err) {
      this.logger.error(
        `Не удалось автоматически назначить художника заказу #${orderId} из BS sync`,
        err instanceof Error ? err.stack : String(err),
      );
    }
  }

  /**
   * После смены тегов лида ещё раз вызываем автоназначение по его заказам.
   * `maybeAssign` сам отфильтрует статус, окно, уже занятого художника и
   * неоднозначное направление.
   */
  private async tryAutoAssignLeadOrders(leadId: number): Promise<void> {
    try {
      const orders = await this.prisma.order.findMany({
        where: {
          leadId,
          OR: [{ sketchDesignerId: null }, { revisionDesignerId: null }],
        },
        select: {
          id: true,
          bluesalesInfo: { select: { orderStatusId: true } },
        },
      });
      for (const order of orders) {
        await this.tryAutoAssign(order.id, order.bluesalesInfo?.orderStatusId ?? null);
      }
    } catch (err) {
      this.logger.error(
        `Не удалось автоматически назначить художников по лиду #${leadId} после смены тегов`,
        err instanceof Error ? err.stack : String(err),
      );
    }
  }

  /**
   * Вычисляет апдейт меток эскиза для существующего заказа при синке из BlueSales.
   * Дешёвый short-circuit: лишний запрос в БД делаем только когда статус относится
   * к циклу эскиза («Готовим эскиз» / «Эскиз готов»).
   */
  private async resolveSketchTimestampUpdate(
    orderId: number,
    statusName: string | null,
    closesSketch: boolean,
  ): Promise<Partial<SketchTimestamps>> {
    if (!isSketchTrackedStatus(statusName) && !closesSketch) {
      return {};
    }
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { sketchStartedAt: true, sketchReadyAt: true },
    });
    if (!order) {
      return {};
    }
    return computeSketchTimestampUpdate(statusName, order, closesSketch);
  }

  private async isClosesSketchStatus(statusId: number | null): Promise<boolean> {
    if (statusId === null) return false;

    const now = Date.now();
    const cached = this.closesSketchStatusCache;
    if (cached && cached.expiresAt > now) {
      return cached.ids.has(statusId);
    }

    if (!this.closesSketchStatusLoad) {
      this.closesSketchStatusLoad = this.prisma.bluesalesOrderStatus
        .findMany({
          where: { closesSketch: true },
          select: { bsOrderStatusId: true },
        })
        .then((statuses) => {
          const ids = new Set(statuses.map((status) => status.bsOrderStatusId));
          this.closesSketchStatusCache = {
            ids,
            expiresAt: Date.now() + 5_000,
          };
          return ids;
        })
        .finally(() => {
          this.closesSketchStatusLoad = null;
        });
    }

    return (await this.closesSketchStatusLoad).has(statusId);
  }

  // ─── Вспомогательные методы ───────────────────────────────────────────────

  /** Менеджер ведения = менеджер клиента в BlueSales (customer.manager). */
  private resolveDeliveryManagerName(bsOrder: BsOrder): string | null {
    const name = bsOrder.customer?.manager?.fullName ?? bsOrder.manager?.fullName;
    const trimmed = (name ?? '').trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  /** Менеджер оформления = кастомное поле заказа «Оформление». */
  private resolveOnboardingManagerName(bsOrder: BsOrder): string | null {
    const field = (bsOrder.customFields ?? []).find(
      (f) => (f.fieldName ?? '').trim().toLowerCase() === 'оформление',
    );
    const trimmed = (field?.valueAsText ?? '').trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  private resolveOrderNumber(bsOrder: BsOrder): string {
    const candidate =
      this.firstNonEmpty(bsOrder.internalNumber, bsOrder.externalNumber) ?? bsOrder.id;
    return String(candidate);
  }

  private firstNonEmpty(
    ...values: Array<number | string | null | undefined>
  ): number | string | null {
    for (const v of values) {
      if (v !== null && v !== undefined && String(v).trim() !== '') return v;
    }
    return null;
  }

  private extractCustomerFirstContactAt(customer: BsCustomer): Date | null {
    const value = this.pickString(
      customer['firstContactDate'],
      customer['dateFirstContact'],
      customer['firstContactAt'],
      customer['createdAt'],
      customer['creationDate'],
    );
    return this.parseDate(value);
  }

  private extractCustomerLastContactAt(customer: BsCustomer): Date | null {
    const value = this.pickString(
      customer['lastContactDate'],
      customer['dateLastContact'],
      customer['lastContactAt'],
      customer['lastActivityDate'],
    );
    return this.parseDate(value);
  }

  /**
   * «Источник» клиента в BlueSales — объект { id, name } (напр. { 237408, "avito" }).
   * Возвращает пару {bsSourceId, name} для лида и справочника, либо null.
   */
  private extractCustomerSourcePair(
    customer: BsCustomer,
  ): { bsSourceId: string; name: string } | null {
    const id = customer.source?.id;
    const name = (customer.source?.name ?? '').trim();
    if (id == null || !name) return null;
    return { bsSourceId: String(id), name };
  }

  /**
   * «Канал продаж» клиента в BlueSales — объект { id, name } (напр. { 194834, "ВКонтакте" }).
   * Возвращает пару {bsSalesChannelId, name} для лида и справочника, либо null.
   */
  private extractCustomerSalesChannelPair(
    customer: BsCustomer,
  ): { bsSalesChannelId: string; name: string } | null {
    const id = customer.salesChannel?.id;
    const name = (customer.salesChannel?.name ?? '').trim();
    if (id == null || !name) return null;
    return { bsSalesChannelId: String(id), name };
  }

  /** «Отметки» клиента в BlueSales — простая строка в поле shortNotes. */
  private extractCustomerMarks(customer: BsCustomer): string | null {
    const direct =
      customer['shortNotes'] ??
      customer['marks'] ??
      customer['mark'] ??
      customer['notes'] ??
      customer['note'];
    if (typeof direct === 'string') {
      const trimmed = direct.trim();
      return trimmed.length > 0 ? trimmed : null;
    }
    if (Array.isArray(direct)) {
      const rendered = direct
        .map((item) => (typeof item === 'string' ? item.trim() : String(item ?? '').trim()))
        .filter((item) => item.length > 0)
        .join(', ');
      return rendered.length > 0 ? rendered : null;
    }
    return null;
  }

  /** Полные данные тегов клиента для справочника и связи Lead.tags. */
  private extractCustomerTagReferences(customer: BsCustomer): TagReference[] {
    const tags = customer.tags;
    if (!Array.isArray(tags)) return [];
    const references = new Map<string, TagReference>();
    for (const tag of tags) {
      if (!tag || typeof tag !== 'object' || tag.id == null) continue;
      const bsTagId = String(tag.id);
      const name = (tag.name ?? '').trim() || null;
      const color = this.pickString(
        tag.color,
        tag.colour,
        tag.hexColor,
        tag.backgroundColor,
        tag.backColor,
        tag['background'],
      );
      references.set(bsTagId, { bsTagId, name, color });
    }
    return [...references.values()];
  }

  private extractPrepaymentSum(bsOrder: BsOrder): number | null {
    const candidate = this.pickNumber(
      bsOrder['prepaymentSum'],
      bsOrder['prepaidSum'],
      bsOrder['advanceSum'],
      bsOrder['downPaymentSum'],
      bsOrder['totalPrepayment'],
    );
    if (candidate !== null) return candidate;

    const fromCustomFields = (bsOrder.customFields ?? []).find((field) =>
      (field.fieldName ?? '').toLowerCase().includes('предоплат'),
    );
    return this.pickNumber(fromCustomFields?.value, fromCustomFields?.valueAsText);
  }

  private pickString(...values: unknown[]): string | null {
    for (const value of values) {
      if (typeof value !== 'string') continue;
      const trimmed = value.trim();
      if (trimmed.length > 0) return trimmed;
    }
    return null;
  }

  private pickNumber(...values: unknown[]): number | null {
    for (const value of values) {
      if (typeof value === 'number' && Number.isFinite(value)) return value;
      if (typeof value === 'string') {
        const normalized = value.trim().replace(',', '.');
        if (!normalized) continue;
        const parsed = Number(normalized);
        if (Number.isFinite(parsed)) return parsed;
      }
    }
    return null;
  }

  private buildVkDialogUrl(customer: BsCustomer): string | null {
    const userId = customer.vk?.id ? String(customer.vk.id) : null;
    if (!userId) return null;
    const groupId = customer.vk?.messagesGroupId
      ? String(customer.vk.messagesGroupId)
      : this.vkGroupId || null;
    if (!groupId) return null;
    return `https://vk.com/gim${groupId}?sel=${userId}`;
  }

  /** BlueSales отдаёт даты как "DD.MM.YYYY" (опц. " HH:mm:ss"). */
  private parseDate(value?: string | null): Date | null {
    if (!value) return null;
    const match = value.match(
      /^(\d{2})\.(\d{2})\.(\d{4})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?$/,
    );
    if (match) {
      const [, dd, mm, yyyy, hh = '0', min = '0', ss = '0'] = match;
      const parsed = new Date(
        Date.UTC(Number(yyyy), Number(mm) - 1, Number(dd), Number(hh), Number(min), Number(ss)),
      );
      return Number.isNaN(parsed.getTime()) ? null : parsed;
    }
    const fallback = new Date(value);
    return Number.isNaN(fallback.getTime()) ? null : fallback;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** Пересчитываем ночной множитель перед каждой паузой. */
  private sleepBeforeNextBsRefresh(baseMs: number): Promise<void> {
    return this.sleep(baseMs * this.currentSyncSchedule().pauseMultiplier);
  }

  private currentSyncSchedule(now = new Date()) {
    const schedule = getBluesalesSyncSchedule(now);
    return this.inboundSyncEnabled ? schedule : {
      ...schedule,
      phase: 'paused' as const,
      ordersEnabled: false,
      leadsEnabled: false,
    };
  }

  /** При x1.5 выполняем два запуска за три тика, при x3 — один за три. */
  private shouldRunScheduledSync(
    task: keyof typeof this.slowCronTicks,
    multiplier: BluesalesPauseMultiplier,
  ): boolean {
    const previous = this.slowCronTicks[task];
    const remaining = previous?.multiplier === multiplier ? previous.remaining : 0;
    const run = remaining <= 0;
    this.slowCronTicks[task] = { multiplier, remaining: remaining + (run ? multiplier : 0) - 1 };
    return run;
  }

  private formatDuration(ms: number): string {
    const totalSeconds = Math.max(0, Math.floor(ms / 1000));
    const days = Math.floor(totalSeconds / 86_400);
    const hours = Math.floor((totalSeconds % 86_400) / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;

    if (days > 0) return `${days}д ${hours}ч`;
    if (hours > 0) return `${hours}ч ${minutes}м`;
    if (minutes > 0) return `${minutes}м ${seconds}с`;
    return `${seconds}с`;
  }
}

type TagReference = {
  bsTagId: string;
  name: string | null;
  color: string | null;
};
