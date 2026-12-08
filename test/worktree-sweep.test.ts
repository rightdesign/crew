import { test } from 'node:test';
import { withHint, remedyHint } from '../src/remedy.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, existsSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { DEFAULT_CONTRACT } from '../src/contract.ts';
import { DEFAULT_PORTS } from '../src/ports.ts';
import {
  planWorktreeSweep, applyWorktreeSweep, planLocalBranchCleanup, applyLocalBranchCleanup,
  sweepCandidatesExist, worktreeTicketNumbers, orphanedWorktreeDirs, warnOrphanedWorktreeDirs, type SweepLog,
} from '../src/worktree-sweep.ts';
import type { Ticket } from '../src/tracker.ts';

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'crew-sweep-'));
  const g = (...a: string[]) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t'); g('config', 'user.name', 'T');
  writeFileSync(join(dir, 'README.md'), 'x');
  g('add', '.'); g('commit', '-qm', 'base');
  return { dir, g };
}

const branchesOf = (dir: string): string[] =>
  execFileSync('git', ['branch', '--list', '--format=%(refname:short)'], { cwd: dir, stdio: 'pipe' })
    .toString().trim().split('\n').filter(Boolean);

const silentLog: SweepLog = { emit: () => {}, warn: () => {} };

const ticket = (over: Partial<Ticket>): Ticket => ({
  id: over.issue_id ?? 'x', issue_id: 'ISSUE-1', status: 'closed_deployed',
  updated_at: '2026-01-01T00:00:00Z', ...over,
});

/**
 * One worktree, cut beside a fresh temp parent so nothing collides.
 *
 * CREW-4416: the sweep counts any listener on a ticket's derived ports (30000+n to
 * 60000+n) as inside its worktree, and two of those bands are in the ephemeral
 * range other tests are handed ports from. Every ticket number here that gets a
 * worktree is high enough that all four ports are past 65535.
 */
function withWorktree(dir: string, g: (...a: string[]) => Buffer, n: number, branch = `issue-${n}`) {
  assert.ok(n + DEFAULT_PORTS.backendBase > 65535, `ticket ${n} has a port something could be listening on`);
  const parent = mkdtempSync(join(tmpdir(), 'crew-sweep-parent-'));
  const wt = join(parent, `proj-issue-${n}`);
  g('worktree', 'add', '-q', '-b', branch, wt);
  return { target: { name: 'proj', dir }, wt };
}

test('a deployed ticket: the worktree is removed AND the branch deleted', async () => {
  const { dir, g } = repo();
  const { target, wt } = withWorktree(dir, g, 90009);
  const t = ticket({ issue_id: 'ISSUE-90009', status: 'closed_deployed' });

  const actions = planWorktreeSweep(target, [t], DEFAULT_CONTRACT);
  assert.equal(actions.length, 1);
  assert.equal(actions[0]!.branch, 'issue-90009');
  assert.equal(actions[0]!.keepBranch, false);

  const r = await applyWorktreeSweep(dir, actions, false, silentLog);
  assert.deepEqual(r, { removed: 1, keptBranches: 0, refused: [] });
  assert.ok(!existsSync(wt));
  assert.ok(!branchesOf(dir).includes('issue-90009'));
});

test('closed_wont_fix: the worktree goes but the branch is kept — it holds work never merged', async () => {
  const { dir, g } = repo();
  const { target, wt } = withWorktree(dir, g, 90010);
  const t = ticket({ issue_id: 'ISSUE-90010', status: 'closed_wont_fix' });

  const actions = planWorktreeSweep(target, [t], DEFAULT_CONTRACT);
  assert.equal(actions[0]!.keepBranch, true);

  const r = await applyWorktreeSweep(dir, actions, false, silentLog);
  assert.deepEqual(r, { removed: 1, keptBranches: 1, refused: [] });
  assert.ok(!existsSync(wt));
  assert.ok(branchesOf(dir).includes('issue-90010'));
});

