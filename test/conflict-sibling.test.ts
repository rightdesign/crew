import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  handBackComment, planConflictBounce, applyConflictBounce,
  type ConflictBounce, type ConflictWriter, type ConflictLog,
} from '../src/conflict.ts';
import { DEFAULT_CONTRACT } from '../src/contract.ts';
import type { Ticket } from '../src/tracker.ts';

const base: ConflictBounce = {
  ticket: { id: 't', issue_id: 'ISSUE-2', title: 'x', status: 'verified', updated_at: '' } as Ticket,
  branch: 'p-2', base: 'main', worktree: null, paths: ['a.swift'], priorBounces: 0, cwd: '/x',
  baseSha: null, priorBaseSha: null,
};

const silent: ConflictLog = { emit: () => {}, warn: () => {} };

function writer() {
  const patches: Record<string, unknown>[] = [];
  const notes: string[] = [];
  const w: ConflictWriter = {
    updateTicket: async (_id, patch) => { patches.push(patch); return {}; },
    postEvent: async (_id, body) => { notes.push(body); },
  };
  return { w, patches, notes };
}

/** Branches p-1 and p-2 change the same line; the release has squashed p-1 on a release branch. */
function siblingRepo(opts: { worktree: boolean }) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'crew-sibling-')));
  const at = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, stdio: 'pipe' }).toString().trim();
  const g = (...a: string[]) => at(dir, ...a);
  const change = (text: string) => { writeFileSync(join(dir, 'f.txt'), `${text}\n`); g('commit', '-qam', text); };
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t'); g('config', 'user.name', 'T');
  writeFileSync(join(dir, 'f.txt'), 'original\n');
  g('add', '.'); g('commit', '-qm', 'base');
  for (const b of ['p-1', 'p-2']) { g('checkout', '-q', '-b', b, 'main'); change(`from ${b}`); }
  g('checkout', '-q', '-b', 'release', 'main');
  g('merge', '--squash', 'p-1'); g('commit', '-qm', 'P-1 squashed');
  const sha = g('rev-parse', 'HEAD');
  g('checkout', '-q', 'main');
  let wt = '';
  if (opts.worktree) {
    wt = join(realpathSync(mkdtempSync(join(tmpdir(), 'crew-sibling-wt-'))), 'p-2');
    g('worktree', 'add', '-q', wt, 'p-2');
  }
  const plan = () => planConflictBounce(
    dir, base.ticket, 'p-2', 'main', ['f.txt'], [], [{ key: 'P-1', branch: 'p-1', sha }],
  );
  return { dir, wt, g, at, sha, plan };
}

/** Resolve what the hand-back left in the worktree, then squash p-2 as the next release would. */
function resolveAndRelease(r: ReturnType<typeof siblingRepo>, onto: string) {
  writeFileSync(join(r.wt, 'f.txt'), 'both\n');
  r.at(r.wt, 'commit', '-qam', 'resolve');
  r.g('checkout', '-q', '-B', 'next', onto);
  r.g('merge', '--squash', 'p-2');
}

test('a conflict with a branch merged earlier in the release names that branch', () => {
  const s = handBackComment({ ...base, siblings: [{ key: 'P-1', branch: 'p-1' }] }, true);
  assert.match(s, /P-1 \(`p-1`\), merged earlier in the same release/);
  assert.doesNotMatch(s, /Work that landed on/);
  assert.doesNotMatch(s, /Merge that branch|will change nothing/);
});

test('without a sibling the note blames the base as before', () => {
  assert.match(handBackComment(base, true), /Work that landed on `main`/);
});

test('following the sibling hand-back leaves a branch the next release can squash', async () => {
  const r = siblingRepo({ worktree: true });
  r.g('merge', '-q', '--ff-only', 'release');
  const { w, notes } = writer();
  const out = await applyConflictBounce(w, r.plan(), DEFAULT_CONTRACT, 'seat', silent, false);
  assert.equal(out.kind, 'handed-back');
  assert.match(notes[0]!, /`main` has been merged into `p-2`/);
  resolveAndRelease(r, 'main');
});

test('a primary checkout left behind still gets the squash from the remote base', async () => {
  const r = siblingRepo({ worktree: true });
  r.g('update-ref', 'refs/remotes/origin/main', r.sha);
  const { w, notes } = writer();
  const out = await applyConflictBounce(w, r.plan(), DEFAULT_CONTRACT, 'seat', silent, false);
  assert.equal(out.kind, 'handed-back');
  assert.match(notes[0]!, /`origin\/main` has been merged into `p-2`/);
  assert.match(notes[0]!, new RegExp(`Base tip: \`${r.sha}\``));
  resolveAndRelease(r, 'origin/main');
});

test('with no worktree here the note says to fetch and merge the remote base', async () => {
  const r = siblingRepo({ worktree: false });
  r.g('update-ref', 'refs/remotes/origin/main', r.sha);
  const { w, notes } = writer();
  await applyConflictBounce(w, r.plan(), DEFAULT_CONTRACT, 'seat', silent, false);
  assert.match(notes[0]!, /`git fetch origin`, then merge `origin\/main` into the branch/);
});

test('a sibling squash that never reached the base leaves the ticket verified', async () => {
  for (const worktree of [true, false]) {
    const r = siblingRepo({ worktree });
    const { w, patches, notes } = writer();
    const out = await applyConflictBounce(w, r.plan(), DEFAULT_CONTRACT, 'seat', silent, false);
    assert.equal(out.kind, 'waiting');
    assert.deepEqual(patches, []);
    assert.deepEqual(notes, []);
  }
});
