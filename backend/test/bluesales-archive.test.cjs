const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PrismaClient } = require('@prisma/client');
const { BluesalesArchiveService } = require('../dist/bluesales/bluesales-archive.service');
const { BluesalesApiService, BluesalesSyncPausedError } = require('../dist/bluesales/bluesales-api.service');
const { BluesalesSyncService } = require('../dist/bluesales/bluesales-sync.service');
const { BluesalesMetricsService } = require('../dist/bluesales/bluesales-metrics.service');
const { USAGE_TARGET_MS, usagePeriodStart } = require('../dist/bluesales/bluesales-usage');
const { OrderLifecycleService } = require('../dist/orders/order-lifecycle.service');
const { ProductionFilesService } = require('../dist/orders/production-files.service');
const { StorageCleanupService } = require('../dist/storage/storage-cleanup.service');
const { CLEANUP_TAG, COMPLETE_TAG, LIFECYCLE_STATUSES } = require('../dist/orders/order-lifecycle.policy');

const config = { get: (key, fallback) => ({ BLUESALES_LOGIN: 'test', BLUESALES_PASSWORD: 'test' })[key] ?? fallback };
const at = (time, day = 14) => new Date(`2026-12-${day}T${time}+03:00`);

test('budget is checked after queue waits and again on retries, without blocking ordinary requests', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: at('04:30:00') });
  const options = { budgetPeriodStart: usagePeriodStart(new Date()) };
  let balance = 10000;
  const metrics = { remainingMs: async () => balance, recordSuccess: async () => {} };
  const api = new BluesalesApiService(config, metrics, { enabled: true });
  api.waitForRequestGap = async () => { balance = 0; };
  const fetch = t.mock.method(global, 'fetch', async () => Response.json({ orders: [] }));
  await assert.rejects(api.getOrdersByIds([1], options), BluesalesSyncPausedError);
  assert.equal(fetch.mock.callCount(), 0);
  await api.getOrdersByIds([2]);
  assert.equal(fetch.mock.callCount(), 1);
  balance = 10000;
  api.waitForRequestGap = async () => {};
  api.sleep = async () => t.mock.timers.setTime(at('05:00:00').getTime());
  fetch.mock.mockImplementationOnce(async () =>
    Response.json({ error: 'Уже выполняется одно или несколько других обращений к API' }));
  await assert.rejects(api.getOrdersByIds([3], options), BluesalesSyncPausedError);
  assert.equal(fetch.mock.callCount(), 2);
});

test('archive respects Moscow window, disabled import and overlapping runs', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: at('04:29:59') });
  const sync = { canRefreshFromBluesales: true };
  let reads = 0;
  const progress = { findUnique: async () => { reads++; return null; }, deleteMany: async () => {} };
  const job = new BluesalesArchiveService({ bluesalesArchiveCursor: progress }, {}, sync);
  job.candidates = async () => [];
  await job.refreshOldOrders();
  t.mock.timers.setTime(at('04:30:00').getTime());
  sync.canRefreshFromBluesales = false;
  await job.refreshOldOrders();
  assert.equal(reads, 0);
  sync.canRefreshFromBluesales = true;
  await Promise.all([job.refreshOldOrders(), job.refreshOldOrders()]);
  t.mock.timers.setTime(at('05:00:00').getTime());
  await job.refreshOldOrders();
  assert.equal(reads, 1);
});

