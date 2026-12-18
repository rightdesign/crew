import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trialMergeAtPush, pushedEventExtra } from '../src/footprint-run.ts';
import { applyOverlaps, readOverlapQuestions } from '../src/overlap-run.ts';
import { decideOverlaps, planOverlaps } from '../src/overlap.ts';
import { DEFAULT_CONTRACT } from '../src/contract.ts';
import type { Ticket } from '../src/tracker.ts';

const sh = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();

/** A clone with `origin/main` and three pushed branches: a1 edits line 1, a2 edits line 1 differently, b edits line 9 of the same file. */
function fixture(): { dir: string; sha: (b: string) => string } {
  const root = mkdtempSync(join(tmpdir(), 'overlap-'));
  const origin = join(root, 'origin.git');
  const dir = join(root, 'work');
  sh(root, 'init', '-q', '--bare', '-b', 'main', origin);
  sh(root, 'clone', '-q', origin, dir);
  const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
  writeFileSync(join(dir, 'f.txt'), `${lines.join('\n')}\n`);
  sh(dir, 'add', '.'); sh(dir, 'commit', '-q', '-m', 'base'); sh(dir, 'push', '-q', 'origin', 'main');
  const edit = (branch: string, line: number, text: string) => {
    sh(dir, 'checkout', '-q', '-b', branch, 'main');
    const l = [...lines]; l[line - 1] = text;
    writeFileSync(join(dir, 'f.txt'), `${l.join('\n')}\n`);
    sh(dir, 'commit', '-q', '-am', branch); sh(dir, 'push', '-q', 'origin', branch);
  };
  edit('a1', 1, 'one'); edit('a2', 1, 'uno'); edit('b', 11, 'eleven');
  sh(dir, 'checkout', '-q', 'main');
  return { dir, sha: (b) => sh(dir, 'rev-parse', b) };
}

test('trial merge: same file different lines is clean, the same line conflicts and names the file', () => {
  const { dir, sha } = fixture();
  const r = trialMergeAtPush(dir, 'origin', 'main', sha('a1'), 'a1');
  assert.deepEqual(r?.conflicts, [{ branch: 'a2', files: ['f.txt'] }]);
  const b = trialMergeAtPush(dir, 'origin', 'main', sha('b'), 'b');
  assert.deepEqual(b?.conflicts, []);
});

test('the pushed event carries the branch and, only for an opted-in repository, the trial result', () => {
  const { dir, sha } = fixture();
  const off = pushedEventExtra(dir, 'origin', 'main', sha('a1'), 'a1', false);
  assert.deepEqual(off, { paths: ['f.txt'], branch: 'a1' });
  const on = pushedEventExtra(dir, 'origin', 'main', sha('a1'), 'a1', true);
  assert.deepEqual(on?.trial?.conflicts, [{ branch: 'a2', files: ['f.txt'] }]);
});

test('no other branch to try is a clean result; nothing readable is no result', () => {
  const { dir, sha } = fixture();
  assert.deepEqual(trialMergeAtPush(dir, 'origin', 'main', sha('b'), 'b')?.conflicts, []);
  assert.equal(trialMergeAtPush(dir, 'origin', 'main', 'not-a-sha', 'x'), undefined);
});

const T = (n: number, status: string, o: Partial<Ticket> = {}): Ticket =>
  ({ id: `id${n}`, issue_id: `ISSUE-${n}`, issue_tag: `CREW-${n}`, status, repo_id: 'r1', ...o }) as Ticket;
const route = { resolved: { seats: { dev: 'seat-dev', qa: 'seat-qa' }, operator: 'op-1' } } as never;
const found = planOverlaps({
  tickets: [T(1, 'qa'), T(2, 'fixed', { operator_id: 'op-2' })],
  pushed: new Map([['id1', { at: '1', branch: 'crew-1', trial: [] }], ['id2', { at: '2', branch: 'crew-2', trial: [{ branch: 'crew-1', files: ['a'] }] }]]),
});

function fakeTracker(part: { questionsModelId: string; answersModelId: string } | null) {
  const calls: { kind: string; args: unknown[] }[] = [];
  const t = {
    contract: DEFAULT_CONTRACT,
    questionsPart: () => part,
    listOpenQuestions: async () => [],
    createRecord: async (model: string, fields: Record<string, unknown>) => { calls.push({ kind: 'create', args: [model, fields] }); return { id: `rec${calls.length}` }; },
    updateRecord: async (model: string, id: string, fields: Record<string, unknown>) => { calls.push({ kind: 'update', args: [model, id, fields] }); },
    postComment: async (id: string, body: string, member: string) => { calls.push({ kind: 'comment', args: [id, body, member] }); },
    postEvent: async (id: string, body: string, member: string, type: string) => { calls.push({ kind: 'event', args: [id, body, member, type] }); },
  };
  return { t: t as never, calls };
}
const log = { emit: () => undefined, warn: () => undefined };

test('with the questions part the operator gets one question record with Hold and Continue, addressed to the ticket\'s operator', async () => {
  const { t, calls } = fakeTracker({ questionsModelId: 'Q', answersModelId: 'A' });
  const r = await applyOverlaps(t, decideOverlaps(found, []), route, {} as never, log);
  assert.equal(r.asked, 1);
  const q = calls.find((c) => c.kind === 'create' && c.args[0] === 'Q')!;
  assert.match(String((q.args[1] as Record<string, unknown>)[DEFAULT_CONTRACT.questions.text]), /CREW-2 conflicts with CREW-1/);
  assert.equal((q.args[1] as Record<string, unknown>)[DEFAULT_CONTRACT.questions.addressedTo], 'op-2');
  assert.deepEqual(calls.filter((c) => c.kind === 'create' && c.args[0] === 'A').map((c) => (c.args[1] as Record<string, unknown>)[DEFAULT_CONTRACT.answers.label]), ['Hold until CREW-1 is merged', 'Continue']);
  assert.ok(calls.some((c) => c.kind === 'event' && c.args[3] === 'overlap_asked'));
});

test('an app without the questions part gets the same question as a comment, once', async () => {
  const { t, calls } = fakeTracker(null);
  await applyOverlaps(t, decideOverlaps(found, []), route, {} as never, log);
  const c = calls.find((x) => x.kind === 'comment')!;
  assert.equal(c.args[2], 'seat-dev');
  assert.match(String(c.args[1]), /Overlap with: CREW-1/);
  assert.equal(calls.filter((x) => x.kind === 'create').length, 0);
});

test('the chosen answer is read back from the answer label, so every ship reads the same choice', async () => {
  const q = DEFAULT_CONTRACT.questions;
  const rows = [
    { id: 'q1', ticketId: 'id2', text: 'x\n\nOverlap with: CREW-1', answered: true, chosenLabel: 'Continue', answeredBy: 'op' },
    { id: 'q2', ticketId: 'id3', text: 'x\n\nOverlap with: CREW-1', answered: true, chosenLabel: 'Hold until CREW-1 is merged' },
    { id: 'q3', ticketId: 'id4', text: 'an ordinary question', answered: false },
  ];
  assert.ok(q);
  const tr = { questionsPart: () => ({ questionsModelId: 'Q', answersModelId: 'A' }), listQuestionRows: async () => rows };
  const got = await readOverlapQuestions(tr as never, route, []);
  assert.deepEqual(got.map((r) => [r.id, r.status, r.choice]), [['q1', 'answered', 'continue'], ['q2', 'answered', 'hold']]);
});
