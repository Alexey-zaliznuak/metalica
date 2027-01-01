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
const { BluesalesApiService, BluesalesRejectedError } = require('../dist/bluesales/bluesales-api.service');
const { BluesalesSyncService } = require('../dist/bluesales/bluesales-sync.service');
const { McpController } = require('../dist/mcp/mcp.controller');
const { McpKeyController, McpKeys } = require('../dist/mcp/mcp-key');
const { PaymentsService } = require('../dist/payments/payments.service');
const { LeadPaymentsService } = require('../dist/payments/lead-payments.service');
const { YooKassaService } = require('../dist/payments/yookassa.service');

test('MCP: SDK over HTTP, admin lifecycle, customer, order, catalog, cart and payments', {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async t => {
  process.env.DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  process.env.APP_DOMAIN = 'payments.example.test';
  process.env.APP_PROTOCOL = 'https';
  const customerId = randomInt(1000000000, 1800000000);
  const channelId = '9007199254740993' + customerId;
  const product = { id: 12, name: randomUUID(), marking: 'SKU-12' };
  const orderId = customerId + 1;
  const orderNumber = randomUUID();
  const originalTagId = customerId + 2;
  const statusName = 'В работе ' + orderNumber;
  const duplicate = 'Отправлен ' + orderNumber;
  const managerName = 'Ирина ' + orderNumber;
  const statusIds = [customerId, customerId + 1, customerId + 2];
  let payment, providerReads = 0, providerCreates = 0;
  const provider = {
    configured: true, shopId: 'mcp-test', shopIds: ['mcp-test'], sbpShopId: '',
    receiptSettings: () => ({ mode: 'full_payment' }),
    async create(shop, key, body, invoice) {
      assert.equal(shop, this.shopId);
      assert.equal(invoice, false);
      assert.equal(body.metadata.payment_attempt, key);
      providerCreates++;
      payment = { id: randomUUID(), status: 'pending', metadata: body.metadata, amount: body.amount,
        confirmation: { confirmation_url: 'https://payments.example.test/checkout' } };
      return payment;
    },
    async get(shop, id) {
      assert.equal(shop, this.shopId);
      assert.equal(id, payment.id);
      providerReads++;
      return payment;
    },
  };
  let customer, order, ignore = false, catalogEnabled = false;
  let creates = 0, updates = 0;
  const api = {
    async send(method, data, options) {
      await options.beforeRequest();
      switch (method) {
        case 'goods.get':
          if (!catalogEnabled) throw new BluesalesRejectedError();
          return { goods: [{ ...product, price: '99,50' }], count: 1, notReturnedCount: 0 };
        case 'customers.get':
          if (!data.ids) assert.deepEqual(data.instagramIds, [channelId]);
          return { customers: customer ? [structuredClone(customer)] : [], count: customer ? 1 : 0, notReturnedCount: 0 };
        case 'customers.add':
          customer = { ...data, id: customerId, tags: [{ id: originalTagId, name: 'VIP' }] };
          return customer;
        case 'customers.update':
          updates++;
          Object.assign(customer, data);
          return {};
        case 'orders.get':
          if (data.ids) assert.deepEqual(data.ids, [orderId]);
          else assert.equal(data.customerId, customerId);
          return { orders: order ? [structuredClone(order)] : [], count: order ? 1 : 0, notReturnedCount: 0 };
        case 'orders.add':
          creates++;
          order = { id: orderId, ...data, internalNumber: orderNumber, totalSumMinusDiscount: 500, goodsPositions: [],
            customer: { ...data.customer, crmStatus: { id: 21, name: 'Обратился' }, country: { id: 22, name: 'Россия' },
              customFields: [{ fieldId: 31, fieldName: 'Размер' }] },
            manager: { id: 23, fullName: managerName }, paymentType: { id: 24, name: 'Карта' },
            customFields: [{ fieldId: 32, fieldName: 'Размер' }] };
          return order;
        case 'orders.updateMany': {
          updates++;
          const { ids, customFieldValue, ...patch } = data;
          assert.deepEqual(ids, [orderId]);
          if (customFieldValue) Object.assign(order.customFields[0], customFieldValue);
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
    providers: [McpKeys, PaymentsService, LeadPaymentsService, { provide: YooKassaService, useValue: provider },
      { provide: BluesalesApiService, useValue: api },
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
    await db.mcpKey.update({ where: { userId: ids[0] }, data: { createdAt: new Date('2000-01-01') } });
    assert.equal((await request('/admin/mcp', secret)).status, 401);
    assert.ok(!(await (await request('/admin/mcp', admin)).text()).includes(secret));
    await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + secret } },
    }));
    const { tools } = await client.listTools();
    const statusSchema = tools.find(t => t.name === 'set_order_status').inputSchema;
    assert.equal(statusSchema.properties.statusName.type, 'string');
    assert.deepEqual(statusSchema.required, ['orderId']);
    assert.equal(tools.length, 21);
    for (const name of ['create_payment_link', 'check_payment_status', 'add_order_product']) {
      assert.ok(tools.some(t => t.name === name));
    }
    assert.ok(!tools.some(x => x.name === 'delete_customer'));
    await call('delete_customer', { customerId, confirmation: 'DELETE CUSTOMER ' + customerId }, 'NOT_AVAILABLE');
    const social = { channel: 'instagram', userId: channelId };
    assert.equal((await call('find_customer_orders', social)).found, false);
    await call('find_customer_orders', { ...social, userId: 123 }, 'INVALID_INPUT');
    await call('ensure_order', { ...social, order: { orderStatus: { name: 'Новый' } } }, 'NOT_FOUND');
    await db.bluesalesOrderStatus.createMany({ data: [statusName, duplicate, duplicate.toUpperCase()]
      .map((name, i) => ({ bsOrderStatusId: statusIds[i], name })) });
    const input = { ...social, newCustomer: { fullName: 'Иван', crmStatus: { name: 'Обратился' } },
      order: { orderStatus: { id: statusIds[0] }, deliveryService: 'сдэк', delivery: { deliveryType: 'Самовывоз' } } };
    const made = await Promise.all([call('ensure_order', input), call('ensure_order', input)]);
    assert.deepEqual(made.map(x => x.created).sort(), [false, true]);
    assert.equal(creates, 1);
    assert.deepEqual(order.orderStatus, { name: statusName });
    assert.equal(order.deliveryService, 5);
    assert.equal(order.delivery.deliveryType, 1);
    assert.equal((await call('find_customer_orders', social)).orders[0].orderId, orderId);
    await call('update_customer', { customerId, fields: { crmStatus: { name: 'Думает' } } });
    await db.bluesalesSource.create({ data: { bsSourceId: String(customerId), name: 'Реклама' } });
    await db.bluesalesSalesChannel.create({ data: { bsSalesChannelId: String(customerId), name: 'Соцсети' } });
    const edited = await call('update_customer', { customerId, fields: {
      crmStatus: 21, country: { id: 22 }, source: customerId, salesChannel: { id: customerId },
      manager: { name: managerName.toUpperCase() }, customFields: [{ fieldName: 'размер', value: 'L' }],
    } });
    assert.deepEqual(edited.crmStatus, { name: 'Обратился' });
    assert.deepEqual(edited.country, { name: 'Россия' });
    assert.deepEqual(edited.source, { name: 'Реклама' });
    assert.deepEqual(edited.salesChannel, { name: 'Соцсети' });
    assert.deepEqual(edited.manager, { id: 23 });
    assert.deepEqual(edited.customFields, [{ fieldId: 31, value: 'L' }]);
    const patched = await call('update_order', { orderId, fields: { manager: managerName, paymentType: 'карта', delivery: { deliveryType: 'Курьер' },
      customFieldValue: { fieldName: 'Размер', value: 'M' } } });
    assert.deepEqual(patched.manager, { id: 23 });
    assert.deepEqual(patched.paymentType, { id: 24 });
    assert.equal(patched.delivery.deliveryType, 0);
    assert.equal(patched.customFields[0].fieldId, 32);
    assert.equal(patched.customFields[0].value, 'M');
    await db.bluesalesTag.create({ data: { bsTagId: String(customerId), name: tagName } });
    const tags = await call('change_customer_tags', { customerId, add: [tagName] });
    assert.deepEqual(tags.customer.tags.map(t => t.id), [originalTagId, customerId]);
    const writesBefore = updates;
    await call('update_order', { orderId, fields: { delivery: { deliveryType: 4 } } }, 'INVALID_INPUT');
    await call('update_customer', { customerId, fields: { crmStatus: { id: 21, name: 'Обратился' } } }, 'INVALID_INPUT');
    await call('update_customer', { customerId, fields: { customFields: [
      { fieldId: 31, value: 'S' }, { fieldName: 'Размер', value: 'M' },
    ] } }, 'INVALID_INPUT');
    await call('change_customer_tags', { customerId, add: [customerId], remove: [tagName] }, 'INVALID_INPUT');
    await call('change_customer_tags', { customerId, remove: [tagName, 'нет ' + tagName] }, 'NOT_FOUND');
    await call('set_order_status', { orderId }, 'INVALID_INPUT');
    await call('set_order_status', { orderId, statusId: 7, statusName }, 'INVALID_INPUT');
    await call('set_order_status', { orderId, statusId: 7, expectedStatusName: statusName, expectedStatusId: 1 }, 'INVALID_INPUT');
    await call('set_order_status', { orderId, statusName: 'нет ' + statusName }, 'NOT_FOUND');
    const ambiguous = await call('set_order_status', { orderId, statusName: duplicate }, 'AMBIGUOUS');
    assert.deepEqual(ambiguous.details.candidates.map(c => c.id).sort(), statusIds.slice(1));
    assert.equal(updates, writesBefore);
    const removed = await call('change_customer_tags', { customerId, remove: [{ id: originalTagId }, tagName] });
    assert.deepEqual(removed.customer.tags, []);
    const restored = await call('change_customer_tags', { customerId, add: [originalTagId, { name: tagName }, customerId] });
    assert.deepEqual(restored.customer.tags.map(t => t.id), [originalTagId, customerId]);
    await call('set_order_status', { orderId, statusId: 8, expectedStatusName: statusName });
    const changed = await call('set_order_status', { orderId, statusName: ' ' + statusName.toUpperCase() + ' ', expectedStatusId: 8 });
    assert.deepEqual(changed.orderStatus, { id: statusIds[0] });
    await call('set_order_status', { orderId, statusId: 7, expectedStatusName: duplicate }, 'AMBIGUOUS');
    await call('set_order_status', { orderId, statusId: 8, expectedStatusName: statusName });
    await call('set_order_status', { orderId, statusId: 7, expectedStatusName: statusName }, 'CONFLICT');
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
      'salesChannels', 'orderFields', 'customerFields', 'positionFields', 'paymentTypes', 'countries', 'goods']) await call('list_reference', { kind });
    const cart = await call('get_cart', { orderId });
    const add = { orderId, version: cart.version, change: { action: 'add',
      position: { goods: { name: product.name }, price: 99, quantity: 1 } } };
    const first = await call('update_cart', add);
    const catalog = await call('list_products', { query: product.name });
    assert.equal(catalog.source, 'history');
    assert.equal(catalog.items[0].lastSalePrice, 99);
    assert.equal(catalog.items[0].price, 99);
    await call('add_order_product', { orderId, version: first.version, productId: product.id }, 'PRICE_REQUIRED');
    await call('update_cart', add, 'CONFLICT');
    assert.equal(first.lines[0].lineId, 100);
    const second = await call('update_cart', { orderId, version: first.version,
      change: { action: 'update', lineId: 100, fields: { quantity: 2 } } });
    assert.equal(second.lines[0].quantity, 2);
    const empty = await call('update_cart', { orderId, version: second.version, change: { action: 'remove', lineId: 100 } });
    assert.deepEqual(empty.lines, []);
    catalogEnabled = true;
    const live = await call('list_products', { query: product.marking });
    assert.equal(live.source, 'bluesales');
    assert.equal(live.items[0].price, 99.5);
    const addProduct = { orderId, version: empty.version, productId: live.items[0].id, quantity: 2 };
    const filled = await call('add_order_product', addProduct);
    assert.equal(filled.lines[0].price, 99.5);
    assert.equal(filled.lines[0].quantity, 2);
    await call('add_order_product', addProduct, 'CONFLICT');
    const updated = await call('update_cart', { orderId, version: filled.version,
      change: { action: 'update', productId: product.id, fields: { quantity: 3 } } });
    assert.equal(updated.lines[0].quantity, 3);
    const cleared = await call('update_cart', { orderId, version: updated.version,
      change: { action: 'remove', productName: product.name.toUpperCase() } });
    assert.deepEqual(cleared.lines, []);
    const byName = await call('add_order_product', { orderId, version: cleared.version, productName: product.name });
    assert.equal(byName.lines[0].goods.id, product.id);
    assert.equal(byName.lines[0].price, 99.5);
    order.goodsPositions[0].customFields = [{ fieldId: 33, fieldName: 'Размер', value: 'M' }];
    await db.bluesalesOrderInfo.update({ where: { bsOrderId: orderId }, data: { rawPayload: order } });
    const withFields = await call('get_cart', { orderId });
    const changedField = await call('update_cart', { orderId, version: withFields.version, change: { action: 'update',
      productName: product.name, fields: { customFields: [{ fieldName: 'Размер', value: 'XL' }] } } });
    assert.deepEqual(changedField.lines[0].customFields, [{ fieldId: 33, value: 'XL' }]);

    const linkInput = { customerId, kind: 'full', amount: 199.25, requestId: randomUUID() };
    await call('create_payment_link', { ...linkInput, amount: 0.99 }, 'INVALID_INPUT');
    await call('create_payment_link', { ...linkInput, amount: 700000.01 }, 'INVALID_INPUT');
    await call('create_payment_link', { ...linkInput, amount: 123.456 }, 'INVALID_INPUT');
    const [link, retry] = await Promise.all([
      call('create_payment_link', linkInput), call('create_payment_link', linkInput),
    ]);
    assert.notEqual(link.created, retry.created);
    assert.equal(link.paymentUrl, retry.paymentUrl);
    assert.match(link.paymentNumber, /^[1-9]\d{7}$/);
    assert.equal(link.paymentNumber, retry.paymentNumber);
    assert.equal(link.status, 'READY');
    assert.equal(link.paid, false);
    assert.equal(link.amount, 199.25);
    assert.equal(link.kind, 'full');
    assert.equal(link.currency, 'RUB');
    assert.ok(!('token' in link));
    const url = new URL(link.paymentUrl);
    assert.equal(url.origin + url.pathname + url.search, 'https://payments.example.test/payments');
    const token = url.hash.slice(1);
    const payments = app.get(PaymentsService);
    assert.equal((await payments.details(token)).orderNumber, link.paymentNumber);
    await call('create_payment_link', { ...linkInput, amount: 200 }, 'CONFLICT');
    await call('create_payment_link', { ...linkInput, kind: 'pre' }, 'CONFLICT');
    assert.equal(await db.orderPaymentLink.count({ where: { bsCustomerId: customerId } }), 1);
    const check = { customerId, paymentNumber: link.paymentNumber };
    assert.equal((await call('check_payment_status', check)).checkedWithProvider, false);
    assert.equal(providerCreates, 0);
    await payments.checkout(token);
    await call('check_payment_status', { ...check, customerId: customerId + 2 }, 'NOT_FOUND');
    assert.equal(providerReads, 0);
    const pending = await call('check_payment_status', check);
    assert.equal(pending.status, 'PENDING');
    assert.equal(pending.checkedWithProvider, true);
    assert.equal(pending.paid, false);
    payment.status = 'waiting_for_capture';
    assert.equal((await call('check_payment_status', check)).paid, false);
    payment.status = 'succeeded';
    payment.amount.value = '199.00';
    await call('check_payment_status', check, 'PAYMENT_UNAVAILABLE');
    payment.amount.value = '199.25';
    const paid = await call('check_payment_status', check);
    assert.equal(paid.status, 'SUCCEEDED');
    assert.equal(paid.paid, true);
    assert.ok(paid.paidAt);
    assert.ok(!('paymentUrl' in paid));
    assert.equal((await call('check_payment_status', check)).checkedWithProvider, false);
    assert.equal((await call('create_payment_link', linkInput)).paid, true);
    assert.equal(providerCreates, 1);
    const lead = await db.lead.findUniqueOrThrow({ where: { bsCustomerId: customerId } });
    assert.equal(lead.payments.split(link.paymentNumber).length, 2);
    for (const kind of ['pre', 'end']) {
      const another = await call('create_payment_link', { ...linkInput, kind, requestId: randomUUID() });
      assert.notEqual(another.paymentNumber, link.paymentNumber);
      assert.equal(another.kind, kind);
    }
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
    await db.paymentAttempt.deleteMany({ where: { link: { bsCustomerId: customerId } } });
    await db.orderPaymentLink.deleteMany({ where: { bsCustomerId: customerId } });
    await db.order.deleteMany({ where: { orderNumber } });
    await db.lead.deleteMany({ where: { bsCustomerId: customerId } });
    await db.bluesalesTag.deleteMany({ where: { bsTagId: { in: [String(originalTagId), String(customerId)] } } });
    await db.bluesalesOrderStatus.deleteMany({ where: { bsOrderStatusId: { in: statusIds }, name: { in: [statusName, duplicate, duplicate.toUpperCase()] } } });
    await db.bluesalesSource.deleteMany({ where: { bsSourceId: String(customerId) } });
    await db.bluesalesSalesChannel.deleteMany({ where: { bsSalesChannelId: String(customerId) } });
    await db.mcpCreation.deleteMany({ where: { userId: { in: ids } } });
    await db.user.deleteMany({ where: { id: { in: ids } } });
  }
});
