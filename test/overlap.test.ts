import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  planOverlaps, decideOverlaps, overlapQuestionText, overlapAnswers, keysFromQuestion, choiceFromText, questionsFromComments,
  heldLine, type OverlapQuestionRow,
} from '../src/overlap.ts';
import type { PushInfo, TrialConflict } from '../src/footprint.ts';
import type { Comment, Ticket } from '../src/tracker.ts';

const T = (n: number, status: string, o: Partial<Ticket> = {}): Ticket =>
  ({ id: `id${n}`, issue_id: `ISSUE-${n}`, issue_tag: `CREW-${n}`, status, repo_id: 'r1', updated_at: '2026-11-15T00:00:00Z', ...o }) as Ticket;
/** n pushes branch `crew-n` at minute m; `trial` is what its trial merge found (undefined: it did not run). */
const P = (n: number, m: number, trial?: TrialConflict[]): [string, PushInfo] =>
  [`id${n}`, { at: `2026-11-15T11:${String(m).padStart(2, '0')}:00Z`, branch: `crew-${n}`, paths: ['x'], ...(trial ? { trial } : {}) }];
const pushed = (...p: [string, PushInfo][]): Map<string, PushInfo> => new Map(p);
const hit = (n: number, ...files: string[]): TrialConflict => ({ branch: `crew-${n}`, files });

test('clean overlap: two tickets sharing a file with no textual conflict are not held and nothing is asked', () => {
  const ts = [T(1, 'qa'), T(2, 'fixed')];
  const found = planOverlaps({ tickets: ts, pushed: pushed(P(1, 1, []), P(2, 2, [])) });
  assert.deepEqual(found, []);
  const d = decideOverlaps(found, []);
  assert.equal(d.held.size, 0);
  assert.equal(d.asks.length, 0);
});

test('a conflict holds the ticket behind and asks once, naming the other ticket, its status and the files', () => {
  const ts = [T(1, 'qa', { assignee_name: 'QA agent' }), T(2, 'fixed')];
  const found = planOverlaps({ tickets: ts, pushed: pushed(P(1, 1, []), P(2, 2, [hit(1, 'src/b.ts', 'src/a.ts')])) });
  assert.equal(found.length, 1);
  assert.equal(found[0]!.ticket.id, 'id2');
  const d = decideOverlaps(found, []);
  assert.deepEqual([...d.held.keys()], ['id2']);
  assert.deepEqual(d.held.get('id2')?.waitingFor, ['CREW-1']);
  assert.deepEqual(d.held.get('id2')?.files, ['src/a.ts', 'src/b.ts']);
  assert.equal(d.asks.length, 1);
  const text = overlapQuestionText(d.asks[0]!.overlap, d.asks[0]!.keys);
  assert.match(text, /CREW-2 conflicts with CREW-1 \(qa with QA agent\) in `src\/a\.ts`, `src\/b\.ts`/);
  assert.deepEqual(keysFromQuestion(text), ['CREW-1']);
  assert.deepEqual(overlapAnswers(['CREW-1']).map((a) => a.label), ['Hold until CREW-1 is merged', 'Continue']);
  assert.match(heldLine(d.held.get('id2')!), /CREW-2 waits for CREW-1 to merge: conflicts in `src\/a\.ts`, `src\/b\.ts` \(question to the operator open\)/);
});

test('the ticket further along is ahead, whichever pushed last: by status, then earlier push, then number', () => {
  // Both fixed: the earlier push is ahead.
  let f = planOverlaps({ tickets: [T(1, 'fixed'), T(2, 'fixed')], pushed: pushed(P(1, 1, []), P(2, 2, [hit(1, 'a')])) });
  assert.deepEqual(f.map((o) => o.ticket.id), ['id2']);
  // The ahead ticket pushes again later: its newer trial decides, and the pair is still oriented by progress.
  f = planOverlaps({ tickets: [T(1, 'verified'), T(2, 'fixed')], pushed: pushed(P(1, 5, [hit(2, 'a')]), P(2, 2, [])) });
  assert.deepEqual(f.map((o) => o.ticket.id), ['id2']);
  // A ticket still being built is behind but is never held.
  f = planOverlaps({ tickets: [T(1, 'fixed'), T(2, 'in_progress')], pushed: pushed(P(1, 1, []), P(2, 2, [hit(1, 'a')])) });
  assert.deepEqual(f, []);
  // Never held once in QA.
  f = planOverlaps({ tickets: [T(1, 'verified'), T(2, 'qa')], pushed: pushed(P(1, 1, []), P(2, 2, [hit(1, 'a')])) });
  assert.deepEqual(f, []);
});

