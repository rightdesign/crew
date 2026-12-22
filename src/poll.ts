/**
 * One cycle: fetch, sweep, select, and decide what to run.
 *
 * Ported from poll_for_work in bin/crew. Returns a decision; performing it is
 * the caller's job, which is what makes `--dry-run` a real dry run rather
 * than an approximation of one.
 */

import type { Route, RoleName, Ship } from './config.ts';
import { configuredMembers, routeSlug, rowSettingsFor } from './config.ts';
import { Tracker, displayKey, type TicketScope, ticketBranchContext, type Ticket, type Comment, type ShipRow, type StatusChange } from './tracker.ts';
import { noopBackedOff } from './noop-runs.ts';
import { buildRoster, buildingSeatIds, holdIds, peopleOf, rosterMarkdown, type Roster } from './roster.ts';
import {
  blockerInfoMap, missingBlockerIds, computeBlockedIds, planSweep,
  sweepDiagnostics, strandedNeedsInfo, rollUpParents, filingErrors,
  type BlockerInfo, type SweepStep,
  unroutableChanges,
} from './blocked.ts';
import { agentAssigneeIds, seatProjectRestrictions, seatRestrictionAnnouncements, withinWorkMode, type WorkMode, type WorkModes } from './work-mode.ts';
import {
  selectRole, sliceFor, triageSlice, actionableSummary, type Selection, type ActionableSummary, type SelectionInput,
} from './select.ts';
import { planEpicSync, epicsNeedingClosedCheck, trackedEpics, type EpicStep } from './epics.ts';
import { attentionReasons, attentionTransitions, type AttentionReason } from './attention.ts';
import { pendingHandoffFor } from './pending-handoff.ts';
import { acceptanceChecklistBlock, acceptanceLines } from './handoff-guard.ts';
import { buildingDigest, DIRECTION_EVENT_TYPES, STATUS_EVENT_TYPES, qaDigest, type DigestEvent } from './digest.ts';
import { loadRepoConfigTolerant, resolveRepoConfig, effectiveBranchTemplate } from './repo-config.ts';
import { dirForRepo, reposOf } from './config.ts';
import { holdRepos, readFootprintEvents, type FootprintEvents } from './footprint-run.ts';
import { planOverlaps, decideOverlaps, heldLine, emptyOverlapDecision, type OverlapDecision } from './overlap.ts';
import { readOverlapQuestions } from './overlap-run.ts';
import { footprintDigestSection, footprintOf } from './footprint.ts';
import { checkCrewFloor } from './crew-floor.ts';
import { checkTrackerInterface, readForRoute } from './tracker-interface-read.ts';
import { repairAgentRows } from './agents-auto-sync.ts';
import { repairInterfaceMapping, repairRepoList, repairRows } from './self-repair.ts';
import { refreshRepoRows } from './repo-refresh.ts';
import { diskFullStop } from './sandbox-hygiene.ts';
import { signOutStops, ticketSeatStop } from './toolchain-attention.ts';
import { openShipAttention, clearShipAttention, raiseShipAttention, listTruncatedItem, listTruncatedKey, recheckBaseStops, recheckEnvironmentStops, checkRepoDisks, repoStopFor } from './ship-attention.ts';
import { checkPushAuth } from './push-auth-check.ts';
import { branchRenderer, existingBranchForTicket, locateBranchForTicket, worktreeForTicket } from './ticket-branch.ts';
import { clearStaleIdleSeats, liveRuns } from './live-runs.ts';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { State } from './state.ts';
import { planHoldReleases, shipIdByName } from './ship-affinity.ts';
import { seatPins } from './seat-owner.ts';
import { planStalled, type Stalled } from './stalled.ts';
import type { Emitter } from './events.ts';

