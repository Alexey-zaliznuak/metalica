const { test } = require('node:test');
const assert = require('node:assert/strict');
const { McpSession } = require('../dist/mcp/session');
const { toolCatalog } = require('../dist/mcp/tools');
const { BluesalesRejectedError, BluesalesTimeoutError } = require('../dist/bluesales/bluesales-api.service');
const { readCart } = require('../dist/mcp/cart');

function fixture(answer, local = [], allowDelete = false) {
  const calls = [], reservations = new Map();
  const api = { async send(method, data, options) {
    calls.push({ method, data });
    assert.equal(options.label, 'mcp');
    return answer(method, data);
  } };
  const db = {
    $queryRaw: async () => [],
    lead: { findMany: async () => local, findUnique: async () => ({ id: 1 }), updateMany: async () => {} },
    bluesalesOrderInfo: { count: async () => 0 },
    mcpCreation: {
      async createMany({ data: [row] }) {
        if (reservations.has(row.key)) return { count: 0 };
        reservations.set(row.key, row);
        return { count: 1 };
      },
      async findUnique({ where }) { return reservations.get(where.key); },
      async update({ where, data }) { Object.assign(reservations.get(where.key), data); },
      async deleteMany({ where }) { reservations.delete(where.key); },
    },
    $transaction: arr => Promise.all(arr),
  };
  const sync = { upsertLead: async () => 1, upsertOrder: async () => {} };
  const session = new McpSession(db, api, sync, { userId: 1, allowDelete }, async () => {});
  return { calls, run: (name, args) => toolCatalog.find(t => t.name === name).execute(session, args) };
}
const page = (key, rows, notReturnedCount = 0) => ({ [key]: rows, count: rows.length, notReturnedCount });
const orders = (...rows) => page('orders', rows);
const customers = (...rows) => page('customers', rows);
const userId = '900719925474099325';
const customer = { id: 1, vk: { id: userId } };
const ensure = { channel: 'vk', userId, order: { orderStatus: { name: 'Новый' } } };

for (const channel of ['vk', 'max', 'instagram', 'telegram']) {
  test('lookup and newest order across pages: ' + channel, async () => {
    const client = { id: 1, [channel]: { id: userId } };
    const { run } = fixture((method, data) => {
      if (method === 'customers.get') {
        assert.deepEqual(data[channel + 'Ids'], [userId]);
        return customers(client);
      }
      assert.equal(method, 'orders.get');
      assert.equal(data.customerId, 1);
      return data.startRowNumber === 0 ? page('orders', [{ id: 101, date: '31.12.2025', customer }], 1)
        : orders({ id: 92, date: '01.01.2026', customer });
    });
    const result = await run('ensure_order', { ...ensure, channel });
    assert.equal(result.order.id, 92);
    assert.equal(result.created, false);
  });
}

test('MAX lookup uses known customer ID and still verifies the account', async () => {
  const { run } = fixture((method, data) => {
    assert.deepEqual(data.ids, [33]);
    return customers({ id: 33, max: { id: '44' } });
  }, [{ bsCustomerId: 33 }]);
  await assert.rejects(run('ensure_order', { ...ensure, channel: 'max' }), { code: 'MISMATCH' });
});

for (const [label, result, code] of [
  ['ambiguous', customers(customer, { ...customer, id: 2 }), 'AMBIGUOUS'],
  ['wrong account', customers({ id: 1, vk: { id: '1' } }), 'MISMATCH'],
  ['incomplete', { customers: [], count: 1, notReturnedCount: 0 }, 'INCOMPLETE_RESPONSE'],
  ['no pagination', { customers: [] }, 'INCOMPLETE_RESPONSE'],
]) {
  test('no creation if lookup is ' + label, async () => {
    const { run, calls } = fixture(() => result);
    await assert.rejects(run('ensure_order', { ...ensure, newCustomer: { fullName: 'Иван', crmStatus: { name: 'Лид' } } }), { code });
    assert.deepEqual(calls.map(c => c.method), ['customers.get']);
  });
}