test('a push with no trial result (an older crew, git without merge-tree) holds and asks nothing', () => {
  const ts = [T(1, 'qa'), T(2, 'fixed')];
  assert.deepEqual(planOverlaps({ tickets: ts, pushed: pushed(P(1, 1), P(2, 2)) }), []);
  // The newer push decides; an older crew's newer push hides an older conflict record, rather than inventing one.
  assert.deepEqual(planOverlaps({ tickets: ts, pushed: pushed(P(1, 1, []), P(2, 2)) }), []);
});

test('Continue releases the ticket on the next poll', () => {
  const found = planOverlaps({ tickets: [T(1, 'qa'), T(2, 'fixed')], pushed: pushed(P(1, 1, []), P(2, 2, [hit(1, 'a')])) });
  const q: OverlapQuestionRow = { id: 'q1', ticketId: 'id2', status: 'answered', keys: ['CREW-1'], choice: 'continue', answeredBy: 'brad' };
  const d = decideOverlaps(found, [q]);
  assert.equal(d.held.size, 0);
  assert.equal(d.asks.length, 0);
  assert.deepEqual(d.answers.map((a) => a.row.id), ['q1']);
});

test('Hold keeps it held and is not asked again', () => {
  const found = planOverlaps({ tickets: [T(1, 'qa'), T(2, 'fixed')], pushed: pushed(P(1, 1, []), P(2, 2, [hit(1, 'a')])) });
  const q: OverlapQuestionRow = { id: 'q1', ticketId: 'id2', status: 'answered', keys: ['CREW-1'], choice: 'hold' };
  const d = decideOverlaps(found, [q]);
  assert.deepEqual([...d.held.keys()], ['id2']);
  assert.equal(d.asks.length, 0);
  assert.equal(d.held.get('id2')?.asked, false);
  // An answered question whose choice could not be read is a Hold, never a Continue.
  assert.equal(decideOverlaps(found, [{ ...q, choice: undefined }]).held.size, 1);
});

test('no answer keeps it held, never times out into Continue, and the open question is not asked twice', () => {
  const found = planOverlaps({ tickets: [T(1, 'qa'), T(2, 'fixed')], pushed: pushed(P(1, 1, []), P(2, 2, [hit(1, 'a')])) });
  const open: OverlapQuestionRow = { id: 'q1', ticketId: 'id2', status: 'open', keys: ['CREW-1'] };
  const d = decideOverlaps(found, [open]);
  assert.equal(d.held.size, 1);
  assert.equal(d.held.get('id2')?.asked, true);
  assert.equal(d.asks.length, 0);
  assert.equal(d.withdraws.length, 0);
});

test('an answer covers only the overlaps it named: a conflict with another ticket asks again', () => {
  const ts = [T(1, 'qa'), T(3, 'verified'), T(2, 'fixed')];
  const found = planOverlaps({ tickets: ts, pushed: pushed(P(1, 1, []), P(3, 1, []), P(2, 2, [hit(1, 'a'), hit(3, 'b')])) });
  const cont: OverlapQuestionRow = { id: 'q1', ticketId: 'id2', status: 'answered', keys: ['CREW-1'], choice: 'continue' };
  const d = decideOverlaps(found, [cont]);
  assert.deepEqual(d.held.get('id2')?.waitingFor, ['CREW-3']);
  assert.deepEqual(d.asks.map((a) => a.keys), [['CREW-3']]);
});

test('a conflict cleared by a later push releases the ticket and withdraws the unanswered question', () => {
  const open: OverlapQuestionRow = { id: 'q1', ticketId: 'id2', status: 'open', keys: ['CREW-1'] };
  // The behind ticket pushed again and its trial no longer conflicts.
  const cleared = planOverlaps({ tickets: [T(1, 'qa'), T(2, 'fixed')], pushed: pushed(P(1, 1, []), P(2, 3, [])) });
  const d = decideOverlaps(cleared, [open]);
  assert.equal(d.held.size, 0);
  assert.deepEqual(d.withdraws.map((w) => w.row.id), ['q1']);
});

