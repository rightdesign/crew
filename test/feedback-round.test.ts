import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONTRACT } from '../src/contract.ts';
import { decideRound, eligibleItems, itemComment, roundHistory, runFeedbackCycle, runRounds, ROUND_EVENT, ROUND_MOVED_EVENT, QUESTION_EVENT, type RoundContext } from '../src/feedback-round.ts';
import { withinWorkMode } from '../src/work-mode.ts';
import { buildingSlice } from '../src/select.ts';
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
    seat: 'dev', devSeat: 'devseat', designSeat: 'designseat', workModes: { modes: new Map([['p1', mode as 'automatic']]), agentAssignees: new Set() },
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

test('a round on a needs-design ticket goes to the design seat in a hybrid project (CREW-5011)', async () => {
  const h = ctx({}, 'hybrid');
  await runRounds(h.c, [fb([item('a')], { ticket: ticket({ needs_design: true }) })]);
  const patch = h.log.find((l) => l[0] === 'update')![1] as Record<string, unknown>;
  assert.equal(patch[contract.columns.assignee], 'designseat');

  // The ticket as the round left it is selected by the design lane and not by dev.
  const moved = ticket({ needs_design: true, status: patch[contract.columns.status], assignee_id: patch[contract.columns.assignee] });
  const wm = { modes: h.c.workModes.modes, agentAssignees: new Set(['devseat', 'designseat']) };
  const selectedBy = (role: 'dev' | 'design') => withinWorkMode(buildingSlice([moved], role), wm)
    .filter((t) => !t.assignee_id || t.assignee_id === `${role}seat`).length;
  assert.deepEqual([selectedBy('design'), selectedBy('dev')], [1, 0]);

  // A ship with no design seat leaves it unassigned rather than handing it to a lane that never sees it.
  const none = ctx({ designSeat: undefined }, 'hybrid');
  await runRounds(none.c, [fb([item('a')], { ticket: ticket({ needs_design: true }) })]);
  assert.equal((none.log.find((l) => l[0] === 'update')![1] as Record<string, unknown>)[contract.columns.assignee], null);
});