test('successful order retry reuses ID, mismatched data and lost responses do not duplicate writes', async () => {
  let fail = false, writes = 0;
  const { run } = fixture(method => {
    if (method === 'customers.get') return customers(customer);
    if (method === 'orders.get') return orders({ ...ensure.order, id: 2, customer });
    assert.equal(method, 'orders.add');
    writes++;
    if (fail) throw new BluesalesTimeoutError();
    return { id: 2 };
  });
  const input = { customerId: 1, requestId: 'first', order: ensure.order };
  assert.equal((await run('create_order', input)).created, true);
  assert.equal((await run('create_order', input)).created, false);
  await assert.rejects(run('create_order', { ...input, order: { ...ensure.order, discount: 0.1 } }), { code: 'CONFLICT' });
  fail = true;
  input.requestId = 'second';
  await assert.rejects(run('create_order', input), BluesalesTimeoutError);
  await assert.rejects(run('create_order', input), { code: 'PENDING' });
  assert.equal(writes, 2);
});

test('explicit rejection permits a corrected create', async () => {
  let writes = 0;
  const { run } = fixture(method => {
    if (method === 'customers.get') return customers(customer);
    if (method === 'orders.get') return writes < 2 ? orders() : orders({ ...ensure.order, id: 2, customer });
    if (++writes === 1) throw new BluesalesRejectedError();
    return { id: 2 };
  });
  await assert.rejects(run('ensure_order', ensure), BluesalesRejectedError);
  assert.equal((await run('ensure_order', ensure)).created, true);
});

test('ensure_order validates references before creating a new customer', async () => {
  const { run, calls } = fixture(() => customers());
  const input = { ...ensure, newCustomer: { fullName: 'Иван', crmStatus: 'Обратился' } };
  await assert.rejects(run('ensure_order', { ...input, order: { orderStatus: 777 } }), { code: 'NOT_FOUND' });
  await assert.rejects(run('ensure_order', { ...input, order: { ...ensure.order, manager: 'Неизвестный' } }), { code: 'NOT_FOUND' });
  assert.ok(calls.every(c => c.method === 'customers.get'));
});

test('a product selector must identify exactly one cart line', async () => {
  const item = { id: 8, goods: { id: 12, name: 'Футболка' }, size: 'L', quantity: 1, price: 250 };
  const order = { id: 4, customer, goodsPositions: [item, { ...item, id: 9, size: 'M' }] };
  const { run } = fixture(method => {
    assert.equal(method, 'orders.get');
    return orders(order);
  });
  const remove = ref => run('update_cart', { orderId: 4, version: readCart(order).version, change: { action: 'remove', ...ref } });
  await assert.rejects(remove({ productName: ' футболка ' }), err =>
    err.code === 'AMBIGUOUS' && err.details.candidates.map(c => c.lineId).join() === '8,9');
  await assert.rejects(remove({ productId: 12 }), { code: 'AMBIGUOUS' });
  await assert.rejects(remove({ productName: 'Фут' }), { code: 'NOT_FOUND' });
  await assert.rejects(remove({ productId: 12, lineId: 8 }), { code: 'INVALID_INPUT' });
  await assert.rejects(remove({}), { code: 'INVALID_INPUT' });
});

test('cart checks readback and preserves sizes, unit costs and position fields across reordering', async () => {
  const item = { id: 8, goods: { id: 12, name: 'A' }, size: 'L', quantity: 1, price: 250,
    costPerItem: 100, customFields: [{ fieldId: 7, value: 'Синий' }] };
  const order = { id: 4, customer, goodsPositions: [item, { ...item, id: 9, size: 'M' }] };
  let ignore = true;
  const { run } = fixture((method, data) => {
    if (method === 'orders.get') return orders(structuredClone(order));
    assert.equal(method, 'orders.updateMany');
    assert.deepEqual(data.goodsPositions[0].customFields, item.customFields);
    assert.equal(data.goodsPositions[0].costPerItem, 100);
    if (!ignore) order.goodsPositions = data.goodsPositions.reverse();
    return {};
  });
  const input = { orderId: 4, version: readCart(order).version, change: { action: 'update', lineId: 9, fields: { price: 500 } } };
  await assert.rejects(run('update_cart', input), { code: 'NOT_CONFIRMED' });
  ignore = false;
  const cart = await run('update_cart', input);
  assert.equal(cart.lines[1].price, 500);
  assert.equal(cart.lines[0].price, 250);
});

