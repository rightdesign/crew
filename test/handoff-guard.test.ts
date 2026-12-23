import { branchWebUrl } from '../src/forges.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { DEFAULT_CONTRACT } from '../src/contract.ts';
import { resolveRepoConfig } from '../src/repo-config.ts';
import {
  EVENT_MESSAGE_LIMIT, boundNote, inspectHandoff, inspectRemoteHandoff, describeGuardError, enforceHandoff, acceptanceLines, describeHandoffPush, guardStrayHandoffs, pushedEventBody, reviewAfterPush, HANDOFF_BOUNCED_MARKER, STRAY_HANDOFF_MARKER,
  type HandoffWriter, type HandoffLog,
} from '../src/handoff-guard.ts';
import { reviewAtHandoff } from '../src/pr-review.ts';
import type { Ticket } from '../src/tracker.ts';

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A primary checkout with a worktree on `crew-9`, and (optionally) an origin. */
function fixture(withRemote = true) {
  const root = mkdtempSync(join(tmpdir(), 'handoff-'));
  const dir = join(root, 'repo');
  const bare = join(root, 'origin.git');
  sh(root, 'init', '-q', '-b', 'main', dir);
  sh(dir, 'config', 'user.email', 't@example.com');
  sh(dir, 'config', 'user.name', 't');
  writeFileSync(join(dir, 'a.txt'), 'a');
  sh(dir, 'add', '.');
  sh(dir, 'commit', '-qm', 'base');
  if (withRemote) {
    sh(root, 'init', '-q', '--bare', bare);
    sh(dir, 'remote', 'add', 'origin', bare);
    sh(dir, 'push', '-q', 'origin', 'main');
  }
  const wt = join(root, 'repo-crew-9');
  sh(dir, 'worktree', 'add', '-q', wt, '-b', 'crew-9');
  writeFileSync(join(wt, 'b.txt'), 'b');
  sh(wt, 'add', '.');
  sh(wt, 'commit', '-qm', 'work');
  return { dir, wt, bare };
}

/** Makes the origin refuse every push, as an auth failure or a protected branch would. */
function rejectPushes(bare: string) {
  mkdirSync(join(bare, 'hooks'), { recursive: true });
  const hook = join(bare, 'hooks', 'pre-receive');
  writeFileSync(hook, '#!/bin/sh\necho "push refused by test" >&2\nexit 1\n');
  chmodSync(hook, 0o755);
}

const cfg = (dir: string) => resolveRepoConfig(null, undefined, dir);
const ticket = (over: Partial<Ticket> = {}): Ticket => ({
  id: 'row-9', issue_id: 'ISSUE-9', issue_tag: 'CREW-9', project_issue_prefix: 'CREW',
  status: 'fixed', assignee_id: null, updated_at: '2026-01-01T00:00:00Z', ...over,
});

test('passes when origin has the branch at the worktree HEAD', () => {
  const { dir, wt } = fixture();
  sh(wt, 'push', '-q', '--set-upstream', 'origin', 'crew-9');
  const v = inspectHandoff(dir, cfg(dir), ticket(), 'dev');
  assert.equal(v.kind, 'pushed');
  if (v.kind === 'pushed') assert.equal(v.sha, sh(wt, 'rev-parse', 'HEAD'));
});

test('bounces a branch that was never pushed', () => {
  const { dir } = fixture();
  const v = inspectHandoff(dir, cfg(dir), ticket(), 'dev');
  assert.equal(v.kind, 'bounce');
  if (v.kind === 'bounce') { assert.equal(v.origin, null); assert.match(v.reason, /never pushed/); }
});

test('bounces when origin is at a different sha than the worktree HEAD', () => {
  const { dir, wt } = fixture();
  sh(wt, 'push', '-q', '--set-upstream', 'origin', 'crew-9');
  writeFileSync(join(wt, 'c.txt'), 'c');
  sh(wt, 'add', '.');
  sh(wt, 'commit', '-qm', 'more work, unpushed');
  const v = inspectHandoff(dir, cfg(dir), ticket(), 'dev');
  assert.equal(v.kind, 'bounce');
  if (v.kind === 'bounce') {
    assert.equal(v.local, sh(wt, 'rev-parse', 'HEAD'));
    assert.notEqual(v.origin, v.local);
  }
});

test('skips a repo with no remote', () => {
  const { dir } = fixture(false);
  assert.equal(inspectHandoff(dir, cfg(dir), ticket(), 'dev').kind, 'unverified');
});

test('an unreachable remote is unverified, not a bounce', () => {
  const { dir, bare } = fixture();
  sh(dir, 'remote', 'set-url', 'origin', join(bare, 'does-not-exist'));
  assert.equal(inspectHandoff(dir, cfg(dir), ticket(), 'dev').kind, 'unverified');
});

function harness(t: Ticket) {
  const patches: Array<Record<string, unknown>> = [];
  const notes: string[] = [];
  const warns: string[] = [];
  const w: HandoffWriter = {
    ticket: async () => t,
    updateTicket: async (_id, p) => { patches.push(p); return {}; },
    postEvent: async (_id, body) => { notes.push(body); },
  };
  const log: HandoffLog = { emit: () => {}, warn: (m) => { warns.push(m); } };
  return { w, patches, notes, warns, log };
}

const input = (f: ReturnType<typeof fixture>, h: ReturnType<typeof harness>) => ({
  writer: h.w, contract: DEFAULT_CONTRACT, ticketId: 'row-9', role: 'dev', dir: f.dir, cfg: cfg(f.dir),
  seatId: 'seat-dev', shipName: 'Studio', hold: { column: 'held_by_ship_id', shipId: 'ship-A' }, log: h.log,
});

test('enforce: a matching push posts the pushed event and leaves the ticket at fixed', async () => {
  const f = fixture();
  sh(f.wt, 'push', '-q', '--set-upstream', 'origin', 'crew-9');
  const h = harness(ticket());
  const out = await enforceHandoff(input(f, h));
  assert.equal(out.kind, 'pushed');
  assert.deepEqual(h.patches, []);
  assert.deepEqual(h.notes, [pushedEventBody(sh(f.wt, 'rev-parse', 'HEAD'), 'origin', 'crew-9')]);
  assert.match(h.notes[0]!, /^pushed [0-9a-f]{40} to origin\/crew-9$/);
});

