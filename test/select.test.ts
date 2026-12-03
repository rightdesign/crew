import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  selectRole, roleHasWork, roleTopRank, sliceFor, qaSlice, buildingSlice, actionableSummary, rankedCandidates, parkReplyAt,
} from '../src/select.ts';
import type { SelectionInput } from '../src/select.ts';
import type { Ticket } from '../src/tracker.ts';

const T = (o: Partial<Ticket> & { id: string; issue_id: string; status: string }): Ticket =>
  ({ updated_at: '2026-08-23T00:00:00.000Z', ...o }) as Ticket;

const input = (over: Partial<SelectionInput> = {}): SelectionInput => ({
  tickets: [], comments: [], watermark: '2026-01-01T00:00:00Z',
  blocked: new Set(), holds: new Set(['hold-1']),
  seats: { dev: 'dev-1', design: 'design-1', qa: 'qa-1' }, ...over,
});

test('the slices partition by status first, then needs_design', () => {
  const ts = [
    T({ id: 'a', issue_id: 'ISSUE-1', status: 'fixed', needs_design: true }),
    T({ id: 'b', issue_id: 'ISSUE-2', status: 'accepted', needs_design: true }),
    T({ id: 'c', issue_id: 'ISSUE-3', status: 'accepted' }),
    T({ id: 'd', issue_id: 'ISSUE-4', status: 'accepted', needs_design: null }),
  ];
  assert.deepEqual(qaSlice(ts).map((t) => t.id), ['a']);
  assert.deepEqual(buildingSlice(ts, 'design').map((t) => t.id), ['a', 'b']);
  // null needs_design reads as false — dev's, same as the prompt tells agents
  assert.deepEqual(buildingSlice(ts, 'dev').map((t) => t.id), ['c', 'd']);
});

test('QA wins any cycle it has work — a tie falls to verifying, not building', () => {
  const sel = selectRole(input({
    tickets: [
      T({ id: 'q', issue_id: 'ISSUE-1', status: 'fixed' }),
      T({ id: 'd', issue_id: 'ISSUE-2', status: 'accepted', severity: 's1' }),  // most urgent possible
    ],
  }));
  assert.deepEqual(sel.pending, ['qa', 'dev']);
  assert.equal(sel.selected, 'qa');
  assert.equal(sel.ranks.qa, -2);
});

test('between building roles, the most urgent ticket wins', () => {
  const sel = selectRole(input({
    tickets: [
      T({ id: 'a', issue_id: 'ISSUE-9', status: 'accepted', severity: 's3' }),
      T({ id: 'b', issue_id: 'ISSUE-8', status: 'accepted', severity: 's1', needs_design: true }),
    ],
  }));
  assert.equal(sel.selected, 'design');
  assert.ok(sel.ranks.design! < sel.ranks.dev!);
});

test('a held ticket cannot be the sole reason a cycle wakes', () => {
  const held = input({ tickets: [T({ id: 'a', issue_id: 'ISSUE-1', status: 'accepted', assignee_id: 'hold-1' })] });
  assert.equal(roleHasWork('dev', held).hasWork, false);
  assert.equal(roleTopRank('dev', held), 999_999_999_999);
  const free = input({ tickets: [T({ id: 'a', issue_id: 'ISSUE-1', status: 'accepted' })] });
  assert.equal(roleHasWork('dev', free).hasWork, true);
});

test('a dependency-blocked ticket cannot either — membership decides, not status', () => {
  const t = T({ id: 'a', issue_id: 'ISSUE-1', status: 'accepted' });
  assert.equal(roleHasWork('dev', input({ tickets: [t], blocked: new Set(['a']) })).hasWork, false);
  // a ticket still LABELLED blocked whose blockers cleared is startable again
  const stale = T({ id: 'b', issue_id: 'ISSUE-2', status: 'blocked' });
  assert.equal(roleHasWork('dev', input({ tickets: [stale] })).hasWork, true);
});

test('fixed never wakes a building role — it is QA\'s', () => {
  const i = input({ tickets: [T({ id: 'a', issue_id: 'ISSUE-1', status: 'fixed' })] });
  assert.equal(roleHasWork('dev', i).hasWork, false);
  assert.equal(roleHasWork('qa', i).hasWork, true);
});

