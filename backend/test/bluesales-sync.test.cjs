// Run after npm run build: node --test test/bluesales-sync.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
process.env.BLUESALES_SYNC_TIME_ZONE = 'Europe/Moscow';
const { getBluesalesSyncSchedule } = require('../dist/bluesales/bluesales-sync.schedule');
const { BluesalesSyncService } = require('../dist/bluesales/bluesales-sync.service');
const { BluesalesApiService } = require('../dist/bluesales/bluesales-api.service');

const at = (time) => new Date(`2026-09-15T${time}+03:00`);
const config = { get: (key, fallback) => ({ BLUESALES_LOGIN: 'test', BLUESALES_PASSWORD: 'test' })[key] ?? fallback };
const forbidden = new Proxy({}, { get: (_, key) => () => assert.fail(`Unexpected call: ${String(key)}`) });

function syncService() {
  const service = new BluesalesSyncService({ isConfigured: true, withLabel: (_label, task) => task() }, forbidden, config, null, null, { enabled: true });
  service.loopActive = true;
  service.logger = { log() {}, error() {}, debug() {} };
  return service;
}

test('sync keeps BlueSales network IDs as strings and preserves omitted accounts', async () => {
  const service = syncService();
  const calls = [];
  service.prisma = {
    lead: {
      findUnique: async () => null,
      upsert: async args => { calls.push(args); return { id: 1 }; },
    },
    $executeRaw: async () => 0,
  };
  await service.upsertLead({
    id: 42, vk: { id: '123', messagesGroupId: '4' }, telegram: { id: 6598966288 },
    instagram: { id: '12345678901234567' }, max: { id: '456' }, whatsApp: { id: '71234567890' },
  }, false);
  for (const data of [calls[0].create, calls[0].update]) {
    assert.equal(data.vkUserId, '123');
    assert.equal(data.vkDialogUrl, 'https://vk.com/gim4?sel=123');
    assert.equal(data.telegramUserId, '6598966288');
    assert.equal(data.instagramUserId, '12345678901234567');
    assert.equal(data.maxUserId, '456');
    assert.equal(data.whatsAppUserId, '71234567890');
  }
  await service.upsertLead({ id: 42, max: null, telegram: { id: '789' } }, false);
  assert.equal(calls[1].update.maxUserId, null);
  assert.equal(calls[1].update.telegramUserId, '789');
  assert.equal(calls[1].update.instagramUserId, undefined);
  assert.equal(calls[1].update.vkUserId, undefined);
  assert.equal(calls[1].update.vkDialogUrl, undefined);
});

test('social ID diagnostics compare only this customer and omit raw personal data', async () => {
  const { BluesalesDiagController } = require('../dist/bluesales/bluesales-diag.controller');
  const diag = new BluesalesDiagController({
    order: { findFirst: async () => ({ orderNumber: '55', leadId: 7, bluesalesInfo: {
      bsCustomerId: 42, rawPayload: { customer: { id: 42, phone: 'secret', telegram: { id: '123' } } },
    } }) },
    lead: { findUnique: async () => ({ bsCustomerId: 42, telegramUserId: '123' }) },
  }, { getCustomersByIds: async ids => {
    assert.deepEqual(ids, [42]);
    return [{ id: 43 }, { id: 42, telegram: { id: '456', name: 'secret' }, comments: 'secret' }];
  } });
  const data = await diag.socialIds('55');
  assert.equal(data.orderCustomer.telegramUserId, '123');
  assert.equal(data.lead.telegramUserId, '123');
  assert.equal(data.liveCustomer.telegramUserId, '456');
  assert.doesNotMatch(JSON.stringify(data), /secret/);
});

