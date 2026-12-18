// Run after the backend build with PAYMENTS_TEST_DATABASE_URL pointing to a migrated test database.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { BluesalesSyncService } = require('../dist/bluesales/bluesales-sync.service');
const { LeadPaymentsService } = require('../dist/payments/lead-payments.service');
const { PaymentsService } = require('../dist/payments/payments.service');
const { YooKassaService } = require('../dist/payments/yookassa.service');
const { OrderEventsService } = require('../dist/orders/order-events.service');

const databaseUrl = process.env.PAYMENTS_TEST_DATABASE_URL;

function customerSync(prisma, api, inbound = { enabled: true }) {
  const config = { get: (_, fallback) => fallback };
  return new BluesalesSyncService(api, prisma, config, null, null, inbound);
}

test('opening a payment distinguishes missing customers from unavailable or inconsistent BlueSales data', async () => {
  const inbound = { enabled: false };
  const prisma = { lead: { findUnique: async () => null } };
  let calls = 0;
  const sync = customerSync(prisma, {
    isConfigured: true,
    async getCustomersByIds(ids, options) {
      calls++;
      assert.deepEqual(ids, [12345]);
      assert.equal(options.priority, 'interactive');
      assert.equal(options.respectSyncSchedule, true);
      if (calls === 1) throw new Error('network error');
      if (calls === 2) return [{ id: 12346 }];
      return [];
    },
  }, inbound);
  let saves = 0;
  sync.upsertLead = async () => ++saves;
  const service = new PaymentsService(prisma, null, null, sync);
  const open = () => service.open('pre', '12345', '500');
  await assert.rejects(open(), { status: 503 });
  assert.equal(calls, 0);
  inbound.enabled = true;
  await Promise.all([assert.rejects(open(), { status: 503 }), assert.rejects(open(), { status: 503 })]);
  assert.equal(calls, 1);
  await assert.rejects(open(), { status: 503 });
  await assert.rejects(open(), { status: 404 });
  assert.equal(saves, 0);
});

test('customer lookup returns payment statuses for direct and legacy links', async () => {
  const bsCustomerId = 12345678;
  const paidAt = new Date('2026-12-01T10:00:00Z');
  const createdAt = new Date('2026-12-01T09:00:00Z');
  const service = new PaymentsService({
    lead: { findUnique: async ({ where }) => {
      assert.deepEqual(where, { bsCustomerId });
      return { fullName: 'Клиент', name: null };
    } },
    bluesalesOrderInfo: { findMany: async ({ where }) => {
      assert.deepEqual(where.OR, [
        { bsCustomerId },
        { bsCustomerId: null, order: { lead: { bsCustomerId } } },
      ]);
      return [{ bsOrderId: 42 }];
    } },
    orderPaymentLink: { findMany: async ({ where, orderBy, select }) => {
      assert.deepEqual(where.OR, [
        { bsCustomerId },
        { bsCustomerId: null, bsOrderId: { in: [42] } },
      ]);
      assert.deepEqual(orderBy, [{ createdAt: 'desc' }, { id: 'desc' }]);
      assert.deepEqual(select.attempts.orderBy, { attemptNumber: 'desc' });
      assert.equal(select.attempts.take, 1);
      return [
        { id: 2, yooKassaOrderNumber: 87654321, bsOrderNumber: null, kind: 'FULL', amountKopecks: 70000,
          createdAt, attempts: [{ status: 'SUCCEEDED', paidAt }] },
        { id: 1, yooKassaOrderNumber: null, bsOrderNumber: 'BS-42', kind: 'PREPAYMENT', amountKopecks: 35000,
          createdAt, attempts: [] },
      ];
    } },
  });
  assert.deepEqual(await service.findCustomerOrders(String(bsCustomerId)), [
    { id: 2, orderNumber: '87654321', bsOrderNumber: null, clientName: 'Клиент', bsCustomerId,
      kind: 'FULL', amountKopecks: 70000, createdAt, status: 'SUCCEEDED', paidAt },
    { id: 1, orderNumber: null, bsOrderNumber: 'BS-42', clientName: 'Клиент', bsCustomerId,
      kind: 'PREPAYMENT', amountKopecks: 35000, createdAt, status: 'READY', paidAt: null },
  ]);
  await assert.rejects(service.findCustomerOrders('2147483648'), { status: 400 });
});

