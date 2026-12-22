import { test } from 'node:test';
import assert from 'node:assert/strict';
import { roleCandidates, roleHasWork, triageSlice } from '../src/select.ts';
import type { SelectionInput } from '../src/select.ts';
import type { Ticket } from '../src/tracker.ts';
import { seatProjectRestrictions, withinSeatProjects, type WorkModes } from '../src/work-mode.ts';
import { unworkedProjectFindings } from '../src/doctor-problems.ts';
import { DEFAULT_CONTRACT } from '../src/contract.ts';

const T = (o: Partial<Ticket> & { id: string; issue_id: string; status: string }): Ticket =>
  ({ updated_at: '2026-08-23T00:00:00.000Z', ...o }) as Ticket;

const modes = new Map([['pa', 'automatic'], ['pb', 'automatic']] as const);
const wm = (seatProjects?: Map<string, Set<string>>): WorkModes => ({ modes, agentAssignees: new Set(), seatProjects });
const input = (over: Partial<SelectionInput> = {}): SelectionInput => ({
  tickets: [], comments: [], watermark: '2026-01-01T00:00:00Z', blocked: new Set(), holds: new Set(['hold-1']),
  seats: { dev: 'dev-1', design: 'design-1', qa: 'qa-1', triage: 'triage-1' }, ...over,
});
const tickets = [
  T({ id: 'a1', issue_id: 'A-1', status: 'accepted', project_id: 'pa' }),
  T({ id: 'b1', issue_id: 'B-1', status: 'accepted', project_id: 'pb' }),
  T({ id: 'np', issue_id: 'N-1', status: 'accepted', project_id: null }),
  T({ id: 'qa-a', issue_id: 'A-2', status: 'fixed', project_id: 'pa' }),
  T({ id: 'qa-b', issue_id: 'B-2', status: 'fixed', project_id: 'pb' }),
];
const ids = (ts: Ticket[]) => ts.map((t) => t.id).sort();

test('a seat listing one project never takes a ticket from another, in any lane', () => {
  const i = input({ tickets, workModes: wm(new Map([['dev-1', new Set(['pa'])], ['qa-1', new Set(['pb'])]])) });
  assert.deepEqual(ids(roleCandidates('dev', i)), ['a1']);
  assert.deepEqual(ids(roleCandidates('qa', i)), ['qa-b']);
});

test('a seat with no list selects what it did before, and the other seat is restricted', () => {
  const restricted = input({ tickets, workModes: wm(new Map([['dev-1', new Set(['pa'])]])) });
  assert.deepEqual(ids(roleCandidates('design', input({ tickets: tickets.map((t) => ({ ...t, needs_design: true }) as Ticket), workModes: wm(new Map([['dev-1', new Set(['pa'])]])) }))), ['a1', 'b1']);
  assert.deepEqual(ids(roleCandidates('qa', restricted)), ['qa-a', 'qa-b']);
  const none = input({ tickets, workModes: wm() });
  assert.deepEqual(ids(roleCandidates('dev', none)), ['a1', 'b1']);
  assert.deepEqual(ids(roleCandidates('dev', input({ tickets, workModes: wm(new Map()) }))), ['a1', 'b1']);
  assert.deepEqual(ids(roleCandidates('dev', input({ tickets }))), ['a1', 'b1', 'np']);
});

test('a restricted seat is not woken by a ticket outside its projects', () => {
  const i = input({ tickets: [tickets[1]!], workModes: wm(new Map([['dev-1', new Set(['pa'])]])) });
  assert.equal(roleHasWork('dev', i).hasWork, false);
  assert.equal(roleHasWork('dev', input({ tickets: [tickets[1]!], workModes: wm() })).hasWork, true);
});

test('triage is restricted the same way', () => {
  const mine = tickets.map((t) => ({ ...t, assignee_id: 'triage-1' }) as Ticket);
  assert.deepEqual(ids(triageSlice(mine, 'triage-1', wm(new Map([['triage-1', new Set(['pb'])]])))), ['b1', 'qa-b']);
});

test('withinSeatProjects: no seat, no wm or an unlisted seat filters nothing', () => {
  assert.equal(withinSeatProjects(tickets, wm(new Map([['x', new Set(['pa'])]])), 'y').length, tickets.length);
  assert.equal(withinSeatProjects(tickets, undefined, 'x').length, tickets.length);
  assert.equal(withinSeatProjects(tickets, wm(new Map([['x', new Set(['pa'])]])), undefined).length, tickets.length);
});