test('client deletion requires opt-in, exact confirmation and no orders', async () => {
  const input = { customerId: 1, confirmation: 'DELETE CUSTOMER 1' };
  const disabled = fixture(() => assert.fail());
  await assert.rejects(disabled.run('delete_customer', input), { code: 'FORBIDDEN' });
  const { run, calls } = fixture(method => method === 'customers.get' ? customers(customer) : orders({ id: 1, customer }), [], true);
  await assert.rejects(run('delete_customer', { ...input, confirmation: 'DELETE CUSTOMER 2' }), { code: 'FORBIDDEN' });
  await assert.rejects(run('delete_customer', input), { code: 'CONFLICT' });
  assert.deepEqual(calls.map(c => c.method), ['customers.get', 'orders.get']);
});

test('live catalog scans sparse matches and returns an offset after the selected row', async () => {
  const { run } = fixture((method, data) => {
    assert.equal(method, 'goods.get');
    return data.startRowNumber === 0 ? page('goods', [{ id: 1, name: 'A' }], 2)
      : page('goods', [{ id: 2, name: 'B', marking: 'SKU42' }, { id: 3, name: 'C' }]);
  });
  const result = await run('list_products', { source: 'bluesales', query: 'sku', limit: 1 });
  assert.equal(result.items[0].id, 2);
  assert.equal(result.nextOffset, 2);
  assert.equal(result.hasMore, true);
});

test('adding a product selects an exact ID and size and preserves existing items', async () => {
  const existing = { id: 8, goods: { id: 12 }, quantity: 1, price: 250 };
  const order = { id: 4, customer, goodsPositions: [existing] };
  const { run, calls } = fixture((method, data) => {
    if (method === 'goods.get') return page('goods', [
      { id: 20, price: 1 }, { id: 22, price: 300, size: 'M' }, { id: 22, price: '395.50', size: 'L' },
    ]);
    if (method === 'orders.get') return orders(structuredClone(order));
    assert.equal(method, 'orders.updateMany');
    order.goodsPositions = data.goodsPositions.map((row, i) => ({ ...row, id: i + 8 }));
    return {};
  });
  const input = { orderId: 4, version: readCart(order).version, productId: 22 };
  await assert.rejects(run('add_order_product', input), { code: 'AMBIGUOUS' });
  await assert.rejects(run('add_order_product', { ...input, productId: 999 }), { code: 'NOT_FOUND' });
  assert.ok(calls.every(c => c.method === 'goods.get'));
  const cart = await run('add_order_product', { ...input, size: 'L' });
  assert.equal(cart.lines[0].price, 250);
  assert.equal(cart.lines[1].price, 395.5);
  assert.equal(cart.lines[1].goods.id, 22);
  assert.equal(cart.lines[1].quantity, 1);
});

test('adding by name checks exact matches across pages before writing, even with an explicit price', async () => {
  const { run, calls } = fixture((method, data) => {
    assert.equal(method, 'goods.get');
    return data.startRowNumber === 0 ? page('goods', [{ id: 12, name: 'Кружка' }], 1)
      : page('goods', [{ id: 13, name: 'КРУЖКА' }]);
  });
  const input = { orderId: 4, version: 'a'.repeat(64), price: 100 };
  await assert.rejects(run('add_order_product', input), { code: 'INVALID_INPUT' });
  await assert.rejects(run('add_order_product', { ...input, productName: 'Кружка', productId: 13 }), { code: 'INVALID_INPUT' });
  await assert.rejects(run('add_order_product', { ...input, productName: 'Круж' }), { code: 'NOT_FOUND' });
  await assert.rejects(run('add_order_product', { ...input, productName: ' кружка ' }), { code: 'AMBIGUOUS' });
  assert.equal(calls.length, 4);
});

test('missing catalog price requires an explicit price and never defaults to a free item', async () => {
  const order = { id: 4, customer, goodsPositions: [] };
  const { run, calls } = fixture((method, data) => {
    if (method === 'goods.get') return page('goods', [{ id: 22, price: 'уточняйте' }]);
    if (method === 'orders.get') return orders(structuredClone(order));
    assert.equal(method, 'orders.updateMany');
    order.goodsPositions = [{ ...data.goodsPositions[0], id: 1 }];
    return {};
  });
  const input = { orderId: 4, version: readCart(order).version, productId: 22 };
  await assert.rejects(run('add_order_product', input), { code: 'PRICE_REQUIRED' });
  assert.equal(calls.length, 1);
  const cart = await run('add_order_product', { ...input, price: 720 });
  assert.equal(cart.lines[0].price, 720);
  assert.equal(calls.filter(c => c.method === 'goods.get').length, 1);
});
