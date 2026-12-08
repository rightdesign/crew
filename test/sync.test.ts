import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, utimesSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  syncState, fastForward, worktrees, fetchRemote, status, refreshBaseBranch, baseBranchUnsafe, describeUnsafeBase, syncPassengerCheckout,
  acquireCheckoutLock, checkoutLockPath,
} from '../src/git.ts';
import { baseStaleKey, recheckBaseStops, openShipAttention } from '../src/ship-attention.ts';
import { State } from '../src/state.ts';

/** A bare remote and two clones — "the reviewer" and "the ship". */
function world() {
  const root = mkdtempSync(join(tmpdir(), 'crew-sync-'));
  const bare = join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  const mk = (name: string) => {
    const d = join(root, name);
    execFileSync('git', ['clone', '-q', bare, d]);
    execFileSync('git', ['config', 'user.email', 't@t'], { cwd: d });
    execFileSync('git', ['config', 'user.name', 'T'], { cwd: d });
    return { d, g: (...a: string[]) => execFileSync('git', a, { cwd: d, stdio: 'pipe' }) };
  };
  const ship = mk('ship');
  writeFileSync(join(ship.d, 'README.md'), 'x'); ship.g('add', '.'); ship.g('commit', '-qm', 'base');
  ship.g('push', '-q', 'origin', 'main');
  const reviewer = mk('reviewer');
  return { ship, reviewer };
}

test('a branch level with its upstream needs nothing', () => {
  const { ship } = world();
  ship.g('checkout', '-qb', 'issue-1');
  ship.g('push', '-q', '-u', 'origin', 'issue-1');
  const s = syncState(ship.d, 'issue-1');
  assert.equal(s.behind, 0);
  assert.equal(s.canFastForward, false);
  assert.match(s.detail, /level with origin\/issue-1/);
});

test('a reviewer\'s commits are taken automatically when the tree is clean', () => {
  const { ship, reviewer } = world();
  ship.g('checkout', '-qb', 'issue-2');
  writeFileSync(join(ship.d, 'a.txt'), '1'); ship.g('add', '.'); ship.g('commit', '-qm', 'crew work (ISSUE-2)');
  ship.g('push', '-q', '-u', 'origin', 'issue-2');

  // a reviewer pushes their own fix on top
  reviewer.g('fetch', '-q', 'origin');
  reviewer.g('checkout', '-qb', 'issue-2', 'origin/issue-2');
  writeFileSync(join(reviewer.d, 'b.txt'), '2'); reviewer.g('add', '.');
  reviewer.g('commit', '-qm', 'reviewer fix');
  reviewer.g('push', '-q', 'origin', 'issue-2');

  fetchRemote(ship.d);
  const before = syncState(ship.d, 'issue-2');
  assert.equal(before.behind, 1);
  assert.equal(before.canFastForward, true);
  assert.match(before.detail, /1 behind.*fast-forwardable/);

  assert.equal(fastForward(ship.d, 'issue-2'), true);
  assert.equal(syncState(ship.d, 'issue-2').behind, 0);
});

test('a dirty worktree is never touched, however far behind', () => {
  const { ship, reviewer } = world();
  ship.g('checkout', '-qb', 'issue-3');
  ship.g('push', '-q', '-u', 'origin', 'issue-3');
  reviewer.g('fetch', '-q', 'origin');
  reviewer.g('checkout', '-qb', 'issue-3', 'origin/issue-3');
  writeFileSync(join(reviewer.d, 'c.txt'), '1'); reviewer.g('add', '.');
  reviewer.g('commit', '-qm', 'theirs'); reviewer.g('push', '-q', 'origin', 'issue-3');
  fetchRemote(ship.d);

  writeFileSync(join(ship.d, 'uncommitted.txt'), 'mine');   // work in progress
  const s = syncState(ship.d, 'issue-3');
  assert.equal(s.behind, 1);
  assert.equal(s.dirty, true);
  assert.equal(s.canFastForward, false);
  assert.match(s.detail, /worktree is dirty — not touching it/);
  assert.equal(fastForward(ship.d, 'issue-3'), false);
});

