/**
 * The runner enforces the push at hand-off (CREW-1380).
 *
 * The persona asks a dev/design session to `git push --set-upstream` before it
 * sets a ticket to `fixed` (common.md Step 3.10), but a prompt is a request, not
 * a guarantee: CREW-1376 sat at `fixed` with its branch only on the ship that
 * built it, and every other ship's QA and release phase then reported the
 * branch missing. So when a building run ENDS with its ticket at `fixed`, the
 * runner — not the session — checks that `<remote>/<branch>` exists and equals
 * the worktree's HEAD:
 *
 *   - It does: post `pushed <full sha> to <remote>/<branch>` as an event. That
 *     comment is machine-written, and is what QA compares the tip it fetched
 *     against. (No Issues column: `commit_sha` is the release phase's
 *     merge-time stamp.)
 *   - It does not (never pushed, push rejected, remote at a different sha):
 *     the ticket goes back to `in_progress` with its assignee and ship hold
 *     restored — the session cleared both when it handed off — and an event
 *     says what was found. It never reaches QA.
 *   - The repo has no remote, or the remote could not be reached: nothing is
 *     written. A network blip must not bounce good work, and a repo with no
 *     remote has nothing to be on.
 *
 * CREW-2579: before bouncing, the runner completes the push itself when that
 * is a plain fast-forward — the local branch exists and the remote either has
 * no such branch or sits at an ancestor of the local tip. It already has the
 * worktree, the branch name, the remote and the push credentials, and a seat
 * that declines to push would otherwise cycle the ticket between `fixed` and
 * the bounce forever. A moved remote (not an ancestor) or a rejected push
 * still bounces, with git's error quoted. The push is never forced, and goes
 * to the same branch name the check reads (`existingBranchForTicket`), so
 * `branch.push` only matters to the seat's own first push. The `DISALLOWED_TOOLS`
 * deny on `git push --force*` is untouched.
 */

import { EVENT_MESSAGE_LIMIT } from './ticket-links.ts';
import { closedStatuses, type Contract } from './contract.ts';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { git, gitOk, headSha, lsRemoteHeads, isAncestor, pushBranchUpstream, remoteConfigured, worktrees } from './git.ts';
import { existingBranchForTicket, branchCandidatesForTicket, worktreeForTicket, type BranchLookupTicket } from './ticket-branch.ts';
import type { EffectiveRepoConfig } from './repo-config.ts';
import { rowSettingsFor, repoTargetFor, routeSlug, type Route, type Ship, type RoleName } from './config.ts';
import { replayPendingHandoffs } from './pending-handoff.ts';
import { TRANSPORT_FAILURE } from './handoff-transcript.ts';
import { removePendingCheck, replayPendingChecks, writePendingCheck } from './pending-check.ts';
import { ticketHolderShipId } from './ship-affinity.ts';
import { loadRepoConfig, resolveRepoConfig } from './repo-config.ts';
import { displayKey, type Comment, type RunnerEvent, type StatusChange, type Ticket, type Tracker } from './tracker.ts';
import { finishRunWorktree, dropEmptyRunBranch } from './run-worktree.ts';
import { removeIntelDir } from './intel.ts';
import { calloutHeader } from './callout.ts';
import { restoreVerifiedIfUnchanged } from './build-failure.ts';
import { sandboxOriginFor } from './agent.ts';
import { branchWebUrl } from './forges.ts';
import { pushedEventExtra } from './footprint-run.ts';
import { resolveSeatKey } from './seat-keys.ts';
import { settleRound } from './feedback-answer.ts';
import { reviewAtHandoff } from './pr-review.ts';
import { reviewGateApplies } from './review-gate.ts';
import { modeOf } from './work-mode.ts';
import { pushedBranchForTicket } from './ticket-branch.ts';
import { runScript, resolveShell } from './shell.ts';

/** A marker so a bounce is recognisable in the comment history. */
export const HANDOFF_BOUNCED_MARKER = calloutHeader('WARNING', 'Hand-off Bounced');

/** The fixed shape QA reads: `pushed <full sha> to origin/<branch>`. */
export const pushedEventBody = (sha: string, remote: string, branch: string): string =>
  `pushed ${sha} to ${remote}/${branch}`;

/** The `## Acceptance` bullets of a ticket body, text only; empty when the ticket has no such section (CREW-2600). */
export function acceptanceLines(description: unknown): string[] {
  if (typeof description !== 'string') return [];
  const out: string[] = [];
  let inside = false;
  for (const raw of description.split('\n')) {
    const heading = /^#{1,6}\s+(.*?)\s*$/.exec(raw);
    if (heading) { inside = /^acceptance\b/i.test(heading[1]!); continue; }
    if (!inside) continue;
    const bullet = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+?)\s*$/.exec(raw);
    if (bullet) out.push(bullet[1]!);
  }
  return out;
}

/**
 * CREW-2970: the Acceptance lines as the ready-to-fill block the hand-off comment must contain, rendered
 * verbatim (backticks and quotes included) so the seat copies and fills it rather than recalling it.
 * Empty when the ticket has no Acceptance section.
 */
export function acceptanceChecklistBlock(lines: string[]): string {
  if (lines.length === 0) return '';
  return `## Acceptance checklist (copy into your last comment and fill each result)\n${lines.map((l) => `- ${l}: <test, command or manual check, and its result>`).join('\n')}`;
}

const flat = (s: string): string => s.replace(/[`*_>]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

/** The acceptance lines `comment` does not quote, compared without markdown emphasis, case or line breaks. */
export function unquotedAcceptance(lines: string[], comment: string): string[] {
  const body = flat(comment);
  return lines.filter((l) => !body.includes(flat(l)));
}

export const ACCEPTANCE_BOUNCED_MARKER = calloutHeader('WARNING', 'Acceptance Checklist Missing');

export type HandoffVerdict =
  /** `<remote>/<branch>` is at the worktree's HEAD. */
  | { kind: 'pushed'; branch: string; sha: string; remote: string }
  /** Nothing to check — no remote, or the remote could not be asked. */
  | { kind: 'unverified'; why: string }
  | { kind: 'bounce'; branch: string | null; remote: string; local: string | null; origin: string | null; reason: string };

/**
 * `<remote>`'s own tip for `branch`, asked of the remote itself rather than
 * read from a remote-tracking ref that might be stale: `null` is "could not
 * ask", `''` is "asked, and it has no such branch".
 */
function remoteTip(dir: string, remote: string, branch: string): string | null {
  const out = gitOk(dir, ['ls-remote', '--heads', remote, `refs/heads/${branch}`]);
  if (out === null) return null;
  return out.split('\n').find((l) => l.endsWith(`\trefs/heads/${branch}`))?.split('\t')[0] ?? '';
}

/**
 * CREW-3033: the same verdict for a run whose clone lived in a sandbox that is
 * already deleted. There is no local HEAD to compare, so the branch being on
 * the remote at all is the hand-off; nothing can be pushed for the seat either.
 */
export function inspectRemoteHandoff(
  origin: string, cfg: EffectiveRepoConfig, ticket: BranchLookupTicket, role?: string,
): HandoffVerdict {
  const remote = cfg.branch.remote;
  const heads = lsRemoteHeads(origin);
  if (!heads) return { kind: 'unverified', why: `could not reach \`${remote}\` (${origin}) to check the pushed branch` };
  for (const c of branchCandidatesForTicket(cfg, ticket, role)) {
    const hit = c.endsWith('*') ? [...heads.keys()].find((b) => b.startsWith(c.slice(0, -1))) : heads.has(c) ? c : undefined;
    if (hit) return { kind: 'pushed', branch: hit, sha: heads.get(hit)!, remote };
  }
  return {
    kind: 'bounce', branch: null, remote, local: null, origin: null,
    reason: `no branch for this ticket is on \`${remote}\`; the run's clone was deleted with its sandbox, so nothing it did not push can be recovered`,
  };
}

/** A failed guard check in plain words: a missing working directory is not a missing git. */
export function describeGuardError(e: unknown, dir?: string): string {
  const msg = (e as Error).message;
  if (!/ENOENT/.test(msg)) return msg;
  return dir && !existsSync(dir) ? `the run's clone at ${dir} is gone` : 'git is not installed on this machine';
}

export function inspectHandoff(
  dir: string, cfg: EffectiveRepoConfig, ticket: BranchLookupTicket, role?: string,
): HandoffVerdict {
  const remote = cfg.branch.remote;
  if (!remoteConfigured(dir, remote)) return { kind: 'unverified', why: `no remote \`${remote}\` configured` };

  const branch = existingBranchForTicket(dir, cfg, ticket, role);
  if (!branch) {
    return {
      kind: 'bounce', branch: null, remote, local: null, origin: null,
      reason: `no branch for this ticket exists in this checkout, so there is nothing on \`${remote}\` to hand to QA`,
    };
  }
  const wt = worktrees(dir).find((w) => w.branch === branch);
  const local = wt ? headSha(wt.path) : gitOk(dir, ['rev-parse', `refs/heads/${branch}`]);

  const origin = remoteTip(dir, remote, branch);
  if (origin === null) return { kind: 'unverified', why: `could not reach \`${remote}\` to check \`${branch}\`` };
  if (!origin) {
    return {
      kind: 'bounce', branch, remote, local, origin: null,
      reason: `\`${branch}\` does not exist on \`${remote}\` — it was never pushed (or the push failed)`,
    };
  }
  if (origin !== local) {
    return {
      kind: 'bounce', branch, remote, local, origin,
      reason: `\`${remote}/${branch}\` is at \`${origin}\`, not at this worktree's HEAD — the latest commits were not pushed, or the remote moved`,
    };
  }
  return { kind: 'pushed', branch, sha: origin, remote };
}


