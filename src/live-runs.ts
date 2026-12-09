/**
 * Which agent runs are live on this ship right now (CREW-2822).
 *
 * With several runs of one role at once (`ship.roleConcurrency`, CREW-2821) a
 * seat or the ship is busy while ANY of its runs lives, so "this run ended"
 * no longer means "go idle". The answer is read from the run sidecars in
 * `<stateDir>/streams` (written at spawn, so a run adopted by a restarted
 * daemon and a one-shot `crew run` count the same as a daemon-spawned one),
 * never from an in-process counter.
 *
 * Known gap: a run between claiming its ticket and spawning its agent has no
 * sidecar yet, so it is not counted for that short window.
 */

import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { readRunSidecar, runIsAlive, type RunSidecar } from './agent.ts';
import { reposOf, routeSlug, type RepoTarget, type RoleName, type Route } from './config.ts';
import { reportedWorktree, type BranchLookupTicket } from './ticket-branch.ts';
import type { Emitter } from './events.ts';
import { runFinished } from './interrupted.ts';
import type { CrewRow, Tracker } from './tracker.ts';
import { lastStreamEvent, readRunNotes } from './run-snapshot.ts';

export interface LiveRun extends RunSidecar {
  streamPath: string;
}

/**
 * The run as it should be shown: on the ticket it claimed, if it moved (CREW-4646). The repo and tag
 * belonged to the starting ticket and are dropped, so no worktree is reported for the wrong one.
 */
export function workingTicket(run: LiveRun): LiveRun {
  if (!run.claimed) return run;
  const { ticket, ticketRecordId } = run.claimed;
  return { ...run, ticket, ticketRecordId, ticketTag: null, repo: null };
}

/**
 * Whether a live run is working the ticket with this record id and `issue_id` (CREW-4674). A run that
 * moved to another ticket is on the claimed one only, so the starting ticket no longer counts as having
 * a live run; a run that never moved matches by record id or, as before, by the key's number.
 */
export function runWorksTicket(run: LiveRun, ticket: { id: string; issue_id: string }): boolean {
  const w = workingTicket(run);
  if (w.ticketRecordId && w.ticketRecordId === ticket.id) return true;
  if (run.claimed) return false;
  const n = (s: string): string => s.replace(/^\D+/, '');
  return !!w.ticket && n(w.ticket) === n(ticket.issue_id);
}

/** Every unfinished run on this ship whose agent process is alive, oldest first. */
export function liveRuns(stateDir: string, isAlive: (sc: RunSidecar) => boolean = runIsAlive): LiveRun[] {
  const dir = join(stateDir, 'streams');
  if (!existsSync(dir)) return [];
  const out: LiveRun[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.jsonl') || name.endsWith('.events.jsonl')) continue;
    const streamPath = join(dir, name);
    if (runFinished(streamPath)) continue;
    const sidecar = readRunSidecar(streamPath);
    if (!sidecar || !isAlive(sidecar)) continue;
    out.push({ ...sidecar, streamPath });
  }
  return out.sort((a, b) => a.spawnedAt.localeCompare(b.spawnedAt));
}

/**
 * What the pool member reports about this ship's run activity (CREW-2906):
 * how many runs are live, and when the latest one finished. Both come from
 * the stream sidecars alone, never a tracker call. A finished run's meta
 * sidecar is written once, on close, so its mtime is the end time; null when
 * no run has finished since the streams directory was last empty (a wipe
 * removes it, so a freshly leased member reads null).
 */
export function runActivity(
  stateDir: string, isAlive: (sc: RunSidecar) => boolean = runIsAlive,
): { activeRuns: number; lastRunEndedAt: string | null } {
  const activeRuns = liveRuns(stateDir, isAlive).length;
  const dir = join(stateDir, 'streams');
  let newest = 0;
  if (existsSync(dir)) {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.jsonl') || name.endsWith('.events.jsonl')) continue;
      const streamPath = join(dir, name);
      if (!runFinished(streamPath)) continue;
      try { newest = Math.max(newest, statSync(`${streamPath}.meta.json`).mtimeMs); } catch { /* no meta: not a finished run */ }
    }
  }
  return { activeRuns, lastRunEndedAt: newest ? new Date(newest).toISOString() : null };
}

/** Live runs other than the one on `ownTicketRecordId`, oldest first. */
export function siblingRuns(runs: LiveRun[], ownTicketRecordId: string | null): LiveRun[] {
  return runs.filter((r) => !ownTicketRecordId || r.ticketRecordId !== ownTicketRecordId);
}

/**
 * What a run's end writes to the seat and the ship row. With no sibling run it
 * is the historical pair (seat idle, ship idle). While a sibling lives the seat
 * stays `working` and the ship `engaged`, both naming the newest sibling's
 * ticket, so whichever run finishes first never marks the others idle.
 */
