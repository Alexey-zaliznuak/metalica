import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import type { Page, Reference } from './tools';
import { productPrice } from './catalog';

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
const sources = {
  orderStatuses: Prisma.sql`SELECT "bsOrderStatusId"::text AS id, name FROM "BluesalesOrderStatus"`,
  customerStatuses: Prisma.sql`SELECT "crmStatusId"::text AS id, "crmStatus" AS name FROM "BluesalesOrderInfo"
    UNION SELECT NULL::text, "crmStatus" FROM "Lead" l WHERE NOT EXISTS (
      SELECT 1 FROM "BluesalesOrderInfo" i WHERE i."crmStatus"=l."crmStatus" AND i."crmStatusId" IS NOT NULL)`,
  tags: Prisma.sql`SELECT "bsTagId" AS id, name FROM "BluesalesTag"`,
  sources: Prisma.sql`SELECT "bsSourceId" AS id, name FROM "BluesalesSource"`,
  salesChannels: Prisma.sql`SELECT "bsSalesChannelId" AS id, name FROM "BluesalesSalesChannel"`,
  managers: Prisma.sql`SELECT "managerId"::text AS id, "managerName" AS name FROM "Lead"
    UNION SELECT "rawPayload"#>>'{manager,id}', "rawPayload"#>>'{manager,fullName}' FROM "BluesalesOrderInfo"`,
  goods: Prisma.sql`SELECT item#>>'{goods,id}' AS id, item#>>'{goods,name}' AS name
    FROM "BluesalesOrderInfo", jsonb_array_elements(CASE WHEN jsonb_typeof("rawPayload"->'goodsPositions')='array'
    THEN "rawPayload"->'goodsPositions' ELSE '[]' END) AS item`,
  orderFields: fields(Prisma.sql`"rawPayload"->'customFields'`),
  customerFields: fields(Prisma.sql`"rawPayload"#>'{customer,customFields}'`),
};

function fields(path: Prisma.Sql) {
  return Prisma.sql`SELECT item->>'fieldId' AS id, item->>'fieldName' AS name
    FROM "BluesalesOrderInfo", jsonb_array_elements(CASE WHEN jsonb_typeof(${path})='array'
    THEN ${path} ELSE '[]' END) AS item`;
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
