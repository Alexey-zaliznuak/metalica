import { BadGatewayException, BadRequestException } from '@nestjs/common';
import { LeadSocialIds, leadSocialIds, socialChannels, socialId } from '../bluesales/social-ids';

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

function id(value: unknown) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export function sketchRecipient(raw: unknown, lead?: (LeadSocialIds & { bsCustomerId?: number | null }) | null) {
  const order = record(raw);
  const customer = record(order.customer);
  const dialogId = id(order.dialogId ?? customer.dialogId);
  const customerId = id(customer.id) ?? lead?.bsCustomerId ?? null;
  if (lead?.bsCustomerId && customerId !== lead.bsCustomerId) {
    throw new BadRequestException('Клиент заказа не совпадает с привязанным лидом');
  }
  const ids = leadSocialIds(customer);
  const code = record(customer.salesChannel).code;
  const candidates = socialChannels.filter(({ field }) => ids[field] || lead?.[field]);
  // Never pick the first account or fall back to another network.
  const channel = code != null ? socialChannels.find(c => c.code === Number(code))
    : candidates.length === 1 ? candidates[0] : undefined;
  const fromOrder = channel && ids[channel.field];
  const fromLead = channel && socialId(lead?.[channel.field]);
  if (fromOrder && fromLead && fromOrder !== fromLead) {
    throw new BadRequestException('У заказа и лида разные получатели. Проверьте данные заказа.');
  }
  const recipient = fromOrder === undefined ? fromLead : fromOrder;
  if (!dialogId && !recipient) {
    throw new BadRequestException('Не удалось определить диалог BlueSales или ID клиента в канале заказа.');
  }
  return { dialogId, customerId, channelCode: channel?.code, socialId: recipient ?? null };
}

export function sketchDialog(response: unknown, recipient: ReturnType<typeof sketchRecipient>) {
  const envelope = record(response);
  const result = 'response' in envelope ? envelope.response : envelope.result ?? response;
  const data = record(result);
  const value = data.dialog ?? data.dialogs ?? result;
  const dialog = record(Array.isArray(value) && value.length === 1 ? value[0] : value);
  const dialogId = id(dialog.dialogId ?? dialog.id);
  const fromUserId = id(dialog.shopUserId);
  const customer = record(dialog.customer);
  const customerIds = [dialog.customerId, customer.id].filter(value => value != null);
  const codes = [record(dialog.salesChannel).code, record(customer.salesChannel).code]
    .filter(value => value != null);
  const channel = socialChannels.find(c => c.code === recipient.channelCode);
  const accountId = channel && record(customer[channel.key]).id;
  if (!dialogId || !fromUserId ||
      (recipient.dialogId && recipient.dialogId !== dialogId) ||
      (recipient.customerId && customerIds.some(value => id(value) !== recipient.customerId)) ||
      (recipient.channelCode && codes.some(value => Number(value) !== recipient.channelCode)) ||
      (recipient.socialId && accountId != null && socialId(accountId) !== recipient.socialId) ||
      (recipient.socialId && dialog.socialId != null && socialId(dialog.socialId) !== recipient.socialId)) {
    throw new BadGatewayException('BlueSales не вернул однозначный диалог и отправителя. Сообщение не отправлено.');
  }
  const confirmed = Boolean(recipient.dialogId || (recipient.customerId && customerIds.length)
    || (recipient.channelCode && codes.length) || (recipient.socialId && accountId != null));
  return { dialogId, fromUserId, confirmed };
}

export function sketchForm(dialog: { dialogId: number; fromUserId: number }, message: string, photo: Buffer) {
  const form = new FormData();
  form.append('dialogId', String(dialog.dialogId));
  form.append('message', message.trim());
  form.append('fromUserId', String(dialog.fromUserId));
  // По спецификации поддержки BlueSales у файловой части пустое имя поля.
  form.append('', new Blob([new Uint8Array(photo)], { type: 'image/jpeg' }), 'sketch.jpg');
  return form;
}
