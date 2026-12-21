/**
 * Claim a building role's next ticket at selection time, not inside its
 * session (ISSUE-395).
 *
 * `select.ts` decides WHICH ticket a role would open next, but two ships
 * whose polls land in the same window can both decide on the same `accepted`
 * ticket — the actual claim (`status` -> `in_progress`, `assignee_id` -> the
 * seat) used to happen minutes later, inside the launched session, which is
 * far too late to arbitrate anything. This reuses ISSUE-394's board-lock
 * primitive — `RecordsResource.update` with `expectedUpdatedAt`, throwing
 * `StaleWriteError` on a stale write — against the ticket row itself: the
 * first ship's conditional write lands, a second ship's identical attempt
 * loses because the row already moved, and it walks down to the next
 * candidate instead.
 *
 * Only a ticket actually AT the approved status is contended this way — a
 * resumption (already `in_progress`, ours or unassigned) has nothing to
 * race, so it is handed back unclaimed rather than rewritten.
 */

import { StaleWriteError } from '@tablation/client';
import { displayKey, type Ticket } from './tracker.ts';

export interface ClaimableTracker {
  updateTicket(id: string, patch: Record<string, unknown>, expectedUpdatedAt?: string): Promise<Ticket>;
  /**
   * Re-read one ticket. Used only when the resumption stamp loses a race
   * (CREW-1386): without it the loser cannot tell who won, so it must not
   * build the ticket at all.
   */
  ticket?(id: string): Promise<Ticket>;
}

/**
 * Ship affinity for a claim (CREW-1386). `column` is the Issues
 * `held_by_ship_id` column; the claim stamps it in the SAME conditional write
 * as `status`/`assignee_id`, so there is no window where a ticket is claimed
 * but unowned. Omit it entirely on a workspace whose Issues table has no such
 * column (the authorship probe's `issueHeld`).
 */
export interface ClaimAffinity {
  column: string;
  shipId: string;
  /**
   * True for a ticket another LIVE ship holds. The claim refuses it itself,
   * not only selection upstream: an operator's re-`accepted` of a held ticket
   * is the exact case that used to hand it to the wrong ship.
   */
  isHeldElsewhere?: (t: Ticket) => boolean;
  /**
   * True for a ticket a LIVE other ship holds at ANY status, `fixed`/`qa`
   * included (CREW-1394). `isHeldElsewhere` exempts those so QA may verify,
   * which is right for handing one over but wrong for stamping: a resumption
   * must never overwrite a live ship's hold. Omitted, the resumption path
   * falls back to `isHeldElsewhere`.
   */
  isLiveHoldElsewhere?: (t: Ticket) => boolean;
  /**
   * The dead ship whose seat `t` is still assigned to (CREW-5005), else null.
   * The claim then takes the assignment too, and reports the takeover.
   */
  seatTakenFrom?: (t: Ticket) => string | null;
}

export interface ClaimResult {
  /**
   * The ticket this role should work this cycle — already claimed (moved to
   * `buildingStatus` with `assignee_id` set) when `claimed` is true. `null`
   * when every `approvedStatus` candidate was contended and nothing else in
   * the ranked list was viable either: this role has nothing this cycle.
   */
  ticket: Ticket | null;
  /** Whether `ticket` required (and won) a conditional write. */
  claimed: boolean;
  /** `issue_id`s tried and lost, in the order they were tried. */
  contended: string[];
  /**
   * `issue_id`s skipped because `isServable` rejected them — this ship has
   * no local checkout for the ticket's repo (ISSUE-445). Distinct from
   * `contended`: nobody else claimed these, this ship just cannot work them.
   */
  unservable: string[];
  /**
   * `issue_id`s skipped because another live ship holds them (CREW-1386).
   */
  held: string[];
  /**
   * True when the claimed ticket was already held by THIS ship — an operator
   * set it back to `accepted` while we held it. It is a resume, not a fresh
   * claim; the caller posts the event comment saying the flip was unnecessary.
   */
  reaccepted: boolean;
  /**
   * CREW-1389: the Ships row id this claim took the ticket over from — a ship
   * that held it but is dead (a live one is walked past, never taken over).
   * Null for a fresh claim, a resume of our own, and a ticket nobody held.
   * The caller posts the one audit comment (`noteTakeover`).
   */
  tookOverFrom: string | null;
  /**
   * CREW-2821: releases the per-ticket run lock `ticketLock` took for
   * `ticket`. Present only when a lock was taken; the caller holds it for
   * the life of the run.
   */
  releaseTicket?: () => void;
}

/** The previous holder when this claim displaces a DIFFERENT ship's hold, else null. */
function displacedHolder(t: Ticket, affinity?: ClaimAffinity): string | null {
  const v = affinity ? t[affinity.column] : null;
  return typeof v === 'string' && v && v !== affinity!.shipId ? v : null;
}

