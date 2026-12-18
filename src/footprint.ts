/**
 * Footprints (CREW-3387, reworked by CREW-4967): every ticket in flight carries
 * the set of repo-relative files it is expected to change or has changed. A
 * footprint no longer holds anything. It is ADVICE to a starting agent: which
 * active tickets touch the files it declared, so it can read their diffs and
 * write around them. What holds a ticket is a real merge conflict, found by a
 * trial merge when it pushes (`overlap.ts`).
 *
 * Why not hold a start for a shared file (the rule before CREW-4967): two
 * changes to one file usually merge cleanly, so the rule paid a certain cost (a
 * ticket that did not start) to avoid an uncertain one (a rebase), and a
 * `verified`, unmerged ticket could keep another from starting for days with
 * nobody asked. The starting side is also only a guess at the files.
 *
 * Where a footprint comes from:
 *  - predicted: the dev lane lists the files it expects to change before it
 *    cuts a worktree and records them once as a `footprint_declared` event;
 *  - actual: every `pushed` event carries the paths its branch changes against
 *    the base (`metadata.paths`, both sides of a rename), the branch, and the
 *    trial merge result (`metadata.trial`, see `overlap.ts`).
 *
 * While a ticket is `in_progress` its footprint is the declared paths plus the
 * paths of its newest push; from `fixed` on it is the paths of its newest push
 * only, since the work is then known. The changelog, the version files and
 * package manager lockfiles never count: the release phase rewrites them.
 *
 * Everything here is PURE. The inputs are the board and the event log, so every
 * ship reaches the same answer. A ticket with no declaration, an empty one, or
 * from a ship on an older crew simply runs. `release.footprintHolds` (CREW-4966)
 * is the repository's one switch: off, no advice is given and nothing is held
 * or asked for an overlap.
 */

import type { Ticket } from './tracker.ts';
import { displayKey } from './tracker.ts';

/** The event type a dev lane writes once, listing the files a ticket's work will touch. */
export const FOOTPRINT_DECLARED_EVENT = 'footprint_declared';

/** Basenames of package manager lockfiles, at any depth. */
const LOCKFILES = new Set([
  'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb',
  'Cargo.lock', 'Gemfile.lock', 'poetry.lock', 'Pipfile.lock', 'composer.lock', 'go.sum', 'uv.lock',
  'pdm.lock', 'Podfile.lock', 'Package.resolved',
]);

export interface Declaration { paths: string[]; at: string }
/** One branch a trial merge conflicted with, and the files it conflicted in. */
export interface TrialConflict { branch: string; files: string[] }

export interface PushInfo {
  at: string;
  /** Absent on a push written by a crew that did not record paths. */
  paths?: string[];
  /** The pushed branch name (CREW-4967); absent on a push from an older crew. */
  branch?: string;
  /**
   * The trial merge result (CREW-4967): the branches this push conflicts with.
   * Absent when the trial did not run (an older crew, a git without
   * `merge-tree --write-tree`, a repository that has not opted in), which
   * reads as "no overlap known", never as "no conflict".
   */
  trial?: TrialConflict[];
}

export const normalizePath = (p: string): string => p.trim().replace(/\\/g, '/').replace(/^\.\//, '');

/** Whether `path` never counts: lockfiles, plus `extra` (the repo's changelog and version files). */
export function isIgnoredPath(path: string, extra: ReadonlySet<string> = new Set()): boolean {
  const p = normalizePath(path);
  return extra.has(p) || LOCKFILES.has(p.slice(p.lastIndexOf('/') + 1));
}

/** The paths of `raw` that count: normalized, unique, without ignored ones. */
export function countedPaths(raw: unknown, extra?: ReadonlySet<string>): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[\n,]/) : [];
  return [...new Set(list.map((p) => normalizePath(String(p))).filter((p) => p && !isIgnoredPath(p, extra)))];
}

const stamp = (e: { occurred_at?: string | null; created_at?: string | null }): string => e.occurred_at ?? e.created_at ?? '';

type EventLike = { record_id: string; occurred_at?: string | null; created_at?: string | null; metadata?: Record<string, unknown> | null };

