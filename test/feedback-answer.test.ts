import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONTRACT } from '../src/contract.ts';
import { openRound, parseOutcome, feedbackRoundBrief, settleRound, postPendingAnswers, answerRequest, OUTCOME_EVENT, ANSWER_POSTED_EVENT, OUTCOME_FENCE, type OpenRound, type SettleWriter } from '../src/feedback-answer.ts';
import { ROUND_EVENT } from '../src/feedback-round.ts';
import { isCrewPosted, readReply } from '../src/pr-feedback.ts';
import { openShipAttention } from '../src/ship-attention.ts';
import { State } from '../src/state.ts';
import type { RunnerEvent, Ticket } from '../src/tracker.ts';

const contract = { ...DEFAULT_CONTRACT, statuses: { ...DEFAULT_CONTRACT.statuses, reviewing: 'reviewing' } };
const ticket = { id: 't1', issue_id: 'CREW-1', issue_tag: 'CREW-1', status: 'fixed', verified_sha: 'abc1234def' } as unknown as Ticket;
const VERIFIED = 'abc1234def0000000000000000000000000000aa';

const thread = { id: 'N1', detail: { kind: 'thread' as const, url: 'https://github.com/o/r/pull/7#discussion_r55', author: 'pat', approvedBy: ['pat'], path: 'a.ts', line: 3, body: 'why this?', approvingReplies: [] } };
const general = { id: 'N2', detail: { kind: 'conversation' as const, url: 'https://github.com/o/r/pull/7#issuecomment-9', author: 'pat', approvedBy: ['pat'], body: 'rename x', approvingReplies: [{ author: 'lee', body: 'yes please' }] } };
const roundEvent = (round = '100'): RunnerEvent => ({ record_id: 't1', event_type: ROUND_EVENT, occurred_at: '2026-12-09T10:00:00Z', metadata: { round, items: [thread, general].map((i) => ({ id: i.id, replies: [], detail: i.detail })) } });
const round: OpenRound = openRound('t1', [roundEvent()], [])!;

const block = (items: unknown[], r = '100') => `done\n\n\`\`\`${OUTCOME_FENCE}\n${JSON.stringify({ round: r, items })}\n\`\`\`\n`;
const both = [
  { item: thread.detail.url, action: 'answer', answer: 'because the cache is warm' },
  { item: general.id, action: 'change', change: 'renamed x to count' },
];

test('a round with no outcome event is open; an outcome closes it', () => {
  assert.equal(round.items.length, 2);
  const closed: RunnerEvent = { record_id: 't1', event_type: OUTCOME_EVENT, metadata: { round: '100' } };
  assert.equal(openRound('t1', [roundEvent()], [closed]), null);
  assert.equal(openRound('other', [roundEvent()], []), null);
  assert.ok(openRound('t1', [roundEvent('100'), { ...roundEvent('200'), occurred_at: '2026-12-09T11:00:00Z' }], [closed])!.round === '200');
});

test('the brief lists each item with author, approver, location, text and link', () => {
  const b = feedbackRoundBrief(ticket, round);
  assert.match(b, /Pull request feedback round on CREW-1/);
  assert.match(b, /@pat on `a\.ts:3`, approved by @pat/);
  assert.match(b, /Link: https:\/\/github\.com\/o\/r\/pull\/7#discussion_r55/);
  assert.match(b, /Approving reply from @lee/);
  assert.match(b, /crew-feedback-outcome/);
});

test('an outcome is read item by item; a missing or unknown entry is a problem', () => {
  const ok = parseOutcome(block(both), round)!;
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.ok && ok.items.map((i) => i.action), ['answer', 'change']);
  assert.equal(parseOutcome('no block here', round), null);
  const missing = parseOutcome(block([both[0]]), round)!;
  assert.equal(missing.ok, false);
  const bad = parseOutcome(block([{ item: 'zzz', action: 'change', change: 'x' }, ...both]), round)!;
  assert.equal(bad.ok, false);
  assert.equal(parseOutcome(block([{ item: thread.id, action: 'answer' }, both[1]]), round)!.ok, false);
});

function writer(over: { comment?: string | null; tip?: string } = {}) {
  const log: Array<[string, ...unknown[]]> = [];
  const w: SettleWriter = {
    updateTicket: async (_id, patch) => { log.push(['update', patch]); },
    postEvent: async (_t, _b, _s, type, extra) => { log.push(['event', type, extra]); },
    postComment: async (_t, body) => { log.push(['comment', body]); },
    events: async (type) => (type === ROUND_EVENT ? [roundEvent()] : type === 'pushed' ? [{ record_id: 't1', event_type: 'pushed', occurred_at: 'x', message: `pushed ${VERIFIED} to origin/b` }] : []),
    comments: async () => (over.comment === null ? [] : [{ id: 'c', ticket_id: 't1', [contract.comments.parent]: 't1', [contract.comments.author]: 'devseat', [contract.comments.createdAt]: '2026-12-09T11:00:00Z', [contract.comments.body]: over.comment ?? block(both) } as never]),
  };
  return { w, log };
}
const settle = (w: SettleWriter, tip: string) => settleRound({ writer: w, contract, ticket, tip, seatId: 'devseat', hold: { column: 'held_by_ship_id' }, since: '2026-12-09T10:30:00Z' });

