// No external HTTP. SKETCH_TEST_DATABASE_URL enables the rollback-only PostgreSQL test.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { writeFile } = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const sharp = require('sharp');
const { BluesalesApiService } = require('../dist/bluesales/bluesales-api.service');
const { sketchDialog, sketchRecipient, sketchForm } = require('../dist/orders/sketch-dialog');
const { OrdersService } = require('../dist/orders/orders.service');
const { SketchSendService } = require('../dist/orders/sketch-send.service');

test('resolve a single matching dialog and require a sender', () => {
  const who = sketchRecipient({ customer: { vk: { id: '123' } } });
  assert.deepEqual(sketchDialog({ result: { dialog: { id: 8, socialId: 123, shopUserId: 9 } } }, who),
    { dialogId: 8, fromUserId: 9, confirmed: false });
  assert.throws(() => sketchRecipient({ customer: { id: 123 } }));
  assert.throws(() => sketchRecipient({ customer: { vk: { id: 456 } } }, { vkUserId: '123' }));
  assert.throws(() => sketchDialog({ id: 8 }, who));
  assert.throws(() => sketchDialog({ id: 8, socialId: 456, shopUserId: 9 }, who));
  assert.throws(() => sketchDialog({ dialogs: [{ id: 8, shopUserId: 9 }, { id: 7, shopUserId: 9 }] }, who));
  assert.throws(() => sketchDialog({ id: 8, shopUserId: 9 }, sketchRecipient({ dialogId: 7 })));
});

test('match the sales channel, preserve exact IDs and reject ambiguous or mismatched recipients', () => {
  for (const [code, key, field] of [
    [1, 'vk', 'vkUserId'], [3, 'whatsApp', 'whatsAppUserId'], [5, 'instagram', 'instagramUserId'],
    [10, 'telegram', 'telegramUserId'], [12, 'max', 'maxUserId'],
  ]) {
    const id = code === 5 ? '12345678901234567' : '6598966288';
    const customer = { id: 42, salesChannel: { code } };
    const who = sketchRecipient({ customer: { ...customer, [key]: { id } } });
    assert.equal(who.socialId, id);
    assert.deepEqual(sketchRecipient({ customer }, { [field]: id }), who);
    assert.throws(() => sketchRecipient({ customer: { ...customer, [key]: { id } } }, { [field]: '456' }));
    const dialog = { id: 8, shopUserId: 9, socialId: id, customerId: 42 };
    assert.equal(sketchDialog([dialog], who).confirmed, true);
    assert.throws(() => sketchDialog([{ ...dialog, customer: { [key]: { id: '18' } } }], who));
    assert.throws(() => sketchDialog([{ ...dialog, customerId: 43 }], who));
    assert.throws(() => sketchDialog([{ ...dialog, salesChannel: { code: 99 } }], who));
  }
  const ids = { vkUserId: '123', telegramUserId: '456' };
  assert.equal(sketchRecipient({ customer: { salesChannel: { code: 10 } } }, ids).socialId, '456');
  assert.throws(() => sketchRecipient({}, ids));
  assert.throws(() => sketchRecipient({ customer: { salesChannel: { code: 10 } } }, { vkUserId: '123' }));
  assert.throws(() => sketchRecipient({ customer: { instagram: { id: Number.MAX_SAFE_INTEGER + 1 } } }));
  assert.throws(() => sketchRecipient({ customer: { id: 42 } }, { bsCustomerId: 43, vkUserId: '123' }));
});

test('dialogs.get returns a single dialog in response without a top-level socialId', () => {
  const who = sketchRecipient({ customer: { vk: { id: '123' } } });
  const dialog = { id: 8, shopUserId: 9 };
  const wrap = response => ({ serverDate: '2026-12-23', response });
  assert.deepEqual(sketchDialog(wrap([dialog]), who), { dialogId: 8, fromUserId: 9, confirmed: false });
  assert.throws(() => sketchDialog(wrap([]), who));
  assert.throws(() => sketchDialog(wrap([dialog, { ...dialog, id: 7 }]), who));
  assert.throws(() => sketchDialog(wrap([{ id: 8 }]), who));
  assert.throws(() => sketchDialog(wrap([{ ...dialog, socialId: 456 }]), who));
  assert.throws(() => sketchDialog(wrap([dialog]), sketchRecipient({ dialogId: 7 })));
  assert.throws(() => sketchDialog({ response: null, ...dialog }, who));
});