test('seatProjectRestrictions: agent rows only, empty list and missing column mean none', () => {
  const rows = [
    { id: 'dev', agent_id: 'ag', projects: ['pa', { id: 'pb' }] },
    { id: 'qa', agent_id: 'ag2', projects: [] },
    { id: 'design', agent_id: 'ag3' },
    { id: 'person', projects: ['pa'] },
    { id: 'hold', agent_id: 'ag4', projects: ['pa'] },
  ];
  const r = seatProjectRestrictions(rows, 'projects', (id) => id === 'hold');
  assert.deepEqual([...r.keys()], ['dev']);
  assert.deepEqual([...r.get('dev')!], ['pa', 'pb']);
  assert.equal(seatProjectRestrictions([{ id: 'dev', agent_id: 'ag' }], 'projects', () => false).size, 0);
});

test('the Crew projects column defaults to `projects`', () => {
  assert.equal(DEFAULT_CONTRACT.crew.projects, 'projects');
});

const base = {
  route: 'r', projects: [{ id: 'pa', name: 'Alpha', mode: 'automatic' }, { id: 'pb', name: 'Beta', mode: 'automatic' }, { id: 'pm', name: 'Man', mode: 'manual' }],
  tickets: [{ project_id: 'pa', status: 'accepted', issue_id: 'ISSUE-1' }, { project_id: 'pm', status: 'accepted', issue_id: 'ISSUE-2' }, { project_id: 'pb', status: 'new', issue_id: 'ISSUE-3' }],
  actionableStatuses: ['accepted', 'in_progress'],
};

test('doctor: names an automatic project with open work that every seat is restricted away from', () => {
  const out = unworkedProjectFindings({ ...base, seats: [{ projects: new Set(['pb']) }, { projects: new Set(['pb']) }] });
  assert.equal(out.length, 1);
  assert.equal(out[0]!.severity, 'note');
  assert.match(out[0]!.message, /Alpha.*no seat is assigned/);
});

test('doctor: silent once a seat lists the project, a seat is unrestricted, or there are no agent seats', () => {
  assert.equal(unworkedProjectFindings({ ...base, seats: [{ projects: new Set(['pb']) }, { projects: new Set(['pa']) }] }).length, 0);
  assert.equal(unworkedProjectFindings({ ...base, seats: [{ projects: new Set(['pb']) }, { projects: new Set() }] }).length, 0);
  assert.equal(unworkedProjectFindings({ ...base, seats: [] }).length, 0);
});

import { seatRestrictionAnnouncements } from '../src/work-mode.ts';
import { State } from '../src/state.ts';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const nm = (id: string) => ({ dev: 'Developer', qa: 'QA', pa: 'Alpha', pb: 'Beta' } as Record<string, string>)[id] ?? id;

test('the first cycle announces each restricted seat once, naming the seat and its projects', () => {
  const r = new Map([['dev', new Set(['pb', 'pa'])], ['qa', new Set(['pa'])]]);
  const first = seatRestrictionAnnouncements({}, r, nm, nm);
  assert.equal(first.lines.length, 2);
  assert.match(first.lines[0]!, /Developer.*Alpha, Beta/);
  assert.match(first.lines[1]!, /QA.*project Alpha/);
  assert.deepEqual(seatRestrictionAnnouncements(first.next, r, nm, nm).lines, []);
});

test('a changed list is announced again; a cleared list is forgotten so restricting it again announces', () => {
  const prev = { dev: ['pa'] };
  const changed = seatRestrictionAnnouncements(prev, new Map([['dev', new Set(['pa', 'pb'])]]), nm, nm);
  assert.equal(changed.lines.length, 1);
  const cleared = seatRestrictionAnnouncements(prev, new Map(), nm, nm);
  assert.deepEqual([cleared.lines, cleared.next], [[], {}]);
  assert.equal(seatRestrictionAnnouncements(cleared.next, new Map([['dev', new Set(['pa'])]]), nm, nm).lines.length, 1);
});

test('no restricted seat announces nothing', () => {
  assert.deepEqual(seatRestrictionAnnouncements({}, new Map(), nm, nm), { lines: [], next: {} });
});

test('the announced map persists per route and a missing file reads as empty', () => {
  const st = new State(mkdtempSync(join(tmpdir(), 'crew-seat-projects-')));
  const log = st.seatProjectsAnnounced('issues/issues');
  assert.deepEqual(log.previous(), {});
  log.persist({ dev: ['pa'] });
  assert.deepEqual(st.seatProjectsAnnounced('issues/issues').previous(), { dev: ['pa'] });
  assert.deepEqual(st.seatProjectsAnnounced('other').previous(), {});
});

test('the contract doc carries the upgrade note about hand-filled lists', () => {
  const doc = readFileSync(new URL('../docs/CONTRACT.md', import.meta.url), 'utf8');
  assert.match(doc, /Upgrade note:.*filled the field by hand.*check each seat's Projects list/s);
});