test('enforce: a hand-off records the pushed branch\'s web page when the table has branch_url (CREW-3255)', async () => {
  const f = fixture();
  sh(f.wt, 'push', '-q', '--set-upstream', 'origin', 'crew-9');
  const h = harness(ticket());
  await enforceHandoff({ ...input(f, h), branchLink: { column: 'branch_url', url: (b) => branchWebUrl('github.com', 'o/r', b) } });
  assert.deepEqual(h.patches, [{ branch_url: 'https://github.com/o/r/tree/crew-9' }]);
});

test('enforce: a hand-off without the column writes nothing beyond the event (CREW-3255)', async () => {
  const f = fixture();
  sh(f.wt, 'push', '-q', '--set-upstream', 'origin', 'crew-9');
  const h = harness(ticket());
  await enforceHandoff(input(f, h));
  assert.deepEqual(h.patches, []);
});

test('enforce: an unpushed fixed ticket whose push is refused goes back to in_progress, held by this ship again, with an event', async () => {
  const f = fixture();
  rejectPushes(f.bare);
  const h = harness(ticket({ assignee_id: null, held_by_ship_id: null }));
  const out = await enforceHandoff(input(f, h));
  assert.equal(out.kind, 'bounced');
  assert.deepEqual(h.patches, [{ status: 'in_progress', assignee_id: 'seat-dev', held_by_ship_id: 'ship-A' }]);
  assert.ok(h.notes[0]!.includes(HANDOFF_BOUNCED_MARKER));
  assert.match(h.notes[0]!, /Studio/);
  assert.match(h.notes[0]!, /never pushed/);
  assert.match(h.notes[0]!, /brief authorizes this push/);
});

test('enforce: a hold the session left in place is kept, and the assignee the hand-off set (QA seat) goes back to the running seat (CREW-2962)', async () => {
  const f = fixture();
  rejectPushes(f.bare);
  const h = harness(ticket({ assignee_id: 'seat-qa', held_by_ship_id: 'ship-A' }));
  await enforceHandoff(input(f, h));
  assert.deepEqual(h.patches, [{ status: 'in_progress', assignee_id: 'seat-dev' }]);
});

test('enforce: a missing remote branch is pushed by the runner, recorded as pushed, ticket stays fixed (CREW-2579)', async () => {
  const f = fixture();
  const h = harness(ticket());
  const out = await enforceHandoff(input(f, h));
  assert.equal(out.kind, 'pushed');
  assert.deepEqual(h.patches, []);
  const head = sh(f.wt, 'rev-parse', 'HEAD');
  assert.equal(h.notes[0], pushedEventBody(head, 'origin', 'crew-9'));
  assert.match(h.notes[1]!, /runner pushed/);
  assert.equal(sh(f.bare, 'rev-parse', 'refs/heads/crew-9'), head);
  assert.equal(sh(f.wt, 'rev-parse', '--abbrev-ref', 'crew-9@{upstream}'), 'origin/crew-9');
});

test('enforce: a remote strictly behind the local tip is fast-forwarded by the runner (CREW-2579)', async () => {
  const f = fixture();
  sh(f.wt, 'push', '-q', '--set-upstream', 'origin', 'crew-9');
  writeFileSync(join(f.wt, 'c.txt'), 'c');
  sh(f.wt, 'add', '.');
  sh(f.wt, 'commit', '-qm', 'unpushed follow-up');
  const h = harness(ticket());
  assert.equal((await enforceHandoff(input(f, h))).kind, 'pushed');
  assert.equal(sh(f.bare, 'rev-parse', 'refs/heads/crew-9'), sh(f.wt, 'rev-parse', 'HEAD'));
});

test('enforce: a diverged remote is never pushed over; it bounces with the reason (CREW-2579)', async () => {
  const f = fixture();
  sh(f.wt, 'push', '-q', '--set-upstream', 'origin', 'crew-9');
  const remoteTip = sh(f.wt, 'rev-parse', 'HEAD');
  sh(f.wt, 'reset', '-q', '--hard', 'main');
  writeFileSync(join(f.wt, 'x.txt'), 'x');
  sh(f.wt, 'add', '.');
  sh(f.wt, 'commit', '-qm', 'diverged local');
  const h = harness(ticket());
  assert.equal((await enforceHandoff(input(f, h))).kind, 'bounced');
  assert.equal(sh(f.bare, 'rev-parse', 'refs/heads/crew-9'), remoteTip);
  assert.deepEqual(h.patches, [{ status: 'in_progress', assignee_id: 'seat-dev', held_by_ship_id: 'ship-A' }]);
});

test('enforce: a refused push bounces with git\'s error quoted (CREW-2579)', async () => {
  const f = fixture();
  rejectPushes(f.bare);
  const h = harness(ticket());
  assert.equal((await enforceHandoff(input(f, h))).kind, 'bounced');
  assert.match(h.notes[0]!, /push refused by test/);
  assert.equal(h.patches[0]!.status, 'in_progress');
});

test('describeHandoffPush: reports would-push and leaves the remote unchanged (CREW-2579)', () => {
  const f = fixture();
  assert.equal(describeHandoffPush(f.dir, cfg(f.dir), ticket(), 'dev'), 'would push crew-9 to origin');
  assert.equal(sh(f.bare, 'branch', '--list', 'crew-9'), '');
  sh(f.wt, 'push', '-q', '--set-upstream', 'origin', 'crew-9');
  assert.equal(describeHandoffPush(f.dir, cfg(f.dir), ticket(), 'dev'), null);
});

test('enforce: a ticket held by another ship is not bounced by a stale run (CREW-1973)', async () => {
  const f = fixture();
  const h = harness(ticket({ held_by_ship_id: 'ship-B' }));
  assert.equal((await enforceHandoff(input(f, h))).kind, 'unverified');
  assert.deepEqual(h.patches, []);
  assert.deepEqual(h.notes, []);
  assert.equal(h.warns.length, 1);
});

