import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';

/**
 * ASYNC on purpose. The fake tracker runs in THIS process, so a synchronous
 * child would block the event loop and the server could never answer it —
 * the crew would hang waiting for a reply this process could not send.
 */
const run = promisify(execFile);
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { FakeTracker, MODELS, SEATS, OPERATOR, crewRows, ticket } from './helpers/fake-tracker.ts';

import { CREW, CREW_ENV } from './helpers/crew-bin.ts';

/** A whole ship: config, state dir, a git checkout, pointed at the fake. */
function ship(tracker: FakeTracker, over: Record<string, string> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'crew-it-'));
  const repo = join(home, 'project');
  mkdirSync(repo);
  const g = (...a: string[]) => execFileSync('git', a, { cwd: repo, stdio: 'pipe' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t'); g('config', 'user.name', 'T');
  writeFileSync(join(repo, 'README.md'), 'x'); g('add', '.'); g('commit', '-qm', 'base');
  writeFileSync(join(home, '.env'), 'KEY=test-key\n');

  const cfg = `ship:
  name: Test Ship
  agent: { bin: /bin/echo }
  stateDir: state
  logFile: ${join(home, 'crew.log')}
routes:
  - route: test/proj
    enabled: true
    dir: ${repo}
    worktreePrefix: proj-issue-
    baseUrl: ${tracker.baseUrl}
    apiKeyFile: ${join(home, '.env')}
    apiKeyVar: KEY
${over.extra ?? ''}    resolved:
      workspaceId: ws-1
      models: { issues: ${MODELS.issues}, comments: ${MODELS.comments}, crew: ${MODELS.crew} }
      seats: { dev: ${SEATS.dev}, design: ${SEATS.design}, qa: ${SEATS.qa} }
      operator: ${OPERATOR}
${over.resolvedExtra ?? ''}`;
  const cfgPath = join(home, 'crew.yaml');
  writeFileSync(cfgPath, cfg);
  return {
    home, repo, cfgPath,
    run: async (...args: string[]) => {
      const { stdout, stderr } = await run(process.execPath, [CREW, ...args], {
        env: { ...process.env, ...CREW_ENV, CREW_CONFIG: cfgPath },
        timeout: 30_000,
      });
      return `${stdout}${stderr}`;
    },
  };
}

test('a real cycle PARKS a blocked ticket in the tracker, not just in the log', async () => {
  // The bug this exists for: planSweep was computed, logged, and never
  // applied. Every unit test passed; the tracker stayed wrong.
  const t = await new FakeTracker()
    .table(MODELS.crew, crewRows())
    .table(MODELS.comments, [])
    .table(MODELS.issues, [
      ticket({ id: 'i1', issue_id: 'ISSUE-1', status: 'accepted', blocked_by: ['i2'] }),
      ticket({ id: 'i2', issue_id: 'ISSUE-2', status: 'in_progress' }),
    ])
    .start();
  try {
    const s = ship(t);
    await s.run('poll', 'test/proj');
    assert.equal(t.row(MODELS.issues, 'i1')?.status, 'blocked', 'the blocked ticket must actually be parked');
    assert.ok(t.writes.some((w) => w.method === 'PATCH' && w.id === 'i1' && w.body.status === 'blocked'));
    // and it explains itself
    // and goes to the event log, not Comments (CREW-1574)
    assert.ok(t.events.some((e) => e.recordId === 'i1' && e.body.type === 'blocked_sweep'
      && String(e.body.message).includes('Parked as **Blocked**')));
    assert.equal(t.writes.some((w) => w.method === 'POST' && w.model === MODELS.comments), false);
  } finally { await t.stop(); }
});

test('a real cycle RESTORES one whose blockers resolved', async () => {
  const t = await new FakeTracker()
    .table(MODELS.crew, crewRows())
    .table(MODELS.comments, [])
    .table(MODELS.issues, [
      ticket({ id: 'i1', issue_id: 'ISSUE-1', status: 'blocked', blocked_by: ['i2'] }),
      ticket({ id: 'i2', issue_id: 'ISSUE-2', status: 'verified' }),
    ])
    .start();
  try {
    await ship(t).run('poll', 'test/proj');
    assert.equal(t.row(MODELS.issues, 'i1')?.status, 'accepted');
  } finally { await t.stop(); }
});

test('a dry run writes NOTHING to the tracker', async () => {
  const t = await new FakeTracker()
    .table(MODELS.crew, crewRows())
    .table(MODELS.comments, [])
    .table(MODELS.issues, [
      ticket({ id: 'i1', issue_id: 'ISSUE-1', status: 'accepted', blocked_by: ['i2'] }),
      ticket({ id: 'i2', issue_id: 'ISSUE-2', status: 'in_progress' }),
    ])
    .start();
  try {
    const out = await ship(t).run('poll', 'test/proj', '--dry-run');
    assert.match(out + '', /[\s\S]*/);
    assert.equal(t.writes.length, 0, 'a dry run must not write');
    assert.equal(t.row(MODELS.issues, 'i1')?.status, 'accepted');
  } finally { await t.stop(); }
});

test('ISSUE-385: a ticket whose epic is in progress digests ahead of an identical one with no epic', async () => {
  const EPICS = 'm-epics';
  const t = await new FakeTracker()
    .table(MODELS.crew, crewRows())
    .table(MODELS.comments, [])
    .table(EPICS, [
      { id: 'e1', status: 'in_progress' },
      { id: 'e2', status: 'planned' },
    ])
    .table(MODELS.issues, [
      // Same severity, same priority, filed in numeric order — without the
      // epic tiebreaker ISSUE-1 would digest first (older wins ties).
      ticket({ id: 'i1', issue_id: 'ISSUE-1', status: 'accepted', severity: 's3' }),
      ticket({ id: 'i2', issue_id: 'ISSUE-2', status: 'accepted', severity: 's3', epic_id: 'e1' }),
    ])
    .start();
  try {
    const s = ship(t, { resolvedExtra: `      epicsModelId: ${EPICS}\n` });
    await s.run('poll', 'test/proj');
    const digest = readFileSync(join(s.home, 'state', 'digest-test-proj-dev.md'), 'utf8');
    const i1 = digest.indexOf('ISSUE-1');
    const i2 = digest.indexOf('ISSUE-2');
    assert.ok(i2 >= 0 && i1 >= 0 && i2 < i1, 'the in-progress-epic ticket must digest first');
  } finally { await t.stop(); }
});

test('the poll writes a digest and advances the watermark on disk', async () => {
  // Both were tested units that nothing called.
  const t = await new FakeTracker()
    .table(MODELS.crew, crewRows())
    .table(MODELS.comments, [{ id: 'c1', ticket_id: 'i1', team_member_id: OPERATOR, created_at: '2026-08-02T00:00:00.000Z' }])
    .table(MODELS.issues, [ticket({ id: 'i1', issue_id: 'ISSUE-1', status: 'accepted' })])
    .start();
  try {
    const s = ship(t);
    await s.run('poll', 'test/proj');
    const digest = join(s.home, 'state', 'digest-test-proj-dev.md');
    assert.ok(existsSync(digest), 'the digest must be written, or the agent refetches everything');
    assert.match(readFileSync(digest, 'utf8'), /ISSUE-1/);
    const wm = readFileSync(join(s.home, 'state', readdirSync(join(s.home, 'state')).find((f) => f.startsWith('.poll-watermark'))!), 'utf8').trim(); // per-route file (CREW-3100)
    assert.notEqual(wm, '1970-01-01T00:00:00.000Z', 'the watermark must advance, or every comment stays "new"');
  } finally { await t.stop(); }
});

test('a second run of the SAME role is skipped while the first holds it (ISSUE-381)', async () => {
  const t = await new FakeTracker()
    .table(MODELS.crew, crewRows()).table(MODELS.comments, [])
    .table(MODELS.issues, [ticket({ id: 'i1', issue_id: 'ISSUE-1', status: 'accepted' })])
    .start();
  try {
    const s = ship(t);
    mkdirSync(join(s.home, 'state'), { recursive: true });
    // The role this ticket resolves to (dev) is locked by a live pid — a
    // role-distinct lock, not the old single blanket 'crew' one.
    writeFileSync(join(s.home, 'state', '.crew-role-dev.lock'), `${process.pid}\n`);
    const out = await s.run('run', 'test/proj');
    assert.match(out, /dev skipped this cycle — dev is already running \(pid \d+\)/);
    // The rest of the cycle still runs — a locked role must not also block
    // the release phase, exactly as "no role to run" does not.
    assert.match(out, /nothing to release|nothing merged/);
  } finally { await t.stop(); }
});

test('two DIFFERENT roles may run at once, up to the configured limit (ISSUE-381)', async () => {
  const t = await new FakeTracker()
    .table(MODELS.crew, crewRows()).table(MODELS.comments, [])
    .table(MODELS.issues, [ticket({ id: 'i1', issue_id: 'ISSUE-1', status: 'accepted' })])
    .start();
  try {
    const s = ship(t);
    mkdirSync(join(s.home, 'state'), { recursive: true });
    // Every capacity slot is taken by some OTHER role's live session — the
    // ship is simply at capacity, distinct from a same-role collision.
    writeFileSync(join(s.home, 'state', '.crew-slot-1.lock'), `${process.pid}\n`);
    writeFileSync(join(s.home, 'state', '.crew-slot-2.lock'), `${process.pid}\n`);
    const out = await s.run('run', 'test/proj');
    assert.match(out, /dev skipped this cycle — at capacity — 2 agent\(s\) already running/);
  } finally { await t.stop(); }
});

test('a disabled route refuses to run but still reports', async () => {
  const t = await new FakeTracker()
    .table(MODELS.crew, crewRows()).table(MODELS.comments, [])
    .table(MODELS.issues, [ticket({ id: 'i1', issue_id: 'ISSUE-1', status: 'accepted' })])
    .start();
  try {
    const s = ship(t, {});
    const cfg = join(s.home, 'crew.yaml');
    writeFileSync(cfg, readFileSync(cfg, 'utf8').replace('enabled: true', 'enabled: false'));
    const out = await s.run('run', 'test/proj');
    assert.match(out, /not enabled/);
    assert.ok(!t.writes.some((w) => w.method === 'PATCH'), 'a disabled route must not write');
  } finally { await t.stop(); }
});

test('a cycle with NO agent work still runs the release phase', async () => {
  // The bug this pins: `run` returned at "nothing to run this cycle" before
  // reaching the release, so verified branches sat unmerged indefinitely —
  // and a cycle with no agent work is exactly when they are most likely to be
  // waiting.
  const t = await new FakeTracker()
    .table(MODELS.crew, crewRows()).table(MODELS.comments, [])
    // verified, but no branch exists, so the merge phase has nothing to do —
    // what matters is that the release phase RAN and said so.
    .table(MODELS.issues, [ticket({ id: 'i1', issue_id: 'ISSUE-1', status: 'verified' })])
    .start();
  try {
    const out = await ship(t).run('run', 'test/proj');
    assert.match(out, /no role to run this cycle/);
    assert.match(out, /release:/, 'the release phase must still run');
  } finally { await t.stop(); }
});

test('a release held by another ship on the board is skipped, not merged twice (ISSUE-394)', async () => {
  // `relLock` in cli.ts only ever excluded two processes on ONE machine.
  // With a Locks table configured and its row already held (fresh, a
  // different holder), the release must skip before touching the repo at
  // all — proving the board-CAS check is actually wired into the CLI path,
  // not just correct in isolation (that half is board-lock.test.ts).
  const LOCKS = 'm-locks';
  const t = await new FakeTracker()
    .table(MODELS.crew, crewRows()).table(MODELS.comments, [])
    .table(MODELS.issues, [ticket({ id: 'i1', issue_id: 'ISSUE-1', status: 'verified' })])
    .table(LOCKS, [{ id: 'lock-1', scope: 'test/proj/project', holder: 'other-ship:999', updated_at: new Date().toISOString() }])
    .start();
  try {
    const out = await ship(t, { resolvedExtra: `      locksModelId: ${LOCKS}\n` }).run('run', 'test/proj');
    assert.match(out, /claimed by another ship|held by other-ship:999/);
    assert.ok(!t.writes.some((w) => w.model === MODELS.issues), 'a skipped release must not touch the ticket');
  } finally { await t.stop(); }
});

test('CREW-4026: a Locks table with no row for the repo gets one created, then the release claims it', async () => {
  const LOCKS = 'm-locks';
  const t = await new FakeTracker()
    .table(MODELS.crew, crewRows()).table(MODELS.comments, [])
    .table(MODELS.issues, [ticket({ id: 'i1', issue_id: 'ISSUE-1', status: 'verified' })])
    .table(LOCKS, [])
    .start();
  try {
    const out = await ship(t, { resolvedExtra: `      locksModelId: ${LOCKS}\n` }).run('run', 'test/proj');
    assert.match(out, /created the missing Locks row for test\/proj\/project/);
    assert.match(out, /took board lock test\/proj\/project/);
    assert.equal(t.writes.filter((w) => w.model === LOCKS && w.method === 'POST').length, 1, 'exactly one row created');
  } finally { await t.stop(); }
});

test('CREW-4026: a refused create skips the release, raises an attention item and writes nothing else', async () => {
  const LOCKS = 'm-locks';
  const t = await new FakeTracker()
    .table(MODELS.crew, crewRows()).table(MODELS.comments, [])
    .table(MODELS.issues, [ticket({ id: 'i1', issue_id: 'ISSUE-1', status: 'verified' })])
    .table(LOCKS, [])
    .refuse(LOCKS, 'POST')
    .start();
  try {
    const out = await ship(t, { resolvedExtra: `      locksModelId: ${LOCKS}\n` }).run('run', 'test/proj');
    assert.match(out, /no Locks row for test\/proj\/project and it could not be created/);
    assert.match(out, /release_lock_missing|releases for project are not running/);
    assert.ok(!t.writes.some((w) => w.model === MODELS.issues), 'a refused release must not touch the ticket');
  } finally { await t.stop(); }
});

test('CREW-1384: a ship that is not the repo\'s named releaser skips the release and says who releases', async () => {
  const LOCKS = 'm-locks';
  const t = await new FakeTracker()
    .table(MODELS.crew, crewRows()).table(MODELS.comments, [])
    .table(MODELS.issues, [ticket({ id: 'i1', issue_id: 'ISSUE-1', status: 'verified' })])
    .table(LOCKS, [{ id: 'lock-1', scope: 'test/proj/project', holder: '', updated_at: new Date().toISOString() }])
    .start();
  try {
    const s = ship(t, { resolvedExtra: `      locksModelId: ${LOCKS}\n` });
    writeFileSync(join(s.repo, '.crew.yaml'),
      'version: 1\nhooks:\n  test: "true"\n  deploy: "true"\nrelease:\n  mode: local\n  ship: Other Ship\n');
    const out = await s.run('run', 'test/proj');
    assert.match(out, /release for project runs on Other Ship/);
    assert.ok(!t.writes.some((w) => w.model === LOCKS), 'a non-releaser never touches the lock');
    assert.ok(!t.writes.some((w) => w.model === MODELS.issues), 'and never the tickets');
  } finally { await t.stop(); }
});

test('ISSUE-1372: a paused crew or paused releases refuses `release --fleet` before touching the board', async () => {
  // The release timer runs `crew release --fleet`. With either sentinel set
  // it must log why it skipped, exit 0, and write nothing to the tracker.
  // The state-level unit tests cannot show that the CLI actually gates.
  const t = await new FakeTracker()
    .table(MODELS.crew, crewRows()).table(MODELS.comments, [])
    .table(MODELS.issues, [ticket({ id: 'i1', issue_id: 'ISSUE-1', status: 'verified' })])
    .start();
  try {
    const s = ship(t);
    const stateDir = join(s.home, 'state');
    mkdirSync(stateDir, { recursive: true });
    // `release` is refused inside a crew-launched agent session (ISSUE-980).
    // This test points CREW_CONFIG at its own scratch config, so the guard's
    // concern (the live config) does not apply: clear the lane marker here.
    const env: NodeJS.ProcessEnv = { ...process.env, ...CREW_ENV, CREW_CONFIG: s.cfgPath };
    delete env.CREW_LANE_ROLE;
    const release = async () => {
      const { stdout, stderr } = await run(process.execPath, [CREW, 'release', '--fleet'], { env, timeout: 30_000 });
      return `${stdout}${stderr}`;
    };

    // CREW-2679: a refused release still proves the timer fired, so it
    // touches the heartbeat instead of letting `release_stale` fire.
    const heartbeat = join(stateDir, '.release-last-run');
    writeFileSync(join(stateDir, '.crew-paused'), '');
    assert.match(await release(), /the crew is paused — release skipped/);
    assert.ok(existsSync(heartbeat), 'a paused crew still touches the release heartbeat');
    rmSync(join(stateDir, '.crew-paused'));
    rmSync(heartbeat);

    writeFileSync(join(stateDir, '.release-paused'), '');
    assert.match(await release(), /releases are paused — release skipped/);
    assert.ok(existsSync(heartbeat), 'paused releases still touch the release heartbeat');
    rmSync(join(stateDir, '.release-paused'));

    assert.equal(t.writes.length, 0, 'a refused release must not write to the board');

    // CREW-1372 (QA bounce): on a one-route ship the bare form names no route,
    // so the word sits at positional[1] and must not be read as a route name.
    const toggle = async (...args: string[]) => {
      const { stdout, stderr } = await run(process.execPath, [CREW, ...args], { env, timeout: 30_000 });
      return `${stdout}${stderr}`;
    };
    await toggle('pause', 'release');
    assert.ok(existsSync(join(stateDir, '.release-paused')), 'bare `pause release` writes the release sentinel');
    await toggle('resume', 'release');
    assert.ok(!existsSync(join(stateDir, '.release-paused')), 'bare `resume release` clears it');
    await toggle('pause', 'dev');
    assert.ok(existsSync(join(stateDir, '.role-paused-dev')), 'bare `pause dev` writes the role sentinel');
    await toggle('resume', 'dev');
    assert.ok(!existsSync(join(stateDir, '.role-paused-dev')), 'bare `resume dev` clears it');

    // Control: with neither marker the same ticket is not refused.
    assert.doesNotMatch(await release(), /release skipped/);
  } finally { await t.stop(); }
});

test('--role runs exactly that seat and does not release', async () => {
  const t = await new FakeTracker()
    .table(MODELS.crew, crewRows()).table(MODELS.comments, [])
    .table(MODELS.issues, [ticket({ id: 'i1', issue_id: 'ISSUE-1', status: 'accepted' })])
    .start();
  try {
    const out = await ship(t).run('run', 'test/proj', '--role', 'dev');
    assert.doesNotMatch(out, /release:/);
  } finally { await t.stop(); }
});

test('ISSUE-395: the winning ticket is claimed (in_progress + assignee) before the agent runs, not left to it', async () => {
  const t = await new FakeTracker()
    .table(MODELS.crew, crewRows()).table(MODELS.comments, [])
    .table(MODELS.issues, [ticket({ id: 'i1', issue_id: 'ISSUE-1', status: 'accepted' })])
    .start();
  try {
    await ship(t).run('run', 'test/proj', '--role', 'dev');
    const claim = t.writes.find((w) => w.model === MODELS.issues && w.id === 'i1');
    assert.ok(claim, 'the poll itself must claim the ticket, not just the (here, no-op) agent');
    assert.equal(claim?.body.status, 'in_progress');
    assert.equal(claim?.body.assignee_id, SEATS.dev);
  } finally { await t.stop(); }
});

test('ISSUE-395: a ticket already claimed elsewhere is skipped for the next-ranked one', async () => {
  const t = await new FakeTracker()
    .table(MODELS.crew, crewRows()).table(MODELS.comments, [])
    .table(MODELS.issues, [
      // i1 ranks first (more severe) but is stale by the time the claim's
      // conditional write lands — as if another ship claimed it a moment
      // after this ship's poll fetched it. i2 is the fallback.
      ticket({ id: 'i1', issue_id: 'ISSUE-1', status: 'accepted', severity: 's1' }),
      ticket({ id: 'i2', issue_id: 'ISSUE-2', status: 'accepted', severity: 's3' }),
    ])
    .start();
  try {
    // Another ship's write lands on i1 right after this ship's poll reads
    // the ticket list, and before its own claim's conditional write does.
    t.raceOnNextList(MODELS.issues, () => {
      const row = t.row(MODELS.issues, 'i1')!;
      row.updated_at = new Date(Date.parse(String(row.updated_at)) + 1).toISOString();
    });
    const out = await ship(t).run('run', 'test/proj', '--role', 'dev');
    assert.match(out, /claim contended for ISSUE-1/);
    const claim = t.writes.find((w) => w.model === MODELS.issues);
    assert.equal(claim?.id, 'i2', 'the contended ticket must not be the one actually claimed');
    assert.equal(claim?.body.status, 'in_progress');
  } finally { await t.stop(); }
});

test('CREW-1255: a real cycle marks an epic done, reopens one, and counts tickets outside this route\'s area', async () => {
  const EPICS = 'm-epics';
  const stamp = '2026-09-30T00:00:00.000Z';
  const t = await new FakeTracker()
    .table(MODELS.crew, crewRows())
    .table(MODELS.comments, [])
    .table(EPICS, [
      { id: 'e1', epic_id: 'EPIC-001', status: 'in_progress', updated_at: stamp },
      { id: 'e2', epic_id: 'EPIC-002', status: 'done', updated_at: stamp },
      { id: 'e3', epic_id: 'EPIC-003', status: 'in_progress', updated_at: stamp },
      { id: 'e4', epic_id: 'EPIC-004', status: 'cancelled', updated_at: stamp },
    ])
    .table(MODELS.issues, [
      ticket({ id: 'i1', issue_id: 'ISSUE-1', status: 'closed_deployed', epic_id: 'e1' }),
      ticket({ id: 'i2', issue_id: 'ISSUE-2', status: 'closed_wont_fix', epic_id: 'e1' }),
      ticket({ id: 'i3', issue_id: 'ISSUE-3', status: 'closed_deployed', epic_id: 'e2' }),
      ticket({ id: 'i4', issue_id: 'ISSUE-4', status: 'in_progress', epic_id: 'e2' }),
      // e3's only open ticket lives in ANOTHER area: invisible to this
      // route's own poll, and still what keeps the epic from being done.
      ticket({ id: 'i5', issue_id: 'ISSUE-5', status: 'closed_deployed', epic_id: 'e3' }),
      ticket({ id: 'i6', issue_id: 'ISSUE-6', status: 'accepted', epic_id: 'e3', project_id: 'another-area' }),
      ticket({ id: 'i7', issue_id: 'ISSUE-7', status: 'closed_deployed', epic_id: 'e4' }),
    ])
    .start();
  try {
    const s = ship(t, { resolvedExtra: `      epicsModelId: ${EPICS}\n` });
    await s.run('poll', 'test/proj', '--dry-run');
    assert.equal(t.writes.length, 0, 'a dry run must not write');

    await s.run('poll', 'test/proj');
    assert.equal(t.row(EPICS, 'e1')?.status, 'done');
    assert.equal(t.row(EPICS, 'e2')?.status, 'in_progress');
    assert.equal(t.row(EPICS, 'e3')?.status, 'in_progress');
    assert.equal(t.row(EPICS, 'e4')?.status, 'cancelled');
    assert.equal(t.writes.filter((w) => w.model === EPICS).length, 2);

    // Converged: a second cycle has nothing left to correct.
    await s.run('poll', 'test/proj');
    assert.equal(t.writes.filter((w) => w.model === EPICS).length, 2);
  } finally { await t.stop(); }
});

test('CREW-3453: the dev lane starts its ticket though 1100 newer `new` tickets fill the first pages', async () => {
  const t = new FakeTracker()
    .table(MODELS.crew, crewRows()).table(MODELS.comments, [])
    .table(MODELS.issues, [
      ...Array.from({ length: 1100 }, (_, i) => ticket({ id: `imp${i}`, issue_id: `ISSUE-${1000 + i}`, status: 'new' })),
      ticket({ id: 'real', issue_id: 'ISSUE-1', status: 'accepted' }),
    ]);
  t.pageCap = 500;
  await t.start();
  try {
    await ship(t).run('run', 'test/proj', '--role', 'dev');
    const claim = t.writes.find((w) => w.model === MODELS.issues && w.id === 'real');
    assert.equal(claim?.body.status, 'in_progress');
    assert.equal(claim?.body.assignee_id, SEATS.dev);
  } finally { await t.stop(); }
});

test('ISSUE-4155: a reply typed in the app on a parked ticket starts the dev lane on it', async () => {
  const rows = crewRows().map((r) => (r.id === OPERATOR ? { ...r, user_id: 'ident-op' } : r));
  const t = await new FakeTracker()
    .table(MODELS.crew, rows)
    .table(MODELS.comments, [
      { id: 'c1', ticket_id: 'p', team_member_id: SEATS.dev, created_at: '2026-08-01T00:00:00.000Z', body: 'Which one?' },
      { id: 'c2', ticket_id: 'p', team_member_id: null, created_by_id: 'ident-op', created_at: '2026-08-02T00:00:00.000Z', body: 'The first.' },
    ])
    .table(MODELS.issues, [ticket({ id: 'p', issue_id: 'ISSUE-1', status: 'needs_info', assignee_id: OPERATOR })])
    .start();
  try {
    const out = await ship(t).run('run', 'test/proj', '--role', 'dev');
    assert.doesNotMatch(out, /skipped this cycle/);
    assert.match(out, /agent run finished/);
    // a resumption: the seat moves the ticket itself, the runner writes no status or assignee
    assert.equal(t.row(MODELS.issues, 'p')?.status, 'needs_info');
    assert.equal(t.row(MODELS.issues, 'p')?.assignee_id, OPERATOR);
  } finally { await t.stop(); }
});

test('ISSUE-4155: a parked ticket the agent leaves alone is not started again, and the queue below it is worked', async () => {
  const rows = crewRows().map((r) => (r.id === OPERATOR ? { ...r, user_id: 'ident-op' } : r));
  const t = await new FakeTracker()
    .table(MODELS.crew, rows)
    .table(MODELS.comments, [
      { id: 'c1', ticket_id: 'p', team_member_id: SEATS.dev, created_at: '2026-08-01T00:00:00.000Z', body: 'Which one?' },
      { id: 'c2', ticket_id: 'p', team_member_id: null, created_by_id: 'ident-op', created_at: '2026-08-02T00:00:00.000Z', body: 'Hold on.' },
    ])
    .table(MODELS.issues, [
      ticket({ id: 'p', issue_id: 'ISSUE-1', status: 'needs_info', assignee_id: OPERATOR, severity: 's1' }),
      ticket({ id: 'q', issue_id: 'ISSUE-2', status: 'accepted', severity: 's3' }),
    ])
    .start();
  try {
    const s = ship(t);
    await s.run('run', 'test/proj', '--role', 'dev');
    assert.equal(t.row(MODELS.issues, 'q')?.status, 'accepted');
    // the second cycle skips the parked ticket the agent left alone
    await s.run('run', 'test/proj', '--role', 'dev');
    assert.equal(t.row(MODELS.issues, 'q')?.status, 'in_progress');
  } finally { await t.stop(); }
});
