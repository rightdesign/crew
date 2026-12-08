import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runRelease, batchCapEvent, BATCH_CAPPED_EVENT, BATCH_CAP_CLEARED_EVENT, CAPPED_FAILURES_BEFORE_ROTATE } from '../src/release-run.ts';
import { parseRepoConfig, resolveRepoConfig } from '../src/repo-config.ts';
import { DEFAULT_CONTRACT } from '../src/contract.ts';
import { Emitter } from '../src/events.ts';
import { describeRelease } from '../src/notify.ts';
import { applyFailureAlert, type FailureAlertWriter } from '../src/failure-alert.ts';
import { State } from '../src/state.ts';
import { headLine } from '../src/test-evidence.ts';
import type { Ticket } from '../src/tracker.ts';

// CREW-4215: a cap must never hold back the one branch that fixes a red base, or starve the same branches.

const T = (n: number, title?: string): Ticket =>
  ({ id: `ISSUE-${n}`, issue_id: `ISSUE-${n}`, status: 'verified', updated_at: '2026-08-23T00:00:00Z', ...(title ? { title } : {}) }) as Ticket;

/** main plus verified branches issue-1..n adding fN.txt; `build` is the whole build hook; `fixers` also add fix.txt. */
function repo(n: number, build: string, fixers: number[] = [], maxCandidates = 8) {
  const dir = mkdtempSync(join(tmpdir(), 'crew-capred-'));
  const g = (...a: string[]) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t'); g('config', 'user.name', 'T');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'p', version: '1.0.0' }));
  g('add', '.'); g('commit', '-qm', 'base'); g('tag', '-a', 'v1.0.0', '-m', 'r');
  for (let i = 1; i <= n; i++) {
    g('checkout', '-qb', `issue-${i}`);
    writeFileSync(join(dir, `f${i}.txt`), 'ok');
    if (fixers.includes(i)) writeFileSync(join(dir, 'fix.txt'), 'fixed');
    g('add', '.'); g('commit', '-qm', `built ${i}\n\nChangelog: ISSUE-${i} did a thing\nBump: patch`);
    g('checkout', '-q', 'main');
  }
  // A remote, as on a real ship: a failed release is discarded and the next cycle meets the same batch.
  const origin = mkdtempSync(join(tmpdir(), 'crew-capred-origin-'));
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { stdio: 'pipe' });
  g('remote', 'add', 'origin', origin);
  g('push', '-q', 'origin', '--all', '--follow-tags');
  const yaml = `version: 1\nhooks:\n  test: exit 0\n  build: |\n    ${build}\n  deploy: exit 0\nrelease:\n  isolateFailures: { maxCandidates: ${maxCandidates} }\n`;
  const resolved = resolveRepoConfig(parseRepoConfig(yaml, '.crew.yaml'), undefined, dir);
  return { dir, repo: resolved, tickets: Array.from({ length: n }, (_, i) => T(i + 1)) };
}
const RED_BASE = 'test -f fix.txt || { echo "AUDIT: new advisory"; exit 1; }';
const go = (r: ReturnType<typeof repo>, extra: Partial<Parameters<typeof runRelease>[0]> = {}) =>
  runRelease({
    cwd: r.dir, repo: r.repo, contract: DEFAULT_CONTRACT, tickets: r.tickets, scope: 'c',
    emit: new Emitter({ route: 'c', console: () => {}, cycleId: 'C' }), dryRun: false, ...extra,
  });
const keys = (ts: Array<{ issue_id: string }> | undefined) => ts?.map((t) => t.issue_id).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
const all = (n: number) => Array.from({ length: n }, (_, i) => `ISSUE-${i + 1}`);

test('red base, cap in force, 10 verified, only the newest fixes it: all ten ship in one cycle and the cap is lifted', async () => {
  const r = repo(10, RED_BASE, [10]);
  const out = await go(r, { batchCapped: true });
  assert.equal(out.deployed, true);
  assert.deepEqual(keys(out.merged.map((m) => m.ticket)), all(10));
  assert.equal(out.batchDeferral, undefined);
  assert.equal(out.buildCulprits, undefined);
  assert.equal(batchCapEvent(out, true), BATCH_CAP_CLEARED_EVENT);
});

// Without a cap the same trap is the over-limit shrink, reached when the whole batch fails.
for (const batchCapped of [true, false]) {
  test(`red base, the fix is newest and another newer branch is broken (${batchCapped ? 'cap in force' : 'over-limit batch'}): the fix ships with the rest, the broken one waits`, async () => {
    const r = repo(10, `test ! -f f9.txt || { echo "nine is broken"; exit 1; }\n    ${RED_BASE}`, [10]);
    const out = await go(r, { batchCapped });
    assert.equal(out.deployed, true);
    assert.deepEqual(keys(out.merged.map((m) => m.ticket)), all(10).filter((k) => k !== 'ISSUE-9'));
  });
}