test('previously issued order links still settle by polling', { skip: !databaseUrl }, async t => {
  Object.assign(process.env, {
    APP_DOMAIN: 'payments.example.test',
    APP_PROTOCOL: 'https',
    TERMINAL_ID: 'test-shop',
    TERMINAL_SECRET: 'test-secret',
    YOOKASSA_RECEIPT_PREPAYMENT_MODE: '',
    YOOKASSA_RECEIPT_BALANCE_MODE: '',
  });
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  const service = new PaymentsService(prisma, new YooKassaService());
  const secondWorker = new PaymentsService(prisma, new YooKassaService());
  const orderEvents = new OrderEventsService(prisma);
  const bsOrderId = 1_900_000_001;
  const providerPayments = new Map();
  const providerCalls = [];
  let onCreate = async () => {};
  t.mock.method(global, 'fetch', async (url, init) => {
    assert.equal(new URL(url).origin, 'https://api.yookassa.ru');
    assert.equal(init.headers.get('Authorization'), 'Basic ' + Buffer.from('test-shop:test-secret').toString('base64'));
    if (init.method === 'POST') {
      const key = init.headers.get('Idempotence-Key');
      const body = JSON.parse(init.body);
      providerCalls.push({ key, body });
      await onCreate();
      const payment = providerPayments.get(key) ?? {
        id: randomUUID(), status: 'pending', amount: body.amount, metadata: body.metadata,
        confirmation: { confirmation_url: 'https://yookassa.ru/example-pay' },
      };
      providerPayments.set(key, payment);
      return Response.json(payment);
    }
    const id = new URL(url).pathname.split('/').at(-1);
    const payment = [...providerPayments.values()].find(item => item.id === id);
    assert.ok(payment);
    return Response.json(payment);
  });

  const order = await prisma.order.create({
    data: {
      orderNumber: `test-${randomUUID()}`, source: 'BLUESALES',
      bluesalesInfo: { create: { bsOrderId, bsNumber: 'BS-42' } },
    },
  });
  const existingLink = (kind, amountKopecks) => prisma.orderPaymentLink.create({
    data: { bsOrderId, bsOrderNumber: 'BS-42', kind, amountKopecks },
  });
  const tick = async (attemptId, status) => {
    providerPayments.get(attemptId).status = status;
    await prisma.paymentAttempt.update({ where: { id: attemptId }, data: { nextCheckAt: new Date(0) } });
    await Promise.all([service.pollPayments(), secondWorker.pollPayments()]);
  };
  try {
    const deposit = await existingLink('PREPAYMENT', 50000);
    assert.deepEqual(await service.details(deposit.token), {
      kind: 'PREPAYMENT', amountKopecks: 50_000, orderNumber: 'BS-42', status: 'READY',
    });

    let started;
    let release;
    const requested = new Promise(resolve => { started = resolve; });
    const waiting = new Promise(resolve => { release = resolve; });
    onCreate = async () => { started(); await waiting; };
    const firstCheckout = service.checkout(deposit.token, 'buyer@example.test');
    await Promise.race([requested, firstCheckout.then(() => assert.fail('Checkout finished before calling YooKassa'))]);
    try {
      assert.deepEqual(await service.checkout(deposit.token), { status: 'CREATING', confirmationUrl: null });
      assert.equal(providerCalls.length, 1, 'parallel requests share one payment attempt');
    } finally {
      release();
      onCreate = async () => {};
    }
    assert.deepEqual(await firstCheckout, { status: 'PENDING', confirmationUrl: 'https://yookassa.ru/example-pay' });
    const [depositCall] = providerCalls;
    assert.match(depositCall.body.metadata.order_id, /^[1-9]\d{7}$/);
    assert.equal(depositCall.body.metadata.bs_order_id, String(bsOrderId));
    assert.equal(depositCall.body.description, 'Предоплата заказа №' + depositCall.body.metadata.order_id);
    assert.equal(depositCall.body.payment_method_data, undefined);
    assert.equal(depositCall.body.receipt.customer.email, 'buyer@example.test');
    assert.deepEqual(depositCall.body.receipt.items, [{
      description: 'Картина на металле', amount: { value: '500.00', currency: 'RUB' },
      quantity: 1, measure: 'piece', vat_code: 7, payment_subject: 'commodity', payment_mode: 'partial_prepayment',
    }]);
    const returnUrl = new URL(depositCall.body.confirmation.return_url);
    assert.equal(returnUrl.hash.slice(1), deposit.token);
    assert.equal(returnUrl.searchParams.get('returned'), '1');
    assert.equal((await prisma.paymentAttempt.findUniqueOrThrow({ where: { id: depositCall.key } })).requestBody, null);
    await tick(depositCall.key, 'succeeded');
    await tick(depositCall.key, 'succeeded');
    assert.equal((await service.details(deposit.token)).status, 'SUCCEEDED');
    assert.deepEqual(await service.checkout(deposit.token), { status: 'SUCCEEDED', confirmationUrl: null });
    const [depositEvent, ...duplicateEvents] = await orderEvents.list(order.id);
    assert.equal(duplicateEvents.length, 0);
    assert.equal(depositEvent.field, 'paymentSucceeded');
    assert.equal(depositEvent.source, 'yookassa');
    assert.match(depositEvent.newValue, /Получена предоплата 500\s₽/);
    assert.equal(providerCalls.length, 1);

    const balance = await existingLink('BALANCE', 123456);
    onCreate = async () => { throw new Error('test network failure'); };
    await assert.rejects(service.checkout(balance.token), { status: 502 });
    const failedCall = providerCalls.at(-1);
    assert.equal(failedCall.body.amount.value, '1234.56');
    assert.deepEqual(failedCall.body.payment_method_data, { type: 'sbp' });
    assert.equal(failedCall.body.receipt.customer.email, 'leads@stick-art.ru');
    assert.deepEqual(failedCall.body.receipt.items, [{
      description: 'Картина на металле', amount: { value: '1234.56', currency: 'RUB' },
      quantity: 1, measure: 'piece', vat_code: 7, payment_subject: 'commodity', payment_mode: 'full_payment',
    }]);
    await prisma.paymentAttempt.update({ where: { id: failedCall.key }, data: { nextCheckAt: new Date(0) } });
    onCreate = async () => {};
    assert.equal((await service.checkout(balance.token, 'different@example.test')).status, 'PENDING');
    assert.deepEqual(providerCalls.at(-1), failedCall, 'retry must keep its original key and payload');
    await tick(failedCall.key, 'canceled');
    assert.equal((await service.details(balance.token)).status, 'CANCELED');
    assert.equal((await orderEvents.list(order.id)).length, 1, 'no chat message for failure or cancellation');
    assert.equal((await service.checkout(balance.token, 'new@example.test')).status, 'PENDING');
    assert.notEqual(providerCalls.at(-1).key, failedCall.key);
    assert.equal(providerCalls.at(-1).body.metadata.order_id, failedCall.body.metadata.order_id);
    assert.equal(providerCalls.at(-1).body.receipt.customer.email, 'new@example.test');
    await tick(providerCalls.at(-1).key, 'succeeded');
    const events = await orderEvents.list(order.id);
    assert.equal(events.length, 2);
    assert.match(events[1].newValue, /Получен остаток оплаты 1\s234,56\s₽/);
  } finally {
    await prisma.paymentAttempt.deleteMany({ where: { link: { bsOrderId } } });
    await prisma.orderPaymentLink.deleteMany({ where: { bsOrderId } });
    await prisma.order.delete({ where: { id: order.id } });
    await prisma.$disconnect();
  }
});

