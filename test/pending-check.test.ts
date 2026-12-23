import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONTRACT } from '../src/contract.ts';
import { guardRunHandoff, replayRouteChecks } from '../src/handoff-guard.ts';
import { listPendingChecks, replayPendingChecks, writePendingCheck, type PendingCheck } from '../src/pending-check.ts';
import { routeSlug, type Route, type Ship } from '../src/config.ts';
import type { Ticket, Tracker } from '../src/tracker.ts';

const dir = () => mkdtempSync(join(tmpdir(), 'crew-check-'));
const rec = (over: Partial<PendingCheck> = {}): PendingCheck => ({
  version: 1, route: 'r', role: 'dev', ticketRecordId: 'row-9', since: '2026-01-01T00:00:00Z',
  createdAt: '2026-01-01T00:00:00Z', attempts: 0, nextAttemptAt: '2026-01-01T00:00:00Z', ...over,
});
const at = new Date('2026-01-01T00:01:00Z');
const quiet = { emit: () => {}, warn: () => {} };

test('a hand-off check the board answered 502 to is kept on disk, naming the run it belongs to', async () => {
  const stateDir = dir();
  const warns: string[] = [];
  const route = { route: 'issues/issues', resolved: { seats: { dev: 'seat-dev' } } } as unknown as Route;
  const tracker = { ticket: async () => { throw new Error('GET /records/row-9 -> 502: <!DOCTYPE html>'); } } as unknown as Tracker;
  const out = await guardRunHandoff(route, { stateDir } as Ship, tracker, 'dev', 'row-9', { emit: () => {}, warn: (m) => { warns.push(m); } }, '2026-01-01T00:00:00Z');
  assert.equal(out?.kind, 'failed');
  const [kept] = listPendingChecks(stateDir, routeSlug(route.route));
  assert.equal(kept?.ticketRecordId, 'row-9');
  assert.equal(kept?.role, 'dev');
  assert.equal(kept?.since, '2026-01-01T00:00:00Z');
  assert.ok(warns.some((w) => w.includes('row-9') && w.includes('retried')), warns.join('\n'));
});

test('a refusal that a retry would only repeat is not kept', async () => {
  const stateDir = dir();
  const route = { route: 'r', resolved: { seats: { dev: 'seat-dev' } } } as unknown as Route;
  const tracker = { ticket: async () => { throw new Error('GET /records/row-9 -> 404: not found'); } } as unknown as Tracker;
  await guardRunHandoff(route, { stateDir } as Ship, tracker, 'dev', 'row-9', quiet, '2026-01-01T00:00:00Z');
  assert.deepEqual(listPendingChecks(stateDir), []);
});

test('replay: a check that still cannot run stays, with a longer wait', async () => {
  const stateDir = dir();
  writePendingCheck(stateDir, rec());
  await replayPendingChecks({ stateDir, route: 'r', log: quiet, now: at, note: async () => {}, run: async () => ({ kind: 'failed', why: '502', retry: true }) });
  const [kept] = listPendingChecks(stateDir);
  assert.equal(kept?.attempts, 1);
  assert.ok(Date.parse(kept!.nextAttemptAt) > at.getTime());
});

test('replay: a completed check is noted on the ticket and dropped', async () => {
  const stateDir = dir();
  writePendingCheck(stateDir, rec());
  const noted: string[] = [];
  await replayPendingChecks({ stateDir, route: 'r', log: quiet, now: at, note: async (r) => { noted.push(r.ticketRecordId); }, run: async () => ({ kind: 'pushed', sha: 'abc' }) });
  assert.deepEqual(noted, ['row-9']);
  assert.deepEqual(listPendingChecks(stateDir), []);
});