/**
 * CREW-3384: what the guard found about a ticket whose own worktree is on a branch that is not the contract name.
 *
 * A by-hand `git worktree add <dir>` with no `-b` names the branch after the directory, so the run commits and
 * pushes work no later phase can find (QA reads `MISSING`, the release calls the ticket never-built). When no
 * contract branch exists for the ticket but the ticket's contract-named worktree holds commits on another branch,
 * the guard renames that local branch to the contract name (the first non-glob candidate) and carries on with its
 * ordinary check and plain fast-forward push.
 *
 * CREW-3686: a contract branch that already exists locally is repaired too when that is only a fast-forward of it:
 * it is not checked out in another worktree and its tip is an ancestor of (or equal to) the worktree's HEAD. The
 * contract branch is moved to HEAD, the worktree is switched onto it and the misnamed branch (now at the same
 * commit) is deleted, so no commit is discarded. It is refused, with a note naming both tips and the commands
 * that resolve it, only when the contract branch holds commits HEAD lacks, or is checked out elsewhere. Nothing
 * here pushes or force-anything.
 */
export type BranchRepair =
  | { kind: 'none' }
  | { kind: 'renamed'; from: string; to: string }
  | {
    kind: 'refused'; from: string; to: string; local: string | null; reason: string;
    /** The contract branch's local tip, when it exists locally. */
    toTip?: string | null;
    /** The worktree's path, and the commands that resolve the refusal; absent for a failure with no known fix. */
    worktree?: string; fix?: string;
  };

const sameDir = (a: string, b: string): boolean => {
  try { return realpathSync(a) === realpathSync(b); } catch { return a === b; }
};

export function repairMisnamedBranch(dir: string, cfg: EffectiveRepoConfig, ticket: BranchLookupTicket, role?: string): BranchRepair {
  const expected = branchCandidatesForTicket(cfg, ticket, role).find((c) => !c.endsWith('*'));
  if (!expected) return { kind: 'none' };
  const wtPath = join(dirname(dir), worktreeForTicket(dir, cfg, ticket, role));
  const wt = worktrees(dir).find((w) => !w.prunable && sameDir(w.path, wtPath));
  const from = wt?.branch;
  if (!wt || !from || from === cfg.branch.base) return { kind: 'none' };
  const existing = existingBranchForTicket(dir, cfg, ticket, role);
  if (existing === from) return { kind: 'none' };
  // A branch with no commits beyond the base is an empty run, not misnamed work.
  const base = [`${cfg.branch.remote}/${cfg.branch.base}`, cfg.branch.base].find((b) => gitOk(dir, ['rev-parse', '--verify', '-q', b]) !== null);
  const ahead = base ? Number(gitOk(dir, ['rev-list', '--count', `${base}..${from}`]) ?? '1') : 1;
  if (ahead === 0) return { kind: 'none' };
  if (existing) return repairBehindContractBranch(dir, wt.path, from, existing, expected, cfg.branch.remote);
  try {
    git(dir, ['branch', '-m', from, expected]);
  } catch (e) {
    return {
      kind: 'refused', from, to: expected, local: headSha(wt.path),
      reason: `the ticket's worktree is on \`${from}\`, not the expected \`${expected}\`, and renaming it failed: ${(e as Error).message}`,
    };
  }
  return { kind: 'renamed', from, to: expected };
}

/**
 * CREW-3686: the worktree is on `from` and the contract branch `to` already exists locally. Fast-forward `to` to
 * the worktree's HEAD when it is only behind, otherwise refuse and say exactly why and how to resolve it.
 */
function repairBehindContractBranch(dir: string, wtPath: string, from: string, to: string, expected: string, remote: string): BranchRepair {
  const head = headSha(wtPath);
  const toTip = gitOk(dir, ['rev-parse', '--verify', '-q', `refs/heads/${to}`]);
  const elsewhere = worktrees(dir).find((w) => w.branch === to && !w.prunable && !sameDir(w.path, wtPath));
  const named = to !== expected ? ` (expected name: \`${expected}\`)` : '';
  if (elsewhere) {
    return {
      kind: 'refused', from, to, local: head, toTip, worktree: wtPath,
      reason: `the ticket's worktree is on \`${from}\` (at \`${head}\`), but the contract branch \`${to}\` is checked out in another worktree, \`${elsewhere.path}\`, so the runner cannot move it${named}`,
      fix: `git -C ${elsewhere.path} switch --detach   # or: git worktree remove ${elsewhere.path}`,
    };
  }
  if (!head || !toTip || !isAncestor(dir, toTip, head)) {
    const counts = toTip && head ? gitOk(dir, ['rev-list', '--left-right', '--count', `${to}...${head}`])?.split(/\s+/).map(Number) : undefined;
    const sides = counts && counts.length === 2
      ? `\`${to}\` holds ${counts[0]} commit${counts[0] === 1 ? '' : 's'} the worktree's HEAD lacks, and HEAD holds ${counts[1]} that \`${to}\` lacks`
      : `the two could not be compared`;
    return {
      kind: 'refused', from, to, local: head, toTip, worktree: wtPath,
      reason: `the ticket's worktree is on \`${from}\` at \`${head}\` and the contract branch \`${to}\` is at \`${toTip}\`: ${sides}. Nothing was moved or deleted${named}`,
      fix: `git -C ${wtPath} merge ${to}   # resolve any conflict, commit, run the suite`,
    };
  }
  try {
    git(dir, ['branch', '-f', to, head]);
    git(wtPath, ['switch', to]);
  } catch (e) {
    return {
      kind: 'refused', from, to, local: head, toTip,
      reason: `the ticket's worktree is on \`${from}\` at \`${head}\`; \`${to}\` is only behind it, but moving the worktree onto it failed: ${(e as Error).message}`,
      fix: `git -C ${wtPath} switch ${to}`, worktree: wtPath,
    };
  }
  // The remote contract branch, when there is one, is where `to` pushes; the delete below is safe because `from`
  // and `to` are now the same commit.
  gitOk(wtPath, ['branch', '--set-upstream-to', `${remote}/${to}`, to]);
  gitOk(dir, ['branch', '-D', from]);
  return { kind: 'renamed', from, to };
}

/**
 * After a renamed branch is on the remote: say so, and remove the misnamed remote branch only when it sits at
 * the same tip (a plain `push --delete`, never a force). At a different tip it is left and mentioned.
 */
async function announceRename(i: HandoffGuardInput, ticketId: string, r: Extract<BranchRepair, { kind: 'renamed' }>, sha: string, remote: string, log: Record<string, unknown>): Promise<void> {
  let remoteNote: string;
  const tip = remoteTip(i.dir, remote, r.from);
  if (tip === null) remoteNote = `Could not ask \`${remote}\` about \`${r.from}\`, so any copy of it there was left in place.`;
  else if (!tip) remoteNote = `\`${r.from}\` was never on \`${remote}\`.`;
  else if (tip === sha) {
    try {
      git(i.dir, ['push', remote, '--delete', r.from]);
      remoteNote = `The misnamed \`${remote}/${r.from}\` was at the same tip and has been deleted.`;
    } catch (e) {
      remoteNote = `\`${remote}/${r.from}\` is at the same tip but could not be deleted: ${(e as Error).message}`;
    }
  } else remoteNote = `\`${remote}/${r.from}\` is at \`${tip}\`, a different tip than the renamed branch, and was left in place.`;
  await i.writer.postEvent(ticketId,
    `The runner renamed the local branch \`${r.from}\` to \`${r.to}\` (the contract name) and pushed it to \`${remote}\` at ${sha}: the ${i.role} run built this ticket on a branch with another name, which QA and the release phase cannot find. ${remoteNote}`,
    i.seatId, 'renamed_by_runner').catch((e: unknown) => i.log.warn(`renamed, but the note failed to post: ${(e as Error).message}`, log));
}

/**
 * Whether the runner may complete this bounce by pushing: the branch exists
 * locally and the remote lacks it or is strictly behind it. Anything else (the
 * remote moved, no local branch) is for the seat or a person.
 */
export function pushableBounce(dir: string, v: Extract<HandoffVerdict, { kind: 'bounce' }>): v is Extract<HandoffVerdict, { kind: 'bounce' }> & { branch: string; local: string } {
  if (!v.branch || !v.local) return false;
  return !v.origin || isAncestor(dir, v.origin, v.local);
}

