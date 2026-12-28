// Run against an isolated test database after applying the schema and building the backend.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, randomInt } = require('node:crypto');
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { PrismaModule } = require('../dist/prisma/prisma.module');
const { PrismaService } = require('../dist/prisma/prisma.service');
const { UsersModule } = require('../dist/users/users.module');
const { UsersService } = require('../dist/users/users.service');
const { AuthModule } = require('../dist/auth/auth.module');
const { BluesalesApiService } = require('../dist/bluesales/bluesales-api.service');
const { BluesalesSyncService } = require('../dist/bluesales/bluesales-sync.service');
const { McpController } = require('../dist/mcp/mcp.controller');
const { McpKeyController, McpKeys } = require('../dist/mcp/mcp-key');

test('MCP: SDK over HTTP, admin lifecycle, customer, order, catalog, cart and readback', {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async t => {
  process.env.DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  const customerId = randomInt(1000000000, 1800000000);
  const channelId = '9007199254740993' + customerId;
  const product = { id: 12, name: randomUUID(), marking: 'SKU-12' };
  const orderId = customerId + 1;
  const orderNumber = randomUUID();
  const originalTagId = customerId + 2;
  let customer, order, ignore = false;
  let creates = 0;
  const api = {
    async send(method, data, options) {
      await options.beforeRequest();
      switch (method) {
        case 'customers.get':
          if (!data.ids) assert.deepEqual(data.instagramIds, [channelId]);
          return { customers: customer ? [structuredClone(customer)] : [], count: customer ? 1 : 0, notReturnedCount: 0 };
        case 'customers.add':
          customer = { ...data, id: customerId, tags: [{ id: originalTagId, name: 'VIP' }] };
          return customer;
        case 'customers.update':
          Object.assign(customer, data);
          return {};
        case 'orders.get':
          if (data.ids) assert.deepEqual(data.ids, [orderId]);
          else assert.equal(data.customerId, customerId);
          return { orders: order ? [structuredClone(order)] : [], count: order ? 1 : 0, notReturnedCount: 0 };
        case 'orders.add':
          creates++;
          order = { id: orderId, ...data, internalNumber: orderNumber, totalSumMinusDiscount: 500, goodsPositions: [] };
          return order;
        case 'orders.updateMany': {
          const { ids, ...patch } = data;
          assert.deepEqual(ids, [orderId]);
          if (!ignore) Object.assign(order, patch);
          order.goodsPositions = order.goodsPositions.map((row, i) => ({ ...row, goods: product, id: i + 100 }));
          return {};
        }
        default: throw new Error('Unexpected method: ' + method);
      }
    },
  };
  class TestModule {}
  Module({
    imports: [PrismaModule, AuthModule, UsersModule],
    controllers: [McpKeyController, McpController],
    providers: [McpKeys, { provide: BluesalesApiService, useValue: api },
      { provide: BluesalesSyncService, inject: [PrismaService], useFactory: db =>
        new BluesalesSyncService(api, db, { get: (_, fallback) => fallback },
          { notifyOrderStatus: async () => {} }, { maybeAssign: async () => {} },
          { enabled: true, initialize: async () => {} }) }],
  })(TestModule);
  const app = await NestFactory.create(TestModule, { logger: false, abortOnError: false });
  t.after(() => app.close());
  app.setGlobalPrefix('api');
  await app.listen(0, '127.0.0.1');
  const base = (await app.getUrl()) + '/api';
  const db = app.get(PrismaService);
  const users = app.get(UsersService);
  const password = randomUUID();
  const ids = [];
  const request = (path, token, method = 'GET', body) => fetch(base + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  async function login(role) {
    const username = randomUUID();
    const u = await users.create({ name: role, username, password, role });
    ids.push(u.id);
    return (await (await request('/auth/login', '', 'POST', { username, password })).json()).accessToken;
  }
  const client = new Client({ name: 'mcp-test', version: '1' });
  const call = async (name, args, expectedError) => {
    const r = await client.callTool({ name, arguments: args });
    assert.equal(r.isError, !!expectedError, JSON.stringify(r.content));
    if (expectedError) assert.equal(r.structuredContent.code, expectedError);
    return r.structuredContent;
  };
  const tagName = randomUUID();
  try {
    const admin = await login('ADMIN');
    const manager = await login('MANAGER');
    assert.equal((await request('/admin/mcp', manager)).status, 403);
    assert.equal((await request('/admin/mcp/key', manager, 'POST', {})).status, 403);
    assert.equal((await request('/mcp', admin, 'POST', {})).status, 401);
    const issue = async allowDelete => (await (await request('/admin/mcp/key', admin, 'POST', { allowDelete })).json()).secret;
    const secret = await issue(false);
    assert.match(secret, /^mtl_/);
    assert.equal((await request('/admin/mcp', secret)).status, 401);
    assert.ok(!(await (await request('/admin/mcp', admin)).text()).includes(secret));
    await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + secret } },
    }));
    const { tools } = await client.listTools();
    assert.equal(tools.length, 18);
    assert.ok(!tools.some(x => x.name === 'delete_customer'));
    await call('delete_customer', { customerId, confirmation: 'DELETE CUSTOMER ' + customerId }, 'NOT_AVAILABLE');
    const social = { channel: 'instagram', userId: channelId };
    assert.equal((await call('find_customer_orders', social)).found, false);
    await call('find_customer_orders', { ...social, userId: 123 }, 'INVALID_INPUT');
    await call('ensure_order', { ...social, order: { orderStatus: { name: 'Новый' } } }, 'NOT_FOUND');
    const input = { ...social, newCustomer: { fullName: 'Иван', crmStatus: { name: 'Обратился' } },
      order: { orderStatus: { name: 'Новый' } } };
    const made = await Promise.all([call('ensure_order', input), call('ensure_order', input)]);
    assert.deepEqual(made.map(x => x.created).sort(), [false, true]);
    assert.equal(creates, 1);
    assert.equal((await call('find_customer_orders', social)).orders[0].orderId, orderId);
    await call('update_customer', { customerId, fields: { crmStatus: { name: 'Думает' } } });
    await db.bluesalesTag.create({ data: { bsTagId: String(customerId), name: tagName } });
    const tags = await call('change_customer_tags', { customerId, add: [tagName] });
    assert.deepEqual(tags.customer.tags.map(t => t.id), [originalTagId, customerId]);
    await call('set_order_status', { orderId, statusId: 7 });
    await call('set_order_status', { orderId, statusId: 8, expectedStatusId: 6 }, 'CONFLICT');
    await call('set_order_amount', { orderId, amount: 450.25, expectedAmount: 500 });
    ignore = true;
    await call('set_order_amount', { orderId, amount: 200 }, 'NOT_CONFIRMED');
    ignore = false;
    const saved = await db.order.findUniqueOrThrow({ where: { orderNumber }, include: { lead: true, bluesalesInfo: true } });
    assert.equal(saved.lead.instagramUserId, channelId);
    assert.equal(saved.bluesalesInfo.totalSum, 450.25);
    assert.equal(saved.bluesalesInfo.orderStatusId, 7);
    for (const kind of ['tags', 'orderStatuses', 'customerStatuses', 'managers', 'sources',
      'salesChannels', 'orderFields', 'customerFields', 'goods']) await call('list_reference', { kind });
    const cart = await call('get_cart', { orderId });
    const add = { orderId, version: cart.version, change: { action: 'add',
      position: { goods: { name: product.name }, price: 99, quantity: 1 } } };
    const first = await call('update_cart', add);
    const catalog = await call('list_products', { query: product.name });
    assert.equal(catalog.items[0].lastSalePrice, 99);
    await call('update_cart', add, 'CONFLICT');
    assert.equal(first.lines[0].lineId, 100);
    const second = await call('update_cart', { orderId, version: first.version,
      change: { action: 'update', lineId: 100, fields: { quantity: 2 } } });
    assert.equal(second.lines[0].quantity, 2);
    const empty = await call('update_cart', { orderId, version: second.version, change: { action: 'remove', lineId: 100 } });
    assert.deepEqual(empty.lines, []);
    const replacement = await issue(true);
    assert.notEqual(secret, replacement);
    assert.equal((await request('/mcp', secret, 'POST', {})).status, 401);
    assert.equal((await request('/admin/mcp/key', admin, 'DELETE')).status, 200);
    assert.equal((await request('/mcp', replacement, 'POST', {})).status, 401);
    const final = await issue(false);
    await users.update(ids[0], { role: 'MANAGER' });
    assert.equal((await request('/mcp', final, 'POST', {})).status, 401);
    assert.equal(await db.mcpKey.count({ where: { userId: ids[0] } }), 0);
  } finally {
    await client.close();
    await db.order.deleteMany({ where: { orderNumber } });
    await db.lead.deleteMany({ where: { bsCustomerId: customerId } });
    await db.bluesalesTag.deleteMany({ where: { bsTagId: { in: [String(originalTagId), String(customerId)] } } });
    await db.mcpCreation.deleteMany({ where: { userId: { in: ids } } });
    await db.user.deleteMany({ where: { id: { in: ids } } });
  }
});
