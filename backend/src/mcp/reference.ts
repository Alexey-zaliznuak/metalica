import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import type { FieldInput, Page, Reference, RefInput } from './tools';
import { productPrice } from './catalog';
import { McpProblem, normalizedName, validId } from './helpers';

export async function historicalProducts(db: PrismaService, { offset, limit, query }: Page & { query?: string }) {
  const rows = await db.$queryRaw<{ id: string; name: string; marking: string; size: string; lastSalePrice: number }[]>`
    WITH recent AS (
      SELECT DISTINCT ON (item#>>'{goods,id}', item->>'size')
        item#>>'{goods,id}' AS id, item#>>'{goods,name}' AS name, item#>>'{goods,marking}' AS marking,
        item->>'size' AS size, item->'price' AS "lastSalePrice", "bsCreatedAt" AS "lastOrderDate"
      FROM "BluesalesOrderInfo", jsonb_array_elements(CASE WHEN jsonb_typeof("rawPayload"->'goodsPositions')='array'
        THEN "rawPayload"->'goodsPositions' ELSE '[]' END) AS item
      WHERE item#>>'{goods,id}' ~ '^[1-9][0-9]{0,9}$'
      ORDER BY item#>>'{goods,id}', item->>'size', "bsCreatedAt" DESC NULLS LAST, "bsOrderId" DESC
    )
    SELECT * FROM recent WHERE strpos(lower(concat_ws(' ', id, name, marking, size)), lower(${query ?? ''})) > 0
    ORDER BY name, id, size LIMIT ${limit + 1} OFFSET ${offset}`;
  const items = rows.slice(0, limit).map(row => ({ ...row, id: Number(row.id), price: productPrice(row.lastSalePrice) }));
  return { source: 'history', currency: 'RUB', items, nextOffset: offset + items.length,
    hasMore: rows.length > limit, priceNote: 'Цена в последнем заказе. Уточните текущую цену перед продажей.' };
}

// Fixed SQL fragments only. Never return the raw snapshots or field values.
const positions = Prisma.sql`"BluesalesOrderInfo", jsonb_array_elements(CASE WHEN jsonb_typeof("rawPayload"->'goodsPositions')='array'
  THEN "rawPayload"->'goodsPositions' ELSE '[]' END) AS position`;
const sources = {
  orderStatuses: Prisma.sql`SELECT "bsOrderStatusId"::text AS id, name FROM "BluesalesOrderStatus"
    UNION SELECT i."orderStatusId"::text, i."orderStatus" FROM "BluesalesOrderInfo" i
    WHERE i."orderStatusId" IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM "BluesalesOrderStatus" s WHERE s."bsOrderStatusId"=i."orderStatusId")`,
  customerStatuses: Prisma.sql`SELECT "crmStatusId"::text AS id, "crmStatus" AS name FROM "BluesalesOrderInfo"
    UNION SELECT NULL::text, "crmStatus" FROM "Lead" l WHERE NOT EXISTS (
      SELECT 1 FROM "BluesalesOrderInfo" i WHERE i."crmStatus"=l."crmStatus" AND i."crmStatusId" IS NOT NULL)`,
  tags: Prisma.sql`SELECT "bsTagId" AS id, name FROM "BluesalesTag"`,
  sources: Prisma.sql`SELECT "bsSourceId" AS id, name FROM "BluesalesSource"`,
  salesChannels: Prisma.sql`SELECT "bsSalesChannelId" AS id, name FROM "BluesalesSalesChannel"`,
  managers: Prisma.sql`SELECT "managerId"::text AS id, "managerName" AS name FROM "Lead"
    UNION SELECT "rawPayload"#>>'{manager,id}', "rawPayload"#>>'{manager,fullName}' FROM "BluesalesOrderInfo"`,
  goods: Prisma.sql`SELECT position#>>'{goods,id}' AS id, position#>>'{goods,name}' AS name FROM ${positions}`,
  countries: Prisma.sql`SELECT "rawPayload"#>>'{customer,country,id}' AS id,
    "rawPayload"#>>'{customer,country,name}' AS name FROM "BluesalesOrderInfo"`,
  paymentTypes: Prisma.sql`SELECT "rawPayload"#>>'{paymentType,id}' AS id,
    "rawPayload"#>>'{paymentType,name}' AS name FROM "BluesalesOrderInfo"`,
  orderFields: fields(Prisma.sql`"rawPayload"->'customFields'`),
  customerFields: fields(Prisma.sql`"rawPayload"#>'{customer,customFields}'`),
  positionFields: fields(Prisma.sql`position->'customFields'`, positions),
};