test('closed_duplicate behaves the same as wont_fix: branch kept, worktree removed', async () => {
  const { dir, g } = repo();
  const { target, wt } = withWorktree(dir, g, 90011);
  const t = ticket({ issue_id: 'ISSUE-90011', status: 'closed_duplicate' });

  const actions = planWorktreeSweep(target, [t], DEFAULT_CONTRACT);
  assert.equal(actions[0]!.keepBranch, true);
  await applyWorktreeSweep(dir, actions, false, silentLog);
  assert.ok(!existsSync(wt));
  assert.ok(branchesOf(dir).includes('issue-90011'));
});

test('verified (CREW-1405): the worktree is planned for removal but the branch is kept and it must be pushed', async () => {
  const { dir, g } = repo();
  const { target, wt } = withWorktree(dir, g, 90012);
  const t = ticket({ issue_id: 'ISSUE-90012', status: 'verified' });

  const actions = planWorktreeSweep(target, [t], DEFAULT_CONTRACT);
  assert.equal(actions.length, 1);
  assert.equal(actions[0]!.keepBranch, true);
  assert.equal(actions[0]!.requirePushed, true);

  // No remote configured: nothing it could be missing from.
  await applyWorktreeSweep(dir, actions, false, silentLog);
  assert.ok(!existsSync(wt));
  assert.ok(branchesOf(dir).includes('issue-90012'));
});

test('verified: a worktree with commits missing from the remote is left alone', async () => {
  const { dir, g } = repo();
  const bare = mkdtempSync(join(tmpdir(), 'crew-sweep-bare-'));
  execFileSync('git', ['init', '-q', '--bare', bare]);
  g('remote', 'add', 'origin', bare);
  g('push', '-q', 'origin', 'main');
  const { target, wt } = withWorktree(dir, g, 90015);
  const gw = (...a: string[]) => execFileSync('git', a, { cwd: wt, stdio: 'pipe' });
  gw('push', '-q', '--set-upstream', 'origin', 'issue-90015');
  const t = ticket({ issue_id: 'ISSUE-90015', status: 'verified' });

  writeFileSync(join(wt, 'x.txt'), 'x');
  gw('add', '.'); gw('-c', 'user.email=t@t', '-c', 'user.name=T', 'commit', '-qm', 'unpushed');
  const warnings: string[] = [];
  const log: SweepLog = { emit: () => {}, warn: (m) => { warnings.push(m); } };
  let r = await applyWorktreeSweep(dir, planWorktreeSweep(target, [t], DEFAULT_CONTRACT), false, log);
  assert.equal(r.removed, 0);
  assert.ok(existsSync(wt));
  assert.match(warnings.join('\n'), /not on origin/);

  gw('push', '-q');
  r = await applyWorktreeSweep(dir, planWorktreeSweep(target, [t], DEFAULT_CONTRACT), false, silentLog);
  assert.equal(r.removed, 1);
  assert.ok(!existsSync(wt));
  assert.ok(branchesOf(dir).includes('issue-90015'));
});

test('an open ticket (fixed, awaiting QA) is left alone', async () => {
  const { dir, g } = repo();
  const { target, wt } = withWorktree(dir, g, 90013);
  const t = ticket({ issue_id: 'ISSUE-90013', status: 'fixed' });

  const actions = planWorktreeSweep(target, [t], DEFAULT_CONTRACT);
  assert.deepEqual(actions, []);
  assert.ok(existsSync(wt));
});

test('a worktree with no matching ticket in the fetched set is left alone', async () => {
  const { dir, g } = repo();
  const { target, wt } = withWorktree(dir, g, 90014);

  const actions = planWorktreeSweep(target, [], DEFAULT_CONTRACT);
  assert.deepEqual(actions, []);
  assert.ok(existsSync(wt));
});

test('dry run reports what it would do and touches nothing', async () => {
  const { dir, g } = repo();
  const { target, wt } = withWorktree(dir, g, 90015);
  const t = ticket({ issue_id: 'ISSUE-90015', status: 'closed_deployed' });
  const actions = planWorktreeSweep(target, [t], DEFAULT_CONTRACT);

  const messages: string[] = [];
  const r = await applyWorktreeSweep(dir, actions, true, { emit: (m) => messages.push(m), warn: () => {} });

  assert.deepEqual(r, { removed: 0, keptBranches: 0, refused: [] });
  assert.ok(existsSync(wt));
  assert.ok(branchesOf(dir).includes('issue-90015'));
  assert.ok(messages.some((m) => /would remove worktree/.test(m) && /deleting branch/.test(m)));
});

