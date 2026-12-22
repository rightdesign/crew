import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attentionProblems, finishProblem, noProjectsFinding, unworkedProjectFindings } from '../src/doctor-problems.ts';
import { unplaceableItem } from '../src/failure-fault.ts';
import { repoUnservableItem } from '../src/repo-refresh.ts';
import { normalizeItem, type ShipAttentionItem } from '../src/ship-attention.ts';

const NOW = '2026-12-21T00:00:00.000Z';

/** As `crew status --json` (the normalized item) and `crew doctor --json` (the finished problem) show it. */
function surfaces(item: ShipAttentionItem) {
  return [normalizeItem(item), finishProblem(attentionProblems([item], [])[0]!)]
    .map((s) => JSON.parse(JSON.stringify(s)) as { about?: string; tickets?: string[] });
}

test('tickets_unplaceable is about the board when the only cause is ticket data', () => {
  for (const s of surfaces(unplaceableItem('w/p', { noRepo: ['CREW-1', 'CREW-2'], unknownRepo: [], notServed: [] }, NOW)!)) {
    assert.equal(s.about, 'board');
    assert.deepEqual(s.tickets, ['CREW-1', 'CREW-2']);
  }
});

test('tickets_unplaceable stays about the ship when any cause is not ticket data, and still names the tickets', () => {
  for (const t of [
    { noRepo: [], unknownRepo: ['CREW-3'], notServed: [] },
    { noRepo: [], unknownRepo: [], notServed: ['CREW-3'] },
    { noRepo: ['CREW-1'], unknownRepo: [], notServed: ['CREW-3'] },
  ]) {
    for (const s of surfaces(unplaceableItem('w/p', t, NOW)!)) {
      assert.equal(s.about, undefined);
      assert.deepEqual(s.tickets, [...t.noRepo, ...t.unknownRepo, ...t.notServed]);
    }
  }
});

test('repo_unservable is about the board and names its ticket', () => {
  for (const s of surfaces(repoUnservableItem('w/p', 'ISSUE-5', 'app', NOW, 'TABL-5'))) {
    assert.equal(s.about, 'board');
    assert.deepEqual(s.tickets, ['TABL-5']);
  }
});

test('project_unworked is about the board and names the open tickets of that project', () => {
  const [p] = unworkedProjectFindings({
    route: 'w/p',
    projects: [{ id: 'pa', name: 'A', mode: 'automatic' }],
    seats: [{ projects: new Set(['pb']) }],
    tickets: [
      { project_id: 'pa', status: 'accepted', issue_id: 'ISSUE-1', issue_tag: 'A-1' },
      { project_id: 'pa', status: 'accepted', issue_id: 'ISSUE-2' },
      { project_id: 'pa', status: 'new', issue_id: 'ISSUE-3' },
      { project_id: 'pb', status: 'accepted', issue_id: 'ISSUE-4' },
    ],
    actionableStatuses: ['accepted'],
  });
  const s = finishProblem(p!);
  assert.equal(s.about, 'board');
  assert.deepEqual(s.tickets, ['A-1', 'ISSUE-2']);
});

test('no_projects is about the board and has no tickets', () => {
  const s = finishProblem(noProjectsFinding('w/p', 0)!);
  assert.equal(s.about, 'board');
  assert.equal(s.tickets, undefined);
});
