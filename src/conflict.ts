/**
 * What happens when a verified branch will not squash-merge.
 *
 * Before this, a conflicting branch was reset and skipped, and that was all:
 * the ticket stayed `verified`, nothing was written to the board, and the
 * next cycle re-ran the identical merge and failed identically. ISSUE-346
 * failed six times in an hour that way, visible only as an error count in a
 * log line. The release was never blocked — every other branch still shipped
 * — so nothing ever escalated. That is the bug this module closes.
 *
 * The crew does NOT resolve the conflict itself. Resolving a merge is
 * judgement about intent, and doing it inside the release phase would put an
 * agent in the ship path, holding the release lock, writing code that nothing
 * afterwards reviews. Instead the conflict is MOVED to where the crew already
 * has a seat for it: the ticket goes back to the dev lane, which resolves it
 * with the ticket's context in hand and hands it to QA like any other change.
 *
 * One resolution IS attempted first, and it is free: merging the base branch
 * into the ticket's own branch. Where that applies cleanly — the branch was
 * merely stale, or an earlier hand-back already resolved it — the squash on
 * the next cycle applies cleanly too, and nobody is woken at all.
 *
 * ## A conflict with a branch merged earlier in the same release
 *
 * The release lands that sibling as a squash, so the commits on the sibling's
 * own branch are not what is on the base: merging that branch in leaves the
 * next squash conflicting on the same lines (CREW-4429). The branch to merge
 * is the base, once it holds the squash — `<remote>/<base>`, or the local base
 * where there is no remote. If the squash reached neither (a red gate, a
 * rejected push, `crew merge`), there is nothing to resolve against yet and
 * the ticket stays `verified` for the next cycle.
 *
 * ## Why the hand-back clears the assignee
 *
 * `in_progress` with no assignee already means "back up for grabs" to
 * `buildingRoleHasWork`, which wakes a dev lane for exactly that. So the
 * hand-back needs no new selection logic — and, more to the point, it works
 * with SEVERAL SHIPS in the water. The board is the only state ships share:
 * one ship's lock file, worktrees and branches are invisible to another. A
 * hand-back written to the board is therefore picked up by whichever ship
 * crews dev, including the ship that built the branch in the first place,
 * which is the one whose worktree still holds it.
 *
 * That also decides what happens when the branch has no worktree HERE: the
 * ticket is handed back regardless, without touching git. The conflict is
 * real wherever the branch lives, and the ship that owns it will find it.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { git, gitOk, worktrees, isAncestor, GitError } from './git.ts';
import { StaleWriteError } from '@tablation/client';
import { handBackAssignee, type HandBackLanes } from './work-mode.ts';
import type { Contract } from './contract.ts';
import { displayKey, type Ticket, type RunnerEvent } from './tracker.ts';
import { calloutHeader } from './callout.ts';

/** A marker in the hand-back note, so a repeat is recognisable. */
export const BOUNCE_MARKER = calloutHeader('WARNING', 'Merge Conflict');

export interface ConflictBounce {
  ticket: Ticket;
  branch: string;
  /** The branch this failed to merge into. */
  base: string;
  /** The branch's worktree ON THIS SHIP, or null when it was built elsewhere. */
  worktree: string | null;
  /** Paths git could not merge, captured before the base checkout was rewound. */
  paths: string[];
  /** How many times the crew has already handed this ticket back for a conflict. */
  priorBounces: number;
  /** The checkout the squash ran in; it has both the base and the branch refs. */
  cwd: string;
  /** The base tip this conflict was detected against (recorded on the hand-back so a later one can compare). */
  baseSha: string | null;
  /** The base tip the most recent acted-on hand-back was written against; null for events that predate it. */
  priorBaseSha: string | null;
  /** Branches already squash-merged earlier in this same release that changed one of `paths`. */
  siblings?: { key: string; branch: string }[];
  /** The ref to merge into the branch, when it is not `base`: the remote base that holds a sibling's squash. */
  from?: string;
  /** A sibling's squash reached neither base ref, so there is nothing to merge in yet. */
  waiting?: boolean;
}

