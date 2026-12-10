import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { detectBaseBranch, resolveRepoConfig } from '../src/repo-config.ts';

function repo(branch: string): string {
  const d = mkdtempSync(join(tmpdir(), 'crew-base-'));
  const g = (...a: string[]) => execFileSync('git', ['-C', d, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { stdio: 'ignore' });
  g('init', '-b', branch);
  writeFileSync(join(d, 'f'), 'x');
  g('add', 'f');
  g('commit', '-m', 'init');
  return d;
}

test('master-only checkout detects master', () => {
  assert.equal(detectBaseBranch(repo('master')), 'master');
});
test('main wins, and a non-repository falls back to main', () => {
  assert.equal(detectBaseBranch(repo('main')), 'main');
  assert.equal(detectBaseBranch(mkdtempSync(join(tmpdir(), 'crew-none-'))), 'main');
});
test('resolveRepoConfig uses the detected base unless the ship states one', () => {
  const d = repo('master');
  assert.equal(resolveRepoConfig(null, undefined, d).branch.base, 'master');
  assert.equal(resolveRepoConfig(null, { branch: { base: 'dev' } } as never, d).branch.base, 'dev');
});
