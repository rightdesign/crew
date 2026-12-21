/** CREW-5005: in a hybrid project a seat assignment names a ship, through to the pull request. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DEFAULT_CONTRACT } from '../src/contract.ts';
import { builderShipId, buildOwnership, seatPins } from '../src/seat-owner.ts';
import { resolveTopCandidate, type ClaimableTracker } from '../src/claim.ts';
import { rankedCandidates, roleHasWork, withHoldCheck, type SelectionInput } from '../src/select.ts';
import { SHIP_DEAD_AFTER_CYCLES } from '../src/ship-affinity.ts';
import type { RunnerEvent, ShipRow, Ticket } from '../src/tracker.ts';
import { FakeTracker, MODELS, SEATS, OPERATOR, crewRows, ticket, type Row } from './helpers/fake-tracker.ts';
import { CREW, CREW_ENV } from './helpers/crew-bin.ts';

const NOW = Date.parse('2026-12-21T16:30:00.000Z');
const seen = (ago: number, now = NOW) => new Date(now - ago).toISOString();
const DEAD_MS = (SHIP_DEAD_AFTER_CYCLES * 120 + 60) * 1000;
const ships = (aDead = false): ShipRow[] => [
  { id: 'ship-A', name: 'A', last_seen: seen(aDead ? DEAD_MS : 1000) },
  { id: 'ship-B', name: 'B', last_seen: seen(1000) },
];
const T = (o: Partial<Ticket> = {}): Ticket =>
  ({ id: 't', issue_id: 'ISSUE-1', status: 'fixed', project_id: 'ph', updated_at: '2026-12-21T16:00:00.000Z', ...o }) as Ticket;

/** Ship B's view: the Crew table holds both ships' seats. */
const CREW_TABLE = [
  { id: 'dev-A', agent_id: 'agent-dev', ship_id: 'ship-A' },
  { id: 'qa-A', agent_id: 'agent-qa', ship_id: 'ship-A' },
  { id: 'dev-B', agent_id: 'agent-dev', ship_id: 'ship-B' },
  { id: 'qa-B', agent_id: 'agent-qa', ship_id: 'ship-B' },
];
const SEATS_B = { dev: 'dev-B', qa: 'qa-B' };

/** Ship B's selection input, with A's seats listed as holds the way `connect` records them. */
function asB(tickets: Ticket[], aDead = false): SelectionInput {
  const rows = ships(aDead);
  const pins = seatPins({ crewRows: CREW_TABLE, ships: rows, myShipId: 'ship-B', seats: SEATS_B, now: NOW });
  return {
    tickets, comments: [], watermark: '2026-01-01T00:00:00Z', blocked: new Set(),
    holds: new Set(['dev-A', 'qa-A']), seats: SEATS_B,
    ships: { myShipId: 'ship-B', rows, now: NOW },
    workModes: {
      modes: new Map([['ph', 'hybrid'], ['pa', 'automatic']] as const),
      agentAssignees: new Set(['dev-B', 'qa-B', ...pins.orphanedQaSeats]),
      seatPins: pins,
    },
  };
}

test('a fixed or qa hybrid ticket on another living ship\'s QA seat is not this ship\'s', () => {
  for (const status of ['fixed', 'qa']) {
    const i = asB([T({ status, assignee_id: 'qa-A' })]);
    // Also when the seat was added after `connect`, so it is not listed as a hold.
    i.holds = new Set();
    i.workModes!.agentAssignees.add('qa-A');
    assert.equal(roleHasWork('qa', i).hasWork, false, status);
  }
});

test('a ticket on a living ship\'s dev seat is not built by another ship', () => {
  const i = asB([T({ status: 'accepted', assignee_id: 'dev-A' })]);
  i.holds = new Set();
  i.workModes!.agentAssignees.add('dev-A');
  assert.equal(roleHasWork('dev', i).hasWork, false);
});

test('with the owning ship dead its QA seat\'s ticket is taken, assigned here, and reported as a takeover', async () => {
  const i = asB([T({ assignee_id: 'qa-A' })], true);
  const candidates = rankedCandidates('qa', i);
  assert.deepEqual(candidates.map((t) => t.id), ['t']);
  for (const status of ['fixed', 'qa']) {
    const patches: Record<string, unknown>[] = [];
    const tracker: ClaimableTracker = {
      updateTicket: async (_id, patch, expected) => {
        if (!expected) throw new Error('the claim write must be conditional');
        patches.push(patch);
        return { ...candidates[0]!, ...patch } as Ticket;
      },
    };
    const res = await resolveTopCandidate(
      tracker, [{ ...candidates[0]!, status }], 'qa-B', 'fixed', 'qa', undefined,
      withHoldCheck({ column: 'held_by_ship_id', shipId: 'ship-B' }, i),
    );
    assert.equal(res.tookOverFrom, 'ship-A', status);
    assert.equal(patches[0]!.assignee_id, 'qa-B', status);
  }
});