test('divergence is reported for a human, never merged on their behalf', () => {
  const { ship, reviewer } = world();
  ship.g('checkout', '-qb', 'issue-4');
  ship.g('push', '-q', '-u', 'origin', 'issue-4');
  reviewer.g('fetch', '-q', 'origin');
  reviewer.g('checkout', '-qb', 'issue-4', 'origin/issue-4');
  writeFileSync(join(reviewer.d, 'r.txt'), '1'); reviewer.g('add', '.');
  reviewer.g('commit', '-qm', 'theirs'); reviewer.g('push', '-q', 'origin', 'issue-4');
  writeFileSync(join(ship.d, 's.txt'), '1'); ship.g('add', '.'); ship.g('commit', '-qm', 'ours');
  fetchRemote(ship.d);

  const s = syncState(ship.d, 'issue-4');
  assert.equal(s.ahead, 1);
  assert.equal(s.behind, 1);
  assert.equal(s.canFastForward, false);
  assert.match(s.detail, /diverged.*needs a human/);
  assert.equal(fastForward(ship.d, 'issue-4'), false);
});

test('a branch tracking nothing is left alone', () => {
  const { ship } = world();
  ship.g('checkout', '-qb', 'local-only');
  const s = syncState(ship.d, 'local-only');
  assert.equal(s.upstream, null);
  assert.equal(s.canFastForward, false);
  assert.match(s.detail, /tracks no remote branch/);
});

test('worktrees are enumerated with their branches', () => {
  const { ship } = world();
  const wt = join(mkdtempSync(join(tmpdir(), 'crew-wt-')), 'issue-9');
  ship.g('worktree', 'add', '-q', '-b', 'issue-9', wt);
  const list = worktrees(ship.d);
  assert.ok(list.some((w) => w.branch === 'issue-9' && !w.prunable));
  assert.ok(list.some((w) => w.branch === 'main' && !w.prunable));
});

test('a worktree deleted from disk without `git worktree remove` is flagged prunable, not crashed on', () => {
  const { ship } = world();
  const wtRoot = mkdtempSync(join(tmpdir(), 'crew-wt-'));
  const wt = join(wtRoot, 'issue-820');
  ship.g('worktree', 'add', '-q', '-b', 'issue-820', wt);
  execFileSync('rm', ['-rf', wt]); // simulate someone `rm -rf`ing the worktree by hand (ISSUE-820)
  const list = worktrees(ship.d);
  const stale = list.find((w) => w.branch === 'issue-820');
  assert.ok(stale, 'the stale worktree stays registered until `git worktree prune`');
  assert.equal(stale!.prunable, true);
  assert.equal(existsSync(stale!.path), false);
});

/* ── refreshBaseBranch: the PRIMARY checkout's own base branch, not a
   worktree's — used both by the release phase before deciding what to
   release, and by `crew sync` before an agent cuts a new ticket's worktree
   from it (ISSUE-635). ── */

test('refreshBaseBranch fast-forwards the primary checkout when another ship pushed to base', () => {
  const { ship, reviewer } = world();
  writeFileSync(join(reviewer.d, 'elsewhere.txt'), '1'); reviewer.g('add', '.');
  reviewer.g('commit', '-qm', 'another ship shipped this'); reviewer.g('push', '-q', 'origin', 'main');

  const r = refreshBaseBranch(ship.d, 'origin', 'main');
  assert.equal(r.action, 'fast-forwarded');
  assert.match(r.detail, /fast-forwarded main to origin\/main/);
  assert.equal(
    execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ship.d, encoding: 'utf8' }).trim(),
    execFileSync('git', ['rev-parse', 'origin/main'], { cwd: ship.d, encoding: 'utf8' }).trim(),
  );
});

test('refreshBaseBranch is a dry-run no-op that only reports what it would do', () => {
  const { ship, reviewer } = world();
  writeFileSync(join(reviewer.d, 'elsewhere.txt'), '1'); reviewer.g('add', '.');
  reviewer.g('commit', '-qm', 'another ship shipped this'); reviewer.g('push', '-q', 'origin', 'main');
  const before = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ship.d, encoding: 'utf8' }).trim();

  const r = refreshBaseBranch(ship.d, 'origin', 'main', true);
  assert.equal(r.action, 'would-fast-forward');
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ship.d, encoding: 'utf8' }).trim(), before);
});

