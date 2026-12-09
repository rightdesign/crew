import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { resolveRepoConfig } from '../src/repo-config.ts';
import { planRunWorktree, applyRunWorktree, finishRunWorktree, planIsUsable, describeRunWorktreePlan } from '../src/run-worktree.ts';
import type { Ticket } from '../src/tracker.ts';

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A primary checkout `repo` with an origin; `other` is a second clone used to push as "another ship". */
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'runwt-')));
  const dir = join(root, 'repo');
  const bare = join(root, 'origin.git');
  sh(root, 'init', '-q', '-b', 'main', dir);
  sh(dir, 'config', 'user.email', 't@example.com');
  sh(dir, 'config', 'user.name', 't');
  writeFileSync(join(dir, 'a.txt'), 'a');
  sh(dir, 'add', '.');
  sh(dir, 'commit', '-qm', 'base');
  sh(root, 'init', '-q', '--bare', bare);
  sh(dir, 'remote', 'add', 'origin', bare);
  sh(dir, 'push', '-q', 'origin', 'main');
  const other = join(root, 'other');
  sh(root, 'clone', '-q', bare, other);
  sh(other, 'config', 'user.email', 't@example.com');
  sh(other, 'config', 'user.name', 't');
  return { root, dir, bare, other };
}

const cfg = (dir: string, handoff?: string) =>
  resolveRepoConfig(null, handoff ? { hooks: { handoff } } : undefined, dir);
// CREW-4416: high enough that none of the ticket's derived ports (10000+n and up) can exist,
// so `finishRunWorktree` never finds, or kills, another test's listener.
const ticket = (): Ticket => ({
  id: 'row-90009', issue_id: 'ISSUE-90009', issue_tag: 'CREW-90009', project_issue_prefix: 'CREW',
  status: 'in_progress', assignee_id: null, updated_at: '2026-01-01T00:00:00Z',
}) as Ticket;

/** Another ship pushes `crew-90009` with one commit. */
function pushFromElsewhere(other: string, file = 'b.txt') {
  sh(other, 'checkout', '-q', '-b', 'crew-90009');
  writeFileSync(join(other, file), 'b');
  sh(other, 'add', '.');
  sh(other, 'commit', '-qm', 'work');
  sh(other, 'push', '-q', 'origin', 'crew-90009');
}

test('no worktree and no remote branch: a fresh start from origin/base, nothing addressed to anyone', () => {
  const { dir } = fixture();
  const plan = planRunWorktree(dir, cfg(dir), ticket(), 'dev');
  assert.equal(plan.action, 'cut-fresh');
  const path = applyRunWorktree(dir, cfg(dir), plan)!;
  assert.ok(existsSync(join(path, 'a.txt')));
  assert.equal(sh(path, 'rev-parse', '--abbrev-ref', 'HEAD'), 'crew-90009');
});

test('a branch built and pushed on another ship is cut from the remote, tracking it', () => {
  const { dir, other } = fixture();
  pushFromElsewhere(other);
  const plan = planRunWorktree(dir, cfg(dir), ticket(), 'dev');
  assert.equal(plan.action, 'cut-remote');
  const path = applyRunWorktree(dir, cfg(dir), plan)!;
  assert.ok(existsSync(join(path, 'b.txt')));
  assert.equal(sh(path, 'rev-parse', '--abbrev-ref', '@{upstream}'), 'origin/crew-90009');
});

test('a clean stale worktree is reset to the remote tip', () => {
  const { dir, other } = fixture();
  pushFromElsewhere(other);
  const first = applyRunWorktree(dir, cfg(dir), planRunWorktree(dir, cfg(dir), ticket(), 'dev'))!;
  writeFileSync(join(other, 'c.txt'), 'c');
  sh(other, 'add', '.');
  sh(other, 'commit', '-qm', 'more');
  sh(other, 'push', '-q', 'origin', 'crew-90009');
  const plan = planRunWorktree(dir, cfg(dir), ticket(), 'dev');
  assert.equal(plan.action, 'reset');
  applyRunWorktree(dir, cfg(dir), plan);
  assert.ok(existsSync(join(first, 'c.txt')));
});

test('a dirty worktree is left alone', () => {
  const { dir, other } = fixture();
  pushFromElsewhere(other);
  const path = applyRunWorktree(dir, cfg(dir), planRunWorktree(dir, cfg(dir), ticket(), 'dev'))!;
  writeFileSync(join(path, 'wip.txt'), 'x');
  const plan = planRunWorktree(dir, cfg(dir), ticket(), 'dev');
  assert.equal(plan.action, 'leave-dirty');
  assert.equal(applyRunWorktree(dir, cfg(dir), plan), null);
  assert.ok(existsSync(join(path, 'wip.txt')));
});