export type ConflictOutcome =
  /** Merging the base in applied cleanly — the next cycle's squash will too. */
  | { kind: 'refreshed' }
  /** The conflict is real; the ticket is back with the dev lane. */
  | { kind: 'handed-back' }
  /** Handed back before and conflicting again — a person owes an answer. */
  | { kind: 'escalated' }
  /** Conflicts only with a squash that never reached the base; still `verified`, retried next cycle. */
  | { kind: 'waiting' }
  /**
   * The ticket moved on the board since this run read it, so the write was
   * refused rather than applied (ISSUE-821): a stamp landing between this
   * cycle's board fetch and this bounce — this ticket's own release, or
   * another cycle's — must never be overwritten back to `building` by a
   * conflict this run detected against now-stale state.
   */
  | { kind: 'stale' }
  | { kind: 'failed'; why: string };

/**
 * Where this branch is checked out on this ship, if anywhere.
 *
 * By branch, not by worktree name: a worktree's directory is named after the
 * ticket, but the branch is what actually failed to merge, and the two can
 * disagree once a repo names its worktrees itself.
 */
export function worktreeForBranch(cwd: string, branch: string): string | null {
  for (const w of worktrees(cwd)) {
    if (w.branch === branch && !w.prunable) return w.path;
  }
  return null;
}

const stampOf = (e: RunnerEvent): string => e.occurred_at ?? e.created_at ?? '';

/**
 * How many hand-backs of this ticket a lane has already acted on: a
 * `conflict_handed_back` counts only once a later `pushed` event exists, so a
 * hand-back nobody saw (or answered) does not make the next conflict look like
 * a lane that failed to fix it (CREW-1761). `events` carries both types.
 */
export const priorBounces = (ticket: Ticket, events: RunnerEvent[]): number => {
  const mine = events.filter((e) => e.record_id === ticket.id);
  const pushes = mine.filter((e) => e.event_type === 'pushed').map(stampOf);
  return mine.filter(
    (e) => e.event_type === 'conflict_handed_back' && pushes.some((p) => p > stampOf(e)),
  ).length;
};

/** The base tip a hand-back event was written against: its metadata, else the `Base tip:` line of its note. */
export const baseShaOf = (e: RunnerEvent): string | null => {
  const m = e.metadata?.base_sha;
  if (typeof m === 'string' && m) return m;
  return /Base tip: `([0-9a-f]{7,40})`/.exec(e.message ?? '')?.[1] ?? null;
};

/** The newest hand-back of this ticket that a lane acted on (same test as `priorBounces`). */
const lastActedHandBack = (ticket: Ticket, events: RunnerEvent[]): RunnerEvent | undefined => {
  const mine = events.filter((e) => e.record_id === ticket.id);
  const pushes = mine.filter((e) => e.event_type === 'pushed').map(stampOf);
  return mine
    .filter((e) => e.event_type === 'conflict_handed_back' && pushes.some((p) => p > stampOf(e)))
    .sort((a, b) => stampOf(b).localeCompare(stampOf(a)))[0];
};

/** A third conflict in a row escalates however the base moved: a hot file must not loop forever. */
export const MAX_ABSORBED_HANDBACKS = 2;

export function planConflictBounce(
  cwd: string,
  ticket: Ticket,
  branch: string,
  base: string,
  paths: string[],
  events: RunnerEvent[],
  merged: { key: string; branch: string; sha?: string }[] = [],
  remote = 'origin',
): ConflictBounce {
  // A path touched by a branch merged earlier in this release conflicts with
  // that branch, not with a base that has not moved.
  const siblings = merged.filter((m) => m.branch !== branch && paths.some((p) =>
    (gitOk(cwd, ['diff', '--name-only', `${base}...${m.branch}`, '--', p]) ?? '').trim() !== ''));
  // Where each sibling's squash ended up. No sha means this run wrote no
  // commit for it, so its change was already on the base.
  const shas = siblings.flatMap((m) => (m.sha ? [m.sha] : []));
  const holds = (ref: string): boolean => shas.every((sha) => isAncestor(cwd, sha, ref));
  const remoteBase = `${remote}/${base}`;
  const from = siblings.length && gitOk(cwd, ['rev-parse', '--verify', '-q', `refs/remotes/${remoteBase}`]) && holds(remoteBase)
    ? remoteBase : undefined;
  return {
    ticket, branch, base, paths, from,
    waiting: !from && !holds(base),
    worktree: worktreeForBranch(cwd, branch),
    priorBounces: priorBounces(ticket, events),
    cwd,
    baseSha: gitOk(cwd, ['rev-parse', '--verify', '-q', from ?? base]) || null,
    priorBaseSha: baseShaOf(lastActedHandBack(ticket, events) ?? { record_id: '', event_type: '' }),
    siblings,
  };
}