// Status is needs_info, not in_progress, in these two: a self-assigned
// in_progress ticket is now always resumable (ISSUE-756) regardless of
// comments, which would swallow the very thing being isolated here — the
// pure comment-wake logic. needs_info is unaffected by that new path, so
// it stays a clean way to test newComments alone.
test('a new comment from someone else wakes a role; our own does not', () => {
  const t = T({ id: 'a', issue_id: 'ISSUE-1', status: 'needs_info', assignee_id: 'dev-1' });
  const at = '2026-06-01T00:00:00Z';
  const mine = input({ tickets: [t], comments: [{ ticket_id: 'a', team_member_id: 'dev-1', created_at: at }] as any });
  assert.equal(roleHasWork('dev', mine).hasWork, false);
  const theirs = input({ tickets: [t], comments: [{ ticket_id: 'a', team_member_id: 'qa-1', created_at: at }] as any });
  assert.equal(roleHasWork('dev', theirs).hasWork, true);
});

test('a comment older than the watermark does not wake anyone', () => {
  const t = T({ id: 'a', issue_id: 'ISSUE-1', status: 'needs_info', assignee_id: 'dev-1' });
  const c = [{ ticket_id: 'a', team_member_id: 'qa-1', created_at: '2025-01-01T00:00:00Z' }] as any;
  assert.equal(roleHasWork('dev', input({ tickets: [t], comments: c })).hasWork, false);
});

test('an unassigned in_progress ticket is back up for grabs', () => {
  const t = T({ id: 'a', issue_id: 'ISSUE-1', status: 'in_progress', assignee_id: null });
  assert.equal(roleHasWork('dev', input({ tickets: [t] })).hasWork, true);
});

test('a self-assigned in_progress ticket is resumable with no new comment (ISSUE-756)', () => {
  const t = T({ id: 'a', issue_id: 'ISSUE-1', status: 'in_progress', assignee_id: 'dev-1' });
  const r = roleHasWork('dev', input({ tickets: [t] }));
  assert.equal(r.hasWork, true);
  assert.match(r.reason, /resumable in_progress/);
});

test('a held self-assigned in_progress ticket is still not resumable — a person is driving it', () => {
  const t = T({ id: 'a', issue_id: 'ISSUE-1', status: 'in_progress', assignee_id: 'hold-1' });
  assert.equal(roleHasWork('dev', input({ tickets: [t] })).hasWork, false);
});

test('needs_planning/needs_review gate a self-assigned in_progress ticket out of auto-resume', () => {
  const planning = T({ id: 'a', issue_id: 'ISSUE-1', status: 'in_progress', assignee_id: 'dev-1', needs_planning: true });
  assert.equal(roleHasWork('dev', input({ tickets: [planning] })).hasWork, false);
  const review = T({ id: 'b', issue_id: 'ISSUE-2', status: 'in_progress', assignee_id: 'dev-1', needs_review: true });
  assert.equal(roleHasWork('dev', input({ tickets: [review] })).hasWork, false);

  // but a new comment from someone else still wakes it, same as any other gate
  const at = '2026-06-01T00:00:00Z';
  const withComment = input({
    tickets: [planning],
    comments: [{ ticket_id: 'a', team_member_id: 'qa-1', created_at: at }] as any,
  });
  assert.equal(roleHasWork('dev', withComment).hasWork, true);
});

test('a paused role is not selected, whatever its queue', () => {
  const i = input({
    tickets: [T({ id: 'a', issue_id: 'ISSUE-1', status: 'accepted', severity: 's1' })],
    paused: new Set(['dev' as const]),
  });
  assert.equal(roleHasWork('dev', i).hasWork, false);
  assert.equal(roleHasWork('dev', i).reason, 'paused');
  assert.equal(selectRole(i).selected, null);
});