export async function settleRunEnd(o: {
  tracker: Tracker; shipName: string; route: Route; role: RoleName; memberId?: string;
  ownTicketRecordId: string | null; stateDir: string; emit: Emitter;
  runs?: LiveRun[];
}): Promise<void> {
  const { tracker, emit } = o;
  const all = o.runs ?? liveRuns(o.stateDir);
  // Seats belong to one route, so a sibling on another route does not keep this seat busy;
  // the ship heartbeat below is ship-wide and counts every route.
  const slug = routeSlug(o.route.route);
  const seatSiblings = siblingRuns(all.filter((r) => r.role === o.role && r.route === slug), o.ownTicketRecordId);
  const shipSiblings = siblingRuns(all, o.ownTicketRecordId);
  const newest = (rs: LiveRun[]): LiveRun => rs[rs.length - 1]!;

  if (o.memberId) {
    try {
      if (seatSiblings.length) await tracker.setCrewStatus(o.memberId, 'working', newest(seatSiblings).ticketRecordId);
      else await tracker.setCrewStatus(o.memberId, 'idle');
    } catch (e) {
      emit.warn(`could not clear crew status: ${(e as Error).message}`, { step: 'agent' });
    }
  }
  try {
    if (shipSiblings.length) {
      const n = newest(shipSiblings);
      await tracker.beatEngaged(o.shipName, n.routeName ?? n.route, n.ticketRecordId, n.spawnedAt);
    } else {
      await tracker.beatIdle(o.shipName);
    }
  } catch (e) {
    emit.warn(`could not beat ship idle: ${(e as Error).message}`, { step: 'agent' });
  }
}

/**
 * Seats on this route that read idle yet still carry a current issue (CREW-3689):
 * left by a version that kept the last ticket on the idle write. A seat with a
 * live run on this route is never listed, whatever its row says.
 */
export function staleIdleSeats(
  route: Route, crewRows: CrewRow[], runs: LiveRun[],
): Array<{ role: RoleName; memberId: string }> {
  const slug = routeSlug(route.route);
  const out: Array<{ role: RoleName; memberId: string }> = [];
  for (const [role, memberId] of Object.entries(route.resolved?.seats ?? {}) as Array<[RoleName, string | undefined]>) {
    if (!memberId) continue;
    const row = crewRows.find((r) => r.id === memberId);
    if (!row?.current_issue_id || row.status === 'working') continue;
    if (runs.some((r) => r.role === role && r.route === slug)) continue;
    out.push({ role, memberId });
  }
  return out;
}

/** Clears each stale idle seat's current issue; a failed write is a warning, the next poll retries. */
export async function clearStaleIdleSeats(
  tracker: Tracker, route: Route, crewRows: CrewRow[], runs: LiveRun[], emit: Emitter,
): Promise<void> {
  for (const s of staleIdleSeats(route, crewRows, runs)) {
    try { await tracker.setCrewStatus(s.memberId, 'idle'); }
    catch (e) { emit.warn(`could not clear ${s.role} seat's current issue: ${(e as Error).message}`, { step: 'poll' }); }
  }
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** The `runs` entry `crew status --json` prints for one live run. */
export function describeRun(
  run: LiveRun, route: Route, seatIds: Partial<Record<string, string>>,
  worktreeOf: (target: RepoTarget, t: BranchLookupTicket, role: string) => string | null = (target, t, role) =>
    reportedWorktree(route, target, t, role)?.path ?? null,
  o: { titles?: ReadonlyMap<string, string | null>; previews?: ReadonlyMap<string, string>; tags?: ReadonlyMap<string, string>; now?: number } = {},
) {
  // The sidecar names the route by slug; a seat id is only known for this route's own runs.
  const ownRoute = run.route === routeSlug(route.route);
  const target = run.repo ? reposOf(route).find((t) => t.name === run.repo) : undefined;
  // The sidecar's own tag first: `status --no-tracker` knows no other.
  const tag = run.ticketTag ?? (run.ticket ? o.tags?.get(run.ticket) : undefined);
  return {
    role: run.role,
    seat: ownRoute ? seatIds[run.role] ?? null : null,
    // CREW-3323: the display tag when one is known; `num` and matching stay on the key the run carries.
    ticket: run.ticket ? o.tags?.get(run.ticket) ?? run.ticketTag ?? run.ticket : run.ticket,
    ticketRecordId: run.ticketRecordId,
    repo: run.repo ?? null,
    worktree: target && run.ticket
      ? worktreeOf(target, { issue_id: run.ticket, issue_tag: tag, project_issue_prefix: tag?.replace(/-\d+$/, '') }, run.role)
      : null,
    stream: run.streamPath,
    pid: run.pid,
    startedAt: run.spawnedAt,
    deadline: run.deadline ?? null,
    // CREW-3119: the harness still reads notes, and the process holding its stdin is alive.
    acceptsInput: !!run.acceptsInput && pidAlive(run.ownerPid),
    agentLogId: run.agentLogRowId ?? null,
    // CREW-3247: the ticket's title, from the board (null when it could not be read).
    ticketTitle: run.ticketRecordId ? o.titles?.get(run.ticketRecordId) ?? null : null,
    // CREW-3247: this run's own latest text turn, so two runs of one role each have an excerpt.
    lastEvent: lastStreamEvent(run.streamPath),
    // CREW-3247: a live run needs attention when it has outlived its wall-clock limit. A run that
    // failed is finished and reported on its seat's `lastRun` instead.
    // CREW-3248: operator notes sent to this run through the control API, kept past the pane that sent them.
    notes: readRunNotes(run.streamPath),
    // CREW-3248: the serving periscope preview for this run's ticket, or null when it has none.
    previewUrl: run.ticketRecordId ? o.previews?.get(run.ticketRecordId) ?? null : null,
    attention: run.deadline && Date.parse(run.deadline) < (o.now ?? Date.now()) ? 'past_deadline' as const : null,
  };
}