test('queued client uses a multipart photo with empty key and never requeues an uncertain send', async t => {
  const logs = [];
  const api = new BluesalesApiService({
    get: (name, fallback) => ['BLUESALES_LOGIN', 'BLUESALES_PASSWORD'].includes(name) ? 'fake' : fallback,
  }, { recordSuccess: async () => {} }, { enabled: true });
  api.waitForRequestGap = async () => {};
  api.logger = { log() {}, warn() {}, error: msg => logs.push(msg) };
  const fetch = t.mock.method(global, 'fetch', async () => { throw new Error('network'); });
  const form = sketchForm({ dialogId: 8, fromUserId: 9 }, 'private text', Buffer.from('jpeg'));
  await assert.rejects(api.send('dialogs.sendMessage', form, 'interactive'), /network/);
  assert.equal(fetch.mock.callCount(), 1);
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url.searchParams.get('command'), 'dialogs.sendMessage');
  const request = new Request(url, options);
  assert.match(request.headers.get('content-type'), /multipart\/form-data; boundary=/);
  const body = await request.text();
  assert.match(body, /name=""; filename="sketch.jpg"\r\nContent-Type: image\/jpeg/);
  assert.equal(form.get('message'), 'private text');
  assert.equal(form.get('fromUserId'), '9');
  assert.equal(form.get('dialogId'), '8');
  assert.doesNotMatch(logs.join(), /private text/);
});

