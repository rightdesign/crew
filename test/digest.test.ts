import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildingDigest, qaDigest, parkTarget, type DigestInput } from '../src/digest.ts';
import { buildRoster } from '../src/roster.ts';
import { otherRunsRemoved, ownRunBanner } from '../src/poll.ts';

const MEMBERS = [
  { id: 'dev-1', role: 'Dev', kind: 'seat' as const },
  { id: 'qa-1', role: 'QA', kind: 'seat' as const },
  { id: 'op-1', role: 'Operator', kind: 'hold' as const },
  { id: 'pair-1', role: 'live session', kind: 'hold' as const },
];
const ROWS = [
  { id: 'dev-1', name: 'Developer agent' }, { id: 'qa-1', name: 'QA agent' },
  { id: 'op-1', name: 'Brad C.' }, { id: 'pair-1', name: 'Pair agent' },
];
const roster = buildRoster(MEMBERS, ROWS);


function input(over: Partial<DigestInput> = {}): DigestInput {
  return {
    tickets: [], comments: [], me: 'dev-1', roster,
    watermark: '1970-01-01T00:00:00Z',
    blocked: new Set(), blockerInfo: {}, ...over,
  };
}

const T = (o: Partial<DigestInput['tickets'][number]> & { id: string; issue_id: string; status: string }) =>
  ({ updated_at: '2026-08-23T12:00:00.000Z', ...o }) as DigestInput['tickets'][number];

