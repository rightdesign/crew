import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { liveRuns, settleRunEnd, staleIdleSeats, clearStaleIdleSeats, describeRun, workingTicket, runWorksTicket, type LiveRun } from '../src/live-runs.ts';
import type { RunSidecar } from '../src/agent.ts';
import type { Route } from '../src/config.ts';
import type { Emitter } from '../src/events.ts';
import type { Tracker } from '../src/tracker.ts';

function sidecar(over: Partial<RunSidecar>): RunSidecar {
  return {
    pid: 100, ownerPid: 1, spawnedAt: '2026-11-01T01:00:00.000Z', role: 'dev', route: 'main', ticket: 'CREW-1',
    ticketRecordId: 'rec-1', model: 'm', toolchain: 't', harness: 'claude', provider: 'anthropic',
    eventsPath: '/tmp/e', promptSha: 'x', ...over,
  };
}

function fixture(files: Array<{ name: string; sc: RunSidecar; finished?: boolean }>): string {
  const dir = mkdtempSync(join(tmpdir(), 'live-runs-'));
  mkdirSync(join(dir, 'streams'));
  for (const f of files) {
    writeFileSync(join(dir, 'streams', `${f.name}.jsonl`), '');
    writeFileSync(join(dir, 'streams', `${f.name}.jsonl.pid`), JSON.stringify(f.sc));
    if (f.finished) writeFileSync(join(dir, 'streams', `${f.name}.jsonl.meta.json`), JSON.stringify({ running: false }));
  }
  return dir;
}

const MAIN = { route: 'main' } as unknown as Route; // settleRunEnd reads only route.route

function fakeTracker() {
  const calls: unknown[][] = [];
  const t = {
    setCrewStatus: async (...a: unknown[]) => { calls.push(['seat', ...a]); },
    beatEngaged: async (...a: unknown[]) => { calls.push(['engaged', ...a]); },
    beatIdle: async (...a: unknown[]) => { calls.push(['idle', ...a]); },
  } as unknown as Tracker; // test double exposing only the three writes settleRunEnd makes
  return { t, calls };
}
const emit = { warn: () => {} } as unknown as Emitter; // settleRunEnd only calls warn

test('liveRuns lists unfinished runs with a live process, oldest first', (t) => {
  const dir = fixture([
    { name: 'b', sc: sidecar({ pid: 2, spawnedAt: '2026-11-01T02:00:00.000Z', ticketRecordId: 'rec-2' }) },
    { name: 'a', sc: sidecar({ pid: 1 }) },
    { name: 'done', sc: sidecar({ pid: 3 }), finished: true },
    { name: 'dead', sc: sidecar({ pid: 4 }) },
  ]);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runs = liveRuns(dir, (sc) => sc.pid !== 4);
  assert.deepEqual(runs.map((r) => r.pid), [1, 2]);
});

test('two dev runs on one seat: the first to finish leaves the seat working on the other ticket, the last one idles it', async (t) => {
  const dir = fixture([
    { name: 'a', sc: sidecar({ pid: 1, ticketRecordId: 'rec-1' }) },
    { name: 'b', sc: sidecar({ pid: 2, ticketRecordId: 'rec-2', spawnedAt: '2026-11-01T02:00:00.000Z' }) },
  ]);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const both = liveRuns(dir, () => true);

  const first = fakeTracker();
  await settleRunEnd({ tracker: first.t, shipName: 'S', route: MAIN, role: 'dev', memberId: 'seat-dev', ownTicketRecordId: 'rec-2', stateDir: dir, emit, runs: both });
  assert.deepEqual(first.calls[0], ['seat', 'seat-dev', 'working', 'rec-1']);
  assert.deepEqual(first.calls[1], ['engaged', 'S', 'main', 'rec-1', '2026-11-01T01:00:00.000Z']);

  const last = fakeTracker();
  await settleRunEnd({ tracker: last.t, shipName: 'S', route: MAIN, role: 'dev', memberId: 'seat-dev', ownTicketRecordId: 'rec-1', stateDir: dir, emit, runs: [both[0]!] });
  assert.deepEqual(last.calls, [['seat', 'seat-dev', 'idle'], ['idle', 'S']]);
});

test('one run per role: the same seat-idle then ship-idle writes, in the same order', async () => {
  const { t, calls } = fakeTracker();
  await settleRunEnd({ tracker: t, shipName: 'S', route: MAIN, role: 'dev', memberId: 'seat-dev', ownTicketRecordId: 'rec-1', stateDir: '/nonexistent', emit, runs: [] });
  assert.deepEqual(calls, [['seat', 'seat-dev', 'idle'], ['idle', 'S']]);
});