test('a role this ship does not crew is never selected', () => {
  const i = input({ seats: { dev: 'dev-1' }, tickets: [T({ id: 'a', issue_id: 'ISSUE-1', status: 'fixed' })] });
  assert.equal(roleHasWork('qa', i).hasWork, false);
  assert.match(roleHasWork('qa', i).reason, /does not crew/);
});

test('every pending role stays pending — only one runs', () => {
  const sel = selectRole(input({
    tickets: [
      T({ id: 'q', issue_id: 'ISSUE-1', status: 'fixed' }),
      T({ id: 'd', issue_id: 'ISSUE-2', status: 'accepted' }),
      T({ id: 's', issue_id: 'ISSUE-3', status: 'accepted', needs_design: true }),
    ],
  }));
  assert.deepEqual(sel.pending, ['qa', 'dev', 'design']);
  assert.equal(sel.selected, 'qa');   // the other two are still pending next cycle
});

test('nothing to do is expressed as nothing, not as a default role', () => {
  const sel = selectRole(input());
  assert.deepEqual(sel.pending, []);
  assert.equal(sel.selected, null);
});

test('triage is a role, not a separate timer — one process, not two', () => {
  const i = input({
    seats: { dev: 'dev-1', qa: 'qa-1', triage: 'triage-1' },
    tickets: [T({ id: 'n', issue_id: 'ISSUE-1', status: 'new', assignee_id: 'triage-1' })],
  });
  const r = roleHasWork('triage', i);
  assert.equal(r.hasWork, true);
  assert.match(r.reason, /1 report\(s\) assigned to triage/);
  assert.equal(selectRole(i).selected, 'triage');
});

test('an unclassified report outranks building, but not verification', () => {
  const i = input({
    seats: { dev: 'dev-1', qa: 'qa-1', triage: 'triage-1' },
    tickets: [
      T({ id: 'n', issue_id: 'ISSUE-1', status: 'new', assignee_id: 'triage-1' }),
      T({ id: 'd', issue_id: 'ISSUE-2', status: 'accepted', severity: 's1' }),
    ],
  });
  // nothing to build can start until it is classified
  assert.equal(selectRole(i).selected, 'triage');

  const withQa = input({
    seats: { dev: 'dev-1', qa: 'qa-1', triage: 'triage-1' },
    tickets: [
      T({ id: 'n', issue_id: 'ISSUE-1', status: 'new', assignee_id: 'triage-1' }),
      T({ id: 'q', issue_id: 'ISSUE-3', status: 'fixed' }),
    ],
  });
  // ...but verifying finished work still comes first
  assert.equal(selectRole(withQa).selected, 'qa');
});

test('triage costs nothing on the cycles when nothing is new', () => {
  const i = input({ seats: { dev: 'dev-1', triage: 'triage-1' }, tickets: [] });
  assert.equal(roleHasWork('triage', i).hasWork, false);
  assert.match(roleHasWork('triage', i).reason, /nothing assigned to triage/);
});

test('a ship that does not crew triage is unaffected', () => {
  const i = input({ seats: { dev: 'dev-1' }, tickets: [T({ id: 'n', issue_id: 'ISSUE-1', status: 'new', assignee_id: 'triage-1' })] });
  assert.equal(roleHasWork('triage', i).hasWork, false);
  assert.match(roleHasWork('triage', i).reason, /does not crew/);
});

test('an unassigned report is NOT triage\'s — clearing the assignee is how it says done', () => {
  const seats = { dev: 'dev-1', qa: 'qa-1', triage: 'triage-1' };
  const assigned = input({ seats, tickets: [T({ id: 'n', issue_id: 'ISSUE-1', status: 'new', assignee_id: 'triage-1' })] });
  assert.equal(roleHasWork('triage', assigned).hasWork, true);

  // triage processed it: status moved, assignee cleared
  const done = input({ seats, tickets: [T({ id: 'n', issue_id: 'ISSUE-1', status: 'accepted' })] });
  assert.equal(roleHasWork('triage', done).hasWork, false);
});

test('a report triage could not classify is still not reassessed', () => {
  // The case a status check cannot survive: left at `new`, but unassigned.
  const seats = { dev: 'dev-1', triage: 'triage-1' };
  const i = input({ seats, tickets: [T({ id: 'n', issue_id: 'ISSUE-1', status: 'new' })] });
  assert.equal(roleHasWork('triage', i).hasWork, false);
});

