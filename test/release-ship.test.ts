import { test } from 'node:test';
import assert from 'node:assert/strict';
import { releaserFor, nonReleaserNote, sharedReleaseFinding } from '../src/release-ship.ts';
import type { ShipRow } from '../src/tracker.ts';

const NOW = Date.parse('2026-10-06T12:00:00Z');
const ship = (name: string, hoursAgo: number): ShipRow =>
  ({ id: name, name, last_seen: new Date(NOW - hoursAgo * 3_600_000).toISOString() }) as ShipRow;

test('a repo with no release.ship lets every ship release', () => {
  assert.deepEqual(releaserFor({ ship: null, mode: 'local' }, 'Studio'), { releases: true, releaser: null });
});

test('only the named ship releases a local or integrate repo; others are told who does', () => {
  assert.equal(releaserFor({ ship: 'Mini', mode: 'local' }, 'Mini').releases, true);
  const other = releaserFor({ ship: 'Mini', mode: 'integrate' }, 'Studio');
  assert.equal(other.releases, false);
  assert.equal(nonReleaserNote('crew', other.releaser as string), 'release for crew runs on Mini');
});

test('CI-mode repos keep multi-ship releasing even if a ship is named', () => {
  assert.equal(releaserFor({ ship: 'Mini', mode: 'ci_auto' }, 'Studio').releases, true);
});

test('doctor NOTEs, not warns, a local repo with no releaser when several ships were seen in the last day', () => {
  const ships = [ship('Mini', 1), ship('Studio', 5), ship('Old', 72)];
  const w = sharedReleaseFinding('crew', { ship: null, mode: 'local' }, ships, 'present', NOW);
  assert.equal(w?.severity, 'NOTE');
  assert.match(w?.text ?? '', /crew: any of 2 ships \(Mini, Studio\) may release it/);
  assert.match(w?.text ?? '', /fast-forward-only/);
  assert.equal(sharedReleaseFinding('crew', { ship: null, mode: 'integrate' }, ships, 'unknown', NOW)?.severity, 'NOTE');
});

test('a board with no Locks table is the one shared-release case that still warns, and says why', () => {
  const w = sharedReleaseFinding('crew', { ship: null, mode: 'local' }, [ship('A', 1), ship('B', 1)], 'absent', NOW);
  assert.equal(w?.severity, 'WARNING');
  assert.match(w?.text ?? '', /no Locks table/);
});

test('nothing is said with one live ship, a named releaser, or a CI-mode repo', () => {
  assert.equal(sharedReleaseFinding('crew', { ship: null, mode: 'local' }, [ship('Mini', 1), ship('Old', 72)], 'absent', NOW), null);
  assert.equal(sharedReleaseFinding('crew', { ship: 'Mini', mode: 'local' }, [ship('A', 1), ship('B', 1)], 'absent', NOW), null);
  assert.equal(sharedReleaseFinding('crew', { ship: null, mode: 'ci_auto' }, [ship('A', 1), ship('B', 1)], 'absent', NOW), null);
});