test('the other ticket leaving the active set releases the hold and withdraws the question (merged, closed, parked)', () => {
  const open: OverlapQuestionRow = { id: 'q1', ticketId: 'id2', status: 'open', keys: ['CREW-1'] };
  for (const other of [T(1, 'verified', { merged_at: '2026-11-15T12:00:00Z' }), T(1, 'closed_deployed'), T(1, 'needs_info')]) {
    const found = planOverlaps({ tickets: [other, T(2, 'fixed')], pushed: pushed(P(1, 1, []), P(2, 2, [hit(1, 'a')])) });
    assert.equal(found.length, 0, String(other.status));
    const d = decideOverlaps(found, [open]);
    assert.equal(d.held.size, 0);
    assert.deepEqual(d.withdraws.map((w) => w.row.id), ['q1']);
  }
});

test('the question is rewritten when the overlaps change before it is answered', () => {
  const ts = [T(1, 'qa'), T(3, 'qa'), T(2, 'fixed')];
  const found = planOverlaps({ tickets: ts, pushed: pushed(P(1, 1, []), P(3, 1, []), P(2, 2, [hit(1, 'a'), hit(3, 'b')])) });
  const d = decideOverlaps(found, [{ id: 'q1', ticketId: 'id2', status: 'open', keys: ['CREW-1'] }]);
  assert.deepEqual(d.asks.map((a) => a.keys), [['CREW-1', 'CREW-3']]);
  assert.deepEqual(d.withdraws.map((w) => w.row.id), ['q1']);
});

test('switch off: no trial result holds anything and no question is asked', () => {
  const found = planOverlaps({ tickets: [T(1, 'qa'), T(2, 'fixed')], pushed: pushed(P(1, 1, []), P(2, 2, [hit(1, 'a')])), holdRepos: new Set() });
  assert.deepEqual(found, []);
  assert.equal(decideOverlaps(found, []).asks.length, 0);
  assert.equal(planOverlaps({ tickets: [T(1, 'qa'), T(2, 'fixed')], pushed: pushed(P(1, 1, []), P(2, 2, [hit(1, 'a')])), holdRepos: new Set(['r1']) }).length, 1);
  // A ticket of another repository is not compared.
  assert.deepEqual(planOverlaps({ tickets: [T(1, 'qa', { repo_id: 'r2' }), T(2, 'fixed')], pushed: pushed(P(1, 1, []), P(2, 2, [hit(1, 'a')])) }), []);
});

test('an app without the questions part: the question is a comment and a person\'s reply is the answer', () => {
  const seat = 'seat-dev';
  const ask = (id: string, at: string): Comment => ({ id, ticket_id: 'id2', body: 'CREW-2 conflicts ...\n\nOverlap with: CREW-1', team_member_id: seat, created_at: at } as Comment);
  const reply = (id: string, at: string, body: string, o: Partial<Comment> = {}): Comment => ({ id, ticket_id: 'id2', body, created_by_id: 'user-brad', created_at: at, ...o } as Comment);
  const seats = new Set([seat]);
  assert.deepEqual(questionsFromComments([ask('c1', '1')], seats).map((r) => r.status), ['open']);
  const cont = questionsFromComments([ask('c1', '1'), reply('c2', '2', 'Continue, please')], seats);
  assert.deepEqual([cont[0]!.status, cont[0]!.choice, cont[0]!.answeredBy], ['answered', 'continue', 'user-brad']);
  assert.equal(questionsFromComments([ask('c1', '1'), reply('c2', '2', 'hold it')], seats)[0]!.choice, 'hold');
  // A lane agent never answers, and a reply that says neither is not an answer.
  assert.equal(questionsFromComments([ask('c1', '1'), reply('c2', '2', 'Continue', { team_member_id: 'seat-qa', created_by_id: null })], new Set([seat, 'seat-qa']))[0]!.status, 'open');
  assert.equal(questionsFromComments([ask('c1', '1'), reply('c2', '2', 'what does this mean?')], seats)[0]!.status, 'open');
  // A comment that merely mentions the marker from a person is not a question.
  assert.deepEqual(questionsFromComments([reply('c3', '1', 'Overlap with: CREW-1')], seats), []);
  // Comment mode is asked once: the open comment covers the keys, and nothing can be withdrawn.
  const found = planOverlaps({ tickets: [T(1, 'qa'), T(2, 'fixed')], pushed: pushed(P(1, 1, []), P(2, 2, [hit(1, 'a')])) });
  const d = decideOverlaps(found, questionsFromComments([ask('c1', '1')], seats));
  assert.equal(d.asks.length, 0);
  assert.equal(d.held.size, 1);
});

test('choiceFromText reads the answer labels', () => {
  assert.equal(choiceFromText('Continue'), 'continue');
  assert.equal(choiceFromText('Hold until CREW-1 is merged'), 'hold');
  assert.equal(choiceFromText(''), undefined);
});