test('reassigning to triage is how a human asks for another look', () => {
  const seats = { dev: 'dev-1', triage: 'triage-1' };
  const i = input({ seats, tickets: [T({ id: 'a', issue_id: 'ISSUE-1', status: 'accepted', assignee_id: 'triage-1' })] });
  assert.equal(roleHasWork('triage', i).hasWork, true);   // whatever its status
});

// ---------------------------------------------------------------------------
// actionableSummary (ISSUE-382)
// ---------------------------------------------------------------------------

test('actionableSummary pools candidates across every pending role and picks the most urgent', () => {
  const i = input({
    tickets: [
      T({ id: 'a', issue_id: 'ISSUE-9', status: 'accepted', severity: 's3' }),
      T({ id: 'b', issue_id: 'ISSUE-8', status: 'accepted', severity: 's1', needs_design: true }),
    ],
  });
  const summary = actionableSummary(i, ['dev', 'design']);
  assert.equal(summary.count, 2);
  assert.equal(summary.top?.id, 'b');   // s1 outranks s3
});

test('actionableSummary counts nothing for a role that is not pending', () => {
  const i = input({
    tickets: [T({ id: 'a', issue_id: 'ISSUE-1', status: 'accepted' })],
  });
  assert.deepEqual(actionableSummary(i, ['design']), { count: 0 });
});

test('actionableSummary excludes held and blocked tickets, same as roleTopRank', () => {
  const i = input({
    tickets: [
      T({ id: 'a', issue_id: 'ISSUE-1', status: 'accepted', assignee_id: 'hold-1' }),
      T({ id: 'b', issue_id: 'ISSUE-2', status: 'accepted' }),
    ],
    blocked: new Set(['b']),
  });
  assert.deepEqual(actionableSummary(i, ['dev']), { count: 0 });
});

// ---------------------------------------------------------------------------
// rankedCandidates (ISSUE-395)
// ---------------------------------------------------------------------------

test('rankedCandidates is roleCandidates in the same most-urgent-first order roleTopRank uses', () => {
  const i = input({
    tickets: [
      T({ id: 'a', issue_id: 'ISSUE-3', status: 'accepted', severity: 's3' }),
      T({ id: 'b', issue_id: 'ISSUE-1', status: 'accepted', severity: 's1' }),
      T({ id: 'c', issue_id: 'ISSUE-2', status: 'accepted', severity: 's2' }),
    ],
  });
  assert.deepEqual(rankedCandidates('dev', i).map((t) => t.id), ['b', 'c', 'a']);
});

test('rankedCandidates excludes held and blocked tickets, same as roleCandidates', () => {
  const i = input({
    tickets: [
      T({ id: 'a', issue_id: 'ISSUE-1', status: 'accepted', assignee_id: 'hold-1' }),
      T({ id: 'b', issue_id: 'ISSUE-2', status: 'accepted' }),
    ],
    blocked: new Set(['b']),
  });
  assert.deepEqual(rankedCandidates('dev', i), []);
});

test('a ticket in a stopped repo is invisible to the building roles but not to QA (CREW-1403)', () => {
  const ts = [
    T({ id: 'a', issue_id: 'ISSUE-1', status: 'accepted', repo_id: 'r-stopped' }),
    T({ id: 'q', issue_id: 'ISSUE-2', status: 'fixed', repo_id: 'r-stopped' }),
  ];
  const repoStop = (t: Ticket) => (t.repo_id === 'r-stopped' ? 'diverged' : null);
  assert.equal(roleHasWork('dev', input({ tickets: ts })).hasWork, true);
  assert.equal(roleHasWork('dev', input({ tickets: ts, repoStop })).hasWork, false);
  assert.deepEqual(rankedCandidates('dev', input({ tickets: ts, repoStop })), []);
  assert.equal(roleHasWork('qa', input({ tickets: ts, repoStop })).hasWork, true);
});