// Use a dedicated migrated database. No live BlueSales requests or file deletions.
const url = process.env.ARCHIVE_TEST_DATABASE_URL;
test('archive resumes oldest-first after budget exhaustion and feeds the regular cleanup worker', { skip: !url }, async t => {
  assert.equal(new URL(url).hostname, '127.0.0.1');
  assert.equal(new URL(url).pathname, '/archive_test');
  const prisma = new PrismaClient({ datasourceUrl: url });
  assert.equal(await prisma.order.count(), 0);
  assert.equal(await prisma.bluesalesRequestMetric.count(), 0);
  t.after(async () => {
    await prisma.bluesalesArchiveCursor.deleteMany();
    await prisma.bluesalesRequestMetric.deleteMany();
    await prisma.order.deleteMany({ where: { orderNumber: { startsWith: 'archive-test-' } } });
    await prisma.$disconnect();
  });
  const oldest = new Date('2024-01-01T00:00:00Z');
  const newer = new Date('2024-02-01T00:00:00Z');
  for (let id = 1; id <= 45; id++) {
    await prisma.order.create({ data: {
      orderNumber: 'archive-test-' + id, source: 'BLUESALES', createdAt: id === 1 ? newer : oldest,
      bluesalesInfo: { create: { bsOrderId: id, bsCreatedAt: id === 1 ? null : oldest } },
      systemTags: id === 2 || id === 3 ? { create: { kind: CLEANUP_TAG, completedAt: id === 3 ? oldest : null } }
        : id === 4 ? { create: { kind: COMPLETE_TAG } } : undefined,
    } });
  }
  t.mock.timers.enable({ apis: ['Date'], now: at('04:30:00') });
  const inbound = { enabled: true };
  const metrics = new BluesalesMetricsService(prisma);
  const api = new BluesalesApiService(config, metrics, inbound);
  api.waitForRequestGap = async () => {};
  const sync = new BluesalesSyncService(api, prisma, config, { notifyOrderStatus: async () => {} },
    { maybeAssign: async () => {} }, inbound);
  const run = () => new BluesalesArchiveService(prisma, api, sync).refreshOldOrders();
  const batches = [];
  t.mock.method(global, 'fetch', async (request, init) => {
    const { ids } = JSON.parse(init.body);
    batches.push(ids);
    return Response.json({ orders: ids.filter(id => id !== 23).map(id => ({
      id, date: id === 1 ? null : (id === 24 ? newer : oldest).toISOString(),
      orderStatus: { id: LIFECYCLE_STATUSES.delivered, name: 'Доставлен' },
      customFields: id === 4 ? [{ fieldName: 'Дедлайн отправки', value: '01.02.2024' }] : [],
    })) });
  });
  // Spend the rest of the period on another task just after the first batch.
  const record = metrics.recordSuccess.bind(metrics);
  metrics.recordSuccess = async request => {
    await record(request);
    if (batches.length === 1) await record({ ...request, label: 'other', durationMs: USAGE_TARGET_MS });
  };
  await run();
  assert.deepEqual(batches, [Array.from({ length: 20 }, (_, i) => i + 4)]);
  assert.equal(await prisma.bluesalesArchiveCursor.count(), 1);
  t.mock.timers.setTime(at('04:30:00', 15).getTime());
  await run();
  assert.deepEqual(batches[1], Array.from({ length: 20 }, (_, i) => i + 24));
  assert.deepEqual(batches[2], [44, 45, 1]);
  assert.equal(batches.length, 3);
  assert.equal(await prisma.bluesalesArchiveCursor.count(), 0);
  assert.equal(await prisma.bluesalesRequestMetric.count({ where: { label: 'order-archive-sync' } }), 3);
  const info = await prisma.bluesalesOrderInfo.findUniqueOrThrow({ where: { bsOrderId: 4 } });
  assert.equal(info.orderStatusId, LIFECYCLE_STATUSES.delivered);
  const lifecycle = new OrderLifecycleService(prisma);
  await lifecycle.tick(CLEANUP_TAG, false);
  const tag = await prisma.orderSystemTag.findUniqueOrThrow({ where: { orderId_kind: { orderId: info.orderId, kind: CLEANUP_TAG } } });
  assert.equal(tag.completedAt, null);
});