type Stamp =
  | { outcome: 'stamped'; ticket: Ticket }
  | { outcome: 'held' }
  | { outcome: 'unknown' };

/**
 * Stamp this ship's hold on an in-progress ticket that has none. Conditional,
 * so a lost race throws `StaleWriteError`; the loser re-reads the row and
 * decides from what it finds instead of assuming the ticket is still its to
 * build: another live ship's hold means walk on (`held`); this ship's own
 * means it is already ours; no hold yet means the row moved for an unrelated
 * reason, so retry once against the fresh `updated_at`. Anything it cannot
 * establish (no `ticket()` to re-read with, a failed re-read, a second lost
 * race) is `unknown`, which the caller treats as contended, never as claimable.
 */
async function stampResumption(tracker: ClaimableTracker, t: Ticket, affinity: ClaimAffinity, extra: Record<string, unknown>): Promise<Stamp> {
  let current = t;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const stamped = await tracker.updateTicket(current.id, { [affinity.column]: affinity.shipId, ...extra }, current.updated_at);
      return { outcome: 'stamped', ticket: { ...current, ...stamped } };
    } catch (e) {
      if (!(e instanceof StaleWriteError)) throw e;
    }
    if (!tracker.ticket) return { outcome: 'unknown' };
    try {
      current = await tracker.ticket(t.id);
    } catch {
      return { outcome: 'unknown' };
    }
    if ((affinity.isLiveHoldElsewhere ?? affinity.isHeldElsewhere)?.(current)) return { outcome: 'held' };
    if (current[affinity.column] === affinity.shipId) return { outcome: 'stamped', ticket: current };
    // Any other hold that `isHeldElsewhere` did not flag belongs to a dead or
    // unknown ship, which is takeover-able here exactly as it is on the
    // first attempt: go round again and stamp against the fresh row.
  }
  return { outcome: 'unknown' };
}

/**
 * Walk `candidates` (already ranked most-urgent-first, see
 * `select.ts#rankedCandidates`) and either claim the first `approvedStatus`
 * one or hand back the first candidate that needs no claim at all.
 *
 * `isServable`, when given, gates every candidate regardless of status
 * BEFORE any write or hand-back — a ticket whose repo this ship has no
 * local checkout for is walked past rather than claimed (setting it
 * `in_progress` with nowhere to work it) or handed back for resumption
 * (same trap for a ticket some earlier, differently-configured run already
 * claimed). ISSUE-445: a missing `crew.yaml` repo entry let the runner claim
 * ISSUE-402 and ISSUE-420 and then have no worktree to open, leaving both
 * stuck `in_progress` indefinitely with no error surfaced.
 *
 * `ticketLock` (CREW-2821), when given, takes the per-ticket run lock for a
 * candidate BEFORE anything is written or handed back and returns its release,
 * or null when a live run on this ship already holds the ticket. A null walks
 * past the candidate and counts it as contended, exactly as a lost conditional
 * claim does; the lock of a candidate that then loses its claim is released,
 * and the winner's release comes back as `releaseTicket`.
 */
/**
 * The display names (tags) of `ids`, for a message a person reads. The claim lists
 * stay `issue_id`s because lookups key on them (CREW-3760); an id with no matching
 * ticket in `tickets` prints as itself.
 */
export function namesOf(ids: readonly string[], tickets: ReadonlyArray<Pick<Ticket, 'issue_id' | 'issue_tag'>>): string {
  const byId = new Map(tickets.map((t) => [t.issue_id, displayKey(t)]));
  return ids.map((id) => byId.get(id) ?? id).join(', ');
}

export async function resolveTopCandidate(
  tracker: ClaimableTracker,
  candidates: Ticket[],
  seat: string,
  approvedStatus: string,
  buildingStatus: string,
  isServable?: (t: Ticket) => boolean,
  affinity?: ClaimAffinity,
  ticketLock?: (t: Ticket) => (() => void) | null,
): Promise<ClaimResult> {
  const contended: string[] = [];
  const unservable: string[] = [];
  const held: string[] = [];
  for (const t of candidates) {
    if (affinity?.isHeldElsewhere?.(t)) {
      held.push(t.issue_id);
      continue;
    }
    if (isServable && !isServable(t)) {
      unservable.push(t.issue_id);
      continue;
    }
    let releaseTicket: (() => void) | undefined;
    if (ticketLock) {
      const got = ticketLock(t);
      if (!got) {
        contended.push(t.issue_id);
        continue;
      }
      releaseTicket = got;
    }
    // CREW-4216: a throw (a 502 on the claim write) must not strand the lock
    // the caller has no result to release it from.
    let result: ClaimResult | 'walk';
    try {
      result = await resolveOne(tracker, t, seat, approvedStatus, buildingStatus, affinity, contended, unservable, held);
    } catch (e) {
      releaseTicket?.();
      throw e;
    }
    if (result === 'walk') {
      releaseTicket?.();
      continue;
    }
    return releaseTicket ? { ...result, releaseTicket } : result;
  }
  return { ticket: null, claimed: false, contended, unservable, held, reaccepted: false, tookOverFrom: null };
}

