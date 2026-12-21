import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONTRACT } from '../src/contract.ts';
import { runSentBack, sentBackBrief, ticketsSentBack, SENT_BACK_EVENT } from '../src/sent-back.ts';
import { ROUND_EVENT, ROUND_MOVED_EVENT } from '../src/feedback-round.ts';
import type { Comment, RunnerEvent, StatusChange, Ticket } from '../src/tracker.ts';
import type { WorkModes } from '../src/work-mode.ts';
import { roleCandidates, type SelectionInput } from '../src/select.ts';

const contract = { ...DEFAULT_CONTRACT, statuses: { ...DEFAULT_CONTRACT.statuses, reviewing: 'reviewing' } };
const modes = (m: 'hybrid' | 'automatic'): WorkModes => ({ modes: new Map([['p1', m]]), agentAssignees: new Set() });
const t = (over: Record<string, unknown> = {}): Ticket => ({
  id: 't1', issue_id: 'CREW-1', issue_tag: 'CREW-1', status: 'reviewing', project_id: 'p1', assignee_id: 'dev', updated_at: 'u', ...over,
} as unknown as Ticket);
const seats = { dev: 'dev', design: 'des' };

test('a hybrid ticket under review assigned to this ship\'s dev or design seat is sent back', () => {
  assert.equal(ticketsSentBack([t()], contract, modes('hybrid'), seats).length, 1);
  assert.equal(ticketsSentBack([t({ assignee_id: 'des' })], contract, modes('hybrid'), seats).length, 1);
});

test('a person, another ship\'s seat, an automatic project or another status is left alone', () => {
  assert.equal(ticketsSentBack([t({ assignee_id: 'person' })], contract, modes('hybrid'), seats).length, 0);
  assert.equal(ticketsSentBack([t({ assignee_id: 'other-ship-dev' })], contract, modes('hybrid'), seats).length, 0);
  assert.equal(ticketsSentBack([t()], contract, modes('automatic'), seats).length, 0);
  assert.equal(ticketsSentBack([t({ status: 'accepted' })], contract, modes('hybrid'), seats).length, 0);
  assert.equal(ticketsSentBack([t({ assignee_id: null })], contract, modes('hybrid'), seats).length, 0);
});

function cycle(mode: 'hybrid' | 'automatic', tickets: Ticket[], dryRun = false) {
  const log: Array<[string, ...unknown[]]> = [];
  const tracker = {
    projectWorkModes: async () => modes(mode).modes,
    authorshipProbe: async () => ({ issueHeld: true, shipId: 'ship1' }),
    updateTicket: async (id: string, patch: Record<string, unknown>) => { log.push(['update', id, patch]); return {} as Ticket; },
    postEvent: async (id: string, _b: string, _s: string, type: string) => { log.push(['event', id, type]); },
  } as unknown as Parameters<typeof runSentBack>[0]['tracker'];
  const emit = { emit: () => {}, warn: () => {}, error: () => {}, info: () => {} } as never;
  Object.assign(tracker, { events: async () => [], statusChanges: async () => [] });
  return { log, run: () => runSentBack({ tracker, contract, emit, seat: 'rel', seats, tickets, dryRun, repo: { feedback: { enabled: false } }, read: async () => { throw new Error('not read'); } }) };
}

test('the move sets the building status, stamps this ship and records the event', async () => {
  const { log, run } = cycle('hybrid', [t()]);
  const moved = await run();
  assert.deepEqual([...moved], ['t1']);
  assert.deepEqual(log[0], ['update', 't1', { [contract.columns.status]: contract.statuses.building, [contract.columns.heldBy]: 'ship1' }]);
  assert.deepEqual(log[1], ['event', 't1', SENT_BACK_EVENT]);
});

test('an automatic project and a dry run write nothing', async () => {
  assert.equal((await cycle('automatic', [t()]).run()).size, 0);
  const d = cycle('hybrid', [t()], true);
  assert.equal((await d.run()).size, 0);
  assert.equal(d.log.length, 0);
});

