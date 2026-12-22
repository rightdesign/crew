import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentTestGateFailure, testGateRedFinding } from '../src/doctor-problems.ts';

const FAILED = '2026-03-01T12:00:00.000Z';

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'crew-gate-'));
  const git = (args: string[], date = '2026-03-01T11:00:00Z') => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date },
  }).trim();
  const commit = (msg: string) => { git(['commit', '-q', '--allow-empty', '-m', msg]); return git(['rev-parse', 'HEAD']); };
  const tag = (name: string, date?: string) => git(['tag', '-a', name, '-m', name], date);
  git(['init', '-q', '-b', 'main']);
  commit('Release v1');
  tag('v1');
  /** A squash merge on a temporary release branch, dropped afterwards. */
  const failedOffBase = () => {
    git(['checkout', '-q', '-b', 'release']);
    const sha = commit('squash');
    git(['checkout', '-q', 'main']);
    git(['branch', '-q', '-D', 'release']);
    return sha;
  };
  return { dir, git, commit, tag, failedOffBase };
}

const record = (sha: string, onBase = false) => ({ sha, count: 1, lastFailedAt: FAILED, onBase });
const current = (r: ReturnType<typeof repo>, f: ReturnType<typeof record>) => currentTestGateFailure(f, r.dir, 'main');

test('a failure on a temporary release branch stands while nothing has been released since (CREW-5017)', () => {
  const r = repo();
  const f = record(r.failedOffBase());
  assert.equal(current(r, f), f);
  r.commit('unreleased fix');
  assert.equal(current(r, f), f);
});

test('a replaced head clears once the same work ships under another commit (CREW-5017)', () => {
  const r = repo();
  const f = record(r.failedOffBase());
  r.commit('the same ticket, squashed by another ship');
  r.tag('v2', '2026-03-01T12:05:00Z');
  assert.equal(current(r, f), null);
});

test('a head contained in a later release tag clears (CREW-5017)', () => {
  const r = repo();
  const f = record(r.commit('squash'), true);
  r.commit('Release v2');
  r.tag('v2', '2026-03-01T12:05:00Z');
  assert.equal(current(r, f), null);
});

test('a red released head stands: its own tag and older tags do not clear it (CREW-5017)', () => {
  const r = repo();
  const f = record(r.git(['rev-parse', 'HEAD']), true);
  assert.equal(current(r, f), f);
});

test('a head taken off the local base clears without a release (CREW-5017)', () => {
  const r = repo();
  const f = record(r.commit('squash'), true);
  assert.equal(current(r, f), f);
  r.git(['reset', '-q', '--hard', 'v1']);
  assert.equal(current(r, f), null);
});

test('the finding carries when the gate last failed (CREW-5017)', () => {
  assert.equal(testGateRedFinding('r', 'app', record('abcdef1234567'))!.lastFailedAt, FAILED);
});