test('a live run of another role keeps the ship engaged but lets this seat go idle', async () => {
  const qa = { ...sidecar({ role: 'qa', ticketRecordId: 'rec-9' }), streamPath: '/s' } as LiveRun;
  const { t, calls } = fakeTracker();
  await settleRunEnd({ tracker: t, shipName: 'S', route: MAIN, role: 'dev', memberId: 'seat-dev', ownTicketRecordId: 'rec-1', stateDir: '/x', emit, runs: [qa] });
  assert.deepEqual(calls[0], ['seat', 'seat-dev', 'idle']);
  assert.equal(calls[1]![0], 'engaged');
});

test('describeRun reports the status entry, with the seat only for this route', () => {
  const route = { route: 'main', dir: '/nowhere', repoTargets: [] } as unknown as Route; // only route/dir are read here
  const run = { ...sidecar({ repo: null }), streamPath: '/s/a.jsonl' } as LiveRun;
  assert.deepEqual(describeRun(run, route, { dev: 'seat-dev' }), {
    role: 'dev', seat: 'seat-dev', ticket: 'CREW-1', ticketRecordId: 'rec-1', repo: null, worktree: null,
    stream: '/s/a.jsonl', pid: 100, startedAt: '2026-11-01T01:00:00.000Z', deadline: null,
    acceptsInput: false, agentLogId: null,
    ticketTitle: null, lastEvent: null, notes: [], previewUrl: null, attention: null,
  });
  // CREW-3247: title from the board, and past-deadline attention.
  const late = describeRun({ ...run, deadline: '2026-11-01T05:00:00.000Z' }, route, {}, undefined, { titles: new Map([['rec-1', 'Fix it']]), now: Date.parse('2026-11-01T06:00:00.000Z') });
  assert.deepEqual([late.ticketTitle, late.attention], ['Fix it', 'past_deadline']);
  // CREW-3323: the run's key resolves to the board's display tag; an unknown key is left alone.
  assert.deepEqual(
    [describeRun(run, route, {}, undefined, { tags: new Map([['CREW-1', 'TABL-1']]) }).ticket, describeRun(run, route, {}, undefined, { tags: new Map() }).ticket],
    ['TABL-1', 'CREW-1'],
  );
  // CREW-3248: a serving periscope's URL for the run's ticket.
  assert.equal(describeRun(run, route, {}, undefined, { previews: new Map([['rec-1', 'https://p.example']]) }).previewUrl, 'https://p.example');
  // CREW-3119: open stdin counts only while the process holding it is alive.
  const open = { ...run, acceptsInput: true, agentLogRowId: 'row-1' } as LiveRun;
  assert.deepEqual(
    [describeRun({ ...open, ownerPid: process.pid }, route, {}).acceptsInput, describeRun({ ...open, ownerPid: 2 ** 22 + 1 }, route, {}).acceptsInput, describeRun({ ...open, ownerPid: process.pid }, route, {}).agentLogId],
    [true, false, 'row-1'],
  );
  assert.equal(describeRun({ ...run, deadline: '2026-11-01T05:00:00.000Z' }, route, { dev: 'seat-dev' }).deadline, '2026-11-01T05:00:00.000Z');
  assert.equal(describeRun({ ...run, route: 'other' }, route, { dev: 'seat-dev' }).seat, null);
});

test('a live run of the same role on another route does not keep this route\'s seat busy, and the heartbeat names the route, not its slug', async () => {
  const other = { ...sidecar({ route: 'ws-proj', routeName: 'ws/proj', ticketRecordId: 'rec-7' }), streamPath: '/s' } as LiveRun;
  const { t, calls } = fakeTracker();
  await settleRunEnd({ tracker: t, shipName: 'S', route: MAIN, role: 'dev', memberId: 'seat-dev', ownTicketRecordId: 'rec-1', stateDir: '/x', emit, runs: [other] });
  assert.deepEqual(calls[0], ['seat', 'seat-dev', 'idle']);
  assert.deepEqual(calls[1], ['engaged', 'S', 'ws/proj', 'rec-7', '2026-11-01T01:00:00.000Z']);
});

test('runActivity counts live runs and takes the newest finished meta mtime as lastRunEndedAt (CREW-2906)', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, utimesSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { runActivity } = await import('../src/live-runs.ts');
  const dir = mkdtempSync(join(tmpdir(), 'crew-activity-'));
  assert.deepEqual(runActivity(dir), { activeRuns: 0, lastRunEndedAt: null });
  const streams = join(dir, 'streams');
  mkdirSync(streams);
  for (const [n, when] of [['a', 1_700_000_000], ['b', 1_700_000_500]] as const) {
    writeFileSync(join(streams, `${n}.jsonl`), '');
    writeFileSync(join(streams, `${n}.jsonl.meta.json`), JSON.stringify({ running: false, exitCode: 0 }));
    utimesSync(join(streams, `${n}.jsonl.meta.json`), when, when);
  }
  assert.deepEqual(runActivity(dir), { activeRuns: 0, lastRunEndedAt: new Date(1_700_000_500_000).toISOString() });
});

const SEATED = { route: 'main', resolved: { seats: { dev: 'seat-dev', qa: 'seat-qa' } } } as unknown as Route;
const lr = (over: Partial<RunSidecar>): LiveRun => ({ ...sidecar(over), streamPath: '/x' });

