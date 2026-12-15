// Verified against the production status catalog on 2026-11-04.
export const LIFECYCLE_STATUSES = {
  ready: 174711, sent: 174712, awaitingReceipt: 174764,
  delivering: 178802, delivered: 145342, cancelled: 145343,
} as const;
export const CLEANUP_TAG = 'ATTACHMENT_CLEANUP';
export const COMPLETE_TAG = 'AUTO_COMPLETE';
export const CLEANUP_DELAY_MS = 7 * 24 * 60 * 60 * 1000;
export const ARCHIVE_MISSING_DAYS = 3;

const moscowDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow' });

function twoMonthsAgo(now: Date): string {
  // Compare calendar dates in the business timezone; clamp month subtraction at month end.
  const [year, month, day] = moscowDate.format(now).split('-').map(Number);
  const boundary = new Date(Date.UTC(year, month - 3, 1));
  const lastDay = new Date(Date.UTC(boundary.getUTCFullYear(), boundary.getUTCMonth() + 1, 0)).getUTCDate();
  boundary.setUTCDate(Math.min(day, lastDay));
  return boundary.toISOString().slice(0, 10);
}

export function lifecycleEligible(statusId: number | null, payload: unknown, now = new Date(), completion = false): boolean {
  if (!Object.values(LIFECYCLE_STATUSES).includes(statusId as any)) return false;
  if (completion && (statusId === LIFECYCLE_STATUSES.cancelled || statusId === LIFECYCLE_STATUSES.awaitingReceipt)) return false;
  const fields = (payload as any)?.customFields;
  if (!Array.isArray(fields)) return false;
  const cutoff = twoMonthsAgo(now);
  return fields.some((field: any) => {
    const name = String(field?.fieldName ?? '').toLowerCase();
    if (!name.includes('дедлайн') || !name.includes('отправ')) return false;
    const value = String(field?.value ?? '').trim();
    const dotted = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(value);
    const date = dotted ? `${dotted[3]}-${dotted[2]}-${dotted[1]}` : value;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
    const parsed = new Date(`${date}T00:00:00Z`);
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date && date < cutoff;
  });
}

export function attachmentCleanupEligible(
  order: { orderStatusId: number | null; orderStatusEnteredAt: Date | null; rawPayload: unknown },
  now = new Date(),
): boolean {
  const { orderStatusId, orderStatusEnteredAt, rawPayload } = order;
  return lifecycleEligible(orderStatusId, rawPayload, now) || (
    orderStatusId === LIFECYCLE_STATUSES.cancelled &&
    orderStatusEnteredAt != null &&
    moscowDate.format(orderStatusEnteredAt) < twoMonthsAgo(now)
  );
}

// Missing orders need a new observation after the grace period. A stopped
// archive job or an exhausted API budget must never authorize a deletion.
export function archiveMissingEligible(
  order: { archiveMissingDays: number; archiveLastMissingAt: Date | null },
  now: Date,
  markedAt?: Date,
): boolean {
  const last = order.archiveLastMissingAt;
  if (!last || order.archiveMissingDays < ARCHIVE_MISSING_DAYS) return false;
  if (!markedAt) return true;
  return last.getTime() >= markedAt.getTime() + CLEANUP_DELAY_MS &&
    last <= now && now.getTime() - last.getTime() < 24 * 60 * 60_000;
}
