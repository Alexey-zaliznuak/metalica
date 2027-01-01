import { BluesalesError } from '../bluesales/bluesales-api.service';
import { checkPage, McpProblem, normalizedName, validId } from './helpers';
import type { Page } from './tools';

interface Product {
  id: number;
  name: string;
  marking?: string;
  price?: number | string | null;
  size?: string;
}

export interface GoodsPage { goods: Product[]; count: number; notReturnedCount: number }

export function productPrice(raw: unknown) {
  const value = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : '';
  if (!/^\d{1,10}(?:[.,]\d{1,2})?$/.test(value)) return null;
  const price = Number(value.replace(',', '.'));
  return price <= 1e9 ? price : null;
}

export function catalogUnavailable(error: unknown) {
  return error instanceof BluesalesError || (error instanceof McpProblem && error.code === 'INCOMPLETE_RESPONSE');
}

export async function liveProducts(
  load: (params: object) => Promise<GoodsPage>,
  input: Page & { query?: string; productId?: number; productName?: string },
) {
  const items: Array<Omit<Product, 'price'> & { price: number | null }> = [];
  const query = input.query?.toLowerCase();
  const productName = input.productName && normalizedName(input.productName);
  let offset = input.offset;
  let remaining = Infinity;
  // Some installations ignore the IDs filter. Check the returned IDs even on a direct lookup.
  for (let n = 0; n < 5; n++) {
    const pageSize = query || input.productId || productName ? 500 : input.limit;
    const page = await load({
      ...(input.productId ? { ids: [input.productId] } : {}), pageSize, startRowNumber: offset,
    });
    checkPage(page?.goods, page?.notReturnedCount, pageSize, page?.count);
    if (page.notReturnedCount >= remaining) throw new McpProblem('INCOMPLETE_RESPONSE', 'Не удалось прочитать каталог.');
    remaining = page.notReturnedCount;
    for (const [index, product] of page.goods.entries()) {
      offset++;
      if (!validId(product?.id)) throw new McpProblem('INCOMPLETE_RESPONSE', 'Товар без ID.');
      const { id, name, marking, size } = product;
      if (input.productId && input.productId !== id) continue;
      if (productName && normalizedName(name ?? '') !== productName) continue;
      if (query && ![id, name, marking, size].some(v => String(v ?? '').toLowerCase().includes(query))) continue;
      items.push({ id, name, marking, size, price: productPrice(product.price) });
      if (items.length === input.limit) {
        remaining += page.goods.length - index - 1;
        break;
      }
    }
    if (items.length === input.limit || !remaining) break;
  }
  return { items, source: 'bluesales', currency: 'RUB', hasMore: remaining > 0, nextOffset: offset };
}
