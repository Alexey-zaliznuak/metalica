import { bluesalesPauseMultiplier } from './bluesales-sync.schedule';

export const USAGE_TIME_ZONE = 'Europe/Moscow';
export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;
export const USAGE_TARGET_MS = 3 * HOUR_MS;
const MOSCOW_OFFSET_MS = 3 * HOUR_MS;
// 05:00 МСК = 02:00 UTC.
const USAGE_RESET_UTC_MS = 2 * HOUR_MS;

export function usagePeriodStart(now: Date): Date {
  return new Date(Math.floor((now.getTime() - USAGE_RESET_UTC_MS) / DAY_MS) * DAY_MS + USAGE_RESET_UTC_MS);
}

export function usageDateKey(start: Date): string {
  return new Date(start.getTime() + MOSCOW_OFFSET_MS).toISOString().slice(0, 10);
}

function syncWeight(at: number): number {
  const hour = new Date(at + MOSCOW_OFFSET_MS).getUTCHours();
  return 1 / bluesalesPauseMultiplier(hour);
}

/** Эквивалент времени в дневном режиме с учётом ночного замедления. */
export function weightedSyncTime(from: number, to: number): number {
  let total = 0;
  for (let cursor = from; cursor < to;) {
    const next = Math.min(to, (Math.floor(cursor / HOUR_MS) + 1) * HOUR_MS);
    total += (next - cursor) * syncWeight(cursor);
    cursor = next;
  }
  return total;
}

export function usageForecast(input: {
  now: Date; periodStart: Date; totalMs: number; recentMs: number;
  recentCount: number; observedFrom: Date;
}) {
  const { now, periodStart, totalMs, recentMs, recentCount, observedFrom } = input;
  const end = periodStart.getTime() + DAY_MS;
  const windowStart = Math.max(periodStart.getTime(), now.getTime() - HOUR_MS, observedFrom.getTime());
  const weightedMs = weightedSyncTime(windowStart, now.getTime());
  const base = { windowStart: new Date(windowStart), windowEnd: now, sampleCount: recentCount };
  if (now.getTime() >= end) return { ...base, status: 'closed', projectedTotalMs: null, reachesAt: null, points: [] };
  if (totalMs >= USAGE_TARGET_MS) return { ...base, status: 'reached', projectedTotalMs: null, reachesAt: null, points: [] };
  // Минимум 15 минут наблюдения и пять успешных запросов.
  if (recentCount < 5 || now.getTime() - windowStart < 15 * 60_000) {
    return { ...base, status: 'insufficient-data', projectedTotalMs: null, reachesAt: null, points: [] };
  }
  const rate = recentMs / weightedMs;
  let projected = totalMs;
  let reachesAt: Date | null = null;
  const points = [{ at: now, totalMs }];
  for (let cursor = now.getTime(); cursor < end;) {
    const next = Math.min(end, (Math.floor(cursor / HOUR_MS) + 1) * HOUR_MS);
    const segmentRate = rate * syncWeight(cursor);
    const added = segmentRate * (next - cursor);
    if (!reachesAt && segmentRate > 0 && projected + added >= USAGE_TARGET_MS) {
      reachesAt = new Date(cursor + (USAGE_TARGET_MS - projected) / segmentRate);
    }
    projected += added;
    points.push({ at: new Date(next), totalMs: Math.round(projected) });
    cursor = next;
  }
  return { ...base, status: reachesAt ? 'will-reach' : 'below-target', projectedTotalMs: Math.round(projected), reachesAt, points };
}
