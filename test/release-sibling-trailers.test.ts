import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { planMerge } from '../src/release.ts';
import { DEFAULT_CONTRACT } from '../src/contract.ts';
import type { Ticket } from '../src/tracker.ts';

const T = (issue_id: string, extra: Partial<Ticket> = {}): Ticket =>
  ({ id: issue_id, issue_id, status: 'verified', ...extra }) as Ticket;

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'crew-sibling-trailers-'));
  const g = (...a: string[]) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@example.com');
  g('config', 'user.name', 'T');
  const commit = (file: string, message: string): void => {
    writeFileSync(join(dir, file), message);
    g('add', '.');
    g('commit', '-qm', message);
  };
  commit('README.md', 'init');
  /** What the release writes: a squash naming the ticket, with the tip it squashed. */
  const release = (branch: string, key: string): void => {
    const tip = g('rev-parse', branch);
    g('merge', '--squash', '-q', branch);
    g('commit', '-qm', `${key} landed\n\nCloses ${key}.\n\nBranch-tip: ${tip}`);
  };
  return { dir, g, commit, release };
}

/** Two branches cut from the same base; the first one is released, the second is handed back. */
function siblings() {
  const r = repo();
  r.g('checkout', '-qb', 'issue-1');
  r.commit('one.txt', 'one\n\nChangelog: ISSUE-1 Records can be starred\nBump: minor');
  r.g('checkout', '-q', 'main');
  r.g('checkout', '-qb', 'issue-2');
  r.commit('two.txt', 'two\n\nChangelog: ISSUE-2 Starred records sort first\nBump: patch');
  r.g('checkout', '-q', 'main');
  r.release('issue-1', 'ISSUE-1');
  r.g('checkout', '-q', 'issue-2');
  return r;
}

const planFor = (dir: string, id: string, extra: Partial<Ticket> = {}) =>
  planMerge(dir, [T(id, extra)], DEFAULT_CONTRACT, null, () => `issue-${id.split('-')[1]}`)[0]!;

test('a branch that merged a released sibling lists only its own changelog lines and bump', () => {
  const { dir, g } = siblings();
  g('merge', '-q', '--no-ff', '-m', 'Merge issue-1', 'issue-1');
  g('checkout', '-q', 'main');

  const c = planFor(dir, 'ISSUE-2');
  assert.deepEqual(c.entries, ['ISSUE-2 Starred records sort first']);
  assert.equal(c.bump, 'patch');
});

test('the sibling stays skipped after the base is merged in and its branch is deleted', () => {
  const { dir, g } = siblings();
  g('merge', '-q', '--no-ff', '-m', 'Merge issue-1', 'issue-1');
  g('merge', '-q', '--no-ff', '-m', 'Merge main', 'main');
  g('checkout', '-q', 'main');
  g('branch', '-qD', 'issue-1');

  assert.deepEqual(planFor(dir, 'ISSUE-2').entries, ['ISSUE-2 Starred records sort first']);
});

test('moving the change onto the released sibling branch skips its lines too', () => {
  const { dir, g, commit } = siblings();
  g('checkout', '-q', '-B', 'issue-2', 'issue-1');
  commit('two.txt', 'two again\n\nChangelog: ISSUE-2 Starred records sort first');
  g('checkout', '-q', 'main');

  const c = planFor(dir, 'ISSUE-2');
  assert.deepEqual(c.entries, ['ISSUE-2 Starred records sort first']);
  assert.equal(c.bump, 'patch');
});

test('a recorded tip this clone does not have is ignored', () => {
  const { dir, g } = siblings();
  g('checkout', '-q', 'main');
  g('commit', '-q', '--allow-empty', '-m', `ISSUE-9 gone\n\nCloses ISSUE-9.\n\nBranch-tip: ${'0123456789'.repeat(4)}`);

  assert.deepEqual(planFor(dir, 'ISSUE-2').entries, ['ISSUE-2 Starred records sort first']);
});

test('a ticket rebuilt after its own squash keeps its own earlier lines, under either of its names', () => {
  const { dir, g, commit, release } = repo();
  g('checkout', '-qb', 'issue-3');
  commit('a.txt', 'first\n\nChangelog: CREW-3 Export keeps column order\nBump: minor');
  g('checkout', '-q', 'main');
  release('issue-3', 'CREW-3');
  g('checkout', '-q', 'issue-3');
  commit('b.txt', 'follow-up');
  g('checkout', '-q', 'main');

  const c = planFor(dir, 'ISSUE-3', { issue_tag: 'CREW-3' });
  assert.deepEqual(c.entries, ['CREW-3 Export keeps column order']);
  assert.equal(c.bump, 'minor');
});