test('the brief lists other authors\' comments, or says no instruction was found', () => {
  const ev: RunnerEvent[] = [{ record_id: 't1', event_type: SENT_BACK_EVENT, occurred_at: '2026-12-21T18:41:00Z' } as RunnerEvent];
  const cm = [
    { id: 'a', ticket_id: 't1', body: 'please handle the Copilot review', created_at: '2026-12-21T18:39:00Z', team_member_id: null },
    { id: 'b', ticket_id: 't1', body: 'my own note', created_at: '2026-12-21T18:00:00Z', team_member_id: 'dev' },
  ] as Comment[];
  const withComments = sentBackBrief(t(), ev, cm, ['dev'])!;
  assert.match(withComments, /Copilot review/);
  assert.doesNotMatch(withComments, /my own note/);
  assert.match(sentBackBrief(t(), ev, [], ['dev'])!, /No ticket comments were found/);
  assert.equal(sentBackBrief(t(), [], cm, ['dev']), null);
});

// --- the pull request's items, and the comments since review (QA bounce) ----

const item = (id: string, standing: string, over: Record<string, unknown> = {}) => ({
  id, kind: 'thread', url: `https://github.com/o/r/pull/1#${id}`, author: 'codex', body: `body ${id}`, createdAt: '2026-12-21T16:00:00Z',
  standing, approvedBy: standing === 'approved' ? ['brad'] : [], approvingReplies: [], ...over,
});

function reviewCycle(o: { items?: unknown[]; unreadable?: boolean; rounds?: RunnerEvent[]; enabled?: boolean; pull?: string; updateFails?: boolean } = {}) {
  const comments: string[] = [];
  const events: Array<{ type: string; extra: Record<string, unknown> }> = [];
  const updates: unknown[] = [];
  let reads = 0;
  const tracker = {
    projectWorkModes: async () => modes('hybrid').modes,
    authorshipProbe: async () => ({ issueHeld: false, shipId: null }),
    updateTicket: async (_id: string, patch: unknown) => { if (o.updateFails) throw new Error('409'); updates.push(patch); return {} as Ticket; },
    postEvent: async (_id: string, _b: string, _s: string, type: string, extra: Record<string, unknown>) => { events.push({ type, extra }); },
    postComment: async (_id: string, body: string) => { comments.push(body); },
    commentsForTickets: async () => [],
    events: async (type: string) => (type === ROUND_EVENT ? o.rounds ?? [] : []),
    statusChanges: async () => [{ record_id: 't1', to: 'reviewing', occurred_at: '2026-12-21T12:00:00Z' }],
    crewRows: async () => [],
    crewHasGithubLogin: async () => false,
  } as unknown as Parameters<typeof runSentBack>[0]['tracker'];
  const emit = { emit: () => {}, warn: () => {}, error: () => {}, info: () => {} } as never;
  const run = () => runSentBack({
    tracker, contract, emit, seat: 'rel', seats, tickets: [t()], nowMs: 5,
    repo: { ...(o.enabled === false ? { feedback: { enabled: false } } : {}) },
    read: async (input) => {
      reads++;
      assert.equal(input.anyApprover, true);
      return o.unreadable
        ? { read: [], attention: [{} as never], clear: [], requests: 0 }
        : { read: [{ ticket: t(), prUrl: 'u', pull: (o.pull ?? 'open') as 'open', items: (o.items ?? []) as never, lastActivityAt: null, truncated: false }], attention: [], clear: [], requests: 1 };
    },
  });
  return { run, comments, events, updates, reads: () => reads };
}

test('a send-back takes every unresolved item not declined into a round, waiting ones included', async () => {
  const c = reviewCycle({ items: [item('a', 'waiting'), item('b', 'automated'), item('c', 'approved'), item('d', 'declined'), item('e', 'held')] });
  await c.run();
  const round = c.events.find((e) => e.type === ROUND_EVENT)!;
  assert.deepEqual((round.extra.items as Array<{ id: string }>).map((i) => i.id), ['a', 'b', 'c', 'e']);
  assert.equal(c.comments.length, 4);
  assert.match(c.comments[0]!, /a person sent the ticket back from review/);
  assert.match(c.comments[2]!, /approved by @brad/);
  assert.deepEqual(c.events.map((e) => e.type), [ROUND_EVENT, ROUND_MOVED_EVENT, SENT_BACK_EVENT]);
  assert.deepEqual(c.events[2]!.extra, { from: 'reviewing', feedback: 'read', since: '2026-12-21T12:00:00Z' });
});

