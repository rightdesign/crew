import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  footprintAdvice, footprintOf, isIgnoredPath, declarations, pushes, pushedMetadata,
  footprintDigestSection, footprintVerdictText, describeFiles, type Declaration, type PushInfo,
} from '../src/footprint.ts';
import { planSweep, blockerInfoMap } from '../src/blocked.ts';
import type { Ticket } from '../src/tracker.ts';

const T = (n: number, status: string, o: Partial<Ticket> = {}): Ticket =>
  ({ id: `id${n}`, issue_id: `ISSUE-${n}`, issue_tag: `CREW-${n}`, status, repo_id: 'r1', updated_at: '2026-11-15T00:00:00Z', ...o }) as Ticket;
const decl = (d: Record<number, string[]>, at = '2026-11-15T10:00:00Z'): Map<string, Declaration> =>
  new Map(Object.entries(d).map(([n, paths]) => [`id${n}`, { paths, at }]));
const push = (p: Record<number, string[] | undefined>, extra: Partial<PushInfo> = {}): Map<string, PushInfo> =>
  new Map(Object.entries(p).map(([n, paths]) => [`id${n}`, { at: '2026-11-15T11:00:00Z', ...(paths ? { paths } : {}), ...extra }]));
const advise = (self: Ticket, tickets: Ticket[], d: Record<number, string[]>, p: Record<number, string[] | undefined> = {}, extra: object = {}) =>
  footprintAdvice(self, { tickets, declared: decl(d), pushed: push(p), ...extra });

test('a shared file is advice, never a wait: the verdict is always PROCEED and names the other ticket', () => {
  const ts = [T(1, 'in_progress'), T(2, 'in_progress')];
  const a = advise(ts[1]!, ts, { 1: ['src/a.ts'], 2: ['src/a.ts'] });
  assert.deepEqual(a.map((x) => [x.ticket, x.files, x.pushed]), [['CREW-1', ['src/a.ts'], false]]);
  const text = footprintVerdictText('CREW-2', a);
  assert.match(text, /^PROCEED CREW-2/);
  assert.match(text, /ADVICE CREW-1 \(in_progress, declared, nothing pushed yet\) changes `src\/a\.ts`/);
  assert.doesNotMatch(text, /YIELD/);
});

test('advice for a holder that pushed names its branch and the pushed files, not its guess', () => {
  const ts = [T(1, 'fixed'), T(2, 'in_progress')];
  const a = footprintAdvice(ts[1]!, { tickets: ts, declared: decl({ 1: ['guess.ts'], 2: ['real.ts', 'other.ts'] }), pushed: push({ 1: ['real.ts'] }, { branch: 'crew-1' }) });
  assert.deepEqual(a, [{ ticket: 'CREW-1', status: 'fixed', branch: 'crew-1', files: ['real.ts'], pushed: true }]);
  assert.match(footprintVerdictText('CREW-2', a), /pushed branch `crew-1`/);
});

test('no shared file, no declaration, another repo or a finished ticket: PROCEED with no advice', () => {
  const ts = [T(1, 'in_progress'), T(2, 'in_progress')];
  assert.deepEqual(advise(ts[1]!, ts, { 1: ['a'], 2: ['b'] }), []);
  assert.deepEqual(advise(ts[1]!, ts, { 1: ['a'] }), []);
  assert.deepEqual(advise(ts[1]!, ts, { 1: ['a'], 2: [] }), []);
  assert.deepEqual(advise(T(2, 'in_progress', { repo_id: 'r2' }), [T(1, 'in_progress'), T(2, 'in_progress', { repo_id: 'r2' })], { 1: ['a'], 2: ['a'] }), []);
  assert.deepEqual(advise(T(2, 'in_progress'), [T(1, 'verified', { merged_at: '2026-11-15' }), T(2, 'in_progress')], { 2: ['x'] }, { 1: ['x'] }), []);
  assert.match(footprintVerdictText('CREW-2', []), /^PROCEED CREW-2: no active ticket shares its files/);
});

test('only active tickets are advised about: needs_info and accepted are not', () => {
  const self = T(3, 'in_progress');
  assert.deepEqual(advise(self, [T(1, 'needs_info'), T(2, 'accepted'), self], { 1: ['x'], 2: ['x'], 3: ['x'] }), []);
  for (const status of ['in_progress', 'fixed', 'qa']) {
    assert.equal(advise(self, [T(1, status), self], { 3: ['x'] }, { 1: ['x'] }).length, 1, status);
  }
  assert.equal(advise(self, [T(1, 'verified'), self], { 3: ['x'] }, { 1: ['x'] }).length, 1);
});

test('from fixed on only the pushed paths count', () => {
  const t = T(1, 'fixed');
  assert.deepEqual(footprintOf(t, decl({ 1: ['guess.ts'] }), push({ 1: ['real.ts'] })), ['real.ts']);
  assert.deepEqual(footprintOf(T(1, 'in_progress'), decl({ 1: ['b'] }), push({ 1: ['a'] })).sort(), ['a', 'b']);
});

