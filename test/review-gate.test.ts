import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONTRACT } from '../src/contract.ts';
import type { ForgesConfig } from '../src/forges.ts';
import type { RunnerEvent, Ticket } from '../src/tracker.ts';
import type { RawPull } from '../src/pr-feedback.ts';
import type { PrReviewSettings, Rest } from '../src/pr-review.ts';
import {
  REVIEW_APPROVED_EVENT, REVIEW_GATE_WAITING_EVENT, approvalOn, approvedVerifiedIds, gatedTicketIds, recordGatedHandoffs, reviewGateApplies, sweepReviewGate,
} from '../src/review-gate.ts';

const contract = DEFAULT_CONTRACT;
const forges: ForgesConfig = { 'github.com': { username: 'x', token: { source: 'env', var: 'GATE_T' } } };
const env = { GATE_T: 'tok' };
const SHA = 'abcdef1234567890';
const settings = (o: Partial<PrReviewSettings> = {}): PrReviewSettings => ({
  default: 'none', optInLabel: 'pr-review', optOutLabel: 'no-pr-review', reviewers: ['copilot'], draft: false, waitMinutes: 10, ...o,
});
const ticket = (extra: Record<string, unknown> = {}): Ticket => ({
  id: 't1', issue_id: 'ISSUE-7', title: 'x', status: contract.statuses.reviewing, project_id: 'p1', updated_at: 'u1',
  [contract.columns.verifiedSha]: SHA, [contract.columns.prUrl]: 'https://github.com/o/r/pull/9', ...extra,
}) as unknown as Ticket;
const review = (login: string, reviewState: string, commitOid: string, createdAt = '2026-12-19T03:00:00Z') => ({
  id: login + reviewState + createdAt, url: 'https://x/r', body: '', login, createdAt, reactions: [], reviewState, commitOid,
});
const pull = (reviews: ReturnType<typeof review>[], state: RawPull['state'] = 'OPEN'): RawPull => ({ state, threads: [], reviews, conversation: [], truncated: false });
const ev = (record_id: string, metadata: Record<string, unknown>): RunnerEvent => ({ record_id, metadata } as unknown as RunnerEvent);

test('gate applies only to a merging GitHub repo with a reviewing status and verified_sha', () => {
  const repo = { release: { mode: 'ci_auto' } } as never;
  assert.equal(reviewGateApplies(repo, contract, 'github.com', true), true);
  assert.equal(reviewGateApplies(repo, contract, 'github.com', false), false);
  assert.equal(reviewGateApplies(repo, contract, 'gitlab.com', true), false);
  assert.equal(reviewGateApplies({ release: { mode: 'external' } } as never, contract, 'github.com', true), false);
});

test('gated tickets: automatic mode and selected by label or default', async () => {
  const modes = { modes: new Map([['p1', 'automatic' as const], ['p2', 'hybrid' as const]]), agentAssignees: new Set<string>() };
  const tickets = [
    ticket({ id: 'a', labels: ['pr-review'] }), ticket({ id: 'b' }), ticket({ id: 'c', project_id: 'p2', labels: ['pr-review'] }),
    ticket({ id: 'd', labels: ['pr-review', 'no-pr-review'] }),
  ];
  const run = async (s: PrReviewSettings) => [...await gatedTicketIds({ settings: s, contract, tickets, modes })].sort();
  assert.deepEqual(await run(settings()), ['a']);
  assert.deepEqual(await run(settings({ default: 'all' })), ['a', 'b']);
  assert.deepEqual([...await gatedTicketIds({ settings: undefined, contract, tickets, modes })], []);
});