/** One commit from elsewhere on origin/main, writing `file`. */
function pushElsewhere(reviewer: ReturnType<typeof world>['reviewer'], file = 'elsewhere.txt') {
  writeFileSync(join(reviewer.d, file), 'theirs'); reviewer.g('add', '.');
  reviewer.g('commit', '-qm', 'another ship shipped this'); reviewer.g('push', '-q', 'origin', 'main');
}

test('refreshBaseBranch fast-forwards past a stray untracked file, leaving it in place (CREW-4386)', () => {
  const { ship, reviewer } = world();
  pushElsewhere(reviewer);
  writeFileSync(join(ship.d, 'stray.png'), 'mine');

  const r = refreshBaseBranch(ship.d, 'origin', 'main');
  assert.equal(r.action, 'fast-forwarded');
  assert.equal(readFileSync(join(ship.d, 'stray.png'), 'utf8'), 'mine');
  assert.equal(readFileSync(join(ship.d, 'elsewhere.txt'), 'utf8'), 'theirs');
});

test('refreshBaseBranch reports a stale base, never overwriting an untracked file in the way (CREW-4386)', () => {
  const { ship, reviewer } = world();
  pushElsewhere(reviewer);
  writeFileSync(join(ship.d, 'elsewhere.txt'), 'mine');

  const r = refreshBaseBranch(ship.d, 'origin', 'main');
  assert.equal(r.action, 'stale');
  assert.match(r.detail, /1 behind origin\/main.*elsewhere\.txt/);
  assert.equal(baseBranchUnsafe(r), false, 'worktrees are cut from origin, so this stops nothing');
  assert.equal(readFileSync(join(ship.d, 'elsewhere.txt'), 'utf8'), 'mine');
});

test('refreshBaseBranch never touches uncommitted changes to tracked files, and says the base is behind (CREW-4386)', () => {
  const { ship, reviewer } = world();
  pushElsewhere(reviewer);
  const tracked = execFileSync('git', ['ls-files'], { cwd: ship.d, encoding: 'utf8' }).split('\n')[0]!;
  writeFileSync(join(ship.d, tracked), 'wip');
  const before = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ship.d, encoding: 'utf8' }).trim();

  const r = refreshBaseBranch(ship.d, 'origin', 'main');
  assert.equal(r.action, 'stale');
  assert.match(r.detail, /uncommitted changes/);
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ship.d, encoding: 'utf8' }).trim(), before);
  assert.equal(readFileSync(join(ship.d, tracked), 'utf8'), 'wip');
});

test('refreshBaseBranch says a checkout on another branch is behind the base (CREW-4386)', () => {
  const { ship, reviewer } = world();
  ship.g('checkout', '-qb', 'side');
  assert.equal(refreshBaseBranch(ship.d, 'origin', 'main').action, 'not-applicable', 'nothing to take yet');
  pushElsewhere(reviewer);

  const r = refreshBaseBranch(ship.d, 'origin', 'main');
  assert.equal(r.action, 'stale');
  assert.match(r.detail, /on side.*1 behind origin\/main/);
});

test('refreshBaseBranch with uncommitted changes and nothing to take says nothing (CREW-4386)', () => {
  const { ship } = world();
  const tracked = execFileSync('git', ['ls-files'], { cwd: ship.d, encoding: 'utf8' }).split('\n')[0]!;
  writeFileSync(join(ship.d, tracked), 'wip');
  assert.equal(refreshBaseBranch(ship.d, 'origin', 'main').action, 'level');
});

test('refreshBaseBranch reports divergence rather than merging on anyone\'s behalf', () => {
  const { ship, reviewer } = world();
  writeFileSync(join(reviewer.d, 'theirs.txt'), '1'); reviewer.g('add', '.');
  reviewer.g('commit', '-qm', 'theirs'); reviewer.g('push', '-q', 'origin', 'main');
  writeFileSync(join(ship.d, 'ours.txt'), '1'); ship.g('add', '.'); ship.g('commit', '-qm', 'ours');

  const r = refreshBaseBranch(ship.d, 'origin', 'main');
  assert.equal(r.action, 'diverged');
  assert.match(r.detail, /diverged from origin\/main/);
});

