import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ProductionFilesService } from './production-files.service';
import { lifecycleEligible } from './order-lifecycle.policy';
import { StorageCleanupService } from '../storage/storage-cleanup.service';
import { productionOrderData } from './production-order-data';
import { deliveryTypeSql } from './delivery-type';
import { orderSizeFilter } from './order-size';
import { METAVISTA_SETTINGS } from '../metavista/metavista.config';
import {
  BluesalesOrderStatus,
  OrderSource,
  Prisma,
  Role,
  UserScope,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { UpdateOrderDto } from './dto/update-order.dto';
import { AuthUser } from '../auth/current-user.decorator';
import { OrderEventChange, OrderEventsService } from './order-events.service';
import { computeSketchTimestampUpdate } from './sketch-status';
import { trackRevisionStatusTransition } from './revision-status.service';
import { AssignmentService } from '../assignment/assignment.service';
import { BluesalesApiService } from '../bluesales/bluesales-api.service';
import { BluesalesSyncService } from '../bluesales/bluesales-sync.service';
import { NotificationsService } from '../notifications/notifications.service';
import { StorageService } from '../storage/storage.service';
import { AttachmentsService } from '../storage/attachments.service';
import { MAX_UPLOAD_BYTES } from '../storage/upload.config';
import { UpdateAttachmentPhotoSizeDto } from '../storage/dto/update-attachment-photo-size.dto';

const spainTag = { bsTagId: String(METAVISTA_SETTINGS.tagId) };
const visibleOrder: Prisma.OrderWhereInput = {
  OR: [{ metavista: { is: null } }, { metavista: { is: { deletedAt: null } } }],
};
const spainOrder: Prisma.OrderWhereInput = { lead: { is: { tags: { some: spainTag } } } };

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);
  private readonly textSearchCache = new Map<
    string,
    { expiresAt: number; promise: Promise<Map<number, OrderSearchMatch>> }
  >();

  constructor(
    private prisma: PrismaService,
    private orderEvents: OrderEventsService,
    private bsApi: BluesalesApiService,
    private bsSync: BluesalesSyncService,
    private storage: StorageService,
    private notifications: NotificationsService,
    private assignment: AssignmentService,
    private attachments: AttachmentsService,
    private productionFiles: ProductionFilesService,
    private storageCleanup: StorageCleanupService,
  ) {}

  private readonly userSelect = {
    id: true,
    name: true,
    username: true,
    role: true,
  } as const;

  async getSpainActivity() {
    const where = { AND: [visibleOrder, spainOrder] };
    const [order, revision] = await Promise.all([
      this.prisma.order.findFirst({ where, orderBy: { id: 'desc' }, select: { id: true } }),
      this.prisma.revision.findFirst({
        where: { order: { is: where } },
        orderBy: { id: 'desc' },
        select: { id: true },
      }),
    ]);
    return { orderId: order?.id ?? 0, revisionId: revision?.id ?? 0 };
  }

  /**
   * Пагинированная выборка заказов для ОДНОЙ колонки доски.
   * Колонка задаётся либо конкретным статусом заказа (`orderStatusId`), либо
   * флагом `noStatus` (заказы без статуса / без данных BlueSales). Поиск и
   * фильтры применяются на сервере, чтобы пагинация была корректной.
   */
  async findAll(params: {
    orderStatusId?: number;
    noStatus?: boolean;
    q?: string;
    deliveryManagers?: string[];
    onboardingManagers?: string[];
    sketchDesigners?: string[];
    revisionDesigners?: string[];
    ignoreDesigners?: boolean;
    withoutPinnedSketches?: boolean;
    onlyUrgent?: boolean;
    shippingDeadlineFrom?: string;
    shippingDeadlineTo?: string;
    deliveryTypes?: string[];
    sizes?: string[];
    systemTags?: string[];
    tagIds?: string[];
    country?: string;
    page?: number;
    limit?: number;
  }) {
    const sizeFilter = orderSizeFilter(params.sizes);
    const from = this.parseDeadlineFilterDate(params.shippingDeadlineFrom);
    const to = this.parseDeadlineFilterDate(params.shippingDeadlineTo);
    if (from && to && from > to) {
      throw new BadRequestException('Дата «До» должна быть не раньше даты «От»');
    }
    const and: Prisma.OrderWhereInput[] = [visibleOrder];
    if (params.country !== undefined) {
      if (params.country !== 'ru' && params.country !== 'es') {
        throw new BadRequestException('Неизвестная страна заказов');
      }
      and.push(params.country === 'es'
        ? spainOrder
        : { OR: [{ lead: { is: null } }, { lead: { is: { tags: { none: spainTag } } } }] });
    }
    if (params.tagIds?.length) {
      and.push({ lead: { is: { tags: { some: { bsTagId: { in: [...new Set(params.tagIds)] } } } } } });
    }
    if (params.systemTags?.length) {
      if (params.systemTags.some((kind) => !['ATTACHMENT_CLEANUP', 'AUTO_COMPLETE'].includes(kind))) {
        throw new BadRequestException('Неизвестная системная метка');
      }
      and.push({ systemTags: { some: { kind: { in: params.systemTags } } } });
    }

    if (params.noStatus) {
      // «Без статуса заказа»: либо у BlueSales-инфо пустой orderStatusId,
      // либо заказ вообще без BlueSales-инфо (ручной).
      and.push({
        OR: [
          { bluesalesInfo: { is: { orderStatusId: null } } },
          { bluesalesInfo: { is: null } },
        ],
      });
    } else if (
      params.orderStatusId !== undefined &&
      Number.isFinite(params.orderStatusId)
    ) {
      and.push({ bluesalesInfo: { is: { orderStatusId: params.orderStatusId } } });
    }

    const rawQuery = params.q?.trim();
    const q = rawQuery && (
      (rawQuery.match(/\d/g)?.length ?? 0) >= 4 ||
      Array.from(rawQuery).length >= 6
    ) ? rawQuery : null;
    let searchMatches = new Map<number, OrderSearchMatch>();
    if (q) {
      const exactOrder = await this.prisma.order.findUnique({
        where: { orderNumber: q },
        select: { id: true },
      });
      if (exactOrder) {
        and.push({ id: exactOrder.id });
      } else {
        if (Array.from(q).length >= 6) {
          searchMatches = await this.findTextMatches(q);
        }
        const or: Prisma.OrderWhereInput[] = [
          { orderNumber: { contains: q, mode: 'insensitive' } },
          { title: { contains: q, mode: 'insensitive' } },
        ];
        if (searchMatches.size > 0) {
          or.push({ id: { in: [...searchMatches.keys()] } });
        }
        and.push({ OR: or });
      }
    }

    if (params.deliveryManagers?.length) {
      and.push({ deliveryManagerName: { in: params.deliveryManagers } });
    }
    if (params.onboardingManagers?.length) {
      and.push({ onboardingManagerName: { in: params.onboardingManagers } });
    }
    // Для колонки «Готовим эскиз» фильтр по художникам может быть отключён
    // из настроек доски — тогда игнорируем оба фильтра художников.
    if (!params.ignoreDesigners) {
      if (params.sketchDesigners?.length) {
        and.push({ sketchDesigner: { is: { name: { in: params.sketchDesigners } } } });
      }
      if (params.revisionDesigners?.length) {
        and.push({ revisionDesigner: { is: { name: { in: params.revisionDesigners } } } });
      }
    }

    if (params.withoutPinnedSketches) {
      and.push({ pinnedSketches: { none: {} } });
    }

    if (params.onlyUrgent) {
      and.push({ lead: { is: { tags: { some: { name: { equals: 'Срочно', mode: 'insensitive' } } } } } });
    }

    if (sizeFilter) and.push(sizeFilter);

    if (from || to) {
      const matches = await this.prisma.$queryRaw<Array<{ orderId: number }>>`
        SELECT DISTINCT info."orderId"
        FROM "BluesalesOrderInfo" AS info
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(info."rawPayload"->'customFields') = 'array'
            THEN info."rawPayload"->'customFields' ELSE '[]'::jsonb END
        ) AS field
        CROSS JOIN LATERAL (
          SELECT CASE
            WHEN BTRIM(field->>'value') ~ '^[0-9]{2}[.][0-9]{2}[.][0-9]{4}$'
              THEN SUBSTRING(BTRIM(field->>'value'), 7, 4) || '-' ||
                   SUBSTRING(BTRIM(field->>'value'), 4, 2) || '-' ||
                   SUBSTRING(BTRIM(field->>'value'), 1, 2)
            WHEN BTRIM(field->>'value') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
              THEN BTRIM(field->>'value')
            ELSE NULL
          END AS deadline
        ) AS parsed
        WHERE LOWER(field->>'fieldName') LIKE '%дедлайн%'
          AND LOWER(field->>'fieldName') LIKE '%отправ%'
          AND parsed.deadline IS NOT NULL
          AND (${from}::text IS NULL OR parsed.deadline >= ${from}::text)
          AND (${to}::text IS NULL OR parsed.deadline <= ${to}::text)
      `;
      and.push({ id: { in: matches.map((match) => match.orderId) } });
    }

    if (params.deliveryTypes?.length) {
      const matches = await this.prisma.$queryRaw<Array<{ orderId: number }>>(Prisma.sql`
        SELECT info."orderId"
        FROM "BluesalesOrderInfo" AS info
        WHERE ${deliveryTypeSql} IN (${Prisma.join(params.deliveryTypes)})
      `);
      and.push({ id: { in: matches.map((match) => match.orderId) } });
    }

    const where: Prisma.OrderWhereInput = and.length > 0 ? { AND: and } : {};

    const limit = Math.min(Math.max(Math.trunc(params.limit ?? 50) || 50, 1), 100);
    const page = Math.max(Math.trunc(params.page ?? 1) || 1, 1);
    const skip = (page - 1) * limit;

    const [total, orders] = await Promise.all([
      this.prisma.order.count({ where }),
      this.prisma.order.findMany({
        where,
        orderBy: [
          { orderNumber: 'desc' },
          { id: 'desc' },
        ],
        skip,
        take: limit,
        include: {
          sketchDesigner: { select: this.userSelect },
          revisionDesigner: { select: this.userSelect },
          lead: {
            select: {
              tags: {
                where: { name: { equals: 'Срочно', mode: 'insensitive' } },
                select: { bsTagId: true },
                take: 1,
              },
            },
          },
          bluesalesInfo: {
            select: {
              orderStatusId: true,
              orderStatus: true,
              orderStatusEnteredAt: true,
              crmStatusId: true,
              crmStatus: true,
            },
          },
          statusChanges: {
            orderBy: { id: 'desc' },
            take: 1,
            select: { state: true, attempts: true, lastError: true },
          },
        },
      }),
    ]);

    const orderIds = orders.map((o) => o.id);
    const [statsById, lastMessageById] = await Promise.all([
      this.computeStatsBatch(orderIds),
      this.lastMessagesBatch(orderIds),
    ]);
    const items = orders.map((o) => ({
      ...this.buildOrderView(
        o,
        statsById.get(o.id) ?? { revisionCount: 0, openRevisions: 0, avgRevisionSeconds: null },
        lastMessageById.get(o.id) ?? null,
      ),
      searchMatch: searchMatches.get(o.id) ?? null,
    }));

    return {
      items,
      total,
      page,
      limit,
      hasMore: skip + orders.length < total,
    };
  }

  private parseDeadlineFilterDate(value?: string): string | null {
    if (!value) return null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      throw new BadRequestException('Дата дедлайна должна быть в формате YYYY-MM-DD');
    }
    const date = new Date(`${value}T00:00:00.000Z`);
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
      throw new BadRequestException('Некорректная дата дедлайна');
    }
    return value;
  }

  private findTextMatches(q: string): Promise<Map<number, OrderSearchMatch>> {
    const key = q.toLowerCase();
    const cached = this.textSearchCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.promise;

    // Доска запрашивает все колонки отдельно; общий короткий кэш не даёт
    // повторять полный текстовый поиск для каждой колонки и страницы.
    const promise = this.prisma.$queryRaw<
      Array<{ orderId: number; messageCount: number; comment: boolean }>
    >`
      SELECT matched."orderId",
             SUM(matched."messageCount")::int AS "messageCount",
             BOOL_OR(matched."comment") AS "comment"
      FROM (
        SELECT "orderId", COUNT(*)::int AS "messageCount", false AS "comment"
        FROM "Message"
        WHERE POSITION(LOWER(${q}) IN LOWER("body")) > 0
        GROUP BY "orderId"
        UNION ALL
        SELECT "orderId", 0 AS "messageCount", true AS "comment"
        FROM "BluesalesOrderInfo"
        WHERE POSITION(LOWER(${q}) IN LOWER("rawPayload"->>'internalComments')) > 0
      ) AS matched
      GROUP BY matched."orderId"
    `.then((matches) => new Map(matches.map((match) => [match.orderId, {
      messageCount: match.messageCount,
      comment: match.comment,
    }]))).catch((error: unknown) => {
      if (this.textSearchCache.get(key)?.promise === promise) {
        this.textSearchCache.delete(key);
      }
      throw error;
    });
    this.textSearchCache.set(key, { expiresAt: Date.now() + 9_000, promise });
    if (this.textSearchCache.size > 20) {
      this.textSearchCache.delete(this.textSearchCache.keys().next().value!);
    }
    return promise;
  }

  /**
   * Уникальные имена менеджеров ведения/оформления — для фильтров доски
   * (клиент больше не держит все заказы у себя, поэтому опции берём с сервера).
   */
  async getManagerOptions() {
    const [delivery, onboarding, deliveryTypes] = await Promise.all([
      this.prisma.order.findMany({
        where: { deliveryManagerName: { not: null } },
        distinct: ['deliveryManagerName'],
        select: { deliveryManagerName: true },
        orderBy: { deliveryManagerName: 'asc' },
      }),
      this.prisma.order.findMany({
        where: { onboardingManagerName: { not: null } },
        distinct: ['onboardingManagerName'],
        select: { onboardingManagerName: true },
        orderBy: { onboardingManagerName: 'asc' },
      }),
      this.prisma.$queryRaw<Array<{ deliveryType: string }>>(Prisma.sql`
        SELECT DISTINCT ${deliveryTypeSql} AS "deliveryType"
        FROM "BluesalesOrderInfo" AS info
        WHERE ${deliveryTypeSql} IS NOT NULL
        ORDER BY "deliveryType"
      `),
    ]);
    return {
      deliveryTypes: deliveryTypes.map((row) => row.deliveryType),
      deliveryManagers: delivery
        .map((o) => o.deliveryManagerName)
        .filter((n): n is string => !!n),
      onboardingManagers: onboarding
        .map((o) => o.onboardingManagerName)
        .filter((n): n is string => !!n),
    };
  }

  async getOrderStatusSync(ids: number[]) {
    const normalized = Array.from(
      new Set(ids.filter((id) => Number.isInteger(id) && id > 0)),
    ).slice(0, 200);
    if (normalized.length === 0) return [];

    const orders = await this.prisma.order.findMany({
      where: { id: { in: normalized } },
      select: {
        id: true,
        statusChanges: {
          orderBy: { id: 'desc' },
          take: 1,
          select: { state: true, attempts: true, lastError: true },
        },
      },
    });
    return orders.map((order) => ({
      orderId: order.id,
      orderStatusSync: this.serializeOrderStatusSync(order.statusChanges[0] ?? null),
    }));
  }

  async findOne(id: number) {
    const order = await this.prisma.order.findUnique({
      where: { id },
      include: {
        metavista: { include: { files: true } },
        systemTags: { orderBy: { markedAt: 'asc' } },
        printPhotos: { orderBy: { id: 'asc' } },
        pinnedSketches: {
          orderBy: { message: { createdAt: 'desc' } },
          include: {
            message: {
              select: {
                createdAt: true,
                _count: { select: { attachments: true } },
              },
            },
          },
        },
        sketchDesigner: { select: this.userSelect },
        revisionDesigner: { select: this.userSelect },
        lead: {
          select: {
            id: true,
            bsCustomerId: true,
            payments: true,
            name: true,
            fullName: true,
            vkDialogUrl: true,
            vkUserId: true,
            crmStatus: true,
            tags: {
              select: {
                bsTagId: true,
                name: true,
                color: true,
              },
              orderBy: { name: 'asc' },
            },
            lastSyncedAt: true,
          },
        },
        bluesalesInfo: {
          select: {
            bsOrderId: true,
            bsNumber: true,
            orderStatus: true,
            orderStatusId: true,
            orderStatusEnteredAt: true,
            crmStatus: true,
            crmStatusId: true,
            totalSum: true,
            bsCreatedAt: true,
            lastSyncedAt: true,
            rawPayload: true,
          },
        },
        statusChanges: {
          orderBy: { id: 'desc' },
          take: 1,
          select: { state: true, attempts: true, lastError: true },
        },
      },
    });
    if (!order) {
      throw new NotFoundException('Заказ не найден');
    }
    const base = await this.withStats(order);
    const articles = this.extractArticles(order.bluesalesInfo?.rawPayload);
    // rawPayload — тяжёлый JSON целого заказа BlueSales; наружу не отдаём,
    // из него отдаём только извлечённые поля карточки.
    const { rawPayload, ...bluesalesInfo } = order.bluesalesInfo ?? {};
    return {
      ...base,
      metavista: order.metavista ? {
        externalId: order.metavista.externalId,
        paymentStatus: order.metavista.paymentStatus,
        totalEur: order.metavista.totalEur == null ? null : Number(order.metavista.totalEur),
        exchangeRate: order.metavista.exchangeRate == null ? null : Number(order.metavista.exchangeRate),
        rateSource: order.metavista.rateSource,
        exportState: order.metavista.exportState,
        lastError: order.metavista.lastError,
        deletedAt: order.metavista.deletedAt,
        snapshot: order.metavista.snapshot,
        files: await Promise.all(order.metavista.files.map(async file => ({
          id: file.id, slot: file.slot, itemId: file.itemId, fileId: file.fileId,
          filename: file.filename, url: await this.storage.getUrl(file.objectKey),
        }))),
      } : null,
      systemTags: order.systemTags.map((tag) => ({
        ...tag,
        name: tag.kind === 'ATTACHMENT_CLEANUP' ? 'Вложения удалены' : 'Будет завершён',
        actionEnabled: process.env[tag.kind === 'ATTACHMENT_CLEANUP' ? 'ORDER_ATTACHMENT_CLEANUP_ENABLED' : 'ORDER_AUTO_COMPLETE_ENABLED'] === 'true',
        scheduledAt: tag.kind === 'ATTACHMENT_CLEANUP' ? new Date(tag.markedAt.getTime() + 7 * 24 * 60 * 60 * 1000) : null,
      })),
      finalSketchMessageId: order.pinnedSketches[0]?.messageId ?? null,
      pinnedSketches: this.serializePinnedSketches(order.pinnedSketches),
      printPhotos: await this.attachments.serialize(order.printPhotos.filter((photo) => photo.kind !== 'print-inscription')),
      printInscriptions: await this.attachments.serialize(order.printPhotos.filter((photo) => photo.kind === 'print-inscription')),
      source: order.source,
      dialogLink: order.dialogLink,
      deliveryManagerName: order.deliveryManagerName,
      onboardingManagerName: order.onboardingManagerName,
      sketchDesigner: order.sketchDesigner,
      revisionDesigner: order.revisionDesigner,
      lead: order.lead
        ? {
            ...order.lead,
            tags: order.lead.tags.map((tag) => ({
              id: tag.bsTagId,
              name: tag.name,
              color: tag.color,
            })),
          }
        : null,
      bluesalesInfo: order.bluesalesInfo
        ? { ...bluesalesInfo, ...this.extractOrderExtra(rawPayload) }
        : null,
      articles,
    };
  }

  async updatePrintPhotoSize(id: number, attachmentId: number, dto: UpdateAttachmentPhotoSizeDto) {
    throw new BadRequestException('В разделах файлов для печати нельзя устанавливать размер картины');
  }

  async downloadProductionImage(id: number, attachmentId: number, textSize?: string) {
    return this.productionFiles.download(id, attachmentId, textSize);
  }

  async productionFileStatus(id: number, attachmentId: number, textSize?: string, retry = false) {
    return this.productionFiles.status(id, attachmentId, textSize, retry);
  }

  async expediteProductionFile(id: number, attachmentId: number, textSize?: string) {
    return this.productionFiles.expedite(id, attachmentId, textSize);
  }

  /** Ставит актуализацию заказа из BlueSales в интерактивную очередь. */
  async requestBluesalesRefresh(id: number) {
    const order = await this.prisma.order.findUnique({
      where: { id },
      select: {
        id: true,
        source: true,
        bluesalesInfo: { select: { bsOrderId: true } },
      },
    });
    if (!order) {
      throw new NotFoundException('Заказ не найден');
    }
    if (order.source !== OrderSource.BLUESALES || !order.bluesalesInfo) {
      throw new BadRequestException('Заказ не связан с BlueSales');
    }
    if (!this.bsSync.canRefreshFromBluesales) {
      throw new BadRequestException('Синхронизация BlueSales отключена');
    }
    return this.bsSync.enqueueOrderRefresh(order.id);
  }

  /**
   * Достаёт список позиций заказа (артикул + название + количество + размер +
   * комментарий) из сырого ответа BlueSales (`rawPayload`). Структура ответа
   * BlueSales формально не типизирована, а названия полей варьируются, поэтому
   * позиции и их атрибуты ищем перебором вероятных ключей (как это уже
   * сделано для дат/сумм/источников в bluesales-sync.service).
   */
  private extractArticles(rawPayload: Prisma.JsonValue | null | undefined) {
    return productionOrderData.extractArticles(rawPayload);
  }

  /**
   * Поля карточки заказа из rawPayload BlueSales: доставка, комментарий,
   * срочность и дедлайн. Комментарий — только `internalComments` (менеджер).
   */
  private extractOrderExtra(rawPayload: Prisma.JsonValue | null | undefined): {
    deliveryService: string | null;
    deliveryType: string | null;
    comment: string | null;
    urgency: string | null;
    shippingDeadline: string | null;
  } {
    if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
      return {
        deliveryService: null,
        deliveryType: null,
        comment: null,
        urgency: null,
        shippingDeadline: null,
      };
    }
    const order = rawPayload as Record<string, unknown>;
    const delivery =
      order.delivery && typeof order.delivery === 'object'
        ? (order.delivery as Record<string, unknown>)
        : {};

    return {
      deliveryService: this.resolveDeliveryService(order.deliveryService),
      deliveryType: this.resolveDeliveryType(delivery),
      comment: this.pickString(order.internalComments),
      urgency: this.extractOrderCustomField(order, (name) => name.includes('срочност')),
      shippingDeadline: this.extractOrderCustomField(
        order,
        (name) => name.includes('дедлайн') && name.includes('отправ'),
      ),
    };
  }

  private resolveDeliveryService(value: unknown): string | null {
    if (value && typeof value === 'object') {
      const named = value as Record<string, unknown>;
      return this.pickString(named.name, named.title);
    }
    const code = this.pickNumber(value);
    if (code === 2) return 'Собственными силами';
    if (code === 5) return 'СДЭК';
    return this.pickString(value);
  }

  private resolveDeliveryType(delivery: Record<string, unknown>): string | null {
    const named = this.pickString(delivery.deliveryTypeName, delivery.typeName);
    if (named) return named;
    const code = this.pickNumber(delivery.deliveryType, delivery.type);
    if (code === 0) return 'Курьер';
    if (code === 1) return 'Самовывоз';
    if (code === 2) return 'Почта';
    if (code === 3) return 'Другой';
    return null;
  }

  private extractOrderCustomField(
    order: Record<string, unknown>,
    match: (fieldName: string) => boolean,
  ): string | null {
    const fields = Array.isArray(order.customFields) ? order.customFields : [];
    for (const raw of fields) {
      if (!raw || typeof raw !== 'object') continue;
      const field = raw as Record<string, unknown>;
      const fieldName = String(field.fieldName ?? '')
        .trim()
        .toLocaleLowerCase('ru-RU');
      if (!match(fieldName)) continue;
      const asText = this.pickString(field.valueAsText);
      if (asText) return asText;
      if (typeof field.value === 'boolean') return field.value ? 'Да' : 'Нет';
      const value = this.pickString(field.value);
      if (value) return value;
    }
    return null;
  }

  private pickString(...values: unknown[]): string | null {
    for (const value of values) {
      if (typeof value === 'string') {
        const trimmed = value.trim();
        if (trimmed.length > 0) return trimmed;
      } else if (typeof value === 'number' && Number.isFinite(value)) {
        return String(value);
      }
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

  async update(id: number, dto: UpdateOrderDto, actor: AuthUser) {
    const existing = await this.prisma.order.findUnique({
      where: { id },
      include: {
        printPhotos: { orderBy: { id: 'asc' } },
        pinnedSketches: { select: { messageId: true } },
        sketchDesigner: { select: { id: true, name: true } },
        revisionDesigner: { select: { id: true, name: true } },
      },
    });
    if (!existing) {
      throw new NotFoundException('Заказ не найден');
    }

    const touchesResponsible = this.touchesResponsibleFields(dto);
    if (touchesResponsible && !this.canChangeResponsible(actor)) {
      throw new ForbiddenException('Недостаточно прав для изменения ответственных');
    }

    const data: Prisma.OrderUpdateInput = {};
    const changes: OrderEventChange[] = [];

    if (dto.pinSketchMessageId !== undefined || dto.unpinSketchMessageId !== undefined) {
      const pinnedIds = new Set(existing.pinnedSketches.map((pin) => pin.messageId));
      const pinId = dto.pinSketchMessageId;
      const unpinId = dto.unpinSketchMessageId;
      if (pinId !== undefined) {
        const message = await this.prisma.message.findFirst({
          where: { id: pinId, orderId: id },
          select: { id: true },
        });
        if (!message) {
          throw new BadRequestException('Сообщение не найдено в этом заказе');
        }
      }
      const willPin = pinId !== undefined && pinId !== unpinId && !pinnedIds.has(pinId);
      const willUnpin = unpinId !== undefined && unpinId !== pinId && pinnedIds.has(unpinId);
      if (willPin || willUnpin) {
        data.pinnedSketches = {
          ...(willPin && pinId !== undefined ? { create: { messageId: pinId } } : {}),
          ...(willUnpin ? { deleteMany: { messageId: unpinId } } : {}),
        };
      }
      if (willPin) {
        changes.push({
          field: 'pinnedSketch',
          oldValue: null,
          newValue: `Сообщение #${pinId}`,
        });
      }
      if (willUnpin) {
        changes.push({
          field: 'pinnedSketch',
          oldValue: `Сообщение #${unpinId}`,
          newValue: null,
        });
      }
    }

    if (dto.printPhotoKeys !== undefined || dto.printInscriptionKeys !== undefined || dto.removePrintPhotoIds !== undefined) {
      const removeIds = [...new Set(dto.removePrintPhotoIds ?? [])];
      const existingIds = new Set(existing.printPhotos.map((photo) => photo.id));
      if (removeIds.some((photoId) => !existingIds.has(photoId))) {
        throw new BadRequestException('Фото для печати не найдено в этом заказе');
      }
      const inscriptionKeys = new Set(dto.printInscriptionKeys ?? []);
      if ((dto.printPhotoKeys ?? []).some((key) => inscriptionKeys.has(key))) throw new BadRequestException('Файл нельзя одновременно добавить в два раздела печати');
      const keys = [...new Set([...(dto.printPhotoKeys ?? []), ...inscriptionKeys])];
      const photos = await Promise.all(keys.map(async (key) => {
        const stat = await this.storage.stat(key);
        if (!stat) throw new BadRequestException('Загруженный файл не найден');
        const supported = stat.mimeType?.startsWith('image/') ||
          stat.mimeType === 'application/pdf' || /\.(heic|heif|pdf|dng)$/i.test(key);
        if (!supported) throw new BadRequestException('Прикрепите изображение, PDF или DNG');
        if (stat.size > MAX_UPLOAD_BYTES) throw new BadRequestException('Файл превышает допустимый размер');
        return {
          objectKey: key,
          filename: key.substring(key.lastIndexOf('/') + 1),
          mimeType: stat.mimeType,
          size: stat.size,
          ...stat.previews,
          kind: inscriptionKeys.has(key) ? 'print-inscription' : 'print-photo',
        };
      }));
      // Add/remove only the requested attachments: concurrent additions stay intact.
      if (photos.length || removeIds.length) {
        data.printPhotos = {
          ...(photos.length ? { create: photos } : {}),
          ...(removeIds.length ? { deleteMany: { id: { in: removeIds } } } : {}),
        };
      }
      const remaining = existing.printPhotos.filter((photo) => !removeIds.includes(photo.id));
      changes.push({
        field: 'printPhoto',
        oldValue: existing.printPhotos.map((photo) => photo.filename).join(', ') || null,
        newValue: [...remaining, ...photos].map((photo) => photo.filename).join(', ') || null,
      });
    }

    if (dto.orderNumber !== undefined) {
      const orderNumber = dto.orderNumber.trim();
      if (orderNumber !== existing.orderNumber) {
        const conflict = await this.prisma.order.findUnique({
          where: { orderNumber },
        });
        if (conflict) {
          throw new ConflictException('Заказ с таким номером уже существует');
        }
        changes.push({
          field: 'orderNumber',
          oldValue: existing.orderNumber,
          newValue: orderNumber,
        });
      }
      data.orderNumber = orderNumber;
    }

    if (dto.title !== undefined) {
      const title = dto.title.trim();
      const nextTitle = title.length > 0 ? title : null;
      if (nextTitle !== existing.title) {
        changes.push({ field: 'title', oldValue: existing.title, newValue: nextTitle });
      }
      data.title = nextTitle;
    }

    if (dto.note !== undefined) {
      const note = (dto.note ?? '').trim();
      const nextNote = note.length > 0 ? note : null;
      if (nextNote !== existing.note) {
        changes.push({ field: 'note', oldValue: existing.note, newValue: nextNote });
      }
      data.note = nextNote;
    }

    if (dto.dialogLink !== undefined) {
      const dialogLink = (dto.dialogLink ?? '').trim();
      const nextDialogLink = dialogLink.length > 0 ? dialogLink : null;
      if (nextDialogLink !== existing.dialogLink) {
        changes.push({
          field: 'dialogLink',
          oldValue: existing.dialogLink,
          newValue: nextDialogLink,
        });
      }
      data.dialogLink = nextDialogLink;
    }

    if (dto.sketchStartedAt !== undefined || dto.sketchReadyAt !== undefined) {
      const nextStartedAt =
        dto.sketchStartedAt !== undefined
          ? dto.sketchStartedAt === null
            ? null
            : new Date(dto.sketchStartedAt)
          : existing.sketchStartedAt;
      const nextReadyAt =
        dto.sketchReadyAt !== undefined
          ? dto.sketchReadyAt === null
            ? null
            : new Date(dto.sketchReadyAt)
          : existing.sketchReadyAt;

      if (nextStartedAt && nextReadyAt && nextReadyAt < nextStartedAt) {
        throw new BadRequestException('Дата готовности эскиза не может быть раньше даты начала');
      }

      if (dto.sketchStartedAt !== undefined) {
        if (nextStartedAt?.getTime() !== existing.sketchStartedAt?.getTime()) {
          changes.push({
            field: 'sketchStartedAt',
            oldValue: existing.sketchStartedAt?.toISOString() ?? null,
            newValue: nextStartedAt?.toISOString() ?? null,
          });
        }
        data.sketchStartedAt = nextStartedAt;
      }

      if (dto.sketchReadyAt !== undefined) {
        if (nextReadyAt?.getTime() !== existing.sketchReadyAt?.getTime()) {
          changes.push({
            field: 'sketchReadyAt',
            oldValue: existing.sketchReadyAt?.toISOString() ?? null,
            newValue: nextReadyAt?.toISOString() ?? null,
          });
        }
        data.sketchReadyAt = nextReadyAt;
      }
    }

    if (dto.sketchDesignerId !== undefined) {
      const next = await this.validateAssigneeRole(
        dto.sketchDesignerId,
        Role.SKETCH_DESIGNER,
        'Художник эскиза',
      );
      const nextId = next?.id ?? null;
      if (nextId !== existing.sketchDesignerId) {
        changes.push({
          field: 'sketchDesigner',
          oldValue: existing.sketchDesigner?.name ?? null,
          newValue: next?.name ?? null,
          meta: { oldId: existing.sketchDesignerId, newId: nextId },
        });
      }
      data.sketchDesigner =
        nextId === null ? { disconnect: true } : { connect: { id: nextId } };
    }

    if (dto.revisionDesignerId !== undefined) {
      const next = await this.validateAssigneeRole(
        dto.revisionDesignerId,
        Role.REVISION_DESIGNER,
        'Художник правок',
      );
      const nextId = next?.id ?? null;
      if (nextId !== existing.revisionDesignerId) {
        changes.push({
          field: 'revisionDesigner',
          oldValue: existing.revisionDesigner?.name ?? null,
          newValue: next?.name ?? null,
          meta: { oldId: existing.revisionDesignerId, newId: nextId },
        });
      }
      data.revisionDesigner =
        nextId === null ? { disconnect: true } : { connect: { id: nextId } };
    }

    const removingPhotos = (dto.removePrintPhotoIds?.length ?? 0) > 0;
    if (removingPhotos || dto.unpinSketchMessageId !== undefined) {
      await this.prisma.$transaction(async (tx) => {
        if (removingPhotos) await this.productionFiles.scheduleDeletion(tx, {
          orderId: id, attachmentId: { in: dto.removePrintPhotoIds },
        });
        if (dto.unpinSketchMessageId !== undefined) await this.productionFiles.scheduleDeletion(tx, {
          orderId: id, attachment: { messageId: dto.unpinSketchMessageId, printPhotoOrderId: null },
        });
        await tx.order.update({ where: { id }, data });
      });
      void this.storageCleanup.processBatch();
    } else {
      await this.prisma.order.update({ where: { id }, data });
    }
    try { await this.productionFiles.queueOrder(id, dto.productionTextSize, 'order_update', [...(dto.printPhotoKeys ?? []), ...(dto.printInscriptionKeys ?? [])]); }
    catch (error) { this.logger.warn(`Очередь производства заказа #${id} будет восстановлена в фоне: ${error.message}`); }
    await this.orderEvents.record(id, actor.id, changes);
    return this.findOne(id);
  }

  async getAssignees() {
    const users = await this.prisma.user.findMany({
      where: {
        deletedAt: null,
        role: {
          in: [Role.MANAGER, Role.SKETCH_DESIGNER, Role.REVISION_DESIGNER],
        },
      },
      orderBy: [{ role: 'asc' }, { name: 'asc' }],
      select: this.userSelect,
    });
    return {
      managers: users.filter((user) => user.role === Role.MANAGER),
      sketchDesigners: users.filter((user) => user.role === Role.SKETCH_DESIGNER),
      revisionDesigners: users.filter(
        (user) => user.role === Role.REVISION_DESIGNER,
      ),
    };
  }

  async getOrderStatuses() {
    // Текущие статусы, реально встречающиеся среди синхронизированных заказов.
    const grouped = await this.prisma.bluesalesOrderInfo.groupBy({
      by: ['orderStatusId', 'orderStatus'],
      where: {
        orderStatusId: { not: null },
        orderStatus: { not: null },
      },
      orderBy: [{ orderStatus: 'asc' }],
    });

    const fromOrders = grouped
      .filter((s) => s.orderStatusId !== null && s.orderStatus !== null)
      .map((s) => ({
        id: s.orderStatusId as number,
        name: s.orderStatus as string,
      }));

    // Актуализируем накопительный справочник: если постгрес вернул статус,
    // которого ещё нет в справочнике (или у него изменилось имя) — фиксируем его.
    // Благодаря этому статус остаётся в списке даже когда в нём сейчас 0 заказов.
    if (fromOrders.length > 0) {
      const maxSortOrder = await this.prisma.bluesalesOrderStatus.aggregate({
        _max: { sortOrder: true },
      });
      const nextSortOrder = (maxSortOrder._max.sortOrder ?? -1) + 1;

      await this.prisma.$transaction(
        fromOrders.map((s, index) =>
          this.prisma.bluesalesOrderStatus.upsert({
            where: { bsOrderStatusId: s.id },
            create: {
              bsOrderStatusId: s.id,
              name: s.name,
              sortOrder: nextSortOrder + index,
            },
            update: { name: s.name },
          }),
        ),
      );
    }

    // Возвращаем объединение: полный справочник (он уже включает всё, что вернул
    // постгрес, плюс ранее накопленные статусы без активных заказов).
    const dictionary = await this.prisma.bluesalesOrderStatus.findMany({
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });

    return dictionary.map((s) => this.serializeOrderStatus(s));
  }

  async reorderOrderStatuses(orderedIds: number[]) {
    const statuses = await this.prisma.bluesalesOrderStatus.findMany({
      select: { bsOrderStatusId: true },
    });
    const existingIds = new Set(statuses.map((status) => status.bsOrderStatusId));

    if (
      orderedIds.length !== existingIds.size ||
      orderedIds.some((id) => !existingIds.has(id))
    ) {
      throw new BadRequestException(
        'Список должен содержать все статусы заказов ровно по одному разу',
      );
    }

    await this.prisma.$transaction(
      orderedIds.map((id, sortOrder) =>
        this.prisma.bluesalesOrderStatus.update({
          where: { bsOrderStatusId: id },
          data: { sortOrder },
        }),
      ),
    );

    const dictionary = await this.prisma.bluesalesOrderStatus.findMany({
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });

    return dictionary.map((status) => this.serializeOrderStatus(status));
  }

  /**
   * Настройки таймера «сколько заказ находится в статусе»: галочка отображения
   * и порог в минутах, после которого таймер на карточке краснеет.
   * Порог сохраняем даже при выключенной галочке, чтобы его не приходилось
   * вводить заново после повторного включения.
   */
  async updateOrderStatusSettings(
    id: number,
    settings: {
      showTimeInStatus: boolean;
      alertAfterMinutes: number | null;
      closesSketch?: boolean;
      assignSketchDesigner?: boolean;
      assignRevisionDesigner?: boolean;
    },
  ) {
    const status = await this.prisma.bluesalesOrderStatus.findUnique({
      where: { bsOrderStatusId: id },
      select: { bsOrderStatusId: true },
    });
    if (!status) {
      throw new NotFoundException('Статус заказа не найден');
    }

    const updated = await this.prisma.bluesalesOrderStatus.update({
      where: { bsOrderStatusId: id },
      data: {
        showTimeInStatus: settings.showTimeInStatus,
        alertAfterMinutes: settings.alertAfterMinutes,
        ...(settings.closesSketch !== undefined
          ? { closesSketch: settings.closesSketch }
          : {}),
        ...(settings.assignSketchDesigner !== undefined
          ? { assignSketchDesigner: settings.assignSketchDesigner }
          : {}),
        ...(settings.assignRevisionDesigner !== undefined
          ? { assignRevisionDesigner: settings.assignRevisionDesigner }
          : {}),
      },
    });

    return this.serializeOrderStatus(updated);
  }

  private serializeOrderStatus(status: BluesalesOrderStatus) {
    return {
      id: status.bsOrderStatusId,
      name: status.name,
      sortOrder: status.sortOrder,
      showTimeInStatus: status.showTimeInStatus,
      alertAfterMinutes: status.alertAfterMinutes,
      closesSketch: status.closesSketch,
      assignSketchDesigner: status.assignSketchDesigner,
      assignRevisionDesigner: status.assignRevisionDesigner,
    };
  }

  async getTags() {
    const tags = await this.prisma.bluesalesTag.findMany({
      orderBy: [{ name: 'asc' }],
      select: {
        bsTagId: true,
        name: true,
        color: true,
      },
    });

    return tags.map((tag) => ({
      id: tag.bsTagId,
      name: tag.name,
      color: tag.color,
    }));
  }

  async getCrmStatuses() {
    const grouped = await this.prisma.bluesalesOrderInfo.groupBy({
      by: ['crmStatusId', 'crmStatus'],
      where: {
        crmStatusId: { not: null },
        crmStatus: { not: null },
      },
      orderBy: [{ crmStatus: 'asc' }],
    });

    return grouped
      .filter((s) => s.crmStatusId !== null && s.crmStatus !== null)
      .map((s) => ({
        id: s.crmStatusId as number,
        name: s.crmStatus as string,
      }));
  }

  async updateOrderStatus(
    id: number, statusId: number, actor?: AuthUser,
    guard?: { expectedStatusId: number | null; lifecycle?: boolean },
  ) {
    const [order, targetStatus] = await Promise.all([
      this.prisma.order.findUnique({
        where: { id },
        select: {
          id: true,
          orderNumber: true,
          source: true,
          bluesalesInfo: { select: { orderId: true } },
        },
      }),
      this.prisma.bluesalesOrderStatus.findUnique({
        where: { bsOrderStatusId: statusId },
        select: { name: true, closesSketch: true },
      }),
    ]);

    if (!order) {
      throw new NotFoundException('Заказ не найден');
    }
    if (!order.bluesalesInfo || order.source !== OrderSource.BLUESALES) {
      throw new BadRequestException('Для этого заказа недоступно изменение статуса заказа');
    }
    if (!targetStatus) {
      throw new BadRequestException('Неизвестный статус заказа BlueSales');
    }

    let statusChanged = false;
    await this.prisma.$transaction(async (tx) => {
      // Сериализуем быстрые изменения одного заказа, чтобы delta всегда содержала
      // фактический предыдущий локальный статус.
      await tx.$queryRaw`
        SELECT "orderId"
        FROM "BluesalesOrderInfo"
        WHERE "orderId" = ${id}
        FOR UPDATE
      `;

      const current = await tx.order.findUnique({
        where: { id },
        select: {
          sketchStartedAt: true,
          sketchReadyAt: true,
          bluesalesInfo: {
            select: { orderStatusId: true, orderStatus: true, rawPayload: true },
          },
        },
      });
      if (!current?.bluesalesInfo) {
        throw new BadRequestException('Для этого заказа недоступно изменение статуса заказа');
      }

      const prevStatusId = current.bluesalesInfo.orderStatusId;
      if (guard && prevStatusId !== guard.expectedStatusId) {
        if (guard.lifecycle) return;
        throw new ConflictException('Статус заказа уже изменился');
      }
      if (guard?.lifecycle && !lifecycleEligible(prevStatusId, current.bluesalesInfo.rawPayload, new Date(), true)) return;
      const prevStatusName = current.bluesalesInfo.orderStatus;
      if (prevStatusId === statusId) return;

      statusChanged = true;
      const sketchUpdate = computeSketchTimestampUpdate(
        targetStatus.name,
        current,
        targetStatus.closesSketch,
      );
      const eventData = this.orderEvents.buildCreateManyData(id, actor?.id ?? null, [
        {
          field: 'orderStatus',
          oldValue: prevStatusName,
          newValue: targetStatus.name,
          meta: { oldId: prevStatusId, newId: statusId },
        },
      ]);

      const changedAt = new Date();
      await tx.bluesalesOrderInfo.update({
        where: { orderId: id },
        data: {
          orderStatusId: statusId,
          orderStatus: targetStatus.name,
          orderStatusEnteredAt: changedAt,
          // Метка наблюдения нужна и для ручного изменения: иначе синк судит о
          // свежести только по активным задачам очереди, а они исчезают через
          // пару секунд после доставки статуса в BlueSales.
          orderStatusObservedAt: changedAt,
        },
      });
      await trackRevisionStatusTransition(tx, id, prevStatusId, statusId, changedAt);
      // Даже если метки не меняются, update поднимает Order.updatedAt и карточку
      // с новым статусом наверх доски.
      await tx.order.update({
        where: { id },
        data: { ...sketchUpdate, updatedAt: new Date() },
      });
      await tx.orderStatusChange.create({
        data: {
          orderId: id,
          actorId: actor?.id ?? null,
          fromStatusId: prevStatusId,
          fromStatusName: prevStatusName,
          toStatusId: statusId,
          toStatusName: targetStatus.name,
        },
      });
      // Новый пользовательский переход не обгоняет предыдущие (FIFO), но должен
      // немедленно разбудить старую RETRY-задачу этого заказа, а не ждать backoff.
      await tx.orderStatusChange.updateMany({
        where: {
          orderId: id,
          state: 'RETRY',
          nextAttemptAt: { gt: new Date() },
        },
        data: { nextAttemptAt: new Date() },
      });
      if (eventData.length > 0) {
        await tx.orderEvent.createMany({ data: eventData });
      }
    });

    if (statusChanged) {
      if (guard?.lifecycle) {
        const { expectedStatusId } = guard;
        this.logger.log(`Lifecycle ${JSON.stringify({ event: 'auto_complete', orderId: id, orderNumber: order.orderNumber, fromStatusId: expectedStatusId, toStatusId: statusId, toStatus: targetStatus.name, bluesalesSync: 'queued' })}`);
      }
      void this.notifications
        .notifyOrderStatus({
          orderId: id,
          orderNumber: order.orderNumber,
          statusId,
          statusName: targetStatus.name,
          excludeUserId: actor?.id ?? null,
        })
        .catch((err) => {
          this.logger.error(
            `Не удалось создать уведомления о статусе заказа #${id}`,
            err instanceof Error ? err.stack : String(err),
          );
        });

      // Ждём назначения, чтобы в ответе уже был подобранный художник.
      await this.assignment.maybeAssign(id, statusId).catch((err) => {
        this.logger.error(
          `Не удалось автоматически назначить художника заказу #${id}`,
          err instanceof Error ? err.stack : String(err),
        );
      });
    }

    return this.findOne(id);
  }

  /**
   * Сохраняет менеджерский комментарий заказа в BlueSales (`internalComments`)
   * и сразу пишет его в rawPayload, чтобы карточка не ждала следующий синк.
   */
  async updateComment(id: number, comment: string, actor?: AuthUser) {
    const nextComment = comment.trim();
    const order = await this.prisma.order.findUnique({
      where: { id },
      select: {
        id: true,
        source: true,
        bluesalesInfo: {
          select: { bsOrderId: true, rawPayload: true },
        },
      },
    });
    if (!order) {
      throw new NotFoundException('Заказ не найден');
    }
    if (order.source !== OrderSource.BLUESALES || !order.bluesalesInfo) {
      throw new BadRequestException('Комментарий доступен только для заказов BlueSales');
    }
    if (!this.bsApi.isConfigured) {
      throw new BadRequestException('Синхронизация BlueSales отключена');
    }

    const raw =
      order.bluesalesInfo.rawPayload &&
      typeof order.bluesalesInfo.rawPayload === 'object' &&
      !Array.isArray(order.bluesalesInfo.rawPayload)
        ? (order.bluesalesInfo.rawPayload as Record<string, unknown>)
        : {};
    const prevComment = this.pickString(raw.internalComments);
    const nextStored = nextComment || null;
    if (prevComment === nextStored) {
      return this.findOne(id);
    }

    await this.bsApi.setOrderInternalComments(order.bluesalesInfo.bsOrderId, nextComment);

    const eventData = this.orderEvents.buildCreateManyData(id, actor?.id ?? null, [
      {
        field: 'comment',
        oldValue: prevComment,
        newValue: nextStored,
      },
    ]);
    await this.prisma.$transaction([
      this.prisma.bluesalesOrderInfo.update({
        where: { orderId: id },
        data: {
          rawPayload: { ...raw, internalComments: nextComment } as Prisma.InputJsonValue,
        },
      }),
      this.prisma.order.update({
        where: { id },
        data: { updatedAt: new Date() },
      }),
      ...(eventData.length > 0
        ? [this.prisma.orderEvent.createMany({ data: eventData })]
        : []),
    ]);

    return this.findOne(id);
  }

  async updateCrmStatus(
    id: number,
    crmStatusId: number | null,
    crmStatus: string | null,
    actor?: AuthUser,
  ) {
    const order = await this.prisma.order.findUnique({
      where: { id },
      select: {
        id: true,
        source: true,
        bluesalesInfo: {
          select: {
            orderId: true,
            crmStatusId: true,
            crmStatus: true,
          },
        },
      },
    });
    if (!order) {
      throw new NotFoundException('Заказ не найден');
    }
    if (!order.bluesalesInfo) {
      throw new BadRequestException(
        'Для этого заказа недоступно изменение CRM-статуса',
      );
    }

    let nextCrmStatusId = crmStatusId;
    let nextCrmStatus = crmStatus;
    if (nextCrmStatusId !== null && (!nextCrmStatus || !nextCrmStatus.trim())) {
      const known = await this.prisma.bluesalesOrderInfo.findFirst({
        where: {
          crmStatusId: nextCrmStatusId,
          crmStatus: { not: null },
        },
        select: { crmStatus: true },
      });
      nextCrmStatus = known?.crmStatus ?? `CRM #${nextCrmStatusId}`;
    }
    if (nextCrmStatusId === null) {
      nextCrmStatus = null;
    }

    const prevCrmStatusId = order.bluesalesInfo.crmStatusId;
    const prevCrmStatus = order.bluesalesInfo.crmStatus;

    await this.prisma.bluesalesOrderInfo.update({
      where: { orderId: id },
      data: {
        crmStatusId: nextCrmStatusId,
        crmStatus: nextCrmStatus,
        lastSyncedAt: new Date(),
      },
    });

    if (nextCrmStatusId !== prevCrmStatusId) {
      await this.orderEvents.record(id, actor?.id ?? null, [
        {
          field: 'crmStatus',
          oldValue: prevCrmStatus,
          newValue: nextCrmStatus,
          meta: { oldId: prevCrmStatusId, newId: nextCrmStatusId },
        },
      ]);
    }

    return this.findOne(id);
  }

  async getMetrics(id: number) {
    await this.findOne(id);
    return this.computeStats(id);
  }

  async getEvents(id: number) {
    const order = await this.prisma.order.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!order) {
      throw new NotFoundException('Заказ не найден');
    }
    return this.orderEvents.list(id);
  }

  /**
   * Безвозвратное удаление заказа. Каскады схемы уносят BluesalesOrderInfo,
   * сообщения с вложениями, правки, события и записи outbox-очереди статусов;
   * лид остаётся, т.к. Order.leadId без каскада.
   *
   * Осмысленно только для заказов, которых уже нет в BlueSales: если заказ там
   * ещё есть, синк создаст его заново (ветка order.create в upsertOrder), поэтому
   * такое удаление отклоняем — иначе заказ через несколько минут вернётся пустым.
   */
  async remove(id: number, actor: AuthUser) {
    const order = await this.prisma.order.findUnique({
      where: { id },
      include: {
        bluesalesInfo: { select: { bsOrderId: true, bsNumber: true } },
      },
    });
    if (!order) {
      throw new NotFoundException('Заказ не найден');
    }

    const info = order.bluesalesInfo;
    if (info && (await this.existsInBluesales(info.bsOrderId, info.bsNumber))) {
      throw new ConflictException(
        'Заказ ещё существует в BlueSales. Удалите его сначала там, ' +
          'иначе синхронизация создаст его заново.',
      );
    }

    // Ключи объектов собираем до удаления: каскад унесёт строки Attachment,
    // и после этого узнать, какие файлы осиротели, будет уже нельзя.
    const attachments = await this.prisma.attachment.findMany({
      where: { OR: [{ message: { orderId: id } }, { printPhotoOrderId: id }] },
      select: { objectKey: true },
    });

    await this.prisma.$transaction(async (tx) => {
      await this.productionFiles.scheduleDeletion(tx, { orderId: id });
      await tx.order.delete({ where: { id } });
    });
    void this.storageCleanup.processBatch();

    // Единственный след удаления: сам заказ вместе с логом событий стёрт.
    this.logger.warn(
      `Заказ ${order.orderNumber} (id=${id}) удалён пользователем ` +
        `${actor.username} (id=${actor.id}); вложений: ${attachments.length}`,
    );

    await this.storage.removeObjects(attachments.map((a) => a.objectKey));

    return {
      id,
      orderNumber: order.orderNumber,
      deletedAttachments: attachments.length,
    };
  }

  /**
   * Вернёт true, если BlueSales всё ещё отдаёт этот заказ, то есть синк
   * пересоздаст его после удаления. Проверяем и по bsOrderId, и по внутреннему
   * номеру: заказ-дубль с тем же номером, но другим id, синк тоже подхватит.
   *
   * Fail-open: при недоступности BlueSales разрешаем удаление, иначе сбой BS
   * блокировал бы именно тот сценарий, ради которого удаление и нужно.
   */
  private async existsInBluesales(bsOrderId: number, bsNumber: string | null) {
    try {
      const byId = await this.bsApi.getOrdersByIds([bsOrderId], 'interactive');
      if (byId.some((o) => o.id === bsOrderId)) return true;

      const internalNumber = Number(bsNumber);
      if (!Number.isInteger(internalNumber) || internalNumber <= 0) return false;
      const byNumber = await this.bsApi.getOrdersByInternalNumbers(
        [internalNumber],
        'interactive',
      );
      return byNumber.length > 0;
    } catch (e) {
      this.logger.warn(
        `Не удалось проверить заказ bsOrderId=${bsOrderId} в BlueSales перед ` +
          `удалением, удаляю без проверки: ${(e as Error).message}`,
      );
      return false;
    }
  }

  private async withStats(order: OrderForView) {
    const stats = await this.computeStats(order.id);
    const last = await this.prisma.message.findFirst({
      where: { orderId: order.id },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    return this.buildOrderView(order, stats, last?.createdAt ?? null);
  }

  private buildOrderView(
    order: OrderForView,
    stats: OrderStats,
    lastMessageAt: Date | null,
  ) {
    return {
      id: order.id,
      orderNumber: order.orderNumber,
      title: order.title,
      source: order.source,
      dialogLink: order.dialogLink ?? null,
      deliveryManagerName: order.deliveryManagerName ?? null,
      onboardingManagerName: order.onboardingManagerName ?? null,
      sketchDesigner: order.sketchDesigner ?? null,
      revisionDesigner: order.revisionDesigner ?? null,
      hasUrgentTag: (order.lead?.tags.length ?? 0) > 0,
      orderStatusId: order.bluesalesInfo?.orderStatusId ?? null,
      orderStatus: order.bluesalesInfo?.orderStatus ?? null,
      orderStatusEnteredAt: order.bluesalesInfo?.orderStatusEnteredAt ?? null,
      orderStatusSync: this.serializeOrderStatusSync(order.statusChanges?.[0] ?? null),
      crmStatusId: order.bluesalesInfo?.crmStatusId ?? null,
      crmStatus: order.bluesalesInfo?.crmStatus ?? null,
      revisionCount: stats.revisionCount,
      openRevisions: stats.openRevisions,
      avgRevisionSeconds: stats.avgRevisionSeconds,
      lastMessageAt,
      note: order.note ?? null,
      createdAt: order.createdAt,
      sketchStartedAt: order.sketchStartedAt,
      sketchReadyAt: order.sketchReadyAt,
    };
  }

  private serializePinnedSketches(
    pins: Array<{
      messageId: number;
      message: { createdAt: Date; _count: { attachments: number } };
    }>,
  ) {
    return pins.map((pin) => ({
      messageId: pin.messageId,
      createdAt: pin.message.createdAt,
      photoCount: pin.message._count.attachments,
    }));
  }

  private serializeOrderStatusSync(
    change:
      | {
          state: 'PENDING' | 'PROCESSING' | 'RETRY' | 'SUCCEEDED' | 'FAILED';
          attempts: number;
          lastError: string | null;
        }
      | null,
  ) {
    if (!change || change.state === 'SUCCEEDED') return null;
    return change
      ? {
          state:
            change.state === 'FAILED'
              ? ('failed' as const)
              : change.state === 'RETRY'
                ? ('retrying' as const)
                : ('pending' as const),
          attempts: change.attempts,
          lastError: change.lastError,
        }
      : null;
  }

  private canChangeResponsible(actor: AuthUser) {
    if (actor.role === Role.ADMIN) {
      return true;
    }
    return actor.scopes.includes(UserScope.ORDERS_CHANGE_RESPONSIBLE);
  }

  private touchesResponsibleFields(dto: UpdateOrderDto) {
    return (
      dto.sketchDesignerId !== undefined ||
      dto.revisionDesignerId !== undefined
    );
  }

  private async validateAssigneeRole(
    userId: number | null,
    expectedRole: Role,
    label: string,
  ): Promise<{ id: number; name: string } | null> {
    if (userId === null) {
      return null;
    }
    const user = await this.prisma.user.findUnique({
      where: { id: userId, deletedAt: null },
      select: { id: true, name: true, role: true },
    });
    if (!user) {
      throw new BadRequestException(`${label}: пользователь не найден`);
    }
    if (user.role !== expectedRole) {
      throw new BadRequestException(
        `${label}: пользователь должен иметь роль ${expectedRole}`,
      );
    }
    return { id: user.id, name: user.name };
  }

  private async computeStats(orderId: number): Promise<OrderStats> {
    const revisionCount = await this.prisma.revision.count({
      where: { orderId },
    });
    const openRevisions = await this.prisma.revision.count({
      where: { orderId, closure: { is: null } },
    });

    // Среднее время правки: для каждой закрытой правки — время между openedAt и closedAt.
    const closures = await this.prisma.revisionClosure.findMany({
      where: { revision: { orderId } },
      select: { openedAt: true, closedAt: true },
    });
    const durations = closures
      .map((c) => (c.closedAt.getTime() - c.openedAt.getTime()) / 1000)
      .filter((s) => s >= 0);
    const avgRevisionSeconds =
      durations.length > 0
        ? Math.round(durations.reduce((sum, s) => sum + s, 0) / durations.length)
        : null;

    return { revisionCount, openRevisions, avgRevisionSeconds };
  }

  /**
   * Считает статистику правок сразу для набора заказов (для списка).
   * Вместо N+1 (по 3 запроса на каждый заказ) — 3 запроса на всю страницу:
   * общее число правок, число открытых и среднее время закрытия.
   */
  private async computeStatsBatch(orderIds: number[]): Promise<Map<number, OrderStats>> {
    const result = new Map<number, OrderStats>();
    if (orderIds.length === 0) {
      return result;
    }

    const [totals, open, closures] = await Promise.all([
      this.prisma.revision.groupBy({
        by: ['orderId'],
        where: { orderId: { in: orderIds } },
        _count: { _all: true },
      }),
      this.prisma.revision.groupBy({
        by: ['orderId'],
        where: { orderId: { in: orderIds }, closure: { is: null } },
        _count: { _all: true },
      }),
      this.prisma.revisionClosure.findMany({
        where: { revision: { orderId: { in: orderIds } } },
        select: {
          openedAt: true,
          closedAt: true,
          revision: { select: { orderId: true } },
        },
      }),
    ]);

    const totalById = new Map(totals.map((t) => [t.orderId, t._count._all]));
    const openById = new Map(open.map((t) => [t.orderId, t._count._all]));

    const durSum = new Map<number, number>();
    const durCount = new Map<number, number>();
    for (const c of closures) {
      const orderId = c.revision.orderId;
      const seconds = (c.closedAt.getTime() - c.openedAt.getTime()) / 1000;
      if (seconds < 0) continue;
      durSum.set(orderId, (durSum.get(orderId) ?? 0) + seconds);
      durCount.set(orderId, (durCount.get(orderId) ?? 0) + 1);
    }

    for (const orderId of orderIds) {
      const count = durCount.get(orderId) ?? 0;
      const avgRevisionSeconds =
        count > 0 ? Math.round((durSum.get(orderId) ?? 0) / count) : null;
      result.set(orderId, {
        revisionCount: totalById.get(orderId) ?? 0,
        openRevisions: openById.get(orderId) ?? 0,
        avgRevisionSeconds,
      });
    }
    return result;
  }

  /**
   * Время последнего сообщения для набора заказов — одним groupBy вместо
   * findFirst на каждый заказ.
   */
  private async lastMessagesBatch(orderIds: number[]): Promise<Map<number, Date>> {
    const result = new Map<number, Date>();
    if (orderIds.length === 0) {
      return result;
    }
    const grouped = await this.prisma.message.groupBy({
      by: ['orderId'],
      where: { orderId: { in: orderIds } },
      _max: { createdAt: true },
    });
    for (const g of grouped) {
      if (g._max.createdAt) {
        result.set(g.orderId, g._max.createdAt);
      }
    }
    return result;
  }
}

type OrderSearchMatch = {
  messageCount: number;
  comment: boolean;
};

type OrderStats = {
  revisionCount: number;
  openRevisions: number;
  avgRevisionSeconds: number | null;
};

type OrderForView = {
  id: number;
  orderNumber: string;
  title: string | null;
  note: string | null;
  source: OrderSource;
  createdAt: Date;
  sketchStartedAt: Date | null;
  sketchReadyAt: Date | null;
  dialogLink?: string | null;
  deliveryManagerName?: string | null;
  onboardingManagerName?: string | null;
  sketchDesigner?: {
    id: number;
    name: string;
    username: string;
    role: Role;
  } | null;
  revisionDesigner?: {
    id: number;
    name: string;
    username: string;
    role: Role;
  } | null;
  lead?: {
    tags: Array<{ bsTagId: string }>;
  } | null;
  bluesalesInfo?: {
    orderStatusId: number | null;
    orderStatus: string | null;
    orderStatusEnteredAt?: Date | null;
    crmStatusId: number | null;
    crmStatus: string | null;
  } | null;
  statusChanges?: Array<{
    state: 'PENDING' | 'PROCESSING' | 'RETRY' | 'SUCCEEDED' | 'FAILED';
    attempts: number;
    lastError: string | null;
  }>;
};