test('approval: the reviewer must approve the verified commit, and a later change request or other commit withdraws it', () => {
  const r = ['copilot'];
  assert.ok(approvalOn(pull([review('copilot-pull-request-reviewer', 'APPROVED', SHA)]), SHA, r));
  assert.equal(approvalOn(pull([review('copilot-pull-request-reviewer', 'APPROVED', 'ffffff1234567')]), SHA, r), null);
  assert.equal(approvalOn(pull([review('copilot-pull-request-reviewer', 'COMMENTED', SHA)]), SHA, r), null);
  assert.equal(approvalOn(pull([review('someone', 'APPROVED', SHA)]), SHA, r), null);
  assert.ok(approvalOn(pull([review('someone', 'APPROVED', SHA)]), SHA, ['copilot', '@someone']));
  assert.equal(approvalOn(pull([
    review('copilot-pull-request-reviewer', 'APPROVED', SHA, '2026-12-19T03:00:00Z'),
    review('copilot-pull-request-reviewer', 'CHANGES_REQUESTED', SHA, '2026-12-19T04:00:00Z'),
  ]), SHA, r), null);
  assert.ok(approvalOn(pull([
    review('copilot-pull-request-reviewer', 'APPROVED', SHA, '2026-12-19T03:00:00Z'),
    review('copilot-pull-request-reviewer', 'COMMENTED', SHA, '2026-12-19T04:00:00Z'),
  ]), SHA, r));
});

test('approved verified: only when the approval names the current verified_sha', () => {
  const t = ticket({ status: contract.statuses.verified });
  assert.equal(approvedVerifiedIds([t], contract, [ev('t1', { sha: SHA })]).has('t1'), true);
  assert.equal(approvedVerifiedIds([t], contract, [ev('t1', { sha: '0000000999999' })]).has('t1'), false);
  assert.equal(approvedVerifiedIds([t], contract, []).has('t1'), false);
  assert.equal(approvedVerifiedIds([ticket()], contract, [ev('t1', { sha: SHA })]).has('t1'), false);
});

function harness(p: RawPull, over: { requested?: RunnerEvent[]; waiting?: RunnerEvent[]; now?: number } = {}) {
  const posted: Array<{ type?: string; extra?: Record<string, unknown> }> = [];
  const updates: Array<Record<string, unknown>> = [];
  const calls: string[] = [];
  const warns: string[] = [];
  const rest: Rest = async (m, url) => { calls.push(`${m} ${url}`); return { status: 201, body: {} }; };
  const input = (t: Ticket) => ({
    settings: settings(), contract, seat: 'seat', tickets: [t], forges, stateDir: '/tmp/none', env,
    tracker: {
      updateTicket: async (_id: string, patch: Record<string, unknown>) => { updates.push(patch); },
      postEvent: async (_id: string, _b: string, _m: string, type?: string, extra?: Record<string, unknown>) => { posted.push({ type, extra }); },
      events: async (type: string) => (type === 'review_requested' ? over.requested ?? [] : over.waiting ?? []),
    },
    fetch: async () => p, rest: () => rest, now: over.now ?? Date.parse('2026-12-19T03:05:00Z'),
    warn: (m: string) => warns.push(m), emit: () => {},
  });
  return { input, posted, updates, calls, warns };
}

test('sweep: first sight requests the review of the verified sha, and no approval leaves the ticket at reviewing', async () => {
  const h = harness(pull([review('copilot-pull-request-reviewer', 'COMMENTED', SHA)]));
  const n = await sweepReviewGate(h.input(ticket()));
  assert.equal(n, 0);
  assert.deepEqual(h.updates, []);
  assert.deepEqual(h.posted.map((p) => p.type), ['review_requested']);
  assert.ok(h.calls.some((c) => c.includes('/pulls/9/copilot-code-review')));
});

test('sweep: a draft crew opened is marked ready before the gate requests the review (CREW-5040)', async () => {
  const h = harness(pull([]));
  const rest: Rest = async (m, url) => {
    h.calls.push(`${m} ${url}`);
    return { status: 200, body: m === 'GET' ? { draft: true, state: 'open', node_id: 'n', body: 'Opened by crew for ISSUE-7.' } : {} };
  };
  await sweepReviewGate({ ...h.input(ticket()), rest: () => rest });
  const ready = h.calls.findIndex((c) => c.endsWith('/graphql'));
  assert.ok(ready >= 0 && ready < h.calls.findIndex((c) => c.includes('copilot-code-review')));
});