test('the branch template is irrelevant — the sweep uses the branch actually checked out', async () => {
  // A repo renamed its branch template after this worktree was cut, or the
  // ticket's title (and so its {slug}) drifted since. Re-deriving the name
  // from today's template would miss the branch entirely; reading it off
  // `git worktree list` cannot.
  const { dir, g } = repo();
  const { target, wt } = withWorktree(dir, g, 90016, 'bc/issue-90016-old-title');
  const t = ticket({ issue_id: 'ISSUE-90016', title: 'A brand new title', status: 'closed_deployed' });

  const actions = planWorktreeSweep(target, [t], DEFAULT_CONTRACT);
  assert.equal(actions[0]!.branch, 'bc/issue-90016-old-title');
  await applyWorktreeSweep(dir, actions, false, silentLog);
  assert.ok(!existsSync(wt));
  assert.ok(!branchesOf(dir).includes('bc/issue-90016-old-title'));
});

// CREW-1592: the builder is not always the releaser, and a branch whose worktree
// is already gone was reaped by nothing.
test('a deployed ticket with a local branch and no worktree ends with the branch gone', () => {
  const { dir, g } = repo();
  g('branch', 'issue-90020'); g('branch', 'tabl-90021-some-slug'); g('branch', 'v2'); g('branch', 'issue-90022');
  const tickets = [
    ticket({ issue_id: 'ISSUE-90020', status: 'closed_deployed' }),
    ticket({ issue_id: 'TABL-90021', status: 'closed_deployed', project_issue_prefix: 'TABL' }),
    ticket({ issue_id: 'ISSUE-90022', status: 'closed_wont_fix' }),
  ];
  const doomed = planLocalBranchCleanup(dir, 'main', tickets, DEFAULT_CONTRACT);
  assert.deepEqual(doomed.sort(), ['issue-90020', 'tabl-90021-some-slug']);
  assert.equal(applyLocalBranchCleanup(dir, doomed, false, silentLog), 2);
  assert.deepEqual(branchesOf(dir).sort(), ['issue-90022', 'main', 'v2']);
});

test('a deployed ticket\'s branch still checked out in a worktree is not planned for deletion here', () => {
  const { dir, g } = repo();
  withWorktree(dir, g, 90023);
  const t = ticket({ issue_id: 'ISSUE-90023', status: 'closed_deployed' });
  assert.deepEqual(planLocalBranchCleanup(dir, 'main', [t], DEFAULT_CONTRACT), []);
});

test('sweepCandidatesExist is false for a clean checkout and true for a ticket worktree or branch', () => {
  const { dir, g } = repo();
  assert.equal(sweepCandidatesExist(dir, 'main'), false);
  g('branch', 'feature-x');
  assert.equal(sweepCandidatesExist(dir, 'main'), false);
  g('branch', 'issue-90030');
  assert.equal(sweepCandidatesExist(dir, 'main'), true);
  const other = repo();
  withWorktree(other.dir, other.g, 90031, 'whatever');
  assert.equal(sweepCandidatesExist(other.dir, 'main'), true);
});

test('a clean worktree of a deployed ticket is swept even though this ship released nothing', async () => {
  // The sweep is driven by tickets and the checkout alone, never by a release.
  const { dir, g } = repo();
  const { target, wt } = withWorktree(dir, g, 90024);
  const t = ticket({ issue_id: 'ISSUE-90024', status: 'closed_deployed' });
  assert.equal(sweepCandidatesExist(dir, 'main'), true);
  await applyWorktreeSweep(dir, planWorktreeSweep(target, [t], DEFAULT_CONTRACT), false, silentLog);
  assert.ok(!existsSync(wt));
  assert.ok(!branchesOf(dir).includes('issue-90024'));
});