export interface CycleDecision {
  tickets: Ticket[];
  comments: Comment[];
  roster: Roster;
  /** The workspace's Ships rows (CREW-1371), empty when it has no Ships table. */
  ships: ShipRow[];
  blocked: Set<string>;
  /** The footprints and pushes on record (CREW-3387, CREW-4967). */
  footprintEvents?: FootprintEvents;
  /** Fixed tickets held for a merge conflict with active work, and the question writes that follow (CREW-4967). */
  overlaps?: OverlapDecision;
  info: BlockerInfo;
  sweep: SweepStep[];
  /**
   * Epics whose status no longer matches their tickets (CREW-1255). Planned
   * here, applied by the caller beside `sweep` — see epics.ts.
   */
  epicSync: EpicStep[];
  /** Tickets past the building roles that still carry a ship hold (CREW-1386); applied by the caller beside `sweep`. */
  holdReleases?: Ticket[];
  /** This cycle's `Repos` rows (CREW-4265); absent when they were not read. */
  repoRows?: Array<{ id: string }>;
  /** Tickets gone quiet with nothing engaged on them (CREW-1401). */
  stalled?: Stalled[];
  stranded: Ticket[];
  selection: Selection;
  /** Everything actionable this cycle, pooled across every pending role (ISSUE-382). */
  actionable: ActionableSummary;
  watermark: string;
  /** Runner direction events plus `pushed` markers, for the digest (CREW-1761). */
  directionEvents?: DigestEvent[];
  /** Status moves from the event log, for the digest's `accepted by` (CREW-3144). */
  statusChanges?: StatusChange[];
  /**
   * The exact input `selectRole` ranked this cycle — exposed so the caller
   * can re-rank the winning role's candidates itself (ISSUE-395's claim
   * step) without reconstructing holds/seats/contract from scratch, and
   * risking that reconstruction drifting from what this cycle actually saw.
   */
  selectionInput: SelectionInput;
  /**
   * This cycle's "needs a person" set (ISSUE-928) — `{ ticketId: [reason,
   * ...] }` for every OPEN ticket currently carrying at least one of
   * needs_info/needs_planning/needs_review. `decideCycle` itself makes no
   * writes, so the caller persists this via `state.attention(route).persist(...)`
   * once the cycle is otherwise committed, beside the existing
   * `fairness(route).record(...)` call.
   */
  attention: Record<string, AttentionReason[]>;
  /** Ids of open tickets with no repository that are not exempt (CREW-2548); the caller persists via `state.unroutable(route).persist(...)`. */
  unroutable: string[];
}

export interface CycleOptions {
  route: Route;
  ship: Ship;
  state: State;
  emit: Emitter;
  roles?: RoleName[];
  /** A dry run repairs nothing (CREW-4038). */
  dryRun?: boolean;
}

/**
 * Everything a cycle decides, with no writes at all.
 *
 * Blocked-ness is computed once from the WHOLE payload before any role
 * slicing: a blocker can belong to another role's slice, so a per-role
 * computation would read a cross-role dependency as resolved.
 */
