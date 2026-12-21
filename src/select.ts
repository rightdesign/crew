/**
 * Which role runs this cycle, and whether any role should run at all.
 *
 * Ported from lane_has_work / qa_lane_has_work / lane_top_rank / poll_for_work
 * in bin/crew. Pure: it decides, and the caller acts.
 *
 * The roles no longer each get a session per cycle. With 26 accepted dev
 * tickets against 3 design, design was drawing roughly half the agent cycles
 * for a tenth of the queue (ISSUE-177). They share one ordered queue now, and
 * `needs_design` decides which brief the winning session runs under rather
 * than whether a second session happens at all.
 */

import { rankScalar, compareRank, NOTHING_ACTIONABLE } from './priority.ts';
import { DEFAULT_CONTRACT, type Contract } from './contract.ts';
import type { Ticket, StatusChange, Comment } from './tracker.ts';
import type { RoleName } from './config.ts';
import type { ShipRow } from './tracker.ts';
import { isAutomatic, modeOf, withinSeatProjects, withinWorkMode, type WorkModes } from './work-mode.ts';
import { heldByLiveOtherShip, heldByOtherShip } from './ship-affinity.ts';

export interface SelectionInput {
  tickets: Ticket[];
  comments: Comment[];
  /** ISO timestamp of the previous poll. */
  watermark: string;
  /** Ticket ids the sweep computed as dependency-blocked. */
  blocked: Set<string>;
  /** Crew rows that mean HANDS OFF — a person is driving that ticket. */
  holds: Set<string>;
  /**
   * Crew rows that are PEOPLE, a narrower set than `holds`, which also lists
   * other ships' agents (ISSUE-4155; `roster.ts#peopleOf`). Absent (tests)
   * reads every hold as a person.
   */
  people?: Set<string>;
  /**
   * Crew rows of every ship's dev and design seats (ISSUE-4155), so a question
   * another ship's builder asked counts as the building lane's own. Absent
   * (tests) reads this ship's dev and design seats only.
   */
  buildingSeats?: Set<string>;
  /** Signed-in identity -> Crew row, for a comment typed in the app, which carries no `team_member_id`. */
  identities?: Map<string, string>;
  /** Status moves from the event log, to tell a person's own park from a seat's (ISSUE-4155). */
  statusChanges?: StatusChange[];
  /** True while this ship is backing off from a person's reply (`noop-runs.ts`, ISSUE-4155). */
  parkBackedOff?: (ticketId: string, replyAt: string) => boolean;
  /** Seat id per role, for the roles this ship crews. */
  seats: Partial<Record<RoleName, string>>;
  /** Roles the operator has paused. */
  paused?: Set<RoleName>;
  /** CREW-4040: why `role` cannot run (its toolchain is signed out), for a ticket's repository or, with none, by default. */
  seatStop?: (role: RoleName, t?: Ticket) => string | null;
  /** This workspace's rules. Defaults to the documented default contract. */
  contract?: Contract;
  /**
   * Ship affinity (CREW-1386): this ship's own Ships row and every ship's
   * heartbeat, so a ticket another LIVE ship has claimed is invisible to the
   * building roles here. Absent (tests, a workspace with no Ships table or no
   * `ship_id` column) means no ticket is held by another ship.
   */
  ships?: { myShipId: string | null; rows: ShipRow[]; now?: number };
  /**
   * Why a ticket's repo is stopped on this ship (CREW-1403), or null. A stopped
   * repo's tickets are invisible to the building roles (not to QA, which cuts
   * no worktree from the primary checkout's base).
   */
  repoStop?: (t: Ticket) => string | null;
  /**
   * Each project's work mode plus the set of agent-assigned Crew rows
   * (CREW-1445, CREW-1493). Applied to EVERY polled role: manual and
   * project-less tickets are invisible to all of them, hybrid tickets only
   * when assigned to an agent, and triage works automatic projects alone.
   * Absent means every project is automatic.
   */
  workModes?: WorkModes;
}