test('lead links and BlueSales outbox survive concurrent opens, polling and uncertain delivery', { skip: !databaseUrl }, async t => {
  Object.assign(process.env, {
    TERMINAL_ID: 'test-shop', TERMINAL_SECRET: 'test-secret',
    YOOKASSA_SBP_TERMINAL_ID: '', YOOKASSA_SBP_TERMINAL_SECRET: '',
  });
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  const bsCustomerId = 1900000002;
  const leadId = String(bsCustomerId);
  let field = '';
  let reads = 0;
  let writes = 0;
  let loseAnswer = true;
  const api = {
    isConfigured: true,
    async getCustomersByIds(ids) {
      reads++;
      assert.deepEqual(ids, [bsCustomerId]);
      return [{ id: bsCustomerId, fullName: 'Клиент тестовой оплаты', customFields: [{ fieldId: 18329, value: field }] }];
    },
    async send(method, data) {
      assert.equal(method, 'customers.update');
      assert.equal(data.id, bsCustomerId);
      assert.equal(data.customFields.length, 1);
      assert.equal(data.customFields[0].fieldId, 18329);
      writes++;
      field = data.customFields[0].value;
      if (loseAnswer) { loseAnswer = false; throw new Error('lost response'); }
    },
  };
  const outbox = new LeadPaymentsService(prisma, api);
  const sync = customerSync(prisma, api);
  const service = new PaymentsService(prisma, new YooKassaService(), outbox, sync);
  const other = new PaymentsService(prisma, new YooKassaService(), outbox, sync);
  const requests = [];
  const records = new Map();
  let sbpOnly = true;
  let failCreate = false;
  t.mock.method(global, 'fetch', async (url, init) => {
    const path = new URL(url).pathname;
    if (path === '/v3/me') {
      return Response.json({ payment_methods: sbpOnly ? ['sbp'] : ['sbp', 'bank_card'] });
    }
    if (init.method === 'GET') return Response.json(records.get(path));
    const key = init.headers.get('Idempotence-Key');
    const body = JSON.parse(init.body);
    requests.push({ path, key, body });
    if (failCreate) { failCreate = false; throw new Error('network'); }
    const id = randomUUID();
    const record = path === '/v3/invoices'
      ? { id, status: 'pending', metadata: body.metadata, delivery_method: { url: 'https://yookassa.ru/invoice' } }
      : { id, status: 'pending', metadata: body.metadata, amount: body.amount, confirmation: { confirmation_url: 'https://yookassa.ru/sbp' } };
    records.set(path + '/' + id, record);
    return Response.json(record);
  });
  const tick = async key => {
    await prisma.paymentAttempt.update({ where: { id: key }, data: { nextCheckAt: new Date(0) } });
    await Promise.all([service.pollPayments(), other.pollPayments()]);
  };
  const lead = () => prisma.lead.findUniqueOrThrow({ where: { bsCustomerId } });
  assert.equal(await prisma.lead.findUnique({ where: { bsCustomerId } }), null);
  try {
    for (const invalid of ['0.99', '700001', '1.009', '-1', '1e3']) {
      await assert.rejects(service.open('pre', leadId, invalid), { status: 400 });
    }
    await assert.rejects(service.open('unknown', leadId, '100'), { status: 400 });
    await assert.rejects(service.open('pre', '2147483648', '100'), { status: 400 });
    assert.equal(reads, 0);
    assert.equal(requests.length, 0);
    const start = Date.now();
    const opened = await Promise.all(['735', '735.00', '735,0', '0735'].map(value => service.open('pre', leadId, value)));
    assert.equal((await lead()).fullName, 'Клиент тестовой оплаты');
    assert.equal(reads, 1);
    field = 'Старая запись менеджера';
    assert.equal(new Set(opened.map(r => r.token)).size, opened.length);
    assert.equal(new Set(opened.map(r => r.orderNumber)).size, opened.length);
    assert.ok(opened.every(result => result.status === 'READY'));
    assert.equal(requests.length, 0, 'opening a link must leave time to choose a receipt address');
    const first = opened[0];
    await assert.rejects(service.findOrder('invalid'), { status: 400 });
    const ready = await service.refreshOrder(first.orderNumber);
    assert.equal(ready.checked, false);
    assert.equal(ready.order.clientName, 'Клиент тестовой оплаты');
    assert.equal(ready.order.bsCustomerId, bsCustomerId);
    assert.equal(ready.order.status, 'READY');
    assert.equal(ready.order.amountKopecks, 73500);
    assert.ok(!('token' in ready.order) && !('attempts' in ready.order));
    assert.equal(requests.length, 0);
    for (const invalid of ['bad@', '12345', '8 (abc) 123-45-67', '+70000000000']) {
      await assert.rejects(service.checkout(first.token, invalid), { status: 400 });
    }
    assert.equal(requests.length, 0);
    assert.equal((await service.details(first.token)).status, 'READY');
    await Promise.all([service, other, service].map(worker => worker.checkout(first.token, 'buyer@example.org')));
    assert.equal(requests.length, 1);
    const pre = requests[0];
    const number = pre.body.metadata.order_id;
    assert.match(number, /^[1-9]\d{7}$/);
    assert.equal(first.orderNumber, number);
    assert.equal((await service.details(first.token)).status, 'PENDING');
    const reopened = await service.open('pre', leadId, '735');
    assert.equal(reads, 1, 'a saved customer needs no further lookup');
    assert.notEqual(reopened.orderNumber, number);
    assert.equal(reopened.status, 'READY');
    await service.checkout(first.token, 'other@example.org');
    assert.equal(requests.length, 1);
    assert.equal(pre.body.description, 'Предоплата заказа №' + number);
    assert.equal(pre.body.payment_data.description, pre.body.description);
    assert.equal(pre.body.payment_data.metadata.order_id, number);
    assert.equal(pre.body.metadata.bs_customer_id, leadId);
    assert.equal(pre.path, '/v3/invoices');
    assert.equal(pre.body.payment_data.amount.value, '735.00');
    assert.deepEqual(pre.body.payment_data.receipt.customer, { email: 'buyer@example.org' });
    assert.equal(pre.body.payment_data.receipt.items[0].vat_code, 7);
    assert.equal(pre.body.payment_data.receipt.items[0].payment_mode, 'partial_prepayment');
    const created = Date.parse(pre.body.expires_at) - 10800000;
    assert.ok(created >= start && created <= Date.now());
    const invoice = [...records.values()][0];
    const paymentId = randomUUID();
    invoice.status = 'succeeded';
    invoice.payment_details = { id: paymentId };
    records.set('/v3/payments/' + paymentId, {
      id: paymentId, status: 'succeeded', invoice_details: { id: invoice.id },
      amount: pre.body.payment_data.amount, metadata: pre.body.payment_data.metadata,
      captured_at: '2026-12-13T21:30:45.000Z',
    });
    assert.equal((await service.findOrder(number)).status, 'PENDING');
    const refreshed = await service.refreshOrder(number);
    assert.equal(refreshed.checked, true);
    assert.equal(refreshed.order.status, 'SUCCEEDED');
    assert.equal(refreshed.order.paidAt.toISOString(), '2026-12-13T21:30:45.000Z');
    assert.equal((await service.refreshOrder(number)).checked, false);
    await tick(pre.key);
    await tick(pre.key);
    assert.equal((await service.details(first.token)).status, 'SUCCEEDED');
    const afterSuccess = await service.open('pre', leadId, '735');
    assert.equal(afterSuccess.status, 'READY');
    assert.notEqual(afterSuccess.orderNumber, number);
    assert.notEqual(afterSuccess.token, first.token);
    assert.equal(requests.length, 1);
    const line = '735 р. 14.12.2026 00:30:45 ' + number;
    assert.equal((await service.details(opened[0].token)).orderNumber, number);
    assert.equal((await lead()).payments, line);
    await outbox.syncPayments();
    assert.equal(field, 'Старая запись менеджера\n' + line);
    assert.ok((await lead()).paymentsSyncAt);
    await prisma.lead.update({ where: { bsCustomerId }, data: { paymentsSyncAt: new Date(0) } });
    await outbox.syncPayments();
    assert.equal(writes, 1);
    assert.equal((await lead()).paymentsSyncAt, null);
    assert.equal((await lead()).payments, field);

    // Force a collision with the first order, then allow the next number to be reserved.
    const taken = new Set([...opened, reopened, afterSuccess].map(link => Number(link.orderNumber)));
    let nextNumber = 10000000;
    while (taken.has(nextNumber)) nextNumber++;
    const random = t.mock.method(require('node:crypto'), 'randomInt', () => nextNumber);
    random.mock.mockImplementationOnce(() => Number(number));
    failCreate = true;
    const balance = await service.open('end', leadId, '725.15');
    assert.equal(random.mock.callCount(), 2);
    random.mock.restore();
    await assert.rejects(service.checkout(balance.token), { status: 502 });
    const failed = requests.at(-1);
    assert.equal(failed.body.receipt.customer.email, 'leads@stick-art.ru');
    assert.equal(failed.body.metadata.order_id, String(nextNumber));
    await tick(failed.key);
    assert.deepEqual(requests.at(-1), failed);
    assert.equal((await service.checkout(balance.token)).confirmationUrl, 'https://yookassa.ru/sbp');
    const pending = [...records.values()].find(record => record.metadata.payment_attempt === failed.key);
    const savedAmount = pending.amount;
    pending.amount = { currency: 'RUB', value: '1.00' };
    await assert.rejects(service.refreshOrder(balance.orderNumber), { status: 502 });
    assert.equal((await service.findOrder(balance.orderNumber)).status, 'PENDING');
    pending.amount = savedAmount;
    const full = await service.open('full', leadId, '725.15');
    await service.checkout(full.token, ' client@example.org ');
    assert.equal(requests.at(-1).body.receipt.customer.email, 'client@example.org');
    const secondFull = await service.open('full', leadId, '725.15');
    await service.checkout(secondFull.token);
    assert.equal(requests.at(-1).body.receipt.customer.email, 'leads@stick-art.ru');
    assert.notEqual(requests.at(-1).key, requests.at(-2).key);
    assert.equal(new Set([number, full.orderNumber, secondFull.orderNumber, balance.orderNumber]).size, 4);
    for (const call of [failed, requests.at(-2), requests.at(-1)]) {
      assert.equal(call.path, '/v3/payments');
      assert.match(call.body.metadata.order_id, /^[1-9]\d{7}$/);
      assert.ok(call.body.description.endsWith('№' + call.body.metadata.order_id));
      assert.deepEqual(call.body.payment_method_data, { type: 'sbp' });
      assert.equal(call.body.receipt.items[0].payment_mode, 'full_payment');
      const p = [...records.values()].find(record => record.metadata.payment_attempt === call.key);
      p.status = 'succeeded';
      p.captured_at = '2026-12-14T01:00:00Z';
    }
    await prisma.paymentAttempt.updateMany({ where: { link: { bsCustomerId }, status: 'PENDING' }, data: { nextCheckAt: new Date(0) } });
    await Promise.all([service.pollPayments(), other.pollPayments(), service.refreshOrder(full.orderNumber)]);
    assert.equal((await lead()).payments.split('\n').length, 5);
    await Promise.all([outbox.syncPayments(), new LeadPaymentsService(prisma, api).syncPayments()]);
    assert.equal(writes, 2);
    assert.equal(field.split('\n').length, 5);
    assert.ok(field.includes(' ' + full.orderNumber));
    assert.ok(field.includes(' ' + secondFull.orderNumber));
    assert.ok(field.includes(' ' + balance.orderNumber));
    assert.equal((await lead()).payments, field);
    assert.equal((await lead()).paymentsSyncAt, null);

    for (const [kind, contact, phone] of [
      ['pre', '+7 (999) 123-45-67', '79991234567'],
      ['end', '8 999 123 45 67', '79991234567'],
      ['full', '9991234567', '79991234567'],
      ['pre', '+34 612 345 678', '34612345678'],
    ]) {
      const link = await service.open(kind, leadId, '755');
      await service.checkout(link.token, contact);
      const { body } = requests.at(-1);
      assert.deepEqual((body.payment_data ?? body).receipt.customer, { phone });
      const count = requests.length;
      await service.checkout(link.token, 'another@example.org');
      assert.equal(requests.length, count);
    }
    process.env.YOOKASSA_SBP_TERMINAL_ID = 'sbp-shop';
    process.env.YOOKASSA_SBP_TERMINAL_SECRET = 'sbp-secret';
    const invoiceLink = await service.open('full', leadId, '1500');
    await service.checkout(invoiceLink.token, '   ');
    assert.equal(requests.at(-1).path, '/v3/invoices');
    const last = requests.at(-1);
    assert.equal(last.body.payment_data.receipt.customer.email, 'leads@stick-art.ru');
    const expiring = [...records.values()].find(record => record.metadata.payment_attempt === last.key);
    await prisma.paymentAttempt.update({ where: { id: last.key }, data: { expiresAt: new Date(0) } });
    const expired = await service.checkout(invoiceLink.token);
    assert.equal(expired.confirmationUrl, null);
    assert.equal(requests.at(-1).key, last.key, 'never replace a pending payment based on local time');
    expiring.status = 'canceled';
    await tick(last.key);
    assert.equal((await service.details(invoiceLink.token)).status, 'CANCELED');
    assert.equal((await service.open('full', leadId, '1500')).status, 'READY');
    assert.equal((await service.checkout(invoiceLink.token, 'new@example.org')).confirmationUrl, 'https://yookassa.ru/invoice');
    assert.equal(requests.at(-1).body.payment_data.receipt.customer.email, 'new@example.org');
    assert.notEqual(requests.at(-1).key, last.key);
    assert.equal(requests.at(-1).body.metadata.order_id, last.body.metadata.order_id);
    assert.equal((await service.findOrder(invoiceLink.orderNumber)).status, 'PENDING');
    assert.equal((await lead()).payments, field);
    sbpOnly = false;
    const blocked = await service.open('end', leadId, '320');
    await assert.rejects(service.checkout(blocked.token), { status: 503 });
  } finally {
    await prisma.paymentAttempt.deleteMany({ where: { link: { bsCustomerId } } });
    await prisma.orderPaymentLink.deleteMany({ where: { bsCustomerId } });
    await prisma.lead.deleteMany({ where: { bsCustomerId } });
    await prisma.$disconnect();
  }
});
