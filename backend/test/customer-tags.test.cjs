const { test } = require('node:test');
const assert = require('node:assert/strict');
const { CustomerTagsController } = require('../dist/bluesales/customer-tags.controller');

const body = { vkId: 123, tagName: ' срочно ' };
const tag = { bsTagId: '8', name: 'Срочно' };
const customer = { id: 45, vk: { id: '123' }, tags: [{ id: 7, name: 'VIP' }] };

function setup(customers = [customer], matches = [tag]) {
  const updates = [], synced = [];
  const controller = new CustomerTagsController({
    async send(method, data) {
      if (method === 'customers.get') {
        assert.deepEqual(data.vkIds, ['123']);
        return { customers: structuredClone(customers) };
      }
      assert.equal(method, 'customers.update');
      updates.push(data);
    },
  }, { bluesalesTag: { findMany({ where }) {
    assert.deepEqual(where.name, { equals: 'срочно', mode: 'insensitive' });
    return matches;
  } } }, { upsertLead: c => synced.push(c) });
  return { controller, updates, synced };
}

test('preserves existing tags and syncs the updated customer', async () => {
  const { controller, updates, synced } = setup();
  assert.equal((await controller.assign(body)).added, true);
  assert.deepEqual(updates, [{ id: 45, tags: [{ id: 7 }, { id: 8 }] }]);
  assert.deepEqual(synced[0].tags.map(t => t.name), ['VIP', 'Срочно']);
});

test('repeating a request skips the BlueSales write', async () => {
  const { controller, updates } = setup([{ ...customer, tags: [{ id: 8 }] }]);
  assert.equal((await controller.assign({ ...body, vkId: '123' })).added, false);
  assert.deepEqual(updates, []);
});

for (const [label, customers, matches, status, input = body] of [
  ['invalid VK ID', [customer], [tag], 400, { ...body, vkId: -1 }],
  ['blank name', [customer], [tag], 400, { ...body, tagName: ' ' }],
  ['missing tag', [customer], [], 404],
  ['duplicate tag', [customer], [tag, tag], 409],
  ['missing customer', [], [tag], 404],
  ['duplicate customer', [customer, customer], [tag], 409],
  ['wrong VK ID', [{ ...customer, vk: { id: '321' } }], [tag], 502],
  ['incomplete tags', [{ ...customer, tags: [{}] }], [tag], 502],
]) {
  test(label, async () => {
    const { controller, updates, synced } = setup(customers, matches);
    await assert.rejects(controller.assign(input), { status });
    assert.deepEqual(updates, []);
    assert.deepEqual(synced, []);
  });
}