/** QA owns every ticket at `fixed` or `qa`, whichever role built it. */
export const qaSlice = (tickets: Ticket[]): Ticket[] =>
  tickets.filter((t) => t.status === 'fixed' || t.status === 'qa');

/**
 * The building roles split everything else by `needs_design`. Tickets
 * predating that field have it null, which reads as false — the same way the
 * prompt tells the agents to read it.
 *
 * Deliberately NOT status-filtered: their own counts already ignore fixed/qa,
 * so a digest still shows a role its whole world minus QA's part of it.
 */
export const buildingSlice = (tickets: Ticket[], role: 'dev' | 'design'): Ticket[] =>
  tickets.filter((t) => (role === 'design' ? t.needs_design === true : t.needs_design !== true));

/**
 * Triage owns whatever is ASSIGNED to it.
 *
 * Assignment is the queue, not a side effect: a report is assigned to the
 * triage seat (by a person or by whoever files it; no record-create
 * automation on the workspace does it), and triage clears the assignee when
 * it is done. Only tickets in an automatic project qualify (CREW-1493). That reuses the hand-off protocol the rest of
 * the crew already runs on — clearing `assignee_id` means "no longer mine" —
 * and it answers "have I processed this?" without a second marker.
 *
 * It also survives the case a status check cannot: a report triage assessed
 * but could not classify is unassigned like any other, so it is not
 * reassessed every cycle. And re-assigning one to triage is how a human asks
 * for it to be looked at again.
 *
 * Triage never writes `reporter_name` — that belongs to the intake form —
 * and never assigns itself.
 */
export const triageSlice = (tickets: Ticket[], triageSeat?: string, wm?: WorkModes): Ticket[] =>
  triageSeat ? withinSeatProjects(tickets.filter((t) => t.assignee_id === triageSeat && isAutomatic(t, wm)), wm, triageSeat) : [];

export function sliceFor(tickets: Ticket[], role: RoleName): Ticket[] {
  if (role === 'qa') return qaSlice(tickets);
  if (role === 'triage') return triageSlice(tickets);   // caller passes the seat where it matters
  if (role === 'pair') return [];   // interactive, never polled — see roleHasWork
  return buildingSlice(tickets, role);
}

const isHeld = (t: Ticket, holds: Set<string>) => !!t.assignee_id && holds.has(t.assignee_id);

/**
 * `slice` minus whatever another live ship has claimed (CREW-1386). Applied
 * to the BUILDING roles only: a held ticket is not this ship's to start,
 * resume, or wake for — not even on a new comment, since the owning ship's
 * own poll sees that comment and the duplicate build starts with a wake.
 */
function affinityContext(i: SelectionInput) {
  return i.ships ? { myShipId: i.ships.myShipId, ships: i.ships.rows, contract: i.contract ?? DEFAULT_CONTRACT, now: i.ships.now } : null;
}

/**
 * The claim's own hold check (CREW-1386): `affinity` with a predicate saying
 * whether another live ship holds a ticket, read off the same ship snapshot
 * selection used. Passes `undefined` straight through (no hold column).
 */
export function withHoldCheck<A extends object>(
  affinity: A | undefined,
  i: SelectionInput,
): (A & { isHeldElsewhere?: (t: Ticket) => boolean; isLiveHoldElsewhere?: (t: Ticket) => boolean; seatTakenFrom?: (t: Ticket) => string | null }) | undefined {
  if (!affinity) return undefined;
  const a = affinityContext(i);
  return a
    ? {
        ...affinity,
        isHeldElsewhere: (t: Ticket) => heldByOtherShip(t, a),
        isLiveHoldElsewhere: (t: Ticket) => heldByLiveOtherShip(t, a),
        seatTakenFrom: (t: Ticket) => seatTakenFrom(t, i),
      }
    : affinity;
}

