// CREW-4899: two ships releasing one local/integrate repo. The board lock keeps
// them apart; this is the backstop for a ship that lost it anyway. The push of
// the base branch is the one atomic serialization point, so the loser is
// rejected as non-fast-forward and never lands a second version commit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pushBranch, pushTag } from '../src/git.ts';

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();

test('the second ship to push a release of the same base is rejected, with no second version commit or tag', () => {
  const root = mkdtempSync(join(tmpdir(), 'crew-shared-'));
  const remote = join(root, 'remote.git');
  git(root, 'init', '--bare', '-b', 'main', remote);
  const seed = join(root, 'seed');
  git(root, 'clone', remote, seed);
  writeFileSync(join(seed, 'a'), '0');
  git(seed, 'add', '.'); git(seed, 'commit', '-m', 'init'); git(seed, 'push', 'origin', 'HEAD:main');
  const shipA = join(root, 'a'); const shipB = join(root, 'b');
  git(root, 'clone', remote, shipA); git(root, 'clone', remote, shipB);
  for (const [dir, version] of [[shipA, '1.1.0'], [shipB, '1.1.0']] as const) {
    writeFileSync(join(dir, 'a'), `release ${dir}`);
    git(dir, 'commit', '-am', `Release v${version}`);
  }
  git(shipA, 'tag', 'v1.1.0');
  pushBranch(shipA, 'origin', 'main');
  pushTag(shipA, 'origin', 'v1.1.0');
  const tip = git(remote, 'rev-parse', 'main');
  assert.throws(() => pushBranch(shipB, 'origin', 'main'));
  git(shipB, 'tag', 'v1.1.0');
  assert.throws(() => pushTag(shipB, 'origin', 'v1.1.0'));
  assert.equal(git(remote, 'rev-parse', 'main'), tip);
  assert.equal(git(remote, 'rev-list', '--count', 'main'), '2');
  assert.equal(git(remote, 'rev-parse', 'v1.1.0^{commit}'), tip);
});
