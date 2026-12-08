/**
 * The existing branch for ONE ticket in ONE repo — the single lookup every
 * phase shares.
 *
 * Which template applies depends on the TICKET (its own project tag), not
 * only on the repo (ISSUE-969, `effectiveBranchTemplate`). The poll digest
 * learned that; the release phase did not, kept calling `branchForIssue`
 * with its bare `issue-{number}` default, and so reported every ticket built
 * on a `tabl-961`-style branch as verified-with-no-branch and bounced it to a
 * person (ISSUE-977). Both now come through here so they cannot disagree
 * about where a ticket's work is again.
 */
import { basename } from 'node:path';
import {
  branchForIssue, branchCandidates, remoteBranchForIssue, remoteConfigured, fetchRemote, levelRemoteBranch,
  worktreeForNumber, worktrees, type WorktreeInfo,
} from './git.ts';
import {
  effectiveBranchTemplate, effectiveWorktreeDirName, renderBranchName, renderWorktreeName,
  loadRepoConfigTolerant, resolveRepoConfig, type EffectiveRepoConfig,
} from './repo-config.ts';
import { rowSettingsFor, shipWorktreePrefixFor, type RepoTarget, type Route } from './config.ts';
import { ticketBranchContext, type Ticket } from './tracker.ts';

export type BranchLookupTicket = Pick<Ticket, 'issue_id' | 'issue_tag' | 'project_issue_prefix'> & {
  title?: string | null;
};

/** Renders a branch template for this ticket — `{prefix}`, `{tag}`, `{slug}` and all. */
export function branchRenderer(t: BranchLookupTicket, role?: string, lowercase?: boolean): (template: string) => string {
  const { tag, prefix } = ticketBranchContext(t as Ticket);
  return (template) => renderBranchName(template, { key: t.issue_id, title: t.title ?? undefined, role, tag, prefix, lowercase });
}

/**
 * Where THIS ticket's worktree belongs, beside the checkout at `dir`
 * (ISSUE-1028) — the same `{prefix}` resolution `branchRenderer` uses for
 * the branch name, fed into `effectiveWorktreeDirName` so the digest's
 * `branch` and `worktree` columns can never disagree with each other about
 * which convention applies to this ticket.
 */
export function worktreeForTicket(dir: string, cfg: EffectiveRepoConfig, t: BranchLookupTicket, role?: string): string {
  const { prefix } = ticketBranchContext(t as Ticket);
  const branchName = branchRenderer(t, role, cfg.branch.lowercase)(effectiveBranchTemplate(cfg, prefix));
  const number = t.issue_id.replace(/^\D+/, '');
  const { tag } = ticketBranchContext(t as Ticket);
  return effectiveWorktreeDirName(cfg, dir, branchName, number, (template) => renderWorktreeName(template, {
    dir: basename(dir.replace(/[/\\]+$/, '')), key: t.issue_id, title: t.title ?? undefined, role, tag, prefix,
  }));
}

/**
 * The worktree already on disk for THIS ticket (CREW-4380, CREW-4399).
 *
 * In order: the directory its template renders; the one holding its branch; one
 * ending in its tag; one ending in `issue-<number>`; and last any directory
 * ending in the number (`worktreeForNumber`).
 *
 * `numberShared` is whether any other ticket on the board carries either of
 * this ticket's numbers (`Tracker.numberShared`); a caller that has not asked
 * passes true. The last step is only taken when it is false and the tag and
 * `issue_id` agree. A tag whose number differs is also not trusted while the
 * number is shared: `<prefix>-<n>` is the default name of ticket `ISSUE-<n>`.
 */
export function worktreeOfTicket(
  dir: string, cfg: EffectiveRepoConfig, t: BranchLookupTicket, numberShared: boolean, role?: string,
): WorktreeInfo | null {
  const num = t.issue_id.replace(/^\D+/, '');
  const all = worktrees(dir);
  const rendered = worktreeForTicket(dir, cfg, t, role);
  const branch = existingBranchForTicket(dir, cfg, t, role);
  const tagNum = /(\d+)$/.exec(t.issue_tag ?? '')?.[1];
  const tagDiffers = tagNum !== undefined && Number(tagNum) !== Number(num);
  const named = all.find((w) => basename(w.path) === rendered)
    // git lists the primary checkout first; it is the operator's, whatever it has checked out.
    ?? (branch ? all.slice(1).find((w) => w.branch === branch) : undefined)
    ?? (t.issue_tag && !(tagDiffers && numberShared) ? worktreeEndingIn(all, t.issue_tag) : null)
    ?? worktreeEndingIn(all, `issue-${num}`);
  if (named) return named;
  return numberShared || tagDiffers ? null : worktreeForNumber(dir, num);
}

/**
 * `worktreeOfTicket` for a caller that only reports on a run: the repo's config
 * is read from the route and nothing is asked of the board. Null when there is
 * no such worktree or the repo cannot be read.
 */
