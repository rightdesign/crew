// CREW-4667: `status` must not fetch each repository one after another, and the light read must not fetch at all.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchKey, fetchRemotesParallel, refreshBaseBranch } from '../src/git.ts';

const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' });

function pair(): { origin: string; work: string } {
  const root = mkdtempSync(join(tmpdir(), 'crew-fetch-par-'));
  const origin = join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  const work = join(root, 'work');
  execFileSync('git', ['clone', '-q', origin, work]);
  g(work, 'checkout', '-q', '-b', 'main');
  writeFileSync(join(work, 'a'), '1');
  g(work, 'add', '.'); g(work, 'commit', '-q', '-m', 'a'); g(work, 'push', '-q', '-u', 'origin', 'main');
  return { origin, work };
}

test('fetchRemotesParallel fetches every checkout and keys the answer by dir and remote', async () => {
  const a = pair(); const b = pair();
  const got = await fetchRemotesParallel([{ dir: a.work, remote: 'origin' }, { dir: b.work, remote: 'origin' }], 8000);
  assert.equal(got.get(fetchKey(a.work, 'origin')), true);
  assert.equal(got.get(fetchKey(b.work, 'origin')), true);
});

test('fetchRemotesParallel answers false for a remote that cannot be fetched, and leaves out one not configured', async () => {
  const a = pair();
  g(a.work, 'remote', 'add', 'dead', join(a.work, 'nowhere'));
  const got = await fetchRemotesParallel([{ dir: a.work, remote: 'dead' }, { dir: a.work, remote: 'absent' }], 8000);
  assert.equal(got.get(fetchKey(a.work, 'dead')), false);
  assert.equal(got.has(fetchKey(a.work, 'absent')), false);
});

test('refreshBaseBranch with a stand-in fetch reads the refs already there and never touches the network', () => {
  const a = pair();
  // A new commit on the origin, not fetched: the stand-in must not fetch it.
  const other = mkdtempSync(join(tmpdir(), 'crew-fetch-other-'));
  execFileSync('git', ['clone', '-q', a.origin, other]);
  writeFileSync(join(other, 'b'), '2');
  g(other, 'add', '.'); g(other, 'commit', '-q', '-m', 'b'); g(other, 'push', '-q', 'origin', 'main');
  let calls = 0;
  const out = refreshBaseBranch(a.work, 'origin', 'main', true, () => { calls++; return true; });
  assert.equal(calls, 1);
  assert.equal(out.action, 'level');
  assert.equal(refreshBaseBranch(a.work, 'origin', 'main', true).action, 'would-fast-forward');
});