function notInStoppedRepo(slice: Ticket[], i: SelectionInput): Ticket[] {
  const stop = i.repoStop;
  return stop ? slice.filter((t) => stop(t) === null) : slice;
}

function notHeldByOtherShip(slice: Ticket[], i: SelectionInput): Ticket[] {
  if (!i.ships) return slice;
  const a = { myShipId: i.ships.myShipId, ships: i.ships.rows, contract: i.contract ?? DEFAULT_CONTRACT, now: i.ships.now };
  return slice.filter((t) => !heldByOtherShip(t, a));
}

/** Whether the newest logged move of `ticketId` into `needsHuman` was a person's own. */
function parkedByPerson(ticketId: string, needsHuman: string, i: SelectionInput): boolean {
  let latest: StatusChange | undefined;
  for (const c of i.statusChanges ?? []) {
    if (c.record_id !== ticketId || c.to !== needsHuman) continue;
    if (!latest || c.occurred_at > latest.occurred_at) latest = c;
  }
  return latest?.actor_kind === 'user';
}

/** The reply each answered park would be started on, by ticket id (ISSUE-4155). */
export function parkReplyAt(role: RoleName, i: SelectionInput): Map<string, string> {
  if (role !== 'dev' && role !== 'design') return new Map();
  return new Map(answeredParks(role, i).map((p) => [p.ticket.id, p.reply]));
}

/**
 * Parked tickets a person has answered (ISSUE-4155): `needs_info`, left with
 * nobody, this seat or a person (never an agent's hold), whose newest crew or
 * person comment is a person's. It counts while that reply is newer than the
 * watermark, and after that for as long as an earlier seat comment (the
 * question) shows it answers something, so a reply that lost the cycle to
 * another ticket is not forgotten. The seat's next comment clears it.
 *
 * Only a building lane's own question counts: the newest seat comment before
 * the reply must be a dev or design seat's (any ship's, `buildingSeats`). A
 * triage park (a report nobody accepted), a QA park and a person's own note
 * with no seat ever asking are not answers to a builder, so they neither wake
 * nor start one; a person decides those.
 *
 * A ticket a person moved to `needs_info` themselves (the newest such move in
 * the event log has a `user` actor) was not parked by a seat, so a note on it
 * starts nothing. A reply this ship already ran on to no effect is left out
 * until its back-off passes, or for good until a newer reply.
 *
 * Returns each ticket with the time of the reply it is answered by.
 *
 * These both wake the role and are its candidates: a wake with nothing to
 * start runs no agent. A hybrid project filters on assignee for ordinary work
 * only, so a parked ticket is in scope here whoever holds it.
 */
function answeredParks(role: 'dev' | 'design', i: SelectionInput): Array<{ ticket: Ticket; reply: string }> {
  const me = i.seats[role];
  const people = i.people ?? i.holds;
  const needsHuman = (i.contract ?? DEFAULT_CONTRACT).statuses.needsHuman;
  const builders = i.buildingSeats ?? new Set([i.seats.dev, i.seats.design].filter((s): s is string => !!s));
  const slice = withinSeatProjects(withinWorkMode(
    notInStoppedRepo(notHeldByOtherShip(sliceFor(i.tickets, role), i), i),
    i.workModes,
    { parkedReplies: true },
  ), i.workModes, me);
  return slice.flatMap((t) => {
    if (t.status !== needsHuman || i.blocked.has(t.id)) return [];
    if (t.assignee_id && t.assignee_id !== me && !people.has(t.assignee_id)) return [];
    let reply = '';
    let firstCrew = '';
    let lastCrew = '';
    let lastCrewAuthor = '';
    for (const c of i.comments) {
      if (c.ticket_id !== t.id || c.is_public_reply === true) continue;
      const author = c.team_member_id ?? (c.created_by_id ? i.identities?.get(c.created_by_id) : undefined);
      if (author && people.has(author)) {
        if (c.created_at > reply) reply = c.created_at;
      } else if (c.team_member_id) {
        if (!firstCrew || c.created_at < firstCrew) firstCrew = c.created_at;
        if (c.created_at > lastCrew) { lastCrew = c.created_at; lastCrewAuthor = c.team_member_id; }
      }
    }
    if (!reply || lastCrew > reply) return [];
    if (parkedByPerson(t.id, needsHuman, i)) return [];
    if (!builders.has(lastCrewAuthor)) return [];
    if (!(reply > i.watermark || (!!firstCrew && firstCrew < reply))) return [];
    if (i.parkBackedOff?.(t.id, reply)) return [];
    return [{ ticket: t, reply }];
  });
}