/** The newest `footprint_declared` event per ticket (`events()` returns newest first). */
export function declarations(events: EventLike[]): Map<string, Declaration> {
  const out = new Map<string, Declaration>();
  for (const e of events) {
    if (out.has(e.record_id)) continue;
    out.set(e.record_id, { paths: countedPaths(e.metadata?.paths), at: stamp(e) });
  }
  return out;
}

/** `metadata.trial` as `{ conflicts: [{ branch, files }] }`, or undefined when absent or malformed. */
function parseTrial(raw: unknown): TrialConflict[] | undefined {
  const list = (raw as { conflicts?: unknown } | null | undefined)?.conflicts;
  if (!Array.isArray(list)) return undefined;
  return list.flatMap((c: unknown) => {
    const o = c as { branch?: unknown; files?: unknown } | null;
    if (!o || typeof o.branch !== 'string' || !o.branch) return [];
    return [{ branch: o.branch, files: Array.isArray(o.files) ? o.files.map((f) => normalizePath(String(f))).filter(Boolean) : [] }];
  });
}

/** The newest `pushed` event per ticket, with the paths it recorded when it recorded any. */
export function pushes(events: EventLike[]): Map<string, PushInfo> {
  const out = new Map<string, PushInfo>();
  for (const e of events) {
    if (out.has(e.record_id)) continue;
    const raw = e.metadata?.paths;
    const branch = e.metadata?.branch;
    const trial = parseTrial(e.metadata?.trial);
    out.set(e.record_id, {
      at: stamp(e),
      ...(Array.isArray(raw) ? { paths: raw.map((p) => normalizePath(String(p))).filter(Boolean) } : {}),
      ...(typeof branch === 'string' && branch ? { branch } : {}),
      ...(trial ? { trial } : {}),
    });
  }
  return out;
}

/** In flight and holding its files: claimed, handed off, in QA, or verified and not yet merged. */
export function isActive(t: Ticket): boolean {
  const s = String(t.status);
  return s === 'in_progress' || s === 'fixed' || s === 'qa' || (s === 'verified' && !t.merged_at);
}

const isWaiting = (t: Ticket): boolean => t.status === 'accepted' || t.status === 'blocked';

/** The footprint in force for a ticket (see the file header). */
export function footprintOf(
  t: Ticket, declared: Map<string, Declaration>, pushed: Map<string, PushInfo>, extra?: ReadonlySet<string>,
): string[] {
  const actual = countedPaths(pushed.get(t.id)?.paths, extra);
  if (t.status === 'in_progress') return [...new Set([...countedPaths(declared.get(t.id)?.paths, extra), ...actual])];
  if (isWaiting(t)) return countedPaths(declared.get(t.id)?.paths, extra);
  return actual;
}

export interface FootprintInput {
  tickets: Ticket[];
  declared: Map<string, Declaration>;
  pushed: Map<string, PushInfo>;
  /** repo_id -> exact paths that never count (its changelog and version files). */
  ignoreByRepo?: Map<string, ReadonlySet<string>>;
  /**
   * repo_ids whose contract turns overlap handling on (`release.footprintHolds`).
   * Undefined means every repo (the pure function's own default, kept for its
   * tests); the crew always passes it, so a repo not in it is never advised.
   */
  holdRepos?: ReadonlySet<string>;
}

const repoOf = (t: Ticket): string => t.repo_id ?? '';

/** An active ticket whose files meet the declared ones. */
export interface FootprintAdvice {
  ticket: string;
  status: string;
  /** Its pushed branch, when it has pushed. */
  branch?: string;
  /** The shared files, sorted. */
  files: string[];
  /** True when the files come from a push; false when they are only what it declared. */
  pushed: boolean;
}

/**
 * The advice for a starting agent (CREW-4967): the active tickets of its repo
 * whose footprint shares a file with `self`'s, with the shared files. Never a
 * reason to wait: a shared file is weak evidence of a conflict, and the lane
 * can read the other diff and write around it.
 */
