import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assessFeedback, crewSignature, fetchPullFeedback, isCrewPosted, parsePullUrl, readFeedback, readReply, reportFeedbackAttention, FEEDBACK_QUERY,
  type Fetcher, type RawComment, type RawPull,
} from '../src/pr-feedback.ts';
import { DEFAULT_CONTRACT } from '../src/contract.ts';
import { State } from '../src/state.ts';
import { openShipAttention } from '../src/ship-attention.ts';
import type { Ticket } from '../src/tracker.ts';

const T0 = Date.parse('2026-12-01T10:00:00Z');
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
const PAT = 'pat';
const qualifies = (l: string) => ['pat', 'sam'].includes(l.toLowerCase());

let n = 0;
const c = (login: string | null, body: string, min = 0, reactions: Array<[string, string, number]> = []): RawComment => ({
  id: `c${++n}`, url: `https://github.com/o/r/pull/1#c${n}`, body, login, createdAt: at(min),
  reactions: reactions.map(([content, l, m]) => ({ content, login: l, createdAt: at(m) })),
});
const pull = (over: Partial<RawPull> = {}): RawPull => ({ state: 'OPEN', threads: [], reviews: [], conversation: [], truncated: false, ...over });
const one = async (raw: RawPull) => (await assessFeedback(raw, qualifies)).items;

test('each kind yields an item; an empty review, a resolved thread and a crew-marked comment yield none', async () => {
  const items = await one(pull({
    threads: [
      { resolved: false, comments: [{ ...c('bot', 'rename this'), path: 'a.ts', line: 3 }] },
      { resolved: true, comments: [c('bot', 'resolved one')] },
      { resolved: false, comments: [c('bot', `reply${crewSignature({ seat: 'dev', ticket: 'CREW-1' })}`)] },
    ],
    reviews: [c('bot', 'summary'), c('bot', '   '), c('bot', `x${crewSignature({ seat: 'dev', ticket: 'CREW-1' })}`)],
    conversation: [c('bot', 'general'), c('bot', `y${crewSignature({ seat: 'dev', ticket: 'CREW-1' })}`)],
  }));
  assert.deepEqual(items.map((i) => [i.kind, i.body]), [['thread', 'rename this'], ['review', 'summary'], ['conversation', 'general']]);
  assert.equal(items[0]!.path, 'a.ts');
  assert.equal(items[0]!.line, 3);
});

test('the marker is recognized and the signature names seat and ticket', () => {
  const s = crewSignature({ seat: 'dev', ticket: 'CREW-4680' });
  assert.match(s, /dev seat/);
  assert.match(s, /CREW-4680/);
  assert.ok(isCrewPosted(`hello${s}`));
  assert.ok(!isCrewPosted('hello'));
});

test('a qualifying author is approved; an outside author waits', async () => {
  const [a, b] = await one(pull({ conversation: [c('Pat', 'mine'), c('outsider', 'theirs')] }));
  assert.equal(a!.standing, 'approved');
  assert.deepEqual(a!.approvedBy, ['Pat']);
  assert.equal(b!.standing, 'waiting');
});

test('a qualifying thumbs-up approves and names the approver; an agreeing reply carries its text', async () => {
  const [up] = await one(pull({ conversation: [c('bot', 'x', 0, [['THUMBS_UP', 'sam', 1]])] }));
  assert.equal(up!.standing, 'approved');
  assert.deepEqual(up!.approvedBy, ['sam']);
  const [rep] = await one(pull({ threads: [{ resolved: false, comments: [c('bot', 'x'), c('pat', 'Yes, please do, but only in the parser', 2)] }] }));
  assert.equal(rep!.standing, 'approved');
  assert.deepEqual(rep!.approvingReplies.map((r) => r.body), ['Yes, please do, but only in the parser']);
});

test('thumbs-ups from the item author or another outsider count for nothing', async () => {
  const [i] = await one(pull({ conversation: [c('bot', 'x', 0, [['THUMBS_UP', 'bot', 1], ['THUMBS_UP', 'other', 2], ['HEART', 'pat', 3]])] }));
  assert.equal(i!.standing, 'waiting');
});