test('an automatic project is never pinned to a seat\'s ship', () => {
  const i = asB([T({ project_id: 'pa', assignee_id: null })]);
  assert.equal(roleHasWork('qa', i).hasWork, true);
  // A seat left on an automatic ticket keeps today's rule: it is a hold, dead ship or not.
  assert.equal(roleHasWork('qa', asB([T({ project_id: 'pa', assignee_id: 'qa-A' })], true)).hasWork, false);
});

const ev = (type: string, ship: string, s: number, extra: Record<string, unknown> = {}): RunnerEvent =>
  ({ record_id: 't', event_type: type, occurred_at: seen(100_000 - s * 1000), metadata: { ship_id: ship, ...extra } }) as RunnerEvent;

test('the builder is the newest push\'s ship, moved on only by a takeover from that ship', () => {
  assert.equal(builderShipId([]), null);
  assert.equal(builderShipId([ev('pushed', 'ship-A', 1), ev('pushed', 'ship-B', 2)]), 'ship-B');
  assert.equal(builderShipId([ev('taken_over', 'ship-B', 2, { from: 'ship-A' }), ev('pushed', 'ship-A', 1)]), 'ship-B');
  assert.equal(builderShipId([ev('pushed', 'ship-A', 1), ev('taken_over', 'ship-B', 2, { from: 'ship-C' })]), 'ship-A');
});

test('ownership: a living builder keeps the ticket, a dead one is taken over, an unreadable log waits', async () => {
  const read = async () => [ev('pushed', 'ship-A', 1)];
  const args = { tickets: [T({ status: 'verified' })], myShipId: 'ship-B', now: NOW };
  assert.deepEqual([...(await buildOwnership({ ...args, ships: ships(), events: read })).elsewhere], ['t']);
  const gone = await buildOwnership({ ...args, ships: ships(true), events: read });
  assert.equal(gone.elsewhere.size, 0);
  assert.equal(gone.takeover.get('t'), 'ship-A');
  assert.equal((await buildOwnership({ ...args, ships: ships(), myShipId: 'ship-A', events: read })).elsewhere.size, 0);
  const failed = await buildOwnership({ ...args, ships: ships(), events: async () => { throw new Error('502'); } });
  assert.deepEqual([...failed.elsewhere], ['t']);
  // No Ships rows to judge by: nothing reads as dead.
  assert.deepEqual([...(await buildOwnership({ ...args, ships: [], events: read })).elsewhere], ['t']);
});

// The release hand-off, end to end: two ships, one origin, one board.
const run = promisify(execFile);
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();

const YAML = (marker: string) => `version: 1
hooks:
  test: exit 0
  pr: touch ${marker} && echo https://example.test/pr/1
release:
  mode: external
  tag: false
  changelog: false
branch:
  push: "crew/{key}"
`;

/** One ship with its own checkout of `origin`, holding the built `issue-7` branch. */
function ship(t: FakeTracker, name: 'A' | 'B', origin: string) {
  const home = mkdtempSync(join(tmpdir(), `crew-seat-${name}-`));
  const repo = join(home, 'project');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@t'); git(repo, 'config', 'user.name', 'T');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'fetch', '-q', 'origin');
  git(repo, 'reset', '-q', '--hard', 'origin/main');
  git(repo, 'branch', 'issue-7', 'origin/issue-7');
  writeFileSync(join(home, '.env'), 'KEY=test-key\n');
  const marker = join(home, 'pr-ran');
  writeFileSync(join(repo, '.crew.yaml'), YAML(marker));
  git(repo, 'add', '.crew.yaml'); git(repo, 'commit', '-qm', 'config'); git(repo, 'push', '-qf', 'origin', 'main');
  const cfgPath = join(home, 'crew.yaml');
  writeFileSync(cfgPath, `ship:
  name: ${name}
  agent: { bin: /bin/echo }
  stateDir: state
  logFile: ${join(home, 'crew.log')}
routes:
  - route: test/proj
    enabled: true
    dir: ${repo}
    worktreePrefix: proj-issue-
    baseUrl: ${t.baseUrl}
    apiKeyFile: ${join(home, '.env')}
    apiKeyVar: KEY
    resolved:
      workspaceId: ws-1
      models: { issues: ${MODELS.issues}, comments: ${MODELS.comments}, crew: ${MODELS.crew} }
      areaModelId: m-projects
      shipsModelId: m-ships
      seats: { dev: ${SEATS.dev}, qa: ${SEATS.qa} }
      operator: ${OPERATOR}
`);
  const crew = async (command: string) => {
      const env: NodeJS.ProcessEnv = { ...process.env, ...CREW_ENV, CREW_CONFIG: cfgPath };
      delete env.CREW_LANE_ROLE; // the lane guard refuses state-writing commands from an agent session; this config is a throwaway
      const { stdout, stderr } = await run(process.execPath, [CREW, command, 'test/proj'], { env, timeout: 60_000 });
      return `${stdout}${stderr}`;
  };
  return {
    marker,
    release: () => crew('release'),
    poll: () => crew('poll'),
    qaDigest: () => join(home, 'state', 'digest-test-proj-qa.md'),
  };
}

