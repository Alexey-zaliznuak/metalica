const { test } = require('node:test');
const assert = require('node:assert/strict');
const { MessengerOrdersController } = require('../dist/bluesales/messenger-orders.controller');

const userId = '9007199254740993123';
const lead = { bsCustomerId: 45 };
const order = (id, date) => ({ id, date, internalNumber: '100', customer: { id: 45 } });
const page = (orders, notReturnedCount = 0) => ({ orders, notReturnedCount });

function setup(pages, leads = [lead]) {
  const queries = [], offsets = [];
  const controller = new MessengerOrdersController({
    lead: { findMany: query => { queries.push(query); return leads; } },
  }, {
    async send(method, data, priority) {
      assert.equal(method, 'orders.get');
      assert.equal(priority, 'interactive');
      assert.equal(data.customerId, 45);
      offsets.push(data.startRowNumber);
      return pages.shift();
    },
  });
  return { controller, queries, offsets };
}

for (const channel of ['max', 'instagram', 'telegram', 'vk']) {
  test(channel + ' preserves large user IDs and returns the latest BlueSales ID', async () => {
    const { controller, queries, offsets } = setup([
      page([order(99, '31.12.2025')], 2),
      page([order(7, '01.01.2026 10:00'), order(6, '01.01.2026 10:00')]),
    ]);
    assert.deepEqual(await controller.latest(channel, userId), { bsOrderId: 7 });
    assert.equal(queries[0].where[channel + 'UserId'], userId);
    assert.deepEqual(offsets, [0, 1]);
  });
}

for (const [label, status, pages, leads, channel = 'vk', id = userId] of [
  ['unsupported channel', 400, [], [], 'whatsApp'],
  ['invalid ID', 400, [], [], 'telegram', 'abc'],
  ['unknown customer', 404, [], []],
  ['ambiguous customer', 409, [], [lead, { bsCustomerId: 46 }]],
  ['no orders', 404, [page([])]],
  ['wrong customer', 502, [page([{ id: 1, customer: { id: 12 } }])]],
  ['incomplete response', 502, [page([], 1)]],
  ['repeated page', 502, [page([order(1)], 1), page([order(1)], 1)]],
]) {
  test(label, async () => {
    const { controller, offsets } = setup(pages, leads);
    await assert.rejects(controller.latest(channel, id), { status });
    if (leads) assert.deepEqual(offsets, []);
  });
}