export async function decideCycle(o: CycleOptions): Promise<CycleDecision> {
  const { route, ship, state, emit } = o;
  // CREW-4038: the app's declaration is read, and the stored mapping repaired,
  // before the Tracker is built from it.
  const iface = await readForRoute(route, ship);
  if (!o.dryRun) await repairInterfaceMapping({ route, ship, state, emit }, iface);
  const tracker = new Tracker(route, ship);
  tracker.onReadFailure = (m) => emit.warn(m);
  emit.enter('poll');

  // CREW-1774: only the ticket and comment reads are load-bearing; a failed
  // optional read (a 502, an HTML error page) yields its empty default with a
  // warn, so one flaky endpoint degrades the pass instead of aborting it.
  const optional = async <T>(what: string, read: Promise<T>, fallback: T): Promise<T> => {
    try { return await read; } catch (err) {
      emit.warn(`reading ${what} failed: ${err instanceof Error ? err.message : String(err)}`);
      return fallback;
    }
  };
  // CREW-3453: the ticket query is built from the work modes and the Crew rows,
  // so those are read first (both are small) and the tickets after.
  const [crewRows, projectModes, ships] = await Promise.all([
    tracker.crewRows(),
    optional('project work modes', tracker.projectWorkModes(), new Map()),
    optional('ships', tracker.shipRows(), []),
  ]);
  // CREW-4038: crew's own bookkeeping, repaired before anything is decided from it.
  if (!o.dryRun) await repairRows({ route, ship, state, emit, crewRows, ships });
  // CREW-4859: crew's own persona and skill files, when the workspace is behind them.
  if (!o.dryRun) await repairAgentRows({ route, ship, state, emit });
  // CREW-4260: settings changed on a Repos row take effect from this cycle on.
  const repoRows = await refreshRepoRows({ route, stateDir: ship.stateDir, columns: tracker.contract.repos, fetchRows: () => tracker.repoRowsForMap() });
  if (!o.dryRun && repoRows) await repairRepoList({ route, ship, state, emit }, repoRows);
  // CREW-3689: a seat left idle by an earlier version still names its last ticket.
  await clearStaleIdleSeats(tracker, route, crewRows, liveRuns(state.dir), emit);
  const scopeHolds = new Set(holdIds(buildRoster(configuredMembers(route), crewRows)));
  // CREW-5005: a hybrid ticket on another ship's seat is that ship's; a dead ship's QA seat is up for takeover.
  const pins = seatPins({ crewRows, ships, myShipId: shipIdByName(ships, ship.name), seats: route.resolved?.seats ?? {} });
  const scope: TicketScope = {
    modes: projectModes,
    agentAssignees: new Set([...agentAssigneeIds(crewRows, (id) => scopeHolds.has(id)), ...pins.orphanedQaSeats]),
    triageSeat: route.resolved?.seats.triage,
  };
  const [tickets, epicRows, stalledEvents] = await Promise.all([
    tracker.openTickets(scope),
    optional('epics', tracker.epicRows(), []),
    tracker.events('stalled'),
  ]);
  const comments = await tracker.commentsForTickets(tickets.map((t) => t.id));
  // CREW-1761: the runner's own directions live in the event log, not Comments.
  const directionEvents = (await Promise.all([...DIRECTION_EVENT_TYPES, ...STATUS_EVENT_TYPES, 'pushed'].map((t) => tracker.events(t)))).flat();
  const statusChanges = await tracker.statusChanges();
  emit.note(`${tickets.length} open ticket(s), ${comments.length} comment(s)`, {
    data: { tickets: tickets.length, comments: comments.length },
  });

  // ISSUE-385: the epic-in-progress tiebreaker priority.ts reads is computed
  // here, once, rather than fetched inside priority.ts itself — that module
  // stays free of contract/tracker concerns. Annotating these Ticket objects
  // in place means every downstream consumer (select.ts, digest.ts, fleet.ts)
  // sees it too, since they all read from this same array or slices of it.
  const epicColumn = tracker.contract.columns.epic;
  const positionColumn = tracker.contract.columns.position;
  const epicBuilding = tracker.contract.epics.statuses.building;
  const epicStatusColumn = tracker.contract.epics.statusColumn;
  const epicStatusById = new Map(epicRows.map((e) => [e.id, (e[epicStatusColumn] as string | null) ?? null]));

  // CREW-1255: what each epic SHOULD say, given its tickets. Never fatal —
  // an epic left stale for a cycle costs nothing, a poll that dies here
  // costs the whole cycle. Folded into the map above so this cycle already
  // ranks by the corrected status rather than the one about to be replaced.
  let epicSync: EpicStep[] = [];
  try {
    const candidates = trackedEpics(epicRows, tracker.contract);
    const outstanding = await tracker.epicTickets(candidates.map((e) => e.id), { closed: false });
    const closed = await tracker.epicTickets(
      epicsNeedingClosedCheck(candidates, outstanding, tracker.contract), { closed: true },
    );
    epicSync = planEpicSync(candidates, outstanding, closed, tracker.contract);
    for (const s of epicSync) epicStatusById.set(s.epic.id, s.to);
  } catch (e) {
    emit.warn(`could not take stock of epics this cycle: ${(e as Error).message}`);
  }
  for (const t of tickets) {
    const epicId = t[epicColumn];
    t.epicInProgress = typeof epicId === 'string' && epicStatusById.get(epicId) === epicBuilding;
    // CREW-1552: normalise the contract's position column onto `position`,
    // which is where the ranker reads it. A NUMBER can arrive as a string.
    const pos = t[positionColumn];
    const n = typeof pos === 'string' && pos.trim() !== '' ? Number(pos) : pos;
    t.position = typeof n === 'number' && Number.isFinite(n) ? n : null;
  }

  const extra = await tracker.ticketsByIds(missingBlockerIds(tickets));
  const info = blockerInfoMap(tickets, extra);
  await reportTruncated(tracker, route.route, state, emit);
  // The app's own resolved set (CREW-3642/3646): a mapped `closed_obsolete` counts everywhere.
  const resolvedStatuses = new Set(tracker.contract.statuses.resolved);
  const blocked = computeBlockedIds(tickets, info, { resolved: resolvedStatuses });
  // CREW-4967: a `fixed` ticket whose pushed branch conflicts, in a trial
  // merge, with an active ticket further along is held from QA until that one
  // is merged, unless its operator chose Continue. It stays `fixed`; joining
  // `blocked` is what keeps QA from taking it.
  const footprintEvents = await optional('footprint events', readFootprintEvents(tracker), { declared: new Map(), pushed: new Map() });
  let overlaps = emptyOverlapDecision();
  try {
    const found = planOverlaps({ tickets, pushed: footprintEvents.pushed, holdRepos: holdRepos(route) });
    const rows = await readOverlapQuestions(tracker, route, comments);
    overlaps = decideOverlaps(found, rows, { askable: true });
  } catch (e) {
    emit.warn(`could not work out overlaps this cycle: ${(e as Error).message}`);
  }
  for (const id of overlaps.held.keys()) blocked.add(id);

  emit.enter('sweep');
  const roster = buildRoster(configuredMembers(route), crewRows);
  const holds = new Set(holdIds(roster));
  const workModes: WorkModes = {
    modes: projectModes,
    agentAssignees: new Set([...agentAssigneeIds(crewRows, (id) => holds.has(id)), ...pins.orphanedQaSeats]),
    seatPins: pins,
    seatProjects: seatProjectRestrictions(crewRows, tracker.contract.crew.projects, (id) => holds.has(id)),
  };
  // CREW-4261: a seat's project list takes effect the moment a ship runs this
  // version, so say so once in the log, naming the seat and its projects.
  try {
    const log = state.seatProjectsAnnounced(route.route);
    const restrictions = workModes.seatProjects ?? new Map<string, Set<string>>();
    const previous = log.previous();
    if (restrictions.size || Object.keys(previous).length) {
      const names = restrictions.size ? new Map((await optional('projects', tracker.projectRows(), [])).map((p) => [p.id, p.name ?? p.id])) : new Map<string, string>();
      const seatNames = new Map(crewRows.map((c) => [c.id, c.name ?? c.id]));
      const { lines, next } = seatRestrictionAnnouncements(previous, restrictions, (id) => seatNames.get(id) ?? id, (id) => names.get(id) ?? id);
      for (const l of lines) emit.note(l);
      if (lines.length || Object.keys(previous).length !== Object.keys(next).length) log.persist(next);
    }
  } catch (e) {
    emit.warn(`could not record seat project restrictions: ${(e as Error).message}`);
  }
  const diag = sweepDiagnostics(tickets, info);
  for (const d of diag.dangling) emit.warn(`dangling blocked_by reference, ignored: ${d}`);
  if (diag.selfBlocked.length) {
    emit.warn(`ticket(s) blocking themselves, parked permanently: ${diag.selfBlocked.join(', ')}`);
  }
  const sweep = planSweep(tickets, info, blocked, workModes, resolvedStatuses);
  const holdReleases = planHoldReleases(tickets, tracker.contract);
  const stalled = planStalled(tickets, comments, ships, tracker.contract, holds, Date.now(), workModes, stalledEvents);
  const skipped = await skippedCounts(tracker, tickets, projectModes);
  if (skipped.manual || skipped.hybrid) {
    emit.note(`sweeps skipped ${skipped.manual} manual/project-less and ${skipped.hybrid} unassigned hybrid ticket(s)`, {
      data: { sweepSkipped: skipped },
    });
  }

  // What a watcher can't otherwise see without `crew status`: the queue
  // behind the winning role. Emitted every cycle, empty or not, since each
  // cycle is its own event-stream id — a view folding only the latest cycle
  // has nothing to fall back on if a quiet cycle skipped the emit (ISSUE-399).
  const blockedIssues = tickets.filter((t) => blocked.has(t.id)).map(displayKey);
  emit.note(`${blockedIssues.length} ticket(s) parked as blocked`, { data: { blocked: blockedIssues } });
  const qaHeld = tickets.filter((t) => t.status === tracker.contract.statuses.verifying).map(displayKey);
  emit.note(`${qaHeld.length} ticket(s) held in QA`, { data: { qaHeld } });

  const stranded = strandedNeedsInfo(tickets, blocked, holds);
  for (const t of stranded) {
    emit.emit('needs_info with all blockers resolved — the operator\'s call, not the crew\'s', {
      ticket: t.issue_id,
    });
  }
  const coordinating = {
    reportTypeColumn: tracker.contract.columns.reportType,
    coordinatingValue: tracker.contract.coordinatingValue,
  };
  for (const r of rollUpParents(tickets, resolvedStatuses, coordinating)) {
    if (r.complete) {
      emit.note(`every child is done — this coordinating ticket is too`, { ticket: r.parent.issue_id });
    }
  }
  // CREW-2548: warn when a ticket FIRST becomes unroutable, not every cycle —
  // on an imported board that is hundreds of lines every two minutes. One
  // info summary per cycle; the ids ride in `data` for `status --json`.
  const unroutableTickets = filingErrors(tickets, {
    ...coordinating,
    repoExemptValues: tracker.contract.repoExemptReportTypes,
  });
  const unroutable = unroutableTickets.map((t) => t.id);
  const { added, gained } = unroutableChanges(
    unroutableTickets, state.unroutable(route.route).previous(), tickets, tracker.contract.columns.externalId,
  );
  for (const { ticket: t, synced } of added) {
    emit.warn(
      synced
        ? 'no repository — not crew work until one is set'
        : 'no repo and not marked coordinating/question/investigation — a filing error, not an epic, and unroutable as written',
      { ticket: t.issue_id },
    );
  }
  for (const t of gained) emit.note('now has a repository — no longer unroutable', { ticket: t.issue_id });
  if (unroutableTickets.length) {
    // CREW-3285: only a ticket that was routable last cycle is news to a person at a terminal.
    (added.length ? emit.emit : emit.note).call(emit,
      `${unroutableTickets.length} open ticket(s) have no repository and are not routable (${added.length} new since last cycle)`,
      { step: 'sweep', data: { unroutable: unroutableTickets.map(displayKey), newUnroutable: added.map((a) => displayKey(a.ticket)) } },
    );
  }

  // ISSUE-928: which open tickets need a PERSON right now, and which of
  // those reasons are NEW since last cycle. Diffed at the (ticket, reason)
  // grain against the persisted set — see attention.ts and the ticket's own
  // "Decision 2" for why a reason that drops out and later reappears fires
  // again rather than being treated as already-notified.
  const attentionCurrent: Record<string, AttentionReason[]> = {};
  for (const t of tickets) {
    const reasons = attentionReasons(t, tracker.contract);
    if (reasons.length) attentionCurrent[t.id] = reasons;
  }
  const attentionPrevious = state.attention(route.route).previous() as Record<string, AttentionReason[]>;
  const transitions = attentionTransitions(attentionPrevious, attentionCurrent);
  let mintFailed = false;
  for (const tr of transitions) {
    const ticket = tickets.find((t) => t.id === tr.ticketId);
    if (!ticket) continue;
    // Fetch-or-create, not a plain read: minting the same (view, model,
    // record) link twice is idempotent (RecordLinksService.mintForRecord
    // upserts), which is what makes this safe to call from a
    // decision-making pass that otherwise performs no writes.
    const url = await tracker.recordLinkUrl(ticket.id);
    if (!url && route.resolved?.recordLinkViewId) mintFailed = true;
    emit.emit(
      `needs a person: ${tr.reasons.join(', ')} — ${ticket.title}`,
      {
        step: 'sweep',
        ticket: ticket.issue_id,
        data: {
          attention: tr.reasons,
          title: ticket.title ?? undefined,
          ...(url ? { url } : {}),
        },
      },
    );
  }
  if (mintFailed) {
    emit.warn('could not mint a record-link URL for at least one attention event this cycle', { step: 'sweep' });
  }

  emit.enter('select');
  const watermark = state.watermark(routeSlug(route.route));
  // CREW-1403: clear any base stop that has resolved BEFORE selecting, so a
  // repo level again is startable this very cycle without an agent run.
  for (const repo of recheckBaseStops(state, route)) {
    emit.emit(`${repo}: primary checkout is level again — building lanes resume for that repo`, { step: 'select' });
  }
  // ISSUE-1406: the same raise/clear for the other environment stops — a tool
  // now on the scheduler PATH, and free disk beside each repo.
  for (const what of recheckEnvironmentStops(state, route, ship)) {
    emit.emit(`${what}: no longer missing from the scheduler PATH — stop cleared`, { step: 'select' });
  }
  await checkRepoDisks({ state, emit, route, ship });
  // CREW-5015: a refused push is raised here, before selection, and clears itself once a push is accepted.
  await checkPushAuth({ state, emit, route, ship });
  // EPIC-053 §4: below the workspace's crew floor nothing is picked; the
  // heartbeat and sweeps still run, and the item clears the cycle it is met.
  // CREW-3579: an app declaring an interface this crew cannot read, or not conforming to it, stops the same way.
  const floorStop = (await checkCrewFloor({ state, emit, route, ship })) ?? (await checkTrackerInterface({ state, emit, route, ship }, { read: async () => iface }));
  const itemStop = repoStopFor(openShipAttention(state), route);
  // CREW-3034: a full docker host stops every repo, not one.
  const diskStop = diskFullStop(state);
  // CREW-4040: seats whose toolchain is signed out are not selected.
  const signedOut = await signOutStops(state, ship, route);
  const selectionInput = {
    ...(signedOut ? { seatStop: ticketSeatStop(route, signedOut) } : {}),
    repoStop: floorStop ? () => floorStop : diskStop ? () => diskStop : itemStop,
    workModes,
    tickets, comments, watermark, blocked,
    holds,
    ...peopleOf(roster, crewRows),
    buildingSeats: buildingSeatIds(crewRows, route.resolved!.seats),
    statusChanges,
    parkBackedOff: (id: string, replyAt: string) => noopBackedOff(ship.stateDir, id, Date.now(), replyAt),
    seats: route.resolved!.seats,
    paused: state.pausedRoles(['dev', 'design', 'qa']),
    contract: tracker.contract,
    ships: { myShipId: shipIdByName(ships, ship.name), rows: ships },
  };
  const selection = selectRole(selectionInput);
  const actionable = actionableSummary(selectionInput, selection.pending);
  const decision: CycleDecision = {
    tickets, comments, roster, ships, blocked, footprintEvents, overlaps, info, sweep, epicSync, holdReleases, stalled, stranded, selection, actionable, watermark, directionEvents, statusChanges,
    selectionInput, attention: attentionCurrent, unroutable, repoRows,
  };

  // AFTER every role has been evaluated, never during: advancing inside the
  // first role's check would hide that role's new comments from the second.
  //
  // Advanced to the newest thing this cycle actually SAW, never to the clock
  // — using `now` would silently skip anything written between the fetch and
  // the write, and losing a signal is worse than repeating one.
  const advanced = state.advanceWatermark([...comments, ...tickets], routeSlug(route.route));
  if (advanced !== watermark) {
    emit.note(`watermark ${watermark.slice(0, 19)} -> ${advanced.slice(0, 19)}`, {
      step: 'poll', data: { from: watermark, to: advanced },
    });
  }
  if (selection.selected) {
    writeDigest(o, decision, selection.selected, state.dir);
    emit.emit(
      `roles with work: ${selection.pending.join(' ')} -> '${selection.selected}' wins this cycle` +
        `; the rest stay pending for the next`,
      { role: selection.selected, data: { rank: selection.ranks[selection.selected], pending: selection.pending } },
    );
  } else {
    emit.enter('idle');
    emit.emit('nothing pending');
  }
  return decision;
}

