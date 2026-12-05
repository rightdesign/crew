/**
 * Which app settings a repository's own file overrides, recorded on its
 * `Repos` row (CREW-4265) so the Issues app can mark those fields. See
 * docs/REPO_SPEC.md "Where the file differs from the app".
 *
 * Every ship working a repository writes this cell, so it is judged against
 * the file as committed on the base branch: never the working directory or a
 * ticket's worktree. A ship fetches that branch first, so one that is behind
 * does not write an old answer back over a newer one.
 */
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { reposOf, type Route } from './config.ts';
import { acquireCheckoutLock, fileAtRef, git, gitOk, remoteConfigured } from './git.ts';
import { parseRepoConfig, REPO_CONFIG_FILENAMES, RepoConfigError, resolveRepoConfig, type RepoConfig } from './repo-config.ts';
import { REPO_ROW_SETTINGS, repoRowCells } from './repo-row-settings.ts';
import { copyRepoConfig, copyRepoId } from './style-guide-copy.ts';
import type { Contract } from './contract.ts';

/** A remote that has stopped answering must not hold up the cycle. */
const FETCH_TIMEOUT_MS = 30_000;
const LOCK_WAIT_MS = 5_000;

/** The tracker calls recording makes. */
export interface OverriddenTracker {
  contract: Contract;
  updateRecord(modelId: string, id: string, fields: Record<string, unknown>): Promise<void>;
}

export interface OverriddenLog {
  emit(message: string, extra?: { step?: 'sweep' }): unknown;
  warn(message: string, extra?: { step?: 'sweep' }): unknown;
}

/** One name per line, blank lines and order aside. */
const lines = (v: unknown): string => String(v ?? '').split('\n').map((l) => l.trim()).filter((l) => l !== '').sort().join('\n');

/** Only the base branch, so the cost stays small and no ticket branch moves. */
function fetchBase(dir: string, remote: string, base: string): boolean {
  try {
    const unlock = acquireCheckoutLock(dir, LOCK_WAIT_MS);
    try { git(dir, ['fetch', '--quiet', remote, base], FETCH_TIMEOUT_MS); } finally { unlock(); }
    return true;
  } catch {
    return false;
  }
}

/** The repository's file as `ref` holds it; null when it has none there. */
function contractAtRef(dir: string, ref: string): RepoConfig | null {
  for (const name of REPO_CONFIG_FILENAMES) {
    const text = fileAtRef(dir, ref, name);
    if (text !== null) return parseRepoConfig(text, `${dir}:${ref}:${name}`);
  }
  return null;
}

/**
 * For each repository this ship has a checkout of, bring the row's cell in
 * line with the settings its file overrides, writing only when the set has
 * changed. `rows` are this cycle's `Repos` rows. Never throws: a repository
 * that cannot be judged or written is left for a later cycle.
 */
export async function recordOverriddenSettings(o: {
  route: Route;
  tracker: OverriddenTracker;
  rows: Array<{ id: string }> | undefined;
  log: OverriddenLog;
  dryRun?: boolean;
}): Promise<void> {
  const model = o.route.resolved?.reposModelId;
  if (!model || !o.rows) return;
  const columns = o.tracker.contract.repos;
  const column = columns.settingsOverridden;
  const step = { step: 'sweep' as const };

  for (const target of reposOf(o.route)) {
    try {
      const repoId = copyRepoId(o.route, target.name);
      const row = o.rows.find((r) => r.id === repoId) as Record<string, unknown> | undefined;
      // A table without the column returns rows without the key.
      if (!repoId || !row || !(column in row) || !existsSync(join(target.dir, '.git'))) continue;
      const cells = repoRowCells(row, columns);
      const recorded = lines(row[column]);
      // With nothing set in the app and nothing recorded, no file can change the answer.
      if (!cells && recorded === '') continue;

      const { remote, base } = copyRepoConfig(o.route, target).branch;
      const hasRemote = remoteConfigured(target.dir, remote);
      // A dry run reads what is already fetched.
      if (hasRemote && !o.dryRun && !fetchBase(target.dir, remote, base)) {
        o.log.warn(`${target.name}: could not fetch ${remote}; its overridden settings are not judged this cycle`, step);
        continue;
      }
      const ref = hasRemote ? `refs/remotes/${remote}/${base}` : `refs/heads/${base}`;
      if (gitOk(target.dir, ['rev-parse', '-q', '--verify', `${ref}^{commit}`]) === null) continue;

      const config = resolveRepoConfig(contractAtRef(target.dir, ref), undefined, resolve(target.dir), cells);
      const overridden = lines((config.rowDifferences ?? [])
        .flatMap((d) => REPO_ROW_SETTINGS.filter((s) => s.setting === d.setting).map((s) => columns[s.key]))
        .join('\n'));
      if (overridden === recorded) continue;

      const what = overridden === '' ? 'no overridden settings' : `overridden settings ${overridden.split('\n').join(', ')}`;
      if (o.dryRun) {
        o.log.emit(`would record ${what} on ${target.name}'s Repos row`, step);
        continue;
      }
      await o.tracker.updateRecord(model, repoId, { [column]: overridden === '' ? null : overridden });
      o.log.emit(`${target.name}: recorded ${what} on its Repos row`, step);
    } catch (e) {
      // A file crew refuses is already reported as such; the cell waits for one it can read.
      if (e instanceof RepoConfigError) continue;
      o.log.warn(`${target.name}: could not record its overridden settings: ${(e as Error).message}`, step);
    }
  }
}