/** What `crew run --dry-run` prints for a hand-off the runner would complete, or `null` when there is none. */
export function describeHandoffPush(dir: string, cfg: EffectiveRepoConfig, ticket: BranchLookupTicket, role?: string): string | null {
  const v = inspectHandoff(dir, cfg, ticket, role);
  return v.kind === 'bounce' && pushableBounce(dir, v) ? `would push ${v.branch} to ${v.remote}` : null;
}

/**
 * CREW-3686: a short fingerprint of what a bounce found. Two bounces with the same one, in a row, mean the seat
 * was dispatched again and changed nothing the guard looks at.
 */
export function bounceSignature(...parts: Array<string | null | undefined>): string {
  return createHash('sha256').update(parts.map((p) => p ?? '').join('\n')).digest('hex').slice(0, 12);
}
const SIGNATURE_RE = /Bounce signature: `([0-9a-f]{12})`/;
const signatureLine = (sig: string): string => `Bounce signature: \`${sig}\``;

/** The paragraph a second identical bounce opens with: the earlier attempt changed nothing, so say what to change. */
function repeatParagraph(what: string, change: string): string {
  return `**This is the second bounce for exactly the same state.** The run since the last note changed nothing the guard checks: ${what}. Repeating the same hand-off will bounce again, and a third identical bounce parks this ticket for a person. ${change}\n\n`;
}

export function bounceComment(v: Extract<HandoffVerdict, { kind: 'bounce' }>, shipName: string | undefined, pushError?: string, repeat?: { sig: string; second: boolean }): string {
  const again = repeat?.second
    ? repeatParagraph(
      `the local HEAD is still ${v.local ? `\`${v.local}\`` : '(no local branch)'} and \`${v.remote}\` is still ${v.origin ? `\`${v.origin}\`` : '(without the branch)'}`,
      `Change it: run \`git rev-parse HEAD\` and \`git ls-remote ${v.remote} ${v.branch ?? '<branch>'}\` in the worktree, push the commit that is missing, and if git refuses the push, set \`needs_info\` quoting its error instead of handing off again.`)
    : '';
  return `${HANDOFF_BOUNCED_MARKER}
${repeat ? `\n${signatureLine(repeat.sig)}\n` : ''}
${again}
**Hand-off bounced: the branch is not on \`${v.remote}\` at the tip this ticket was built to.**

${shipName ? `Ship: ${shipName}\n` : ''}Local HEAD: ${v.local ? `\`${v.local}\`` : '(no local branch)'}
\`${v.remote}\`: ${v.origin ? `\`${v.origin}\`` : v.branch ? '(branch missing)' : '(no branch to look for)'}

${v.reason[0]!.toUpperCase()}${v.reason.slice(1)}. ${pushError ? ` The runner tried a plain push and git refused it: \`${pushError}\`.` : ''} Set back to \`in_progress\`, still held by this ship; push with a plain \`git push --set-upstream ${v.remote} <branch>\` (never \`--force\`) and set \`fixed\` again. Your brief authorizes this push: it is the hand-off, not a release, so do it now rather than asking for permission.`;
}

/**
 * CREW-3686: the note for a worktree on a misnamed branch the runner would not repair. It says what is true of
 * the branches (never that the remote lacks one, never "push"): both names, both tips, what the remote contract
 * branch is at, and the commands that resolve it.
 */
export function refusalComment(
  r: Extract<BranchRepair, { kind: 'refused' }>, remote: string, remoteContractTip: string | null, shipName: string | undefined,
  repeat: { sig: string; second: boolean },
): string {
  const remoteLine = remoteContractTip === null ? '(could not be asked)' : remoteContractTip ? `\`${remoteContractTip}\`` : '(no such branch)';
  const again = repeat.second
    ? repeatParagraph(
      `the worktree is still on \`${r.from}\` at ${r.local ? `\`${r.local}\`` : '(unknown)'} and \`${r.to}\` is still at ${r.toTip ? `\`${r.toTip}\`` : '(not local)'}`,
      `Run the commands below; handing off again without them leaves this exactly as it is.`)
    : '';
  return `${HANDOFF_BOUNCED_MARKER}

${signatureLine(repeat.sig)}

**Hand-off bounced: the ticket's worktree is on \`${r.from}\`, not on the contract branch \`${r.to}\`, and the runner could not rename it safely.**

${shipName ? `Ship: ${shipName}\n` : ''}Worktree branch \`${r.from}\`: ${r.local ? `\`${r.local}\`` : '(unknown)'}
Contract branch \`${r.to}\` (local): ${r.toTip ? `\`${r.toTip}\`` : '(not a local branch)'}
\`${remote}/${r.to}\`: ${remoteLine}

${again}${r.reason[0]!.toUpperCase()}${r.reason.slice(1)}.${r.fix ? `\n\nResolve it with:\n\n\`\`\`\n${r.fix}\n\`\`\`\n\nthen set \`fixed\` again: the runner moves \`${r.to}\` to the worktree's HEAD, switches the worktree onto it and pushes it as a plain fast-forward.` : ''} Nothing was forced and no commit was discarded. Set back to \`in_progress\`, still held by this ship.`;
}

/**
 * CREW-3686: how many bounces in a row, newest first, carry `sig`. A bounce of another kind (no signature, or a
 * different one) ends the run, so a seat that changed something starts counting again.
 */
async function identicalBounces(i: Pick<HandoffGuardInput, 'writer'>, ticketRow: string, sig: string): Promise<number> {
  if (!i.writer.events) return 0;
  const evs = (await i.writer.events('bounced').catch(() => [] as RunnerEvent[]))
    .filter((e) => e.record_id === ticketRow)
    .sort((a, b) => (b.occurred_at ?? b.created_at ?? '').localeCompare(a.occurred_at ?? a.created_at ?? ''));
  let n = 0;
  for (const e of evs) {
    if (SIGNATURE_RE.exec(e.message ?? '')?.[1] !== sig) break;
    n++;
  }
  return n;
}

export { EVENT_MESSAGE_LIMIT };

/** A note is held under this, a margin below the limit. */
const NOTE_BUDGET = 4800;

/** `note` cut to the budget, with the cut said aloud, for notes that embed text we do not control (git output, ticket text). */
export function boundNote(note: string, budget = NOTE_BUDGET): string {
  if (note.length <= budget) return note;
  const tail = '\n\n(note cut: it was longer than the event log accepts)';
  return note.slice(0, budget - tail.length) + tail;
}

/**
 * CREW-3307: post a guard note to the event log; when that is refused, post it
 * as a comment from the seat instead. Returns whether either route landed. The
 * HTTP status and the tracker's reason go to the log either way, so a dropped
 * note is never a bare "failed to post".
 */
async function deliverNote(
  i: Pick<HandoffGuardInput, 'writer' | 'seatId' | 'log'>, ticketId: string, note: string, type: string, log: Record<string, unknown>,
): Promise<boolean> {
  const body = boundNote(note);
  try {
    await i.writer.postEvent(ticketId, body, i.seatId, type);
    return true;
  } catch (e) {
    const eventWhy = (e as Error).message;
    if (!i.writer.postComment) {
      i.log.warn(`the ${type} note could not be posted: ${eventWhy}`, log);
      return false;
    }
    try {
      await i.writer.postComment(ticketId, body, i.seatId);
      i.log.warn(`the ${type} note was refused by the event log (${eventWhy}); posted it as a comment instead`, log);
      return true;
    } catch (c) {
      i.log.warn(`the ${type} note could not be posted as an event (${eventWhy}) or as a comment (${(c as Error).message})`, log);
      return false;
    }
  }
}

export interface HandoffWriter {
  ticket(id: string): Promise<Ticket>;
  updateTicket(id: string, patch: Record<string, unknown>): Promise<unknown>;
  postEvent(ticketId: string, body: string, memberId: string, type?: string, extra?: Record<string, unknown>): Promise<void>;
  /** CREW-3307: where a bounce note goes when the event log refuses it; absent in a writer that cannot comment. */
  postComment?(ticketId: string, body: string, memberId: string): Promise<void>;
  /** Event-log reader (CREW-1973); absent in a writer that cannot read it, which then skips the takeover check. */
  events?(type: string): Promise<RunnerEvent[]>;
  /** Comment reader (CREW-2600); absent in a writer that cannot read it, which then skips the acceptance check. */
  comments?(limit?: number): Promise<Comment[]>;
  /** Status changes from the event log (CREW-4923); absent in a writer that cannot read it. */
  statusChanges?(limit?: number): Promise<StatusChange[]>;
}

export interface HandoffLog {
  emit(msg: string, extra?: Record<string, unknown>): unknown;
  warn(msg: string, extra?: Record<string, unknown>): unknown;
}

export type HandoffOutcome =
  | { kind: 'not-handed-off' }
  | { kind: 'pushed'; sha: string }
  /** `retry`: the check did not happen for a passing reason (the board or remote was unreachable). */
  | { kind: 'unverified'; why: string; retry?: boolean }
  | { kind: 'bounced' }
  /** CREW-3774: a `build_failed` hand-back answered with no change; the ticket went back to `verified`. */
  | { kind: 'restored' }
  /** CREW-4682: a pull request feedback round answered with no commit; the ticket went back to the review status. */
  | { kind: 'answered' }
  | { kind: 'failed'; why: string; retry?: boolean };