/** One candidate's claim/resume decision: a result to return, or `'walk'` to try the next. */
async function resolveOne(
  tracker: ClaimableTracker,
  t: Ticket,
  seat: string,
  approvedStatus: string,
  buildingStatus: string,
  affinity: ClaimAffinity | undefined,
  contended: string[],
  unservable: string[],
  held: string[],
): Promise<ClaimResult | 'walk'> {
  if (t.status !== approvedStatus) {
    // A resumption needs no claim. A ticket a LIVE other ship holds is handed
    // back as it is, with no write: it must never let this ship re-stamp
    // the hold (CREW-1394). Since CREW-1389 only `fixed` is exempt from
    // `isHeldElsewhere` and `fixed` is the QA claim, not a resumption, so
    // this is the backstop for a caller whose `isHeldElsewhere` is laxer. Otherwise a ticket with no `ship_id` yet (started
    // before ship affinity existed), or whose hold names a dead ship, takes
    // the hold now, or the dead ship's return would resume it a second time.
    // Conditional: a lost race re-reads the row and walks past the ticket
    // unless the stamp is ours (`stampResumption`).
    if (affinity?.isLiveHoldElsewhere?.(t)) {
      return { ticket: t, claimed: false, contended, unservable, held, reaccepted: false, tookOverFrom: null };
    }
    if (affinity && t[affinity.column] !== affinity.shipId) {
      const orphan = affinity.seatTakenFrom?.(t) ?? null;
      const stamp = await stampResumption(tracker, t, affinity, orphan ? { assignee_id: seat } : {});
      if (stamp.outcome === 'stamped') {
        return { ticket: stamp.ticket, claimed: false, contended, unservable, held, reaccepted: false, tookOverFrom: displacedHolder(t, affinity) ?? orphan };
      }
      // Lost the race and someone else now holds it (or we could not tell
      // who): returning it here is how two ships built CREW-1386's own
      // ticket. Walk past it instead.
      (stamp.outcome === 'held' ? held : contended).push(t.issue_id);
      return 'walk';
    }
    return { ticket: t, claimed: false, contended, unservable, held, reaccepted: false, tookOverFrom: null };
  }
  try {
    const claimed = await tracker.updateTicket(
      t.id,
      {
        status: buildingStatus,
        assignee_id: seat,
        ...(affinity ? { [affinity.column]: affinity.shipId } : {}),
      },
      t.updated_at,
    );
    const reaccepted = !!affinity && t[affinity.column] === affinity.shipId;
    return { ticket: { ...t, ...claimed }, claimed: true, contended, unservable, held, reaccepted, tookOverFrom: displacedHolder(t, affinity) ?? affinity?.seatTakenFrom?.(t) ?? null };
  } catch (e) {
    if (e instanceof StaleWriteError) {
      contended.push(t.issue_id);
      return 'walk';
    }
    throw e;
  }
}

/**
 * CREW-3037, second line of defence: after a claim and before any agent
 * starts, re-read the ticket once. Returns why this run must not go ahead, or
 * null when the row is still this ship's to build. A hold naming ANOTHER ship
 * (live or not: a dead one's hold was displaced by our own stamp, so seeing it
 * again means someone wrote after us) or a status other than the building one
 * means the claim was lost or the ticket moved on. The one other status that
 * goes ahead is an answered park (ISSUE-4155): handed out at `needsHumanStatus`
 * and still there, for the seat itself to move. A failed re-read is not a
 * refusal: the conditional claim already succeeded.
 */
export async function claimStillHeld(
  tracker: ClaimableTracker,
  t: Ticket,
  buildingStatus: string,
  affinity?: ClaimAffinity,
  needsHumanStatus?: string,
): Promise<string | null> {
  if (!tracker.ticket) return null;
  let now: Ticket;
  try {
    now = await tracker.ticket(t.id);
  } catch {
    return null;
  }
  const holder = affinity ? now[affinity.column] : null;
  if (affinity && typeof holder === 'string' && holder && holder !== affinity.shipId) {
    return `${displayKey(t)} is held by another ship now`;
  }
  if (needsHumanStatus && t.status === needsHumanStatus && now.status === needsHumanStatus) return null;
  if (now.status !== buildingStatus) return `${displayKey(t)} is at ${now.status}, not ${buildingStatus}`;
  return null;
}