async function board(aLastSeen: string, issue: Partial<Row> = {}) {
  const origin = mkdtempSync(join(tmpdir(), 'crew-seat-origin-'));
  git(origin, 'init', '-q', '--bare', '-b', 'main');
  const seed = mkdtempSync(join(tmpdir(), 'crew-seat-seed-'));
  git(seed, 'init', '-q', '-b', 'main');
  git(seed, 'config', 'user.email', 't@t'); git(seed, 'config', 'user.name', 'T');
  writeFileSync(join(seed, 'README.md'), 'x'); git(seed, 'add', '.'); git(seed, 'commit', '-qm', 'base');
  git(seed, 'remote', 'add', 'origin', origin); git(seed, 'push', '-q', 'origin', 'main');
  git(seed, 'checkout', '-qb', 'issue-7');
  writeFileSync(join(seed, 'f.txt'), 'x'); git(seed, 'add', '.'); git(seed, 'commit', '-qm', 'built it (ISSUE-7)');
  git(seed, 'push', '-q', 'origin', 'issue-7');
  const shipRows: Row[] = [
    { id: 'ship-A', name: 'A', last_seen: aLastSeen },
    { id: 'ship-B', name: 'B', last_seen: new Date().toISOString() },
  ];
  const t = await new FakeTracker()
    .table(MODELS.crew, [
      // Both ships' seats of one role share an Agents row; ship A's are holds on B, as `connect` records them.
      ...crewRows().map((r) => (r.id === SEATS.qa ? { ...r, agent_id: 'agent-qa', ship_id: 'ship-B' } : r)),
      { id: 'qa-on-A', name: 'QA agent (A)', agent_id: 'agent-qa', ship_id: 'ship-A' },
    ])
    .table(MODELS.comments, [])
    .table('m-ships', shipRows)
    .table('m-projects', [{ id: 'ph', name: 'Proj', work_mode: 'hybrid' }])
    .table(MODELS.issues, [ticket({ id: 'i7', issue_id: 'ISSUE-7', status: 'verified', project_id: 'ph', assignee_id: OPERATOR, ...issue })])
    .start();
  t.events.push({ model: MODELS.issues, recordId: 'i7', body: { type: 'pushed', message: 'pushed abc1234 to origin/issue-7', metadata: { ship_id: 'ship-A' } } });
  return { t, origin };
}

test('only the ship that built a verified hybrid ticket pushes it and opens the pull request', async () => {
  const { t, origin } = await board(new Date().toISOString());
  try {
    const a = ship(t, 'A', origin);
    const b = ship(t, 'B', origin);
    await b.release();
    assert.equal(existsSync(b.marker), false, 'ship B must not open the pull request');
    assert.equal(t.row(MODELS.issues, 'i7')?.status, 'verified');
    const out = await a.release();
    assert.equal(existsSync(a.marker), true, out);
    assert.equal(t.row(MODELS.issues, 'i7')?.status, 'reviewing');
    await b.release();
    assert.equal(existsSync(b.marker), false);
    assert.ok(!t.events.some((e) => e.body.type === 'taken_over'));
  } finally {
    await t.stop();
  }
});

test('with the builder dead another ship opens the pull request and records that it took over', async () => {
  const { t, origin } = await board(new Date(Date.now() - DEAD_MS).toISOString());
  try {
    const b = ship(t, 'B', origin);
    const out = await b.release();
    assert.equal(existsSync(b.marker), true, out);
    assert.equal(t.row(MODELS.issues, 'i7')?.status, 'reviewing');
    const took = t.events.find((e) => e.body.type === 'taken_over');
    assert.equal((took?.body.metadata as Record<string, unknown> | undefined)?.from, 'ship-A');
  } finally {
    await t.stop();
  }
});

test('another ship\'s poll leaves a fixed hybrid ticket on a living ship\'s QA seat, and takes it once that ship is dead', async () => {
  for (const [dead, offered] of [[false, false], [true, true]] as const) {
    const { t, origin } = await board(new Date(Date.now() - (dead ? DEAD_MS : 0)).toISOString(), { status: 'fixed', assignee_id: 'qa-on-A' });
    try {
      const b = ship(t, 'B', origin);
      await b.poll();
      const listed = existsSync(b.qaDigest()) && readFileSync(b.qaDigest(), 'utf8').includes('ISSUE-7');
      assert.equal(listed, offered, `owner dead: ${dead}`);
    } finally {
      await t.stop();
    }
  }
});
