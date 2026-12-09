import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONTRACT } from '../src/contract.ts';
import { decideRound, eligibleItems, itemComment, roundHistory, runFeedbackCycle, runRounds, ROUND_EVENT, ROUND_MOVED_EVENT, type RoundContext } from '../src/feedback-round.ts';
import { parseRepoConfig, DEFAULT_FEEDBACK_QUIET_MINUTES } from '../src/repo-config.ts';
import type { FeedbackItem, TicketFeedback } from '../src/pr-feedback.ts';
import type { RunnerEvent, Ticket } from '../src/tracker.ts';

const contract = { ...DEFAULT_CONTRACT, statuses: { ...DEFAULT_CONTRACT.statuses, reviewing: 'reviewing' } };
const NOW = Date.parse('2026-12-09T12:00:00Z');
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();

const item = (id: string, over: Partial<FeedbackItem> = {}): FeedbackItem => ({
  id, kind: 'thread', url: `https://github.com/o/r/pull/1#${id}`, author: 'pat', body: `fix ${id}`, path: 'a.ts', line: 3,
  createdAt: ago(30), standing: 'approved', approvedBy: ['pat'], approvingReplies: [], ...over,
});
const ticket = (over: Record<string, unknown> = {}): Ticket => ({
  id: 't1', issue_id: 'CREW-1', issue_tag: 'CREW-1', title: 'x', status: 'reviewing', project_id: 'p1', updated_at: 'u', ...over,
} as unknown as Ticket);
const fb = (items: FeedbackItem[], over: Partial<TicketFeedback> = {}): TicketFeedback => ({
  ticket: ticket(), prUrl: 'https://github.com/o/r/pull/1', pull: 'open', items, lastActivityAt: ago(20), truncated: false, ...over,
});

function ctx(over: Partial<RoundContext> = {}, mode = 'automatic') {
  const log: Array<[string, ...unknown[]]> = [];
  const comments: Array<{ body: string | null }> = [];
  const events: RunnerEvent[] = [];
  const c: RoundContext = {
    tracker: {
      postComment: async (_t: string, body: string) => { comments.push({ body }); log.push(['comment']); },
      postEvent: async (t: string, _b: string, _s: string, type: string, extra?: Record<string, unknown>) => {
        events.push({ record_id: t, event_type: type, occurred_at: new Date(NOW).toISOString(), metadata: extra ?? null }); log.push(['event', type]);
      },
      updateTicket: async (_id: string, patch: Record<string, unknown>) => { log.push(['update', patch]); return {} as Ticket; },
      commentsForTickets: async () => comments.map((x, n) => ({ id: String(n), ticket_id: 't1', body: x.body, created_at: '' })),
    } as unknown as RoundContext['tracker'],
    contract, emit: { emit: () => {}, warn: (m: string) => log.push(['warn', m]), error: () => {}, info: () => {} } as never,
    seat: 'dev', devSeat: 'devseat', workModes: { modes: new Map([['p1', mode as 'automatic']]), agentAssignees: new Set() },
    nowMs: NOW, quietMinutes: 10, rounds: [], moved: [], unaddressed: [], statusChanges: [], ...over,
  };
  return { c, log, comments, events };
}

