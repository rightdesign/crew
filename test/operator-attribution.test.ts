import { test } from 'node:test';
import { remedyHint } from '../src/remedy.ts';
import assert from 'node:assert/strict';
import type { Route } from '../src/config.ts';
import { operatorAttribution, OPERATOR_NONE_KEY, OPERATOR_ROW_GONE_KEY, OPERATOR_NO_USER_KEY } from '../src/operator-attribution.ts';

const routeWith = (operator: string) => ({ route: 'issues/crew', resolved: { operator } }) as unknown as Route;
const base = { route: routeWith('op-1'), columnPresent: true, userColumn: 'user_id' };
const never = async () => { throw new Error('must not read'); };

test('a person row with a User passes and raises nothing', async () => {
  const r = await operatorAttribution({ ...base, read: async (id) => ({ id, user_id: 'u1' }) });
  assert.deepEqual(r, { state: 'passed' });
});

test('no operator on the machine raises its own item with the remedy', async () => {
  const r = await operatorAttribution({ ...base, route: routeWith(''), read: never });
  assert.ok(r.state === 'raised');
  assert.equal(r.problem.kind, OPERATOR_NONE_KEY);
  assert.equal(r.problem.severity, 'attention');
  assert.equal(r.problem.route, 'issues/crew');
  assert.match(remedyHint(r.problem.remedy), /crew connect/);
});

test('an operator row that no longer exists raises its own item', async () => {
  const r = await operatorAttribution({ ...base, read: async () => null });
  assert.ok(r.state === 'raised');
  assert.equal(r.problem.kind, OPERATOR_ROW_GONE_KEY);
  assert.match(r.problem.message, /op-1/);
  assert.match(remedyHint(r.problem.remedy), /crew connect.*again/);
});

test('an operator row with no User raises its own item naming the row', async () => {
  const r = await operatorAttribution({ ...base, read: async (id) => ({ id, name: 'Brad', user_id: null }) });
  assert.ok(r.state === 'raised');
  assert.equal(r.problem.kind, OPERATOR_NO_USER_KEY);
  assert.match(remedyHint(r.problem.remedy), /workspace admin/);
  assert.match(remedyHint(r.problem.remedy), /Brad \(op-1\)/);
});

test('an agent row is not a person', async () => {
  const r = await operatorAttribution({ ...base, read: async (id) => ({ id, user_id: 'u1', agent_id: 'a1' }) });
  assert.ok(r.state === 'raised' && r.problem.kind === OPERATOR_NO_USER_KEY);
});

test('a tracker without the Operator column is skipped without reading anything', async () => {
  assert.deepEqual(await operatorAttribution({ ...base, columnPresent: false, route: routeWith(''), read: never }), { state: 'skipped' });
});

test('a failed read decides nothing', async () => {
  const r = await operatorAttribution({ ...base, read: async () => { throw new TypeError('fetch failed'); } });
  assert.deepEqual(r, { state: 'unknown' });
});

test('the problem has the shape of every other doctor problem', async () => {
  const r = await operatorAttribution({ ...base, read: async () => null });
  assert.ok(r.state === 'raised');
  assert.deepEqual(Object.keys(r.problem).sort(), ['kind', 'message', 'remedy', 'route', 'severity']);
});