/**
 * Whether the worktree's only uncommitted state is an unresolved merge of the
 * base that `refreshBranch` itself started on an earlier cycle: a `MERGE_HEAD`
 * that is an ancestor of the base tip, `Merge ... '<base>'` as its message,
 * every unmerged file still carrying its conflict markers, and no other change
 * (unstaged edits to a file that did not conflict, untracked files).
 */
function isOwnUnresolvedMerge(worktree: string, base: string): boolean {
  const mergeHead = gitOk(worktree, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
  if (!mergeHead) return false;
  const baseTip = gitOk(worktree, ['rev-parse', '--verify', '-q', base]);
  if (!baseTip || !isAncestor(worktree, mergeHead, baseTip)) return false;
  const msgPath = gitOk(worktree, ['rev-parse', '--git-path', 'MERGE_MSG']);
  if (!msgPath) return false;
  try {
    const first = readFileSync(resolve(worktree, msgPath), 'utf8').split('\n')[0] ?? '';
    if (!/^Merge (?:remote-tracking )?branch '/.test(first)) return false;
  } catch { return false; }
  const unmerged = new Set((gitOk(worktree, ['diff', '--name-only', '--diff-filter=U']) ?? '').split('\n').filter(Boolean));
  // Porcelain v1: XY then path. A path that is not unmerged must have no
  // worktree-side change (Y blank) and must not be untracked.
  for (const line of (gitOk(worktree, ['status', '--porcelain']) ?? '').split('\n').filter(Boolean)) {
    const xy = line.slice(0, 2);
    const path = line.slice(3);
    if (unmerged.has(path)) continue;
    if (xy === '??' || xy[1] !== ' ') return false;
  }
  for (const path of unmerged) {
    try { if (!/^<{7} /m.test(readFileSync(resolve(worktree, path), 'utf8'))) return false; } catch { return false; }
  }
  return true;
}

/**
 * Merge the base branch into the ticket's branch, in its own worktree.
 *
 * A real merge, not a squash: it writes MERGE_HEAD, so `git merge --abort`
 * works and whoever picks this up has a way back. A conflict is LEFT IN
 * PLACE deliberately — the worktree then shows the whole thing to the next
 * agent that opens it, which no note on the board can do.
 */
export function refreshBranch(
  worktree: string, base: string,
): { clean: boolean; paths: string[]; why?: string; behind?: boolean } {
  // A worktree with uncommitted work of its own is not ours to merge into:
  // git would refuse anyway, and forcing it would destroy work nobody has
  // seen. Treat it as a conflict to hand back — a person or agent looking at
  // that worktree is the right resolver.
  //
  // The exception is this module's own leftover: a conflicting merge of an
  // earlier base tip that nobody resolved (CREW-3910). Backing that out and
  // merging the current tip loses nothing, so the retry does not have to wait
  // for a person to clear it.
  if (gitOk(worktree, ['status', '--porcelain'])) {
    if (!isOwnUnresolvedMerge(worktree, base)) {
      return { clean: false, paths: [], why: 'the worktree has uncommitted changes' };
    }
    gitOk(worktree, ['merge', '--abort']);
    if (gitOk(worktree, ['status', '--porcelain'])) {
      return { clean: false, paths: [], why: 'the worktree has uncommitted changes' };
    }
  }
  // CREW-1636: merging base into a branch that is behind its own remote
  // produces a "conflict" the pushed tip may already have resolved. Behind
  // the remote is the finding, not a conflict to hand back.
  const upstream = gitOk(worktree, ['rev-parse', '-q', '--verify', '@{upstream}']);
  const head = gitOk(worktree, ['rev-parse', 'HEAD']);
  if (upstream && head && upstream !== head && isAncestor(worktree, head, upstream)) {
    return { clean: false, paths: [], behind: true, why: 'the branch is behind its remote; fast-forward it before merging the base in' };
  }
  try {
    git(worktree, ['merge', '--no-edit', base]);
    return { clean: true, paths: [] };
  } catch (e) {
    const paths = (gitOk(worktree, ['diff', '--name-only', '--diff-filter=U']) ?? '')
      .split('\n').filter(Boolean);
    // Not a conflict but some other failure (no such base, a broken index):
    // leave nothing half-done behind.
    if (!paths.length) {
      gitOk(worktree, ['merge', '--abort']);
      return { clean: false, paths: [], why: (e as GitError).message };
    }
    return { clean: false, paths };
  }
}

export function handBackComment(b: ConflictBounce, merged: boolean): string {
  const list = b.paths.length ? b.paths.map((p) => `\`${p}\``).join(', ') : 'files this branch and the base both changed';
  const from = b.from ?? b.base;
  const fetch = b.from ? `\`git fetch ${b.from.slice(0, -(b.base.length + 1))}\`, then merge` : 'Merge';
  return `${BOUNCE_MARKER}

**Back with the dev lane — this branch no longer merges.**

\`${b.branch}\` was verified, but squash-merging it into \`${b.base}\` conflicts in ${list}. ${b.siblings?.length
    ? `This conflicts with ${b.siblings.map((x) => `${x.key} (\`${x.branch}\`)`).join(', ')}, merged earlier in the same release, and now on \`${from}\` as ${b.siblings.length === 1 ? 'a squash commit' : 'squash commits'}. Merge \`${from}\` into this branch, not ${b.siblings.length === 1 ? 'that branch' : 'those branches'}: the squash is a different commit, so merging a sibling's branch would leave the next release conflicting on the same lines.`
    : `Work that landed on \`${b.base}\` after this branch was cut has changed the same lines.`}

${merged
    ? `\`${from}\` has been merged into \`${b.branch}\` in its worktree and the conflict is left in place, so \`git status\` there shows exactly what disagrees. Resolve it, commit, push as a plain fast-forward (the branch is pushed, so rebasing it is not an option) and hand back to QA as usual — \`git merge --abort\` backs the merge out if you would rather start differently.`
    : `This ship has no worktree for \`${b.branch}\`, so nothing has been merged for you. ${fetch} \`${from}\` into the branch wherever it lives, resolve the conflict, commit and push.`}

${b.baseSha ? `Base tip: \`${b.baseSha}\`\n\n` : ''}Nothing was written to \`${b.base}\`: the failed merge was rewound, and the rest of the release shipped without this ticket. Re-verifying is what puts it back in the merge queue.`;
}

export function escalateComment(b: ConflictBounce): string {
  const where = b.paths.length ? ` (${b.paths.map((p) => `\`${p}\``).join(', ')})` : '';
  const absorbed = b.priorBounces >= MAX_ABSORBED_HANDBACKS;
  return `${BOUNCE_MARKER}