test('a qualifying thumbs-down or refusing reply declines; up with down is held; removing the down approves', async () => {
  const [down] = await one(pull({ conversation: [c('bot', 'x', 0, [['THUMBS_DOWN', 'pat', 1]])] }));
  assert.equal(down!.standing, 'declined');
  const [ref] = await one(pull({ threads: [{ resolved: false, comments: [c('bot', 'x'), c('sam', "No, don't", 2)] }] }));
  assert.equal(ref!.standing, 'declined');
  const [held] = await one(pull({ conversation: [c('bot', 'x', 0, [['THUMBS_UP', 'pat', 1], ['THUMBS_DOWN', 'sam', 2]])] }));
  assert.equal(held!.standing, 'held');
  const [back] = await one(pull({ conversation: [c('bot', 'x', 0, [['THUMBS_UP', 'pat', 1]])] }));
  assert.equal(back!.standing, 'approved');
});

test('an objector who later replies agreeing withdraws the objection', async () => {
  const [i] = await one(pull({ threads: [{ resolved: false, comments: [c('bot', 'x', 0, [['THUMBS_DOWN', 'sam', 1]]), c('sam', 'Agreed, go ahead', 5)] }] }));
  assert.equal(i!.standing, 'approved');
});

test('a reply the reading is unsure about leaves the standing unchanged', async () => {
  const [w] = await one(pull({ threads: [{ resolved: false, comments: [c('bot', 'x'), c('pat', 'hmm, what about the cache?', 2)] }] }));
  assert.equal(w!.standing, 'waiting');
  const [a] = await one(pull({ threads: [{ resolved: false, comments: [c('pat', 'mine'), c('sam', 'interesting', 2)] }] }));
  assert.equal(a!.standing, 'approved');
  assert.equal(readReply('yes, but do not touch the parser'), 'unsure');
  assert.equal(readReply('lgtm'), 'agree');
  assert.equal(readReply('no need'), 'refuse');
});

test('a model reading can replace the keyword one', async () => {
  const r = await assessFeedback(pull({ threads: [{ resolved: false, comments: [c('bot', 'x'), c('pat', 'whatever')] }] }), qualifies, async (): Promise<'refuse'> => 'refuse');
  assert.equal(r.items[0]!.standing, 'declined');
});

test('a crew-marked reply from a qualifying account is neither an item nor a signal, and not activity', async () => {
  const sig = crewSignature({ seat: 'dev', ticket: 'CREW-1' });
  const r = await assessFeedback(pull({
    threads: [{ resolved: false, comments: [c('bot', 'x', 0), c('pat', `Yes, done${sig}`, 90)] }],
    conversation: [c('pat', `Yes, please${sig}`, 95)],
  }), qualifies);
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0]!.standing, 'waiting');
  assert.equal(r.lastActivityAt, at(0));
});

test('last activity is the newest comment, reply, review or reaction', async () => {
  const r = await assessFeedback(pull({
    threads: [{ resolved: true, comments: [c('bot', 'x', 3)] }],
    reviews: [c('bot', '', 10)],
    conversation: [c('bot', 'y', 4, [['EYES', 'z', 20]])],
  }), qualifies);
  assert.equal(r.lastActivityAt, at(20));
  assert.equal((await assessFeedback(pull(), qualifies)).lastActivityAt, null);
});

// --- reading a ticket -------------------------------------------------------

const REVIEWING = 'reviewing';
const contract = { ...DEFAULT_CONTRACT, statuses: { ...DEFAULT_CONTRACT.statuses, reviewing: REVIEWING } };
const ticket = (over: Partial<Ticket> & Record<string, unknown> = {}): Ticket => ({
  id: 't1', issue_id: 'ISSUE-1', status: REVIEWING, project_id: 'proj', updated_at: at(0),
  [contract.columns.prUrl]: 'https://github.com/o/r/pull/7', ...over,
} as Ticket);
const people = [{ id: 'p1', user_id: 'u1', github_login: 'Pat', projects: ['proj'] }];

function stub(body: unknown, status = 200) {
  const calls: string[] = [];
  const fetcher: Fetcher = async (url) => { calls.push(url); return { ok: status < 400, status, json: async () => body }; };
  return { fetcher, calls };
}
const gql = (comments: unknown[]) => ({
  data: { repository: { pullRequest: {
    state: 'OPEN', reviewThreads: { totalCount: 0, nodes: [] }, reviews: { totalCount: 0, nodes: [] },
    comments: { totalCount: comments.length, nodes: comments },
  } } },
});
const gqlComment = { id: 'x1', url: 'u', body: 'please fix', createdAt: at(0), author: { login: 'bot' }, reactions: { totalCount: 1, nodes: [{ content: 'THUMBS_UP', createdAt: at(1), user: { login: 'pat' } }] } };

