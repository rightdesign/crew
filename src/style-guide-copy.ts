/**
 * A repository's committed copy of its style guide (CREW-4266).
 *
 * A repository opts in with `docs.styleGuideCopy` (or the Repos row's
 * `style_guide_copy_path`). The copy is the document `style-guide.ts` builds,
 * with its images in a folder named after the file. It is for people and for
 * tools outside crew; seats read the state document, never this one.
 *
 * Two halves:
 *  - `fileStyleGuideCopyTickets`: each cycle, a copy on the base branch that is
 *    missing or older than the guide gets one ticket, never a second while one
 *    is open. The ticket is found again by `COPY_TICKET_MARKER`, not its title.
 *  - `writeStyleGuideCopy`: puts a built document into a worktree
 *    (`crew style-guide REPO --write`). It touches only the file and its folder.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, posix } from 'node:path';
import { releaseLockScope, type CreatingLockResult } from './board-lock.ts';
import { reposOf, repoIdForName, rowSettingsFor, type RepoTarget, type Route, type Ship } from './config.ts';
import type { Contract } from './contract.ts';
import { fetchRemote, fileAtRef, remoteBranchExists, remoteConfigured } from './git.ts';
import { loadRepoConfigTolerant, resolveRepoConfig, type EffectiveRepoConfig } from './repo-config.ts';
import { guideStamp, isStale, stampIn, STYLE_GUIDE_FILE, styleGuideFiles, type StyleGuideSource } from './style-guide.ts';
import { Tracker, type Ticket } from './tracker.ts';

/** In the description of every ticket this files; how an open one is recognized. */
export const COPY_TICKET_MARKER = '<!-- crew:style-guide-copy -->';

// ---- the copy -------------------------------------------------------------

/** The folder holding a copy's images: the file's name without its extension. Repo-relative. */
export function copyImageDir(copyPath: string): string {
  const path = posix.normalize(copyPath.replace(/\\/g, '/'));
  const ext = posix.extname(path);
  // With no extension the folder would be the file itself.
  return ext ? path.slice(0, -ext.length) : `${path}-images`;
}

const linkTo = (dir: string): string => encodeURI(posix.basename(dir)).replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/#/g, '%23');

/** Crew writes here, so no step of the way may be a symlink out of the checkout. */
function refuseSymlinks(root: string, relative: string): void {
  let at = root;
  for (const part of relative.split('/')) {
    at = join(at, part);
    let link = false;
    try { link = lstatSync(at).isSymbolicLink(); } catch { return; }
    if (link) throw new Error(`${relative} goes through a symbolic link; not writing there`);
  }
}

/** The image file names a copy links to in its folder. */
function linkedImages(document: string, link: string): string[] {
  const prefix = `](${link}/`;
  return document.split(prefix).slice(1).map((rest) => /^[A-Za-z0-9_-][A-Za-z0-9._-]*(?=\))/.exec(rest)?.[0] ?? '').filter((n) => n !== '');
}

export interface CopyResult {
  /** Repo-relative paths. */
  file: string;
  images: string[];
  /** Images the previous copy linked and this one does not. */
  removed: string[];
}

/**
 * Write the built document in `builtDir` to `copyPath` under the checkout
 * `root`. Only images the previous copy linked are ever removed, so a folder
 * that also holds other files keeps them.
 */
export function writeStyleGuideCopy(o: { builtDir: string; root: string; copyPath: string }): CopyResult {
  const file = posix.normalize(o.copyPath.replace(/\\/g, '/'));
  const dir = copyImageDir(file);
  refuseSymlinks(o.root, file);
  refuseSymlinks(o.root, dir);
  const target = join(o.root, file);
  const folder = join(o.root, dir);
  const link = linkTo(dir);
  const previous = existsSync(target) ? readFileSync(target, 'utf8') : '';

  const names = styleGuideFiles(o.builtDir).slice(1).map((f) => basename(f));
  let document = readFileSync(join(o.builtDir, STYLE_GUIDE_FILE), 'utf8');
  for (const name of names) document = document.replaceAll(`](images/${name})`, `](${link}/${name})`);

  mkdirSync(dirname(target), { recursive: true });
  if (names.length > 0) mkdirSync(folder, { recursive: true });
  for (const name of names) {
    refuseSymlinks(o.root, `${dir}/${name}`);
    writeFileSync(join(folder, name), readFileSync(join(o.builtDir, 'images', name)));
  }
  writeFileSync(target, document);

  const removed = [...new Set(linkedImages(previous, link))].filter((n) => !names.includes(n) && existsSync(join(folder, n)));
  for (const name of removed) rmSync(join(folder, name), { force: true });
  if (existsSync(folder) && readdirSync(folder).length === 0) rmdirSync(folder);
  return { file, images: names.map((n) => `${dir}/${n}`), removed: removed.map((n) => `${dir}/${n}`) };
}