test('red base with no fixing branch: fails, nobody blamed, nobody left out, no cap written and one in force is lifted', async () => {
  const r = repo(10, RED_BASE);
  for (const batchCapped of [false, true]) {
    const out = await go(r, { batchCapped });
    assert.equal(out.stopped, 'build failed');
    assert.equal(out.deployed, false);
    assert.equal(out.buildCulprits, undefined);
    assert.equal(out.unisolatedFailure, undefined);
    assert.equal(out.batchDeferral, undefined);
    assert.equal(out.baseRed, true);
    assert.equal(batchCapEvent(out, batchCapped), batchCapped ? BATCH_CAP_CLEARED_EVENT : null);
    assert.equal(describeRelease(out, 'c')?.headline, 'c: build FAILED');
  }
});

test("the scope's own failure alert ticket is merged first when the base is red", async () => {
  const r = repo(10, RED_BASE, [10]);
  r.tickets[9] = T(10, 'c: build FAILED');
  const out = await go(r, { batchCapped: true });
  assert.equal(out.merged[0]!.ticket.issue_id, 'ISSUE-10');
});

// CREW-4447: the search is bounded, but the alert's own fix is merged first and still found.
test("the failure alert's fix is found behind two broken branches", async () => {
  const broken = [4, 7].map((i) => `test ! -f f${i}.txt || { echo "branch is broken"; exit 1; }`).join('\n    ');
  const r = repo(10, `${broken}\n    ${RED_BASE}`, [10]);
  r.tickets[9] = T(10, 'c: build FAILED');
  const out = await go(r);
  assert.equal(out.deployed, true);
  assert.deepEqual(keys(out.merged.map((m) => m.ticket)), all(10).filter((k) => k !== 'ISSUE-4' && k !== 'ISSUE-7'));
});

// Fails only with f1, f2 and f3 together, so neither one branch nor one pair can be blamed.
const THREE_WAY = 'test ! -f f1.txt -o ! -f f2.txt -o ! -f f3.txt';

test('a composition failure with a passing base still writes the cap', async () => {
  const out = await go(repo(3, THREE_WAY));
  assert.equal(out.unisolatedFailure, true);
  assert.equal(out.baseRed, undefined);
  assert.equal(batchCapEvent(out, false), BATCH_CAPPED_EVENT);
  assert.equal(batchCapEvent(out, true), null);
});

test('the same capped batch failing repeatedly gives the deferred branches a turn', async () => {
  const r = repo(6, THREE_WAY, [], 4);
  const state = new State(mkdtempSync(join(tmpdir(), 'crew-capred-state-'))).release('c');
  for (let cycle = 1; cycle <= CAPPED_FAILURES_BEFORE_ROTATE; cycle++) {
    const out = await go(r, { batchCapped: true, state });
    assert.equal(out.unisolatedFailure, true, `cycle ${cycle}`);
    assert.deepEqual(keys(out.batchDeferral?.deferred), ['ISSUE-5', 'ISSUE-6'], `cycle ${cycle}`);
  }
  const turn = await go(r, { batchCapped: true, state });
  assert.equal(turn.deployed, true);
  assert.deepEqual(keys(turn.merged.map((m) => m.ticket)), ['ISSUE-1', 'ISSUE-2', 'ISSUE-5', 'ISSUE-6']);
});

test('the failure alert names the verified branches left out of the failing batch, on a repeat too', async () => {
  const out = await go(repo(6, THREE_WAY, [], 4), { batchCapped: true });
  const news = describeRelease(out, 'c')!;
  assert.match(news.detail!, /left out of this batch.*ISSUE-5 \(issue-5\), ISSUE-6 \(issue-6\)/i);
  const notes: string[] = [];
  const writer: FailureAlertWriter = {
    fileTicket: async () => { throw new Error('must not file'); },
    postEvent: async (_id, body) => { notes.push(body); },
    // The head was already shown, so the repeat takes the short form.
    events: async () => [{ record_id: 'a', event_type: 'failure_alert', message: headLine('abc') }],
  };
  const open = [{ id: 'a', issue_id: 'ISSUE-900', title: news.headline, status: 'new', updated_at: 'u' } as Ticket];
  await applyFailureAlert(writer, { ...news, head: 'abc' }, 'c', open, 'seat', { emit: () => {}, warn: () => {} }, false);
  assert.match(notes[0]!, /ISSUE-5 \(issue-5\), ISSUE-6 \(issue-6\)/);
});