test('commits on the branch: the outcome is recorded and the ordinary hand-off to QA stands', async () => {
  const { w, log } = writer();
  const s = await settle(w, 'f'.repeat(40));
  assert.equal(s.kind, 'changed');
  assert.ok(log.some((l) => l[0] === 'event' && l[1] === OUTCOME_EVENT));
  assert.ok(!log.some((l) => l[0] === 'update'));
});

test('no commits: the ticket returns to the review status, unassigned, verified_sha untouched', async () => {
  const { w, log } = writer({ comment: block([{ item: thread.id, action: 'answer', answer: 'a' }, { item: general.id, action: 'nothing' }]) });
  const s = await settle(w, VERIFIED);
  assert.equal(s.kind, 'answered');
  const upd = log.find((l) => l[0] === 'update')![1] as Record<string, unknown>;
  assert.equal(upd[contract.columns.status], 'reviewing');
  assert.equal(upd[contract.columns.assignee], null);
  assert.equal(upd.held_by_ship_id, null);
  assert.ok(!(contract.columns.verifiedSha in upd));
  assert.ok(log.some((l) => l[0] === 'comment' && /without a change/.test(String(l[1]))));
});

test('a hand-off with no readable outcome is sent back', async () => {
  const none = await settle(writer({ comment: null }).w, VERIFIED);
  assert.equal(none.kind, 'missing');
  const partial = writer({ comment: block([both[0]]) });
  const s = await settle(partial.w, VERIFIED);
  assert.equal(s.kind, 'missing');
  assert.ok(!partial.log.some((l) => l[0] === 'update'));
});

test('a ticket with no open round is judged as before', async () => {
  const { w } = writer();
  w.events = async () => [];
  assert.equal((await settle(w, VERIFIED)).kind, 'none');
  assert.equal((await settleRound({ writer: { ...w, events: undefined }, contract, ticket, tip: VERIFIED, seatId: 'devseat' })).kind, 'none');
});

test('an answer is a thread reply for a line comment and a linked conversation comment otherwise', () => {
  const t = answerRequest('github.com', 'o/r', 7, thread.detail, 'hi');
  assert.equal(t.url, 'https://api.github.com/repos/o/r/pulls/7/comments');
  assert.deepEqual(t.body, { body: 'hi', in_reply_to: 55 });
  const g = answerRequest('github.com', 'o/r', 7, general.detail, 'hi');
  assert.equal(g.url, 'https://api.github.com/repos/o/r/issues/7/comments');
  assert.match(String(g.body.body), /Replying to https:\/\/github\.com\/o\/r\/pull\/7#issuecomment-9/);
});

function answerHarness(status = 201) {
  const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
  const events: RunnerEvent[] = [
    roundEvent(),
    { record_id: 't1', event_type: OUTCOME_EVENT, occurred_at: 'z', metadata: { round: '100', items: [{ id: 'N1', url: thread.detail.url, action: 'answer', answer: 'because the cache is warm' }, { id: 'N2', url: general.detail.url, action: 'change', change: 'x' }] } },
  ];
  const state = new State(mkdtempSync(join(tmpdir(), 'fbans-')));
  const input = () => ({
    tracker: {
      postEvent: async (_t: string, _b: string, _s: string, type: string, extra?: Record<string, unknown>) => { events.push({ record_id: 't1', event_type: type, metadata: extra ?? null }); },
      events: async (type: string) => events.filter((e) => e.event_type === type),
      ticket: async () => ticket,
    },
    contract, emit: { emit: () => {}, warn: () => {}, info: () => {} } as never, routeName: 'issues/crew', seat: 'rel', role: 'dev',
    ticketIds: new Set(['t1']), forges: { 'github.com': { username: 'x', token: { source: 'env' as const, var: 'T' } } }, stateDir: '/tmp', env: { T: 'tok' },
    attention: { state, emit: { emit: () => {}, warn: () => {}, info: () => {} } as never },
    fetcher: async (url: string, init: { body: string }) => { posts.push({ url, body: JSON.parse(init.body) as Record<string, unknown> }); return { ok: status < 300, status, json: async () => ({}) }; },
  });
  return { posts, events, state, input };
}

test('an answer is posted once, signed and marked, and a second cycle posts nothing', async () => {
  const h = answerHarness();
  assert.equal(await postPendingAnswers(h.input()), 1);
  assert.equal(h.posts.length, 1);
  const body = String(h.posts[0]!.body.body);
  assert.match(body, /because the cache is warm/);
  assert.match(body, /Posted by the dev seat of the crew for CREW-1/);
  assert.ok(isCrewPosted(body));
  assert.equal(readReply(body), 'unsure');
  assert.ok(h.events.some((e) => e.event_type === ANSWER_POSTED_EVENT));
  assert.equal(await postPendingAnswers(h.input()), 0);
  assert.equal(h.posts.length, 1);
});

test('a refused post raises attention, does not throw, and is retried next cycle', async () => {
  const h = answerHarness(403);
  assert.equal(await postPendingAnswers(h.input()), 0);
  assert.equal(openShipAttention(h.state).filter((i) => i.kind === 'pr_feedback_reply_failed').length, 1);
  assert.ok(!h.events.some((e) => e.event_type === ANSWER_POSTED_EVENT));
  await postPendingAnswers(h.input());
  assert.equal(h.posts.length, 2);
});
