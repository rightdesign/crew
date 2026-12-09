import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { worthListing, intelPortFor, proxyPortFor, ticketForPort, worktreeExists, worktreeExistsIn, DEFAULT_PORTS, listeners, pidsInWorktree, findOrphansIn } from '../src/ports.ts';
import { spawn, type ChildProcess } from 'node:child_process';

test('a port maps back to its ticket and role', () => {
  assert.deepEqual(ticketForPort(30042), { n: 42, role: 'backend' });
  assert.deepEqual(ticketForPort(40042), { n: 42, role: 'frontend' });
  assert.equal(ticketForPort(3000), null);     // the operator's own stack
  assert.equal(ticketForPort(5173), null);
  assert.equal(ticketForPort(5432), null);
});

// CREW-4515: ticket numbers are past 1000, and a ticket's ports are base + number.
test('every band covers ticket numbers up to 9999, inside the valid port range', () => {
  for (const n of [1000, 4515, 5536, 9999]) {
    for (const [port, role] of [[30000 + n, 'backend'], [40000 + n, 'frontend'], [proxyPortFor(n), 'proxy'], [intelPortFor(n), 'intel']] as const) {
      assert.ok(port <= 65535, `${role} port ${port} for ticket ${n}`);
      assert.deepEqual(ticketForPort(port), { n, role });
    }
  }
});

test('a symbol service started on the old 60000 band is still recognized', () => {
  assert.deepEqual(ticketForPort(64515), { n: 4515, role: 'intel' });
});

test('an OS-assigned port is listed only when it has a worktree or an orphan (CREW-4515)', () => {
  assert.equal(worthListing(49152, false, false), false);
  assert.equal(worthListing(49152, true, false), true);
  assert.equal(worthListing(54515, false, true), true);
  assert.equal(worthListing(34515, false, false), true);
});

test('a worktree is recognised with or without zero padding', () => {
  const parent = mkdtempSync(join(tmpdir(), 'crew-wt-'));
  mkdirSync(join(parent, 'proj-issue-007'));
  writeFileSync(join(parent, 'proj-issue-007', '.git'), 'gitdir: ...');
  assert.ok(worktreeExists(parent, 'proj-issue-', 7));
  assert.ok(!worktreeExists(parent, 'proj-issue-', 8));
});

test('a directory left behind by a leaked server does not shield it', () => {
  // A removed worktree whose server rebuilt dist/ leaves a directory with no
  // .git — matching on the directory alone let it protect the very process
  // that recreated it.
  const parent = mkdtempSync(join(tmpdir(), 'crew-wt-'));
  mkdirSync(join(parent, 'proj-issue-9', 'apps', 'backend', 'dist'), { recursive: true });
  assert.equal(worktreeExists(parent, 'proj-issue-', 9), false);
});

test('listeners() returns plausible pid/port pairs on this machine', () => {
  const ls = listeners();
  assert.ok(Array.isArray(ls));
  for (const l of ls.slice(0, 20)) {
    assert.ok(Number.isFinite(l.pid) && l.pid > 0, `bad pid ${l.pid}`);
    assert.ok(Number.isFinite(l.port) && l.port > 0 && l.port < 65536, `bad port ${l.port}`);
  }
});

test('a custom port scheme is honoured', () => {
  const s = { backendBase: 8000, frontendBase: 9000, span: 100 };
  assert.deepEqual(ticketForPort(8005, s), { n: 5, role: 'backend' });
  assert.equal(ticketForPort(8500, s), null);
  assert.deepEqual(ticketForPort(9005, s), { n: 5, role: 'frontend' });
});

// ISSUE-350. Each repo names its worktrees after itself, so asking only the
// route's first directory answers "gone" for a worktree that is alive
// next door — and `reap` kills the processes of what it thinks is gone.
test('a worktree counts as present when any of the route\'s repos has it', () => {
  // Separate parents: since CREW-4159 a lookup matches any `-<n>` sibling, so
  // two repos sharing one parent could no longer tell their worktrees apart.
  const parent = mkdtempSync(join(tmpdir(), 'crew-wt-'));
  const other = mkdtempSync(join(tmpdir(), 'crew-wt-'));
  mkdirSync(join(parent, 'crew-issue-350'), { recursive: true });
  writeFileSync(join(parent, 'crew-issue-350', '.git'), 'gitdir: elsewhere');
  const where = [
    { parent: other, prefix: 'synthesis-issue-' },
    { parent, prefix: 'crew-issue-' },
  ];
  assert.equal(worktreeExistsIn(where, 350), true);
  assert.equal(worktreeExistsIn([where[0]!], 350), false);   // the pre-ISSUE-350 answer
  assert.equal(worktreeExistsIn(where, 351), false);
});

test('a periscope proxy port maps back to its ticket and is part of the worktree\'s processes', () => {
  assert.deepEqual(ticketForPort(50900), { n: 900, role: 'proxy' });
  assert.equal(proxyPortFor(900), 50900);
  // A scheme without a proxy band (a caller's own) has no proxy ports to claim.
  assert.equal(ticketForPort(50900, { backendBase: 30000, frontendBase: 40000, span: 1000 }), null);
});