export interface HandoffGuardInput {
  writer: HandoffWriter;
  contract: Contract;
  /** The ticket row the run worked. */
  ticketId: string;
  role: string;
  dir: string;
  cfg: EffectiveRepoConfig;
  /** The seat that ran: restored as assignee when the session cleared it. */
  seatId: string;
  /** This ship's name and Ships row (`undefined` when the workspace has no hold column). */
  shipName?: string;
  hold?: { column: string; shipId: string };
  /** ISO time this run started: a `taken_over` event newer than it, naming another ship, means this run no longer owns the ticket. */
  since?: string;
  /** CREW-3686: the person a ticket is parked with when the same bounce repeats; unset leaves it unassigned. */
  parkTo?: string;
  /** CREW-3033: the remote URL to ask instead of `dir`, for a run whose clone lived in a sandbox that is already deleted. */
  origin?: string;
  /** CREW-3255: where to record the pushed branch's web page; absent when the Issues table has no `branch_url` column. */
  branchLink?: BranchLink;
  log: HandoffLog;
}

/** The Issues column that takes the pushed branch's web page, and how to build it (null: leave the column empty). */
export interface BranchLink { column: string; url(branch: string): string | null }

/** Posts the `pushed` event and, where the table has the column, records the branch's web page beside it. */
async function postPushed(i: HandoffGuardInput, ticketId: string, sha: string, remote: string, branch: string, log: Record<string, unknown>): Promise<void> {
  await i.writer.postEvent(ticketId, pushedEventBody(sha, remote, branch), i.seatId, 'pushed', pushedEventExtra(i.dir, remote, i.cfg.branch.base, sha, branch, i.cfg.release.footprintHolds === true));
  const url = i.branchLink?.url(branch);
  if (!i.branchLink || !url) return;
  try {
    await i.writer.updateTicket(ticketId, { [i.branchLink.column]: url });
  } catch {
    i.log.warn(`pushed, but the branch link could not be recorded`, log);
  }
}

/** Whether another ship took this ticket over after `since` (CREW-1973). */
async function takenOverSince(i: HandoffGuardInput, ticketRow: string): Promise<boolean> {
  if (!i.since || !i.writer.events) return false;
  const from = Date.parse(i.since);
  const evs = await i.writer.events('taken_over');
  return evs.some((e) => {
    if (e.record_id !== ticketRow) return false;
    if (Date.parse(e.occurred_at ?? e.created_at ?? '') < from) return false;
    const by = / by (.+?); /.exec(e.message ?? '')?.[1];
    return !!by && by !== i.shipName;
  });
}

/** The acceptance lines the hand-off check found unquoted, and the time of the comment it judged (`null`: the seat had none). */
export interface AcceptanceGap { missing: string[]; judged: string | null; all: string[] }

/**
 * CREW-2600: the acceptance lines the seat's hand-off comment does not quote, or
 * `null` when the check does not apply (no Acceptance section, or a writer that
 * cannot read comments) or the hand-off passes.
 *
 * CREW-2962: the hand-off may be followed by a short note in a later run ("the
 * hand-off above stands"), so judging only the newest comment bounced a complete
 * hand-off. The candidates are the seat's comments posted since the run began
 * (`since`), or the newest one when there are none; the check passes when any
 * one of them quotes every line. When none does, the gap reported is the
 * candidate's with the fewest lines missing (newest on a tie), and `judged`
 * names its time. A seat with no comment at all misses every line.
 */
async function missingAcceptance(i: HandoffGuardInput, t: Ticket): Promise<AcceptanceGap | null> {
  const lines = acceptanceLines(t.description);
  if (lines.length === 0 || !i.writer.comments) return null;
  const cc = i.contract.comments;
  const mine = (await i.writer.comments())
    .map((c) => c as unknown as Record<string, unknown>)
    .filter((r) => r[cc.parent] === t.id && r[cc.author] === i.seatId)
    .sort((a, b) => String(a[cc.createdAt] ?? '').localeCompare(String(b[cc.createdAt] ?? '')));
  const from = i.since ? Date.parse(i.since) : NaN;
  const recent = Number.isNaN(from) ? [] : mine.filter((r) => Date.parse(String(r[cc.createdAt] ?? '')) >= from);
  const candidates = recent.length > 0 ? recent : mine.slice(-1);
  if (candidates.length === 0) return { missing: lines, judged: null, all: lines };
  let best: AcceptanceGap | null = null;
  for (const c of candidates) {
    const missing = unquotedAcceptance(lines, String(c[cc.body] ?? ''));
    if (missing.length === 0) return null;
    if (!best || missing.length <= best.missing.length) best = { missing, judged: String(c[cc.createdAt] ?? '') || null, all: lines };
  }
  return best;
}

export function acceptanceBounceComment(missing: string[], shipName: string | undefined, judged?: string | null, all: string[] = []): string {
  // CREW-3307: the checklist block already names every line, so a hand-off that quoted none does not list them twice.
  const quotedNone = all.length > 0 && missing.length >= all.length;
  const build = (cut: number): string => {
    const shown = (ls: string[]): string[] => {
      const kept = cut > 0 ? ls.slice(0, Math.max(1, ls.length - cut)).map((l) => (l.length > 200 ? `${l.slice(0, 200)}…` : l)) : ls;
      return kept.length < ls.length ? [...kept, `(… ${ls.length - kept.length} more in the ticket's Acceptance section)`] : kept;
    };
    const head = `${ACCEPTANCE_BOUNCED_MARKER}

**Hand-off bounced: the hand-off comment does not quote every line of the ticket's Acceptance section.**

${shipName ? `Ship: ${shipName}\n\n` : ''}${judged ? `Judged the comment posted at ${judged}; no comment this run quoted every line.\n\n` : 'This seat has no comment on the ticket.\n\n'}`;
    const list = quotedNone ? '' : `Not quoted verbatim:\n${shown(missing).map((l) => `- ${l}`).join('\n')}\n\n`;
    const act = `Set back to \`in_progress\`. Post a comment that lists every Acceptance line verbatim, each followed by the test, command or manual check that exercised it in this run and its result (a line you could not exercise is listed with the reason, never omitted), then set \`fixed\` again. The branch is already pushed.`;
    const block = all.length > 0
      ? `\n\n${quotedNone ? 'No line was quoted. ' : ''}Copy this block into the comment and fill in each result:\n\n\`\`\`\n${acceptanceChecklistBlock(shown(all))}\n\`\`\``
      : '';
    return `${head}${list}${act}${block}`;
  };
  // Shorten the lists (never the instruction) until the note fits the event log.
  const most = Math.max(all.length, missing.length);
  for (let cut = 0; cut < most; cut++) {
    const note = build(cut === 0 ? 0 : cut);
    if (note.length <= NOTE_BUDGET) return note;
  }
  return boundNote(build(most));
}