test('a worktree with unpushed commits is never reset or re-cut', () => {
  const { dir } = fixture();
  const path = applyRunWorktree(dir, cfg(dir), planRunWorktree(dir, cfg(dir), ticket(), 'dev'))!;
  writeFileSync(join(path, 'mine.txt'), 'm');
  sh(path, 'add', '.');
  sh(path, 'commit', '-qm', 'local work');
  const plan = planRunWorktree(dir, cfg(dir), ticket(), 'dev');
  assert.equal(plan.action, 'leave-unpushed');
  assert.ok(existsSync(join(path, 'mine.txt')));
});

test('a work-free worktree whose branch is gone from origin is re-cut from base', () => {
  const { dir } = fixture();
  const path = applyRunWorktree(dir, cfg(dir), planRunWorktree(dir, cfg(dir), ticket(), 'dev'))!;
  sh(dir, 'commit', '-q', '--allow-empty', '-m', 'base moved');
  sh(dir, 'push', '-q', 'origin', 'main');
  const plan = planRunWorktree(dir, cfg(dir), ticket(), 'dev');
  assert.equal(plan.action, 'recut');
  applyRunWorktree(dir, cfg(dir), plan);
  assert.equal(sh(path, 'rev-parse', 'HEAD'), sh(dir, 'rev-parse', 'origin/main'));
});

test('the worktree is removed after the push when the repo has no handoff hook', async () => {
  const { dir } = fixture();
  const path = applyRunWorktree(dir, cfg(dir), planRunWorktree(dir, cfg(dir), ticket(), 'dev'))!;
  const o = await finishRunWorktree(dir, cfg(dir), 'crew-90009');
  assert.equal(o.kind, 'removed');
  assert.equal(existsSync(path), false);
});

test('the worktree is kept when a handoff hook serves from it', async () => {
  const { dir } = fixture();
  const path = applyRunWorktree(dir, cfg(dir, 'echo url'), planRunWorktree(dir, cfg(dir, 'echo url'), ticket(), 'dev'))!;
  const o = await finishRunWorktree(dir, cfg(dir, 'echo url'), 'crew-90009');
  assert.equal(o.kind, 'kept-handoff');
  assert.ok(existsSync(path));
});

test('a dirty worktree is never removed at the end of a run', async () => {
  const { dir } = fixture();
  const path = applyRunWorktree(dir, cfg(dir), planRunWorktree(dir, cfg(dir), ticket(), 'dev'))!;
  writeFileSync(join(path, 'wip.txt'), 'x');
  const o = await finishRunWorktree(dir, cfg(dir), 'crew-90009');
  assert.equal(o.kind, 'kept-dirty');
  assert.ok(existsSync(path));
});

test('a worktree holding commits that are not on the remote is never removed (CREW-1405)', async () => {
  const { dir } = fixture();
  const path = applyRunWorktree(dir, cfg(dir), planRunWorktree(dir, cfg(dir), ticket(), 'qa'))!;
  writeFileSync(join(path, 'wip.txt'), 'x');
  sh(path, 'add', '.');
  sh(path, '-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-qm', 'local only');
  const o = await finishRunWorktree(dir, cfg(dir), 'crew-90009');
  assert.equal(o.kind, 'kept-unpushed');
  assert.ok(existsSync(path));
});