test('a default-named <checkout>-<branch> worktree is found by ticket number (CREW-4159)', () => {
  const parent = mkdtempSync(join(tmpdir(), 'crew-wt-'));
  mkdirSync(join(parent, 'synthesis-tabl-4157'));
  writeFileSync(join(parent, 'synthesis-tabl-4157', '.git'), 'gitdir: ...');
  assert.ok(worktreeExists(parent, 'tabl-', 4157));
  assert.ok(!worktreeExists(parent, 'tabl-', 157));   // a longer number is not a match
  assert.ok(!worktreeExists(parent, 'tabl-', 4158));
  mkdirSync(join(parent, 'synthesis-crew-9'));        // a leftover directory with no .git does not count
  assert.ok(!worktreeExists(parent, 'tabl-', 9));
});

// CREW-4424. A derived port can fall in the OS's ephemeral range, so holding it
// does not make a process part of the worktree.
async function listenerFrom(cwd: string, extra: string[] = []): Promise<{ child: ChildProcess; port: number }> {
  const code = 'const s=require("node:net").createServer();s.listen(0,"127.0.0.1",()=>console.log(s.address().port))';
  const child = spawn(process.execPath, ['-e', code, '--', ...extra], { cwd, stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.stdout!.once('data', (d) => resolve(Number(String(d).trim())));
  });
  return { child, port };
}

const TIES: { name: string; mine: boolean; cwd: (wt: string, out: string) => string; args: (wt: string) => string[] }[] = [
  { name: 'unrelated to the worktree', mine: false, cwd: (_wt, out) => out, args: () => [] },
  { name: 'running inside the worktree', mine: true, cwd: (wt) => join(wt, 'apps'), args: () => [] },
  { name: 'running at the worktree root', mine: true, cwd: (wt) => wt, args: () => [] },
  { name: 'told about the worktree on its command line', mine: true, cwd: (_wt, out) => out, args: (wt) => ['--project', wt] },
  { name: 'belonging to a sibling whose path only starts the same', mine: false, cwd: (wt) => `${wt}0`, args: (wt) => ['--project', `${wt}0`] },
];

for (const tie of TIES) {
  test(`a listener on a ticket's port ${tie.mine ? 'is' : 'is not'} its worktree's when ${tie.name}`, async () => {
    const parent = mkdtempSync(join(tmpdir(), 'crew-wt-'));
    const wt = join(parent, 'proj-issue-4424');
    const outside = join(parent, 'elsewhere');
    for (const dir of [join(wt, 'apps'), `${wt}0`, outside]) mkdirSync(dir, { recursive: true });
    const { child, port } = await listenerFrom(tie.cwd(wt, outside), tie.args(wt));
    try {
      const scheme = { backendBase: port - 4424, frontendBase: 0, span: 1000 };
      assert.equal(pidsInWorktree(wt, 4424, scheme).includes(child.pid!), tie.mine);
    } finally {
      child.kill('SIGKILL');
    }
  });
}

test('a listener on the old symbol service port is still its worktree\'s', async () => {
  const wt = join(mkdtempSync(join(tmpdir(), 'crew-wt-')), 'proj-issue-4515');
  mkdirSync(wt);
  const { child, port } = await listenerFrom(wt);
  try {
    const scheme = { backendBase: 0, frontendBase: 0, oldIntelBase: port - 4515, span: 10000 };
    assert.ok(pidsInWorktree(wt, 4515, scheme).includes(child.pid!));
  } finally {
    child.kill('SIGKILL');
  }
});

// CREW-4432. `reap` kills what this returns, so a derived port is not enough:
// the process must point into a directory named like the repo's worktree.
const LEFTOVERS: { name: string; orphan: boolean; dir: string; by: 'cwd' | 'argument'; removed?: boolean }[] = [
  { name: 'is unrelated to any worktree', orphan: false, dir: 'elsewhere', by: 'cwd' },
  { name: 'runs in a prefix-named leftover', orphan: true, dir: 'proj-issue-9', by: 'cwd' },
  { name: 'runs in a <checkout>-<branch> leftover', orphan: true, dir: 'proj-tabl-009', by: 'cwd' },
  { name: 'runs in a worktree that has been deleted', orphan: true, dir: 'proj-crew-9', by: 'cwd', removed: true },
  { name: 'names the removed worktree on its command line', orphan: true, dir: 'proj-crew-9', by: 'argument' },
  { name: 'runs in another ticket\'s directory', orphan: false, dir: 'proj-issue-90', by: 'cwd' },
  { name: 'runs in someone else\'s directory that ends in the number', orphan: false, dir: 'holiday-9', by: 'cwd' },
];

for (const left of LEFTOVERS) {
  test(`a listener on a worktree-less port ${left.orphan ? 'is' : 'is not'} an orphan when it ${left.name}`, async () => {
    const parent = mkdtempSync(join(tmpdir(), 'crew-wt-'));
    const dir = join(parent, left.dir);
    const outside = join(parent, 'outside');
    mkdirSync(dir);
    mkdirSync(outside);
    const { child, port } = left.by === 'cwd' ? await listenerFrom(dir) : await listenerFrom(outside, [join(dir, 'server.js')]);
    try {
      if (left.removed) rmdirSync(dir);
      const scheme = { backendBase: port - 9, frontendBase: 0, span: 10 };
      const where = [{ parent, prefix: 'proj-issue-', checkout: 'proj' }];
      assert.equal(findOrphansIn(where, scheme).some((o) => o.pid === child.pid), left.orphan);
    } finally {
      child.kill('SIGKILL');
    }
  });
}