// CREW-1493: work modes (manual / hybrid / automatic) across every role
const WM = (agents: string[] = ['dev-1', 'dev-2', 'qa-1', 'qa-2', 'design-1']) => ({
  modes: new Map([['pa', 'automatic'], ['pm', 'manual'], ['ph', 'hybrid']] as const),
  agentAssignees: new Set(agents),
});
const mode = (tickets: Ticket[], role: 'dev' | 'qa' | 'triage' | 'design', agents?: string[]) =>
  input({ tickets, workModes: WM(agents), seats: { dev: 'dev-1', design: 'design-1', qa: 'qa-1', triage: 'triage-1' } });

test('a manual project is invisible to dev, design, QA and triage, whoever it is assigned to', () => {
  const ts = [
    T({ id: 'a', issue_id: 'ISSUE-1', status: 'accepted', project_id: 'pm', assignee_id: 'dev-1' }),
    T({ id: 'f', issue_id: 'ISSUE-2', status: 'fixed', project_id: 'pm', assignee_id: 'qa-1' }),
    T({ id: 'n', issue_id: 'ISSUE-3', status: 'new', project_id: 'pm', assignee_id: 'triage-1' }),
  ];
  for (const role of ['dev', 'qa', 'triage'] as const) {
    assert.equal(roleHasWork(role, mode(ts, role)).hasWork, false, role);
  }
  assert.equal(selectRole(mode(ts, 'dev')).selected, null);
});

test('a project-less ticket is never selected', () => {
  const ts = [T({ id: 'u', issue_id: 'ISSUE-1', status: 'accepted' }), T({ id: 'f', issue_id: 'ISSUE-2', status: 'fixed' })];
  assert.equal(selectRole(mode(ts, 'dev')).selected, null);
});

test('hybrid: an unassigned accepted ticket is never selected; assigned to any ship\'s agent row it is', () => {
  const un = T({ id: 'u', issue_id: 'ISSUE-1', status: 'accepted', project_id: 'ph' });
  assert.equal(selectRole(mode([un], 'dev')).selected, null);
  const other = T({ ...un, id: 'o', assignee_id: 'dev-2' });
  assert.equal(selectRole(mode([other], 'dev')).selected, 'dev');
});

test('hybrid: a person or hold assignee does not qualify', () => {
  const t = T({ id: 'h', issue_id: 'ISSUE-1', status: 'accepted', project_id: 'ph', assignee_id: 'hold-1' });
  assert.equal(selectRole(mode([t], 'dev')).selected, null);
});

test('hybrid: a fixed ticket reaches QA only when assigned to a QA agent row', () => {
  const f = T({ id: 'f', issue_id: 'ISSUE-1', status: 'fixed', project_id: 'ph' });
  assert.equal(selectRole(mode([f], 'qa')).selected, null);
  assert.equal(selectRole(mode([T({ ...f, assignee_id: 'qa-2' })], 'qa')).selected, 'qa');
});

test('triage works only automatic-project tickets', () => {
  const mk = (project_id: string) => T({ id: project_id, issue_id: 'ISSUE-1', status: 'new', project_id, assignee_id: 'triage-1' });
  assert.equal(roleHasWork('triage', mode([mk('pa')], 'triage')).hasWork, true);
  assert.equal(roleHasWork('triage', mode([mk('ph')], 'triage')).hasWork, false);
});

test('automatic projects, and no mode map at all, behave as before', () => {
  const ts = [T({ id: 'u', issue_id: 'ISSUE-1', status: 'accepted', project_id: 'pa' })];
  assert.equal(selectRole(mode(ts, 'dev')).selected, 'dev');
  assert.equal(selectRole(input({ tickets: [T({ id: 'x', issue_id: 'ISSUE-2', status: 'accepted' })] })).selected, 'dev');
});

