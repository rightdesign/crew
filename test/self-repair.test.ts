// CREW-4038: crew repairs its own bookkeeping during a cycle, once per occurrence.
import { test, after } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { State } from '../src/state.ts';
import { Emitter, eventFileFor } from '../src/events.ts';
import { resolvedPathFor, type ResolvedIds, type Route, type Ship } from '../src/config.ts';
import { decideCycle } from '../src/poll.ts';
import { openShipAttention } from '../src/ship-attention.ts';
import { ensureShipSshKeypair } from '../src/ssh-keys.ts';
import { clearSelfRepairs, recentRepairs, recordRepair, repairInterfaceMapping } from '../src/self-repair.ts';
import { ConnectSteps } from '../src/connect-attention.ts';
import { checkTrackerInterface, mappingKey, type InterfaceState } from '../src/tracker-interface-read.ts';
import { ensureMachineId } from '../src/machine-id.ts';
import { Tracker } from '../src/tracker.ts';
import { FakeTracker, MODELS, SEATS, OPERATOR, ticket, type Row } from './helpers/fake-tracker.ts';
import { CREW, CREW_ENV } from './helpers/crew-bin.ts';

delete process.env.CREW_API_KEY;

const AGENTS: Row[] = [
  { id: 'a-dev', name: 'Developer' }, { id: 'a-design', name: 'Design' }, { id: 'a-qa', name: 'QA' },
  { id: 'a-triage', name: 'Triage' }, { id: 'a-release', name: 'Release agent' }, { id: 'a-pair', name: 'Pair' },
];

/** Crew rows with nothing to repair. */
const healthy = (): Row[] => [
  { id: SEATS.dev, name: 'Developer agent', ship_id: 'ship-1', agent_id: 'a-dev', user_id: null },
  { id: SEATS.design, name: 'Design agent', ship_id: 'ship-1', agent_id: 'a-design', user_id: null },
  { id: SEATS.qa, name: 'QA agent', ship_id: 'ship-1', agent_id: 'a-qa', user_id: null },
  { id: SEATS.triage, name: 'Triage agent', ship_id: 'ship-1', agent_id: 'a-triage', user_id: null },
  { id: OPERATOR, name: 'The Operator', email: 'op@example.test', ship_id: null, agent_id: null, user_id: 'u-1' },
  { id: 'row-release', name: 'Release agent', ship_id: 'ship-1', agent_id: 'a-release', user_id: null },
];