/** The runner's own plain fast-forward push of a bounced branch, re-checked afterwards. Never forced. */
function pushForSeat(
  i: HandoffGuardInput, t: Ticket, v: Extract<HandoffVerdict, { kind: 'bounce' }> & { branch: string },
): { again?: Extract<HandoffVerdict, { kind: 'pushed' }>; error?: string } {
  const wt = worktrees(i.dir).find((w) => w.branch === v.branch);
  try {
    pushBranchUpstream(wt?.path ?? i.dir, v.remote, v.branch);
    const again = inspectHandoff(i.dir, i.cfg, t, i.role);
    if (again.kind === 'pushed') return { again };
    return { error: `the push succeeded but ${again.kind === 'bounce' ? again.reason : again.why}` };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

/**
 * Run after a dev/design session ends. A ticket not at `fixed` (or already
 * claimed past it) is none of this guard's business (the session is mid-work, parked at `needs_info`, ...).
 * Non-fatal throughout: a tracker blip here must not fail a run that already
 * finished its work.
 */
export async function enforceHandoff(i: HandoffGuardInput): Promise<HandoffOutcome> {
  try {
    const t = await i.writer.ticket(i.ticketId);
    const st = i.contract.statuses;
    const log = { ticket: t.issue_id, step: 'handoff' };
    // CREW-1729: QA may claim a `fixed` ticket in the seconds before this guard
    // reads it, so a status past the hand-off means the hand-off already happened.
    const claimed = [st.verifying, st.verified, st.deployed].some((s) => s && t.status === s);
    if (t.status !== st.handoff && !claimed) {
      i.log.emit(`${displayKey(t)} is at ${t.status}, not handed off — nothing to check`, log);
      return { kind: 'not-handed-off' };
    }

    // CREW-3384: a worktree built on a branch with the wrong name is renamed to the contract name first.
    const repair: BranchRepair = i.origin ? { kind: 'none' } : repairMisnamedBranch(i.dir, i.cfg, t, i.role);
    const renamed = repair.kind === 'renamed' ? repair : null;
    if (renamed) i.log.warn(`${displayKey(t)}: renamed the misnamed branch ${renamed.from} to ${renamed.to}`, log);
    const refusal = repair.kind === 'refused' ? repair : null;
    // CREW-3686: a hand-off already on the remote at HEAD is never bounced for a local name.
    const refusedTip = refusal && !i.origin ? remoteTip(i.dir, i.cfg.branch.remote, refusal.to) : null;
    const mismatch = refusal && refusedTip && refusedTip === refusal.local ? refusal : null;
    const v: HandoffVerdict = mismatch
      ? { kind: 'pushed', branch: mismatch.to, sha: refusedTip!, remote: i.cfg.branch.remote }
      : refusal
        ? { kind: 'bounce', branch: null, remote: i.cfg.branch.remote, local: refusal.local, origin: refusedTip || null, reason: refusal.reason }
        : i.origin ? inspectRemoteHandoff(i.origin, i.cfg, t, i.role) : inspectHandoff(i.dir, i.cfg, t, i.role);
    if (v.kind === 'unverified') {
      i.log.warn(`${displayKey(t)} is at ${t.status} but the push was not checked: ${v.why}`, log);
      return { kind: 'unverified', why: v.why, retry: true };
    }
    if (v.kind === 'pushed' && !claimed && i.writer.events && await restoreVerifiedIfUnchanged(i.writer, t, v.sha, i.contract, i.seatId, i.hold)) {
      i.log.emit(`${displayKey(t)}: the build_failed hand-back was answered with no change (tip ${v.sha.slice(0, 7)} is what QA verified) — back at ${i.contract.statuses.verified}`, log);
      return { kind: 'restored' };
    }
    // CREW-4682: a ticket carrying a pull request feedback round is judged by the lane's per-item outcome, not the acceptance checklist.
    let roundRun = false;
    if (v.kind === 'pushed' && !claimed) {
      const settled = await settleRound({ writer: i.writer, contract: i.contract, ticket: t, tip: v.sha, seatId: i.seatId, hold: i.hold, since: i.since });
      if (settled.kind === 'answered') {
        i.log.emit(`${displayKey(t)}: the feedback round was answered with no change (tip ${v.sha.slice(0, 7)} is what QA verified) — back at ${i.contract.statuses.reviewing}`, log);
        return { kind: 'answered' };
      }
      if (settled.kind === 'missing') {
        const heldNow = i.hold ? t[i.hold.column] : undefined;
        if ((i.hold && heldNow && heldNow !== i.hold.shipId) || await takenOverSince(i, t.id)) {
          i.log.warn(`${displayKey(t)} is held by another ship now — the feedback round check is stale, left alone`, log);
          return { kind: 'unverified', why: 'ticket is held by another ship' };
        }
        if (!await deliverNote(i, t.id, settled.note, 'bounced', log)) return { kind: 'unverified', why: 'the feedback round bounce note could not be posted', retry: true };
        await i.writer.updateTicket(t.id, {
          status: i.contract.statuses.building, assignee_id: i.seatId, ...(i.hold && !heldNow ? { [i.hold.column]: i.hold.shipId } : {}),
        });
        i.log.warn(`${displayKey(t)} bounced back to ${i.contract.statuses.building}: no readable feedback round outcome`, log);
        return { kind: 'bounced' };
      }
      roundRun = settled.kind === 'changed';
    }
    if (v.kind === 'pushed' && !claimed && !roundRun) {
      const gap = await missingAcceptance(i, t);
      if (gap) {
        const heldNow = i.hold ? t[i.hold.column] : undefined;
        if ((i.hold && heldNow && heldNow !== i.hold.shipId) || await takenOverSince(i, t.id)) {
          i.log.warn(`${displayKey(t)} is held by another ship now — the acceptance check is stale, left alone`, log);
          return { kind: 'unverified', why: 'ticket is held by another ship' };
        }
        // CREW-3307: the explanation lands first. A bounce nobody can read leaves the seat re-dispatched into
        // the same hand-off, so with no way to say why, the ticket stays at the hand-off for QA.
        if (!await deliverNote(i, t.id, acceptanceBounceComment(gap.missing, i.shipName, gap.judged, gap.all), 'bounced', log)) {
          i.log.warn(`${displayKey(t)} lacks the acceptance checklist but the bounce note could not be delivered — left at ${t.status}, guard outcome unverified`, log);
          return { kind: 'unverified', why: 'the acceptance bounce note could not be posted', retry: true };
        }
        await i.writer.updateTicket(t.id, {
          status: i.contract.statuses.building,
          // CREW-2962: the hand-off may have assigned QA's seat; a bounce is the building seat's again.
          assignee_id: i.seatId,
          ...(i.hold && !heldNow ? { [i.hold.column]: i.hold.shipId } : {}),
        });
        i.log.warn(`${displayKey(t)} bounced back to ${i.contract.statuses.building}: hand-off comment lacks the acceptance checklist`, log);
        return { kind: 'bounced' };
      }
    }
    if (v.kind === 'pushed') {
      await postPushed(i, t.id, v.sha, v.remote, v.branch, log);
      if (renamed) await announceRename(i, t.id, renamed, v.sha, v.remote, log);
      if (mismatch) await i.writer.postEvent(t.id, `The hand-off stands: \`${v.remote}/${mismatch.to}\` is at the worktree's HEAD (${v.sha}). Only the local branch name is off, and the runner left it alone: ${mismatch.reason}.${mismatch.fix ? ` To tidy it: \`${mismatch.fix}\`.` : ''}`, i.seatId, 'branch_mismatch').catch((e: unknown) => i.log.warn(`the local branch mismatch note failed to post: ${(e as Error).message}`, log));
      i.log.emit(`${displayKey(t)} pushed at ${v.sha.slice(0, 7)} — handed on to QA`, log);
      return { kind: 'pushed', sha: v.sha };
    }

    // QA owns a claimed ticket: never pull it back to the building lane.
    // CREW-3384: a renamed branch still gets its push, claimed or not, but a claimed ticket is never pulled back.
    if (claimed) {
      if (renamed && pushableBounce(i.dir, v)) {
        const done = pushForSeat(i, t, v);
        if (done.again) {
          await postPushed(i, t.id, done.again.sha, done.again.remote, done.again.branch, log);
          await announceRename(i, t.id, renamed, done.again.sha, done.again.remote, log);
          return { kind: 'pushed', sha: done.again.sha };
        }
        i.log.warn(`${displayKey(t)} is at ${t.status} and its renamed branch could not be pushed: ${done.error}`, log);
        return { kind: 'failed', why: done.error ?? v.reason };
      }
      i.log.warn(`${displayKey(t)} is at ${t.status} but its branch is not on the remote at HEAD: ${v.reason}`, log);
      return { kind: 'failed', why: v.reason };
    }

    // CREW-1973: a bounce is only this ship's to write while it is still the
    // holder. A stale run whose hold was taken over must not undo the new
    // holder's hand-off (TABL-1967), and a ship with no local branch has
    // nothing of its own to compare against origin; the shape the bounce text
    // was written for is a local tip that is missing from, or ahead of, origin.
    const heldBy = i.hold ? t[i.hold.column] : undefined;
    if (i.hold && heldBy && heldBy !== i.hold.shipId) {
      i.log.warn(`${displayKey(t)} is held by another ship now — this run's hand-off check is stale, left alone`, log);
      return { kind: 'unverified', why: 'ticket is held by another ship' };
    }
    if (await takenOverSince(i, t.id)) {
      i.log.warn(`${displayKey(t)} was taken over by another ship during this run — left alone`, log);
      return { kind: 'unverified', why: 'ticket was taken over during this run' };
    }
    if (!v.local && !i.origin) {
      i.log.warn(`${displayKey(t)} has no local branch on this ship, so it is not this ship's hand-off to bounce: ${v.reason}`, log);
      return { kind: 'unverified', why: 'no local branch on this ship' };
    }
    let pushError: string | undefined;
    if (pushableBounce(i.dir, v)) {
      const done = pushForSeat(i, t, v);
      if (done.again) {
        const again = done.again;
        // A `pushed` event that cannot be written is a failed hand-off, not a crash: it goes down the bounce path.
        const posted = await postPushed(i, t.id, again.sha, again.remote, again.branch, log).then(() => null, (e: unknown) => (e as Error).message);
        if (posted !== null) pushError = posted;
        else {
          await i.writer.postEvent(t.id,
            `The runner pushed \`${again.branch}\` to \`${again.remote}\` on ${i.shipName ? `${i.shipName}'s` : 'this ship\'s'} behalf: the ${i.role} seat set \`${i.contract.statuses.handoff}\` without pushing. Plain fast-forward push.${i.cfg.hooks.ci_status ? ' The repo\'s `ci_status` hook was NOT run by the hand-off guard, so CI was not checked by the builder.' : ''}`,
            i.seatId, 'pushed_by_runner').catch((e: unknown) => i.log.warn(`pushed, but the note failed to post: ${(e as Error).message}`, log));
          if (renamed) await announceRename(i, t.id, renamed, again.sha, again.remote, log);
          i.log.emit(`${displayKey(t)}: pushed ${again.branch} to ${again.remote} on the seat's behalf at ${again.sha.slice(0, 7)} — handed on to QA`, log);
          return { kind: 'pushed', sha: again.sha };
        }
      } else pushError = done.error;
      if (pushError) i.log.warn(`${displayKey(t)}: the runner's own push failed: ${pushError}`, log);
    }
    // CREW-3686: the same bounce again is the runtime's signal the seat cannot act on the note.
    const sig = refusal
      ? bounceSignature('refused', refusal.from, refusal.to, refusal.local, refusal.toTip, v.origin)
      : bounceSignature(v.reason, v.branch, v.local, v.origin);
    const earlier = await identicalBounces(i, t.id, sig);
    if (earlier >= 2) {
      const diagnosis = refusal
        ? `${refusal.reason}. ${refusal.fix ? `The commands that resolve it: \`${refusal.fix}\`.` : ''}`
        : `${v.reason}. Local HEAD ${v.local ? `\`${v.local}\`` : '(none)'}, \`${v.remote}\` ${v.origin ? `\`${v.origin}\`` : '(without the branch)'}${pushError ? `; the runner's own plain push failed: \`${pushError}\`` : ''}.`;
      const parked = `${HANDOFF_BOUNCED_MARKER}\n\n**Parked: the same hand-off bounce happened ${earlier + 1} times in a row with nothing changing.**\n\n${diagnosis}\n\nNeeds a person to resolve the branch state above; set the status back to \`in_progress\` when done.`;
      if (await deliverNote(i, t.id, parked, 'bounce_parked', log)) {
        await i.writer.updateTicket(t.id, {
          status: i.contract.statuses.needsHuman,
          assignee_id: i.parkTo ?? null,
          ...(i.hold ? { [i.hold.column]: null } : {}),
        });
        i.log.warn(`${displayKey(t)} parked for a person: the same hand-off bounce ${earlier + 1} times in a row`, log);
        return { kind: 'bounced' };
      }
    }
    const repeat = { sig, second: earlier === 1 };
    const note = refusal
      ? refusalComment(refusal, v.remote, refusedTip, i.shipName, repeat)
      : bounceComment(v, i.shipName, pushError, repeat);
    if (!await deliverNote(i, t.id, note, 'bounced', log)) {
      i.log.warn(`${displayKey(t)}: ${v.reason}, but the bounce note could not be delivered — left at ${t.status}, guard outcome unverified`, log);
      return { kind: 'unverified', why: 'the bounce note could not be posted', retry: true };
    }
    await i.writer.updateTicket(t.id, {
      status: i.contract.statuses.building,
      assignee_id: i.seatId,
      ...(i.hold && !heldBy ? { [i.hold.column]: i.hold.shipId } : {}),
    });
    i.log.warn(`${displayKey(t)} bounced back to ${i.contract.statuses.building}: ${v.reason}`, log);
    return { kind: 'bounced' };
  } catch (e) {
    const why = describeGuardError(e, i.dir);
    i.log.warn(`could not check the hand-off: ${why}`, { step: 'handoff' });
    return { kind: 'failed', why, ...(TRANSPORT_FAILURE.test(why) ? { retry: true } : {}) };
  }
}

