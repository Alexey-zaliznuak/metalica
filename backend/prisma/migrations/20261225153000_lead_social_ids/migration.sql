-- Docker also runs this before db push. A fresh database has no leads yet.
DO $$
BEGIN
  IF to_regclass('"Lead"') IS NULL OR EXISTS (
    SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('"Lead"')
      AND attname = 'telegramUserId' AND NOT attisdropped
  ) THEN RETURN; END IF;

  ALTER TABLE "Lead"
    ADD COLUMN "telegramUserId" TEXT,
    ADD COLUMN "instagramUserId" TEXT,
    ADD COLUMN "maxUserId" TEXT,
    ADD COLUMN "whatsAppUserId" TEXT;

  -- Only use the latest snapshot of a verified order/lead pair.
  WITH latest AS (
    SELECT DISTINCT ON (o."leadId") o."leadId", b."rawPayload"->'customer' AS customer
    FROM "BluesalesOrderInfo" b
    JOIN "Order" o ON o.id = b."orderId"
    JOIN "Lead" l ON l.id = o."leadId" AND l."bsCustomerId" = b."bsCustomerId"
    WHERE b."rawPayload"#>>'{customer,id}' = l."bsCustomerId"::text
    ORDER BY o."leadId", b."lastSyncedAt" DESC, b.id DESC
  ), ids AS (
    SELECT "leadId",
      substring(customer#>>'{vk,id}' FROM '^[1-9][0-9]*$') AS vk,
      substring(customer#>>'{telegram,id}' FROM '^[1-9][0-9]*$') AS tg,
      substring(customer#>>'{instagram,id}' FROM '^[1-9][0-9]*$') AS ig,
      substring(customer#>>'{max,id}' FROM '^[1-9][0-9]*$') AS mx,
      substring(customer#>>'{whatsApp,id}' FROM '^[1-9][0-9]*$') AS wa
    FROM latest
  )
  UPDATE "Lead" l SET
    "vkUserId" = coalesce(l."vkUserId", ids.vk),
    "telegramUserId" = ids.tg, "instagramUserId" = ids.ig,
    "maxUserId" = ids.mx, "whatsAppUserId" = ids.wa
  FROM ids WHERE l.id = ids."leadId"
    AND (coalesce(ids.tg, ids.ig, ids.mx, ids.wa) IS NOT NULL
      OR (l."vkUserId" IS NULL AND ids.vk IS NOT NULL));
END $$;