const base = (over: Record<string, unknown> = {}) => ({
  tickets: [ticket()], contract, routeName: 'w/p', crewRows: async () => people, forges: undefined, stateDir: tmpdir(),
  cache: new Map(), ...over,
});
const token = { forges: { 'github.com': { username: 'x', token: { source: 'env' as const, var: 'T' } } }, env: { T: 'tok' } };

test('reads a ticket through GraphQL and judges the item', async () => {
  const s = stub(gql([gqlComment]));
  const r = await readFeedback(base({ ...token, fetcher: s.fetcher }));
  assert.equal(r.requests, 1);
  assert.equal(s.calls[0], 'https://api.github.com/graphql');
  assert.equal(r.read[0]!.items[0]!.standing, 'approved');
  assert.deepEqual(r.read[0]!.items[0]!.approvedBy, ['pat']);
  assert.equal(r.attention.length, 0);
});

test('a pull request read a moment ago is not asked for again', async () => {
  const s = stub(gql([gqlComment]));
  const cache = new Map();
  const o = base({ ...token, fetcher: s.fetcher, cache, now: () => 1000 });
  await readFeedback(o);
  const again = await readFeedback(o);
  assert.equal(s.calls.length, 1);
  assert.equal(again.read.length, 1);
});

test('a credential refused by GitHub raises an attention item naming the repository, returns no items and completes', async () => {
  const s = stub({ message: 'Bad credentials' }, 401);
  const r = await readFeedback(base({ ...token, fetcher: s.fetcher }));
  assert.equal(r.read.length, 0);
  assert.equal(r.attention.length, 1);
  assert.equal(r.attention[0]!.kind, 'pr_feedback_unreadable');
  assert.match(r.attention[0]!.message, /o\/r/);
  assert.match(r.attention[0]!.message, /401/);
});

test('no stored credential is also reported, with no request', async () => {
  const s = stub(gql([]));
  const r = await readFeedback(base({ fetcher: s.fetcher }));
  assert.equal(s.calls.length, 0);
  assert.equal(r.attention.length, 1);
});

test('GraphQL errors on a 200 are a refusal too', async () => {
  const s = stub({ data: { repository: null }, errors: [{ message: 'Could not resolve to a Repository' }] });
  const r = await readFeedback(base({ ...token, fetcher: s.fetcher }));
  assert.equal(r.attention.length, 1);
  assert.equal(r.read.length, 0);
});

test('a repository not on GitHub, a ticket not in review and a workspace without the column make no request', async () => {
  const s = stub(gql([gqlComment]));
  const run = (over: Record<string, unknown>) => readFeedback(base({ ...token, fetcher: s.fetcher, ...over }));
  await run({ tickets: [ticket({ [contract.columns.prUrl]: 'https://gitlab.com/o/r/-/merge_requests/7' })] });
  await run({ tickets: [ticket({ [contract.columns.prUrl]: 'https://gitlab.example.com/o/r/pull/7' })] });
  await run({ tickets: [ticket({ status: 'in_progress' })] });
  await run({ tickets: [ticket({ [contract.columns.prUrl]: '' })] });
  await run({ crewRows: async () => null });
  await run({ crewRows: async () => [{ ...people[0]!, github_login: '' }] });
  assert.equal(s.calls.length, 0);
});

test('reportFeedbackAttention raises the item and closes it once the repository reads again', async () => {
  const state = new State(mkdtempSync(join(tmpdir(), 'prfb-')));
  const emitted: string[] = [];
  const emit = { warn: (m: string) => emitted.push(m), emit: () => {}, info: () => {} } as never;
  const bad = await readFeedback(base({ ...token, fetcher: stub({}, 401).fetcher }));
  await reportFeedbackAttention({ state, emit }, bad);
  assert.equal(openShipAttention(state).filter((i) => i.kind === 'pr_feedback_unreadable').length, 1);
  const good = await readFeedback(base({ ...token, fetcher: stub(gql([])).fetcher }));
  await reportFeedbackAttention({ state, emit }, good);
  assert.equal(openShipAttention(state).filter((i) => i.kind === 'pr_feedback_unreadable').length, 0);
});