/**
 * Where a role's queue digest lives. Per route AND per role: a ship
 * serves several projects, and each seat gets its own slice.
 *
 * `route` here is already filename-safe (`routeSlug`'d by the caller) — a
 * raw `workspace/project` string would put a `/` in what has to be one path
 * segment. `runId` (CREW-2821) names one run's own copy, so concurrent runs
 * of one role do not overwrite each other's brief.
 */
export const digestPath = (stateDir: string, route: string, role: RoleName, runId?: string): string =>
  join(stateDir, `digest-${route}-${role}${runId ? `-${runId}` : ''}.md`);

/**
 * The ticket one run was handed (CREW-2821), and how to tell whether another
 * live run on this ship holds some other ticket. Several runs of one role
 * share the same fetched queue; without this, run 2's digest lists run 1's
 * `in_progress` ticket as "yours, resume it first".
 */
export interface OwnRun {
  ticket: { id: string; issue_id: string; issue_tag?: string | null; description?: unknown };
  inFlight: (ticketId: string) => boolean;
  /** The Map behind the ticket's epic, rendered for the brief (CREW-3444); absent when the section does not apply. */
  mapBrief?: string | null;
  /** The pattern behind the ticket's epic, from its frozen snapshot (CREW-4855); absent when the section does not apply. */
  patternBrief?: string | null;
  /** CREW-4682: the pull request feedback round the ticket is carrying, listed for a building seat; absent when it has none. */
  feedbackBrief?: string | null;
  /** CREW-4875: the automated review of the head QA is testing, marked untrusted; absent when the step is off for the ticket. */
  reviewBrief?: string | null;
}