/**
 * CREW-3037: why a building run's ticket is no longer this ship's, or null.
 * Closed for good, or held by another ship while still in a building/approved
 * status. A hold by another ship at `fixed` onward is normal (QA's claim).
 */
export function lostTicketReason(t: Ticket, contract: Contract, myShipId?: string | null): string | null {
  if (closedStatuses(contract).includes(t.status)) return `the ticket is ${t.status}`;
  const holder = ticketHolderShipId(t, contract);
  const st = contract.statuses;
  if (holder && myShipId && holder !== myShipId && [st.building, st.approved].includes(t.status)) {
    return 'another ship holds the ticket now';
  }
  return null;
}

/**
 * The call every run site makes after `spawnAgent` returns. Only the building
 * seats hand work on, and only a run that actually claimed a ticket
 * (`workingId`) has one to check.
 */
export async function guardRunHandoff(
  route: Route, ship: Ship, tracker: Tracker, role: RoleName, workingId: string | null, log: HandoffLog,
  /** ISO time the run started; with it, hand-offs to tickets other than `workingId` are checked too (CREW-1759). */
  since?: string,
): Promise<HandoffOutcome | null> {
  // CREW-2363: any hand-off an earlier run could not write (tracker down) goes first.
  const replayed = await replayRoutePending(route, ship, tracker, log, role);
  // CREW-5065: and any check of an earlier one that the board could not answer.
  await replayRouteChecks(route, ship, tracker, log, role);
  const seen: { ticket?: string } = {};
  const outcome = await checkRunHandoff(route, ship, tracker, role, workingId, log, replayed, seen, since);
  if (workingId && (role === 'dev' || role === 'design')) {
    if (outcome && 'retry' in outcome && outcome.retry) {
      const now = new Date().toISOString();
      try {
        writePendingCheck(ship.stateDir, {
          version: 1, route: routeSlug(route.route), role, ticketRecordId: workingId, ...seen,
          ...(since ? { since } : {}), createdAt: now, attempts: 0, nextAttemptAt: now,
        });
        log.warn(`${seen.ticket ?? workingId}: the hand-off check did not complete and will be retried`, { ...seen, step: 'handoff' });
      } catch (e) {
        log.warn(`${seen.ticket ?? workingId}: could not save the hand-off check for a retry: ${(e as Error).message}`, { ...seen, step: 'handoff' });
      }
    } else removePendingCheck(ship.stateDir, workingId);
  }
  return outcome;
}

/**
 * Re-runs this route's unfinished hand-off checks (CREW-5065). Exported for the
 * daemon's own pass. A late check records and reviews the push but cleans
 * nothing up: by now QA or a newer run may be working in the same worktree
 * path, and other runs' hand-offs are newer than the old run's start, so no
 * strays are looked for either. Never throws.
 */
export async function replayRouteChecks(route: Route, ship: Ship, tracker: Tracker, log: HandoffLog, role?: string): Promise<void> {
  try {
    await replayPendingChecks({
      stateDir: ship.stateDir, route: routeSlug(route.route), role, log,
      run: (rec) => checkRunHandoff(route, ship, tracker, rec.role as RoleName, rec.ticketRecordId, log, [], {}, rec.since, true),
      note: async (rec, outcome) => {
        const seatId = route.resolved?.seats[rec.role as RoleName];
        if (!seatId) return;
        await tracker.postEvent(rec.ticketRecordId, `The hand-off check for the ${rec.role} run${rec.since ? ` started ${rec.since}` : ''} ran late: the board could not be reached when the run ended. Result: ${outcome.kind}.`, seatId);
      },
    });
  } catch (e) {
    log.warn(`could not replay pending hand-off checks: ${(e as Error).message}`, { step: 'handoff' });
  }
}

async function checkRunHandoff(
  route: Route, ship: Ship, tracker: Tracker, role: RoleName, workingId: string | null, log: HandoffLog,
  replayed: string[], seen: { ticket?: string }, since?: string, late = false,
): Promise<HandoffOutcome | null> {
  if (!workingId || (role !== 'dev' && role !== 'design' && role !== 'qa')) return null;
  const seatId = route.resolved?.seats[role];
  if (!seatId) return null;
  let checkoutDir: string | undefined;
  try {
    const t = await tracker.ticket(workingId);
    seen.ticket = displayKey(t);
    const resolved = repoConfigFor(route, t);
    if (!resolved) return null;
    const { target, cfg } = resolved;
    checkoutDir = target.dir;
    // CREW-4448: the symbol service folder goes with the run's worktree.
    const number = /(\d+)$/.exec(t.issue_id)?.[1];
    const dropIntel = (): void => { if (number) removeIntelDir(ship.stateDir, route.route, number); };
    // CREW-3037: a run whose ticket closed, or was re-claimed by another ship, while it ran has
    // nothing to hand on: say why once and touch neither the board nor the branch.
    const lost = lostTicketReason(t, tracker.contract, (await tracker.claimAffinity())?.shipId);
    if (lost && role !== 'qa') {
      log.warn(`${displayKey(t)}: run ended without a push — ${lost}`, { ticket: t.issue_id, step: 'handoff' });
      return { kind: 'unverified', why: lost };
    }
    // CREW-1405: QA hands nothing on (it verifies or bounces), and its hard
    // limits forbid `crew drop`, so the runner retires the worktree a QA run cut
    // with `crew worktree NNN` once the run ends. Same rules as a hand-off:
    // a `handoff` hook's worktree stays, a dirty or unpushed one is never removed.
    if (role === 'qa') {
      await retireRunWorktree(tracker, target.dir, cfg, t, role, seatId, ship.name, log, dropIntel);
      return null;
    }
    const affinity = await tracker.claimAffinity();
    // CREW-3033: a sandboxed run's clone went with the sandbox, so its push is asked of the remote.
    const origin = ship.runner === 'sandbox' ? sandboxOriginFor(route, target.name) : undefined;
    if (ship.runner === 'sandbox' && !origin) {
      log.warn(`${displayKey(t)}: the push was not checked: this ship cannot place the remote of ${target.name}`, { ticket: t.issue_id, step: 'handoff' });
      return null;
    }
    // The replay just handed this very ticket on and posted its `pushed` event.
    const outcome: HandoffOutcome = replayed.includes(workingId) ? { kind: 'pushed', sha: '' } : await enforceHandoff({
      writer: tracker, contract: tracker.contract, ticketId: workingId, role, dir: target.dir, cfg,
      seatId, shipName: ship.name, parkTo: route.resolved?.operator, hold: affinity ? { column: affinity.column, shipId: affinity.shipId } : undefined, since, log,
      ...(await branchLinkFor(tracker, {
        remote: target.remote ?? (t.repo_id ? route.resolved?.repoRemotes?.[t.repo_id] : undefined),
        forgeHost: target.forgeHost ?? (t.repo_id ? route.resolved?.repoForgeHosts?.[t.repo_id] : undefined),
      })),
      ...(origin ? { origin } : {}),
    });
    // CREW-4875: the opt-in review step. Never throws, never changes the outcome.
    // A replayed hand-off (no sha here) had its review requested by the replay.
    if (outcome.kind === 'pushed' && outcome.sha && (role === 'dev' || role === 'design')) {
      await reviewAfterPush(route, ship, tracker, t, target, cfg, seatId, outcome.sha, !!origin, log);
    }
    if (origin || late) {
      // Sandboxed: the run's worktree and branch went with the sandbox. Late (CREW-5065): the worktree may be someone else's by now.
    } else if (outcome.kind === 'pushed' || outcome.kind === 'answered') await retireRunWorktree(tracker, target.dir, cfg, t, role, seatId, ship.name, log, dropIntel);
    else {
      // CREW-2528: a run that cut a branch from the base and committed nothing leaves no branch behind.
      const branch = existingBranchForTicket(target.dir, cfg, t, role);
      if (branch && dropEmptyRunBranch(target.dir, cfg, branch)) {
        dropIntel();
        log.emit(`${displayKey(t)}: dropped ${branch} — the run made no commits beyond ${cfg.branch.base}`, { ticket: t.issue_id, step: 'handoff' });
      }
    }
    if (!late && since && !origin) await guardRunStrays(route, ship, tracker, role, workingId, since, log);
    return outcome;
  } catch (e) {
    const why = describeGuardError(e, checkoutDir);
    log.warn(`could not check the hand-off: ${why}`, { ticket: seen.ticket, step: 'handoff' });
    return { kind: 'failed', why, ...(TRANSPORT_FAILURE.test(why) ? { retry: true } : {}) };
  }
}

