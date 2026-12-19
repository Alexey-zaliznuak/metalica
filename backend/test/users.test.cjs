// Run after npm run build with USERS_TEST_DATABASE_URL pointing at a migrated test DB.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { AuthModule } = require('../dist/auth/auth.module');
const { PrismaModule } = require('../dist/prisma/prisma.module');
const { PrismaService } = require('../dist/prisma/prisma.service');
const { UsersModule } = require('../dist/users/users.module');
const { UsersService } = require('../dist/users/users.service');

const databaseUrl = process.env.USERS_TEST_DATABASE_URL;

test('only admins can remove other accounts, preserving authorship and revoking access', {
  skip: !databaseUrl,
}, async t => {
  process.env.DATABASE_URL = databaseUrl;
  class TestModule {}
  Module({ imports: [PrismaModule, AuthModule, UsersModule] })(TestModule);
  const app = await NestFactory.create(TestModule, { logger: false, abortOnError: false });
  t.after(() => app.close());
  await app.listen(0, '127.0.0.1');
  const base = await app.getUrl();
  const prisma = app.get(PrismaService);
  const service = app.get(UsersService);
  const password = randomUUID();
  const ids = [];
  let chat;
  const request = (path, method, token, body) => fetch(base + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token && { Authorization: 'Bearer ' + token }),
    },
    body: JSON.stringify(body),
  });
  const login = username => request('/auth/login', 'POST', null, { username, password });
  async function create(role, username = randomUUID()) {
    const user = await service.create({ username, name: role, password, role });
    ids.push(user.id);
    const { accessToken } = await (await login(username)).json();
    assert.ok(accessToken);
    return { ...user, token: accessToken };
  }
  try {
    const admin = await create('ADMIN');
    const manager = await create('MANAGER');
    const artist = await create('SKETCH_DESIGNER');
    await service.setShift(artist.id, true);
    chat = await prisma.chat.create({
      data: {
        name: randomUUID(), members: { create: { userId: artist.id } },
        messages: { create: { authorId: artist.id, body: 'Эскиз готов' } },
      },
    });
    const path = '/users/' + artist.id;
    assert.equal((await request(path, 'DELETE')).status, 401);
    assert.equal((await request(path, 'DELETE', manager.token)).status, 403);
    assert.equal((await request('/users/' + admin.id, 'DELETE', admin.token)).status, 400);
    assert.equal((await request('/auth/me', 'GET', artist.token)).status, 200);
    assert.equal((await request(path, 'DELETE', admin.token)).status, 204);
    assert.equal((await request(path, 'DELETE', admin.token)).status, 404);
    assert.equal((await request('/auth/me', 'GET', artist.token)).status, 401);
    assert.equal((await login(artist.username)).status, 401);
    assert.equal((await request(path + '/shift', 'PATCH', manager.token, { onShift: true })).status, 404);
    assert.equal((await request(path, 'PATCH', admin.token, { name: 'Другой' })).status, 404);
    for (const list of [await service.findAll(), await service.findShiftArtists()]) {
      assert.ok(!list.some(user => user.id === artist.id));
    }
    assert.equal(await prisma.chatMember.count({ where: { chatId: chat.id } }), 0);
    const message = await prisma.chatMessage.findFirstOrThrow({
      where: { chatId: chat.id }, include: { author: true },
    });
    assert.equal(message.author.name, artist.name);
    assert.equal(message.author.onShift, false);
    const replacement = await create('MANAGER', artist.username);
    assert.notEqual(replacement.id, artist.id);
    assert.equal((await request('/auth/me', 'GET', artist.token)).status, 401);

    const second = await create('ADMIN');
    const results = await Promise.allSettled([
      service.remove(second.id, admin.id), service.remove(admin.id, second.id),
    ]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(results.find(result => result.status === 'rejected').reason.status, 403);
  } finally {
    if (chat) await prisma.chat.delete({ where: { id: chat.id } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
  }
});