test('Moscow schedule keeps all syncs enabled and changes the multiplier at each boundary', () => {
  for (const [time, phase, enabled, multiplier] of [
    ['00:59:59.999', 'night', true, 3],
    ['01:00:00', 'night', true, 1.5],
    ['02:00:00', 'night', true, 1.5],
    ['05:59:59.999', 'night', true, 1.5],
    ['06:00:00', 'morning', true, 1.5],
    ['08:59:59', 'morning', true, 1.5],
    ['09:00:00', 'day', true, 1],
    ['20:59:59', 'day', true, 1],
    ['21:00:00', 'day', true, 1],
    ['23:59:59.999', 'day', true, 1],
    ['00:00:00', 'night', true, 3],
  ]) {
    const schedule = getBluesalesSyncSchedule(at(time));
    assert.equal(schedule.phase, phase, time);
    assert.equal(schedule.ordersEnabled, enabled, time);
    assert.equal(schedule.leadsEnabled, enabled, time);
    assert.equal(schedule.pauseMultiplier, multiplier, time);
  }
});

test('nightly cron jobs run two times in three ticks', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: at('02:00:00') });
  const service = syncService();
  for (const [handler, job] of [
    ['handleFastSync', 'runFastSync'],
    ['handleLeadSync', 'runLeadSync'],
    ['handleRecentBackfill', 'runRecentBackfill'],
  ]) {
    let runs = 0;
    service[job] = async () => { runs++; };
    for (let tick = 0; tick < 6; tick++) await service[handler]();
    assert.equal(runs, 4, handler);
  }
});

test('continuous BlueSales loops process batches at night and use a 1.5x delay', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: at('02:00:00') });
  for (const [loop, batch, pause] of [
    ['runRefreshLoop', 'refreshBatch', 'refreshPauseMs'],
    ['runLeadsLoop', 'refreshLeadsBatch', 'leadsPauseMs'],
  ]) {
    const service = syncService();
    let calls = 0;
    service[batch] = async () => { calls++; return 0; };
    service.sleep = async (ms) => {
      assert.equal(calls, 1);
      assert.equal(ms, service[pause] * 1.5);
      service.loopActive = false;
    };
    await service[loop]();
    assert.equal(calls, 1, loop);
  }
});

test('manual refresh runs at night', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: at('02:00:00') });
  const service = syncService();
  const refreshed = [];
  service.pendingManualRefreshIds.add(42);
  service.refreshSingleOrder = async (id) => refreshed.push(id);
  service.sleep = async () => assert.fail('Manual refresh should not wait for morning');
  await service.pumpManualRefreshes();
  assert.deepEqual(refreshed, [42]);
});

test('an orders response arriving after 01:00 is applied', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: at('00:59:59') });
  const service = syncService();
  service.api.getOrders = async () => {
    t.mock.timers.setTime(at('01:00:00').getTime());
    return [{ id: 1 }];
  };
  service.prisma = { bluesalesOrderInfo: { findMany: async () => [] } };
  service.syncReferenceDictionaries = async () => {};
  service.upsertLead = async () => null;
  const updated = [];
  service.upsertOrder = async (order) => updated.push(order.id);
  service.syncOrderArtistsToBluesales = async () => {};
  assert.deepEqual(await service.runFastSync(), { orders: 1 });
  assert.deepEqual(updated, [1]);
});

test('a leads response arriving after 01:00 is applied', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: at('00:59:59') });
  const service = syncService();
  service.api.getCustomers = async () => {
    t.mock.timers.setTime(at('01:00:00').getTime());
    return [{ id: 1 }];
  };
  service.upsertLeads = async (customers) => { assert.deepEqual(customers, [{ id: 1 }]); return 1; };
  assert.deepEqual(await service.runLeadSync(), { leads: 1 });
});

test('order and lead incremental syncs use separate request labels', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: at('12:00:00') });
  const labels = [];
  const service = new BluesalesSyncService(
    { isConfigured: true, withLabel: (label, task) => { labels.push(label); return task(); } },
    forbidden,
    config,
    null,
    null,
    { enabled: true },
  );
  service.logger = { log() {}, error() {}, debug() {} };
  service.runFastSync = async () => ({ orders: 0 });
  service.runLeadSync = async () => ({ leads: 0 });
  await service.handleFastSync();
  await service.handleLeadSync();
  assert.deepEqual(labels, ['fast-sync', 'lead-fast-sync']);
});