export function footprintAdvice(self: Ticket, input: FootprintInput): FootprintAdvice[] {
  if (input.holdRepos && !input.holdRepos.has(repoOf(self))) return [];
  const extra = input.ignoreByRepo?.get(repoOf(self));
  const mine = new Set(footprintOf(self, input.declared, input.pushed, extra));
  if (mine.size === 0) return [];
  return input.tickets
    .filter((o) => o.id !== self.id && repoOf(o) === repoOf(self) && isActive(o))
    .flatMap((o) => {
      const files = footprintOf(o, input.declared, input.pushed, extra).filter((f) => mine.has(f)).sort();
      if (files.length === 0) return [];
      const p = input.pushed.get(o.id);
      return [{ ticket: displayKey(o), status: String(o.status), ...(p?.branch ? { branch: p.branch } : {}), files, pushed: !!p?.paths }];
    });
}

/** "a.ts, b.ts, c.ts and 4 more" — a few files, then a count. */
export function describeFiles(files: string[], shown = 3): string {
  const head = files.slice(0, shown).map((f) => `\`${f}\``).join(', ');
  return files.length > shown ? `${head} and ${files.length - shown} more` : head;
}

/**
 * The dev lane's declaration step, appended to its queue digest. `recorded`
 * lists the footprints already on the open tickets, so a resumed run does not
 * declare again.
 */
export function footprintDigestSection(route: string, recorded: { ticket: string; paths: string[] }[], holding = true): string {
  const lines = recorded.length
    ? recorded.map((r) => `- ${r.ticket}: ${r.paths.length ? describeFiles(r.paths, 8) : 'none'}`).join('\n')
    : '- none recorded yet';
  const intro = holding
    ? 'Declaring the files you expect to change lets the crew tell you which active tickets touch them.'
    : 'No repository on this route has overlap handling on (`release.footprintHolds` is off), so the answer is `PROCEED` with no advice; the footprint is recorded for the status display.';
  return `### Footprint — declare before you build

${intro} When you pick up a ticket that has **no branch or worktree yet**, before you cut a worktree or change anything:

1. Read the ticket and the code and list the repo-relative files you expect to change, including files you expect to create. A guess is fine; an empty list is allowed when you cannot tell.
2. Run \`crew footprint ${route} <ticket tag> <path>...\` (just \`crew footprint ${route} <ticket tag>\` when a footprint is already recorded below), with the tag as the digest shows it. It records the list once, then checks it against the active work.
3. It always prints \`PROCEED\`: a ticket is never held at its start for a shared file. When it also prints \`ADVICE\` lines, another active ticket touches the same files. Read what that ticket changes (its pushed branch, or the files it declared) and write around it, so the two merge cleanly. Do not wait and do not stop. If the command fails or is not available, go on: a ticket with no footprint simply runs.

Footprints already recorded:

${lines}
`;
}

/** Upper bound on the paths one `pushed` event records, so a huge branch cannot bloat the log. */
export const MAX_PUSHED_PATHS = 2000;

/**
 * The extra metadata a `pushed` event carries: the paths the branch changes
 * against the base, both sides of a rename. `undefined` when they could not be
 * read, which leaves the event as an older crew would have written it.
 */
export function pushedMetadata(diffNameOnly: string | null): { paths: string[] } | undefined {
  if (diffNameOnly === null) return undefined;
  return { paths: [...new Set(diffNameOnly.split('\n').map(normalizePath).filter(Boolean))].slice(0, MAX_PUSHED_PATHS) };
}

/**
 * What `crew footprint` prints: one verdict line the lane acts on (always
 * `PROCEED`, CREW-4967), then one `ADVICE` line per active ticket that touches
 * the same files.
 */
export function footprintVerdictText(ticket: string, advice: FootprintAdvice[]): string {
  const lines = [`PROCEED ${ticket}: ${advice.length ? 'start now; other active tickets touch the same files (advice below).' : 'no active ticket shares its files.'}`];
  for (const a of advice) {
    const where = a.pushed && a.branch ? `pushed branch \`${a.branch}\`` : a.pushed ? 'its pushed branch' : 'declared, nothing pushed yet';
    lines.push(`ADVICE ${a.ticket} (${a.status}, ${where}) changes ${describeFiles(a.files)}: read its diff and write around it so the two merge cleanly.`);
  }
  return lines.join('\n');
}
