import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONTRACT } from '../src/contract.ts';
import { OUTCOME_EVENT } from '../src/feedback-answer.ts';
import { ROUND_EVENT } from '../src/feedback-round.ts';
import { postChangeReplies, dueReplies, pushedCommitOf, CHANGE_REPLY_POSTED_EVENT } from '../src/feedback-reply.ts';
import { isCrewPosted } from '../src/pr-feedback.ts';
import { openShipAttention } from '../src/ship-attention.ts';
import { State } from '../src/state.ts';
import type { RunnerEvent, Ticket } from '../src/tracker.ts';

const contract = { ...DEFAULT_CONTRACT, statuses: { ...DEFAULT_CONTRACT.statuses, reviewing: 'reviewing' } };
const ticket = { id: 't1', issue_id: 'CREW-1', issue_tag: 'CREW-1', status: 'reviewing' } as unknown as Ticket;
const item = (id: string, kind: 'thread' | 'conversation', url: string) => ({ id, detail: { kind, url, author: 'pat', approvedBy: ['pat'], body: 'x', approvingReplies: [] } });
const A = item('A', 'thread', 'https://github.com/o/r/pull/7#discussion_r11');
const B = item('B', 'conversation', 'https://github.com/o/r/pull/7#issuecomment-22');
const C = item('C', 'thread', 'https://github.com/o/r/pull/7#discussion_r33');
const roundEvent: RunnerEvent = { record_id: 't1', event_type: ROUND_EVENT, occurred_at: '2026-12-09T10:00:00Z', metadata: { round: '100', items: [A, B, C].map((i) => ({ id: i.id, replies: [], detail: i.detail })) } };
const outcome = (commits = true): RunnerEvent => ({
  record_id: 't1', event_type: OUTCOME_EVENT, occurred_at: '2026-12-09T11:00:00Z',
  metadata: { round: '100', commits, items: [
    { id: 'A', action: 'change', change: 'renamed x to count' }, { id: 'B', action: 'change', change: 'added a test' }, { id: 'C', action: 'answer', answer: 'because' },
  ] },
});
const review = (when = '2026-12-09T12:00:00Z'): RunnerEvent => ({ record_id: 't1', event_type: 'review', occurred_at: when, message: 'Pushed `crew-1` (abcdef12) to `origin` for review; moved to reviewing.' });

function harness(status = 201, existing: string[] = [], seed: RunnerEvent[] = [roundEvent, outcome(), review()]) {
  const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
  const events = [...seed];
  const state = new State(mkdtempSync(join(tmpdir(), 'fbrep-')));
  let st = status;
  const input = () => ({
    tracker: {
      postEvent: async (_t: string, _b: string, _s: string, type: string, extra?: Record<string, unknown>) => { events.push({ record_id: 't1', event_type: type, metadata: extra ?? null }); },
      events: async (type: string) => events.filter((e) => e.event_type === type),
      ticket: async () => ticket,
    },
    contract, emit: { emit: () => {}, warn: () => {}, info: () => {} } as never, routeName: 'issues/crew', seat: 'rel', role: 'dev',
    ticketIds: new Set(['t1']), forges: { 'github.com': { username: 'x', token: { source: 'env' as const, var: 'T' } } }, stateDir: '/tmp', env: { T: 'tok' },
    attention: { state, emit: { emit: () => {}, warn: () => {}, info: () => {} } as never },
    fetcher: async (url: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as Record<string, unknown>;
      if (st < 300) { posts.push({ url, body }); existing.push(String(body.body)); }
      return { ok: st < 300, status: st, json: async () => ({}) };
    },
    reader: async () => ({ ok: true, status: 200, json: async () => existing.map((body) => ({ body })) }),
  });
  return { posts, events, state, input, setStatus: (s: number) => { st = s; } };
}

test('two changed items get a reply naming the commit; the answered item gets nothing more', async () => {
  const h = harness();
  assert.equal(await postChangeReplies(h.input()), 2);
  assert.equal(h.posts.length, 2);
  const thread = h.posts.find((p) => p.url.endsWith('/pulls/7/comments'))!;
  assert.equal(thread.body.in_reply_to, 11);
  assert.match(String(thread.body.body), /Changed in \[`abcdef12`\]\(https:\/\/github\.com\/o\/r\/commit\/abcdef12\): renamed x to count/);
  const general = h.posts.find((p) => p.url.endsWith('/issues/7/comments'))!;
  assert.match(String(general.body.body), /Replying to https:\/\/github\.com\/o\/r\/pull\/7#issuecomment-22/);
  assert.ok(h.posts.every((p) => isCrewPosted(String(p.body.body)) && /Posted by the dev seat of the crew for CREW-1/.test(String(p.body.body))));
  assert.ok(!h.posts.some((p) => p.body.in_reply_to === 33));
});

test('only comments are posted: no resolve, no reaction, no review call', async () => {
  const h = harness();
  await postChangeReplies(h.input());
  assert.ok(h.posts.every((p) => /\/(pulls\/7\/comments|issues\/7\/comments)$/.test(p.url)));
});

test('a second cycle posts nothing', async () => {
  const h = harness();
  await postChangeReplies(h.input());
  assert.equal(await postChangeReplies(h.input()), 0);
  assert.equal(h.posts.length, 2);
});

test('a reply already on the thread but not recorded is not posted twice', async () => {
  const h = harness(201, ['old <!-- crew:pr-feedback-reply round=100 item=A -->']);
  assert.equal(await postChangeReplies(h.input()), 1);
  assert.equal(h.events.filter((e) => e.event_type === CHANGE_REPLY_POSTED_EVENT).length, 2);
});

test('GitHub refusing the reply raises attention naming the pull request and the reply lands once accepted', async () => {
  const h = harness(403);
  assert.equal(await postChangeReplies(h.input()), 0);
  const items = openShipAttention(h.state).filter((i) => i.kind === 'pr_feedback_reply_failed');
  assert.equal(items.length, 1);
  assert.match(items[0]!.message, /o\/r pull request #7/);
  assert.ok(!h.events.some((e) => e.event_type === CHANGE_REPLY_POSTED_EVENT));
  h.setStatus(201);
  assert.equal(await postChangeReplies(h.input()), 2);
  assert.equal(openShipAttention(h.state).filter((i) => i.kind === 'pr_feedback_reply_failed').length, 0);
});

test('a first hand-off, an unpushed round and a round without commits get no reply', async () => {
  assert.equal(await postChangeReplies(harness(201, [], [review()]).input()), 0);
  assert.equal(await postChangeReplies(harness(201, [], [roundEvent, outcome()]).input()), 0);
  assert.equal(await postChangeReplies(harness(201, [], [roundEvent, outcome(false), review()]).input()), 0);
  // A hand-off before the outcome is the earlier push, not this round's.
  assert.equal(await postChangeReplies(harness(201, [], [roundEvent, review('2026-12-09T09:00:00Z'), outcome()]).input()), 0);
});

test('the commit comes from the hand-off event', () => {
  assert.equal(pushedCommitOf('Pushed `b` (abcdef12) to `origin` for review'), 'abcdef12');
  assert.equal(pushedCommitOf('something else'), null);
  assert.equal(dueReplies(new Set(['other']), [outcome()], [roundEvent], [review()], []).length, 0);
});