test('fetchPullFeedback drops pending comments and flags truncation', async () => {
  const body = { data: { repository: { pullRequest: {
    state: 'MERGED',
    reviewThreads: { totalCount: 1, nodes: [{ isResolved: false, comments: { totalCount: 2, nodes: [
      { ...gqlComment, state: 'SUBMITTED', path: 'a.ts', line: 4 }, { ...gqlComment, id: 'p', state: 'PENDING' }] } }] },
    reviews: { totalCount: 200, nodes: [] }, comments: { totalCount: 0, nodes: [] },
  } } } };
  const raw = await fetchPullFeedback('github.com', 'o/r', 7, 'tok', stub(body).fetcher);
  assert.equal(raw.state, 'MERGED');
  assert.equal(raw.threads[0]!.comments.length, 1);
  assert.equal(raw.truncated, true);
  assert.equal(parsePullUrl('https://github.com/o/r/pull/7')!.number, 7);
});

// --- named automated reviewers (CREW-4845) -----------------------------------

const AUTO = ['Copilot-Reviewer'];
const autoAssess = (raw: RawPull, names: string[] = AUTO) => assessFeedback(raw, qualifies, readReply, names).then((r) => r.items);

test('autoReviewers absent or empty leaves every standing as it was', async () => {
  const raw = pull({ conversation: [c('copilot-reviewer', 'x')] });
  assert.equal((await autoAssess(raw, []))[0]!.standing, 'waiting');
  assert.equal((await one(raw))[0]!.standing, 'waiting');
});

test('a listed account\'s thread, review summary and conversation comment are automated; an unlisted bot waits', async () => {
  const items = await autoAssess(pull({
    threads: [{ resolved: false, comments: [c('copilot-reviewer', 't')] }, { resolved: false, comments: [c('other-bot', 't2')] }],
    reviews: [c('copilot-reviewer', 'r'), c('other-bot', 'r2')],
    conversation: [c('copilot-reviewer', 'c'), c('other-bot', 'c2')],
  }));
  assert.deepEqual(items.map((i) => i.standing), ['automated', 'waiting', 'automated', 'waiting', 'automated', 'waiting']);
});

test('a listed name matches with @, another letter case, [bot] and spaces on either side', async () => {
  for (const [name, login] of [['@Copilot-Reviewer', 'copilot-reviewer'], [' copilot-reviewer[bot] ', 'COPILOT-REVIEWER'], ['copilot-reviewer', 'Copilot-Reviewer[bot]']]) {
    assert.equal((await autoAssess(pull({ conversation: [c(login!, 'x')] }), [name!]))[0]!.standing, 'automated', `${name} vs ${login}`);
  }
});

test('a qualifying person outranks the automated standing; an outsider does not', async () => {
  const mk = (...r: Array<[string, string, number]>) => autoAssess(pull({ conversation: [c('copilot-reviewer', 'x', 0, r)] }));
  assert.equal((await mk(['THUMBS_DOWN', 'pat', 1]))[0]!.standing, 'declined');
  const [up] = await mk(['THUMBS_UP', 'sam', 1]);
  assert.equal(up!.standing, 'approved');
  assert.deepEqual(up!.approvedBy, ['sam']);
  assert.equal((await mk(['THUMBS_UP', 'pat', 1], ['THUMBS_DOWN', 'sam', 2]))[0]!.standing, 'held');
  assert.equal((await mk(['THUMBS_UP', 'outsider', 1]))[0]!.standing, 'automated');
});

test('a crew-marked reply on a listed account\'s thread is not a signal', async () => {
  const sig = crewSignature({ seat: 'dev', ticket: 'CREW-1' });
  const [i] = await autoAssess(pull({ threads: [{ resolved: false, comments: [c('copilot-reviewer', 'x', 0), c('pat', `Yes, please${sig}`, 5)] }] }));
  assert.equal(i!.standing, 'automated');
});

test('a ticket nobody qualifies for is read when a reviewer is listed, and not otherwise', async () => {
  const s = stub(gql([{ ...gqlComment, author: { login: 'copilot-reviewer' }, reactions: { totalCount: 0, nodes: [] } }]));
  const nobody = async () => [{ id: 'p1', user_id: 'u1', github_login: 'Pat', projects: ['other'] }];
  const withList = await readFeedback(base({ ...token, fetcher: s.fetcher, crewRows: nobody, autoReviewers: AUTO }));
  assert.equal(withList.requests, 1);
  assert.equal(withList.read[0]!.items[0]!.standing, 'automated');
  // CREW-5010: someone has a username, so it is read and the ticket can be told nobody can approve.
  const s2 = stub(gql([gqlComment]));
  const without = await readFeedback(base({ ...token, fetcher: s2.fetcher, crewRows: nobody }));
  assert.equal(without.requests, 1);
  assert.equal(without.read[0]!.anyoneCanApprove, false);
  const s3 = stub(gql([gqlComment]));
  const unadopted = await readFeedback(base({ ...token, fetcher: s3.fetcher, crewRows: async () => [{ id: 'p1', user_id: 'u1', github_login: null, projects: ['proj'] }] }));
  assert.equal(unadopted.requests, 0);
  assert.equal(unadopted.skipped![0]!.state, 'not_read');
});

