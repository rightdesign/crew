/**
 * The impure half of footprints (CREW-3387): reading the `footprint_declared`
 * and `pushed` events from the log and each served repo's changelog and version
 * files (which never count). `footprint.ts` decides; this only gathers.
 */

import type { Route } from './config.ts';
import { reposOf, rowSettingsFor } from './config.ts';
import { gitOk, trialMergeConflicts } from './git.ts';
import { loadRepoConfigTolerant, resolveRepoConfig } from './repo-config.ts';
import type { Ticket, Tracker } from './tracker.ts';
import {
  FOOTPRINT_DECLARED_EVENT, declarations, normalizePath, pushedMetadata, pushes,
  type Declaration, type PushInfo, type TrialConflict,
} from './footprint.ts';

export interface FootprintEvents { declared: Map<string, Declaration>; pushed: Map<string, PushInfo> }

export async function readFootprintEvents(tracker: Pick<Tracker, 'events'>): Promise<FootprintEvents> {
  return {
    declared: declarations(await tracker.events(FOOTPRINT_DECLARED_EVENT)),
    pushed: pushes(await tracker.events('pushed')),
  };
}

interface RepoFootprintSettings { ignore: ReadonlySet<string>; holds: boolean }

/** Per repo_id: the paths the release phase rewrites (changelog, version files) and whether the contract turns holds on. */
function settingsByRepo(route: Route): Map<string, RepoFootprintSettings> {
  const out = new Map<string, RepoFootprintSettings>();
  const names = route.resolved?.repoNames ?? {};
  for (const target of reposOf(route)) {
    let settings: RepoFootprintSettings;
    try {
      const cfg = resolveRepoConfig(loadRepoConfigTolerant(target.dir), undefined, target.dir, rowSettingsFor(route, target.name));
      settings = {
        ignore: new Set([...cfg.release.versionFiles, ...(cfg.release.changelog ? [cfg.release.changelog] : [])].map(normalizePath)),
        holds: cfg.release.footprintHolds === true,
      };
    } catch {
      continue; // an unreadable config only means the lockfile rule alone applies this cycle, and no hold (the default)
    }
    // A route with one unnamed repo has no id map; its tickets carry no repo_id either.
    const ids = Object.entries(names).filter(([, n]) => n === target.name).map(([id]) => id);
    for (const id of ids.length ? ids : ['']) out.set(id, settings);
  }
  return out;
}

/** repo_id -> the paths the release phase rewrites in that repo (changelog, version files). */
export function ignoreByRepo(route: Route): Map<string, ReadonlySet<string>> {
  return new Map([...settingsByRepo(route)].map(([id, s]) => [id, s.ignore]));
}

/** repo_ids whose contract sets `release.footprintHolds` (CREW-4966). A repo with no readable contract is not in it. */
export function holdRepos(route: Route): Set<string> {
  return new Set([...settingsByRepo(route)].filter(([, s]) => s.holds).map(([id]) => id));
}

/** How many other remote branches one push is trial-merged against, newest first. */
export const MAX_TRIAL_BRANCHES = 40;

/**
 * The trial merge at push (CREW-4967): `sha` merged, in memory, against every
 * other unmerged branch on `<remote>` (newest first, capped), recording the
 * ones it conflicts with and the files. Which of those branches belong to an
 * active ticket of the repository is decided later from the board, so this
 * needs no ticket list. Undefined when no branch could be tried (no remote
 * branches readable, or `merge-tree --write-tree` unavailable), which leaves
 * the event as an older crew would have written it: no overlap is ever
 * invented from a missing result.
 */
export function trialMergeAtPush(dir: string, remote: string, base: string, sha: string, self?: string): { conflicts: TrialConflict[] } | undefined {
  const listed = gitOk(dir, ['for-each-ref', '--no-merged', `${remote}/${base}`, '--sort=-committerdate', '--format=%(refname:short)', `refs/remotes/${remote}/`]);
  if (listed === null) return undefined;
  const skip = new Set([`${remote}/${base}`, `${remote}/HEAD`, ...(self ? [`${remote}/${self}`] : [])]);
  const refs = listed.split('\n').map((r) => r.trim()).filter((r) => r && !skip.has(r)).slice(0, MAX_TRIAL_BRANCHES);
  const conflicts: TrialConflict[] = [];
  let tried = 0;
  for (const ref of refs) {
    const files = trialMergeConflicts(dir, sha, ref);
    if (files === null) continue;
    tried++;
    if (files.length) conflicts.push({ branch: ref.slice(remote.length + 1), files: files.map(normalizePath) });
  }
  return refs.length > 0 && tried === 0 ? undefined : { conflicts };
}

/**
 * The metadata for a `pushed` event: the paths `sha` changes against
 * `<remote>/<base>` in `dir`, the branch, and (when `trial`) the trial merge
 * result against the other branches. `trial` is false for a repository that
 * has not turned overlap handling on, so its events stay as before.
 */
export function pushedEventExtra(
  dir: string, remote: string, base: string, sha: string, branch?: string, trial = false,
): { paths?: string[]; branch?: string; trial?: { conflicts: TrialConflict[] } } | undefined {
  const paths = pushedMetadata(gitOk(dir, ['diff', '--no-renames', '--name-only', `${remote}/${base}...${sha}`]));
  const result = trial ? trialMergeAtPush(dir, remote, base, sha, branch) : undefined;
  if (!paths && !branch) return undefined;
  return { ...(paths ?? {}), ...(branch ? { branch } : {}), ...(result ? { trial: result } : {}) };
}