test('API allows queued sync reads at the 01:00 boundary', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: at('00:59:59') });
  const api = new BluesalesApiService(config, { recordSuccess: async () => {} }, { enabled: true });
  api.waitForRequestGap = async () => t.mock.timers.setTime(at('01:00:00').getTime());
  const fetch = t.mock.method(global, 'fetch', async () => ({ status: 200, text: async () => '{}' }));
  assert.deepEqual(await api.getOrdersByIds([1]), []);
  assert.deepEqual(await api.getCustomersByIds([1]), []);
  assert.deepEqual(await api.getOrdersByIds([1], 'interactive', true), []);
  assert.deepEqual(await api.getOrdersByIds([1], 'interactive'), []);
  assert.equal(fetch.mock.callCount(), 4);
});

test('pagination can send a new page after 01:00', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: at('00:59:59') });
  const api = new BluesalesApiService(config, { recordSuccess: async () => {} }, { enabled: true });
  api.waitForRequestGap = async () => {};
  const fetch = t.mock.method(global, 'fetch', async () => {
    t.mock.timers.setTime(at('01:00:00').getTime());
    return { status: 200, text: async () => JSON.stringify({ count: 1, notReturnedCount: 0, orders: [{ id: 1 }] }) };
  });
  assert.deepEqual(await api.getOrders(), [{ id: 1 }]);
  assert.equal(fetch.mock.callCount(), 2);
});

test('local artist is sent to BS only when different, with no incoming assignment', async () => {
  for (const [name, remote, expected] of [
    ['Катя', 'Аня', 1], ['Катя', 'Катя', 0], ['Катя', '', 1],
    [null, 'Аня', 0], ['', 'Аня', 0], [' Катя ', ' Катя ', 0],
  ]) {
    const service = syncService();
    const writes = [];
    service.prisma = { order: { findMany: async ({ where }) => [{ id: where.id.in[0],
      sketchDesigner: name === null ? null : { name },
      bluesalesInfo: { bsOrderId: 101 },
    }] } };
    service.getCrmArtistFieldId = async () => 9001;
    service.api.setOrdersCustomField = async (...args) => writes.push(args);
    await service.syncOrderArtistToBluesales(7, {
      id: 101,
      customFields: [{ fieldId: 9001, fieldName: 'Художник СРМ', value: 'id-from-bs', valueAsText: remote }],
    });
    assert.equal(writes.length, expected);
    if (expected) assert.deepEqual(writes[0], [[101], 9001, 'Катя', 'background']);
  }
});

test('artist sync uses field metadata and skips obsolete BS bindings', async () => {
  const service = syncService();
  const writes = [];
  service.prisma = { order: { findMany: async ({ where }) => [{ id: where.id.in[0],
    sketchDesigner: { name: 'Катя' }, bluesalesInfo: { bsOrderId: 101 },
  }] } };
  service.api.setOrdersCustomField = async (...args) => writes.push(args);
  await service.syncOrderArtistToBluesales(7, { id: 100, customFields: [] });
  assert.equal(writes.length, 0);
  await service.syncOrderArtistToBluesales(7, { id: 101, customFields: [{ fieldId: 123, fieldName: ' Художник СРМ ', valueAsText: 'Аня' }] });
  assert.deepEqual(writes[0], [[101], 123, 'Катя', 'background']);
});

test('artist sync retries on subsequent passes without failing order import', async () => {
  const service = syncService();
  let attempts = 0;
  service.prisma = { order: { findMany: async ({ where }) => [{ id: where.id.in[0],
    sketchDesigner: { name: 'Катя' }, bluesalesInfo: { bsOrderId: 101 },
  }] } };
  service.getCrmArtistFieldId = async () => 9001;
  service.api.setOrdersCustomField = async () => { attempts++; throw new Error('BS unavailable'); };
  await service.syncOrderArtistToBluesales(7, { id: 101, customFields: [] });
  await service.syncOrderArtistToBluesales(7, { id: 101, customFields: [] });
  assert.equal(attempts, 2);
});