test('order chat photo, rotation per status and order, status outbox, stale previews and failures',
  { skip: !process.env.SKETCH_TEST_DATABASE_URL }, async () => {
    const url = new URL(process.env.SKETCH_TEST_DATABASE_URL);
    assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname));
    const db = new PrismaClient({ datasources: { db: { url: url.toString() } } });
    const rollback = new Error('rollback');
    try {
      await assert.rejects(db.$transaction(async tx => {
        const prisma = new Proxy(tx, { get: (target, key) =>
          key === '$transaction' ? (task) => task(tx) : target[key] });
        const actor = await tx.user.create({ data: {
          username: randomUUID(), name: 'Sketch test', role: 'ADMIN', passwordHash: 'unused',
        } });
        const start = 179917, ready = 179919, other = 145340;
        for (const [bsOrderStatusId, name] of [[start, 'Эскиз в работе'], [ready, 'Эскиз готов'], [other, 'Готовим эскиз']]) {
          await tx.bluesalesOrderStatus.upsert({ where: { bsOrderStatusId }, create: { bsOrderStatusId, name }, update: { name } });
          await tx.sketchSendTemplate.deleteMany({ where: { sourceStatusId: bsOrderStatusId } });
        }
        const make = async bsOrderId => {
          const order = await tx.order.create({ data: {
            orderNumber: randomUUID(), source: 'BLUESALES', bluesalesInfo: { create: {
              bsOrderId, orderStatusId: start, orderStatus: 'Эскиз в работе', rawPayload: { customer: { vk: { id: 123 } } },
            } },
          } });
          const message = await tx.message.create({ data: { orderId: order.id, authorId: actor.id } });
          const photo = await tx.attachment.create({ data: {
            messageId: message.id, objectKey: 'key', mimeType: 'image/png', filename: 'photo.png',
          } });
          return [order.id, photo.id];
        };
        const a = await make(-90001), b = await make(-90002);
        const orders = Object.assign(Object.create(OrdersService.prototype), {
          prisma, orderEvents: { buildCreateManyData: () => [] },
          notifications: { notifyOrderStatus: async () => {} }, assignment: { maybeAssign: async () => {} },
          findOne: async id => tx.order.findUnique({ where: { id } }),
        });
        const png = await sharp({ create: { width: 10, height: 10, channels: 3, background: 'blue' } }).png().toBuffer();
        const calls = [];
        let reject = false, changeWhileQueued = false, dialogCustomerId;
        const service = new SketchSendService(prisma, orders, { downloadToFile: (_, file) => writeFile(file, png) }, {
          async send(method, data, options) {
            if (changeWhileQueued && method === 'dialogs.sendMessage') await status(other);
            await options.beforeRequest?.();
            calls.push([method, data]);
            if (method === 'dialogs.get') return { dialogId: 8, shopUserId: 9, customerId: dialogCustomerId };
            return { success: !reject };
          },
        });
        const status = orderStatusId => tx.bluesalesOrderInfo.update({ where: { orderId: a[0] }, data: { orderStatusId } });
        const first = await service.preview(...a);
        assert.equal(first.message, 'Ваш эскиз готов, получилось здорово!) Что скажете, вам нравится?');
        assert.equal(first.targetStatusId, ready);
        await assert.rejects(service.preview(a[0], b[1]), /Фото не найдено/);
        assert.equal(calls.length, 0);
        const changeRecipient = id => tx.bluesalesOrderInfo.update({ where: { orderId: a[0] },
          data: { rawPayload: { customer: { vk: { id } } } } });
        await changeRecipient(456);
        await assert.rejects(service.send(...a, first, actor), /заново/);
        await changeRecipient(123);
        assert.equal(calls.length, 0);
        reject = true;
        await assert.rejects(service.send(...a, first, actor), /не подтвердил/);
        assert.equal(await tx.orderStatusChange.count({ where: { orderId: a[0] } }), 0);
        reject = false;
        const retry = await service.preview(...a);
        assert.equal(retry.message, first.message);
        const sent = await service.send(...a, { ...retry, message: 'Исправлено' }, actor);
        assert.equal(sent.warning, null);
        assert.deepEqual(calls[2], ['dialogs.get', { socialId: 123 }]);
        assert.equal(calls[3][0], 'dialogs.sendMessage');
        assert.equal(calls[3][1].get('message'), 'Исправлено');
        assert.equal((await sharp(Buffer.from(await calls[3][1].get('').arrayBuffer())).metadata()).format, 'jpeg');
        assert.equal(await tx.orderStatusChange.count({ where: { orderId: a[0], toStatusId: ready } }), 1);
        assert.equal((await service.preview(...a)).message, '');
        await status(start);
        await assert.rejects(service.send(...a, retry, actor), /заново/);
        assert.equal(calls.length, 4);
        const second = await service.preview(...a);
        assert.equal(second.message, 'Сделали новую версию эскиза! Посмотрите, как вам?)');
        assert.equal((await service.preview(...b)).message, first.message);
        await service.send(...a, { ...second, targetStatusId: null }, actor);
        assert.equal((await service.preview(...a)).message, first.message);
        await status(other);
        const empty = await service.preview(...a);
        assert.equal(empty.message, '');
        assert.equal(empty.targetStatusId, null);
        await service.saveTemplate(other, { messages: ['Другое'], targetStatusId: start });
        const custom = await service.preview(...a);
        assert.equal(custom.message, 'Другое');
        assert.equal(custom.targetStatusId, start);
        await status(start);
        await assert.rejects(service.send(...a, custom, actor), /заново/);
        await service.saveTemplate(start, { messages: [], targetStatusId: null });
        assert.equal((await service.preview(...a)).message, '');
        changeWhileQueued = true;
        const fresh = await service.preview(...a);
        await assert.rejects(service.send(...a, { ...fresh, message: 'Не отправлять' }, actor), /заново/);
        assert.equal(calls.at(-1)[0], 'dialogs.get');
        changeWhileQueued = false;
        const lead = await tx.lead.create({ data: { bsCustomerId: 42001, telegramUserId: '6598966288' } });
        await tx.lead.create({ data: { bsCustomerId: 42002, vkUserId: '6598966288' } });
        await tx.order.update({ where: { id: b[0] }, data: { leadId: lead.id } });
        const changeChannel = (customer) => tx.bluesalesOrderInfo.update({ where: { orderId: b[0] },
          data: { bsCustomerId: 42001, rawPayload: { customer: { id: 42001, ...customer } } } });
        await changeChannel({ salesChannel: { code: 10 } });
        const telegram = await service.preview(...b);
        await assert.rejects(service.send(...b, telegram, actor), /нескольких соцсетях/);
        assert.deepEqual(calls.at(-1), ['dialogs.get', { socialId: 6598966288 }]);
        dialogCustomerId = 42001;
        await service.send(...b, { ...await service.preview(...b), targetStatusId: null }, actor);
        assert.equal(calls.at(-1)[0], 'dialogs.sendMessage');
        await changeChannel({ salesChannel: { code: 5 }, instagram: { id: '12345678901234567' } });
        await service.send(...b, { ...await service.preview(...b), targetStatusId: null }, actor);
        assert.deepEqual(calls.at(-2), ['dialogs.get', { socialId: '12345678901234567' }]);
        throw rollback;
      }, { timeout: 15000 }), err => {
        if (err !== rollback) throw err;
        return true;
      });
    } finally { await db.$disconnect(); }
  });