test('a fixed or qa ticket with an unresolved blocker is not a QA candidate; it returns once the blocker resolves (CREW-1506)', () => {
  const ts = [
    T({ id: 'f', issue_id: 'ISSUE-1', status: 'fixed', blocked_by: ['x'] }),
    T({ id: 'q', issue_id: 'ISSUE-2', status: 'qa', blocked_by: ['x'] }),
    T({ id: 'ok', issue_id: 'ISSUE-3', status: 'fixed' }),
  ];
  const held = input({ tickets: ts, blocked: new Set(['f', 'q']) });
  assert.deepEqual(rankedCandidates('qa', held).map((t) => t.id), ['ok']);
  assert.equal(roleHasWork('qa', held).hasWork, true);
  const onlyBlocked = input({ tickets: ts.slice(0, 2), blocked: new Set(['f', 'q']) });
  assert.equal(roleHasWork('qa', onlyBlocked).hasWork, false);
  assert.deepEqual(rankedCandidates('qa', onlyBlocked), []);
  // Blocker closed: the sweep's set no longer names them.
  const cleared = input({ tickets: ts.slice(0, 2), blocked: new Set() });
  assert.deepEqual(rankedCandidates('qa', cleared).map((t) => t.id).sort(), ['f', 'q']);
});

// ISSUE-4155: a person's reply on a parked ticket wakes the lane that asked
const reply = (ticket_id: string, team_member_id: string, created_at = '2026-08-24T00:00:00Z') =>
  ({ id: `c-${ticket_id}-${team_member_id}`, ticket_id, team_member_id, created_at, body: 'done' }) as unknown as import('../src/tracker.ts').Comment;

test('a hold\'s reply on a needs_info ticket assigned to that hold wakes dev; no reply or a seat\'s reply does not', () => {
  const t = T({ id: 'p', issue_id: 'ISSUE-1', status: 'needs_info', assignee_id: 'hold-1' });
  const asked = reply('p', 'dev-1', '2025-01-01T00:00:00Z');
  assert.equal(roleHasWork('dev', input({ tickets: [t], comments: [asked, reply('p', 'hold-1')] })).hasWork, true);
  assert.equal(roleHasWork('dev', input({ tickets: [t] })).hasWork, false);
  assert.equal(roleHasWork('dev', input({ tickets: [t], comments: [reply('p', 'qa-1')] })).hasWork, false);
  assert.equal(roleHasWork('dev', input({ tickets: [t], comments: [reply('p', 'hold-1', '2025-01-01T00:00:00Z')] })).hasWork, false);
});

test('hybrid: a person\'s reply on a parked ticket wakes dev whoever it is assigned to; a live other ship\'s ticket does not', () => {
  const mk = (extra: Partial<Ticket>) => T({ id: 'p', issue_id: 'ISSUE-1', status: 'needs_info', project_id: 'ph', ...extra });
  const wake = (t: Ticket, ships?: SelectionInput['ships']) =>
    roleHasWork('dev', { ...mode([t], 'dev'), comments: [reply('p', 'dev-1', '2025-01-01T00:00:00Z'), reply('p', 'hold-1')], ships }).hasWork;
  assert.equal(wake(mk({ assignee_id: 'hold-1' })), true);
  assert.equal(wake(mk({})), true);
  const now = Date.parse('2026-08-24T00:01:00Z');
  const ships = { myShipId: 'me', now, rows: [{ id: 'other', last_seen: '2026-08-24T00:00:30Z' }] } as SelectionInput['ships'];
  assert.equal(wake(mk({ assignee_id: 'hold-1', held_by_ship_id: 'me' } as Partial<Ticket>), ships), true);
  assert.equal(wake(mk({ assignee_id: 'hold-1', held_by_ship_id: 'other' } as Partial<Ticket>), ships), false);
  // a manual project still never wakes
  assert.equal(roleHasWork('dev', { ...mode([mk({ project_id: 'pm', assignee_id: 'hold-1' })], 'dev'), comments: [reply('p', 'dev-1', '2025-01-01T00:00:00Z'), reply('p', 'hold-1')] }).hasWork, false);
});

test('an accepted or in_progress ticket assigned to a hold stays excluded, comments or not', () => {
  for (const status of ['accepted', 'in_progress']) {
    const t = T({ id: 'p', issue_id: 'ISSUE-1', status, assignee_id: 'hold-1' });
    assert.equal(roleHasWork('dev', input({ tickets: [t], comments: [reply('p', 'dev-1', '2025-01-01T00:00:00Z'), reply('p', 'hold-1')] })).hasWork, false, status);
    assert.equal(roleHasWork('dev', input({ tickets: [t] })).hasWork, false, status);
  }
});