/** Whether the review gate covers the ticket (CREW-5000): it is reviewed after `verified`, not before QA. */
export async function reviewIsGated(
  route: Route, tracker: Pick<Tracker, 'contract' | 'reviewColumns' | 'projectWorkModes'>, cfg: EffectiveRepoConfig,
  forgeHost: string | undefined, ticket: Ticket,
): Promise<boolean> {
  const host = forgeHost ?? (ticket.repo_id ? route.resolved?.repoForgeHosts?.[ticket.repo_id] : undefined);
  return reviewGateApplies(cfg, tracker.contract, host, (await tracker.reviewColumns()).verifiedSha)
    && modeOf(ticket, { modes: await tracker.projectWorkModes(), agentAssignees: new Set<string>() }) === 'automatic';
}

/**
 * CREW-4875: opens the pull request and requests the review for a ticket the route selected.
 * Called wherever a building seat's push is recorded. Never throws.
 */
export async function reviewAfterPush(
  route: Route, ship: Ship, tracker: Tracker, ticket: Ticket, target: { dir: string; name: string; remote?: string; forgeHost?: string },
  cfg: EffectiveRepoConfig, seatId: string, sha: string, sandboxed: boolean, log: HandoffLog,
): Promise<void> {
  if (!route.prReview) return;
  try {
    const fresh = await tracker.ticket(ticket.id);
    const cols = await tracker.linkColumns();
    // CREW-5000: an automatic-mode ticket the gate covers is reviewed after `verified`, not here.
    const gated = await reviewIsGated(route, tracker, cfg, target.forgeHost, fresh);
    const res = await reviewAtHandoff({
      gated,
      settings: route.prReview, contract: tracker.contract, ticket: fresh, hasPrUrlColumn: cols.prUrl, writer: tracker, labelNames: (ids) => tracker.labelNames(ids), seatId,
      forges: ship.forges, stateDir: ship.stateDir,
      host: target.forgeHost ?? (ticket.repo_id ? route.resolved?.repoForgeHosts?.[ticket.repo_id] : undefined),
      remote: target.remote ?? (ticket.repo_id ? route.resolved?.repoRemotes?.[ticket.repo_id] : undefined),
      branch: pushedBranchForTicket(cfg, fresh), base: cfg.branch.base, sha,
      title: `${displayKey(fresh)}: ${fresh.title ?? ''}`.trim(),
      ...(cfg.hooks.pr && !sandboxed ? { runPrHook: async (env: Record<string, string>) => {
        const r = await runScript(cfg.hooks.pr!, { cwd: target.dir, env, shell: resolveShell(cfg.shell ?? ship.shell) });
        return { code: r.code, output: r.output };
      } } : {}),
    });
    if (res.kind === 'done') log.emit(`${displayKey(fresh)}: pull request review ${res.prUrl ?? 'skipped'}${res.notes.length ? ` (${res.notes.length} note${res.notes.length === 1 ? '' : 's'})` : ''}`, { ticket: ticket.issue_id, step: 'review' });
  } catch (e) {
    const reason = (e as Error).message;
    log.warn(`${displayKey(ticket)}: pull request review step failed: ${reason}`, { ticket: ticket.issue_id, step: 'review' });
    // CREW-5061: a log line on one ship is invisible to QA and the operator.
    try {
      await tracker.postComment(ticket.id, `Pull request review step failed, so no review was requested for ${sha.slice(0, 8)}; the ticket goes on to QA as usual.\n\n- ${reason.split('\n')[0]}`, seatId);
    } catch (c) {
      log.warn(`${displayKey(ticket)}: the review failure could not be posted on the ticket: ${(c as Error).message}`, { ticket: ticket.issue_id, step: 'review' });
    }
  }
}

/** CREW-3255: the `branchLink` input for a checkout, when the Issues table has the column and the Repos row names a remote. */
async function branchLinkFor(
  tracker: Pick<Tracker, 'linkColumns' | 'contract'>, target: { remote?: string; forgeHost?: string },
): Promise<{ branchLink?: BranchLink }> {
  try {
    if (!target.remote || !(await tracker.linkColumns()).branchUrl) return {};
  } catch { return {}; }
  return { branchLink: { column: tracker.contract.columns.branchUrl, url: (b) => branchWebUrl(target.forgeHost, target.remote, b) } };
}

/**
 * CREW-1385: the run's worktree has no reader once its branch is verifiably on
 * the remote, so it is removed — except where the repo's `handoff` hook keeps a
 * server up for QA, in which case it stays and the serving ship is recorded on
 * the ticket (as an event; the workspace has no `serving_ship_id` column to
 * write, and adding one is the operator's call). Non-fatal.
 */
async function retireRunWorktree(
  tracker: Tracker, dir: string, cfg: EffectiveRepoConfig, t: Ticket, role: string,
  seatId: string, shipName: string, log: HandoffLog, onRemoved: () => void,
): Promise<void> {
  try {
    const branch = existingBranchForTicket(dir, cfg, t, role);
    if (!branch) return;
    const o = await finishRunWorktree(dir, cfg, branch);
    const at = { ticket: t.issue_id, step: 'handoff' };
    if (o.kind === 'removed') {
      onRemoved();
      log.emit(`${displayKey(t)}: removed the run's worktree ${o.path} — the branch is on ${cfg.branch.remote}`, at);
    } else if (o.kind === 'kept-handoff') {
      log.emit(`${displayKey(t)}: kept worktree ${o.path} — this repo's handoff hook serves from it`, at);
      await tracker.postEvent(t.id, `worktree kept on ship ${shipName} at \`${o.path}\`: the repo's \`handoff\` hook serves from it. QA on another ship cuts its own from \`${cfg.branch.remote}/${branch}\` instead.`, seatId, 'worktree_kept');
    } else if (o.kind === 'kept-dirty') log.warn(`${displayKey(t)}: left worktree ${o.path} — it has uncommitted changes`, at);
    else if (o.kind === 'kept-unpushed') log.warn(`${displayKey(t)}: left worktree ${o.path} — its branch has commits that are not on ${cfg.branch.remote}`, at);
  } catch (e) {
    log.warn(`could not retire the run's worktree: ${(e as Error).message}`, { step: 'handoff' });
  }
}

export function repoConfigFor(route: Route, t: Ticket) {
  const target = repoTargetFor(route, t.repo_id);
  if (!target) return null;
  const o = route.repoOverrides[target.name];
  const cfg = resolveRepoConfig(loadRepoConfig(target.dir), {
    hooks: { ...route.hooks, ...o?.hooks },
    labels: { ...route.labels, ...o?.labels },
    branch: { ...route.branch, ...o?.branch },
    worktrees: { nameOverride: o?.worktreeName },
  }, target.dir, rowSettingsFor(route, target.name));
  return { target, cfg };
}

/**
 * Replays this route's pending hand-offs (CREW-2363). Exported for the daemon's
 * own pass, which calls it even when no run just ended. Never throws.
 */