test('enforce: a takeover by another ship during the run blocks the bounce (CREW-1973)', async () => {
  const f = fixture();
  const h = harness(ticket());
  h.w.events = async () => [{
    record_id: 'row-9', event_type: 'taken_over', occurred_at: '2026-01-01T01:00:00Z',
    message: 'Taken over from Mini (not seen recently) by Other; continuing from `abc1234` on origin.',
  }];
  const out = await enforceHandoff({ ...input(f, h), since: '2026-01-01T00:00:00Z' });
  assert.equal(out.kind, 'unverified');
  assert.deepEqual(h.patches, []);
  assert.deepEqual(h.notes, []);
});

test('enforce: a takeover before the run, or by this ship, still bounces an unpushed tip (CREW-1973)', async () => {
  const f = fixture();
  rejectPushes(f.bare);
  const h = harness(ticket());
  h.w.events = async () => [
    { record_id: 'row-9', event_type: 'taken_over', occurred_at: '2025-12-31T00:00:00Z', message: 'Taken over from X (not seen recently) by Other; no branch.' },
    { record_id: 'row-9', event_type: 'taken_over', occurred_at: '2026-01-01T01:00:00Z', message: 'Taken over from X (not seen recently) by Studio; no branch.' },
  ];
  const out = await enforceHandoff({ ...input(f, h), since: '2026-01-01T00:00:00Z' });
  assert.equal(out.kind, 'bounced');
});

test('enforce: a ship with no local branch never bounces another ship\'s hand-off (CREW-1973)', async () => {
  const f = fixture();
  sh(f.dir, 'worktree', 'remove', '--force', f.wt);
  sh(f.dir, 'branch', '-D', 'crew-9');
  const h = harness(ticket());
  assert.equal((await enforceHandoff(input(f, h))).kind, 'unverified');
  assert.deepEqual(h.patches, []);
  assert.deepEqual(h.notes, []);
  assert.equal(h.warns.length, 1);
});

test('enforce: a ticket not at fixed is not this guard\'s business', async () => {
  const f = fixture();
  const h = harness(ticket({ status: 'needs_info' }));
  assert.equal((await enforceHandoff(input(f, h))).kind, 'not-handed-off');
  assert.deepEqual(h.patches, []);
  assert.deepEqual(h.notes, []);
});

test('enforce: a ticket QA claimed before the guard ran still gets its pushed event (CREW-1729)', async () => {
  const f = fixture();
  sh(f.wt, 'push', '-q', '--set-upstream', 'origin', 'crew-9');
  const h = harness(ticket({ status: 'qa' }));
  const out = await enforceHandoff(input(f, h));
  assert.equal(out.kind, 'pushed');
  assert.deepEqual(h.patches, []);
  assert.deepEqual(h.notes, [pushedEventBody(sh(f.wt, 'rev-parse', 'HEAD'), 'origin', 'crew-9')]);
});

test('enforce: a claimed ticket with an unpushed branch is never bounced out of QA', async () => {
  const f = fixture();
  const h = harness(ticket({ status: 'verified' }));
  assert.equal((await enforceHandoff(input(f, h))).kind, 'failed');
  assert.deepEqual(h.patches, []);
  assert.deepEqual(h.notes, []);
});

test('enforce: a repo with no remote writes nothing', async () => {
  const f = fixture(false);
  const h = harness(ticket());
  assert.equal((await enforceHandoff(input(f, h))).kind, 'unverified');
  assert.deepEqual(h.patches, []);
  assert.deepEqual(h.notes, []);
});

const stray = (f: ReturnType<typeof fixture>, h: ReturnType<typeof harness>, t: Ticket, myShipId: string | null = 'ship-A') => ({
  writer: h.w, contract: DEFAULT_CONTRACT, candidates: [t], seatId: 'seat-dev', role: 'dev', myShipId, shipName: 'Studio',
  checkout: () => ({ dir: f.dir, cfg: cfg(f.dir) }), log: h.log,
});

const handoff = (t: Ticket, apiKeyId: string | null, at = '2026-01-01T00:00:05Z') => ({
  record_id: t.id, to: 'fixed', occurred_at: at, api_key_id: apiKeyId,
  actor_kind: 'agent', actor_id: null, actor_name: null, actor_record_id: null,
});

/** A held-by-ship-B stray check by a run on ship-A writing with `key-A`, over the given status changes. */
async function strayHeld(changes: (t: Ticket) => ReturnType<typeof handoff>[], extra: Record<string, unknown> = {}) {
  const f = fixture();
  sh(f.wt, 'push', '-q', '--set-upstream', 'origin', 'crew-9');
  const h = harness(ticket());
  const t = ticket({ held_by_ship_id: 'ship-B' });
  h.w.statusChanges = async () => changes(t);
  await guardStrayHandoffs({ ...stray(f, h, t), since: '2026-01-01T00:00:00Z', runKeyId: 'key-A', ...extra });
  return h;
}

test('stray: a fixed ticket held by another ship, written by this run, goes back to in_progress, hold and assignee untouched', async () => {
  const h = await strayHeld((t) => [handoff(t, 'key-A')]);
  assert.deepEqual(h.patches, [{ status: 'in_progress' }]);
  assert.ok(h.notes[0]!.includes(STRAY_HANDOFF_MARKER));
  assert.ok(h.warns.some((w) => /did not claim it/.test(w)));
});

test('stray: a hand-off another ship wrote is left alone before its runner records `pushed` (CREW-4923)', async () => {
  const h = await strayHeld((t) => [handoff(t, 'key-B')]);
  assert.deepEqual(h.patches, []);
  assert.deepEqual(h.notes, []);
});

test('stray: the newest hand-off write decides, so a holder writing after this run is left alone (CREW-4923)', async () => {
  const h = await strayHeld((t) => [handoff(t, 'key-B', '2026-01-01T00:00:09Z'), handoff(t, 'key-A')]);
  assert.deepEqual(h.patches, []);
});

test('stray: a held ticket with no hand-off write since this run began is left alone (CREW-4923)', async () => {
  const h = await strayHeld((t) => [handoff(t, 'key-A', '2025-12-31T23:59:55Z')]);
  assert.deepEqual(h.patches, []);
  assert.deepEqual(h.notes, []);
});