/**
 * Everything the poll would wake a BUILDING role for.
 *
 * A held ticket is excluded here rather than only in the prompt, so a ticket
 * a person is driving cannot be the sole reason a whole agent cycle wakes and
 * then finds nothing it is allowed to touch. A dependency-blocked ticket is
 * excluded for the same reason — and membership of `blocked` is what decides
 * that, never the `blocked` status, which is presentation.
 */
export function buildingRoleHasWork(
  role: 'dev' | 'design',
  i: SelectionInput,
): { hasWork: boolean; reason: string } {
  const me = i.seats[role];
  if (!me) return { hasWork: false, reason: 'this ship does not crew that role' };
  const mine = withinSeatProjects(withinWorkMode(notInStoppedRepo(notHeldByOtherShip(sliceFor(i.tickets, role), i), i), i.workModes), i.workModes, me);

  const startable = mine.filter(
    (t) =>
      (t.status === 'accepted' || t.status === 'blocked') &&
      !i.blocked.has(t.id) &&
      !isHeld(t, i.holds),
  );

  // Tickets we are actively watching for a reply: our own in_progress work,
  // an unassigned in_progress one (clearing assignee_id is the "back up for
  // grabs" signal), plus any needs_info ticket regardless of assignee — older
  // ones predate consistent assignee-setting.
  //
  // `fixed` is deliberately absent everywhere here: it is QA's, and counting
  // it would wake a building role for work it may no longer touch.
  const watched = mine.filter(
    (t) =>
      ((t.status === 'in_progress' && (t.assignee_id === me || !t.assignee_id)) ||
        t.status === 'needs_info') &&
      !isHeld(t, i.holds),
  );
  const watchedIds = new Set(watched.map((t) => t.id));
  const newComments = i.comments.filter(
    (c) =>
      c.created_at > i.watermark &&
      c.team_member_id !== me &&
      watchedIds.has(c.ticket_id),
  ).length;

  // An in_progress ticket with no assignee is "back up for grabs" — worth a
  // run even with no new comment.
  const unassigned = mine.filter(
    (t) => t.status === 'in_progress' && !t.assignee_id && !i.blocked.has(t.id),
  ).length;

  // Our own in_progress, self-assigned ticket is our own unfinished work —
  // worth resuming even with no new external comment (ISSUE-756). A prior
  // stateless run may have cut a worktree or made an uncommitted edit and
  // simply stopped there; that state is invisible to the newComments check
  // above (it's not a tracker write), so without this a ticket could sit
  // fully assigned to us, mid-build, until unrelated tracker activity
  // elsewhere happened to trigger a re-selection pass that landed on it
  // again. Excluded here: a ticket carrying `needs_planning`/`needs_review`
  // — those are human-only gates meaning a person still owes an answer, so
  // it is NOT our unfinished work; it stays reachable only through the
  // newComments path above (a hold's new comment already wakes it).
  const resumable = mine.filter(
    (t) =>
      t.status === 'in_progress' &&
      t.assignee_id === me &&
      !t.needs_planning &&
      !t.needs_review &&
      !isHeld(t, i.holds),
  ).length;

  const answered = answeredParks(role, i).length;

  if (answered > 0 || startable.length > 0 || newComments > 0 || unassigned > 0 || resumable > 0) {
    const parts: string[] = [];
    if (answered) parts.push(`${answered} answered park(s)`);
    if (startable.length) parts.push(`${startable.length} startable`);
    if (newComments) parts.push(`${newComments} new comment(s)`);
    if (unassigned) parts.push(`${unassigned} unassigned in_progress`);
    if (resumable) parts.push(`${resumable} resumable in_progress`);
    return { hasWork: true, reason: parts.join(', ') };
  }
  return { hasWork: false, reason: 'nothing startable and no new comments' };
}

