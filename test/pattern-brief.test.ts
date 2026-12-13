import { test } from 'node:test';
import assert from 'node:assert/strict';
import { patternBriefSection, briefPatternFor, type PatternSource } from '../src/pattern-brief.ts';
import { ownRunBanner } from '../src/poll.ts';
import { DEFAULT_CONTRACT as C } from '../src/contract.ts';
import type { Ticket } from '../src/tracker.ts';

const SNAP = JSON.stringify({
  name: 'Add a vendor', version: 3, background: 'Follow the existing vendors as the model.',
  inputs: [{ key: 'vendor_name', question: 'Which vendor?', answer: 'Acme' }, { key: 'url', answer: '' }],
  steps: [
    { id: 's2', position: 2, title: 'Wire the adapter', repo: 'adapters', instructions: 'STEP TWO TEXT', waitsOn: ['s1'] },
    { id: 's1', position: 1, title: 'Add the schema', repo: 'tablation', instructions: 'STEP ONE TEXT' },
  ],
});
const ticket = (o: Record<string, unknown> = {}): Ticket => ({ id: 't', issue_id: 'ISSUE-1', epic_id: 'e1', pattern_step_id: 's2', ...o }) as unknown as Ticket;
const epic = (snap: unknown) => ({ id: 'e1', epic_id: 'EPIC-9', label: 'EPIC-9 — Acme', pattern_snapshot: snap }) as never;
const section = (read: Parameters<typeof patternBriefSection>[0]['read'], t = ticket()) => patternBriefSection({ ticket: t, read, contract: C });

test('the snapshot, the whole step order with this ticket marked, and only this step\'s instructions', () => {
  const s = section({ epic: epic(SNAP) })!;
  assert.match(s, /Pattern for EPIC-9 — Acme/);
  assert.match(s, /"Add a vendor" \(version 3\)/);
  assert.match(s, /Follow the existing vendors/);
  assert.match(s, /`vendor_name` \(Which vendor\?\): Acme/);
  assert.match(s, /`url`: \(not answered\)/);
  assert.match(s, /1\. Add the schema \(tablation\)\n\*\*→ 2\. Wire the adapter \(adapters\), waits on step 1 ← this ticket\*\*/);
  assert.match(s, /STEP TWO TEXT/);
  assert.doesNotMatch(s, /STEP ONE TEXT/);
  assert.match(s, /the ticket and its comments win/);
  assert.match(s, /not the live pattern/);
});

test('no epic, no snapshot or no table: nothing', () => {
  assert.equal(section({ epic: epic(SNAP) }, ticket({ epic_id: null })), null);
  assert.equal(section({ epic: epic('  ') }), null);
  assert.equal(section({ epic: epic(null) }), null);
  assert.equal(section({ epic: undefined }), null);
});

test('a ticket whose step is missing from the snapshot, or names none, gets the order unmarked', () => {
  assert.match(section({ epic: epic(SNAP) }, ticket({ pattern_step_id: 'gone' }))!, /not in the snapshot, so none is marked/);
  const s = section({ epic: epic(SNAP) }, ticket({ pattern_step_id: null }))!;
  assert.match(s, /does not name its step/);
  assert.doesNotMatch(s, /STEP TWO TEXT/);
});

test('a snapshot that is not JSON is shown as written', () => {
  const s = section({ epic: epic('Plain text plan') })!;
  assert.match(s, /Plain text plan/);
  assert.match(s, /as written/);
});

test('a refused or failed read is named for a ticket that carries a step, and silent otherwise', () => {
  assert.match(section({ forbidden: true })!, /not allowed to read the Epics table/);
  assert.match(section({ failed: 'boom' })!, /Reading the epic failed this run \(boom\)/);
  assert.equal(section({ forbidden: true }, ticket({ pattern_step_id: null })), null);
});

test('briefPatternFor classifies a 403 and never throws', async () => {
  const src = (e: unknown): PatternSource => ({ epicRowStrict: async () => { throw e; } });
  assert.match((await briefPatternFor(src(Object.assign(new Error('No access'), { status: 403 })), ticket(), C))!, /not allowed/);
  assert.match((await briefPatternFor(src(new Error('timeout\nmore')), ticket(), C))!, /failed this run \(timeout\)/);
  assert.match((await briefPatternFor({ epicRowStrict: async () => epic(SNAP) }, ticket(), C))!, /STEP TWO TEXT/);
});

test('the banner appends the section after the Map section, and is unchanged without one', () => {
  const own = (patternBrief?: string | null, mapBrief?: string | null) => ({ ticket: { id: 't', issue_id: 'ISSUE-1', description: 'x' }, inFlight: () => false, patternBrief, mapBrief });
  assert.equal(ownRunBanner(own(null)), ownRunBanner(own()));
  const b = ownRunBanner(own('PATTERN', 'MAP'));
  assert.ok(b.indexOf('MAP') < b.indexOf('PATTERN'));
});