test('a base with local commits is unsafe to cut from, but level and fast-forwarded outcomes are not', () => {
  const a = world();
  writeFileSync(join(a.ship.d, 'ours.txt'), '1'); a.ship.g('add', '.'); a.ship.g('commit', '-qm', 'ours');
  const r = refreshBaseBranch(a.ship.d, 'origin', 'main');
  assert.equal(r.action, 'ahead');
  assert.ok(baseBranchUnsafe(r));
  if (baseBranchUnsafe(r)) assert.match(describeUnsafeBase(r, 'origin', 'main'), /1 ahead of origin\/main.*git reset --hard origin\/main/);

  const d = world();
  writeFileSync(join(d.reviewer.d, 'theirs.txt'), '1'); d.reviewer.g('add', '.');
  d.reviewer.g('commit', '-qm', 'theirs'); d.reviewer.g('push', '-q', 'origin', 'main');
  writeFileSync(join(d.ship.d, 'ours.txt'), '1'); d.ship.g('add', '.'); d.ship.g('commit', '-qm', 'ours');
  const dv = refreshBaseBranch(d.ship.d, 'origin', 'main');
  assert.ok(baseBranchUnsafe(dv));
  if (baseBranchUnsafe(dv)) assert.match(describeUnsafeBase(dv, 'origin', 'main'), /1 ahead, 1 behind origin\/main/);

  const f = world();
  writeFileSync(join(f.reviewer.d, 'e.txt'), '1'); f.reviewer.g('add', '.');
  f.reviewer.g('commit', '-qm', 'e'); f.reviewer.g('push', '-q', 'origin', 'main');
  assert.equal(baseBranchUnsafe(refreshBaseBranch(f.ship.d, 'origin', 'main')), false, 'fast-forwarded');
  assert.equal(baseBranchUnsafe(refreshBaseBranch(f.ship.d, 'origin', 'main')), false, 'level');
});

test('refreshBaseBranch is a no-op when no remote is configured', () => {
  const dir = mkdtempSync(join(tmpdir(), 'crew-nosync-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 't@t'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'T'], { cwd: dir });
  writeFileSync(join(dir, 'a.txt'), '1');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'base'], { cwd: dir });

  const r = refreshBaseBranch(dir, 'origin', 'main');
  assert.equal(r.action, 'not-applicable');
});

test('porcelain parsing keeps the leading status column, and the whole filename', () => {
  // `git()` trims, which strips the leading space of the FIRST porcelain line
  // only — so `slice(3)` started a character late and ate the first character
  // of the first filename. `.crew.yaml` was reported as `crew.yaml`, a file
  // that does not exist, which is how this was noticed at all. Later lines
  // kept their leading space and parsed correctly, so it looked like a one-off.
  const dir = mkdtempSync(join(tmpdir(), 'crew-status-'));
  const g = (...a: string[]) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
  g('init', '-q', '-b', 'main'); g('config', 'user.email', 't@t'); g('config', 'user.name', 'T');
  writeFileSync(join(dir, '.crew.yaml'), 'x');
  writeFileSync(join(dir, 'b.txt'), 'y');
  g('add', '.'); g('commit', '-qm', 'base');

  // A dotfile first, unstaged: the exact shape that lost its dot.
  writeFileSync(join(dir, '.crew.yaml'), 'changed');
  writeFileSync(join(dir, 'b.txt'), 'changed');
  const unstaged = status(dir);
  assert.deepEqual(unstaged.map((c) => c.path).sort(), ['.crew.yaml', 'b.txt']);
  // The code is positional and must survive too — " M" is worktree-modified,
  // "M " is staged, and reading one as the other would be a real mistake.
  assert.ok(unstaged.every((c) => c.code === ' M'), JSON.stringify(unstaged));

  g('add', '.crew.yaml');
  const staged = status(dir).find((c) => c.path === '.crew.yaml')!;
  assert.equal(staged.code, 'M ');

  // Untracked never had a leading space, so it always worked — pin it anyway.
  writeFileSync(join(dir, '.env'), 'secret');
  const untracked = status(dir).find((c) => c.path === '.env')!;
  assert.equal(untracked.untracked, true);
});