test('stray: a held ticket is left alone, with a warning, when the run key is unknown (CREW-4923)', async () => {
  const h = await strayHeld((t) => [handoff(t, null)], { runKeyId: undefined });
  assert.deepEqual(h.patches, []);
  assert.ok(h.warns.some((w) => /cannot be told/.test(w)));
});

test('stray: an unheld fixed ticket with a pushed local branch gets its pushed event', async () => {
  const f = fixture();
  sh(f.wt, 'push', '-q', '--set-upstream', 'origin', 'crew-9');
  const h = harness(ticket());
  const reviewed: string[] = [];
  await guardStrayHandoffs({ ...stray(f, h, ticket({ held_by_ship_id: null })), onPushed: async (_t, _r, sha) => { reviewed.push(sha); } });
  assert.deepEqual(reviewed, [sh(f.wt, 'rev-parse', 'HEAD')]);
  assert.deepEqual(h.patches, []);
  assert.deepEqual(h.notes, [pushedEventBody(sh(f.wt, 'rev-parse', 'HEAD'), 'origin', 'crew-9')]);
});

test('stray: an unheld fixed ticket whose branch is unpushed is bounced', async () => {
  const f = fixture();
  const h = harness(ticket());
  await guardStrayHandoffs(stray(f, h, ticket({ held_by_ship_id: null })));
  assert.deepEqual(h.patches, [{ status: 'in_progress', assignee_id: 'seat-dev' }]);
  assert.ok(h.notes[0]!.includes(HANDOFF_BOUNCED_MARKER));
});

test('stray: an unheld fixed ticket whose local branch is stale (origin ahead) is left alone', async () => {
  const f = fixture();
  sh(f.wt, 'push', '-q', '--set-upstream', 'origin', 'crew-9');
  const stale = sh(f.wt, 'rev-parse', 'HEAD');
  // Another ship builds on and pushes a newer tip; this checkout's branch stays at `stale`.
  writeFileSync(join(f.wt, 'c.txt'), 'c');
  sh(f.wt, 'add', '.');
  sh(f.wt, 'commit', '-qm', 'other ship');
  sh(f.wt, 'push', '-q', 'origin', 'crew-9');
  sh(f.wt, 'reset', '-q', '--hard', stale);
  const h = harness(ticket());
  await guardStrayHandoffs(stray(f, h, ticket({ held_by_ship_id: null })));
  assert.deepEqual(h.patches, []);
  assert.deepEqual(h.notes, []);
  assert.ok(h.warns.some((w) => /left alone/.test(w)));
});

test('stray: an unheld bounce restores the assignee the hand-off set to the running seat (CREW-2962)', async () => {
  const f = fixture();
  const h = harness(ticket());
  await guardStrayHandoffs(stray(f, h, ticket({ held_by_ship_id: null, assignee_id: 'seat-qa' })));
  assert.deepEqual(h.patches, [{ status: 'in_progress', assignee_id: 'seat-dev' }]);
});

test('stray: a local branch strictly ahead of origin is bounced', async () => {
  const f = fixture();
  sh(f.wt, 'push', '-q', '--set-upstream', 'origin', 'crew-9');
  writeFileSync(join(f.wt, 'd.txt'), 'd');
  sh(f.wt, 'add', '.');
  sh(f.wt, 'commit', '-qm', 'unpushed local');
  const h = harness(ticket());
  await guardStrayHandoffs(stray(f, h, ticket({ held_by_ship_id: null })));
  assert.equal(h.patches.length, 1);
});

test('stray: a qa run never inspects other hand-offs', async () => {
  const f = fixture();
  const h = harness(ticket());
  await guardStrayHandoffs({ ...stray(f, h, ticket({ held_by_ship_id: 'ship-B' })), role: 'qa' });
  assert.deepEqual(h.patches, []);
  assert.deepEqual(h.notes, []);
});

test('stray: a ticket held by this ship, or with no branch here, is not bounced', async () => {
  const f = fixture();
  const h = harness(ticket());
  await guardStrayHandoffs(stray(f, h, ticket({ held_by_ship_id: 'ship-A', issue_id: 'ISSUE-77', issue_tag: 'CREW-77' })));
  assert.deepEqual(h.patches, []);
  assert.deepEqual(h.notes, []);
  assert.ok(h.warns.length > 0);
});

// CREW-2600: the hand-off comment quotes every Acceptance line.
const ACCEPT = '## What\n\nx\n\n## Acceptance\n\n- A hand-off with four lines passes.\n- A comment with no checklist is **bounced**.\n- No section is unaffected.\n\n## Context\n\n- not acceptance\n';
const acceptHarness = (comment: string | null) => {
  const h = harness(ticket({ description: ACCEPT }));
  h.w.comments = async () => (comment === null ? [] : [
    { id: 'c1', ticket_id: 'row-9', team_member_id: 'seat-dev', body: comment, created_at: '2026-01-01T00:00:00Z' },
  ]);
  return h;
};

test('acceptanceLines reads only the Acceptance bullets', () => {
  assert.deepEqual(acceptanceLines(ACCEPT), [
    'A hand-off with four lines passes.', 'A comment with no checklist is **bounced**.', 'No section is unaffected.',
  ]);
  assert.deepEqual(acceptanceLines('## What\n\n- a'), []);
  assert.deepEqual(acceptanceLines(null), []);
});

test('enforce: a comment quoting every acceptance line is accepted', async () => {
  const f = fixture();
  sh(f.wt, 'push', '-q', '--set-upstream', 'origin', 'crew-9');
  const h = acceptHarness('- A hand-off with four lines passes. — `npm test` ok\n- A comment with no checklist is bounced. — guard test ok\n- No section is unaffected. — guard test ok');
  const out = await enforceHandoff(input(f, h));
  assert.equal(out.kind, 'pushed');
  assert.equal(h.patches.length, 0);
});

test('enforce: a comment without the checklist is bounced naming the missing lines', async () => {
  const f = fixture();
  sh(f.wt, 'push', '-q', '--set-upstream', 'origin', 'crew-9');
  const h = acceptHarness('Done, tests pass.');
  const out = await enforceHandoff(input(f, h));
  assert.equal(out.kind, 'bounced');
  assert.equal(h.patches[0]!.status, DEFAULT_CONTRACT.statuses.building);
  assert.match(h.notes[0]!, /Acceptance Checklist Missing/);
  assert.match(h.notes[0]!, /No section is unaffected\./);
});