test('artist API write touches only the target custom field', async () => {
  const api = Object.create(BluesalesApiService.prototype);
  api.logger = { log() {} };
  let call;
  api.send = async (...args) => { call = args; };
  await api.setOrderCustomField(101, 6265, 'Катя');
  assert.deepEqual(call, ['orders.updateMany', {
    ids: [101], customFieldValue: { fieldId: 6265, value: 'Катя' },
  }, 'background']);
});

test('CRM artist sync ignores the old dropdown and writes the new text field', async () => {
  const service = syncService();
  const writes = [];
  service.prisma = { order: { findMany: async ({ where }) => [{ id: where.id.in[0], sketchDesigner: { name: 'Полина Вишнякова' }, bluesalesInfo: { bsOrderId: 12836039 } }] } };
  service.api.setOrdersCustomField = async (...args) => writes.push(args);
  await service.syncOrderArtistToBluesales(15133, { id: 12836039, customFields: [
    { fieldId: 6265, fieldName: 'Художник', valueAsText: 'Полина Вишнякова' },
    { fieldId: 9001, fieldName: 'Художник СРМ', value: '' },
  ] });
  assert.deepEqual(writes, [[[12836039], 9001, 'Полина Вишнякова', 'background']]);
});

test('CRM artist sync never falls back to the old field ID', async () => {
  const service = syncService();
  service.prisma = { order: { findMany: async ({ where }) => [{ id: where.id.in[0], sketchDesigner: { name: 'Полина Вишнякова' }, bluesalesInfo: { bsOrderId: 101 } }] } };
  service.getCrmArtistFieldId = async () => null;
  service.api.setOrdersCustomField = async () => assert.fail('must not write without new field ID');
  await service.syncOrderArtistToBluesales(7, { id: 101, customFields: [{ fieldId: 6265, fieldName: 'Художник', valueAsText: 'Полина' }] });
});

test('CRM artist field ID comes from configuration or cached database metadata', async () => {
  const service = syncService();
  service.config = { get: (key) => key === 'BLUESALES_CRM_ARTIST_FIELD_ID' ? '9001' : undefined };
  assert.equal(await service.getCrmArtistFieldId(), 9001);
  service.config = { get: () => undefined };
  let queries = 0;
  service.prisma = { $queryRaw: async () => { queries++; return [{ fieldId: '9002' }]; } };
  assert.equal(await service.getCrmArtistFieldId(), 9002);
  assert.equal(await service.getCrmArtistFieldId(), 9002);
  assert.equal(queries, 1);
});

test('artist batch groups by field and name, skips unchanged, empty and obsolete orders', async () => {
  const service = syncService();
  const writes = [];
  let reads = 0;
  const local = [
    [1, 'Катя', 101], [2, 'Катя', 102], [3, 'Аня', 103],
    [4, 'Катя', 104], [5, null, 105], [6, 'Катя', 999], [7, 'Катя', 107],
  ];
  service.prisma = { order: { findMany: async () => {
    reads++;
    return local.map(([id, name, bsOrderId]) => ({ id, sketchDesigner: name ? { name } : null, bluesalesInfo: { bsOrderId } }));
  } } };
  const updates = new Map(local.map(([id]) => [id, {
    id: 100 + id,
    customFields: [{ fieldId: id === 7 ? 9002 : 9001, fieldName: 'Художник СРМ', value: id === 4 ? 'Катя' : '' }],
  }]));
  service.api.setOrdersCustomField = async (...args) => writes.push(args);
  await service.syncOrderArtistsToBluesales(updates);
  assert.equal(reads, 1);
  assert.deepEqual(writes, [
    [[101, 102], 9001, 'Катя', 'background'],
    [[103], 9001, 'Аня', 'background'],
    [[107], 9002, 'Катя', 'background'],
  ]);
});