const uiReply = (ticket_id: string, created_by_id: string, created_at = '2026-08-24T00:00:00Z') =>
  ({ id: `u-${ticket_id}-${created_at}`, ticket_id, team_member_id: null, created_by_id, created_at, body: 'done' }) as unknown as import('../src/tracker.ts').Comment;
const who = { people: new Set(['hold-1']), identities: new Map([['ident-1', 'hold-1']]) };
const parkedOnHold = (extra: Partial<Ticket> = {}) => T({ id: 'p', issue_id: 'ISSUE-1', status: 'needs_info', assignee_id: 'hold-1', ...extra });
const candidateIds = (i: SelectionInput) => rankedCandidates('dev', i).map((t) => t.id);

test('a reply typed in the app (no team_member_id) wakes dev and is something dev can be started on', () => {
  const i = input({ tickets: [parkedOnHold()], comments: [reply('p', 'dev-1', '2025-01-01T00:00:00Z'), uiReply('p', 'ident-1')], ...who });
  assert.equal(roleHasWork('dev', i).hasWork, true);
  assert.deepEqual(candidateIds(i), ['p']);
  const stranger = input({ tickets: [parkedOnHold()], comments: [uiReply('p', 'ident-nobody')], ...who });
  assert.equal(roleHasWork('dev', stranger).hasWork, false);
  const publicReply = input({ tickets: [parkedOnHold()], comments: [{ ...uiReply('p', 'ident-1'), is_public_reply: true }], ...who });
  assert.equal(roleHasWork('dev', publicReply).hasWork, false);
});

test("another ship's agent, listed as a hold here, is not a person", () => {
  const i = input({
    tickets: [parkedOnHold()], comments: [reply('p', 'studio-dev')],
    holds: new Set(['hold-1', 'studio-dev']), ...who,
  });
  assert.equal(roleHasWork('dev', i).hasWork, false);
  assert.deepEqual(candidateIds(i), []);
  // a needs_info ticket an agent hold is driving stays theirs even after a person comments
  const driven = input({
    tickets: [parkedOnHold({ assignee_id: 'studio-dev' })], comments: [uiReply('p', 'ident-1')],
    holds: new Set(['hold-1', 'studio-dev']), ...who,
  });
  assert.equal(roleHasWork('dev', driven).hasWork, false);
});

test('an answered question stays startable after the watermark passes, until a seat comments again', () => {
  const asked = reply('p', 'dev-1', '2025-01-01T00:00:00Z');
  const answered = uiReply('p', 'ident-1', '2025-01-02T00:00:00Z');
  const waiting = input({ tickets: [parkedOnHold()], comments: [asked, answered], ...who });
  assert.equal(roleHasWork('dev', waiting).hasWork, true);
  assert.deepEqual(candidateIds(waiting), ['p']);
  const reparked = input({ tickets: [parkedOnHold()], comments: [asked, answered, reply('p', 'dev-1', '2025-01-03T00:00:00Z')], ...who });
  assert.equal(roleHasWork('dev', reparked).hasWork, false);
  assert.deepEqual(candidateIds(reparked), []);
  // an old note on a ticket no seat ever asked about is not an answer
  assert.equal(roleHasWork('dev', input({ tickets: [parkedOnHold()], comments: [answered], ...who })).hasWork, false);
  // a dependency still unresolved keeps it parked
  assert.equal(roleHasWork('dev', { ...waiting, blocked: new Set(['p']) }).hasWork, false);
});