test('replay: not yet due, another role, and an expired record are not run', async () => {
  const stateDir = dir();
  writePendingCheck(stateDir, rec({ ticketRecordId: 'later', nextAttemptAt: '2026-01-02T00:00:00Z' }));
  writePendingCheck(stateDir, rec({ ticketRecordId: 'other', role: 'design' }));
  writePendingCheck(stateDir, rec({ ticketRecordId: 'old', createdAt: '2025-12-01T00:00:00Z' }));
  const ran: string[] = [];
  await replayPendingChecks({ stateDir, route: 'r', role: 'dev', log: quiet, now: at, note: async () => {}, run: async (r) => { ran.push(r.ticketRecordId); return null; } });
  assert.deepEqual(ran, []);
  assert.deepEqual(listPendingChecks(stateDir).map((r) => r.ticketRecordId), ['later', 'other']);
});

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });

/** A late check for a ticket whose worktree path now has a process working in it. */
async function lateReplay(status: 'qa' | 'in_progress', commits: boolean) {
  const root = realpathSync(dir());
  const repo = join(root, 'repo');
  const bare = join(root, 'origin.git');
  sh(root, 'init', '-q', '-b', 'main', repo);
  sh(repo, 'config', 'user.name', 't');
  sh(repo, 'config', 'user.email', 't@t');
  sh(repo, 'commit', '-qm', 'base', '--allow-empty');
  sh(root, 'init', '-q', '--bare', bare);
  sh(repo, 'remote', 'add', 'origin', bare);
  sh(repo, 'push', '-q', 'origin', 'main');
  const wt = join(root, 'repo-crew-90009');
  sh(repo, 'worktree', 'add', '-q', '--no-track', '-b', 'crew-90009', wt, 'origin/main');
  if (commits) {
    sh(wt, 'commit', '-qm', 'work', '--allow-empty');
    sh(wt, 'push', '-q', 'origin', 'crew-90009');
  }
  const t = {
    id: 'row-9', issue_id: 'ISSUE-90009', issue_tag: 'CREW-90009', project_issue_prefix: 'CREW',
    status, assignee_id: 'seat', updated_at: '2026-01-01T00:00:00Z',
  } as Ticket;
  const events: string[] = [];
  const tracker = {
    contract: DEFAULT_CONTRACT,
    ticket: async () => t,
    claimAffinity: async () => undefined,
    linkColumns: async () => ({ branchUrl: false, prUrl: false, prRef: false }),
    postEvent: async (_id: string, body: string) => { events.push(body); },
  } as Partial<Tracker> as Tracker;
  const route = {
    route: 'r', dir: repo, repos: {}, repoOverrides: {}, labels: {}, branch: {}, hooks: {},
    resolved: { seats: { dev: 'seat-dev' } },
  } as Partial<Route> as Route;
  const stateDir = join(root, 'state');
  writePendingCheck(stateDir, rec({ route: routeSlug('r'), createdAt: new Date().toISOString() }));
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', wt], { cwd: wt, stdio: 'ignore' });
  try {
    const warns: string[] = [];
    await replayRouteChecks(route, { name: 'ship', stateDir } as Ship, tracker, { emit: () => {}, warn: (m) => { warns.push(m); } });
    await new Promise((r) => setTimeout(r, 200));
    return { worktree: existsSync(wt), alive: other.exitCode === null && other.signalCode === null, pending: listPendingChecks(stateDir).length, events, warns };
  } finally {
    other.kill('SIGKILL');
  }
}

test('a late check of a pushed hand-off leaves the worktree QA is using alone', async () => {
  const r = await lateReplay('qa', true);
  assert.deepEqual([r.worktree, r.alive, r.pending], [true, true, 0], r.warns.join('\n'));
  assert.ok(r.events.some((e) => e.includes('ran late') && e.includes('pushed')), r.events.join('\n'));
});

test('a late check does not drop the empty worktree a newer run has just cut', async () => {
  const r = await lateReplay('in_progress', false);
  assert.deepEqual([r.worktree, r.alive, r.pending], [true, true, 0], r.warns.join('\n'));
});