function fields(path: Prisma.Sql, from = Prisma.sql`"BluesalesOrderInfo"`) {
  return Prisma.sql`SELECT item->>'fieldId' AS id, item->>'fieldName' AS name
    FROM ${from}, jsonb_array_elements(CASE WHEN jsonb_typeof(${path})='array'
    THEN ${path} ELSE '[]' END) AS item`;
}

type Entry = { id: number; name: string };
type FieldKind = 'orderFields' | 'customerFields' | 'positionFields';

// A single tool call can reference a dictionary many times, e.g. a batch of tags.
export class McpReferences {
  private readonly cache = new Map<Reference, Promise<Entry[]>>();
  constructor(private readonly db: PrismaService) {}

  private entries(kind: Reference) {
    let rows = this.cache.get(kind);
    if (!rows) {
      rows = this.db.$queryRaw<{ id: string; name: string }[]>`
        SELECT DISTINCT id, name FROM (${sources[kind]}) AS ref
        WHERE id ~ '^[1-9][0-9]{0,9}$' AND name IS NOT NULL AND btrim(name) <> ''`
        .then(items => items.map(row => ({ id: Number(row.id), name: row.name.trim() }))
          .filter(row => validId(row.id) && row.id <= 2147483647));
      this.cache.set(kind, rows);
    }
    return rows;
  }

  async find(kind: Reference, ref: RefInput): Promise<Entry | null> {
    const rows = await this.entries(kind);
    const key = 'id' in ref ? ref.id : normalizedName(ref.name);
    const unique = new Map<number | string, Entry>();
    for (const row of rows) {
      if (typeof key === 'number') {
        if (row.id === key) unique.set(normalizedName(row.name), row);
      } else if (normalizedName(row.name) === key) unique.set(row.id, row);
    }
    if (unique.size > 1) {
      throw new McpProblem('AMBIGUOUS', 'Несколько совпадений в ' + kind + '. Уточните запись.',
        { kind, candidates: [...unique.values()].slice(0, 20) });
    }
    return unique.values().next().value ?? null;
  }

  async id(kind: Reference, ref: RefInput) {
    if ('id' in ref) return ref.id;
    const match = await this.find(kind, ref);
    if (!match) throw new McpProblem('NOT_FOUND', 'Нет записи в ' + kind + ' с названием «' + ref.name + '». Уточните ID.', { kind });
    return match.id;
  }

  // Some BlueSales create/update payloads take names, including ones not yet in local history.
  async named(kind: Reference, ref: RefInput) {
    const match = await this.find(kind, ref);
    if ('name' in ref) return { name: match?.name ?? ref.name };
    if (!match) throw new McpProblem('NOT_FOUND', 'Нет записи в ' + kind + ' с ID ' + ref.id + '. Уточните название.', { kind });
    await this.find(kind, { name: match.name });
    return { name: match.name };
  }

  async field(kind: FieldKind, field: FieldInput) {
    if ('fieldId' in field) return field;
    return { fieldId: await this.id(kind, { name: field.fieldName }), value: field.value };
  }

  async fields(kind: FieldKind, fields: FieldInput[]) {
    const result = await Promise.all(fields.map(f => this.field(kind, f)));
    if (new Set(result.map(f => f.fieldId)).size !== result.length) {
      throw new McpProblem('INVALID_INPUT', 'Одно дополнительное поле указано несколько раз.', { kind });
    }
    return result;
  }
}

export async function listReference(db: PrismaService, kind: Reference, query: string | undefined, { offset, limit }: Page) {
  const rows = await db.$queryRaw<{ id: string | null; name: string }[]>`
    SELECT DISTINCT id, name FROM (${sources[kind]}) AS ref
    WHERE name IS NOT NULL AND name <> '' AND strpos(lower(name), lower(${query ?? ''})) > 0
    ORDER BY name, id LIMIT ${limit + 1} OFFSET ${offset}`;
  return { kind, items: rows.slice(0, limit).map(({ id, name }) => ({
    id: id && /^\d+$/.test(id) && Number.isSafeInteger(Number(id)) ? Number(id) : id, name,
  })), hasMore: rows.length > limit };
}