// ---- settings -------------------------------------------------------------

/** A repository's `Repos` row id, by the rule `rowSettingsFor` uses for its settings. */
export function copyRepoId(route: Route, name: string): string | undefined {
  const rows = Object.keys(route.resolved?.repoNames ?? {});
  return repoIdForName(route, name) ?? (rows.length === 1 && reposOf(route).length === 1 ? rows[0] : undefined);
}

/** The effective config of one of the route's repositories, its file read from `dir`. */
export function copyRepoConfig(route: Route, target: RepoTarget, dir: string = target.dir): EffectiveRepoConfig {
  const o = route.repoOverrides[target.name];
  return resolveRepoConfig(loadRepoConfigTolerant(dir), {
    hooks: { ...route.hooks, ...o?.hooks },
    labels: { ...route.labels, ...o?.labels },
    branch: { ...route.branch, ...o?.branch },
    worktrees: { nameOverride: o?.worktreeName },
  }, target.dir, rowSettingsFor(route, target.name));
}

// ---- filing ---------------------------------------------------------------

export function copyTicket(o: { repo: string; path: string; stamp: string }): { title: string; description: string } {
  const folder = copyImageDir(o.path);
  return {
    title: `Refresh the committed style guide copy in ${o.repo}`,
    description: [
      COPY_TICKET_MARKER,
      `The committed style guide copy in \`${o.repo}\` is behind its style guide.`,
      '',
      `- Path: \`${o.path}\` (images in \`${folder}/\`)`,
      ...(o.stamp ? [`- The guide had changed at: ${o.stamp}`] : []),
      '',
      '## What to do',
      '',
      'In this ticket\'s worktree, on its branch, run:',
      '',
      '```sh',
      `crew style-guide ${o.repo} --write`,
      '```',
      '',
      'It writes the current guide, replaces the previous copy and removes images no longer referenced.',
      'Commit what it changed and nothing else, then hand off as for any ticket. A person working this by hand runs the same command.',
      '',
      `Where \`crew\` cannot be run (a sandboxed run), copy the style guide document your brief names to \`${o.path}\`,`,
      `put its images in \`${folder}/\`, point its \`images/\` links there, and delete the images only the old copy linked.`,
      '',
      '## Acceptance',
      '',
      `- \`${o.path}\` holds the current style guide document.`,
      `- The commit touches only \`${o.path}\` and \`${folder}/\`.`,
    ].join('\n'),
  };
}

/** The tracker calls filing makes. */
export interface CopyTracker {
  contract: Contract;
  styleGuideSource(): StyleGuideSource | undefined;
  repoRowsForMap(): Promise<Array<{ id: string }>>;
  unclosedTicketsForRepo(repoId: string, closed: string[]): Promise<Ticket[]>;
  projectIsArchived(projectId: string): Promise<boolean>;
  acquireBoardLock(scope: string, holderLabel: string, ttlMs: number): Promise<CreatingLockResult>;
  fileTicket(fields: Record<string, unknown>, memberId: string): Promise<Ticket>;
}

export interface CopyLog {
  emit(message: string, extra?: { step?: 'sweep' }): unknown;
  warn(message: string, extra?: { step?: 'sweep' }): unknown;
}

/** The release lock's lifetime: a shorter one would let this steal a running release's lock. */
export const COPY_LOCK_TTL_MS = 20 * 60 * 1000;

/** The copy as the repository's main branch holds it, as far as this checkout has fetched. */
function committedCopy(dir: string, cfg: EffectiveRepoConfig, path: string): string | null {
  const { remote, base } = cfg.branch;
  const ref = remoteBranchExists(dir, remote, base) ? `refs/remotes/${remote}/${base}` : `refs/heads/${base}`;
  return fileAtRef(dir, ref, posix.normalize(path.replace(/\\/g, '/')));
}

function behind(dir: string, cfg: EffectiveRepoConfig, path: string, stamp: string): boolean {
  const committed = committedCopy(dir, cfg, path);
  return isStale(committed === null ? null : stampIn(committed), stamp);
}

/** `verified` resolves a blocker but is not released yet, so such a ticket is still open here. */
async function openCopyTicket(tracker: CopyTracker, repoId: string): Promise<Ticket | undefined> {
  const { statuses, columns } = tracker.contract;
  const closed = statuses.resolved.filter((s) => s !== statuses.verified);
  return (await tracker.unclosedTicketsForRepo(repoId, closed))
    .find((t) => String(t[columns.description] ?? '').includes(COPY_TICKET_MARKER));
}