test('only repeated, confirmed omissions authorize cleanup, and a return cancels it', { skip: !url }, async t => {
  assert.equal(new URL(url).hostname, '127.0.0.1');
  assert.equal(new URL(url).pathname, '/archive_test');
  const prisma = new PrismaClient({ datasourceUrl: url });
  assert.equal(await prisma.order.count(), 0);
  t.after(async () => {
    await prisma.storedFileDeletion.deleteMany({ where: { orderNumber: { startsWith: 'missing-test-' } } });
    await prisma.order.deleteMany({ where: { orderNumber: { startsWith: 'missing-test-' } } });
    await prisma.user.deleteMany({ where: { username: 'archive-test' } });
    await prisma.$disconnect();
  });
  const old = new Date('2024-01-01T00:00:00Z');
  const author = await prisma.user.create({ data: { username: 'archive-test', name: 'test', passwordHash: 'unused' } });
  const photo = id => ({ filename: 'test.jpg', objectKey: 'missing-test-' + id + '.jpg', createdAt: old });
  for (const id of [1, 2, 3, 4, 6]) {
    await prisma.order.create({ data: {
      orderNumber: 'missing-test-' + id, source: 'BLUESALES',
      bluesalesInfo: { create: { bsOrderId: id, bsCreatedAt: old, lastSyncedAt: old, orderStatusId: 145338 } },
      printPhotos: [1, 2, 6].includes(id) ? { create: photo(id) } : undefined,
      messages: id === 1 ? { create: { authorId: author.id, attachments: { create: photo(5) } } } : undefined,
    } });
  }
  const info = id => prisma.bluesalesOrderInfo.findUniqueOrThrow({ where: { bsOrderId: id } });
  const tags = () => prisma.orderSystemTag.findMany({ where: { kind: CLEANUP_TAG }, orderBy: { orderId: 'asc' } });
  const inbound = { enabled: true };
  const control = { id: 4, date: old.toISOString(), orderStatus: { id: 145338, name: 'Новый' } };
  const partial = { orders: [control], count: 1, notReturnedCount: 0 };
  let page = partial;
  const api = { isConfigured: true, getOrdersByIdsPage: async () => page };
  const sync = new BluesalesSyncService(api, prisma, config, {}, {}, inbound);
  const job = new BluesalesArchiveService(prisma, api, sync);
  const cleanup = new StorageCleanupService(prisma);
  const lifecycle = new OrderLifecycleService(prisma, cleanup, new ProductionFilesService(prisma, null, cleanup));
  t.mock.timers.enable({ apis: ['Date'], now: at('04:30:00', 16) });
  const night = async (day, response = partial) => {
    t.mock.timers.setTime(at('04:30:00', day).getTime());
    page = response;
    await job.refreshOldOrders();
  };
  await night(16, { orders: [], count: 0, notReturnedCount: 0 });
  await night(16, { ...partial, notReturnedCount: 1 });
  await night(16, { ...partial, count: 2 });
  await night(16, { ...partial, orders: [{ id: 777 }] });
  assert.equal((await info(1)).archiveMissingDays, 0);
  await night(16);
  await night(16);
  assert.equal((await info(1)).archiveMissingDays, 1);
  await night(17);
  await lifecycle.tick(CLEANUP_TAG, true);
  assert.deepEqual(await tags(), []);
  await night(18);
  await lifecycle.tick(CLEANUP_TAG, false);
  assert.equal((await tags()).length, 3);
  assert.equal((await info(3)).archiveMissingDays, 0, 'orders without media are ignored');
  // PostgreSQL defaults use the real database clock, align the tags with the test clock.
  await prisma.orderSystemTag.updateMany({ data: { markedAt: at('06:00:00', 18) } });
  await night(19, { ...partial, count: 2, orders: [control, { ...control, id: 2 }] });
  assert.equal((await info(2)).archiveMissingDays, 0);
  await lifecycle.tick(CLEANUP_TAG, true);
  assert.equal((await tags()).length, 2);
  await prisma.attachment.create({ data: {
    ...photo(7), createdAt: at('10:00:00', 24), printPhotoOrderId: (await info(6)).orderId,
  } });
  await night(25);
  await lifecycle.tick(CLEANUP_TAG, true);
  assert.equal(await prisma.attachment.count(), 5);
  await night(26, { orders: [], count: 0, notReturnedCount: 0 });
  await lifecycle.tick(CLEANUP_TAG, true);
  assert.equal(await prisma.attachment.count(), 5, 'no fresh confirmation after seven days');
  await night(27);
  await lifecycle.tick(CLEANUP_TAG, true);
  assert.deepEqual((await prisma.attachment.findMany({ orderBy: { id: 'asc' } })).map(a => a.objectKey),
    [photo(2).objectKey, photo(6).objectKey, photo(7).objectKey]);
  assert.ok((await tags())[0].completedAt);
  assert.equal((await tags())[1].markedAt.getTime(), Date.now(), 'new uploads restart the grace period');
  assert.equal(await prisma.storedFileDeletion.count({ where: { objectKey: { in: [photo(1).objectKey, photo(5).objectKey] } } }), 2);
  assert.equal(await prisma.order.count(), 5);
  assert.equal(await prisma.message.count(), 1);
});
