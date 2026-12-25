import {
  BadGatewayException, BadRequestException, ConflictException, Injectable, Logger, NotFoundException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { mkdtemp, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { AuthUser } from '../auth/current-user.decorator';
import { BluesalesApiService, BluesalesRejectedError } from '../bluesales/bluesales-api.service';
import { socialChannels, socialIdSelect } from '../bluesales/social-ids';
import { PrismaService } from '../prisma/prisma.service';
import { isPreviewCandidate, PREVIEW_SIZES } from '../storage/image-preview';
import { StorageService } from '../storage/storage.service';
import { SendSketchDto, SketchTemplateDto } from './dto/send-sketch.dto';
import { OrdersService } from './orders.service';
import { sketchDialog, sketchForm, sketchRecipient } from './sketch-dialog';
import { isSketchReadyStatus } from './sketch-status';

const initialMessages = [
  'Ваш эскиз готов, получилось здорово!) Что скажете, вам нравится?',
  'Сделали новую версию эскиза! Посмотрите, как вам?)',
];

const stale = 'Данные заказа или очередь сообщений изменились. Откройте отправку заново.';
const leaseMs = 15 * 60 * 1000;

@Injectable()
export class SketchSendService {
  private readonly logger = new Logger(SketchSendService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly orders: OrdersService,
    private readonly storage: StorageService,
    private readonly api: BluesalesApiService,
  ) {}

  async templates() {
    await this.orders.getOrderStatuses(); // Пополняет справочник из локальных заказов.
    return this.rules();
  }

  private async rules() {
    const statuses = await this.prisma.bluesalesOrderStatus.findMany({
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      select: { bsOrderStatusId: true, name: true, sketchSendTemplate: true },
    });
    const ready = statuses.find(s => isSketchReadyStatus(s.name));
    return statuses.map(({ bsOrderStatusId: id, name, sketchSendTemplate }) => {
      // Сохранённое пустое правило явно отключает начальные значения.
      const defaults = !sketchSendTemplate && name.trim().toLowerCase() === 'эскиз в работе';
      return {
        id, name,
        messages: defaults ? initialMessages : sketchSendTemplate?.messages ?? [],
        targetStatusId: defaults ? ready?.bsOrderStatusId ?? null : sketchSendTemplate?.targetStatusId ?? null,
      };
    });
  }

  private async checkStatus(id: number | null) {
    if (id !== null && !await this.prisma.bluesalesOrderStatus.findUnique({ where: { bsOrderStatusId: id } })) {
      throw new BadRequestException('Статус заказа не найден');
    }
  }

  async saveTemplate(sourceStatusId: number, dto: SketchTemplateDto) {
    await Promise.all([this.checkStatus(sourceStatusId), this.checkStatus(dto.targetStatusId)]);
    const data = { targetStatusId: dto.targetStatusId, messages: dto.messages.map(m => m.trim()) };
    return this.prisma.sketchSendTemplate.upsert({
      where: { sourceStatusId }, create: { sourceStatusId, ...data }, update: data,
    });
  }

  private async context(orderId: number, attachmentId: number) {
    const attachment = await this.prisma.attachment.findFirst({
      where: { id: attachmentId, message: { orderId } },
      select: {
        filename: true, mimeType: true, objectKey: true, previewKey: true,
        message: { select: { order: { select: {
          source: true,
          lead: { select: { ...socialIdSelect, bsCustomerId: true } },
          bluesalesInfo: { select: { orderStatusId: true, bsCustomerId: true, rawPayload: true } },
        } } } },
      },
    });
    if (!attachment || !isPreviewCandidate(attachment.filename, attachment.mimeType)) {
      throw new NotFoundException('Фото не найдено в чате заказа');
    }
    const order = attachment.message?.order;
    const info = order?.bluesalesInfo;
    if (order?.source !== 'BLUESALES' || !info) {
      throw new BadRequestException('Отправка доступна только для заказов BlueSales');
    }
    if (info.bsCustomerId && order.lead?.bsCustomerId && info.bsCustomerId !== order.lead.bsCustomerId) {
      throw new BadRequestException('Клиент заказа не совпадает с привязанным лидом');
    }
    const recipient = sketchRecipient(info.rawPayload, {
      ...order.lead, bsCustomerId: info.bsCustomerId ?? order.lead?.bsCustomerId,
    });
    const sourceStatusId = info.orderStatusId ?? 0;
    // Проверяем получателя из БД, не принимаем от браузера адрес для отправки.
    const previewId = (revision: number) => createHash('sha256').update(JSON.stringify([
      orderId, attachmentId, sourceStatusId, info.bsCustomerId, order.lead?.bsCustomerId, recipient, revision,
    ])).digest('hex');
    return { attachment, recipient, sourceStatusId, previewId };
  }

  async preview(orderId: number, attachmentId: number) {
    const { sourceStatusId, previewId } = await this.context(orderId, attachmentId);
    const [rules, counter] = await Promise.all([
      this.rules(),
      this.prisma.orderSketchSendCounter.findUnique({
        where: { orderId_sourceStatusId: { orderId, sourceStatusId } },
      }),
    ]);
    if (counter?.sendingSince && Date.now() - counter.sendingSince.getTime() < leaseMs) {
      throw new ConflictException('Эскиз уже отправляется. Дождитесь завершения.');
    }
    const rule = rules.find(r => r.id === sourceStatusId);
    const messages = rule?.messages ?? [];
    return {
      sourceStatusId, previewId: previewId(counter?.revision ?? 0),
      message: messages.length ? messages[(counter?.sentCount ?? 0) % messages.length] : '',
      targetStatusId: rule?.targetStatusId ?? null,
      warning: counter?.sendingSince ? 'Проверьте диалог в BlueSales. Результат предыдущей отправки неизвестен.' : null,
    };
  }

  private async photo(attachment: { objectKey: string; previewKey: string | null }) {
    // У старых вложений нет WebP-превью. Оригиналы до 1 ГБ не загружаем в память Node.
    const directory = await mkdtemp(join(tmpdir(), 'metalica-sketch-'));
    const file = join(directory, 'source');
    const convert = async (key: string) => {
      await this.storage.downloadToFile(key, file);
      const image = sharp(file, { limitInputPixels: 100_000_000 });
      const { format } = await image.metadata();
      if (!['jpeg', 'png', 'webp', 'gif', 'tiff', 'heif'].includes(format ?? '')) {
        throw new Error('Unsupported image');
      }
      return image.rotate()
        .resize(PREVIEW_SIZES.preview, PREVIEW_SIZES.preview, { fit: 'inside', withoutEnlargement: true })
        .flatten({ background: 'white' }).jpeg({ quality: 94 }).timeout({ seconds: 30 }).toBuffer();
    };
    try {
      return await (attachment.previewKey
        ? convert(attachment.previewKey).catch(() => convert(attachment.objectKey))
        : convert(attachment.objectKey));
    } finally {
      await unlink(file).catch(() => undefined);
      await rmdir(directory).catch(() => undefined);
    }
  }

  async send(orderId: number, attachmentId: number, dto: SendSketchDto, actor: AuthUser) {
    const { sourceStatusId, recipient, attachment, previewId } = await this.context(orderId, attachmentId);
    if (sourceStatusId !== dto.sourceStatusId) throw new ConflictException(stale);
    await this.checkStatus(dto.targetStatusId);
    const key = { orderId, sourceStatusId };
    const counters = this.prisma.orderSketchSendCounter;
    await counters.createMany({ data: [key], skipDuplicates: true });
    const { revision } = await counters.findUniqueOrThrow({ where: { orderId_sourceStatusId: key } });
    if (previewId(revision) !== dto.previewId) throw new ConflictException(stale);
    // Только одна отправка на версию предпросмотра, без открытой транзакции на время HTTP.
    const lock = await counters.updateMany({
      where: { ...key, revision, OR: [
        { sendingSince: null }, { sendingSince: { lt: new Date(Date.now() - leaseMs) } },
      ] },
      data: { sendingSince: new Date(), revision: { increment: 1 } },
    });
    if (!lock.count) throw new ConflictException(stale);

    const reservation = { ...key, revision: revision + 1 };
    let confirmed = false;
    let warning: string | null = null;
    try {
      const photo = await this.photo(attachment).catch(() => {
        throw new BadRequestException('Не удалось подготовить фото для отправки');
      });
      const numericId = Number(recipient.socialId);
      const lookup = recipient.dialogId ? { dialogId: recipient.dialogId }
        : { socialId: Number.isSafeInteger(numericId) ? numericId : recipient.socialId };
      const result = await this.api.send('dialogs.get', lookup, 'interactive').catch(() => {
        throw new BadGatewayException('Не удалось получить диалог BlueSales. Сообщение не отправлено.');
      });
      const dialog = sketchDialog(result, recipient);
      // Some dialogs.get responses contain only the dialog and sender. A numeric
      // socialId alone may refer to different customers on different networks.
      if (!dialog.confirmed && recipient.socialId && await this.prisma.lead.findFirst({
        where: { OR: socialChannels.filter(c => c.code !== recipient.channelCode)
          .map(c => ({ [c.field]: recipient.socialId })) },
        select: { id: true },
      })) {
        throw new BadRequestException('Этот ID встречается в нескольких соцсетях. BlueSales не подтвердил канал или клиента.');
      }
      const beforeRequest = async () => {
        const current = await this.context(orderId, attachmentId);
        if (current.previewId(revision) !== dto.previewId || !await counters.count({
          where: { ...reservation, sendingSince: { gt: new Date(Date.now() - leaseMs) } },
        })) throw new ConflictException(stale);
      };
      try {
        const response = await this.api.send('dialogs.sendMessage', sketchForm(dialog, dto.message, photo), {
          priority: 'interactive', beforeRequest,
        });
        if (!response || (typeof response === 'object' &&
            (('success' in response && response.success === false) ||
             ('result' in response && response.result === false) ||
             ('error' in response && response.error)))) throw new Error('Unconfirmed');
        confirmed = true;
      } catch (error) {
        if (error instanceof ConflictException || error instanceof NotFoundException || error instanceof BadRequestException) {
          throw error;
        }
        throw new BadGatewayException(error instanceof BluesalesRejectedError
          ? 'BlueSales отклонил сообщение. Проверьте диалог и данные заказа.'
          : 'BlueSales не подтвердил отправку. Перед повтором обязательно проверьте диалог.');
      }

      if (dto.targetStatusId && dto.targetStatusId !== sourceStatusId) {
        try {
          await this.orders.updateOrderStatus(orderId, dto.targetStatusId, actor, { expectedStatusId: sourceStatusId || null });
        } catch {
          warning = 'Фото отправлено. Проверьте статус заказа и при необходимости измените его вручную.';
        }
      }
    } finally {
      try {
        const updated = await counters.updateMany({
          where: reservation, data: { sendingSince: null, sentCount: { increment: confirmed ? 1 : 0 } },
        });
        if (!updated.count) throw new Error('Lost reservation');
      } catch {
        this.logger.error(`Не удалось завершить отправку эскиза в заказе #${orderId}`);
        if (confirmed) warning = 'Фото отправлено. Проверьте статус и следующий текст вручную.';
      }
    }
    return { warning };
  }
}