test('enforce: no comment at all is bounced; a ticket with no Acceptance section is unaffected', async () => {
  const f = fixture();
  sh(f.wt, 'push', '-q', '--set-upstream', 'origin', 'crew-9');
  assert.equal((await enforceHandoff(input(f, acceptHarness(null)))).kind, 'bounced');
  const h = harness(ticket({ description: '## What\n\nno acceptance here' }));
  h.w.comments = async () => [];
  assert.equal((await enforceHandoff(input(f, h))).kind, 'pushed');
});

// CREW-2962: judge every comment since the run began; restore the building seat on a bounce.
const FULL = '- A hand-off with four lines passes. — ok\n- A comment with no checklist is bounced. — ok\n- No section is unaffected. — ok';
const seatComments = (h: ReturnType<typeof harness>, ...cs: Array<[string, string]>) => {
  h.w.comments = async () => cs.map(([at, body], n) => (
    { id: `c${n}`, ticket_id: 'row-9', team_member_id: 'seat-dev', body, created_at: at }));
};
const SINCE = '2026-01-01T10:00:00Z';

test('enforce: a complete hand-off comment followed by a short note is not bounced (CREW-2962)', async () => {
  const f = fixture();
  sh(f.wt, 'push', '-q', '--set-upstream', 'origin', 'crew-9');
  const h = harness(ticket({ description: ACCEPT, assignee_id: 'seat-qa' }));
  seatComments(h, ['2026-01-01T10:05:00Z', FULL], ['2026-01-01T10:20:00Z', 'The hand-off above stands.']);
  const out = await enforceHandoff({ ...input(f, h), since: SINCE });
  assert.equal(out.kind, 'pushed');
  assert.deepEqual(h.patches, []);
});

test('enforce: an earlier run\'s complete comment does not cover this run; the bounce names the judged comment and restores the seat (CREW-2962)', async () => {
  const f = fixture();
  sh(f.wt, 'push', '-q', '--set-upstream', 'origin', 'crew-9');
  const h = harness(ticket({ description: ACCEPT, assignee_id: 'seat-qa', held_by_ship_id: null }));
  seatComments(h, ['2026-01-01T09:00:00Z', FULL], ['2026-01-01T10:20:00Z', 'Done, tests pass.']);
  const out = await enforceHandoff({ ...input(f, h), since: SINCE });
  assert.equal(out.kind, 'bounced');
  assert.deepEqual(h.patches, [{ status: 'in_progress', assignee_id: 'seat-dev', held_by_ship_id: 'ship-A' }]);
  assert.match(h.notes[0]!, /posted at 2026-01-01T10:20:00Z/);
});

test('enforce: with no comment since the run began, the newest comment is judged (CREW-2962)', async () => {
  const f = fixture();
  sh(f.wt, 'push', '-q', '--set-upstream', 'origin', 'crew-9');
  const h = harness(ticket({ description: ACCEPT }));
  seatComments(h, ['2026-01-01T09:00:00Z', FULL]);
  assert.equal((await enforceHandoff({ ...input(f, h), since: SINCE })).kind, 'pushed');
});

test('enforce: a seat with no comments is bounced and the note says so (CREW-2962)', async () => {
  const f = fixture();
  sh(f.wt, 'push', '-q', '--set-upstream', 'origin', 'crew-9');
  const h = harness(ticket({ description: ACCEPT, assignee_id: 'seat-qa' }));
  seatComments(h);
  assert.equal((await enforceHandoff({ ...input(f, h), since: SINCE })).kind, 'bounced');
  assert.equal(h.patches[0]!.assignee_id, 'seat-dev');
  assert.match(h.notes[0]!, /no comment on the ticket/);
});

test('CREW-3033 remote-only: a run whose clone is gone is verified against the remote, not a local directory', async () => {
  const f = fixture();
  sh(f.wt, 'push', '-q', '--set-upstream', 'origin', 'crew-9');
  const h = harness(ticket());
  const gone = join(tmpdir(), 'handoff-no-such-clone');
  const out = await enforceHandoff({ ...input(f, h), dir: gone, origin: f.bare });
  assert.equal(out.kind, 'pushed');
  assert.deepEqual(h.warns, []);
  assert.deepEqual(h.notes, [pushedEventBody(sh(f.wt, 'rev-parse', 'HEAD'), 'origin', 'crew-9')]);
});

test('CREW-3033 remote-only: a branch that is not on the remote bounces, with no local branch to push', async () => {
  const f = fixture();
  const h = harness(ticket());
  const out = await enforceHandoff({ ...input(f, h), dir: join(tmpdir(), 'handoff-no-such-clone'), origin: f.bare });
  assert.equal(out.kind, 'bounced');
  assert.equal(h.patches[0]!.status, 'in_progress');
  assert.match(h.notes[0]!, /clone was deleted with its sandbox/);
});

test('CREW-3033 remote-only: an unreachable remote is unverified', () => {
  const f = fixture();
  const v = inspectRemoteHandoff(join(tmpdir(), 'handoff-no-such-remote.git'), cfg(f.dir), ticket(), 'dev');
  assert.equal(v.kind, 'unverified');
});

test('CREW-3033 remote-only: a not-handed-off ticket logs nothing to check and no warning', async () => {
  const f = fixture();
  const h = harness(ticket({ status: 'in_progress' }));
  const out = await enforceHandoff({ ...input(f, h), dir: join(tmpdir(), 'handoff-no-such-clone'), origin: f.bare });
  assert.equal(out.kind, 'not-handed-off');
  assert.deepEqual(h.warns, []);
});

test('CREW-3033: a missing working directory is reported as the clone being gone, not as a missing git', () => {
  const gone = join(tmpdir(), 'handoff-no-such-clone');
  const e = new Error("ENOENT: no such file or directory, posix_spawn 'git'");
  assert.match(describeGuardError(e, gone), /clone at .* is gone/);
  assert.match(describeGuardError(e, tmpdir()), /git is not installed/);
  assert.equal(describeGuardError(new Error('boom'), gone), 'boom');
});