/**
 * What QA could take: its slice minus whatever another ship holds, a person
 * drives, or an unresolved `blocked_by` still gates (CREW-1506). `blocked` is
 * computed over every open ticket, so a `fixed` ticket whose dependency was
 * filed after it left `accepted` is in it too — approval-time parking alone
 * never covered that, and a build needing an unreleased change elsewhere
 * could be verified and shipped. The digest still lists these, under
 * "Waiting on blockers".
 */
export function qaCandidates(i: SelectionInput): Ticket[] {
  return withinSeatProjects(withinWorkMode(notHeldByOtherShip(qaSlice(i.tickets), i), i.workModes), i.workModes, i.seats.qa)
    .filter((t) => (!isHeld(t, i.holds) || seatTakenFrom(t, i) !== null) && !i.blocked.has(t.id));
}

/** The dead ship whose seat a hybrid ticket awaiting verification is taken from (CREW-5005), else null. */
function seatTakenFrom(t: Ticket, i: SelectionInput): string | null {
  const c = i.contract ?? DEFAULT_CONTRACT;
  const wm = i.workModes;
  if (!wm?.seatPins || modeOf(t, wm) !== 'hybrid') return null;
  if (t.status !== c.statuses.handoff && t.status !== c.statuses.verifying) return null;
  return wm.seatPins.takeoverFrom(t);
}

/**
 * QA's version, and deliberately much simpler: every ticket in QA's slice IS
 * work by definition — `fixed` means nobody has checked it, `qa` means a check
 * is half-done — so there is no watermark or assignee dance to evaluate.
 */
export function qaRoleHasWork(i: SelectionInput): { hasWork: boolean; reason: string } {
  if (!i.seats.qa) return { hasWork: false, reason: 'this ship does not crew that role' };
  const n = qaCandidates(i).length;
  return n > 0
    ? { hasWork: true, reason: `${n} ticket(s) awaiting or in verification` }
    : { hasWork: false, reason: 'nothing awaiting verification' };
}

/**
 * Triage's version, simpler still: a report at `new` is work by definition.
 *
 * Folded in rather than left on its own timer (Brad, 2026-08-24) — one
 * installed process rather than two. It costs nothing when there is nothing
 * new, which is most cycles, so it does not need a cadence of its own.
 */
export function triageRoleHasWork(i: SelectionInput): { hasWork: boolean; reason: string } {
  if (!i.seats.triage) return { hasWork: false, reason: 'this ship does not crew that role' };
  const n = triageSlice(i.tickets, i.seats.triage, i.workModes).length;
  return n > 0
    ? { hasWork: true, reason: `${n} report(s) assigned to triage` }
    : { hasWork: false, reason: 'nothing assigned to triage' };
}

export function roleHasWork(role: RoleName, i: SelectionInput): { hasWork: boolean; reason: string } {
  if (i.paused?.has(role)) return { hasWork: false, reason: 'paused' };
  if (i.seatStop && roleCandidates(role, i).length === 0) {
    const stopped = i.seatStop(role) ??
      allCandidates(role, i).map((t) => i.seatStop!(role, t)).find((why) => why !== null);
    if (stopped) return { hasWork: false, reason: stopped };
  }
  if (role === 'qa') return qaRoleHasWork(i);
  if (role === 'triage') return triageRoleHasWork(i);
  // `pair` is a live, human-driven session — it never runs unattended, so
  // it never has autonomous "work" for the poll to wake it for. It is not
  // in `selectRole`'s `order` below, so this branch is unreachable from the
  // poll loop today; it exists so `roleHasWork` stays total over RoleName
  // for any other caller.
  if (role === 'pair') return { hasWork: false, reason: 'pair is interactive, not polled' };
  return buildingRoleHasWork(role, i);
}

