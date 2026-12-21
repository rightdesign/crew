/** CREW-5010: the reproduction, the per-ticket feedback state and the waiting-for-approval event. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONTRACT } from '../src/contract.ts';
import { readFeedback, type Fetcher } from '../src/pr-feedback.ts';
import { runFeedbackCycle, WAITING_EVENT } from '../src/feedback-round.ts';
import { describeFeedbackState, readFeedbackStates, saveFeedbackStates, statusFeedback, type TicketFeedbackState } from '../src/feedback-state.ts';
import { releaseIdle } from '../src/release.ts';
import type { RunnerEvent, Ticket } from '../src/tracker.ts';

const contract = { ...DEFAULT_CONTRACT, statuses: { ...DEFAULT_CONTRACT.statuses, reviewing: 'reviewing' } };
const NOW = Date.parse('2026-12-21T19:00:00Z');
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
const PR = 'https://github.com/o/r/pull/3040';
const ticket = { id: 't1', issue_id: 'ISSUE-1', issue_tag: 'ADS-1', title: 'x', status: 'reviewing', project_id: 'p1', updated_at: 'u', assignee_id: 'aritra', [contract.columns.prUrl]: PR } as unknown as Ticket;

const thread = (login: string) => ({ isResolved: false, comments: { totalCount: 1, nodes: [{ id: `id-${login}`, url: `${PR}#r1`, body: 'please fix', createdAt: ago(60), author: { login }, path: 'a.ts', line: 1, reactions: { totalCount: 0, nodes: [] } }] } });
const github = (...logins: string[]): Fetcher => async () => new Response(JSON.stringify({ data: { repository: { pullRequest: {
  state: 'OPEN', reviewThreads: { totalCount: logins.length, nodes: logins.map(thread) }, reviews: { totalCount: 0, nodes: [] }, comments: { totalCount: 0, nodes: [] },
} } } }), { status: 200 });

/** A hybrid project, an external repo, and crew rows where someone has a username but no projects (the Paradium shape). */
function cycle(o: { logins: string[]; autoReviewers?: string[]; rows?: unknown[]; events?: RunnerEvent[] }) {
  const events = o.events ?? [];
  const updates: Record<string, unknown>[] = [];
  let states: TicketFeedbackState[] = [];
  const bodies: string[] = [];
  const run = () => runFeedbackCycle({
    tracker: {
      projectWorkModes: async () => new Map([['p1', 'hybrid']]),
      events: async (type: string) => events.filter((e) => e.event_type === type),
      statusChanges: async () => [],
      crewHasGithubLogin: async () => true,
      crewRows: async () => o.rows ?? [{ id: 'c1', user_id: 'u1', github_login: 'someone', projects: [] }],
      commentsForTickets: async () => [],
      postComment: async () => {},
      postEvent: async (id: string, body: string, _s: string, type: string, extra?: Record<string, unknown>) => {
        bodies.push(body); events.push({ record_id: id, event_type: type, occurred_at: new Date(NOW).toISOString(), metadata: extra ?? null });
      },
      updateTicket: async (_id: string, patch: Record<string, unknown>) => { updates.push(patch); return {} as Ticket; },
    } as never,
    contract, emit: { emit: () => {}, warn: () => {}, error: () => {} } as never, seat: 'release', devSeat: 'devseat',
    tickets: [ticket], repo: { feedback: { autoReviewers: o.autoReviewers } }, now: () => NOW,
    read: (input) => readFeedback({
      ...input, contract, routeName: 'w/p', stateDir: tmpdir(), cache: new Map(), fetcher: github(...o.logins),
      forges: { 'github.com': { username: 'x', token: { source: 'env', var: 'T' } } }, env: { T: 'tok' },
    }),
    report: async () => {},
    record: (s) => { states = s; },
  });
  return { run, events, updates, bodies, states: () => states };
}

