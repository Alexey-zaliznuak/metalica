// Run after the backend build with PAYMENTS_TEST_DATABASE_URL pointing to a migrated test database.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { PaymentsService } = require('../dist/payments/payments.service');
const { YooKassaService } = require('../dist/payments/yookassa.service');
const { OrderEventsService } = require('../dist/orders/order-events.service');

const databaseUrl = process.env.PAYMENTS_TEST_DATABASE_URL;

test('payment links keep amounts fixed, recover failed requests and settle by polling', { skip: !databaseUrl }, async t => {
  Object.assign(process.env, {
    APP_DOMAIN: 'payments.example.test',
    APP_PROTOCOL: 'https',
    TERMINAL_ID: 'test-shop',
    TERMINAL_SECRET: 'test-secret',
    DEFAULT_CHECKS_MAIL: 'receipts@example.test',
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
  const tokenOf = link => new URL(link.url).hash.slice(1);
  const tick = async (attemptId, status) => {
    providerPayments.get(attemptId).status = status;
    await prisma.paymentAttempt.update({ where: { id: attemptId }, data: { nextCheckAt: new Date(0) } });
    await Promise.all([service.pollPayments(), secondWorker.pollPayments()]);
  };
  try {
    const [deposit, sameDeposit] = await Promise.all([
      service.createLink(order.id, 'PREPAYMENT', '9000'),
      service.createLink(order.id, 'PREPAYMENT'),
    ]);
    assert.equal(deposit.url, sameDeposit.url);
    assert.equal(new URL(deposit.url).pathname, '/payments');
    assert.equal(deposit.amountKopecks, 50_000);
    assert.equal(deposit.orderNumber, 'BS-42');
    assert.equal(providerCalls.length, 0, 'copying a link must not create a provider payment');
    assert.deepEqual(await service.details(tokenOf(deposit)), {
      kind: 'PREPAYMENT', amountKopecks: 50_000, orderNumber: 'BS-42', status: 'READY',
    });

    let started;
    let release;
    const requested = new Promise(resolve => { started = resolve; });
    const waiting = new Promise(resolve => { release = resolve; });
    onCreate = async () => { started(); await waiting; };
    const firstCheckout = service.checkout(tokenOf(deposit), 'buyer@example.test');
    await Promise.race([requested, firstCheckout.then(() => assert.fail('Checkout finished before calling YooKassa'))]);
    try {
      assert.deepEqual(await service.checkout(tokenOf(deposit)), { status: 'CREATING', confirmationUrl: null });
      assert.equal(providerCalls.length, 1, 'parallel requests share one payment attempt');
    } finally {
      release();
      onCreate = async () => {};
    }
    assert.deepEqual(await firstCheckout, { status: 'PENDING', confirmationUrl: 'https://yookassa.ru/example-pay' });
    const [depositCall] = providerCalls;
    assert.equal(depositCall.body.payment_method_data, undefined);
    assert.equal(depositCall.body.receipt.customer.email, 'buyer@example.test');
    assert.deepEqual(depositCall.body.receipt.items, [{
      description: 'Картина на металле', amount: { value: '500.00', currency: 'RUB' },
      quantity: 1, measure: 'piece', vat_code: 7, payment_subject: 'commodity', payment_mode: 'partial_prepayment',
    }]);
    const returnUrl = new URL(depositCall.body.confirmation.return_url);
    assert.equal(returnUrl.hash.slice(1), tokenOf(deposit));
    assert.equal(returnUrl.searchParams.get('returned'), '1');
    assert.equal((await prisma.paymentAttempt.findUniqueOrThrow({ where: { id: depositCall.key } })).requestBody, null);
    await tick(depositCall.key, 'succeeded');
    await tick(depositCall.key, 'succeeded');
    assert.equal((await service.details(tokenOf(deposit))).status, 'SUCCEEDED');
    assert.deepEqual(await service.checkout(tokenOf(deposit)), { status: 'SUCCEEDED', confirmationUrl: null });
    const [depositEvent, ...duplicateEvents] = await orderEvents.list(order.id);
    assert.equal(duplicateEvents.length, 0);
    assert.equal(depositEvent.field, 'paymentSucceeded');
    assert.equal(depositEvent.source, 'yookassa');
    assert.match(depositEvent.newValue, /Получена предоплата 500\s₽/);
    assert.equal(providerCalls.length, 1);

    for (const invalid of ['0.99', '700001', '1.009', '-1', '1e3']) {
      await assert.rejects(service.createLink(order.id, 'BALANCE', invalid), { status: 400 });
    }
    const replaced = await service.createLink(order.id, 'BALANCE', '1234');
    const balance = await service.createLink(order.id, 'BALANCE', '1234,56');
    assert.notEqual(balance.url, replaced.url);
    await assert.rejects(service.details(tokenOf(replaced)), { status: 404 });

    onCreate = async () => { throw new Error('test network failure'); };
    await assert.rejects(service.checkout(tokenOf(balance)), { status: 502 });
    const failedCall = providerCalls.at(-1);
    assert.equal(failedCall.body.amount.value, '1234.56');
    assert.deepEqual(failedCall.body.payment_method_data, { type: 'sbp' });
    assert.equal(failedCall.body.receipt.customer.email, 'receipts@example.test');
    assert.deepEqual(failedCall.body.receipt.items, [{
      description: 'Картина на металле', amount: { value: '1234.56', currency: 'RUB' },
      quantity: 1, measure: 'piece', vat_code: 7, payment_subject: 'commodity', payment_mode: 'full_payment',
    }]);
    await assert.rejects(service.createLink(order.id, 'BALANCE', '1200'), { status: 409 });
    await prisma.paymentAttempt.update({ where: { id: failedCall.key }, data: { nextCheckAt: new Date(0) } });
    onCreate = async () => {};
    assert.equal((await service.checkout(tokenOf(balance), 'different@example.test')).status, 'PENDING');
    assert.deepEqual(providerCalls.at(-1), failedCall, 'retry must keep its original key and payload');
    await tick(failedCall.key, 'canceled');
    assert.equal((await service.details(tokenOf(balance))).status, 'CANCELED');
    assert.equal((await orderEvents.list(order.id)).length, 1, 'no chat message for failure or cancellation');
    assert.equal((await service.checkout(tokenOf(balance), 'new@example.test')).status, 'PENDING');
    assert.notEqual(providerCalls.at(-1).key, failedCall.key);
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