// CREW-2051: a refused worktree warns once, then lives on as a ship attention item.
test('a refused worktree warns once, stays an open item, and clears when it disappears', async () => {
  const { State } = await import('../src/state.ts');
  const { reconcileHeldWorktrees, openShipAttention } = await import('../src/ship-attention.ts');
  const { rmSync } = await import('node:fs');
  const { dir, g } = repo();
  const { target, wt } = withWorktree(dir, g, 90021);
  writeFileSync(join(wt, 'dirty.txt'), 'x');
  const state = new State(mkdtempSync(join(tmpdir(), 'crew-state-')));
  const t = ticket({ issue_id: 'ISSUE-90021', status: 'closed_deployed' });
  const warns: string[] = [];
  const infos: string[] = [];
  const log: SweepLog = { emit: (m) => infos.push(m), warn: (m) => warns.push(m) };
  const sweep = () => applyWorktreeSweep(
    dir, planWorktreeSweep(target, [t], DEFAULT_CONTRACT), false, log, 'origin', undefined, { state, repo: 'proj' },
  );

  const first = await sweep();
  assert.equal(first.refused.length, 1);
  const wtPath = first.refused[0]!; // git reports the realpath (/private/var on macOS)
  assert.equal(warns.length, 0, 'the first refusal is only recorded (CREW-3204)');
  assert.equal(openShipAttention(state).length, 0);
  await sweep();
  assert.equal(warns.length, 1);
  await sweep();
  assert.equal(warns.length, 1, 'repeat refusals are silent');

  const open = openShipAttention(state).filter((i) => i.kind === 'worktree_held');
  assert.equal(open.length, 1);
  assert.equal(open[0]!.held!.ticket, 'ISSUE-90021');
  assert.equal(open[0]!.held!.reason, 'uncommitted changes');
  assert.match(withHint(open[0]!.message, open[0]!.remedy), /crew drop 90021/);

  // Still refused: reconcile keeps it.
  reconcileHeldWorktrees(state, 'proj', log, new Set([wtPath]));
  assert.equal(openShipAttention(state).length, 1);

  rmSync(wt, { recursive: true, force: true });
  reconcileHeldWorktrees(state, 'proj', log);
  assert.equal(openShipAttention(state).filter((i) => i.kind === 'worktree_held').length, 0);
  assert.equal(infos.filter((m) => /is gone; clearing the hold/.test(m)).length, 1);
});

test('a held worktree re-warns when its reason changes and once per day', async () => {
  const { State } = await import('../src/state.ts');
  const { noteHeldWorktree, HELD_WORKTREE_REMINDER_MS } = await import('../src/ship-attention.ts');
  const state = new State(mkdtempSync(join(tmpdir(), 'crew-state-')));
  const h = { repo: 'proj', path: '/tmp/x-1', ticket: 'ISSUE-1', status: 'closed_deployed', reason: 'uncommitted changes' };
  const t0 = Date.parse('2026-10-20T00:00:00Z');
  assert.equal(noteHeldWorktree(state, h, t0), null);
  assert.equal(noteHeldWorktree(state, h, t0 + 120_000), 'first');
  assert.equal(noteHeldWorktree(state, { ...h, reason: 'unpushed commits' }, t0 + 240_000), 'changed');
  assert.equal(noteHeldWorktree(state, { ...h, reason: 'unpushed commits' }, t0 + 360_000), null);
  assert.equal(noteHeldWorktree(state, { ...h, reason: 'unpushed commits' }, t0 + 240_000 + HELD_WORKTREE_REMINDER_MS), 'reminder');
  assert.equal(noteHeldWorktree(state, { ...h, reason: 'unpushed commits' }, t0 + 240_000 + HELD_WORKTREE_REMINDER_MS + 1000), null);
});

