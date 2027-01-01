import type { BsOrder } from '../bluesales/bluesales-api.service';
import { fingerprint, McpProblem, normalizedName, summary, validId } from './helpers';
import type { CartChange } from './tools';

interface Line {
  id: number;
  goods: { id: number; name?: string; marking?: string };
  price: number;
  quantity: number;
  size?: string;
  customFields?: { fieldId: number; value: unknown }[];
  costPerItem?: number;
}

export function readCart(order: BsOrder) {
  const rows = order.goodsPositions === null ? [] : order.goodsPositions as Line[];
  if (!Array.isArray(rows) || rows.some(row => !validId(row?.id) || !validId(row.goods?.id)
    || !Number.isFinite(row.price) || row.price < 0 || !validId(row.quantity))
    || new Set(rows.map(row => row.id)).size !== rows.length) {
    throw new McpProblem('INCOMPLETE_CART', 'Не удалось однозначно определить позиции заказа.');
  }
  const lines = rows.map(({ id, ...line }) => ({ lineId: id, ...line })).sort((a, b) => a.lineId - b.lineId);
  return { ...summary(order), lines, discount: order.discount, version: fingerprint({ orderId: order.id, lines }) };
}

export function editCart(order: BsOrder, version: string, change: CartChange) {
  const cart = readCart(order);
  if (version !== cart.version) throw new McpProblem('CONFLICT', 'Корзина изменилась. Вызовите get_cart.');
  if (change.action === 'replace') return change.positions;
  const lines = cart.lines.map(({ lineId, goods, price, quantity, size, customFields, costPerItem }) => ({
    id: lineId, goods: { id: goods.id }, price, quantity, size, costPerItem,
    customFields: customFields?.map(({ fieldId, value }) => ({ fieldId, value })),
  }));
  if (change.action === 'add') {
    if (lines.length >= 100) throw new McpProblem('LIMIT', 'В корзине уже 100 позиций.');
    return [...lines, change.position];
  }
  const { lineId, productId, productName } = change;
  if ([lineId, productId, productName].filter(v => v !== undefined).length !== 1) {
    throw new McpProblem('INVALID_INPUT', 'Укажите только одно из lineId, productId, productName.');
  }
  const matching = cart.lines.filter(line => lineId !== undefined ? line.lineId === lineId
    : productId !== undefined ? line.goods.id === productId
    : normalizedName(line.goods.name ?? '') === normalizedName(productName!));
  if (matching.length > 1) {
    throw new McpProblem('AMBIGUOUS', 'В корзине несколько таких позиций. Укажите lineId.',
      { candidates: matching.map(({ lineId, goods, size }) => ({ lineId, productId: goods.id, name: goods.name, size })) });
  }
  const index = lines.findIndex(line => line.id === matching[0]?.lineId);
  if (index < 0) throw new McpProblem('NOT_FOUND', 'Строка корзины не найдена.');
  if (change.action === 'remove') lines.splice(index, 1);
  else {
    if (!Object.keys(change.fields).length) throw new McpProblem('INVALID_INPUT', 'Не указаны изменения позиции.');
    Object.assign(lines[index], change.fields);
  }
  return lines;
}
