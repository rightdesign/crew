// CREW-4482: two Crew rows linked to one role's agent become a `seat.<role>` choice under `--json`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolvedPathFor, routeSlug } from '../src/config.ts';
import { seatMissingItem } from '../src/seat-missing.ts';
import { openShipAttention } from '../src/ship-attention.ts';
import { State } from '../src/state.ts';
import { connectArgs, mockTracker, names, runConnect, tempShip, type CrewRow, type Ship } from './helpers/connect-cli.ts';

const linked = (id: string, name: string, role = 'Developer', ship_id = 'ship1'): CrewRow => ({ id, name, agent_id: `agent-${role}`, ship_id });

const ship = (url: string): Ship => tempShip(url, `  - route: ws/issues\n    baseUrl: "${url}"\n    apiKey: k1\n    repos: {}\n`);

const resolved = (s: Ship) => JSON.parse(readFileSync(resolvedPathFor(s.stateDir, 'ws/issues'), 'utf8'));
const args = (url: string, extra: string[] = []) => connectArgs('ws/issues', url, ['--key', 'k1', ...extra]);

test('an ambiguous seat is a seat.<role> choice, exit 3; answering stores the row and clears seat_missing', { timeout: 60000 }, async () => {
  const m = await mockTracker({ crew: [linked('d1', 'Dev one'), linked('d2', 'Dev two')] });
  try {
    const s = ship(m.url);
    const state = new State(s.stateDir);
    state.shipAttention().persist([seatMissingItem(routeSlug('ws/issues'), 'dev', new Date().toISOString(), 'ws/issues')]);
    const seatMissing = () => openShipAttention(state).filter((i) => i.kind === 'seat_missing');
    assert.equal(seatMissing().length, 1);

    const first = await runConnect(args(m.url), s);
    assert.equal(first.code, 3, first.stderr + first.stdout);
    const choice = first.events.find((e) => e.event === 'choice')!;
    assert.equal(choice.key, 'seat.dev');
    assert.deepEqual(choice.options.map((o: any) => [o.value, o.label]), [['d1', 'Dev one'], ['d2', 'Dev two']]);
    assert.ok(!existsSync(resolvedPathFor(s.stateDir, 'ws/issues')));

    const second = await runConnect(args(m.url, ['--choose', 'seat.dev=d2']), s);
    assert.equal(second.code, 0, second.stderr + second.stdout);
    assert.equal(resolved(s).seats.dev, 'd2');
    assert.deepEqual(seatMissing(), []);
    assert.ok(!openShipAttention(state).some((i) => i.key.endsWith(':seat:dev')));

    // The stored row is kept: the next connect does not ask again.
    const third = await runConnect(args(m.url), s);
    assert.equal(third.code, 0, third.stdout);
    assert.ok(!names(third).includes('choice'));
    assert.equal(resolved(s).seats.dev, 'd2');
  } finally { await m.close(); }
});

test('an answer that is not one of the linked rows is a problem and stores nothing', { timeout: 60000 }, async () => {
  const m = await mockTracker({ crew: [linked('d1', 'Dev one'), linked('d2', 'Dev two')] });
  try {
    const s = ship(m.url);
    const r = await runConnect(args(m.url, ['--choose', 'seat.dev=h1']), s);
    assert.equal(r.code, 2, r.stdout);
    assert.match(r.events.find((e) => e.event === 'problem')!.message, /seat\.dev=h1/);
    assert.ok(!existsSync(resolvedPathFor(s.stateDir, 'ws/issues')));
  } finally { await m.close(); }
});

test('two ambiguous roles are each offered', { timeout: 60000 }, async () => {
  const m = await mockTracker({ crew: [linked('d1', 'a'), linked('d2', 'b'), linked('q1', 'c', 'QA'), linked('q2', 'd', 'QA')] });
  try {
    const r = await runConnect(args(m.url), ship(m.url));
    assert.equal(r.code, 3, r.stdout);
    assert.deepEqual(r.events.filter((e) => e.event === 'choice').map((e) => e.key).sort(), ['seat.dev', 'seat.qa']);
  } finally { await m.close(); }
});

test('a chosen row with no ship is claimed for this one, and a chosen pair row is not asked about again', { timeout: 60000 }, async () => {
  const m = await mockTracker({
    crew: [linked('d1', 'a', 'Developer', ''), linked('d2', 'b', 'Developer', ''), linked('p1', 'c', 'Pair', ''), linked('p2', 'd', 'Pair', '')],
  });
  try {
    const s = ship(m.url);
    const r = await runConnect(args(m.url, ['--choose', 'seat.dev=d2', '--choose', 'seat.pair=p2']), s);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.equal(resolved(s).seats.dev, 'd2');
    assert.equal(resolved(s).seats.pair, 'p2');
    assert.ok(m.patches.some((p) => p.path.endsWith('/records/d2') && p.body.ship_id === 'ship1'), JSON.stringify(m.patches));
    const again = await runConnect(args(m.url), s);
    assert.ok(!again.events.some((e) => e.event === 'choice' && e.key === 'seat.pair'), again.stdout);
  } finally { await m.close(); }
});
