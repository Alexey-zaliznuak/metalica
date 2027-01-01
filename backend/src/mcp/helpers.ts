import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { BsCustomer, BsOrder } from '../bluesales/bluesales-api.service';
import { parseBluesalesDate } from '../bluesales/bluesales-date';

export class McpProblem extends Error {
  constructor(readonly code: string, message: string, readonly details?: object) { super(message); }
}

export function validId(id: unknown): id is number {
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0;
}

export function normalizedName(name: string) {
  return name.trim().toLowerCase();
}

export function selectReference(id: number | undefined, name: string | undefined, label: string) {
  if (id !== undefined && name === undefined) return { id };
  if (name !== undefined && id === undefined) return { name };
  throw new McpProblem('INVALID_INPUT', 'Укажите ровно одно поле из ' + label + 'Id и ' + label + 'Name.');
}

export function checkPage<T>(items: T[], remaining: number, limit: number, count: number) {
  if (!Array.isArray(items) || count !== items.length || items.length > limit || !Number.isSafeInteger(remaining) ||
      remaining < 0 || (!items.length && remaining)) {
    throw new McpProblem('INCOMPLETE_RESPONSE', 'Неполная выборка BlueSales. Не создавайте дубликат.');
  }
}

export function fingerprint(value: object) {
  const serialized = JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v);
  return createHash('sha256').update(serialized).digest('hex');
}

export function summary(order: BsOrder) {
  const { id, internalNumber, date, orderStatus, totalSumMinusDiscount, prepay, totalSumWithDelivery } = order;
  return { orderId: id, internalNumber, date, orderStatus, totalSumMinusDiscount, prepay, totalSumWithDelivery };
}

export function newer(a: BsOrder, b: BsOrder) {
  const time = (o: BsOrder) => parseBluesalesDate(o.date)?.getTime() ?? -Infinity;
  return time(a) === time(b) ? a.id > b.id : time(a) > time(b);
}

// The upstream response may contain display names, extra fields and different date formats.
function matches(actual: unknown, expected: unknown): boolean {
  if (expected === undefined) return true;
  if (isDeepStrictEqual(actual, expected)) return true;
  if (expected === '' && actual === null) return true;
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && actual.length === expected.length &&
      expected.every((item, index) => matches(actual[index], item));
  }
  if (expected && typeof expected === 'object') {
    return !!actual && typeof actual === 'object' && Object.entries(expected).every(([key, value]) =>
      matches((actual as Record<string, unknown>)[key], value));
  }
  if (typeof expected === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(expected) && typeof actual === 'string') {
    return parseBluesalesDate(actual)?.toISOString().slice(0, 10) === expected;
  }
  return false;
}

export function verifyFields(record: BsCustomer | BsOrder, patch: Record<string, unknown>) {
  const missing = Object.entries(patch).filter(([key, expected]) => {
    if (key === 'goodsPositions' && Array.isArray(expected)) {
      // BlueSales can reorder rows and assign new position IDs on replacement.
      const current = record.goodsPositions === null ? [] : record.goodsPositions;
      if (!Array.isArray(current) || current.length !== expected.length) return true;
      const remaining = [...current];
      return expected.some(({ id, ...line }) => {
        const index = remaining.findIndex(row => matches(row, line));
        if (index < 0) return true;
        remaining.splice(index, 1);
        return false;
      });
    }
    if (key === 'customFieldValue' || key === 'customFields') {
      const fields = Array.isArray(expected) ? expected : [expected];
      return !fields.every(f => record.customFields?.some(item =>
        item.fieldId === f.fieldId && (matches(item.value, f.value) || matches(item.valueAsText, f.value))));
    }
    return !matches(record[key], expected);
  }).map(([key]) => key);
  if (missing.length) {
    throw new McpProblem('NOT_CONFIRMED', 'BlueSales не подтвердил часть полей. Остальные могли сохраниться. Перечитайте карточку перед следующей записью.',
      { id: record.id, fields: missing });
  }
}

export function publicData<T extends object>(record: T): T {
  return JSON.parse(JSON.stringify(record, (key, value) =>
    /password|secret|token|apikey|authorization|cookie/i.test(key) ? undefined : value));
}
