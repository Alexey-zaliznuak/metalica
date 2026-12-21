const { test } = require('node:test');
const assert = require('node:assert/strict');
const { validateSync } = require('class-validator');
const { nextAssignment } = require('../dist/assignment/rotation');
const { CreateUserDto } = require('../dist/users/dto/create-user.dto');
const { UpdateUserDto } = require('../dist/users/dto/update-user.dto');

function distribute(percentages, count, lastUserId = null) {
  const candidates = percentages.map((assignmentPercent, i) => ({
    id: i + 1, assignmentPercent,
  }));
  const totals = percentages.map(() => 0);
  const sequence = [];
  let cursor = { lastUserId, balances: {} };
  for (let i = 0; i < count; i++) {
    const { assignee, balances } = nextAssignment(candidates, cursor);
    totals[assignee.id - 1]++;
    sequence.push(assignee.id);
    cursor = { lastUserId: assignee.id, balances };
  }
  return { totals, sequence };
}

test('при равной занятости продолжается прежняя очередь', () => {
  assert.deepEqual(distribute([100, 100, 100], 5, 2).sequence, [3, 1, 2, 3, 1]);
  assert.deepEqual(distribute([50, 50], 4, 3).sequence, [1, 2, 1, 2]);
  assert.equal(nextAssignment([], { lastUserId: 1, balances: {} }), null);
});

test('процент от обычной доли с равным распределением остатка между 100%', () => {
  assert.deepEqual(distribute([50, 100], 20).totals, [5, 15]);
  assert.deepEqual(distribute([100, 50, 100], 12).totals, [5, 2, 5]);
  assert.deepEqual(distribute([25, 100, 50, 100], 32).totals, [2, 13, 4, 13]);
  assert.deepEqual(distribute([1, 33, 100], 300).totals, [1, 33, 266]);
});

test('без полной занятости все заказы делятся пропорционально', () => {
  assert.deepEqual(distribute([50, 25], 30).totals, [20, 10]);
  assert.deepEqual(distribute([50], 10).totals, [10]);
});

test('после изменения занятости или состава не переносим прежние остатки', () => {
  const candidates = [{ id: 2, assignmentPercent: 50 }, { id: 4, assignmentPercent: 100 }];
  const initial = nextAssignment(candidates, { lastUserId: null, balances: {} });
  const cursor = { lastUserId: initial.assignee.id, balances: initial.balances };
  assert.equal(cursor.lastUserId, 4);
  assert.equal(nextAssignment(candidates, cursor).assignee.id, 2);
  candidates[0].assignmentPercent = 10;
  assert.equal(nextAssignment(candidates, cursor).assignee.id, 4);
  candidates[0] = { id: 5, assignmentPercent: 50 };
  const changed = nextAssignment(candidates.reverse(), cursor);
  assert.equal(changed.assignee.id, 4);
  assert.deepEqual(Object.keys(changed.balances), ['4', '5']);
});

test('при создании и изменении допустимы только целые проценты от 0 до 100', () => {
  for (const Dto of [CreateUserDto, UpdateUserDto]) {
    const dto = Object.assign(new Dto(), { username: 'test', name: 'Test', password: 'secret' });
    for (const value of [undefined, 0, 1, 50, 100]) {
      dto.assignmentPercent = value;
      assert.deepEqual(validateSync(dto), []);
    }
    for (const value of [-1, 101, 12.5, '50', null]) {
      dto.assignmentPercent = value;
      assert.equal(validateSync(dto)[0].property, 'assignmentPercent');
    }
  }
});