test('CREW-3037: lostTicketReason names a closed or re-claimed ticket, not a QA claim', async () => {
  const { lostTicketReason } = await import('../src/handoff-guard.ts');
  const { DEFAULT_CONTRACT: C } = await import('../src/contract.ts');
  const t = (o: Record<string, unknown>) => ({ id: 'a', issue_id: 'ISSUE-1', ...o }) as never;
  assert.match(lostTicketReason(t({ status: 'closed_deployed' }), C, 'me')!, /closed_deployed/);
  assert.match(lostTicketReason(t({ status: 'in_progress', held_by_ship_id: 'other' }), C, 'me')!, /another ship/);
  assert.equal(lostTicketReason(t({ status: 'qa', held_by_ship_id: 'other' }), C, 'me'), null);
  assert.equal(lostTicketReason(t({ status: 'in_progress', held_by_ship_id: 'me' }), C, 'me'), null);
});

// CREW-3307: a bounce note always lands, or the ticket stays at the hand-off.
const longAccept = (n: number) => `## Acceptance\n\n${Array.from({ length: n }, (_, k) => `- Line ${k} ${'word '.repeat(60)}`).join('\n')}\n`;

test('enforce: a bounce note for a long Acceptance section stays under the event log limit and lists the lines once (CREW-3307)', async () => {
  const f = fixture();
  sh(f.wt, 'push', '-q', '--set-upstream', 'origin', 'crew-9');
  const h = harness(ticket({ description: longAccept(14) }));
  h.w.comments = async () => [];
  const out = await enforceHandoff(input(f, h));
  assert.equal(out.kind, 'bounced');
  assert.ok(h.notes[0]!.length <= EVENT_MESSAGE_LIMIT, `note is ${h.notes[0]!.length} chars`);
  assert.doesNotMatch(h.notes[0]!, /Not quoted verbatim/);
  assert.equal(h.notes[0]!.split('- Line 0 ').length - 1, 1);
  assert.match(h.notes[0]!, /Set back to `in_progress`/);
  assert.match(h.notes[0]!, /more in the ticket's Acceptance section/);
});

test('enforce: a short hand-off that quotes none of its lines lists them once (CREW-3307)', async () => {
  const f = fixture();
  sh(f.wt, 'push', '-q', '--set-upstream', 'origin', 'crew-9');
  const h = acceptHarness('Done.');
  await enforceHandoff(input(f, h));
  assert.equal(h.notes[0]!.split('No section is unaffected.').length - 1, 1);
});

test('enforce: a refused event is posted as a comment and the log carries the status and reason (CREW-3307)', async () => {
  const f = fixture();
  sh(f.wt, 'push', '-q', '--set-upstream', 'origin', 'crew-9');
  const h = acceptHarness('Done.');
  const comments: string[] = [];
  h.w.postEvent = async () => { throw new Error('posting a bounced event failed: HTTP 422: message must be shorter than 5000 characters'); };
  h.w.postComment = async (_id, body) => { comments.push(body); };
  const out = await enforceHandoff(input(f, h));
  assert.equal(out.kind, 'bounced');
  assert.equal(comments.length, 1);
  assert.match(comments[0]!, /Acceptance Checklist Missing/);
  assert.equal(h.patches[0]!.status, DEFAULT_CONTRACT.statuses.building);
  assert.ok(h.warns.some((w) => /HTTP 422: message must be shorter than 5000/.test(w) && /as a comment instead/.test(w)));
});

test('enforce: when neither the event nor the comment lands, the ticket is left at fixed (CREW-3307)', async () => {
  const f = fixture();
  sh(f.wt, 'push', '-q', '--set-upstream', 'origin', 'crew-9');
  const h = acceptHarness('Done.');
  h.w.postEvent = async () => { throw new Error('posting a bounced event failed: HTTP 500'); };
  h.w.postComment = async () => { throw new Error('comment refused'); };
  const out = await enforceHandoff(input(f, h));
  assert.equal(out.kind, 'unverified');
  assert.deepEqual(h.patches, []);
  assert.ok(h.warns.some((w) => /HTTP 500/.test(w) && /comment refused/.test(w)));
});

test('enforce: an unpushed branch whose bounce note cannot be delivered stays at fixed (CREW-3307)', async () => {
  const f = fixture();
  const h = harness(ticket());
  h.w.postEvent = async () => { throw new Error('HTTP 503'); };
  const out = await enforceHandoff(input(f, h));
  assert.equal(out.kind, 'unverified');
  assert.deepEqual(h.patches, []);
});

test('boundNote cuts an over-long note and says so', () => {
  const out = boundNote('x'.repeat(9000));
  assert.ok(out.length <= 4800);
  assert.match(out, /note cut/);
  assert.equal(boundNote('short'), 'short');
});

// CREW-3384: a worktree cut without `-b` is on a branch named after its directory.
function misnamed(withRemote = true) {
  const f = fixture(withRemote);
  sh(f.wt, 'branch', '-m', 'crew-9', 'repo-crew-9');
  return f;
}
const branchesOf = (dir: string) => sh(dir, 'branch', '--format=%(refname:short)').split('\n');
const remoteHeads = (bare: string) => sh(bare, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n');

test('repair: a misnamed branch is renamed to the contract name, pushed, and announced (CREW-3384)', async () => {
  const f = misnamed();
  const tip = sh(f.wt, 'rev-parse', 'HEAD');
  const h = harness(ticket());
  const out = await enforceHandoff(input(f, h));
  assert.equal(out.kind, 'pushed');
  assert.deepEqual(h.patches, []);
  assert.ok(!branchesOf(f.dir).includes('repo-crew-9'));
  assert.equal(sh(f.wt, 'branch', '--show-current'), 'crew-9');
  assert.equal(sh(f.bare, 'rev-parse', 'refs/heads/crew-9'), tip);
  assert.ok(h.notes.includes(pushedEventBody(tip, 'origin', 'crew-9')));
  const rename = h.notes.find((n) => /renamed the local branch/.test(n))!;
  assert.match(rename, /`repo-crew-9`/);
  assert.match(rename, /`crew-9`/);
});

test('repair: a claimed ticket gets the repair but is never pulled back (CREW-3384)', async () => {
  const f = misnamed();
  const h = harness(ticket({ status: 'qa' }));
  const out = await enforceHandoff(input(f, h));
  assert.equal(out.kind, 'pushed');
  assert.deepEqual(h.patches, []);
  assert.equal(remoteHeads(f.bare).includes('crew-9'), true);
});

test('repair: the misnamed remote branch at the same tip is deleted, at a different tip it is left and mentioned (CREW-3384)', async () => {
  const same = misnamed();
  sh(same.wt, 'push', '-q', 'origin', 'repo-crew-9');
  const h1 = harness(ticket());
  assert.equal((await enforceHandoff(input(same, h1))).kind, 'pushed');
  assert.deepEqual(remoteHeads(same.bare).sort(), ['crew-9', 'main']);
  assert.match(h1.notes.find((n) => /renamed the local branch/.test(n))!, /has been deleted/);

  const diff = misnamed();
  sh(diff.wt, 'push', '-q', 'origin', 'repo-crew-9');
  writeFileSync(join(diff.wt, 'c.txt'), 'c');
  sh(diff.wt, 'add', '.');
  sh(diff.wt, 'commit', '-qm', 'later work');
  const h2 = harness(ticket());
  assert.equal((await enforceHandoff(input(diff, h2))).kind, 'pushed');
  assert.deepEqual(remoteHeads(diff.bare).sort(), ['crew-9', 'main', 'repo-crew-9']);
  assert.match(h2.notes.find((n) => /renamed the local branch/.test(n))!, /different tip than the renamed branch, and was left in place/);
});

test('repair: a contract branch that is only behind is fast-forwarded, the worktree switched onto it, the misnamed branch gone (CREW-3686)', async () => {
  const f = misnamed();
  sh(f.dir, 'branch', 'crew-9', 'main');
  sh(f.wt, 'push', '-q', 'origin', 'repo-crew-9:crew-9');
  const tip = sh(f.wt, 'rev-parse', 'HEAD');
  const h = harness(ticket());
  const out = await enforceHandoff(input(f, h));
  assert.equal(out.kind, 'pushed');
  assert.deepEqual(h.patches, []);
  assert.equal(sh(f.wt, 'branch', '--show-current'), 'crew-9');
  assert.equal(sh(f.dir, 'rev-parse', 'crew-9'), tip);
  assert.ok(!branchesOf(f.dir).includes('repo-crew-9'));
  assert.equal(sh(f.bare, 'rev-parse', 'refs/heads/crew-9'), tip);
  assert.ok(h.notes.some((n) => /renamed the local branch/.test(n)));
  assert.ok(!h.notes.some((n) => /Hand-off Bounced/.test(n)));
});

test('repair: a contract branch that is behind and a remote that is behind are repaired and pushed as a fast-forward (CREW-3686)', async () => {
  const f = misnamed();
  sh(f.dir, 'branch', 'crew-9', 'main');
  sh(f.wt, 'push', '-q', 'origin', 'main:refs/heads/crew-9');
  const tip = sh(f.wt, 'rev-parse', 'HEAD');
  const h = harness(ticket());
  const out = await enforceHandoff(input(f, h));
  assert.equal(out.kind, 'pushed');
  assert.equal(sh(f.bare, 'rev-parse', 'refs/heads/crew-9'), tip);
  assert.equal(sh(f.wt, 'branch', '--show-current'), 'crew-9');
});

test('repair: a contract branch holding a commit HEAD lacks is refused; nothing moves and the note names both tips (CREW-3686)', async () => {
  const f = misnamed();
  sh(f.dir, 'branch', 'crew-9', 'main');
  sh(f.dir, 'worktree', 'add', '-q', join(f.dir, '..', 'tmp-div'), 'crew-9');
  const tmp = join(f.dir, '..', 'tmp-div');
  writeFileSync(join(tmp, 'z.txt'), 'z');
  sh(tmp, 'add', '.');
  sh(tmp, 'commit', '-qm', 'only on contract');
  sh(f.dir, 'worktree', 'remove', '--force', tmp);
  const toTip = sh(f.dir, 'rev-parse', 'crew-9');
  const head = sh(f.wt, 'rev-parse', 'HEAD');
  const h = harness(ticket({ held_by_ship_id: null }));
  const out = await enforceHandoff(input(f, h));
  assert.equal(out.kind, 'bounced');
  assert.equal(sh(f.dir, 'rev-parse', 'crew-9'), toTip);
  assert.equal(sh(f.wt, 'branch', '--show-current'), 'repo-crew-9');
  assert.equal(h.patches[0]!.status, 'in_progress');
  assert.match(h.notes[0]!, new RegExp(toTip));
  assert.match(h.notes[0]!, new RegExp(head));
  assert.match(h.notes[0]!, /git -C .* merge crew-9/);
  assert.doesNotMatch(h.notes[0]!, /branch missing|no branch to look for|git push/);
  assert.deepEqual(remoteHeads(f.bare), ['main']);
});

test('repair: a contract branch checked out in another worktree is refused naming that worktree (CREW-3686)', async () => {
  const f = misnamed();
  const other = join(f.dir, '..', 'tmp-other');
  sh(f.dir, 'worktree', 'add', '-q', other, '-b', 'crew-9', 'main');
  const h = harness(ticket({ held_by_ship_id: null }));
  const out = await enforceHandoff(input(f, h));
  sh(f.dir, 'worktree', 'remove', '--force', other);
  assert.equal(out.kind, 'bounced');
  assert.match(h.notes[0]!, /tmp-other/);
  assert.equal(sh(f.wt, 'branch', '--show-current'), 'repo-crew-9');
});

test('repair: a hand-off already on the remote at HEAD is never bounced for a local name (CREW-3686)', async () => {
  const f = misnamed();
  sh(f.dir, 'branch', 'crew-9', 'main');
  sh(f.dir, 'worktree', 'add', '-q', join(f.dir, '..', 'tmp-keep'), 'crew-9');
  const other = join(f.dir, '..', 'tmp-keep');
  sh(f.wt, 'push', '-q', 'origin', 'repo-crew-9:crew-9');
  const h = harness(ticket());
  const out = await enforceHandoff(input(f, h));
  sh(f.dir, 'worktree', 'remove', '--force', other);
  assert.equal(out.kind, 'pushed');
  assert.deepEqual(h.patches, []);
  assert.ok(h.notes.some((n) => /only the local branch name is off/i.test(n)));
});

test('enforce: a second identical bounce says so and a third parks the ticket with the diagnosis (CREW-3686)', async () => {
  const f = misnamed();
  sh(f.dir, 'branch', 'crew-9', 'main');
  const tmp = join(f.dir, '..', 'tmp-rep');
  sh(f.dir, 'worktree', 'add', '-q', tmp, 'crew-9');
  writeFileSync(join(tmp, 'z.txt'), 'z');
  sh(tmp, 'add', '.');
  sh(tmp, 'commit', '-qm', 'only on contract');
  sh(f.dir, 'worktree', 'remove', '--force', tmp);
  const h = harness(ticket({ held_by_ship_id: null }));
  const log: Array<{ record_id: string; event_type: string; message: string; occurred_at: string }> = [];
  h.w.postEvent = async (_id, body, _m, type) => {
    h.notes.push(body);
    log.push({ record_id: 'row-9', event_type: type ?? '', message: body, occurred_at: new Date(Date.now() + log.length * 1000).toISOString() });
  };
  h.w.events = async (type) => log.filter((e) => e.event_type === type);
  const run = () => enforceHandoff({ ...input(f, h), parkTo: 'op-1' });
  assert.equal((await run()).kind, 'bounced');
  assert.equal((await run()).kind, 'bounced');
  assert.equal((await run()).kind, 'bounced');
  assert.doesNotMatch(h.notes[0]!, /second bounce/);
  assert.match(h.notes[1]!, /second bounce for exactly the same state/);
  assert.match(h.notes[2]!, /Parked/);
  const last = h.patches.at(-1)!;
  assert.equal(last.status, DEFAULT_CONTRACT.statuses.needsHuman);
  assert.equal(last.assignee_id, 'op-1');
});

test('repair: a ship with no worktree for the ticket behaves as before (CREW-3384)', async () => {
  const f = fixture();
  sh(f.dir, 'worktree', 'remove', '--force', f.wt);
  sh(f.dir, 'branch', '-m', 'crew-9', 'other-name');
  const h = harness(ticket());
  const out = await enforceHandoff(input(f, h));
  assert.equal(out.kind, 'unverified');
  assert.ok(branchesOf(f.dir).includes('other-name'));
});

// --- CREW-5061: every recorded push is reviewed, and a failed review is said ----

for (const draft of [false, true]) {
  test(`review: a second hand-off on a ${draft ? 'draft' : 'ready'} pull request, base merged in between, requests the review for the new head (CREW-5061)`, async () => {
    const f = fixture();
    const requests: Array<unknown> = [];
    const hit: string[] = [];
    let url: string | undefined;
    const handOff = async () => {
      sh(f.wt, 'push', '-q', '--set-upstream', 'origin', 'crew-9');
      const h = harness(ticket());
      const out = await enforceHandoff(input(f, h));
      assert.equal(out.kind, 'pushed');
      if (out.kind !== 'pushed') return;
      await reviewAtHandoff({
        settings: { default: 'all', optInLabel: 'pr-review', optOutLabel: 'no-pr-review', reviewers: ['copilot'], draft, waitMinutes: 10 },
        contract: DEFAULT_CONTRACT, ticket: ticket(url ? { pr_url: url } : {}), hasPrUrlColumn: true, seatId: 'seat-dev',
        forges: { 'github.com': { username: 'x', token: { source: 'env', var: 'T' } } }, env: { T: 'tok' }, stateDir: '/tmp/none',
        host: 'github.com', remote: 'o/r', branch: 'crew-9', base: 'main', sha: out.sha, title: 't',
        fetcher: async () => ({ ok: true, status: 200, json: async () => [] }),
        rest: async (m, u) => {
          hit.push(`${m} ${u}`);
          if (m === 'POST' && u.endsWith('/pulls')) return { status: 201, body: { number: 12, html_url: 'https://github.com/o/r/pull/12' } };
          return { status: 200, body: { draft, state: 'open', body: 'Opened by crew for CREW-9' } };
        },
        writer: {
          updateTicket: async (_i, p) => { url = String(p.pr_url); },
          postComment: async () => {},
          postEvent: async (_i, _b, _m, type, extra) => { if (type === 'review_requested') requests.push(extra?.sha); },
        },
      });
    };
    await handOff();
    const first = sh(f.wt, 'rev-parse', 'HEAD');
    writeFileSync(join(f.dir, 'c.txt'), 'c');
    sh(f.dir, 'add', '.');
    sh(f.dir, 'commit', '-qm', 'base moved');
    sh(f.wt, 'merge', '-q', '--no-edit', 'main');
    await handOff();
    const second = sh(f.wt, 'rev-parse', 'HEAD');
    assert.notEqual(second, first);
    assert.deepEqual(requests, [first, second]);
    assert.equal(hit.filter((c) => c.endsWith('/pulls/12/copilot-code-review')).length, 2);
    assert.equal(hit.filter((c) => c.startsWith('POST') && c.endsWith('/pulls')).length, 1);
  });
}

test('review: a step that throws leaves a comment on the ticket naming the reason (CREW-5061)', async () => {
  const comments: string[] = [];
  const warns: string[] = [];
  const tracker = {
    ticket: async () => { throw new Error('tracker said 502'); },
    postComment: async (_id: string, body: string) => { comments.push(body); },
  } as unknown as Parameters<typeof reviewAfterPush>[2];
  await reviewAfterPush(
    { prReview: {} } as Parameters<typeof reviewAfterPush>[0], {} as Parameters<typeof reviewAfterPush>[1], tracker, ticket(),
    { dir: '/tmp/none', name: 'r' }, cfg('/tmp/none'), 'seat-dev', 'abcdef123456', false, { emit: () => {}, warn: (m) => { warns.push(m); } },
  );
  assert.equal(comments.length, 1);
  assert.match(comments[0]!, /no review was requested for abcdef12[\s\S]*tracker said 502/);
  assert.match(warns[0]!, /tracker said 502/);
});