test('items an earlier round took are not taken again', async () => {
  const rounds = [{ record_id: 't1', event_type: ROUND_EVENT, occurred_at: '2026-12-21T10:00:00Z', metadata: { round: '1', items: [{ id: 'a', replies: [] }] } } as unknown as RunnerEvent];
  const c = reviewCycle({ items: [item('a', 'waiting'), item('b', 'waiting')], rounds });
  await c.run();
  assert.deepEqual((c.events.find((e) => e.type === ROUND_EVENT)!.extra.items as Array<{ id: string }>).map((i) => i.id), ['b']);
});

test('an unreadable pull request, an opted-out repository or a merged pull request still moves the ticket', async () => {
  for (const [o, feedback, reads] of [[{ unreadable: true }, 'unreadable', 1], [{ enabled: false }, 'off', 0], [{ pull: 'merged', items: [item('a', 'approved')] }, 'merged', 1]] as Array<[Parameters<typeof reviewCycle>[0], string, number]>) {
    const c = reviewCycle(o);
    assert.equal((await c.run()).size, 1);
    assert.equal(c.reads(), reads);
    assert.equal(c.comments.length, 0);
    assert.equal(c.events.find((e) => e.type === SENT_BACK_EVENT)!.extra.feedback, feedback);
  }
});

const sentEvent = (extra: Record<string, unknown> = {}): RunnerEvent[] => [{ record_id: 't1', event_type: SENT_BACK_EVENT, occurred_at: '2026-12-21T18:41:00Z', metadata: extra } as unknown as RunnerEvent];
const said = (id: string, at: string, body: string): Comment => ({ id, ticket_id: 't1', body, created_at: at, team_member_id: null }) as Comment;

test('the brief lists the comments since the move to review and says when the pull request could not be read', () => {
  const b = sentBackBrief(t(), sentEvent({ since: '2026-12-21T12:00:00Z', feedback: 'unreadable' }), [
    said('a', '2026-12-21T11:00:00Z', 'old news'), said('b', '2026-12-21T13:00:00Z', 'fix the banner'),
    said('c', '2026-12-21T18:40:00Z', 'Pull request feedback on CREW-1: a comment thread\n\nLink: x'),
  ], [])!;
  assert.match(b, /fix the banner/);
  assert.doesNotMatch(b, /old news|Link: x/);
  assert.match(b, /could not be read/);
});

test('the brief is gone once the ticket has moved on from building', () => {
  const moved = (to: string, at: string) => ({ record_id: 't1', to, occurred_at: at }) as StatusChange;
  const opts = { building: 'in_progress', statusChanges: [moved('in_progress', '2026-12-21T18:40:59Z')] };
  assert.ok(sentBackBrief(t(), sentEvent(), [], [], opts));
  const later = { ...opts, statusChanges: [...opts.statusChanges, moved('fixed', '2026-12-21T20:00:00Z'), moved('in_progress', '2026-12-21T21:00:00Z')] };
  assert.equal(sentBackBrief(t(), sentEvent(), [], [], later), null);
});

// The move alone is not enough: the lanes split on needs_design and take only their own seat (QA bounce).
for (const needsDesign of [true, false, null]) {
  for (const seat of ['dev', 'des']) {
    test(`needs_design ${needsDesign} assigned to ${seat}: the lane of that seat selects the moved ticket`, async () => {
      const ticket = t({ assignee_id: seat, needs_design: needsDesign });
      const { log, run } = cycle('hybrid', [ticket]);
      await run();
      const moved = { ...ticket, ...(log[0]![2] as Record<string, unknown>) } as Ticket;
      const input = { tickets: [moved], seats, workModes: { modes: modes('hybrid').modes, agentAssignees: new Set(['dev', 'des']) }, holds: new Set<string>(), blocked: new Set<string>(), comments: [], events: [], statusChanges: [], contract } as unknown as SelectionInput;
      const picked = { dev: roleCandidates('dev', input).length, design: roleCandidates('design', input).length };
      assert.deepEqual(picked, seat === 'dev' ? { dev: 1, design: 0 } : { dev: 0, design: 1 });
    });
  }
}

test('a board with no needs_design column gives a design-seat send-back to the dev seat', async () => {
  const { log, run } = cycle('hybrid', [t({ assignee_id: 'des' })]);
  await run();
  const patch = log[0]![2] as Record<string, unknown>;
  assert.equal(patch[contract.columns.assignee], 'dev');
  assert.ok(!(contract.columns.needsDesign in patch));
});