/** Drops every ticket another live run on this ship holds; the run's own ticket stays. */
export function otherRunsRemoved<T extends { id: string }>(tickets: T[], own?: OwnRun): T[] {
  if (!own) return tickets;
  return tickets.filter((t) => t.id === own.ticket.id || !own.inFlight(t.id));
}

export function ownRunBanner(own: OwnRun): string {
  const banner = `**Your ticket for this run: ${own.ticket.issue_tag ?? own.ticket.issue_id}.** Work this one. Any other ticket a live run ` +
    `on this ship is already working has been left out of this digest: it belongs to that run.`;
  // CREW-2970: the hand-off guard wants every Acceptance line quoted; hand the seat the block to copy.
  const block = acceptanceChecklistBlock(acceptanceLines(own.ticket.description));
  const withBlock = block ? `${banner}\n\n\`\`\`\n${block}\n\`\`\`` : banner;
  const withRound = own.feedbackBrief ? `${withBlock}\n\n${own.feedbackBrief}` : withBlock;
  const withReview = own.reviewBrief ? `${withRound}\n\n${own.reviewBrief}` : withRound;
  const withMap = own.mapBrief ? `${withReview}\n\n${own.mapBrief}` : withReview;
  return own.patternBrief ? `${withMap}\n\n${own.patternBrief}` : withMap;
}