test('a workspace without the GitHub username column reads nothing even with a listed reviewer', async () => {
  const s = stub(gql([gqlComment]));
  const r = await readFeedback(base({ ...token, fetcher: s.fetcher, crewRows: async () => null, autoReviewers: AUTO }));
  assert.equal(r.requests, 0);
});


// --- CREW-4847: a question the crew asked ------------------------------------

test('after a question: a qualifying thumbs-up approves, a thumbs-down declines, a free-form reply is direction with its text', async () => {
  const sig = crewSignature({ seat: 'dev', ticket: 'CREW-1' });
  const root = c('copilot-reviewer', 'suggestion', 0);
  const asked = new Map([[root.id, at(10)]]);
  const run = (raw: RawPull) => assessFeedback(raw, qualifies, readReply, AUTO, asked).then((r) => r.items[0]!);
  const q = c('crew-account', `Which?${sig}`, 10);
  const up = await run(pull({ threads: [{ resolved: false, comments: [{ ...root, reactions: [{ content: 'THUMBS_UP', login: 'pat', createdAt: at(12) }] }, q] }] }));
  assert.equal(up.standing, 'approved');
  const down = await run(pull({ threads: [{ resolved: false, comments: [{ ...root, reactions: [{ content: 'THUMBS_DOWN', login: 'pat', createdAt: at(12) }] }, q] }] }));
  assert.equal(down.standing, 'declined');
  const free = await run(pull({ threads: [{ resolved: false, comments: [root, q, c('pat', 'use the second option', 15)] }] }));
  assert.equal(free.standing, 'approved');
  assert.deepEqual(free.approvedBy, ['pat']);
  assert.equal(free.approvingReplies[0]!.body, 'use the second option');
  // The crew's own question starts nothing and is no signal; with no answer the item stays automated.
  assert.equal((await run(pull({ threads: [{ resolved: false, comments: [root, q] }] }))).standing, 'automated');
});

test('the same free-form reply is no signal on an item the crew did not ask about, before the question, or from an outsider', async () => {
  const root = c('copilot-reviewer', 'suggestion', 0);
  const reply = (login: string, min: number) => pull({ threads: [{ resolved: false, comments: [root, c(login, 'use the second option', min)] }] });
  const notAsked = await assessFeedback(reply('pat', 15), qualifies, readReply, AUTO, new Map());
  assert.equal(notAsked.items[0]!.standing, 'automated');
  const asked = new Map([[root.id, at(10)]]);
  assert.equal((await assessFeedback(reply('pat', 5), qualifies, readReply, AUTO, asked)).items[0]!.standing, 'automated');
  assert.equal((await assessFeedback(reply('outsider', 15), qualifies, readReply, AUTO, asked)).items[0]!.standing, 'automated');
  assert.equal((await assessFeedback(reply('pat', 15), qualifies, readReply, AUTO, asked)).items[0]!.standing, 'approved');
});

test('a free-form reply does not outrank a later refusal by the same person', async () => {
  const root = c('copilot-reviewer', 'suggestion', 0);
  const raw = pull({ threads: [{ resolved: false, comments: [root, c('pat', 'use the second option', 15), c('pat', 'no, leave it', 20)] }] });
  assert.equal((await assessFeedback(raw, qualifies, readReply, AUTO, new Map([[root.id, at(10)]]))).items[0]!.standing, 'declined');
});

// CREW-5044: GitHub refuses a whole query that could return more than 500,000 nodes.
test('the feedback query stays inside GitHub\'s node limit', () => {
  const stack: number[] = [];
  let pending = 0;
  let total = 0;
  for (const m of FEEDBACK_QUERY.matchAll(/\(first: (\d+)[^)]*\)|[{}]/g)) {
    if (m[1]) pending = Number(m[1]);
    else if (m[0] === '{') {
      const outer = stack.at(-1) ?? 1;
      if (pending) total += outer * pending;
      stack.push(outer * (pending || 1));
      pending = 0;
    } else stack.pop();
  }
  assert.ok(total > 10_000, `counted ${total}; the count no longer reads the query`);
  assert.ok(total <= 500_000, `the query can return ${total} nodes`);
});