/**
 * How urgent is this role's most urgent ACTIONABLE ticket, as a single integer
 * (lower = more urgent)? Narrower than the set that WAKES a role: only what it
 * could actually start or resume.
 *
 * Ordering comes from priority.ts — the same module the digest sorts with — so
 * the role that wins is always the one holding the ticket that would have
 * sorted first.
 */
/**
 * An `in_progress` ticket carrying `needs_planning`/`needs_review` is waiting
 * on a person (CREW-4172), so it is not a run's ticket — handing it out
 * starves the startable tickets behind it, and the no-op back-off cannot
 * catch the repeat because a gated ticket is never counted a no-op. It becomes
 * a candidate again once the newest comment on it is someone else's: the same
 * "a comment clears you to act, never the flag" rule the brief states.
 */
function awaitingPerson(t: Ticket, me: string, i: SelectionInput): boolean {
  if (!t.needs_planning && !t.needs_review) return false;
  let newest: (typeof i.comments)[number] | undefined;
  for (const c of i.comments) {
    if (c.ticket_id !== t.id) continue;
    if (!newest || c.created_at > newest.created_at) newest = c;
  }
  return !newest || newest.team_member_id === me;
}

/** Every ticket `role` could actually start or resume right now. */
export function roleCandidates(role: RoleName, i: SelectionInput): Ticket[] {
  const all = allCandidates(role, i);
  return i.seatStop ? all.filter((t) => i.seatStop!(role, t) === null) : all;
}

function allCandidates(role: RoleName, i: SelectionInput): Ticket[] {
  if (role === 'qa') return qaCandidates(i);
  if (role === 'triage') return triageSlice(i.tickets, i.seats.triage, i.workModes).filter((t) => !isHeld(t, i.holds));
  if (role === 'pair') return [];
  const me = i.seats[role];
  if (!me) return [];
  const open = withinSeatProjects(withinWorkMode(notInStoppedRepo(notHeldByOtherShip(sliceFor(i.tickets, role), i), i), i.workModes), i.workModes, me).filter(
    (t) =>
      (((t.status === 'accepted' || t.status === 'blocked') && !i.blocked.has(t.id)) ||
        (t.status === 'in_progress' &&
          (t.assignee_id === me || !t.assignee_id) &&
          !awaitingPerson(t, me, i))) &&
      !isHeld(t, i.holds),
  );
  return [...open, ...answeredParks(role, i).map((p) => p.ticket)];
}

/**
 * The statuses a role's claim moves a ticket between (CREW-1389): a building
 * role takes `accepted` -> `in_progress`; QA takes `fixed` -> `qa`. One claim
 * mechanism (claim.ts) serves both, so a QA seat is arbitrated between ships
 * by the same conditional write a dev seat is.
 */
export function claimStatuses(role: 'dev' | 'design' | 'qa', c: Contract): { approved: string; building: string } {
  return role === 'qa'
    ? { approved: c.statuses.handoff, building: c.statuses.verifying }
    : { approved: c.statuses.approved, building: c.statuses.building };
}

/**
 * `roleCandidates`, in the same most-urgent-first order the digest and
 * `roleTopRank` use — what claim.ts walks down when its top pick turns out
 * to be contended (ISSUE-395). Kept here rather than inlined at each call
 * site so the ranking a ship claims against can never drift from the one the
 * digest showed it.
 */