test('staleIdleSeats lists an idle seat that still names a ticket, and nothing else (CREW-3689)', () => {
  const rows = [
    { id: 'seat-dev', status: 'idle', current_issue_id: 'old' },
    { id: 'seat-qa', status: 'working', current_issue_id: 'live' },
  ];
  assert.deepEqual(staleIdleSeats(SEATED, rows, []), [{ role: 'dev', memberId: 'seat-dev' }]);
  assert.deepEqual(staleIdleSeats(SEATED, [{ id: 'seat-dev', status: 'idle', current_issue_id: null }], []), []);
});

test('staleIdleSeats skips a seat that has a live run on the route', () => {
  const rows = [{ id: 'seat-dev', status: 'idle', current_issue_id: 'old' }];
  assert.deepEqual(staleIdleSeats(SEATED, rows, [lr({ role: 'dev', route: 'main' })]), []);
  assert.equal(staleIdleSeats(SEATED, rows, [lr({ role: 'dev', route: 'other' })]).length, 1);
});

test('clearStaleIdleSeats writes idle for each stale seat and survives a failed write', async () => {
  const calls: unknown[][] = [];
  const warns: string[] = [];
  const t = { setCrewStatus: async (...a: unknown[]) => { calls.push(a); if (a[0] === 'seat-dev') throw new Error('boom'); } } as unknown as Tracker;
  const emit = { warn: (m: string) => warns.push(m) } as unknown as Emitter;
  const rows = [{ id: 'seat-dev', status: 'idle', current_issue_id: 'a' }, { id: 'seat-qa', status: 'idle', current_issue_id: 'b' }];
  await clearStaleIdleSeats(t, SEATED, rows, [], emit);
  assert.deepEqual(calls, [['seat-dev', 'idle'], ['seat-qa', 'idle']]);
  assert.equal(warns.length, 1);
});

// CREW-4399: the status entry names the run's own worktree, never one that merely ends in its number.
test("describeRun finds the ticket's own worktree by its recorded tag", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'run-wt-')));
  const dir = join(root, 'repo');
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, stdio: 'ignore' });
  mkdirSync(dir);
  git('init', '-q', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'init');
  git('worktree', 'add', '-q', '-b', 'abc-50', join(root, 'repo-abc-50'));
  const route = { route: 'main', dir, repos: { repo: dir }, repoOverrides: {}, branch: {} } as unknown as Route; // only these are read here
  const run = { ...sidecar({ repo: 'repo', ticket: 'ISSUE-50', ticketTag: 'ZED-50' }), streamPath: '/s' } as LiveRun;
  assert.equal(describeRun(run, route, {}).worktree, null);
  git('worktree', 'add', '-q', '-b', 'zed-50', join(root, 'repo-zed-50'));
  assert.equal(describeRun(run, route, {}).worktree, join(root, 'repo-zed-50'));
});

test('a run that claimed another ticket is described on that ticket, with no repo or worktree from the starting one (CREW-4646)', () => {
  const run: LiveRun = {
    ...sidecar({ ticket: 'ISSUE-1', ticketTag: 'CREW-1', repo: 'crew', claimed: { ticket: 'CREW-2', ticketRecordId: 'rec-2' } }),
    streamPath: '/nonexistent.jsonl',
  };
  const d = describeRun(workingTicket(run), MAIN, {}, () => '/wrong', { titles: new Map([['rec-1', 'first'], ['rec-2', 'second']]) });
  assert.deepEqual([d.ticket, d.ticketRecordId, d.ticketTitle, d.repo, d.worktree], ['CREW-2', 'rec-2', 'second', null, null]);
  const unclaimed: LiveRun = { ...sidecar({}), streamPath: '/nonexistent.jsonl' };
  assert.equal(workingTicket(unclaimed), unclaimed);
});

// CREW-4674: a run that moved is working the claimed ticket, not the one it started on.
test('runWorksTicket follows the claimed ticket for a run that moved', () => {
  const start = { id: 'rec-1', issue_id: 'ISSUE-1' };
  const other = { id: 'rec-2', issue_id: 'ISSUE-2' };
  const plain: LiveRun = { ...sidecar({ ticket: 'ISSUE-1', ticketRecordId: 'rec-1' }), streamPath: '/x.jsonl' };
  assert.equal(runWorksTicket(plain, start), true);
  assert.equal(runWorksTicket(plain, other), false);
  const moved: LiveRun = { ...plain, claimed: { ticket: null, ticketRecordId: 'rec-2' } };
  assert.equal(runWorksTicket(moved, other), true);
  assert.equal(runWorksTicket(moved, start), false);
  const keyOnly: LiveRun = { ...sidecar({ ticket: 'CREW-1', ticketRecordId: null }), streamPath: '/x.jsonl' };
  assert.equal(runWorksTicket(keyOnly, start), true);
});