test('sweep: an approval of the verified sha moves the ticket to verified and records it', async () => {
  const requested = [ev('t1', { sha: SHA, requested_at: '2026-12-19T03:00:00Z' })];
  const h = harness(pull([review('copilot-pull-request-reviewer', 'APPROVED', SHA)]), { requested });
  assert.equal(await sweepReviewGate(h.input(ticket())), 1);
  assert.deepEqual(h.updates, [{ [contract.columns.status]: contract.statuses.verified }]);
  assert.deepEqual(h.posted.map((p) => p.type), [REVIEW_APPROVED_EVENT]);
  assert.equal(h.calls.length, 0, 'no second request when one exists for this sha');
});

test('sweep: past the window with no approval says so once, and never moves the ticket', async () => {
  const requested = [ev('t1', { sha: SHA, requested_at: '2026-12-19T02:00:00Z' })];
  const h = harness(pull([]), { requested });
  assert.equal(await sweepReviewGate(h.input(ticket())), 0);
  assert.deepEqual(h.posted.map((p) => p.type), [REVIEW_GATE_WAITING_EVENT]);
  const again = harness(pull([]), { requested, waiting: [ev('t1', { sha: SHA })] });
  await sweepReviewGate(again.input(ticket()));
  assert.deepEqual(again.posted, []);
  assert.deepEqual(again.updates, []);
});

test('sweep: an approval of an older commit does not count after the branch moved', async () => {
  const requested = [ev('t1', { sha: SHA, requested_at: '2026-12-19T03:00:00Z' })];
  const h = harness(pull([review('copilot-pull-request-reviewer', 'APPROVED', '1111111aaaaaaa')]), { requested });
  assert.equal(await sweepReviewGate(h.input(ticket())), 0);
  assert.deepEqual(h.updates, []);
});

test('sweep: a closed pull request is left alone', async () => {
  const h = harness(pull([review('copilot-pull-request-reviewer', 'APPROVED', SHA)], 'CLOSED'), { requested: [ev('t1', { sha: SHA, requested_at: '2026-12-19T03:00:00Z' })] });
  assert.equal(await sweepReviewGate(h.input(ticket())), 0);
  assert.deepEqual(h.updates, []);
});

// CREW-5040: `hooks.pr` writes its own body, so the record of the hand-off is what marks its draft as crew's.
for (const [openedByHook, readied] of [[true, true], [undefined, false]] as const) {
  test(`sweep: a draft ${openedByHook ? 'hooks.pr opened is marked ready' : 'a person opened is left alone'} after the gate hand-off (CREW-5040)`, async () => {
    const h = harness(pull([]));
    const events: RunnerEvent[] = [];
    await recordGatedHandoffs(
      [{ ticket: ticket(), pushedAs: 'b', head: SHA, prUrl: 'https://github.com/o/r/pull/9', ...(openedByHook ? { openedByHook } : {}) }],
      { events: async () => [], postEvent: async (id, _b, _m, _t, extra) => { events.push(ev(id, extra ?? {})); } }, 'seat',
    );
    assert.equal(events.length, 1, 'the pull request is still recorded, so it is closed after the release');
    const rest: Rest = async (m, url) => {
      h.calls.push(`${m} ${url}`);
      return { status: 200, body: m === 'GET' ? { draft: true, state: 'open', node_id: 'n', body: 'opened by hooks.pr' } : {} };
    };
    const input = h.input(ticket());
    await sweepReviewGate({
      ...input, rest: () => rest,
      tracker: { ...input.tracker, events: async (type: string) => (type === 'review_pr_opened' ? events : []) },
    });
    assert.equal(h.calls.some((c) => c.endsWith('/graphql')), readied);
  });
}