export function rankedCandidates(role: RoleName, i: SelectionInput): Ticket[] {
  const c = i.contract ?? DEFAULT_CONTRACT;
  return [...roleCandidates(role, i)].sort((a, b) => compareRank(a, b, c));
}

/**
 * The ticket a run of `role` starts from until a claim names another, and for
 * triage, which claims none, the ticket whose repository picks its toolchain.
 * Not `actionableSummary().top`, which may belong to a different role (CREW-4521).
 */
export function roleTopTicket(role: RoleName, i: SelectionInput): Ticket | undefined {
  return rankedCandidates(role, i)[0];
}

export function roleTopRank(role: RoleName, i: SelectionInput): number {
  if (role !== 'qa' && role !== 'triage' && !i.seats[role]) return NOTHING_ACTIONABLE;
  const candidates = roleCandidates(role, i);
  if (candidates.length === 0) return NOTHING_ACTIONABLE;
  // NB the arrow: passing `rankScalar` bare would hand .map's INDEX to its
  // second parameter, which is now the contract.
  const c = i.contract ?? DEFAULT_CONTRACT;
  return Math.min(...candidates.map((t) => rankScalar(t, c)));
}

export interface ActionableSummary {
  /** How many tickets, across every pending role, could be started or resumed right now. */
  count: number;
  /** The single most urgent one of those — the same ticket a winning role would open first. */
  top?: Ticket;
}

/**
 * A route-wide view for fairness tracking (ISSUE-382): not "did the
 * winning role have work" but "how much work was waiting here at all, and
 * which piece of it is most overdue". `rankScalar` is the same comparator
 * the digest sorts every table with (queue, blocked, QA alike), so pooling
 * candidates from every pending role and picking the lowest is consistent
 * with the order an agent would actually see them in.
 */
export function actionableSummary(i: SelectionInput, pending: RoleName[]): ActionableSummary {
  const c = i.contract ?? DEFAULT_CONTRACT;
  const all = pending.flatMap((role) => roleCandidates(role, i));
  if (all.length === 0) return { count: 0 };
  const top = all.reduce((best, t) => (compareRank(t, best, c) < 0 ? t : best));
  return { count: all.length, top };
}

export interface Selection {
  /** Roles with work this cycle. All of them stay pending for the next. */
  pending: RoleName[];
  /** The one role that runs, or null when nothing does. */
  selected: RoleName | null;
  ranks: Partial<Record<RoleName, number>>;
  reasons: Partial<Record<RoleName, string>>;
}

/**
 * One role runs per cycle. QA is evaluated first so that a tie falls to it:
 * verifying finished work outranks starting more of it.
 */
/**
 * Fixed ranks for the roles that have no ordered queue of their own.
 *
 * QA wins any cycle it has work: verifying finished work outranks starting
 * more of it. Triage comes next — an unclassified report cannot be worked by
 * anyone until it is classified, and classifying is cheap — but it does not
 * outrank QA, which is unblocking a release.
 *
 * Both sort ahead of every building rank, which start in the billions.
 */
const FIXED_RANK: Partial<Record<RoleName, number>> = { qa: -2, triage: -1 };

export function selectRole(i: SelectionInput): Selection {
  const order: RoleName[] = ['qa', 'triage', 'dev', 'design'];
  const pending: RoleName[] = [];
  const ranks: Partial<Record<RoleName, number>> = {};
  const reasons: Partial<Record<RoleName, string>> = {};

  for (const role of order) {
    const { hasWork, reason } = roleHasWork(role, i);
    reasons[role] = reason;
    if (hasWork) pending.push(role);
  }
  if (pending.length === 0) return { pending, selected: null, ranks, reasons };

  let selected: RoleName | null = null;
  let best = Infinity;
  for (const role of pending) {
    const rank = FIXED_RANK[role] ?? roleTopRank(role, i);
    ranks[role] = rank;
    if (rank < best) {
      best = rank;
      selected = role;
    }
  }
  return { pending, selected, ranks, reasons };
}
