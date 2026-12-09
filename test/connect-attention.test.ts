// CREW-4039: nothing connect warns about is only text. Each unprovisioned piece is an attention item.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConnectSteps, connectIncompleteKey, stepWrite } from '../src/connect-attention.ts';
import { ConnectHttpError } from '../src/connect.ts';
import { State } from '../src/state.ts';
import { agentLogRefusedItem, type ShipAttentionItem } from '../src/ship-attention.ts';
import { releaseStoppedItem, routeStoppedItem, runFailedItem } from '../src/failure-fault.ts';

const fresh = () => new State(mkdtempSync(join(tmpdir(), 'crew-steps-')));
const open = (s: State) => s.shipAttention().previous();

test('a failure waits for the route to be known and a flush, then is stored and announced once', () => {
  const state = fresh();
  const seen: ShipAttentionItem[] = [];
  const steps = new ConnectSteps(state, (i) => seen.push(i));
  steps.fail({ step: 'ssh_key', message: 'no SSH keypair — run `crew doctor`', action: 'none' });
  steps.name('ws/issues');
  assert.equal(open(state).length, 0);
  steps.flush();
  steps.fail({ step: 'ssh_key', message: 'said again', action: 'reconnect' });
  const [item] = open(state);
  assert.equal(open(state).length, 1);
  assert.equal(item!.kind, 'connect_incomplete');
  assert.equal(item!.key, connectIncompleteKey('ws/issues', 'ssh_key'));
  assert.equal(item!.message, 'ws/issues: no SSH keypair');
  assert.deepEqual(item!.remedy, { action: 'none', route: 'ws/issues' }, 'the first report of a step wins');
  assert.equal(seen.length, 1);
});

test('blocks and role are carried onto the item with the route', () => {
  const state = fresh();
  const steps = new ConnectSteps(state, () => {});
  steps.name('ws/issues');
  steps.flush();
  steps.fail({ step: 'seat:qa', message: 'no row', action: 'pick_seat', role: 'qa', blocks: 'seat' });
  assert.deepEqual(open(state)[0]!.remedy, { action: 'pick_seat', route: 'ws/issues', role: 'qa' });
  assert.deepEqual(open(state)[0]!.blocks, { scope: 'seat', route: 'ws/issues', role: 'qa' });
});

test('finish clears the route’s items that did not fail this time, keeping held steps and other routes', () => {
  const state = fresh();
  const first = new ConnectSteps(state, () => {});
  first.name('ws/issues');
  for (const step of ['ssh_key', 'machine_id', 'seat_key:qa']) first.fail({ step, message: step, action: 'none' });
  first.flush();
  const other = new ConnectSteps(state, () => {});
  other.name('ws/other');
  other.fail({ step: 'ssh_key', message: 'x', action: 'none' });
  other.flush();

  const second = new ConnectSteps(state, () => {});
  second.name('ws/issues');
  second.fail({ step: 'machine_id', message: 'still', action: 'none' });
  second.hold('seat_key');
  second.finish();
  assert.deepEqual(open(state).map((i) => i.key).sort(), [
    connectIncompleteKey('ws/issues', 'machine_id'),
    connectIncompleteKey('ws/issues', 'seat_key:qa'),
    connectIncompleteKey('ws/other', 'ssh_key'),
  ]);
});

test('finish clears the route’s refused-key items, and no others', () => {
  const state = fresh();
  const signIn = (route: string) => ({ action: 'sign_in' as const, route });
  const gone = [
    agentLogRefusedItem('ws/issues', 'qa', 401),
    routeStoppedItem('ws/issues', 'refused', signIn('ws/issues')),
    runFailedItem('ws/issues', 'dev', 'refused', signIn('ws/issues')),
    releaseStoppedItem('ws/issues', 'app', 'refused', signIn('ws/issues')),
  ];
  const stays = [
    agentLogRefusedItem('ws/other', 'qa', 401),
    routeStoppedItem('ws/other', 'refused', signIn('ws/other')),
    runFailedItem('ws/issues', 'qa', 'no disk', { action: 'none', route: 'ws/issues' }),
    releaseStoppedItem('ws/other', 'app', 'refused', signIn('ws/other')),
    releaseStoppedItem('ws/issues', 'lib', 'no disk'),
  ];
  state.shipAttention().persist([...gone, ...stays]);
  const steps = new ConnectSteps(state, () => {});
  steps.name('ws/issues');
  steps.finish();
  assert.deepEqual(open(state).map((i) => i.key), stays.map((i) => i.key));
});

test('a refused write and a stopped route that a key cannot fix survive a connect', () => {
  const state = fresh();
  const items = [agentLogRefusedItem('ws/issues', 'qa', 403), routeStoppedItem('ws/issues', 'no repository is servable')];
  state.shipAttention().persist(items);
  const steps = new ConnectSteps(state, () => {});
  steps.name('ws/issues');
  steps.finish();
  assert.deepEqual(open(state).map((i) => i.key), items.map((i) => i.key));
});

test('a dry run stores and announces nothing', () => {
  const seen: unknown[] = [];
  const steps = new ConnectSteps(undefined, (i) => seen.push(i));
  steps.name('ws/issues');
  steps.fail({ step: 'ssh_key', message: 'x', action: 'none' });
  steps.finish();
  assert.equal(seen.length, 0);
});

test('a refused write records the step with the remedy its status calls for, and still throws', async () => {
  for (const [status, action] of [[401, 'sign_in'], [403, 'needs_admin'], [500, 'reconnect']] as const) {
    const state = fresh();
    const steps = new ConnectSteps(state, () => {});
    steps.name('ws/issues');
    const error = new ConnectHttpError(status, '/data-models/s/records', 'no');
    await assert.rejects(stepWrite(steps, { step: 'ships_row', message: 'the Ships row was not created', blocks: 'route' }, () => Promise.reject(error)), (e) => e === error);
    steps.flush();
    assert.equal(open(state)[0]!.remedy.action, action);
    assert.deepEqual(open(state)[0]!.blocks, { scope: 'route', route: 'ws/issues' });
  }
});