export function reportedWorktree(
  route: Route, target: RepoTarget, t: BranchLookupTicket, role?: string,
): WorktreeInfo | null {
  if (!/\d/.test(t.issue_id)) return null;
  try {
    const o = route.repoOverrides?.[target.name];
    const cfg = resolveRepoConfig(loadRepoConfigTolerant(target.dir), {
      hooks: {}, labels: {}, branch: { ...route.branch, ...o?.branch },
      worktrees: { prefix: shipWorktreePrefixFor(route), nameOverride: o?.worktreeName },
    }, target.dir, rowSettingsFor(route, target.name));
    return worktreeOfTicket(target.dir, cfg, t, true, role);
  } catch { return null; }
}

/** The worktree whose directory is `name` or ends in `-name`, ignoring case. */
export function worktreeEndingIn(all: WorktreeInfo[], name: string): WorktreeInfo | null {
  const want = name.toLowerCase();
  return all.find((w) => {
    const dir = basename(w.path).toLowerCase();
    return dir === want || dir.endsWith(`-${want}`);
  }) ?? null;
}

function branchTemplates(cfg: EffectiveRepoConfig, t: BranchLookupTicket) {
  const { prefix } = ticketBranchContext(t as Ticket);
  const name = effectiveBranchTemplate(cfg, prefix);
  const push = cfg.provenance['branch.push'] === 'default' ? name : cfg.branch.push;
  return { name, push };
}

/**
 * What this ticket's branch is called on the remote — `branch.push`, rendered
 * for the ticket. The name a reviewer sees and `hooks.merged` is asked about,
 * which is not the local branch's name when the repo sets a `push` template.
 */
export function pushedBranchForTicket(cfg: EffectiveRepoConfig, t: BranchLookupTicket, role?: string): string {
  return branchRenderer(t, role, cfg.branch.lowercase)(branchTemplates(cfg, t).push);
}

/** The names (or `*` prefix globs) this ticket's branch may carry, best first. */
export function branchCandidatesForTicket(cfg: EffectiveRepoConfig, t: BranchLookupTicket, role?: string): string[] {
  return branchCandidates(t.issue_id, branchTemplates(cfg, t), branchRenderer(t, role, cfg.branch.lowercase));
}

/** The ticket's branch on THIS ship only. What a lane resuming its own worktree wants. */
export function existingBranchForTicket(
  dir: string, cfg: EffectiveRepoConfig, t: BranchLookupTicket, role?: string,
): string | null {
  return branchForIssue(dir, t.issue_id, branchTemplates(cfg, t), branchRenderer(t, role, cfg.branch.lowercase));
}

export interface LocatedBranch {
  branch: string;
  /** `local` here, or `remote` only — built on another ship and pushed at `fixed`. */
  where: 'local' | 'remote';
}

/**
 * The ticket's branch wherever it lives: this ship first, then the repo's
 * remote (CREW-1364).
 *
 * A branch built on another ship exists here only as a remote-tracking ref,
 * so a local-only lookup reported finished work as MISSING (QA) or stranded
 * (release). On a local miss this fetches once — `fetchedDirs` remembers
 * which checkouts a caller has already fetched, so a digest over many
 * tickets pays for one fetch per repo, and only when something was missing —
 * then looks at `refs/remotes/<remote>/…` with the same candidate names.
 */
export function locateBranchForTicket(
  dir: string, cfg: EffectiveRepoConfig, t: BranchLookupTicket, role?: string,
  fetchedDirs?: Set<string>,
): LocatedBranch | null {
  const local = existingBranchForTicket(dir, cfg, t, role);
  if (local) return { branch: local, where: 'local' };
  const remote = cfg.branch.remote;
  if (!remoteConfigured(dir, remote)) return null;
  if (fetchedDirs && !fetchedDirs.has(dir)) {
    fetchedDirs.add(dir);
    fetchRemote(dir, remote);
  }
  const found = remoteBranchForIssue(dir, remote, t.issue_id, branchTemplates(cfg, t), branchRenderer(t, role, cfg.branch.lowercase));
  return found ? { branch: found, where: 'remote' } : null;
}

/**
 * `locateBranchForTicket`, then — for the release phase, which needs a local
 * ref to squash — make the branch exist locally (and level with the remote
 * when no worktree holds it). A no-op for a branch that is local and already
 * current.
 */
export function materializeBranchForTicket(
  dir: string, cfg: EffectiveRepoConfig, t: BranchLookupTicket, role?: string,
  onProblem?: (problem: string) => void,
  onReset?: (note: string) => void,
): string | null {
  const loc = locateBranchForTicket(dir, cfg, t, role);
  if (!loc) return null;
  const r = levelRemoteBranch(dir, cfg.branch.remote, loc.branch, `${cfg.branch.remote}/${cfg.branch.base}`);
  if (r.problem) onProblem?.(r.problem);
  if (r.reset) onReset?.(r.reset);
  return loc.branch;
}