test('only a building lane\'s own question makes a person\'s reply startable (ISSUE-4155)', () => {
  const answer = uiReply('p', 'ident-1', '2025-01-02T00:00:00Z');
  const asked = (seat: string) => reply('p', seat, '2025-01-01T00:00:00Z');
  const run = (comments: SelectionInput['comments'], extra: Partial<SelectionInput> = {}) =>
    input({ tickets: [parkedOnHold({ assignee_id: undefined, needs_planning: true } as Partial<Ticket>)], comments, ...who, ...extra });
  // triage parked an unaccepted report; the operator answers in the app
  const triage = run([asked('triage-1'), answer], { seats: { dev: 'dev-1', design: 'design-1', qa: 'qa-1', triage: 'triage-1' } });
  assert.deepEqual(candidateIds(triage), []);
  // QA's park
  assert.deepEqual(candidateIds(run([asked('qa-1'), answer])), []);
  // a person's own note, no seat ever asked
  assert.deepEqual(candidateIds(run([answer])), []);
  // control: dev asked
  assert.deepEqual(candidateIds(run([asked('dev-1'), answer])), ['p']);
  // another ship's dev seat counts as the asking lane
  assert.deepEqual(candidateIds(run([asked('studio-dev'), answer], { buildingSeats: new Set(['dev-1', 'studio-dev']) })), ['p']);
});

const parkedAt = (actor_kind: string, occurred_at = '2025-01-01T00:00:00Z') =>
  ({ record_id: 'p', to: 'needs_info', occurred_at, actor_kind, actor_id: null, actor_name: null, actor_record_id: null });

test('a ticket a person moved to needs_info starts no builder, whatever a seat said earlier (ISSUE-4155)', () => {
  const comments = [reply('p', 'dev-1', '2025-01-01T00:00:00Z'), uiReply('p', 'ident-1', '2025-01-02T00:00:00Z')];
  const run = (statusChanges: SelectionInput['statusChanges']) => input({ tickets: [parkedOnHold()], comments, statusChanges, ...who });
  assert.equal(roleHasWork('dev', run([parkedAt('user')])).hasWork, false);
  assert.deepEqual(candidateIds(run([parkedAt('user')])), []);
  assert.deepEqual(candidateIds(run([parkedAt('agent')])), ['p']);
  // only the newest move into needs_info counts, in either order
  const newer = parkedAt('agent', '2025-01-01T12:00:00Z');
  assert.deepEqual(candidateIds(run([parkedAt('user'), newer])), ['p']);
  assert.deepEqual(candidateIds(run([newer, parkedAt('user')])), ['p']);
});

test('a reply this ship is backing off from neither wakes nor starts dev; other tickets still do (ISSUE-4155)', () => {
  const i = input({
    tickets: [parkedOnHold(), T({ id: 'q', issue_id: 'ISSUE-2', status: 'accepted' })],
    comments: [reply('p', 'dev-1', '2025-01-01T00:00:00Z'), uiReply('p', 'ident-1', '2025-01-02T00:00:00Z')],
    parkBackedOff: (id, at) => id === 'p' && at === '2025-01-02T00:00:00Z',
    ...who,
  });
  assert.deepEqual(candidateIds(i), ['q']);
  assert.equal(parkReplyAt('dev', { ...i, parkBackedOff: undefined }).get('p'), '2025-01-02T00:00:00Z');
});

test('a gated in_progress ticket is not a candidate until someone else has the last word (CREW-4172)', () => {
  const gated = T({ id: 'g', issue_id: 'ISSUE-1', status: 'in_progress', assignee_id: 'dev-1', needs_review: true, severity: 's1' });
  const next = T({ id: 'n', issue_id: 'ISSUE-2', status: 'accepted', severity: 's3' });
  assert.deepEqual(rankedCandidates('dev', input({ tickets: [gated, next] })).map((t) => t.id), ['n']);
  const own = [{ ticket_id: 'g', team_member_id: 'dev-1', created_at: '2026-06-01T00:00:00Z' }] as any;
  assert.deepEqual(rankedCandidates('dev', input({ tickets: [gated, next], comments: own })).map((t) => t.id), ['n']);
  const reply = [...own, { ticket_id: 'g', team_member_id: 'hold-1', created_at: '2026-06-02T00:00:00Z' }] as any;
  assert.deepEqual(rankedCandidates('dev', input({ tickets: [gated, next], comments: reply })).map((t) => t.id), ['g', 'n']);
});