test('the feedback cycle hands the design seat on to the round (CREW-5011)', async () => {
  const h = ctx();
  const design = ticket({ needs_design: true });
  await runFeedbackCycle({
    tracker: { ...h.c.tracker, projectWorkModes: async () => new Map([['p1', 'hybrid' as const]]), events: async () => [], statusChanges: async () => [] } as never,
    contract, emit: h.c.emit, seat: 's', devSeat: 'devseat', designSeat: 'designseat', tickets: [design], repo: {}, now: () => NOW,
    read: async () => ({ read: [fb([item('a')], { ticket: design })], attention: [], clear: [], requests: 0 }), report: async () => {},
  });
  assert.equal((h.log.find((l) => l[0] === 'update')![1] as Record<string, unknown>)[contract.columns.assignee], 'designseat');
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
    tracker: { projectWorkModes: async () => new Map([['p1', 'automatic' as const]]), crewHasGithubLogin: async () => true, events: async () => [] } as never,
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

// --- CREW-4846: automated reviewers ---------------------------------------

const auto = (id: string, over: Partial<FeedbackItem> = {}): FeedbackItem => item(id, { author: 'copilot-pull-request-reviewer', standing: 'automated', approvedBy: [], ...over });
const roundsOf = (events: RunnerEvent[]) => events.filter((e) => e.event_type === ROUND_EVENT);
const movedOf = (events: RunnerEvent[]) => events.filter((e) => e.event_type === ROUND_MOVED_EVENT);

test('a quiet pull request with four automated items starts one round, each comment saying it is unapproved and marked automated', async () => {
  const { c, comments, events } = ctx();
  const out = await runRounds(c, [fb([auto('s', { kind: 'review', path: undefined, line: undefined }), auto('a'), auto('b'), auto('c')])]);
  assert.deepEqual(out.started, ['CREW-1']);
  assert.equal(comments.length, 4);
  for (const x of comments) assert.match(x.body!, /an automated reviewer's suggestion that no person has approved/);
  const r = roundsOf(events);
  assert.equal(r.length, 1);
  const items = r[0]!.metadata!.items as Array<{ automated?: boolean; detail: { automated?: boolean } }>;
  assert.equal(items.length, 4);
  assert.ok(items.every((i) => i.automated === true && i.detail.automated === true));
});

test('an approved item and an automated item form one round', async () => {
  const { c, comments, events } = ctx();
  await runRounds(c, [fb([item('a'), auto('b')])]);
  assert.equal(roundsOf(events).length, 1);
  assert.equal(comments.length, 2);
  assert.match(comments[0]!.body!, /approved as written/);
  assert.match(comments[1]!.body!, /no person has approved/);
});

test('a second cycle posts nothing; an edited automated item is not taken again', async () => {
  const first = ctx();
  await runRounds(first.c, [fb([auto('a')])]);
  const second = ctx({ rounds: roundsOf(first.events), moved: movedOf(first.events) });
  const out = await runRounds(second.c, [fb([auto('a', { body: 'edited' })])]);
  assert.deepEqual(out.started, []);
  assert.equal(second.comments.length, 0);
});

function threeAutomatedRounds(): RunnerEvent[] {
  return [1, 2, 3].map((n) => ({
    record_id: 't1', event_type: ROUND_EVENT, occurred_at: new Date(NOW - (10 - n) * 3_600_000).toISOString(),
    metadata: { round: String(n), items: [{ id: `old${n}`, replies: [], automated: true }] },
  }) as RunnerEvent);
}

test('three automated rounds on record: no round, one limit comment, never repeated; a person approving then starts one as approved', async () => {
  const rounds = threeAutomatedRounds();
  const moved = rounds.map((r) => ({ record_id: 't1', event_type: ROUND_MOVED_EVENT, occurred_at: r.occurred_at, metadata: { round: r.metadata!.round } }) as RunnerEvent);
  const a = ctx({ rounds, moved });
  const out = await runRounds(a.c, [fb([auto('n1'), auto('n2')])]);
  assert.deepEqual(out.started, []);
  assert.equal(a.comments.length, 1);
  assert.match(a.comments[0]!.body!, /limit of 3/);
  assert.ok(!a.log.some((l) => l[0] === 'update'));
  const limit = a.events.filter((e) => e.event_type === 'feedback_limit');
  assert.equal(limit.length, 1);
  const b = ctx({ rounds, moved, limit });
  await runRounds(b.c, [fb([auto('n1'), auto('n2')])]);
  assert.equal(b.comments.length, 0);
  // A person's approval of one of them starts a round with it as approved.
  const c2 = ctx({ rounds, moved, limit });
  const o2 = await runRounds(c2.c, [fb([item('n1', { author: 'copilot-pull-request-reviewer', approvedBy: ['pat'] }), auto('n2')])]);
  assert.deepEqual(o2.started, ['CREW-1']);
  assert.equal(c2.comments.length, 1);
  assert.match(c2.comments[0]!.body!, /approved by @pat/);
});

test('three rounds of approved items only, then an automated item: a round starts', async () => {
  const rounds = threeAutomatedRounds().map((r, n) => ({ ...r, metadata: { round: String(n), items: [{ id: `o${n}`, replies: [] }] } }) as RunnerEvent);
  const { c } = ctx({ rounds, moved: rounds.map((r) => ({ record_id: 't1', event_type: ROUND_MOVED_EVENT, metadata: { round: r.metadata!.round } }) as RunnerEvent) });
  const out = await runRounds(c, [fb([auto('z')])]);
  assert.deepEqual(out.started, ['CREW-1']);
});

test('an item taken as automated and later approved is taken again, as approved', async () => {
  const first = ctx();
  await runRounds(first.c, [fb([auto('a')])]);
  const second = ctx({ rounds: roundsOf(first.events), moved: movedOf(first.events) });
  // The comment the automated taking posted is on the ticket and carries the same link.
  second.comments.push({ body: first.comments[0]!.body });
  const out = await runRounds(second.c, [fb([item('a', { author: 'copilot-pull-request-reviewer', approvedBy: ['sam'] })])]);
  assert.deepEqual(out.started, ['CREW-1']);
  assert.equal(second.comments.length, 2);
  assert.match(second.comments[1]!.body!, /approved by @sam/);
  // And once taken as approved it is not taken again.
  const third = ctx({ rounds: [...roundsOf(first.events), ...roundsOf(second.events)], moved: [...movedOf(first.events), ...movedOf(second.events)] });
  const o3 = await runRounds(third.c, [fb([item('a', { approvedBy: ['sam'] })])]);
  assert.deepEqual(o3.started, []);
});

test('a merged pull request does not list an untaken automated item, and lists an approved one', async () => {
  const a = ctx();
  const none = await runRounds(a.c, [fb([auto('a')], { pull: 'merged' })]);
  assert.deepEqual(none.unaddressed, []);
  assert.equal(a.comments.length, 0);
  const b = ctx();
  await runRounds(b.c, [fb([auto('a'), item('b')], { pull: 'merged' })]);
  assert.equal(b.comments.length, 1);
  assert.ok(!b.comments[0]!.body!.includes('copilot'));
});

test('a repository with no automated items behaves as before: waiting items start nothing', async () => {
  const { c, comments } = ctx();
  const out = await runRounds(c, [fb([item('w', { standing: 'waiting', approvedBy: [] })])]);
  assert.deepEqual(out.started, []);
  assert.equal(comments.length, 0);
  const m = ctx({}, 'manual');
  assert.deepEqual((await runRounds(m.c, [fb([auto('a')])])).started, []);
});


// --- CREW-4847: asked items ---------------------------------------------------

const askedEvent: RunnerEvent = { record_id: 't1', event_type: QUESTION_EVENT, occurred_at: ago(40), metadata: { round: 'r', item: 'q', askedAt: ago(40) } };
const movedAfter: RunnerEvent = { record_id: 't1', event_type: ROUND_MOVED_EVENT, occurred_at: ago(49), metadata: { round: 'r' } };
const takenAsAutomated: RunnerEvent = { record_id: 't1', event_type: ROUND_EVENT, occurred_at: ago(50), metadata: { round: 'r', items: [{ id: 'q', replies: [], automated: true }] } };

test('an asked item waits: nothing starts until a qualifying person answers, then it is taken once more as approved', async () => {
  const h = roundHistory('t1', [takenAsAutomated], [], [], [], [], [askedEvent]);
  assert.ok(h.asked.has('q'));
  const waiting = { pull: 'open' as const, items: [auto('q')], lastActivityAt: ago(20) };
  assert.equal(decideRound(waiting, h, NOW, 10).kind, 'none');
  const answered = decideRound({ ...waiting, items: [item('q', { author: 'copilot-pull-request-reviewer', approvingReplies: [{ author: 'pat', body: 'use the second option', url: 'https://github.com/o/r/pull/1#r9' }] })] }, h, NOW, 10);
  assert.equal(answered.kind, 'start');
  const { c, comments } = ctx({ rounds: [takenAsAutomated], moved: [movedAfter], questions: [askedEvent] });
  await runRounds(c, [fb([item('q', { author: 'copilot-pull-request-reviewer', approvingReplies: [{ author: 'pat', body: 'use the second option', url: 'https://github.com/o/r/pull/1#r9' }] })])]);
  assert.equal(comments.length, 1);
  assert.match(comments[0]!.body!, /use the second option/);
  // A thumbs-down declines it for good.
  assert.equal(decideRound({ ...waiting, items: [auto('q', { standing: 'declined' })] }, h, NOW, 10).kind, 'none');
});

test('a merged pull request lists the unanswered question as unaddressed, once', async () => {
  const { c, comments, events } = ctx({ rounds: [takenAsAutomated], moved: [movedAfter], questions: [askedEvent] });
  const out = await runRounds(c, [fb([auto('q')], { pull: 'merged' })]);
  assert.deepEqual(out.unaddressed, ['CREW-1']);
  assert.match(comments[0]!.body!, /merged with the question the crew asked that nobody answered/);
  assert.match(comments[0]!.body!, /#q/);
  const again = ctx({ rounds: [takenAsAutomated], moved: [movedAfter], questions: [askedEvent], unaddressed: events.filter((e) => e.event_type === 'feedback_unaddressed') });
  await runRounds(again.c, [fb([auto('q')], { pull: 'merged' })]);
  assert.equal(again.comments.length, 0);
  // An automated item nobody asked about is still not listed.
  const none = ctx({ rounds: [], moved: [movedAfter] });
  await runRounds(none.c, [fb([auto('z')], { pull: 'merged' })]);
  assert.equal(none.comments.length, 0);
});

test('the cycle hands the read the items the crew asked about, and the settle hook the read', async () => {
  let seen: ReadonlyMap<string, string> | undefined;
  let settled = 0;
  await runFeedbackCycle({
    tracker: { projectWorkModes: async () => new Map([['p1', 'automatic' as const]]), crewHasGithubLogin: async () => true, events: async (t: string) => (t === QUESTION_EVENT ? [askedEvent] : []), statusChanges: async () => [] } as never,
    contract, emit: { emit: () => {}, warn: () => {}, error: () => {}, info: () => {} } as never, seat: 's', tickets: [ticket()], repo: {},
    read: async (i) => { seen = i.asked; return { read: [], attention: [], clear: [], requests: 0 }; }, report: async () => {},
    settleQuestions: () => { settled++; },
  });
  assert.equal(seen!.get('q'), ago(40));
  assert.equal(settled, 1);
});