test('a quiet pull request with an approved item starts a round; a waiting item is not posted', async () => {
  const { c, comments, log } = ctx();
  const out = await runRounds(c, [fb([item('a'), item('b', { standing: 'waiting', approvedBy: [] })])]);
  assert.deepEqual(out.started, ['CREW-1']);
  assert.equal(comments.length, 1);
  assert.match(comments[0]!.body!, /@pat/);
  assert.match(comments[0]!.body!, /a\.ts:3/);
  assert.match(comments[0]!.body!, /Link: https:\/\/github.com\/o\/r\/pull\/1#a/);
  const upd = log.find((l) => l[0] === 'update')![1] as Record<string, unknown>;
  assert.equal(upd[contract.columns.status], contract.statuses.building);
  assert.equal(upd[contract.columns.assignee], null);
});

test('activity inside the quiet period waits; the round then includes what arrived', () => {
  const recent = { pull: 'open' as const, items: [item('a')], lastActivityAt: ago(3) };
  const h = roundHistory('t1', [], [], []);
  assert.equal(decideRound(recent, h, NOW, 10).kind, 'wait');
  const later = decideRound({ ...recent, items: [item('a'), item('b')], lastActivityAt: ago(11) }, h, NOW, 10);
  assert.equal(later.kind, 'start');
  assert.equal((later as { items: unknown[] }).items.length, 2);
  assert.equal(decideRound({ ...recent, lastActivityAt: ago(3) }, h, NOW, 0).kind, 'start');
});

test('a second cycle posts nothing: taken items are recorded; a new approving reply makes one eligible again', async () => {
  const first = ctx();
  await runRounds(first.c, [fb([item('a')])]);
  const rounds = first.events.filter((e) => e.event_type === ROUND_EVENT);
  const moved = first.events.filter((e) => e.event_type === ROUND_MOVED_EVENT);
  const second = ctx({ rounds, moved });
  const out = await runRounds(second.c, [fb([item('a')])]);
  assert.deepEqual(out.started, []);
  assert.equal(second.comments.length, 0);
  // An edited body is not new; a new approving reply is.
  const taken = roundHistory('t1', rounds, moved, []).taken;
  assert.equal(eligibleItems([item('a', { body: 'edited' })], taken).length, 0);
  const reply = { author: 'sam', body: 'yes, do it', url: 'https://github.com/o/r/pull/1#r1' };
  const again = eligibleItems([item('a', { approvingReplies: [reply], approvedBy: ['pat', 'sam'] })], taken);
  assert.equal(again.length, 1);
  assert.match(itemComment(ticket(), again[0]!, taken), /yes, do it[\s\S]*Link: .*#r1/);
});

test('hybrid assigns the dev seat; manual does nothing', async () => {
  const h = ctx({}, 'hybrid');
  await runRounds(h.c, [fb([item('a')])]);
  assert.equal((h.log.find((l) => l[0] === 'update')![1] as Record<string, unknown>)[contract.columns.assignee], 'devseat');
  const m = ctx({}, 'manual');
  await runRounds(m.c, [fb([item('a')])]);
  assert.equal(m.log.length, 0);
});

test('a merged pull request lists outstanding approved items once and starts nothing', async () => {
  const a = ctx();
  const out = await runRounds(a.c, [fb([item('a')], { pull: 'merged' })]);
  assert.deepEqual(out.unaddressed, ['CREW-1']);
  assert.equal(a.comments.length, 1);
  assert.ok(!a.log.some((l) => l[0] === 'update'));
  const b = ctx({ unaddressed: a.events.filter((e) => e.event_type === 'feedback_unaddressed') });
  await runRounds(b.c, [fb([item('a')], { pull: 'merged' })]);
  assert.equal(b.comments.length, 0);
});

test('a failure after the comments and before the move: the next cycle repeats no comment and finishes the move', async () => {
  const first = ctx();
  const real = (first.c.tracker as unknown as { updateTicket: () => Promise<Ticket> }).updateTicket;
  (first.c.tracker as unknown as { updateTicket: () => Promise<Ticket> }).updateTicket = async () => { throw new Error('tracker blip'); };
  await runRounds(first.c, [fb([item('a')])]);
  assert.equal(first.comments.length, 1);
  assert.ok(first.log.some((l) => l[0] === 'warn'));
  (first.c.tracker as unknown as { updateTicket: unknown }).updateTicket = real;
  const rounds = first.events.filter((e) => e.event_type === ROUND_EVENT);
  // The next cycle: the record exists, no moved event.
  first.c.rounds = rounds;
  first.c.moved = [];
  const out = await runRounds(first.c, [fb([item('a')])]);
  assert.deepEqual(out.completed, ['CREW-1']);
  assert.equal(first.comments.length, 1);
  assert.ok(first.log.some((l) => l[0] === 'update'));

  // A failure between the comments and the record: the comment is not posted twice.
  const second = ctx();
  const post = second.c.tracker.postEvent;
  let fail = true;
  (second.c.tracker as unknown as { postEvent: unknown }).postEvent = async (...a: Parameters<typeof post>) => { if (fail) throw new Error('blip'); return post(...a); };
  await runRounds(second.c, [fb([item('a')])]);
  fail = false;
  await runRounds(second.c, [fb([item('a')])]);
  assert.equal(second.comments.length, 1);
});

test('a status change after the round also reads as moved', () => {
  const rounds: RunnerEvent[] = [{ record_id: 't1', event_type: ROUND_EVENT, occurred_at: ago(60), metadata: { round: 'r', items: [] } }];
  assert.ok(roundHistory('t1', rounds, [], []).unmoved);
  assert.equal(roundHistory('t1', rounds, [], [], [{ record_id: 't1', to: 'in_progress', occurred_at: ago(50), actor_kind: null, actor_id: null, actor_name: null, actor_record_id: null }]).unmoved, undefined);
});

test('opted out, no review tickets, or no GitHub username column: nothing is read', async () => {
  let reads = 0;
  const base = {
    tracker: { projectWorkModes: async () => new Map([['p1', 'automatic' as const]]), crewHasGithubLogin: async () => true } as never,
    contract, emit: { emit: () => {}, warn: () => {}, error: () => {}, info: () => {} } as never, seat: 's',
    read: async () => { reads++; return { read: [], attention: [], clear: [], requests: 0 }; }, report: async () => {},
  };
  await runFeedbackCycle({ ...base, tickets: [ticket()], repo: { feedback: { enabled: false } } });
  await runFeedbackCycle({ ...base, tickets: [ticket({ status: 'in_progress' })], repo: {} });
  assert.equal(reads, 0);
  await runFeedbackCycle({ ...base, tickets: [ticket()], repo: {} });
  assert.equal(reads, 1);
});

test('feedback settings: defaults, values and refusals', () => {
  const file = (y: string) => parseRepoConfig(`version: 1\nrelease:\n  mode: external\n${y}`, 'x/.crew.yaml');
  assert.equal(file('').feedback, undefined);
  assert.deepEqual(file('feedback:\n  enabled: false\n  quietMinutes: 3\n').feedback, { enabled: false, quietMinutes: 3 });
  assert.throws(() => file('feedback:\n  quietMinutes: -1\n'), /quietMinutes/);
  assert.throws(() => file('feedback:\n  enabled: maybe\n'), /enabled/);
  assert.equal(DEFAULT_FEEDBACK_QUIET_MINUTES, 10);
});