// CREW-3204: a first refusal is recorded, not published.
test('a refusal published only after two sweeps or ten minutes, with since at the first refusal', async () => {
  const { State } = await import('../src/state.ts');
  const { noteHeldWorktree, openShipAttention, reconcileHeldWorktrees, HELD_WORKTREE_MIN_AGE_MS } = await import('../src/ship-attention.ts');
  const h = { repo: 'proj', path: '/tmp/x-2', ticket: 'ISSUE-2', status: 'verified', reason: 'uncommitted changes' };
  const t0 = Date.parse('2026-10-20T00:00:00Z');
  const held = (s: InstanceType<typeof State>) => openShipAttention(s).filter((i) => i.kind === 'worktree_held');

  // One sweep refused, the next clean: never an item, no warning.
  const a = new State(mkdtempSync(join(tmpdir(), 'crew-state-')));
  assert.equal(noteHeldWorktree(a, h, t0), null);
  assert.equal(held(a).length, 0);
  reconcileHeldWorktrees(a, 'proj', { emit: () => {} }, new Set());
  assert.equal(noteHeldWorktree(a, h, t0 + 60_000), null, 'the count restarted after the clean sweep');
  assert.equal(held(a).length, 0);

  // Two consecutive sweeps: published, since = first refusal.
  const b = new State(mkdtempSync(join(tmpdir(), 'crew-state-')));
  noteHeldWorktree(b, h, t0);
  assert.equal(noteHeldWorktree(b, h, t0 + 60_000), 'first');
  assert.equal(held(b)[0]!.since, new Date(t0).toISOString());

  // A changed reason restarts the count.
  const c = new State(mkdtempSync(join(tmpdir(), 'crew-state-')));
  noteHeldWorktree(c, h, t0);
  assert.equal(noteHeldWorktree(c, { ...h, reason: 'unpushed commits' }, t0 + 60_000), null);

  // Minimum age: a single later sighting past the age (pending file seeded by the first).
  const d = new State(mkdtempSync(join(tmpdir(), 'crew-state-')));
  const key = `worktree_held:${h.repo}:${h.path}`;
  d.pendingHeldWorktrees().persist({ [key]: { reason: h.reason, firstSeenAt: new Date(t0).toISOString(), sweeps: 0 } });
  assert.equal(noteHeldWorktree(d, h, t0 + HELD_WORKTREE_MIN_AGE_MS), 'first');
  assert.equal(held(d)[0]!.since, new Date(t0).toISOString());
});

test('a worktree whose ticket has a live run on this ship is left in place with no hold', async () => {
  const { State } = await import('../src/state.ts');
  const { openShipAttention } = await import('../src/ship-attention.ts');
  const { dir, g } = repo();
  const { target, wt } = withWorktree(dir, g, 90071);
  writeFileSync(join(wt, 'dirty.txt'), 'x');
  const stateDir = mkdtempSync(join(tmpdir(), 'crew-state-'));
  const state = new State(stateDir);
  mkdirSync(join(stateDir, 'streams'));
  // runIsAlive compares this with the pid's real start time (ps, 15s tolerance), and the test
  // process may have been running for longer than that: use its actual start, not now (CREW-3254).
  const ownStart = new Date(Date.now() - process.uptime() * 1000).toISOString();
  const sc = { pid: process.pid, ownerPid: process.pid, spawnedAt: ownStart, role: 'dev', route: 'main', ticket: 'PROJ-90071', ticketRecordId: 'r', model: 'm', toolchain: 't', harness: 'claude', provider: 'anthropic', eventsPath: '/tmp/e', promptSha: 'x' };
  writeFileSync(join(stateDir, 'streams', 'a.jsonl'), '');
  writeFileSync(join(stateDir, 'streams', 'a.jsonl.pid'), JSON.stringify(sc));
  const t = ticket({ issue_id: 'ISSUE-90071', status: 'verified' });
  const warns: string[] = [];
  const log: SweepLog = { emit: () => {}, warn: (m) => warns.push(m) };
  for (let i = 0; i < 3; i++) {
    const r = await applyWorktreeSweep(dir, planWorktreeSweep(target, [t], DEFAULT_CONTRACT), false, log, 'origin', undefined, { state, repo: 'proj' });
    assert.equal(r.refused.length, 0);
  }
  assert.ok(existsSync(wt));
  assert.equal(warns.length, 0);
  assert.equal(openShipAttention(state).length, 0);
  assert.deepEqual(state.pendingHeldWorktrees().previous(), {});
});

// CREW-2050: crew's own hand-back merge, suffixed/detached worktrees, failed removals.