/**
 * Write the digest the winning seat will be handed.
 *
 * Without this the agent fetches the whole tracker itself at the top of every
 * run — ~691 KB of JSON, ~275 KB of it case history for tickets it will never
 * touch, paid again every cycle. The digest is the same data the poll has
 * already fetched, filtered to one role and already in pick order.
 *
 * Never fatal: a digest that cannot be rendered or written just means the
 * agent falls back to fetching, which is slower rather than wrong.
 */
export function writeDigest(
  o: CycleOptions, d: CycleDecision, role: RoleName, stateDir: string, runId?: string,
  own?: OwnRun,
): boolean {
  const me = o.route.resolved?.seats[role];
  if (!me) return false;
  try {
    // The repo's own convention, not the crew's assumption — and each repo
    // has its own, so this is resolved per ticket rather than once for the
    // route's directory. Cached by directory: an area of a dozen repos
    // must not re-read and re-parse the same .crew.yaml once per row.
    const repoCache = new Map<string, ReturnType<typeof resolveRepoConfig>>();
    const repoFor = (dir: string) => {
      const hit = repoCache.get(dir);
      if (hit) return hit;
      const target = reposOf(o.route).find((r) => r.dir === dir);
      const nameOverride = target ? o.route.repoOverrides[target.name]?.worktreeName : undefined;
      const cfg = resolveRepoConfig(loadRepoConfigTolerant(dir), nameOverride ? { worktrees: { nameOverride } } : undefined, dir,
        target ? rowSettingsFor(o.route, target.name) : undefined);
      repoCache.set(dir, cfg);
      return cfg;
    };
    const fetchedDirs = new Set<string>();
    const dirFor = (t: { repo_id?: string | null }) => dirForRepo(o.route, t.repo_id);
    // ISSUE-969: which template applies depends on the TICKET (its own
    // project tag), not only on the repo — a repo hosts tickets from more
    // than one project, so this is resolved per row via
    // `effectiveBranchTemplate`/`ticketBranchContext`, never cached
    // alongside the repo config itself.
    type BranchTicket = { issue_id: string; title?: string | null; issue_tag?: string | null; project_issue_prefix?: string | null };
    const render = (t: BranchTicket, lowercase?: boolean) => branchRenderer(t, role, lowercase);

    const input = {
      dirFor,
      repoStop: repoStopFor(openShipAttention(o.state), o.route),
      branchFor: (t: BranchTicket & { repo_id?: string | null }) => {
        const cfg = repoFor(dirFor(t) ?? o.route.dir);
        const { prefix } = ticketBranchContext(t as Ticket);
        return render(t, cfg.branch.lowercase)(effectiveBranchTemplate(cfg, prefix));
      },
      // ISSUE-1028: the agent previously had to derive this itself from the
      // Environment section's own worked example, which is rendered before
      // any ticket is picked and so cannot carry this ticket's real project
      // prefix. Rendered here, per ticket, the same way `branchFor` already
      // is.
      worktreeFor: (t: BranchTicket & { repo_id?: string | null }) => {
        const dir = dirFor(t) ?? o.route.dir;
        return worktreeForTicket(dir, repoFor(dir), t, role);
      },
      // Looked for in the ticket's own repository. Asking the route's
      // directory whether a second repo's branch exists always answered no,
      // which QA reads as "no worktree to test" (ISSUE-349).
      existingBranchFor: (t: BranchTicket & { repo_id?: string | null }) => {
        const dir = dirFor(t);
        if (!dir) return null;
        // QA can be handed a ticket another ship built (CREW-1364): the
        // branch is on the remote only until a worktree is cut from it.
        // Say so, rather than MISSING.
        if (role === 'qa') {
          const loc = locateBranchForTicket(dir, repoFor(dir), t, role, fetchedDirs);
          return loc ? (loc.where === 'remote' ? `${loc.branch} (on ${repoFor(dir).branch.remote} only)` : loc.branch) : null;
        }
        return existingBranchForTicket(dir, repoFor(dir), t, role);
      },
      tickets: role === 'triage'
        ? triageSlice(d.tickets, o.route.resolved?.seats.triage, d.selectionInput.workModes)
        : (() => {
            const slice = sliceFor(otherRunsRemoved(d.tickets, own), role);
            const wm = d.selectionInput.workModes;
            // A parked ticket stays listed in a hybrid project whoever it is assigned to,
            // so a person's reply on it is visible in Step 1 (ISSUE-4155).
            const parked = new Set(withinWorkMode(slice.filter((t) => t.status === 'needs_info'), wm, { parkedReplies: true }));
            const kept = new Set(withinWorkMode(slice, wm));
            return slice.filter((t) => kept.has(t) || parked.has(t));
          })(),
      workModes: d.selectionInput.workModes,
      comments: d.comments,
      commentColumns: d.selectionInput.contract?.comments,
      me,
      roster: d.roster,
      // CREW-1371: a comment from another ship is labelled with that ship's
      // name, so two ships under one API key are distinguishable on the queue.
      ships: d.ships,
      myShipId: d.ships.find((s) => (s.name ?? '').trim() === o.ship.name.trim())?.id ?? null,
      watermark: d.watermark,
      events: d.directionEvents,
      statusChanges: d.statusChanges,
      approvedStatus: d.selectionInput.contract?.statuses.approved,
      previousRun: (t: { id: string }) => {
        const r = pendingHandoffFor(stateDir, t.id);
        return r?.finalText ? { finalText: r.finalText.slice(0, 2000), at: r.createdAt } : null;
      },
      blocked: d.blocked,
      blockerInfo: d.info,
      overlapNotes: new Map([...(d.overlaps?.held ?? [])].map(([id, h]) => [id, heldLine(h)])),
    };
    const fp = d.footprintEvents;
    const recorded = fp ? d.tickets.filter((t) => fp.declared.has(t.id) && !['fixed', 'qa', 'verified'].includes(String(t.status)))
      .map((t) => ({ ticket: displayKey(t), paths: footprintOf(t, fp.declared, fp.pushed) })) : [];
    const body = role === 'qa' ? qaDigest(input) : `${buildingDigest(input)}\n\n${footprintDigestSection(o.route.route, recorded, holdRepos(o.route).size > 0)}`;
    const text = own ? `${ownRunBanner(own)}\n\n${body}` : body;
    const path = digestPath(stateDir, routeSlug(o.route.route), role, runId);
    writeFileSync(path, text);
    o.emit.note(`queue digest written for ${role} (${Buffer.byteLength(text)} bytes)`, {
      data: { role, bytes: Buffer.byteLength(text) },
    });
    return true;
  } catch (e) {
    o.emit.warn(`could not write the ${role} digest — the agent will fetch the tracker itself: ${(e as Error).message}`);
    return false;
  }
}