export async function replayRoutePending(route: Route, ship: Ship, tracker: Tracker, log: HandoffLog, role?: string): Promise<string[]> {
  try {
    return await replayPendingHandoffs({
      writer: tracker, contract: tracker.contract, stateDir: ship.stateDir, route: routeSlug(route.route), role,
      seats: route.resolved?.seats ?? {},
      checkout: (t) => { const r = repoConfigFor(route, t); return r ? { dir: r.target.dir, cfg: r.cfg } : null; },
      onLanded: reviewRecorded(route, ship, tracker, log),
      log,
    });
  } catch (e) {
    log.warn(`could not replay pending hand-offs: ${(e as Error).message}`, { step: 'handoff' });
    return [];
  }
}

/** The review step for a push recorded outside the run's own hand-off check (CREW-5061). */
function reviewRecorded(route: Route, ship: Ship, tracker: Tracker, log: HandoffLog) {
  return async (t: Ticket, role: string, sha: string): Promise<void> => {
    const seatId = route.resolved?.seats[role as RoleName];
    if (!route.prReview || !seatId || (role !== 'dev' && role !== 'design')) return;
    try {
      const r = repoConfigFor(route, t);
      if (r) await reviewAfterPush(route, ship, tracker, t, r.target, r.cfg, seatId, sha, false, log);
    } catch (e) {
      log.warn(`${displayKey(t)}: pull request review step failed: ${(e as Error).message}`, { ticket: t.issue_id, step: 'review' });
    }
  };
}

export const STRAY_HANDOFF_MARKER = calloutHeader('WARNING', 'Stray Hand-off');

export interface StrayGuardInput {
  writer: HandoffWriter;
  contract: Contract;
  /** Tickets at the hand-off status that changed since the run began, excluding the claimed one. */
  candidates: Ticket[];
  seatId: string;
  role: string;
  /** When this run began (ISO). */
  since?: string;
  /**
   * The server id of the API key this run's session wrote with (CREW-4923): the seat's own key, which differs
   * per ship. Absent when the seat writes with the ship key or the id was never recorded.
   */
  runKeyId?: string;
  /** This ship's Ships row id (`null`: no hold column, so holds cannot be compared). */
  myShipId: string | null;
  shipName?: string;
  /** Resolves the checkout for a candidate; `null` when this ship has no clone of its repo. */
  checkout(t: Ticket): { dir: string; cfg: EffectiveRepoConfig } | null;
  /** Told of each stray hand-off whose push was recorded, so it is reviewed like any other. */
  onPushed?(t: Ticket, role: string, sha: string): Promise<void>;
  log: HandoffLog;
}

/**
 * CREW-1759: a run claims ONE ticket, but the session can move another to
 * `fixed` anyway (it did, on a bounce that appeared mid-run, while a second
 * ship held it). The claimed-ticket guard never looks at it, so no `pushed`
 * event was written and two ships built the same bounce.
 *
 * For each other ticket handed off during the run:
 *   - held by a DIFFERENT ship: a stray write only when the event log says THIS
 *     run's key made the newest move to the hand-off status since it began
 *     (CREW-4923). Return it to `in_progress` (assignee and hold are left as
 *     they were) with a note. The holder's own hand-off sets `fixed` while it
 *     still holds the ticket, so the hold alone proves nothing: written by
 *     another key, or not attributable, it is left alone.
 *   - not held by another ship and a branch for it exists in this checkout:
 *     verify the push exactly like the claimed ticket's.
 *   - otherwise (nothing to inspect here — most likely another ship's honest
 *     hand-off): leave it alone.
 * Every one is logged as an error naming the ticket: it is outside the claim.
 */
export async function guardStrayHandoffs(i: StrayGuardInput): Promise<void> {
  const st = i.contract.statuses;
  // QA verifies or bounces; it never hands a ticket on, so a `fixed` ticket seen
  // during its run is some other seat's or ship's honest hand-off.
  if (i.role === 'qa') return;
  for (const t of i.candidates) {
    const at = { ticket: t.issue_id, step: 'handoff' };
    try {
      const holder = i.myShipId ? ticketHolderShipId(t, i.contract) : null;
      if (holder && holder !== i.myShipId) {
        const writer = await handoffWriteBy(i, t);
        if (writer !== 'this-run') {
          i.log.warn(writer === 'other'
            ? `${displayKey(t)} was not handed off by this run — left alone`
            : `${displayKey(t)} is held by another ship and its hand-off cannot be told from this run's — left alone`, at);
          continue;
        }
        const said = await deliverNote(i, t.id,
          `${STRAY_HANDOFF_MARKER}\n\n**Hand-off bounced: this ticket is held by another ship.**\n\n${i.shipName ? `${i.shipName}'s ` : 'A '}${i.role} run set it to \`${st.handoff}\` without having claimed it. Set back to \`${st.building}\`; the holding ship's own hand-off is the one that counts.`,
          'bounced', at);
        if (!said) { i.log.warn(`${displayKey(t)}: stray hand-off not bounced, its note could not be delivered`, at); continue; }
        await i.writer.updateTicket(t.id, { status: st.building });
        i.log.warn(`${displayKey(t)} was handed off by a run that did not claim it, while held by another ship — bounced to ${st.building}`, at);
        continue;
      }
      const co = i.checkout(t);
      if (!co || !existingBranchForTicket(co.dir, co.cfg, t, i.role)) {
        i.log.warn(`${displayKey(t)} moved to ${st.handoff} during a run that did not claim it; no local branch to verify, left alone`, at);
        continue;
      }
      const v = inspectHandoff(co.dir, co.cfg, t, i.role);
      i.log.warn(`${displayKey(t)} was handed off by a run that did not claim it`, at);
      if (v.kind === 'pushed') {
        await i.writer.postEvent(t.id, pushedEventBody(v.sha, v.remote, v.branch), i.seatId, 'pushed', pushedEventExtra(co.dir, v.remote, co.cfg.branch.base, v.sha, v.branch, co.cfg.release.footprintHolds === true));
        await i.onPushed?.(t, i.role, v.sha);
      } else if (v.kind === 'bounce') {
        // The remote tip is only "ours to bounce" when this checkout's branch is
        // missing from it or strictly ahead of it. A remote that is ahead of (or
        // has diverged from) a stale local branch was pushed by another ship's
        // honest hand-off, which clears its hold and so looks unheld here.
        if (v.origin && v.local && !isAncestor(co.dir, v.origin, v.local)) {
          i.log.warn(`${displayKey(t)}: \`${v.remote}/${v.branch}\` is at ${v.origin.slice(0, 7)}, not a tip this checkout built — left alone`, at);
          continue;
        }
        if (!await deliverNote(i, t.id, bounceComment(v, i.shipName), 'bounced', at)) {
          i.log.warn(`${displayKey(t)}: stray hand-off not bounced, its note could not be delivered`, at);
          continue;
        }
        await i.writer.updateTicket(t.id, { status: st.building, assignee_id: i.seatId });
      }
    } catch (e) {
      i.log.warn(`could not check the stray hand-off: ${(e as Error).message}`, at);
    }
  }
}

/**
 * Who made the newest move of `t` to the hand-off status since the run began. `'other'` covers no such move at
 * all; `'unknown'` is a run key or a write that carries no id to compare.
 */
async function handoffWriteBy(i: StrayGuardInput, t: Ticket): Promise<'this-run' | 'other' | 'unknown'> {
  if (!i.writer.statusChanges || !i.since || !i.runKeyId) return 'unknown';
  const from = Date.parse(i.since);
  const changes = await i.writer.statusChanges().catch(() => [] as StatusChange[]);
  const [newest] = changes
    .filter((c) => c.record_id === t.id && c.to === i.contract.statuses.handoff && Date.parse(c.occurred_at) >= from)
    .sort((a, b) => Date.parse(b.occurred_at) - Date.parse(a.occurred_at));
  if (!newest) return 'other';
  if (!newest.api_key_id) return 'unknown';
  return newest.api_key_id === i.runKeyId ? 'this-run' : 'other';
}

async function guardRunStrays(
  route: Route, ship: Ship, tracker: Tracker, role: RoleName, workingId: string, since: string, log: HandoffLog,
): Promise<void> {
  const seatId = route.resolved?.seats[role];
  if (!seatId) return;
  try {
    const affinity = await tracker.claimAffinity();
    const candidates = await tracker.handedOffSince(since, workingId);
    if (candidates.length === 0) return;
    const identity = await resolveSeatKey(route, role);
    await guardStrayHandoffs({
      writer: tracker, contract: tracker.contract, candidates, seatId, role, since,
      ...(identity.kind === 'agent' && identity.keyId ? { runKeyId: identity.keyId } : {}),
      myShipId: affinity?.shipId ?? null, shipName: ship.name,
      checkout: (t) => { const r = repoConfigFor(route, t); return r ? { dir: r.target.dir, cfg: r.cfg } : null; },
      onPushed: reviewRecorded(route, ship, tracker, log),
      log,
    });
  } catch (e) {
    log.warn(`could not check for stray hand-offs: ${(e as Error).message}`, { step: 'handoff' });
  }
}