test('a dirty worktree is resumed, not left, when the runner recorded an interrupted run on this seat (CREW-1775)', () => {
  const { dir, other } = fixture();
  pushFromElsewhere(other);
  const path = applyRunWorktree(dir, cfg(dir), planRunWorktree(dir, cfg(dir), ticket(), 'dev'))!;
  writeFileSync(join(path, 'wip.txt'), 'x');
  const plan = planRunWorktree(dir, cfg(dir), ticket(), 'dev', { resumeInterrupted: true });
  assert.equal(plan.action, 'resume-dirty');
  assert.equal(planIsUsable(plan), true);
  assert.match(describeRunWorktreePlan(plan), /uncommitted changes from this seat's previous run \(interrupted\) — resuming/);
  assert.equal(applyRunWorktree(dir, cfg(dir), plan), path);
  assert.ok(existsSync(join(path, 'wip.txt')), 'the uncommitted work is untouched');
});

test('a slashed branch name is cut beside the checkout, and found again (CREW-4417)', () => {
  const { root, dir } = fixture();
  const slashed = resolveRepoConfig(null, { branch: { name: 'feature/{number}' } }, dir);
  const path = applyRunWorktree(dir, slashed, planRunWorktree(dir, slashed, ticket(), 'dev'))!;
  assert.equal(path, join(root, 'repo-feature-90009'));
  assert.equal(sh(path, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feature/90009');
  writeFileSync(join(path, 'wip.txt'), 'x');
  const again = planRunWorktree(dir, slashed, ticket(), 'dev');
  assert.equal(again.action, 'leave-dirty');
  assert.equal(again.path, path);
});

// CREW-4399: on a board whose tag numbers differ from its `issue_id` numbers, a trailing number can name two tickets.
const numbered = (issue_id: string, tag: string): Ticket =>
  ({ ...ticket(), id: `row-${tag}`, issue_id, issue_tag: tag, project_issue_prefix: tag.split('-')[0]! }) as Ticket;

/** A worktree of `dir` beside it, on a branch of its own. */
function worktreeAt(root: string, dir: string, name: string, branch = name) {
  const path = join(root, name);
  sh(dir, 'worktree', 'add', '-q', '-b', branch, path);
  return path;
}

test("another ticket's worktree is never reused for a ticket that shares its number", () => {
  const { root, dir } = fixture();
  const other = worktreeAt(root, dir, 'repo-abc-50');
  const plan = planRunWorktree(dir, cfg(dir), numbered('ISSUE-50', 'ZED-50'), 'dev', { numberShared: true });
  assert.equal(plan.action, 'cut-fresh');
  assert.notEqual(plan.path, other);
});

test('with nothing known about the board, a directory sharing only the number is not reused', () => {
  const { root, dir } = fixture();
  worktreeAt(root, dir, 'repo-abc-50');
  assert.equal(planRunWorktree(dir, cfg(dir), numbered('ISSUE-50', 'ZED-50'), 'dev').action, 'cut-fresh');
});

test("a directory ending in the tag is not taken when it may be the default name of another ticket's issue number", () => {
  const { root, dir } = fixture();
  // ISSUE-900 / ZED-50 cuts `repo-zed-900` by default; ISSUE-77 / ZED-900 must not take it.
  worktreeAt(root, dir, 'repo-zed-900', 'zed-900');
  const plan = planRunWorktree(dir, cfg(dir), numbered('ISSUE-77', 'ZED-900'), 'dev', { numberShared: true });
  assert.equal(plan.action, 'cut-fresh');
  assert.equal(plan.branch, 'zed-77');
});

test('a directory named only by the number is reused when no other ticket carries it', () => {
  const { root, dir } = fixture();
  const own = worktreeAt(root, dir, 'repo-old-50');
  const plan = planRunWorktree(dir, cfg(dir), numbered('ISSUE-50', 'ZED-50'), 'dev', { numberShared: false });
  assert.equal(plan.path, own);
});

test("a worktree holding the ticket's own branch is found whatever the directory is called", () => {
  const { root, dir } = fixture();
  const own = worktreeAt(root, dir, 'scratch', 'zed-50');
  const plan = planRunWorktree(dir, cfg(dir), numbered('ISSUE-50', 'ZED-50'), 'dev', { numberShared: true });
  assert.equal(plan.path, own);
});

test("the primary checkout is never taken for the ticket's worktree, even on the ticket's branch", () => {
  const { dir } = fixture();
  sh(dir, 'checkout', '-q', '-b', 'zed-50');
  const plan = planRunWorktree(dir, cfg(dir), numbered('ISSUE-50', 'ZED-50'), 'dev', { numberShared: true });
  assert.notEqual(plan.path, dir);
});

// CREW-4425: the directory of a slug-after-number branch does not end in the ticket number.
test('a pushed worktree whose directory ends in the slug is reused, even after a retitle', () => {
  const { root, dir } = fixture();
  const slugged = resolveRepoConfig(null, { branch: { name: 'issue-{number}-{slug}' } }, dir);
  const titled = (title: string): Ticket => ({ ...ticket(), title }) as Ticket;
  const path = applyRunWorktree(dir, slugged, planRunWorktree(dir, slugged, titled('Fix login'), 'dev'))!;
  assert.equal(path, join(root, 'repo-issue-90009-fix-login'));
  writeFileSync(join(path, 'mine.txt'), 'm');
  sh(path, 'add', '.');
  sh(path, 'commit', '-qm', 'work');
  sh(path, 'push', '-q', 'origin', 'HEAD');
  for (const title of ['Fix login', 'Fix the sign-in page']) {
    const again = planRunWorktree(dir, slugged, titled(title), 'dev');
    assert.equal(again.action, 'reuse');
    assert.equal(applyRunWorktree(dir, slugged, again), path);
  }
});

test('a worktree at the old nested path of a slashed branch is found by its branch, unpushed work kept (CREW-4425)', () => {
  const { root, dir } = fixture();
  const slashed = resolveRepoConfig(null, { branch: { name: 'feature/{number}-{slug}' } }, dir);
  const titled = { ...ticket(), title: 'Fix login' } as Ticket;
  const nested = join(root, 'repo-feature', '90009-fix-login');
  sh(dir, 'worktree', 'add', '-q', '-b', 'feature/90009-fix-login', nested);
  sh(nested, 'commit', '-q', '--allow-empty', '-m', 'unpushed');
  const plan = planRunWorktree(dir, slashed, titled, 'dev');
  assert.equal(plan.action, 'leave-unpushed');
  assert.equal(plan.path, nested);
});