test('artist batches split at 500 and continue after a failed chunk', async () => {
  const service = syncService();
  const updates = new Map(Array.from({ length: 1001 }, (_, index) => [index + 1, {
    id: index + 1, customFields: [{ fieldId: 9001, fieldName: 'Художник СРМ', value: '' }],
  }]));
  service.prisma = { order: { findMany: async () => [...updates.keys()].map(id => ({ id, sketchDesigner: { name: 'Катя' }, bluesalesInfo: { bsOrderId: id } })) } };
  const sizes = [];
  service.api.setOrdersCustomField = async (ids) => { sizes.push(ids.length); if (sizes.length === 1) throw new Error('BS unavailable'); };
  await service.syncOrderArtistsToBluesales(updates);
  assert.deepEqual(sizes, [500, 500, 1]);
});

test('mass sync paths collect artist changes and flush once after all imports', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: at('12:00:00') });
  for (const method of ['runFastSync', 'refreshBatch', 'syncOrdersWindow']) {
    const service = syncService();
    const bsOrders = [{ id: 101 }, { id: 102 }];
    const events = [];
    service.api.getOrders = async () => bsOrders;
    service.api.getOrdersByIds = async () => bsOrders;
    service.prisma = { bluesalesOrderInfo: { findMany: async () => bsOrders.map(order => ({ bsOrderId: order.id, orderId: order.id, lastSyncedAt: at('11:00:00') })) } };
    service.syncReferenceDictionaries = async () => {};
    service.upsertLead = async () => null;
    service.upsertOrder = async (order, lead, existing, observed, collector) => {
      events.push(`import:${order.id}`);
      assert.ok(collector instanceof Map);
      await service.syncOrderArtistToBluesales(order.id, order, collector);
    };
    service.syncOrderArtistsToBluesales = async (collector) => {
      events.push('flush');
      assert.equal(collector.size, 2);
    };
    await service[method](at('00:00:00'), at('12:00:00'));
    assert.deepEqual(events, ['import:101', 'import:102', 'flush'], method);
  }
});

test('custom field batch API deduplicates IDs and enforces its size limit', async () => {
  const api = Object.create(BluesalesApiService.prototype);
  api.logger = { log() {} };
  const calls = [];
  api.send = async (...args) => calls.push(args);
  await api.setOrdersCustomField([101, 102, 101], 9001, 'Катя');
  await api.setOrdersCustomField([], 9001, 'Катя');
  assert.deepEqual(calls, [['orders.updateMany', { ids: [101, 102], customFieldValue: { fieldId: 9001, value: 'Катя' } }, 'background']]);
  await assert.rejects(api.setOrdersCustomField(Array.from({ length: 501 }, (_, i) => i + 1), 9001, 'Катя'));
  assert.equal(calls.length, 1);
});

test('custom field write logs the actual response without an extra read request', async () => {
  const api = Object.create(BluesalesApiService.prototype);
  const messages = [];
  const calls = [];
  api.logger = { log: (message) => messages.push(message) };
  api.send = async (...args) => { calls.push(args); return { updated: 0, details: 'custom field ignored' }; };
  await api.setOrdersCustomField([12836039], 7194, 'Полина Вишнякова');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'orders.updateMany');
  // Contract from the official BlueSales API demo: updateMany takes a single customFieldValue.
  assert.deepEqual(calls[0][1], { ids: [12836039], customFieldValue: { fieldId: 7194, value: 'Полина Вишнякова' } });
  assert.equal('customFields' in calls[0][1], false);
  assert.match(messages[0], /7194/);
  assert.match(messages[0], /Полина Вишнякова/);
  assert.match(messages[0], /"updated":0/);
  assert.match(messages[0], /custom field ignored/);
});