/* ── syncPassengerCheckout: Host Passengers' dedicated checkout (ISSUE-554,
   decisions 7-8 in the Map, b9f59bd9-8ed5-4479-b85d-f0a64d00726c) — a
   `crewd`-maintained clone, never a role's working directory. The fresh-
   clone branch isn't exercised here: `ensureRepoCheckout` only ever clones
   over real SSH (`cloneUrlFor`'s fixed `git@github.com:...` shape), the
   same limitation `git-clone.test.ts` already lives with for
   `ensureRepoCheckout` itself. ── */

test('syncPassengerCheckout fast-forwards an already-cloned checkout, same as refreshBaseBranch', () => {
  const { ship, reviewer } = world();
  writeFileSync(join(reviewer.d, 'elsewhere.txt'), '1'); reviewer.g('add', '.');
  reviewer.g('commit', '-qm', 'another ship shipped this'); reviewer.g('push', '-q', 'origin', 'main');

  const r = syncPassengerCheckout(ship.d, undefined, 'origin', 'main');
  assert.equal(r.action, 'fast-forwarded');
  assert.equal(
    execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ship.d, encoding: 'utf8' }).trim(),
    execFileSync('git', ['rev-parse', 'origin/main'], { cwd: ship.d, encoding: 'utf8' }).trim(),
  );
});

test('syncPassengerCheckout reports divergence rather than forcing a checkout that already exists past it', () => {
  const { ship, reviewer } = world();
  writeFileSync(join(reviewer.d, 'theirs.txt'), '1'); reviewer.g('add', '.');
  reviewer.g('commit', '-qm', 'theirs'); reviewer.g('push', '-q', 'origin', 'main');
  writeFileSync(join(ship.d, 'ours.txt'), '1'); ship.g('add', '.'); ship.g('commit', '-qm', 'ours');

  const r = syncPassengerCheckout(ship.d, undefined, 'origin', 'main');
  assert.equal(r.action, 'diverged');
});

test('syncPassengerCheckout propagates ensureRepoCheckout\'s refusal when the checkout is missing and no remote was discovered', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'crew-passenger-missing-')), 'nested', 'missing');
  assert.throws(() => syncPassengerCheckout(dir, undefined, 'origin', 'main'), /no discovered remote/);
});

/* ── acquireCheckoutLock: the cross-process guard that keeps the poll-cadence
   sync and the sync daemon's `/sync` handler from racing a git fetch/merge
   against the same checkout at once. ── */

test('syncPassengerCheckout releases its lock file once it completes, so a later sync is never blocked by its own prior run', () => {
  const { ship } = world();
  syncPassengerCheckout(ship.d, undefined, 'origin', 'main');
  assert.equal(existsSync(checkoutLockPath(ship.d)), false);
});

test('acquireCheckoutLock refuses a second acquire while the first is still held, and releasing the first unblocks it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'crew-lock-'));
  const release = acquireCheckoutLock(dir);
  assert.throws(
    () => acquireCheckoutLock(dir, 200),
    /timed out waiting for the sync lock/,
    'a second holder must not acquire the lock while the first is still held',
  );
  release();
  const release2 = acquireCheckoutLock(dir, 200);
  release2();
});

test('acquireCheckoutLock breaks a stale lock (holder crashed mid-sync) rather than waiting on it forever', () => {
  const dir = mkdtempSync(join(tmpdir(), 'crew-lock-'));
  const lockPath = checkoutLockPath(dir);
  writeFileSync(lockPath, '999999999\n');
  const oldTime = new Date(Date.now() - 10 * 60 * 1000); // well past the 5-minute staleness window
  utimesSync(lockPath, oldTime, oldTime);

  const release = acquireCheckoutLock(dir, 200);
  release();
});

test('syncPassengerCheckout still succeeds when a stale lock from a crashed prior run is left behind', () => {
  const { ship } = world();
  mkdirSync(ship.d, { recursive: true });
  const lockPath = checkoutLockPath(ship.d);
  writeFileSync(lockPath, '999999999\n');
  const oldTime = new Date(Date.now() - 10 * 60 * 1000);
  utimesSync(lockPath, oldTime, oldTime);

  const r = syncPassengerCheckout(ship.d, undefined, 'origin', 'main');
  assert.equal(r.action, 'level');
});