test('a hybrid ticket assigned to a person, with a quiet Copilot thread, gets a round in one cycle', async () => {
  const c = cycle({ logins: ['copilot-pull-request-reviewer'], autoReviewers: ['copilot-pull-request-reviewer', 'Copilot'] });
  const out = await c.run();
  assert.deepEqual(out?.started, ['ADS-1']);
  assert.equal(c.updates[0]![contract.columns.status], contract.statuses.building);
  assert.equal(c.updates[0]![contract.columns.assignee], 'devseat');
  assert.equal(c.states()[0]!.state, 'round_started');
});

test('only an unnamed bot: one waiting event per pull request, saying nobody can approve here', async () => {
  const c = cycle({ logins: ['chatgpt-codex-connector'], autoReviewers: ['Copilot'] });
  await c.run();
  await c.run();
  const posted = c.events.filter((e) => e.event_type === WAITING_EVENT);
  assert.equal(posted.length, 1);
  assert.equal(posted[0]!.metadata?.pr, PR);
  assert.match(c.bodies[0]!, /@chatgpt-codex-connector/);
  assert.match(c.bodies[0]!, /Nobody can approve/);
  assert.match(c.bodies[0]!, /feedback\.autoReviewers/);
  assert.equal(c.updates.length, 0);
  assert.equal(describeFeedbackState(c.states()[0]!), 'nothing eligible (1 waiting)');
});

test('a project with an approver is told that approval releases it', async () => {
  const c = cycle({ logins: ['bot'], rows: [{ id: 'c1', user_id: 'u1', github_login: 'pat', projects: ['p1'] }] });
  await c.run();
  assert.match(c.bodies[0]!, /a person assigned to the project/);
});

test('with no username anywhere and no named reviewer nothing is read, and the state says why', async () => {
  const c = cycle({ logins: ['bot'], rows: [{ id: 'c1', user_id: 'u1', github_login: '', projects: ['p1'] }] });
  await c.run();
  assert.equal(c.events.length, 0);
  assert.equal(c.states()[0]!.state, 'not_read');
  assert.match(c.states()[0]!.detail!, /no Crew row has a GitHub username/);
});

test('status: a recorded state is shown, an unchecked ticket says why, and the file round-trips', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fbs-'));
  const rec: TicketFeedbackState = { ticket: 'ADS-1', prUrl: PR, state: 'quiet_wait', until: ago(-5), checkedAt: ago(1) };
  saveFeedbackStates(dir, 'w/p', 'r', [rec]);
  const recorded = readFeedbackStates(dir, 'w/p', 'r');
  assert.deepEqual(recorded, [rec]);
  assert.deepEqual(readFeedbackStates(dir, 'w/p', 'other'), []);
  const reviewing = [{ key: 'ADS-1', prUrl: PR }, { key: 'ADS-2', prUrl: PR.replace('3040', '1') }, { key: 'ADS-3', prUrl: '' }];
  const view = statusFeedback({ repo: 'r', recorded, reviewing });
  assert.deepEqual(view.map((v) => [v.ticket, v.state]), [['ADS-1', 'quiet_wait'], ['ADS-2', 'not_checked']]);
  assert.match(view[0]!.summary, /quiet period, until/);
  assert.match(statusFeedback({ repo: 'r', recorded, reviewing, notHere: 'this ship does not release r; mini does' })[0]!.summary, /mini does/);
  assert.equal(statusFeedback({ repo: 'r', recorded }).length, 1);
});

test('a ticket under review keeps a merging repo from reading as idle', () => {
  const base = { verifiedStatus: 'verified', reviewingStatus: 'reviewing', force: false, external: false, upToDate: true, unseeded: false, unstamped: 0 };
  assert.equal(releaseIdle({ ...base, tickets: [{ status: 'reviewing' }] }), false);
  assert.equal(releaseIdle({ ...base, tickets: [{ status: 'in_progress' }] }), true);
});