const servers: FakeTracker[] = [];
const dirs: string[] = [];
after(async () => {
  for (const s of servers) await s.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

async function rig(o: { crew?: Row[]; shipRow?: Partial<Row>; resolved?: Partial<ResolvedIds>; repos?: Row[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'crew-repair-'));
  dirs.push(dir);
  const key = ensureShipSshKeypair(dir).publicKey;
  const fake = new FakeTracker()
    .table(MODELS.issues, [ticket({ id: 't1', issue_id: 'ISSUE-1', status: 'accepted' })])
    .table(MODELS.comments, [])
    .table(MODELS.crew, o.crew ?? healthy())
    .table('m-ships', [{ id: 'ship-1', name: 'Test Ship', ssh_public_key: key, ...o.shipRow }])
    .table('m-repos', o.repos ?? [{ id: 'r1', name: 'app' }])
    .table('m-locks', [])
    .table('agents', AGENTS)
    .schema('agents', []);
  fake.me = { id: 'u-1', email: 'op@example.test' };
  await fake.start();
  servers.push(fake);
  const resolved = {
    workspaceId: 'ws', models: { ...MODELS }, seats: { ...SEATS }, operator: OPERATOR, holds: [],
    shipsModelId: 'm-ships', reposModelId: 'm-repos', repoNames: { r1: 'app' }, releaseSeat: 'row-release', ...o.resolved,
  } as ResolvedIds;
  const route = {
    route: 'ws/proj', enabled: true, dir, repos: {}, baseUrl: fake.baseUrl, apiKey: 'sk', hooks: {}, labels: {},
    release: {}, repoOverrides: {}, branch: {}, resolved,
  } as unknown as Route;
  const path = resolvedPathFor(dir, route.route);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(resolved));
  const ship = { name: 'Test Ship', platform: 'darwin', agent: { bin: 'claude' }, stateDir: dir, logFile: join(dir, 'crew.log'), userAgent: 'u' } as unknown as Ship;
  const state = new State(dir);
  const emit = () => new Emitter({ route: route.route, eventFile: eventFileFor(dir), logFile: ship.logFile, console: () => {} });
  const events = (): Array<{ repaired: string }> => !existsSync(eventFileFor(dir)) ? [] : readFileSync(eventFileFor(dir), 'utf8').trim().split('\n')
    .map((l) => (JSON.parse(l) as { data?: { event?: string; repaired: string } }).data)
    .filter((d): d is { event: string; repaired: string } => d?.event === 'self_repair');
  return {
    dir, fake, route, ship, state, emit, events, key,
    cycle: (extra: { dryRun?: boolean } = {}) => decideCycle({ route, ship, state, emit: emit(), ...extra }),
    items: () => openShipAttention(state).filter((i) => i.kind === 'self_repair_failed'),
    stored: () => JSON.parse(readFileSync(path, 'utf8')) as ResolvedIds,
    patches: (model: string) => fake.writes.filter((w) => w.method === 'PATCH' && w.model === model),
    path,
  };
}

/** The repair is made by the next cycle, once, with no item, and the cycle still picks the ticket. */
async function repairsOnce(r: Awaited<ReturnType<typeof rig>>, what: RegExp) {
  const decision = await r.cycle();
  assert.deepEqual(r.events().map((e) => e.repaired).length, 1, JSON.stringify(r.events()));
  assert.match(r.events()[0]!.repaired, what);
  assert.deepEqual(r.items(), []);
  assert.deepEqual(decision.selection.pending, ['dev']);
  await r.cycle();
  assert.equal(r.events().length, 1, 'nothing left to repair');
  assert.match(recentRepairs(r.state)[0]!.what, what);
}

test('a healthy ship repairs nothing and writes nothing to its rows', async () => {
  const r = await rig();
  await r.cycle();
  assert.deepEqual(r.events(), []);
  assert.deepEqual(r.items(), []);
  assert.deepEqual([...r.patches(MODELS.crew), ...r.patches('m-ships')], []);
});

const unlinkedSeat = () => healthy().map((c) => (c.id === SEATS.dev ? { ...c, agent_id: null } : c));

test('a seat not linked to its agent is linked', async () => {
  const r = await rig({ crew: unlinkedSeat() });
  await repairsOnce(r, /dev seat/);
  assert.equal(r.fake.row(MODELS.crew, SEATS.dev)!.agent_id, 'a-dev');
});

test('a release seat the Crew table has and the route lacks is stored', async () => {
  const r = await rig({ resolved: { releaseSeat: undefined, holds: [{ id: 'row-release', role: 'Release agent' }] } });
  await repairsOnce(r, /release seat/);
  assert.equal(r.stored().releaseSeat, 'row-release');
  assert.deepEqual(r.stored().holds, []);
  assert.equal(r.route.resolved!.releaseSeat, 'row-release');
});

const pairRow = (id = 'row-pair'): Row => ({ id, name: 'Pair agent', ship_id: 'ship-1', agent_id: 'a-pair', user_id: null });

test('a Pair seat the Crew table has and the route lacks is stored', async () => {
  const r = await rig({ crew: [...healthy(), pairRow()], resolved: { holds: [{ id: 'row-pair', role: '' }] } });
  await repairsOnce(r, /Pair seat/);
  assert.equal(r.stored().seats.pair, 'row-pair');
  assert.deepEqual(r.stored().holds, []);
  assert.equal(r.route.resolved!.seats.pair, 'row-pair');
  assert.deepEqual(r.patches(MODELS.crew), []);
});

test('several Pair rows of this ship are a person’s choice', async () => {
  const r = await rig({ crew: [...healthy(), pairRow(), pairRow('row-pair-2')] });
  await r.cycle();
  await r.cycle();
  assert.deepEqual(r.items().map((i) => [i.remedy.action, i.remedy.role]), [['pick_seat', 'pair']]);
  assert.equal(r.stored().seats.pair, undefined);
});

test('no Pair row of this ship stays silent and creates none', async () => {
  const r = await rig({ crew: [...healthy(), { ...pairRow(), ship_id: 'ship-2' }] });
  await r.cycle();
  assert.deepEqual(openShipAttention(r.state), []);
  assert.deepEqual(r.events(), []);
  assert.equal(r.stored().seats.pair, undefined);
  assert.deepEqual(r.fake.writes.filter((w) => w.model === MODELS.crew), []);
});

test('a cycle that stores the Pair seat clears the item `periscope up` left', async () => {
  const r = await rig({ crew: [...healthy(), pairRow()] });
  await leftByConnect(r.state, r.route.route, ['seat:pair']);
  await r.cycle();
  assert.deepEqual(connectSteps(r.state), []);
});

const unlinkedOperator = () => healthy().map((c) => (c.id === OPERATOR ? { ...c, user_id: null } : c));

test('an operator row that is not linked is linked', async () => {
  const r = await rig({ crew: unlinkedOperator() });
  await repairsOnce(r, /operator/);
  assert.equal(r.fake.row(MODELS.crew, OPERATOR)!.user_id, 'u-1');
});

test('a ship key missing from the Ships row is written', async () => {
  const r = await rig({ shipRow: { ssh_public_key: null } });
  await repairsOnce(r, /Ships row/);
  assert.equal(r.fake.row('m-ships', 'ship-1')!.ssh_public_key, r.key);
});

test('an out-of-date repository list is rewritten', async () => {
  const r = await rig({ repos: [{ id: 'r2', name: 'site', remote: 'o/site' }] });
  await repairsOnce(r, /repositories/);
  assert.deepEqual(r.stored().repoNames, { r2: 'site' });
  assert.deepEqual(r.stored().repoRemotes, { r2: 'o/site' });
});

for (const [name, setup, model, remedy] of [
  ['seat link', { crew: unlinkedSeat() }, MODELS.crew, 'needs_admin'],
  ['operator link', { crew: unlinkedOperator() }, MODELS.crew, 'needs_admin'],
  ['ship key', { shipRow: { ssh_public_key: null } }, 'm-ships', 'needs_admin'],
] as const) {
  test(`a refused ${name} is tried once, raised, and tried again only after a connect`, async () => {
    const r = await rig(setup);
    r.fake.refuse(model, 'PATCH');
    await r.cycle();
    assert.equal(r.items()[0]?.remedy.action, remedy);
    assert.deepEqual(r.events(), []);
    r.fake.allow(model, 'PATCH');
    await r.cycle();
    await r.cycle();
    assert.deepEqual(r.patches(model), [], 'no further attempt');
    assert.equal(r.items().length, 1);
    clearSelfRepairs(r.state, r.route.route);
    assert.deepEqual(r.items(), []);
    await r.cycle();
    assert.equal(r.patches(model).length, 1);
  });
}

for (const [name, setup] of [
  ['release seat', { resolved: { releaseSeat: undefined } }],
  ['repository list', { repos: [{ id: 'r2', name: 'site' }] }],
] as Array<[string, Parameters<typeof rig>[0]]>) {
  test(`a ${name} that cannot be written is tried once and raised as reconnect`, async () => {
    const r = await rig(setup);
    const good = readFileSync(r.path, 'utf8');
    writeFileSync(r.path, 'not json');
    await r.cycle();
    assert.equal(r.items()[0]?.remedy.action, 'reconnect');
    writeFileSync(r.path, good);
    await r.cycle();
    assert.deepEqual(r.events(), [], 'no further attempt');
    assert.equal(r.items().length, 1);
  });
}

test('a tracker that cannot be reached is not an attempt', async () => {
  const r = await rig({ shipRow: { ssh_public_key: null } });
  const real = globalThis.fetch;
  globalThis.fetch = ((url: string, init?: RequestInit) => (init?.method === 'PATCH' ? Promise.reject(new TypeError('fetch failed')) : real(url, init))) as typeof fetch;
  try { await r.cycle(); } finally { globalThis.fetch = real; }
  assert.deepEqual(r.items(), []);
  await r.cycle();
  assert.equal(r.events().length, 1);
});

const declared: InterfaceState = {
  kind: 'declared', version: { major: 1, minor: 0 }, accepted: true, conforms: true, unmet: [],
  mapping: { tables: {}, fields: {}, values: {} },
} as unknown as InterfaceState;

test('a stored mapping that no longer matches is re-resolved', async () => {
  const r = await rig({ resolved: { projectId: 'p', trackerInterface: { declared: true, version: '1.0', mappingKey: 'old' } } });
  const o = { route: r.route, ship: r.ship, state: r.state, emit: r.emit() };
  // The same call the cycle makes: the read that repairs must not leave this check judging the old mapping.
  const stop = await checkTrackerInterface(o, { read: async () => { await repairInterfaceMapping(o, declared, async () => []); return declared; } });
  assert.equal(stop, null, 'work proceeds in the same cycle');
  assert.deepEqual(openShipAttention(r.state), []);
  await repairInterfaceMapping(o, declared, async () => []);
  assert.equal(r.stored().trackerInterface!.mappingKey, mappingKey((declared as Extract<InterfaceState, { kind: 'declared' }>).mapping));
  assert.equal(r.events().length, 1);
});

test('a mapping that cannot be re-resolved is tried once', async () => {
  const r = await rig({ resolved: { projectId: 'p', trackerInterface: { declared: true, version: '1.0', mappingKey: 'old' } } });
  const o = { route: r.route, ship: r.ship, state: r.state, emit: r.emit() };
  let reads = 0;
  const refuse = async () => { reads++; throw Object.assign(new Error('403'), { status: 403 }); };
  await repairInterfaceMapping(o, declared, refuse);
  await repairInterfaceMapping(o, declared, refuse);
  assert.equal(reads, 1);
  assert.deepEqual(r.events(), []);
  assert.equal(r.route.resolved!.trackerInterface!.mappingKey, 'old');
  await checkTrackerInterface(o, { read: async () => declared });
  assert.deepEqual(openShipAttention(r.state).map((i) => [i.kind, i.remedy.action]), [['tracker_interface', 'reconnect']]);
});

test('two candidate seats are never resolved for the operator', async () => {
  const cases: Array<[Row[], Partial<ResolvedIds>]> = [
    [[...unlinkedSeat(), { id: 'other', name: 'x', ship_id: 'ship-1', agent_id: 'a-dev', user_id: null }], {}],
    [[...healthy(), { id: 'other', name: 'x', ship_id: 'ship-1', agent_id: 'a-release', user_id: null }], { releaseSeat: undefined }],
    [[...unlinkedOperator(), { id: 'other', name: 'x', ship_id: null, agent_id: null, user_id: 'u-1' }], {}],
  ];
  for (const [crew, resolved] of cases) {
    const r = await rig({ crew, resolved });
    await r.cycle();
    await r.cycle();
    assert.equal(r.items()[0]?.remedy.action, 'pick_seat');
    assert.equal(r.items().length, 1);
    assert.deepEqual(r.patches(MODELS.crew), []);
    assert.deepEqual(r.events(), []);
    assert.equal(r.stored().releaseSeat, 'releaseSeat' in resolved ? undefined : 'row-release');
  }
});

test('a dry run repairs nothing', async () => {
  const r = await rig({ crew: unlinkedSeat(), shipRow: { ssh_public_key: null }, repos: [{ id: 'r2', name: 'site' }] });
  await r.cycle({ dryRun: true });
  assert.deepEqual(r.events(), []);
  assert.deepEqual([...r.patches(MODELS.crew), ...r.patches('m-ships')], []);
  assert.deepEqual(r.stored().repoNames, { r1: 'app' });
});

test('repairs are kept for seven days, newest first', async () => {
  const r = await rig();
  const day = 24 * 60 * 60 * 1000;
  const now = Date.now();
  for (const [age, what] of [[8, 'old'], [6, 'six days'], [0, 'today']] as const) {
    recordRepair({ state: r.state, emit: r.emit() }, { route: 'ws/proj', what, cause: 'c' }, now - age * day);
  }
  assert.deepEqual(recentRepairs(r.state, now).map((x) => x.what), ['today', 'six days']);
  assert.deepEqual(recentRepairs(r.state, now + 2 * day).map((x) => x.what), ['today']);
  const config = join(r.dir, 'crew.yaml');
  writeFileSync(config, `ship:\n  name: Test Ship\n  agent: { bin: /bin/echo }\n  stateDir: ${r.dir}\n  logFile: ${r.ship.logFile}\nroutes:\n  - route: ws/proj\n    enabled: true\n    dir: ${r.dir}\n    baseUrl: ${r.fake.baseUrl}\n    apiKey: sk\n`);
  const { stdout } = await promisify(execFile)(process.execPath, [CREW, 'status', '--json', '--no-tracker'], { env: { ...process.env, ...CREW_ENV, CREW_CONFIG: config, HOME: r.dir } });
  const doc = JSON.parse(stdout) as { ship: { repairs: Array<{ what: string }> } };
  assert.deepEqual(doc.ship.repairs.map((x) => x.what), ['today', 'six days']);
});

test('two ships creating one release lock row at once leave one row', async () => {
  const r = await rig({ resolved: { locksModelId: 'm-locks' } });
  const claim = (who: string) => new Tracker(r.route, r.ship).acquireBoardLock('ws/proj/app', who, 60_000);
  const got = await Promise.all([claim('ship-a'), claim('ship-b')]);
  assert.equal(r.fake.tables.get('m-locks')!.length, 1);
  for (const g of got) if (g.ok) await g.release();
});

test('two ships repairing one Ships row at once leave one consistent row', async () => {
  const r = await rig({ shipRow: { ssh_public_key: null, machine_id: null } });
  const otherDir = mkdtempSync(join(tmpdir(), 'crew-repair-b-'));
  dirs.push(otherDir);
  const other = { ...r.ship, stateDir: otherDir };
  ensureMachineId(r.dir, { read: () => 'machine-a' });
  ensureMachineId(otherDir, { read: () => 'machine-b' });
  await Promise.all([r.cycle(), decideCycle({ route: { ...r.route, resolved: { ...r.route.resolved! } }, ship: other, state: new State(otherDir), emit: r.emit() })]);
  const row = r.fake.row('m-ships', 'ship-1')!;
  const writers = r.patches('m-ships').filter((w) => 'ssh_public_key' in w.body);
  assert.ok(writers.length >= 1);
  // Key and machine id are one write, so the row is wholly one ship's.
  assert.ok(writers.some((w) => w.body.ssh_public_key === row.ssh_public_key && w.body.machine_id === row.machine_id));
  const before = r.patches('m-ships').length;
  await r.cycle();
  await decideCycle({ route: r.route, ship: other, state: new State(otherDir), emit: r.emit() });
  assert.equal(r.patches('m-ships').length, before, 'the ship that lost does not take the row back');
});

// CREW-4039: a cycle clears the steps connect could not complete once they are visibly in place.
async function leftByConnect(state: State, route: string, names: string[]) {
  const steps = new ConnectSteps(state, () => {});
  steps.name(route);
  for (const step of names) steps.fail({ step, message: step, action: 'needs_admin' });
  steps.flush();
}
const connectSteps = (state: State) => openShipAttention(state).filter((i) => i.kind === 'connect_incomplete').map((i) => i.key.split(':').slice(2).join(':')).sort();

test('a cycle clears the connect steps it can see are in place', async () => {
  const r = await rig();
  await leftByConnect(r.state, r.route.route, ['ships_row', 'ssh_key', 'seat:qa', 'release_seat', 'operator_row', 'operator_link', 'ship_owner']);
  await r.cycle();
  assert.deepEqual(connectSteps(r.state), ['ship_owner'], 'a step the cycle cannot see stays for the next connect');
});

test('a connect step the cycle cannot repair is left as one item, not two', async () => {
  const crew = healthy().map((c) => (c.id === OPERATOR ? { ...c, user_id: null } : c));
  const r = await rig({ crew });
  r.fake.refuse(MODELS.crew, 'PATCH');
  await leftByConnect(r.state, r.route.route, ['operator_link']);
  await r.cycle();
  assert.deepEqual(connectSteps(r.state), []);
  assert.equal(r.items().length, 1);
});

test('a cycle does not take another key, or a row that merely exists, as the step done', async () => {
  const r = await rig({ shipRow: { ssh_public_key: 'ssh-ed25519 AAAAold' } });
  r.fake.refuse('m-ships', 'PATCH');
  await leftByConnect(r.state, r.route.route, ['ssh_key', 'ships_row_update']);
  await r.cycle();
  assert.deepEqual(connectSteps(r.state), ['ships_row_update', 'ssh_key']);
});

// CREW-4494: doctor's release seat line follows the rule the cycle repairs by.
async function doctorReleaseLine(r: Awaited<ReturnType<typeof rig>>): Promise<string> {
  const config = join(r.dir, 'crew.yaml');
  writeFileSync(config, `ship:\n  name: Test Ship\n  agent: { bin: /bin/echo }\n  stateDir: ${r.dir}\n  logFile: ${r.ship.logFile}\nroutes:\n  - route: ws/proj\n    enabled: true\n    dir: ${r.dir}\n    baseUrl: ${r.fake.baseUrl}\n    apiKey: sk\n`);
  // The project's model listing: doctor compares the snapshot with the workspace only when it can be read.
  r.fake.table('', []);
  const run = promisify(execFile)(process.execPath, [CREW, 'doctor', '--verbose'], { env: { ...process.env, ...CREW_ENV, CREW_CONFIG: config, HOME: r.dir } });
  // Doctor exits non-zero for this bare rig's other findings; only the one line matters.
  const { stdout } = await run.catch((e: { stdout: string }) => e);
  return stdout.split('\n').find((l) => l.startsWith('release seat:')) ?? stdout;
}

const releaseRow = (o: Partial<Row>): Row => ({ id: 'row-release', name: 'Release agent', ship_id: 'ship-1', agent_id: null, user_id: null, ...o });
const withRelease = (...rows: Row[]) => [...healthy().filter((c) => c.id !== 'row-release'), ...rows];

for (const [name, rows, shipRow, line] of [
  ['an unlinked row named Release', [releaseRow({ name: 'Release' })], {}, /none — .*named "Release agent"/],
  ['a person’s row named Release agent', [releaseRow({ user_id: 'u-2' })], {}, /none — /],
  ['a row on a Ships row another machine claims', [releaseRow({})], { machine_id: 'someone-else' }, /none — /],
  ['the row connect creates', [releaseRow({})], {}, /stores it on its next cycle/],
  ['a row linked to the release agent', [releaseRow({ name: 'Releases', agent_id: 'a-release' })], {}, /stores it on its next cycle/],
  ['two candidate rows', [releaseRow({}), releaseRow({ id: 'row-release-2' })], {}, /2 Crew rows .*choose/],
] as Array<[string, Row[], Partial<Row>, RegExp]>) {
  test(`doctor's release seat line for ${name} matches what the cycle does`, async () => {
    const r = await rig({ crew: withRelease(...rows), shipRow, resolved: { releaseSeat: undefined, projectId: 'p' } });
    const printed = await doctorReleaseLine(r);
    assert.match(printed, line);
    await r.cycle();
    assert.equal(!!r.stored().releaseSeat, /next cycle/.test(printed), printed);
    assert.equal(r.items().some((i) => i.remedy.action === 'pick_seat'), /choose/.test(printed), printed);
  });
}