/** The roster block the winning seat is handed. */
export function rosterFor(d: CycleDecision, route: Route, role: RoleName): string {
  return rosterMarkdown(d.roster, route.resolved!.seats[role] ?? null);
}

/**
 * CREW-3453: the sweep summary's skipped-by-mode counts, from the count endpoint
 * (the narrowed ticket query no longer downloads those tickets). A count that
 * cannot be read reads as zero, which omits the note.
 */
async function skippedCounts(
  tracker: Tracker, tickets: Ticket[], modes: Map<string, WorkMode>,
): Promise<{ manual: number; hybrid: number }> {
  if (modes.size === 0) return { manual: 0, hybrid: 0 };
  const c = tracker.contract;
  const idsOf = (m: WorkMode): string[] => [...modes].filter(([, v]) => v === m).map(([id]) => id);
  const manualIds = idsOf('manual');
  const hybridIds = idsOf('hybrid');
  const col = c.columns.slice;
  const [none, manual, hybrid] = await Promise.all([
    tracker.countOpenTickets([{ columnName: col, operator: 'IS_NULL' }]),
    manualIds.length ? tracker.countOpenTickets([{ columnName: col, operator: 'IN', value: manualIds }]) : Promise.resolve(0),
    hybridIds.length ? tracker.countOpenTickets([{ columnName: col, operator: 'IN', value: hybridIds }]) : Promise.resolve(0),
  ]);
  const hybridFetched = tickets.filter((t) => t.project_id && hybridIds.includes(t.project_id)).length;
  return { manual: (none ?? 0) + (manual ?? 0), hybrid: Math.max(0, (hybrid ?? 0) - hybridFetched) };
}

/** Raises an attention item (and announces it) for each list the tracker cut off this cycle; clears the ones that no longer are. */
export async function reportTruncated(tracker: Tracker, route: string, state: State, emit: Emitter): Promise<void> {
  const prefix = listTruncatedKey(route, '');
  const live = new Set<string>();
  for (const [what, limit] of tracker.truncated) {
    const item = listTruncatedItem(route, what, limit);
    live.add(item.key);
    await raiseShipAttention({ state, emit }, item);
  }
  for (const i of openShipAttention(state)) {
    if (i.kind === 'list_truncated' && i.key.startsWith(prefix) && !live.has(i.key)) clearShipAttention(state, i.key);
  }
}
