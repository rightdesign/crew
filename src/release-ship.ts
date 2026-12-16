/**
 * Which ship releases a repo (CREW-1384).
 *
 * Every ship runs the release phase for every repo it serves, and with no
 * `release.ship` that is the supported setup, not a fault (CREW-4899). For a
 * repo released locally (`local`/`integrate`, no CI), N ships are held apart by:
 *
 * - the board lock: one row per `route/repo`, claimed by compare-and-swap,
 *   renewed while the release runs and re-checked (`stillHeld`) before the
 *   push and again before the deploy. `crew deploy` takes the same lock;
 * - the base-branch push: plain `git push` of the release branch, so a ship
 *   that lost the lock anyway is rejected as non-fast-forward with nothing
 *   deployed, and cannot land a second version commit. The release tag is
 *   pushed after the deploy, and an existing tag is never recreated;
 * - the failing ship stepping back (CREW-4447 stand-down), and the red-gate
 *   comment being deduplicated against the board per ticket and head, so
 *   per-ship failure counts only delay it.
 *
 * Known residue: a lock lost while the deploy hook is already running (a ship
 * asleep past the 20 minute TTL) is not interrupted. A repo can name its
 * releaser in `.crew.yaml` (`release.ship: <Ships row name>`); every other ship
 * skips the phase for that repo and says so. CI-mode repos ignore the setting.
 */

import type { RepoConfig } from './repo-config.ts';
import type { ShipRow } from './tracker.ts';

export interface Releaser { releases: boolean; releaser: string | null }

const DAY_MS = 24 * 60 * 60 * 1000;

/** Whether `shipName` runs the release phase for a repo with this release config. */
export function releaserFor(release: Pick<RepoConfig['release'], 'ship' | 'mode'>, shipName: string): Releaser {
  const named = release.ship;
  if (!named || (release.mode !== 'local' && release.mode !== 'integrate')) return { releases: true, releaser: named ?? null };
  return { releases: named.trim() === shipName.trim(), releaser: named };
}

/** The one line a non-releasing ship reports, once per cycle, in place of a release. */
export function nonReleaserNote(repo: string, releaser: string): string {
  return `release for ${repo} runs on ${releaser}`;
}

/** What `crew doctor` says about a locally-released repo that names no releaser. */
export interface SharedReleaseFinding { severity: 'WARNING' | 'NOTE'; text: string }

/**
 * `crew doctor`'s line for a locally-released repo that names no releaser
 * while more than one ship has been seen in the last day (CREW-4899). With
 * exactly one ship there is nothing to share, so it stays silent.
 *
 * Several ships releasing one repo is a supported setup, so the usual finding
 * is a NOTE saying what it means. The one case that is a fault is a board with
 * no Locks table (`locks: 'absent'`): `acquireBoardLock` then runs with
 * exclusion OFF, and two ships can deploy the same target at once. The
 * fast-forward-only push still stops a second version commit, but nothing
 * stops a second deploy, so that case stays a WARNING and names the gap.
 */
export function sharedReleaseFinding(
  repo: string, release: Pick<RepoConfig['release'], 'ship' | 'mode'>, ships: ShipRow[],
  locks: 'present' | 'absent' | 'unknown' = 'unknown', now = Date.now(),
): SharedReleaseFinding | null {
  if (release.ship || (release.mode !== 'local' && release.mode !== 'integrate')) return null;
  const live = ships.filter((s) => s.last_seen && now - Date.parse(s.last_seen) <= DAY_MS);
  if (live.length < 2) return null;
  const names = live.map((s) => s.name ?? '?').join(', ');
  if (locks === 'absent') {
    return {
      severity: 'WARNING',
      text: `${repo}: release.mode "${release.mode}" with no release.ship, ${live.length} ships seen in the last day (${names}), ` +
        'and this board has no Locks table, so nothing keeps their releases (and deploys) apart. ' +
        'Add the Locks table to the board, or set release.ship in .crew.yaml.',
    };
  }
  return {
    severity: 'NOTE',
    text: `${repo}: any of ${live.length} ships (${names}) may release it. One board lock per repository lets one release at a time run, ` +
      'and the base-branch push is fast-forward-only, so a ship that loses the race ships nothing. ' +
      'Set release.ship in .crew.yaml only if the repository must release from one machine (a signing key, a deploy credential).',
  };
}