const cell = (v: unknown): string | undefined => {
  const id = Array.isArray(v) ? v[0] : v;
  return typeof id === 'string' && id ? id : undefined;
};

/**
 * File the refresh ticket for each repository on the route whose committed copy
 * is behind. Never throws: one repository that cannot be judged is warned about
 * and the next cycle tries again.
 *
 * The lock is the repository's release lock, the one the release phase holds
 * while it files its failure alerts, so only one ship files.
 */
export async function fileStyleGuideCopyTickets(o: {
  route: Route;
  shipName: string;
  tracker: CopyTracker;
  /** The seat the ticket is filed as. */
  memberId: string;
  log: CopyLog;
  dryRun?: boolean;
}): Promise<string[]> {
  const { route, tracker, log } = o;
  const filed: string[] = [];
  const resolved = route.resolved;
  if (!resolved?.repoStyleGuides) return filed;
  const step = { step: 'sweep' as const };
  let source: StyleGuideSource | undefined;
  let rows: Array<{ id: string }> | undefined;

  for (const target of reposOf(route)) {
    try {
      const repoId = copyRepoId(route, target.name);
      const guideId = repoId ? resolved.repoStyleGuides[repoId] : undefined;
      if (!repoId || !guideId || !existsSync(join(target.dir, '.git'))) continue;
      const cfg = copyRepoConfig(route, target);
      const path = cfg.docs.styleGuideCopy;
      if (!path) continue;
      source ??= tracker.styleGuideSource();
      if (!source) return filed;
      const guide = await source.guide(guideId);
      if (!guide) continue;
      const stamp = guideStamp(guide, tracker.contract);
      if (!behind(target.dir, cfg, path, stamp)) continue;

      const columns = tracker.contract.repos;
      rows ??= await tracker.repoRowsForMap();
      const row = rows.find((r) => r.id === repoId) as Record<string, unknown> | undefined;
      if (!row || row[columns.enabled] === false) continue;
      const projectId = cell(row[columns.project]);
      if (!projectId) {
        log.warn(`${target.name}: the committed style guide copy is behind, but its Repos row names no home project to file on`, step);
        continue;
      }
      if (await tracker.projectIsArchived(projectId)) continue;
      if (await openCopyTicket(tracker, repoId)) continue;

      // A stale fetch looks exactly like a stale copy: ask the remote before filing.
      if (remoteConfigured(target.dir, cfg.branch.remote)) {
        if (!fetchRemote(target.dir, cfg.branch.remote)) {
          log.warn(`${target.name}: could not fetch ${cfg.branch.remote}; not judging the style guide copy this cycle`, step);
          continue;
        }
        if (!behind(target.dir, cfg, path, stamp)) continue;
      }
      if (o.dryRun) {
        log.emit(`would file a ticket: ${target.name}'s committed style guide copy (${path}) is behind`, step);
        continue;
      }

      const scope = releaseLockScope(route.route, target.name);
      const lock = await tracker.acquireBoardLock(scope, `${o.shipName}:${process.pid}`, COPY_LOCK_TTL_MS);
      if (!lock.ok) {
        log.emit(`${target.name}: lock ${scope} is not free; the style guide copy ticket waits for a later cycle`, step);
        continue;
      }
      try {
        // Another ship may have filed between the look above and the lock.
        if (await openCopyTicket(tracker, repoId)) continue;
        const ticket = await tracker.fileTicket({
          ...copyTicket({ repo: target.name, path, stamp }),
          report_type: 'feature',
          severity: 's4',
          reporter_name: 'Crew',
          [tracker.contract.columns.repo]: repoId,
          [tracker.contract.columns.slice]: projectId,
        }, o.memberId);
        const tag = ticket.issue_tag ?? ticket.issue_id ?? ticket.id;
        filed.push(tag);
        log.emit(`${target.name}: the committed style guide copy (${path}) is behind — filed ${tag}`, step);
      } finally {
        await lock.release();
      }
    } catch (e) {
      log.warn(`${target.name}: could not check the committed style guide copy: ${(e as Error).message}`, step);
    }
  }
  return filed;
}

/** One route's turn of the cycle, beside the other sweeps. */
export async function fileCopyTicketsForRoute(route: Route, ship: Ship, log: CopyLog, dryRun = false): Promise<void> {
  const memberId = route.resolved?.seats.qa ?? route.resolved?.seats.dev;
  // No seat to file as, or no repository names a guide: nothing to do, and no tracker to build.
  if (!memberId || !route.resolved?.repoStyleGuides) return;
  try {
    await fileStyleGuideCopyTickets({ route, shipName: ship.name, tracker: new Tracker(route, ship), memberId, log, dryRun });
  } catch (e) {
    log.warn(`could not check committed style guide copies: ${(e as Error).message}`, { step: 'sweep' });
  }
}
