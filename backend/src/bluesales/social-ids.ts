import type { Lead } from '@prisma/client';

// Codes observed in BlueSales salesChannel.code, distinct from salesChannel.id.
export const socialChannels = [
  { code: 1, key: 'vk', field: 'vkUserId' },
  { code: 3, key: 'whatsApp', field: 'whatsAppUserId' },
  { code: 5, key: 'instagram', field: 'instagramUserId' },
  { code: 10, key: 'telegram', field: 'telegramUserId' },
  { code: 12, key: 'max', field: 'maxUserId' },
] as const;

export type LeadSocialIds = Partial<Pick<Lead, typeof socialChannels[number]['field']>>;

export const socialIdSelect = {
  vkUserId: true, whatsAppUserId: true, instagramUserId: true, telegramUserId: true, maxUserId: true,
} as const;

// Instagram IDs can exceed Number.MAX_SAFE_INTEGER. Never persist rounded IDs.
export function socialId(value: unknown): string | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  return typeof value === 'string' && /^[1-9]\d*$/.test(value) ? value : null;
}

export function leadSocialIds(customer: Record<string, unknown>): LeadSocialIds {
  const ids: LeadSocialIds = {};
  for (const { key, field } of socialChannels) {
    const account = customer[key];
    // Partial orders.get responses can omit accounts already known from customers.get.
    if (account === null) ids[field] = null;
    else if (account && typeof account === 'object' && 'id' in account) {
      ids[field] = socialId(account.id);
    }
  }
  return ids;
}