test('the poll keeps a base_stale item while the checkout is held back and clears it once it is not (CREW-4386)', () => {
  const { ship, reviewer } = world();
  pushElsewhere(reviewer);
  writeFileSync(join(ship.d, 'elsewhere.txt'), 'mine');
  const state = new State(mkdtempSync(join(tmpdir(), 'crew-stale-')));
  state.shipAttention().persist([{ remedy: { action: 'none' }, kind: 'base_stale', key: baseStaleKey('app'), message: 'behind', since: '2026-12-07T00:00:00.000Z' }]);
  const route = { route: 'w/p', dir: ship.d, repos: { app: ship.d }, resolved: { repoNames: { r1: 'app' } } } as never;

  recheckBaseStops(state, route);
  assert.equal(openShipAttention(state).length, 1, 'the file is still in the way');

  unlinkSync(join(ship.d, 'elsewhere.txt'));
  assert.deepEqual(recheckBaseStops(state, route), [], 'no stop lifted: none was ever set');
  assert.deepEqual(openShipAttention(state), []);
});

// Collisions an exact path comparison misses: the dry run must agree with the real run.
for (const [name, mine, theirs] of [
  ['a file where an incoming directory goes', 'foo', 'foo/bar'],
  ['a file inside a directory an incoming file replaces', 'foo/bar', 'foo'],
] as const) {
  test(`refreshBaseBranch reports stale for ${name}, dry run and real alike (CREW-4386)`, () => {
    const { ship, reviewer } = world();
    mkdirSync(dirname(join(reviewer.d, theirs)), { recursive: true });
    pushElsewhere(reviewer, theirs);
    mkdirSync(dirname(join(ship.d, mine)), { recursive: true });
    writeFileSync(join(ship.d, mine), 'mine');

    for (const dryRun of [true, false]) {
      const r = refreshBaseBranch(ship.d, 'origin', 'main', dryRun);
      assert.equal(r.action, 'stale', `dryRun=${dryRun}`);
      assert.match(r.detail, /foo/);
    }
    assert.equal(readFileSync(join(ship.d, mine), 'utf8'), 'mine');
  });
}

// On a case-insensitive filesystem the two names are one file; elsewhere they are two.
test('refreshBaseBranch dry run agrees with the real run for names differing only in case (CREW-4386)', () => {
  const { ship, reviewer } = world();
  pushElsewhere(reviewer, 'Stray');
  writeFileSync(join(ship.d, 'stray'), 'mine');
  const collides = existsSync(join(ship.d, 'STRAY'));

  assert.equal(refreshBaseBranch(ship.d, 'origin', 'main', true).action, collides ? 'stale' : 'would-fast-forward');
  assert.equal(refreshBaseBranch(ship.d, 'origin', 'main').action, collides ? 'stale' : 'fast-forwarded');
  assert.equal(readFileSync(join(ship.d, 'stray'), 'utf8'), 'mine');
});

test('refreshBaseBranch still fast-forwards where only an ignored file is in the way, as git does (CREW-4386)', () => {
  const { ship, reviewer } = world();
  writeFileSync(join(ship.d, '.git', 'info', 'exclude'), 'elsewhere.txt\n');
  pushElsewhere(reviewer);
  writeFileSync(join(ship.d, 'elsewhere.txt'), 'ignored');

  assert.equal(refreshBaseBranch(ship.d, 'origin', 'main', true).action, 'would-fast-forward');
  assert.equal(refreshBaseBranch(ship.d, 'origin', 'main').action, 'fast-forwarded');
});

test('refreshBaseBranch is not held back by a tracked file whose timestamp alone changed (CREW-4386)', () => {
  const { ship, reviewer } = world();
  const tracked = execFileSync('git', ['ls-files'], { cwd: ship.d, encoding: 'utf8' }).split('\n')[0]!;
  pushElsewhere(reviewer, tracked);
  const later = new Date(Date.now() + 3_600_000);
  utimesSync(join(ship.d, tracked), later, later);
  const before = process.env.GIT_OPTIONAL_LOCKS;
  process.env.GIT_OPTIONAL_LOCKS = '0';   // `git status` then leaves the index unrefreshed
  try {
    assert.equal(refreshBaseBranch(ship.d, 'origin', 'main', true).action, 'would-fast-forward');
  } finally {
    if (before === undefined) delete process.env.GIT_OPTIONAL_LOCKS;
    else process.env.GIT_OPTIONAL_LOCKS = before;
  }
});
