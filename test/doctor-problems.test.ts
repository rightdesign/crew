import { test } from 'node:test';
import { remedyHint } from '../src/remedy.ts';
import assert from 'node:assert/strict';
import { repoFindings, attentionProblems, testGateRedFinding } from '../src/doctor-problems.ts';

const ok = { message: 'base main: level with origin', failed: false, skipRest: false };
const base = { route: 'r', repo: 'app', dir: '/x/app', notes: [] as string[], base: ok, hooks: {}, onPath: () => true };

test('a missing checkout is a blocker naming the repo', () => {
  const f = repoFindings({ ...base, base: { message: '/x/app is missing on disk', failed: true, skipRest: true } });
  assert.equal(f.problems.length, 1);
  assert.equal(f.problems[0]!.severity, 'blocker');
  assert.equal(f.problems[0]!.kind, 'repo_missing_checkout');
  assert.match(f.problems[0]!.message, /app/);
});

test('a release-readiness note is a note, not a blocker', () => {
  const f = repoFindings({ ...base, notes: ['release.mode "local" needs a deploy hook'] });
  assert.deepEqual(f.problems.map((p) => [p.severity, p.kind]), [['note', 'release_note']]);
});

test('a hook command off the scheduler PATH is hook_missing with hook and command', () => {
  const f = repoFindings({ ...base, hooks: { test: 'yarn test', setup: 'pnpm install' }, onPath: (c) => c !== 'yarn' });
  const p = f.problems.find((x) => x.kind === 'hook_missing')!;
  assert.equal(p.severity, 'attention');
  assert.equal(p.hook, 'test');
  assert.equal(p.command, 'yarn');
});

test('no findings gives an empty list and a pass count', () => {
  const f = repoFindings({ ...base, hooks: { test: 'pnpm test' } });
  assert.deepEqual(f.problems, []);
  assert.ok(f.passed > 0);
});

test('open attention items are listed once; a hook_missing already found is not repeated', () => {
  const found = repoFindings({ ...base, hooks: { test: 'yarn test' }, onPath: () => false }).problems;
  const items = [
    { remedy: { action: 'none' as const }, kind: 'hook_missing' as const, key: 'hook_missing:r/app/test', message: 'm', since: 's' },
    { remedy: { action: 'none' as const }, kind: 'disk_low' as const, key: 'disk_low:app', message: 'low', since: 's' },
  ];
  assert.deepEqual(attentionProblems(items, found).map((p) => p.kind), ['disk_low']);
});

test('an intel hook that fails its syntax check is an attention finding (CREW-2872)', () => {
  const base = { route: 'r', repo: 'x', dir: '/x', notes: [], base: { message: '', failed: false, skipRest: false }, hooks: {}, onPath: () => true };
  const bad = repoFindings({ ...base, intelSyntax: { status: 'error', message: 'syntax error near unexpected token' } });
  assert.equal(bad.problems.length, 1);
  assert.equal(bad.problems[0]!.kind, 'intel_hook_syntax');
  assert.equal(bad.problems[0]!.severity, 'attention');
  assert.equal(repoFindings({ ...base, intelSyntax: { status: 'ok' } }).problems.length, 0);
  assert.equal(repoFindings(base).problems.length, 0);
});

test('a file-form map that is not in the checkout is an attention finding (CREW-2919)', () => {
  const base = { route: 'r', repo: 'x', dir: '/x', notes: [], base: { message: '', failed: false, skipRest: false }, hooks: {}, onPath: () => true };
  const gone = repoFindings({ ...base, mapFile: { path: 'docs/REPO_MAP.md', exists: false, lines: 0, tokens: 0 } });
  assert.equal(gone.problems.length, 1);
  assert.equal(gone.problems[0]!.kind, 'map_file_missing');
  assert.equal(repoFindings({ ...base, mapFile: { path: 'docs/REPO_MAP.md', exists: true, lines: 4, tokens: 20 } }).problems.length, 0);
});

test('CREW-3275: one Docker blocker with the remedy, only when needed and down; the attention item is not repeated', async () => {
  const { dockerDaemonFinding, deadTunnelFindings } = await import('../src/doctor-problems.ts');
  assert.equal(dockerDaemonFinding({ needed: false, up: false }), null);
  assert.equal(dockerDaemonFinding({ needed: true, up: true }), null);
  const f = dockerDaemonFinding({ needed: true, up: false })!;
  assert.equal(f.severity, 'blocker');
  assert.match(remedyHint(f.remedy), /Docker Desktop/);
  const item = { remedy: { action: 'none' as const }, kind: 'docker_missing' as const, key: 'docker_missing:daemon', message: 'm', since: 's' };
  assert.deepEqual(attentionProblems([item], [f]), []);
  assert.equal(attentionProblems([item], []).length, 1);
  assert.match(remedyHint(deadTunnelFindings([{ workspaceId: 'w', pid: 7 }], false)[0]!.remedy), /crew passengers/);
});

test('a red test gate is an attention item naming the repo, head and count; none when it passed', () => {
  assert.equal(testGateRedFinding('r', 'app', null), null);
  const p = testGateRedFinding('r', 'app', { sha: 'abcdef1234567', count: 3 })!;
  assert.equal(p.severity, 'attention');
  assert.equal(p.kind, 'test_gate_red');
  assert.equal(p.repo, 'app');
  assert.match(p.message, /3 cycles running on abcdef12/);
});