test('changelog, version files and lockfiles never count', () => {
  const ignore = new Map([['r1', new Set(['CHANGELOG.md', 'package.json'])]]);
  const shared = ['CHANGELOG.md', 'package.json', 'pnpm-lock.yaml', 'apps/x/package-lock.json', 'Cargo.lock'];
  const ts = [T(1, 'in_progress'), T(2, 'in_progress')];
  assert.deepEqual(advise(ts[1]!, ts, { 1: shared, 2: shared }, {}, { ignoreByRepo: ignore }), []);
  assert.ok(isIgnoredPath('deep/dir/yarn.lock'));
  assert.equal(isIgnoredPath('src/lock.ts'), false);
});

test('a path is exact: no globs, no directories', () => {
  const ts = [T(1, 'in_progress'), T(2, 'in_progress')];
  assert.deepEqual(advise(ts[1]!, ts, { 1: ['src/'], 2: ['src/a.ts'] }), []);
  assert.deepEqual(advise(ts[1]!, ts, { 1: ['src/*.ts'], 2: ['src/a.ts'] }), []);
});

test('events: newest declaration and push per ticket; pushed paths cover both sides of a rename', () => {
  const ev = [
    { record_id: 'id1', created_at: '2', metadata: { paths: ['new.ts', 'package-lock.json'] } },
    { record_id: 'id1', created_at: '1', metadata: { paths: ['old.ts'] } },
  ];
  assert.deepEqual(declarations(ev).get('id1')?.paths, ['new.ts']);
  assert.equal(pushes([{ record_id: 'id1', created_at: '1' }]).get('id1')?.paths, undefined);
  assert.deepEqual(pushedMetadata('src/old.ts\nsrc/new.ts\n\nsrc/old.ts')?.paths, ['src/old.ts', 'src/new.ts']);
  assert.equal(pushedMetadata(null), undefined);
});

test('a push records its branch and trial merge result; a push from an older crew has neither', () => {
  const p = pushes([
    { record_id: 'id1', created_at: '2', metadata: { paths: ['a'], branch: 'crew-1', trial: { conflicts: [{ branch: 'crew-2', files: ['./src/a.ts'] }, { files: ['x'] }] } } },
    { record_id: 'id2', created_at: '2', metadata: { paths: ['a'], branch: 'crew-2', trial: { conflicts: [] } } },
    { record_id: 'id3', created_at: '2', metadata: { paths: ['a'] } },
  ]);
  assert.equal(p.get('id1')?.branch, 'crew-1');
  assert.deepEqual(p.get('id1')?.trial, [{ branch: 'crew-2', files: ['src/a.ts'] }]);
  assert.deepEqual(p.get('id2')?.trial, []);
  assert.equal(p.get('id3')?.trial, undefined);
  assert.equal(p.get('id3')?.branch, undefined);
});

test('a switch-off repository gets no advice', () => {
  const ts = [T(1, 'in_progress'), T(2, 'in_progress')];
  assert.deepEqual(advise(ts[1]!, ts, { 1: ['a'], 2: ['a'] }, {}, { holdRepos: new Set() }), []);
  assert.equal(advise(ts[1]!, ts, { 1: ['a'], 2: ['a'] }, {}, { holdRepos: new Set(['r1']) }).length, 1);
});

test('the sweep never parks for a file any more; a ticket parked by the old rule is restored', () => {
  const back = planSweep([T(2, 'blocked')], blockerInfoMap([], []), new Set());
  assert.equal(back[0]?.action, 'restore');
  const ts = [T(1, 'in_progress'), T(2, 'accepted')];
  assert.equal(planSweep(ts, blockerInfoMap(ts, []), new Set()).length, 0);
});

test('the digest shows what is recorded, names the route in both forms, and says PROCEED is the only answer', () => {
  assert.match(footprintDigestSection('ws/proj', [{ ticket: 'CREW-7', paths: ['a.ts'] }]), /CREW-7: `a\.ts`/);
  assert.match(footprintDigestSection('ws/proj', []), /none recorded yet/);
  // CREW-4270: both printed forms name the route, so they run as written on any ship
  assert.match(footprintDigestSection('ws/proj', []), /`crew footprint ws\/proj <ticket tag> <path>\.\.\.`/);
  assert.match(footprintDigestSection('ws/proj', []), /`crew footprint ws\/proj <ticket tag>` when/);
  const on = footprintDigestSection('ws/proj', [], true);
  assert.match(on, /always prints `PROCEED`/);
  assert.doesNotMatch(on, /YIELD/);
  assert.match(on, /Do not wait and do not stop/);
  const off = footprintDigestSection('ws/proj', [], false);
  assert.match(off, /footprintHolds/);
  assert.match(off, /no advice/);
  assert.equal(describeFiles(['a', 'b'], 3), '`a`, `b`');
});