/** Leaves `wt` mid-merge of `main` into its branch, conflicted, as refreshBranch does. */
function handBackMerge(dir: string, g: (...a: string[]) => Buffer, wt: string, branch: string) {
  const gw = (...a: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=T', ...a], { cwd: wt, stdio: 'pipe' });
  writeFileSync(join(wt, 'README.md'), 'branch side'); gw('commit', '-qam', 'branch');
  writeFileSync(join(dir, 'README.md'), 'main side'); g('-c', 'user.email=t@t', '-c', 'user.name=T', 'commit', '-qam', 'main moved');
  assert.throws(() => gw('merge', '--no-edit', 'main'));
  assert.ok(readFileSync(join(wt, 'README.md'), 'utf8').includes('<<<<<<<'));
  void branch;
}

test('a deployed ticket\'s hand-back merge is aborted and the worktree removed', async () => {
  const { dir, g } = repo();
  const { target, wt } = withWorktree(dir, g, 90040);
  handBackMerge(dir, g, wt, 'issue-90040');
  const t = ticket({ issue_id: 'ISSUE-90040', status: 'closed_deployed' });
  const messages: string[] = [];
  const r = await applyWorktreeSweep(dir, planWorktreeSweep(target, [t], DEFAULT_CONTRACT), false,
    { emit: (m) => messages.push(m), warn: () => {} }, 'origin', 'main');
  assert.equal(r.removed, 1);
  assert.ok(!existsSync(wt));
  assert.ok(messages.some((m) => /abandoned the hand-back merge/.test(m)));
});

test('a deployed ticket\'s hand-back merge with an earlier uncommitted edit is refused after the abort', async () => {
  const { dir, g } = repo();
  const { target, wt } = withWorktree(dir, g, 90041);
  writeFileSync(join(wt, 'mine.txt'), 'uncommitted');
  const gw = (...a: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=T', ...a], { cwd: wt, stdio: 'pipe' });
  writeFileSync(join(wt, 'README.md'), 'branch side'); gw('commit', '-qam', 'branch');
  writeFileSync(join(dir, 'README.md'), 'main side'); g('-c', 'user.email=t@t', '-c', 'user.name=T', 'commit', '-qam', 'main moved');
  assert.throws(() => gw('merge', '--no-edit', 'main'));
  const warnings: string[] = [];
  const t = ticket({ issue_id: 'ISSUE-90041', status: 'closed_deployed' });
  const r = await applyWorktreeSweep(dir, planWorktreeSweep(target, [t], DEFAULT_CONTRACT), false,
    { emit: () => {}, warn: (m) => warnings.push(m) }, 'origin', 'main');
  assert.equal(r.removed, 0);
  assert.ok(existsSync(join(wt, 'mine.txt')));
  assert.match(warnings.join('\n'), /uncommitted changes/);
});

test('a verified ticket\'s hand-back merge is left alone', async () => {
  const { dir, g } = repo();
  const { target, wt } = withWorktree(dir, g, 90042);
  handBackMerge(dir, g, wt, 'issue-90042');
  const t = ticket({ issue_id: 'ISSUE-90042', status: 'verified' });
  const r = await applyWorktreeSweep(dir, planWorktreeSweep(target, [t], DEFAULT_CONTRACT), false, silentLog, 'origin', 'main');
  assert.equal(r.removed, 0);
  assert.ok(existsSync(wt));
  assert.ok(readFileSync(join(wt, 'README.md'), 'utf8').includes('<<<<<<<'));
});

test('a clean detached worktree with a -qa suffix is swept for a deployed ticket only', async () => {
  const { dir, g } = repo();
  const parent = mkdtempSync(join(tmpdir(), 'crew-sweep-parent-'));
  const done = join(parent, 'proj-issue-90050-qa');
  const open = join(parent, 'proj-issue-90051-qa');
  g('worktree', 'add', '-q', '--detach', done); g('worktree', 'add', '-q', '--detach', open);
  const target = { name: 'proj', dir };
  const tickets = [
    ticket({ issue_id: 'ISSUE-90050', status: 'closed_deployed' }),
    ticket({ issue_id: 'ISSUE-90051', status: 'in_progress' }),
  ];
  assert.deepEqual(worktreeTicketNumbers(target).sort(), ['90050', '90051']);
  const r = await applyWorktreeSweep(dir, planWorktreeSweep(target, tickets, DEFAULT_CONTRACT), false, silentLog);
  assert.equal(r.removed, 1);
  assert.ok(!existsSync(done));
  assert.ok(existsSync(open));
});

test('a worktree on the ticket\'s branch is swept whatever its directory is called', async () => {
  const { dir, g } = repo();
  const parent = mkdtempSync(join(tmpdir(), 'crew-sweep-parent-'));
  const wt = join(parent, 'scratch');
  g('worktree', 'add', '-q', '-b', 'issue-90052', wt);
  const target = { name: 'proj', dir };
  assert.deepEqual(worktreeTicketNumbers(target), ['90052']);
  const t = ticket({ issue_id: 'ISSUE-90052', status: 'closed_deployed' });
  const r = await applyWorktreeSweep(dir, planWorktreeSweep(target, [t], DEFAULT_CONTRACT), false, silentLog);
  assert.equal(r.removed, 1);
  assert.ok(!existsSync(wt));
});

test('a failing worktree remove warns, is not counted and keeps the branch', async () => {
  const { dir, g } = repo();
  const { target, wt } = withWorktree(dir, g, 90053);
  const t = ticket({ issue_id: 'ISSUE-90053', status: 'closed_deployed' });
  const actions = planWorktreeSweep(target, [t], DEFAULT_CONTRACT);
  // Locked worktrees are refused by a single --force.
  g('worktree', 'lock', wt);
  const warnings: string[] = []; const emitted: string[] = [];
  const r = await applyWorktreeSweep(dir, actions, false, { emit: (m) => emitted.push(m), warn: (m) => warnings.push(m) });
  assert.equal(r.removed, 0);
  assert.ok(existsSync(wt));
  assert.ok(branchesOf(dir).includes('issue-90053'));
  assert.match(warnings.join('\n'), /not removing worktree .*could not remove it/);
  assert.ok(!emitted.some((m) => /removed worktree/.test(m)));
});

test('an unregistered sibling directory of a deployed ticket is reported, not deleted', () => {
  const parent = mkdtempSync(join(tmpdir(), 'crew-sweep-orphan-'));
  const dir = join(parent, 'proj');
  mkdirSync(dir);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  const orphan = join(parent, 'proj-tabl-90060'); mkdirSync(orphan);
  mkdirSync(join(parent, 'proj-tabl-90061'));
  mkdirSync(join(parent, 'other-tabl-90060'));
  const target = { name: 'proj', dir };
  assert.deepEqual(worktreeTicketNumbers(target).sort(), ['90060', '90061']);
  assert.equal(sweepCandidatesExist(dir, 'main'), true);
  const tickets = [ticket({ issue_id: 'TABL-90060', status: 'closed_deployed' }), ticket({ issue_id: 'TABL-90061', status: 'in_progress' })];
  assert.deepEqual(orphanedWorktreeDirs(target, tickets, DEFAULT_CONTRACT), [orphan]);
  assert.ok(existsSync(orphan));
});

// CREW-2051: the CREW-2050 warn sites (failed removal, orphaned directory) are once-then-silent too.
test('a failing remove and an orphaned directory warn once, not every cycle', async () => {
  const { State } = await import('../src/state.ts');
  const { openShipAttention } = await import('../src/ship-attention.ts');
  const { dir, g } = repo();
  const { target, wt } = withWorktree(dir, g, 90054);
  g('worktree', 'lock', wt);
  const state = new State(mkdtempSync(join(tmpdir(), 'crew-state-')));
  const t = ticket({ issue_id: 'ISSUE-90054', status: 'closed_deployed' });
  const warns: string[] = [];
  const log: SweepLog = { emit: () => undefined, warn: (m) => warns.push(m) };
  for (let i = 0; i < 3; i++) {
    const r = await applyWorktreeSweep(dir, planWorktreeSweep(target, [t], DEFAULT_CONTRACT), false, log, 'origin', undefined, { state, repo: 'proj' });
    assert.equal(r.refused.length, 1);
  }
  assert.equal(warns.length, 1);
  assert.equal(openShipAttention(state).find((i) => i.kind === 'worktree_held')!.held!.reason, 'removal failed');

  const orphan = join(dirname(dir), `${basename(dir)}-tabl-90055`);
  mkdirSync(orphan);
  const owarns: string[] = [];
  const olog: SweepLog = { emit: () => undefined, warn: (m) => owarns.push(m) };
  for (let i = 0; i < 3; i++) warnOrphanedWorktreeDirs([orphan], olog, { state, repo: 'proj' });
  assert.equal(owarns.length, 1);
  assert.equal(openShipAttention(state).filter((i) => i.kind === 'worktree_held').length, 2);
});

test('a draft ticket (a periscope): the clean worktree and its branch are left alone, and reported', async () => {
  const { draftWorktrees } = await import('../src/worktree-sweep.ts');
  const { dir, g } = repo();
  const { target, wt } = withWorktree(dir, g, 90012);
  const t = ticket({ issue_id: 'ISSUE-90012', status: 'draft' });

  assert.deepEqual(planWorktreeSweep(target, [t], DEFAULT_CONTRACT), []);
  assert.deepEqual(draftWorktrees(target, [t], DEFAULT_CONTRACT).map((k) => realpathSync(k.path)), [realpathSync(wt)]);
  assert.deepEqual(draftWorktrees(target, [ticket({ issue_id: 'ISSUE-90012', status: 'closed_deployed' })], DEFAULT_CONTRACT), []);
  assert.ok(existsSync(wt));
  assert.ok(branchesOf(dir).includes('issue-90012'));
});

test('the ticket is handed to the callback once its pushed branch is deleted from the remote, and not when it is kept (CREW-3255)', async () => {
  const { dir, g } = repo();
  const bare = mkdtempSync(join(tmpdir(), 'crew-sweep-bare-'));
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main'], { cwd: bare, stdio: 'pipe' });
  g('remote', 'add', 'origin', bare);
  g('push', '-q', 'origin', 'main');
  const { target } = withWorktree(dir, g, 90021);
  g('push', '-q', 'origin', 'issue-90021');
  const cleared: string[] = [];
  const t = ticket({ issue_id: 'ISSUE-90021', status: 'closed_deployed' });
  await applyWorktreeSweep(dir, planWorktreeSweep(target, [t], DEFAULT_CONTRACT), false, silentLog, 'origin', 'main', undefined, async (x) => { cleared.push(x.issue_id); });
  assert.deepEqual(cleared, ['ISSUE-90021']);
  assert.equal(execFileSync('git', ['branch', '--list', 'issue-90021'], { cwd: bare, encoding: 'utf8' }).trim(), '');

  const { target: kept } = withWorktree(dir, g, 90022);
  g('push', '-q', 'origin', 'issue-90022');
  const k = ticket({ issue_id: 'ISSUE-90022', status: 'closed_wont_fix' });
  await applyWorktreeSweep(dir, planWorktreeSweep(kept, [k], DEFAULT_CONTRACT), false, silentLog, 'origin', 'main', undefined, async (x) => { cleared.push(x.issue_id); });
  assert.deepEqual(cleared, ['ISSUE-90021']);
});

// CREW-4448: the symbol service folder goes with the worktree, and only when the worktree does.
test('the sweep reports the ticket number of each worktree it removes, and of none it keeps', async () => {
  const { dir, g } = repo();
  const { target } = withWorktree(dir, g, 90009);
  const dirty = withWorktree(dir, g, 90010);
  writeFileSync(join(dirty.wt, 'wip.txt'), 'x');
  const tickets = [ticket({ issue_id: 'ISSUE-90009' }), ticket({ issue_id: 'ISSUE-90010' })];
  const removed: string[] = [];
  const sweep = (dryRun: boolean) => applyWorktreeSweep(dir, planWorktreeSweep(target, tickets, DEFAULT_CONTRACT), dryRun, silentLog,
    'origin', undefined, undefined, undefined, (n) => removed.push(n));
  await sweep(true);
  assert.deepEqual(removed, []);
  await sweep(false);
  assert.deepEqual(removed, ['90009']);
});
