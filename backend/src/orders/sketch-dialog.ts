import { BadGatewayException, BadRequestException } from '@nestjs/common';

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

function id(value: unknown) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export function sketchRecipient(raw: unknown, vkUserId?: string | null) {
  const order = record(raw);
  const customer = record(order.customer);
  const dialogId = id(order.dialogId ?? customer.dialogId);
  const vkId = id(record(customer.vk).id);
  if (vkId && id(vkUserId) && vkId !== id(vkUserId)) {
    throw new BadRequestException('У заказа и лида разные получатели ВК. Проверьте данные заказа.');
  }
  const socialId = vkId ?? id(vkUserId);
  if (!dialogId && !socialId) {
    throw new BadRequestException('В заказе нет ID диалога BlueSales или ID клиента ВК.');
  }
  return { dialogId, socialId };
}

export function sketchDialog(response: unknown, recipient: ReturnType<typeof sketchRecipient>) {
  const envelope = record(response);
  const result = 'response' in envelope ? envelope.response : envelope.result ?? response;
  const data = record(result);
  const value = data.dialog ?? data.dialogs ?? result;
  const dialog = record(Array.isArray(value) && value.length === 1 ? value[0] : value);
  const dialogId = id(dialog.dialogId ?? dialog.id);
  const fromUserId = id(dialog.shopUserId);
  if (!dialogId || !fromUserId ||
      (recipient.dialogId && recipient.dialogId !== dialogId) ||
      (recipient.socialId && dialog.socialId != null && id(dialog.socialId) !== recipient.socialId)) {
    throw new BadGatewayException('BlueSales не вернул однозначный диалог и отправителя. Сообщение не отправлено.');
  }
  return { dialogId, fromUserId };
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