**Conflicting again after a hand-back — stopping rather than looping.**

\`${b.branch}\` was handed back ${b.priorBounces === 1 ? 'once' : `${b.priorBounces} times`} for a merge conflict, verified again, and conflicts against \`${b.base}\` ${b.priorBounces === 1 ? 'a second time' : `again (conflict ${b.priorBounces + 1})`}${where}.

${absorbed
    ? `Each earlier hand-back was answered by merging \`${b.base}\` in, and \`${b.base}\` moved underneath the branch every time. This file is changing faster than the lanes can absorb it, so it needs a person to sequence this ticket against the others touching it.`
    : `The branch ${b.priorBaseSha ? `does not contain \`${b.priorBaseSha}\`, the \`${b.base}\` tip it was last handed back for` : 'was pushed'} — the hand-back was answered without merging \`${b.base}\` in, or this ticket overlaps work that has already shipped and needs rethinking rather than merging.`}
That is a call for a person, not another lap through the lanes.`;
}

export interface ConflictWriter {
  updateTicket(id: string, patch: Record<string, unknown>, expectedUpdatedAt?: string): Promise<unknown>;
  /** Re-reads the row, so a stale write can tell an unrelated touch from a real move (CREW-3910). */
  ticket?(id: string): Promise<Ticket>;
  postEvent(
    ticketId: string, body: string, memberId: string, type?: string, extra?: Record<string, unknown>,
  ): Promise<void>;
}

export interface ConflictLog {
  emit(msg: string, extra?: Record<string, unknown>): unknown;
  warn(msg: string, extra?: Record<string, unknown>): unknown;
}

/** How many times a stale hand-back write is retried against a re-read row before it is left alone. */
const STALE_RETRIES = 3;

const cell = (t: Ticket, column: string): unknown => (t as unknown as Record<string, unknown>)[column] ?? null;

/**
 * What changed on the ticket between the board read and now, in words; empty
 * when only unrelated columns moved. The release seat's own claim (assignee
 * `seat`) counts as nothing: it is the release's own write.
 */
export function ticketMoves(read: Ticket, now: Ticket, contract: Contract, seat: string): string[] {
  const moves: string[] = [];
  if (now.status !== read.status) moves.push(`status ${read.status} -> ${now.status}`);
  const assignee = cell(now, contract.columns.assignee);
  if (assignee !== cell(read, contract.columns.assignee) && assignee !== seat) moves.push(`assignee is now ${String(assignee)}`);
  const held = cell(now, contract.columns.heldBy);
  if (held !== cell(read, contract.columns.heldBy)) moves.push(`held by ${String(held)}`);
  return moves;
}

/**
 * A conditional write that survives an unrelated touch of the row (CREW-3910).
 *
 * ISSUE-821's rule stands: a ticket that actually moved is never written over.
 * But the stale stamp also trips on a column nobody cares about (the release's
 * own claim and unclaim bump `updated_at`), so on `StaleWriteError` the row is
 * re-read: unchanged status, assignee and hold mean the decision still stands
 * and the write is repeated against the fresh stamp.
 */
export async function writeUnlessMoved(
  writer: ConflictWriter, ticket: Ticket, patch: Record<string, unknown>, contract: Contract, seat: string,
): Promise<{ ok: true } | { ok: false; moved: string }> {
  let stamp = ticket.updated_at;
  for (let i = 0; i <= STALE_RETRIES; i++) {
    try {
      await writer.updateTicket(ticket.id, patch, stamp);
      return { ok: true };
    } catch (e) {
      if (!(e instanceof StaleWriteError)) throw e;
      if (!writer.ticket) return { ok: false, moved: 'the row changed' };
      const now = await writer.ticket(ticket.id);
      const moves = ticketMoves(ticket, now, contract, seat);
      if (moves.length) return { ok: false, moved: moves.join(', ') };
      stamp = now.updated_at;
    }
  }
  return { ok: false, moved: 'the row kept changing' };
}

/**
 * Perform the hand-back.
 *
 * Non-fatal throughout, for the same reason stamping is: this runs after the
 * release has already shipped everything that could ship, and a tracker blip
 * must not turn a good release into a failed one. A ticket left at `verified`
 * because this failed is simply retried next cycle, which is exactly the
 * behaviour that existed before this module — no worse than the old floor.
 */
export async function applyConflictBounce(
  writer: ConflictWriter,
  b: ConflictBounce,
  contract: Contract,
  memberId: string,
  log: ConflictLog,
  dryRun: boolean,
  lanes?: HandBackLanes,
): Promise<ConflictOutcome> {
  const t = { ticket: b.ticket.issue_id, step: 'merge' };
  const from = b.from ?? b.base;

  if (b.waiting) {
    log.emit(
      `${displayKey(b.ticket)} conflicts only with a branch whose squash never reached ${b.base} — ` +
        'leaving it verified for the next release',
      t,
    );
    return { kind: 'waiting' };
  }

  // A hand-back that was answered by merging the base it named is not a failed
  // resolution when the base has moved again since (CREW-2379): treat it as a
  // fresh conflict, up to MAX_ABSORBED_HANDBACKS. Anything we cannot prove
  // (no recorded sha, branch ref unreadable) keeps the old escalation.
  const absorbed = b.priorBounces > 0 && b.priorBounces < MAX_ABSORBED_HANDBACKS && !!b.priorBaseSha
    && isAncestor(b.worktree ?? b.cwd, b.priorBaseSha, b.branch);
  if (absorbed) {
    log.emit(`${displayKey(b.ticket)} conflicts again, but ${b.base} moved since the hand-back was answered — handing back again`, t);
  }

  if (b.priorBounces > 0 && !absorbed) {
    if (dryRun) {
      log.emit(`would escalate to ${contract.statuses.needsHuman} — handed back before`, t);
      return { kind: 'escalated' };
    }
    try {
      const w = await writeUnlessMoved(writer, b.ticket, { status: contract.statuses.needsHuman }, contract, memberId);
      if (!w.ok) {
        log.emit(`${displayKey(b.ticket)} changed on the board since this run read it (${w.moved}) — not escalating over it`, t);
        return { kind: 'stale' };
      }
      await writer.postEvent(b.ticket.id, escalateComment(b), memberId, 'conflict_escalated').catch((e: unknown) => {
        log.warn(`escalated, but the note failed to post: ${(e as Error).message}`, t);
      });
      log.warn(`conflicts again after a hand-back — escalated to ${contract.statuses.needsHuman}`, t);
      return { kind: 'escalated' };
    } catch (e) {
      if (e instanceof StaleWriteError) {
        log.emit(`${displayKey(b.ticket)} changed on the board since this run read it — not escalating over it`, t);
        return { kind: 'stale' };
      }
      return { kind: 'failed', why: (e as Error).message };
    }
  }

  if (dryRun) {
    log.emit(
      `would merge ${from} into ${b.branch}` +
        `${b.worktree ? ` in ${b.worktree}` : ' — no worktree on this ship'}` +
        `, and hand back to ${contract.statuses.building} if it conflicts`,
      t,
    );
    return { kind: 'handed-back' };
  }

  let merged = false;
  if (b.worktree) {
    const r = refreshBranch(b.worktree, from);
    if (r.clean) {
      // Stale, not conflicting. The branch now contains the base, so the next
      // cycle's squash applies cleanly and the ticket stays verified — nobody
      // is woken and nothing is written to the board.
      log.emit(`merged ${from} into ${b.branch} cleanly — it was stale, not conflicting`, t);
      return { kind: 'refreshed' };
    }
    if (r.behind) {
      // Not a real conflict: the local copy is stale. Leave the ticket at
      // `verified` untouched; the release levels the branch next cycle.
      log.warn(`not handing ${displayKey(b.ticket)} back: ${r.why}`, t);
      return { kind: 'failed', why: r.why ?? 'branch behind its remote' };
    }
    merged = r.paths.length > 0;
    if (r.why) log.warn(`could not merge ${from} into ${b.branch}: ${r.why}`, t);
    if (r.paths.length) b.paths = r.paths;   // the branch's own view, more precise than the squash's
  }

  try {
    // Assignee cleared: `in_progress` with no assignee is what
    // `buildingRoleHasWork` reads as "back up for grabs", and it is the only
    // claim signal every ship in the water can see. A hybrid project is the
    // exception (`handBackAssignee`).
    //
    // Conditioned on the `updated_at` this run read the ticket at — never on
    // a bare guess that it's still `verified` (ISSUE-821): a stamp landing on
    // this ticket between this cycle's board fetch and this write (its own
    // successful release just moments before, since a squash-merge conflict
    // can surface from a stale re-attempt of a branch already carried by an
    // earlier squash) must never be clobbered back to `building`.
    const w = await writeUnlessMoved(
      writer, b.ticket, { status: contract.statuses.building, assignee_id: handBackAssignee(b.ticket, lanes) }, contract, memberId,
    );
    if (!w.ok) {
      log.emit(`${displayKey(b.ticket)} changed on the board since this run read it (${w.moved}) — not handing it back over it`, t);
      return { kind: 'stale' };
    }
    await writer.postEvent(b.ticket.id, handBackComment(b, merged), memberId, 'conflict_handed_back',
      { ...(b.baseSha ? { base_sha: b.baseSha } : {}), ...(b.paths.length ? { paths: b.paths } : {}) }).catch((e: unknown) => {
      log.warn(`handed back, but the note failed to post: ${(e as Error).message}`, t);
    });
    log.emit(
      `handed back to ${contract.statuses.building} — conflicts with ${b.base}` +
        `${b.paths.length ? ` in ${b.paths.join(', ')}` : ''}`,
      t,
    );
    return { kind: 'handed-back' };
  } catch (e) {
    if (e instanceof StaleWriteError) {
      log.emit(`${displayKey(b.ticket)} changed on the board since this run read it — not handing it back over it`, t);
      return { kind: 'stale' };
    }
    return { kind: 'failed', why: (e as Error).message };
  }
}