test('an empty queue says so in each section', () => {
  const out = buildingDigest(input());
  assert.match(out, /### Step 1 — open tickets/);
  assert.match(out, /### Step 2 — accepted tickets/);
  assert.match(out, /### Blocked/);
  assert.equal((out.match(/_None\._/g) ?? []).length, 3);
});

test('every column renders, including holds and blockers', () => {
  const i = input({
    dirFor: (t) => (t.repo_id === 'r-api' ? '/w/api' : null),
    branchFor: (t) => `feature/${t.issue_id}`,
    worktreeFor: (t) => `api-feature-${t.issue_id}`,
    tickets: [
      T({ id: 'a', issue_id: 'ISSUE-1', status: 'accepted', severity: 's1', repo_id: 'r-api' }),
      T({ id: 'b', issue_id: 'ISSUE-2', status: 'in_progress', assignee_id: 'dev-1', severity: 's3', priority: 'p0' }),
      T({ id: 'c', issue_id: 'ISSUE-3', status: 'needs_info', assignee_id: 'op-1' }),
      T({ id: 'g', issue_id: 'ISSUE-7', status: 'blocked', blocked_by: ['a', 'zz'] }),
    ],
    comments: [
      { ticket_id: 'a', team_member_id: 'op-1', created_at: '2026-08-23T11:00:00.000Z' },
    ],
    blocked: new Set(['g']),
    blockerInfo: { a: { issue_id: 'ISSUE-1', status: 'accepted' } },
  });
  const out = buildingDigest(i);
  assert.match(out, /\| ISSUE-1 \| \/w\/api \| feature\/ISSUE-1 \| api-feature-ISSUE-1 \|/); // checkout, branch, worktree
  assert.match(out, /\*\*Brad C\. \(Operator\) — HOLD\*\*/);   // a hold is marked
  assert.match(out, /\*\*1 new\*\*/);                            // comment since the watermark
  assert.match(out, /ISSUE-1 \(accepted\), \? \(unknown\)/);     // blockers, dangling included
  assert.match(out, /Use the `branch` and `worktree` columns verbatim/);
  // A ticket whose repo this ship has no clone of must be marked, not left
  // blank: blank reads as "work it here", which would be the wrong checkout.
  assert.match(out, /\| ISSUE-2 \| \*\*NO CHECKOUT\*\* \|/);
});

test('a ticket carrying an Issue Tag displays it in place of the bare issue_id (ISSUE-969)', () => {
  const i = input({
    tickets: [
      T({ id: 'a', issue_id: 'ISSUE-969', issue_tag: 'CREW-969', status: 'accepted' }),
      T({ id: 'g', issue_id: 'ISSUE-7', status: 'blocked', blocked_by: ['a'] }),
    ],
    blocked: new Set(['g']),
    blockerInfo: { a: { issue_id: 'ISSUE-969', issue_tag: 'CREW-969', status: 'accepted' } },
  });
  const out = buildingDigest(i);
  assert.match(out, /\| CREW-969 \|/);
  assert.doesNotMatch(out, /ISSUE-969/);
  assert.match(out, /CREW-969 \(accepted\)/); // blockers use the tag too
});

test('the QA digest renders as it always has, branches and built-by included', () => {
  const found: Record<string, string> = { a: 'issue-10', b: 'issue-0011' };
  const i = input({
    me: 'qa-1',
    tickets: [
      T({ id: 'a', issue_id: 'ISSUE-10', status: 'fixed', needs_design: true, severity: 's2' }),
      T({ id: 'b', issue_id: 'ISSUE-11', status: 'qa', assignee_id: 'qa-1' }),
      T({ id: 'c', issue_id: 'ISSUE-12', status: 'fixed', assignee_id: 'op-1', severity: 's1' }),
    ],
    dirFor: () => '/w/api',
    existingBranchFor: (t) => found[t.id] ?? null,
    worktreeFor: (t) => `api-${t.issue_id.toLowerCase()}`,
    comments: [{ ticket_id: 'a', team_member_id: 'dev-1', created_at: '2026-08-23T10:00:00.000Z' }],
  });
  // Golden captured from lib/queue-digest-qa.jq before it was deleted. The QA
  // digest is prose an agent reads and acts on, so a diff here is a change to
  // instructions, not just to formatting — it should be looked at, not blessed.
  assert.equal(qaDigest(i), readFileSync(join(import.meta.dirname, 'fixtures/qa-digest.md'), 'utf8'));
});

// ISSUE-349. QA was handed one flat list of the route directory's
// branches and no checkout column at all, so a ticket in the area's second
// repo rendered as "no worktree to test" and QA routed it to a human. Both
// halves are per-ticket now, which is the only way either can be right when
// an area spans several repos.
test('the QA digest places a ticket in its own repo, and finds its branch there', () => {
  const dirs: Record<string, string | null> = {
    'r-api': '/w/api', 'r-cli': '/w/cli', 'r-far': null,
  };
  const i = input({
    me: 'qa-1',
    tickets: [
      T({ id: 'a', issue_id: 'ISSUE-20', status: 'fixed', repo_id: 'r-api' }),
      T({ id: 'b', issue_id: 'ISSUE-21', status: 'fixed', repo_id: 'r-cli' }),
      T({ id: 'c', issue_id: 'ISSUE-22', status: 'fixed', repo_id: 'r-cli' }),
      T({ id: 'd', issue_id: 'ISSUE-23', status: 'fixed', repo_id: 'r-far' }),
    ],
    dirFor: (t) => dirs[t.repo_id ?? ''] ?? null,
    // Only the CLI repo has ISSUE-21's branch; the route's own directory
    // never sees it. The pre-ISSUE-349 lookup answered from one repo and so
    // reported this as MISSING.
    existingBranchFor: (t) => (t.id === 'b' ? 'bc/issue-21-add-widget' : null),
  });
  const out = qaDigest(i);
  assert.match(out, /\| ISSUE-20 \| \/w\/api \| — \| fixed \|/);
  assert.match(out, /\| ISSUE-21 \| \/w\/cli \| — \| fixed \|/);
  // The branch is reported as the repo actually names it, not re-derived.
  assert.match(out, /\| bc\/issue-21-add-widget \|/);
  // Same repo, no branch left: there is genuinely nothing to verify.
  assert.match(out, /\| ISSUE-22 \|[^\n]*\| \*\*MISSING\*\* \|/);
  // No checkout here means the branch could not be looked for at all, which
  // is not the same claim as "the branch is gone".
  assert.match(out, /\| ISSUE-23 \| \*\*NO CHECKOUT\*\* \|/);
  assert.match(out, /\| ISSUE-23 \|[^\n]*\| — \|/);
  assert.match(out, /the worktree you verify in sits beside THAT/);
});

test('the watermark decides what counts as new', () => {
  const base = {
    tickets: [T({ id: 'a', issue_id: 'ISSUE-1', status: 'accepted' })],
    comments: [{ ticket_id: 'a', team_member_id: 'op-1', created_at: '2026-08-23T10:00:00.000Z' }],
  };
  const before = input({ ...base, watermark: '2026-08-23T09:00:00Z' });
  const after = input({ ...base, watermark: '2026-08-23T11:00:00Z' });
  assert.match(buildingDigest(before), /\*\*1 new\*\*/);
  assert.doesNotMatch(buildingDigest(after), /\*\*1 new\*\*/);
});


test('a UI-posted comment (no team_member_id) is attributed through Crew.user_id (CREW-1304)', () => {
  const linked = buildRoster(MEMBERS, [
    ...ROWS.filter((r) => r.id !== 'op-1'),
    { id: 'op-1', name: 'Brad C.', user_id: 'ident-brad' },
  ]);
  const i = input({
    roster: linked,
    tickets: [T({ id: 'a', issue_id: 'ISSUE-1', status: 'needs_info', assignee_id: 'dev-1' })],
    comments: [
      // What the app writes when a person replies in the UI: the server stamps
      // created_by_id, team_member_id stays null, reporter_name is the ticket's.
      { ticket_id: 'a', team_member_id: null, created_by_id: 'ident-brad', reporter_name: 'Pair agent',
        created_at: '2026-08-23T11:00:00.000Z' },
    ],
  });
  const out = buildingDigest(i);
  assert.match(out, /Brad C\. \(Operator\)/);
  assert.doesNotMatch(out, /no identity/);
  assert.match(out, /\*\*1 new\*\*/);

  // Same comment on a roster whose Operator row was never linked: still anonymous.
  const unlinked = buildingDigest({ ...i, roster });
  assert.match(unlinked, /Pair agent \(no identity\)/);
});

test('the last-comment cell skips event rows, so a status event after an operator\'s UI reply does not hide them (CREW-1560)', () => {
  const linked = buildRoster(MEMBERS, [
    ...ROWS.filter((r) => r.id !== 'op-1'),
    { id: 'op-1', name: 'Brad C.', user_id: 'ident-brad' },
  ]);
  const ticket = T({ id: 'a', issue_id: 'ISSUE-1', status: 'in_progress', assignee_id: 'dev-1' });
  const reply = { ticket_id: 'a', team_member_id: null, created_by_id: 'ident-brad', reporter_name: 'Pair agent',
    kind: 'comment', created_at: '2026-10-11T20:37:23.000Z' };
  const out = buildingDigest(input({ roster: linked, tickets: [ticket], comments: [reply] }));
  assert.match(out, /2026-10-11T20:37Z Brad C\. \(Operator\)/);
  assert.doesNotMatch(out, /no identity/);
});

test('a seat comment posted from another ship names that ship; this ship\'s own comments do not (CREW-1371)', () => {
  const ships = [{ id: 'ship-mac', name: 'Brads-Mac-Studio.local' }, { id: 'ship-here', name: 'Brads-MBP' }];
  const i = input({
    ships,
    myShipId: 'ship-here',
    tickets: [T({ id: 'a', issue_id: 'ISSUE-1', status: 'needs_info', assignee_id: 'dev-1' })],
    comments: [
      { ticket_id: 'a', team_member_id: 'qa-1', ship_id: 'ship-mac', reporter_name: 'x',
        created_at: '2026-08-23T11:00:00.000Z' },
    ],
  });
  assert.match(buildingDigest(i), /QA agent \(Brads-Mac-Studio\.local\)/);

  const own = buildingDigest({
    ...i,
    comments: [{ ticket_id: 'a', team_member_id: 'qa-1', ship_id: 'ship-here', reporter_name: 'x', created_at: '2026-08-23T11:00:00.000Z' }],
  });
  assert.match(own, /QA agent(?! \()/);
  assert.doesNotMatch(own, /Brads-Mac-Studio|Brads-MBP/);
});

test('a ticket names who filed it: the stamped seat first, then the UI identity, then reporter_name marked unverified (CREW-1371)', () => {
  const ships = [{ id: 'ship-mac', name: 'Brads-Mac-Studio.local' }];
  const userRoster = buildRoster(MEMBERS, [...ROWS.slice(0, 2), { id: 'op-1', name: 'Brad C.', user_id: 'user-brad' }, ...ROWS.slice(3)]);
  const i = input({ ships, myShipId: 'ship-here', roster: userRoster });
  const filed = (t: Partial<DigestInput['tickets'][number]>) =>
    buildingDigest({ ...i, tickets: [T({ id: 'a', issue_id: 'ISSUE-1', status: 'accepted', ...t })] });

  assert.match(filed({ filed_by_id: 'qa-1', ship_id: 'ship-mac', reporter_name: 'Crew release' }), /\| QA agent \(Brads-Mac-Studio\.local\) \|/);
  assert.match(filed({ created_by_id: 'user-brad', reporter_name: 'Crew release' }), /\| Brad C\. \(Operator\) \|/);
  assert.match(filed({ reporter_name: 'Crew release' }), /\| Crew release \(unverified\) \|/);
  assert.match(filed({}), /\| — \|/);
});

test('a held ticket names its holding ship, never the id; our own ship adds nothing (CREW-1389)', () => {
  const ships = [{ id: 'ship-A', name: 'Brads-Mac-mini' }, { id: 'ship-B', name: 'Brads-Mac-Studio' }];
  const tickets = [
    T({ id: 'a', issue_id: 'ISSUE-1', status: 'in_progress', held_by_ship_id: 'ship-A' }),
    T({ id: 'b', issue_id: 'ISSUE-2', status: 'in_progress', held_by_ship_id: 'ship-B' }),
    T({ id: 'c', issue_id: 'ISSUE-3', status: 'in_progress', held_by_ship_id: 'ghost-uuid' }),
  ];
  const out = buildingDigest(input({ tickets, ships, myShipId: 'ship-B' }));
  assert.match(out, /\(held by Brads-Mac-mini\)/);
  assert.doesNotMatch(out, /held by Brads-Mac-Studio/);
  assert.match(out, /\(held by an unknown ship\)/);
  assert.doesNotMatch(out, /ghost-uuid|ship-A/);
});

test('a UI comment from a person not on this ship\'s roster is attributed, not anonymous (CREW-1390)', () => {
  const r = buildRoster(MEMBERS, [...ROWS, { id: 'other-op', name: 'Brad Choate', user_id: 'ident-brad' }]);
  const out = buildingDigest(input({
    roster: r,
    tickets: [T({ id: 'a', issue_id: 'ISSUE-1', status: 'needs_info', assignee_id: 'dev-1' })],
    comments: [
      { ticket_id: 'a', team_member_id: null, created_by_id: 'ident-brad', reporter_name: 'Pair agent',
        created_at: '2026-08-23T11:00:00.000Z' },
    ],
  }));
  assert.match(out, /Brad Choate \(person\)/);
  assert.doesNotMatch(out, /no identity/);
});

test('a stopped repo leaves Step 2 and is named, with its reason, under Held repos (CREW-1403)', () => {
  const out = buildingDigest(input({
    repoStop: (t) => (t.repo_id === 'r-stuck' ? 'crew: main has diverged' : null),
    tickets: [
      T({ id: 'a', issue_id: 'ISSUE-1', status: 'accepted', repo_id: 'r-stuck' }),
      T({ id: 'b', issue_id: 'ISSUE-2', status: 'accepted', repo_id: 'r-ok' }),
    ],
  }));
  const step2 = out.slice(out.indexOf('### Step 2'), out.indexOf('### Blocked'));
  assert.match(step2, /ISSUE-2/);
  assert.doesNotMatch(step2, /ISSUE-1/);
  assert.match(out, /### Held repos[\s\S]*\| ISSUE-1 \| crew: main has diverged \|/);
  assert.doesNotMatch(buildingDigest(input({ tickets: [T({ id: 'b', issue_id: 'ISSUE-2', status: 'accepted' })] })), /Held repos/);
});

// CREW-1495. Each ticket row names its project's work mode, so a lane knows
// whether a hand-off assigns the next seat (hybrid) or clears (automatic).
test('ticket rows carry their project work mode', () => {
  const modes = new Map([['p-auto', 'automatic' as const], ['p-hyb', 'hybrid' as const]]);
  const workModes = { modes, agentAssignees: new Set(['dev-1']) };
  const tickets = [
    T({ id: 'a', issue_id: 'ISSUE-1', status: 'accepted', project_id: 'p-auto' }),
    T({ id: 'b', issue_id: 'ISSUE-2', status: 'accepted', project_id: 'p-hyb', assignee_id: 'dev-1' }),
  ] as DigestInput['tickets'];
  const out = buildingDigest(input({ tickets, workModes }));
  assert.match(out, /\| mode \| status \|/);
  assert.match(out, /\| ISSUE-1 \|[^\n]*\| automatic \| accepted \|/);
  assert.match(out, /\| ISSUE-2 \|[^\n]*\| hybrid \| accepted \|/);
  const qa = qaDigest(input({ tickets: [{ ...tickets[1]!, status: 'fixed' }], workModes }));
  assert.match(qa, /\| ISSUE-2 \|[^\n]*\| hybrid \| fixed \|/);
});

test('the QA digest lists a blocked fixed ticket under "Waiting on blockers", not as takeable (CREW-1506)', () => {
  const i = input({
    me: 'qa-1',
    tickets: [
      T({ id: 'a', issue_id: 'ISSUE-30', status: 'fixed', blocked_by: ['z'] }),
      T({ id: 'b', issue_id: 'ISSUE-31', status: 'fixed' }),
      T({ id: 'z', issue_id: 'ISSUE-99', status: 'accepted' }),
    ],
    blocked: new Set(['a']),
    blockerInfo: { z: { id: 'z', issue_id: 'ISSUE-99', status: 'accepted' } } as DigestInput['blockerInfo'],
  });
  const out = qaDigest(i);
  const [awaiting, waiting] = out.split('### Waiting on blockers');
  assert.match(awaiting!, /\| ISSUE-31 \|/);
  assert.doesNotMatch(awaiting!, /\| ISSUE-30 \|/);
  assert.match(waiting!, /\| ISSUE-30 \| fixed \| ISSUE-99 \(accepted\) \|/);
});

test('a conflict hand-back in the event log reads as new direction until a push answers it (CREW-1761)', () => {
  const tickets = [T({ id: 'h', issue_id: 'ISSUE-9', status: 'in_progress', assignee_id: null })];
  const handBack = { record_id: 'h', event_type: 'conflict_handed_back', message: 'merge main | resolve', occurred_at: '2026-10-15T19:34:45.000Z' };
  const unseen = buildingDigest(input({ tickets, events: [handBack], watermark: '2026-10-15T19:00:00Z' }));
  assert.match(unseen, /conflict_handed_back 2026-10-15T19:34Z — merge main \/ resolve/);
  assert.match(unseen, /\*\*1 new\*\*/);

  // A run that missed it still sees it after the watermark moves on, but it no longer counts as new.
  const later = buildingDigest(input({ tickets, events: [handBack], watermark: '2026-10-15T20:00:00Z' }));
  assert.match(later, /conflict_handed_back 2026/);
  assert.doesNotMatch(later, /\*\*1 new\*\*/);

  const answered = buildingDigest(input({
    tickets,
    events: [handBack, { record_id: 'h', event_type: 'pushed', occurred_at: '2026-10-15T20:44:00.000Z' }],
  }));
  assert.doesNotMatch(answered, /conflict_handed_back 2026/);
});

test('an interrupted run in the event log reads as direction on its ticket (CREW-1775)', () => {
  const tickets = [T({ id: 'h', issue_id: 'ISSUE-9', status: 'in_progress', assignee_id: null })];
  const cut = { record_id: 'h', event_type: 'interrupted', message: 'the run was cut short | resume', occurred_at: '2026-10-15T21:12:53.000Z' };
  const out = buildingDigest(input({ tickets, events: [cut], watermark: '2026-10-15T21:00:00Z' }));
  assert.match(out, /interrupted 2026-10-15T21:12Z — the run was cut short \/ resume/);
  assert.match(out, /\*\*1 new\*\*/);
});

test('a build_failed hand-back reads as direction until a push answers it (CREW-2209)', () => {
  const tickets = [T({ id: 'h', issue_id: 'ISSUE-9', status: 'in_progress', assignee_id: null })];
  const failed = { record_id: 'h', event_type: 'build_failed', message: 'tsc error TS2304 | merge main', occurred_at: '2026-10-21T10:00:00.000Z' };
  const open = buildingDigest(input({ tickets, events: [failed], watermark: '2026-10-21T09:00:00Z' }));
  assert.match(open, /build_failed 2026-10-21T10:00Z — tsc error TS2304 \/ merge main/);
  assert.match(open, /\*\*1 new\*\*/);
  const answered = buildingDigest(input({
    tickets,
    events: [failed, { record_id: 'h', event_type: 'pushed', occurred_at: '2026-10-21T11:00:00.000Z' }],
  }));
  assert.doesNotMatch(answered, /build_failed 2026/);
});

test('a gate_red event shows as status, not as work (CREW-2209)', () => {
  const tickets = [T({ id: 'h', issue_id: 'ISSUE-9', status: 'in_progress', assignee_id: null })];
  const red = { record_id: 'h', event_type: 'gate_red', message: 'lint failed', occurred_at: '2026-10-21T10:00:00.000Z' };
  const out = buildingDigest(input({ tickets, events: [red], watermark: '2026-10-21T09:00:00Z' }));
  assert.match(out, /gate_red 2026-10-21T10:00Z \(status only, nothing to build\) — lint failed/);
  assert.doesNotMatch(out, /\*\*1 new\*\*/);
});

test('a public reporter\'s reply is never attributed to the view creator who ran the form (CREW-1811)', () => {
  const linked = buildRoster(MEMBERS, [
    ...ROWS.filter((r) => r.id !== 'op-1'),
    { id: 'op-1', name: 'Brad C.', user_id: 'ident-brad' },
  ]);
  const ticket = T({ id: 'a', issue_id: 'ISSUE-1', status: 'needs_info', assignee_id: 'dev-1' });
  const reply = { ticket_id: 'a', team_member_id: null, created_by_id: 'ident-brad', is_public_reply: true,
    author_name: 'Mallory', kind: 'comment', created_at: '2026-10-11T20:37:23.000Z' };
  const out = buildingDigest(input({ roster: linked, tickets: [ticket], comments: [reply] }));
  assert.match(out, /Mallory \(public reporter\)/);
  // The operator still shows as the `park to` fallback (CREW-3144); what must not happen is authoring the reply.
  assert.doesNotMatch(out, /Z Brad C\./);
  assert.match(out, /\*\*1 new\*\*/);

  const anon = buildingDigest(input({ roster: linked, tickets: [ticket], comments: [{ ...reply, author_name: '  ' }] }));
  assert.match(anon, /anonymous \(public reporter\)/);

  // Flag false: today's CREW-1304 resolution.
  const plain = buildingDigest(input({ roster: linked, tickets: [ticket], comments: [{ ...reply, is_public_reply: false }] }));
  assert.match(plain, /Brad C\. \(Operator\)/);

  // The contract may rename the columns.
  const custom = { ...reply, is_public_reply: false, from_form: true, who: 'Eve' };
  const renamed = buildingDigest(input({
    roster: linked, tickets: [ticket],
    commentColumns: { publicReply: 'from_form', authorName: 'who' },
    comments: [custom],
  }));
  assert.match(renamed, /Eve \(public reporter\)/);
});

// CREW-2821: several runs of one role share one fetched queue. Each run's own
// digest must name its ticket and not offer the others' as work to resume.
test('a run\'s digest names its own ticket and leaves out tickets other live runs hold (CREW-2821)', () => {
  const a = T({ id: 'a', issue_id: 'ISSUE-1', status: 'in_progress', assignee_id: 'dev-1' });
  const b = T({ id: 'b', issue_id: 'ISSUE-2', status: 'in_progress', assignee_id: 'dev-1' });
  const c = T({ id: 'c', issue_id: 'ISSUE-3', status: 'accepted' });
  const inFlight = new Set(['a', 'b']); // run 1 holds a, run 2 holds b
  const second = { ticket: b, inFlight: (id: string) => inFlight.has(id) };
  const kept = otherRunsRemoved([a, b, c], second).map((t) => t.issue_id);
  assert.deepEqual(kept, ['ISSUE-2', 'ISSUE-3'], 'run 1\'s ticket is gone, its own and the idle one stay');

  const out = `${ownRunBanner(second)}\n\n${buildingDigest(input({ tickets: otherRunsRemoved([a, b, c], second) }))}`;
  assert.match(out, /Your ticket for this run: ISSUE-2/);
  assert.doesNotMatch(out, /ISSUE-1/, 'run 1\'s ticket is not offered');
  assert.match(out, /ISSUE-2 /);
  assert.deepEqual(otherRunsRemoved([a, b, c]), [a, b, c], 'without a run, nothing is filtered');
});

// CREW-3144: the acceptor, and where a seat parks a question.
const ACC_ROWS = [...ROWS, { id: 'maria-1', name: 'Maria', user_id: 'u-maria' }, { id: 'filer-1', name: 'Filer', user_id: 'u-filer' }];
const accRoster = buildRoster([...MEMBERS, { id: 'maria-1', role: 'Product', kind: 'hold' as const }, { id: 'filer-1', role: 'Product', kind: 'hold' as const }], ACC_ROWS);
const accept = (over: Record<string, unknown> = {}) => ({
  record_id: 'a', to: 'accepted', occurred_at: '2026-08-23T11:00:00.000Z', actor_kind: 'user',
  actor_id: 'u-maria', actor_name: 'Maria L', actor_record_id: null, ...over,
}) as NonNullable<DigestInput['statusChanges']>[number];

test('park to: the acceptor first, then the filer, then the operator, then nobody', () => {
  const t = T({ id: 'a', issue_id: 'ISSUE-1', status: 'needs_info', filed_by_id: 'filer-1' });
  const base = { roster: accRoster, tickets: [t] };
  assert.deepEqual(parkTarget(t, input({ ...base, statusChanges: [accept()] })).member?.id, 'maria-1');
  assert.equal(parkTarget(t, input({ ...base, statusChanges: [accept({ actor_id: 'x', actor_record_id: 'maria-1' })] })).step, 'acceptor');
  assert.equal(parkTarget(t, input({ ...base })).member?.id, 'filer-1');
  const seatFiled = T({ id: 'a', issue_id: 'ISSUE-1', status: 'needs_info', filed_by_id: 'qa-1', reporter_name: 'Someone' });
  assert.equal(parkTarget(seatFiled, input({ ...base })).step, 'operator');
  const noOp = buildRoster(MEMBERS.filter((m) => m.role !== 'Operator'), ROWS);
  assert.equal(parkTarget(seatFiled, input({ roster: noOp })).step, 'none');
});

test('park to: a hybrid ticket held by this ship goes to this ship\'s operator first (CREW-3241)', () => {
  const workModes = { modes: new Map([['p-hyb', 'hybrid' as const], ['p-auto', 'automatic' as const]]), agentAssignees: new Set<string>() };
  const mk = (project_id: string, held_by_ship_id: string | null) =>
    T({ id: 'a', issue_id: 'ISSUE-1', status: 'verified', project_id, filed_by_id: 'filer-1', held_by_ship_id });
  const base = { roster: accRoster, workModes, myShipId: 'ship-here', statusChanges: [accept()] };
  assert.equal(parkTarget(mk('p-hyb', 'ship-here'), input(base)).step, 'operator');
  assert.equal(parkTarget(mk('p-hyb', 'ship-other'), input(base)).step, 'acceptor');
  assert.equal(parkTarget(mk('p-auto', 'ship-here'), input(base)).step, 'acceptor');
  // CREW-4098: QA clears the hold when it hands on, so an unheld hybrid ticket still returns to the operator.
  assert.equal(parkTarget(mk('p-hyb', null), input(base)).step, 'operator');
  assert.equal(parkTarget(mk('p-auto', null), input(base)).step, 'acceptor');
});

test('park to: a promotion by an agent or the system is not an acceptance', () => {
  const t = T({ id: 'a', issue_id: 'ISSUE-1', status: 'accepted', filed_by_id: 'qa-1' });
  const out = parkTarget(t, input({ roster: accRoster, statusChanges: [accept({ actor_kind: 'agent', actor_record_id: 'maria-1' })] }));
  assert.equal(out.step, 'operator');
  const digest = buildingDigest(input({ roster: accRoster, tickets: [t], statusChanges: [accept({ actor_kind: 'agent', actor_record_id: 'maria-1' })] }));
  assert.match(digest, /\| accepted by \| park to \|/);
  assert.match(digest, /\| — \| Brad C\. `op-1` \(operator\) \|/);
});

test('an acceptor with no Crew row shows the logged name, unverified, and assignment falls through', () => {
  const t = T({ id: 'a', issue_id: 'ISSUE-1', status: 'accepted', filed_by_id: 'filer-1' });
  const i = input({ roster: accRoster, tickets: [t], statusChanges: [accept({ actor_id: 'u-stranger', actor_name: 'Stranger S' })] });
  const out = buildingDigest(i);
  assert.match(out, /Stranger S \(unverified\)/);
  assert.match(out, /Filer \(Product\) `filer-1`|Filer `filer-1`/);
  assert.match(out, /Stranger S accepted it \(unverified, no Crew row\)/);
  assert.equal(parkTarget(t, i).unverified, 'Stranger S');
});

test('accepted by uses the newest acceptance and labels the reader as you', () => {
  const t = T({ id: 'a', issue_id: 'ISSUE-1', status: 'accepted' });
  const out = buildingDigest(input({
    tickets: [t],
    statusChanges: [accept({ actor_record_id: 'dev-1', occurred_at: '2026-08-24T00:00:00.000Z' }), accept({ actor_record_id: 'op-1' })],
  }));
  assert.match(out, /\| you \|/);
});

test('with no operator and no one else, park to says nobody by name', () => {
  const noOp = buildRoster(MEMBERS.filter((m) => m.role !== 'Operator'), ROWS);
  const out = buildingDigest(input({ roster: noOp, tickets: [T({ id: 'a', issue_id: 'ISSUE-1', status: 'accepted' })] }));
  assert.match(out, /nobody by name — leave unassigned, no personal address/);
});
