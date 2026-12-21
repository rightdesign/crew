/**
 * Project work mode (CREW-1445, widened by CREW-1493 / EPIC-034).
 *
 * A Projects row says `work_mode`:
 *
 * - `automatic` (the default): every lane works the project's tickets by status.
 * - `manual`: no agentic automation at all. No lane — dev, design, QA or
 *   triage — selects, claims or wakes for the project's tickets.
 * - `hybrid`: a lane considers a ticket only when it is assigned to an agent
 *   (a Crew row with a linked `agent_id` that is not a hold row of this ship).
 *   A seat assignment names a ship (CREW-5005): a ticket assigned to another
 *   ship's seat is that ship's while it is alive, in every lane. Once it is
 *   dead, its QA seat's tickets may be taken over (`seat-owner.ts`).
 *
 * An archived project (CREW-4262, the Projects row's optional `archived` flag)
 * is read as `manual` whatever its stored mode: no lane selects its tickets,
 * the sweeps skip them. A run already in flight is not interrupted; nothing
 * further starts. Clearing the flag restores the stored mode next cycle.
 *
 * A ticket with no `project_id` has no mode to read and is treated as manual.
 * A missing column or a null value is `automatic`, so an install that has not
 * added the column behaves exactly as it did before.
 */

import type { Contract } from './contract.ts';

export type WorkMode = 'automatic' | 'manual' | 'hybrid';

/** What the selection needs to apply work mode: each project's mode, and who counts as an agent. */
export interface WorkModes {
  /** Project row id -> mode. Empty means the workspace has no readable Projects table: no filtering. */
  modes: Map<string, WorkMode>;
  /** Crew row ids that are an agent (non-null `agent_id`) and not a hold of this ship. */
  agentAssignees: Set<string>;
  /**
   * Crew row id -> the projects an AGENT seat is restricted to (CREW-4261).
   * Only rows with a non-empty list appear; absent or empty restricts nothing.
   */
  seatProjects?: Map<string, Set<string>>;
  /** Which hybrid tickets another ship's seat owns (CREW-5005, `seat-owner.ts`). Absent pins nothing. */
  seatPins?: {
    ownedElsewhere(t: { assignee_id?: string | null }): boolean;
    takeoverFrom(t: { assignee_id?: string | null }): string | null;
  };
}

/** The ids a Crew row's multi-link holds, tolerating a missing column, null, a bare id or `{id}` objects. */
export function linkIds(v: unknown): string[] {
  const list = Array.isArray(v) ? v : v ? [v] : [];
  return list
    .map((x) => (typeof x === 'string' ? x : x && typeof x === 'object' && typeof (x as { id?: unknown }).id === 'string' ? (x as { id: string }).id : ''))
    .filter(Boolean);
}

/**
 * Each agent seat's project restriction (CREW-4261, EPIC-112 Map v1 §8). A
 * person's row (no agent, or a hold) is never restricted: the list only steers
 * which projects offer them in the assignee picker. An empty list, or a Crew
 * table without the column, yields no entry, so that seat works every project.
 */
export function seatProjectRestrictions(
  crewRows: Array<{ id: string; agent_id?: string | null }>,
  column: string,
  isHoldRow: (id: string) => boolean,
): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const r of crewRows) {
    if (!r.agent_id || isHoldRow(r.id)) continue;
    const ids = linkIds((r as Record<string, unknown>)[column]);
    if (ids.length) out.set(r.id, new Set(ids));
  }
  return out;
}

/**
 * `tickets` minus those outside `seat`'s project list. A seat with no list (or
 * no seat, or absent `wm`) keeps everything; a restricted seat drops a ticket
 * with no project too. Applies in every lane and at every status.
 */
export function withinSeatProjects<T extends { project_id?: string | null }>(
  tickets: T[],
  wm: WorkModes | undefined,
  seat: string | undefined,
): T[] {
  const allowed = seat ? wm?.seatProjects?.get(seat) : undefined;
  if (!allowed) return tickets;
  return tickets.filter((t) => !!t.project_id && allowed.has(t.project_id));
}

/** Whether a Projects row is archived. A missing column or a null value is not archived. */
export function isArchivedProject(row: Record<string, unknown>, contract: Contract): boolean {
  const v = row[contract.columns.archived];
  return v === true || v === 'true';
}

/** Every project row's mode, keyed by row id. An archived project reads as manual. */
export function projectWorkModes(
  rows: Array<Record<string, unknown> & { id: string }>,
  contract: Contract,
): Map<string, WorkMode> {
  const out = new Map<string, WorkMode>();
  for (const r of rows) {
    const v = r[contract.columns.workMode];
    if (isArchivedProject(r, contract)) { out.set(r.id, 'manual'); continue; }
    out.set(r.id, v === contract.manualWorkMode ? 'manual' : v === contract.hybridWorkMode ? 'hybrid' : 'automatic');
  }
  return out;
}

/**
 * Crew rows that count as "an agent" for a hybrid project: linked to an Agents
 * row and not one of this ship's hold rows (a hold is a person, or a person's
 * interactive session — never automation).
 */
export function agentAssigneeIds(
  crewRows: Array<{ id: string; agent_id?: string | null }>,
  isHoldRow: (id: string) => boolean,
): Set<string> {
  return new Set(crewRows.filter((r) => !!r.agent_id && !isHoldRow(r.id)).map((r) => r.id));
}

/** The mode governing a ticket. No project is manual; an unknown project id is automatic. */
export function modeOf(t: { project_id?: string | null }, wm: WorkModes): WorkMode {
  if (!t.project_id) return 'manual';
  return wm.modes.get(t.project_id) ?? 'automatic';
}

/**
 * `tickets` minus those automation may not touch: manual and project-less
 * tickets always drop; hybrid tickets drop unless assigned to an agent.
 * Absent `wm` (tests, a workspace with no Projects table) filters nothing.
 * `parkedReplies` lets a hybrid ticket through whatever its assignee, for the
 * one caller looking for a person's reply on a parked ticket.
 */
export function withinWorkMode<T extends { project_id?: string | null; assignee_id?: string | null }>(
  tickets: T[],
  wm: WorkModes | undefined,
  opts: { parkedReplies?: boolean } = {},
): T[] {
  if (!wm || wm.modes.size === 0) return tickets;
  return tickets.filter((t) => {
    const mode = modeOf(t, wm);
    if (mode === 'automatic') return true;
    if (mode === 'manual') return false;
    // A parked ticket awaiting a person's reply is in scope whoever it is
    // assigned to (ISSUE-4155); the caller has already limited it to `needs_info`.
    if (opts.parkedReplies) return true;
    if (wm.seatPins?.ownedElsewhere(t)) return false;
    return !!t.assignee_id && wm.agentAssignees.has(t.assignee_id);
  });
}

/** What a release hand-back to the building status needs to pick its assignee. */
export interface HandBackLanes {
  workModes: Pick<WorkModes, 'modes'>;
  devSeat?: string | undefined;
  designSeat?: string | undefined;
}

/**
 * Who a release hand-back (merge conflict, failed gate) assigns (CREW-5012):
 * nobody, except in a hybrid project, where an unassigned ticket is selected by
 * no lane, so it goes to the seat of the lane that owns it by `needs_design`.
 */
export function handBackAssignee(
  t: { project_id?: string | null; needs_design?: boolean | null },
  lanes: HandBackLanes | undefined,
): string | null {
  if (!lanes || !t.project_id || lanes.workModes.modes.get(t.project_id) !== 'hybrid') return null;
  return (t.needs_design === true ? lanes.designSeat : lanes.devSeat) ?? null;
}

/** Whether a ticket's project is automatic (triage works only those). Absent `wm` is permissive. */
export function isAutomatic(t: { project_id?: string | null }, wm: WorkModes | undefined): boolean {
  if (!wm || wm.modes.size === 0) return true;
  return modeOf(t, wm) === 'automatic';
}

/**
 * Tickets the sweeps (blocked, stalled) must leave alone, counted by why
 * (CREW-1496): `manual` includes project-less tickets, `hybrid` is those not
 * assigned to an agent. Feeds the sweep's run summary so the omission is visible.
 */
export function skippedByMode(
  tickets: Array<{ project_id?: string | null; assignee_id?: string | null }>,
  wm: WorkModes | undefined,
): { manual: number; hybrid: number } {
  const out = { manual: 0, hybrid: 0 };
  if (!wm || wm.modes.size === 0) return out;
  const kept = new Set(withinWorkMode(tickets, wm));
  for (const t of tickets) {
    if (kept.has(t)) continue;
    out[modeOf(t, wm) === 'manual' ? 'manual' : 'hybrid']++;
  }
  return out;
}

/**
 * `tickets` minus `verified` ones in a manual (or project-less) project: the
 * release phase never merges, counts or warns about them (CREW-1496).
 * Hybrid is deliberately NOT filtered — a verified hybrid ticket releases
 * exactly like an automatic one. Every other status passes through untouched.
 */
export function withoutManualVerified<T extends { status: string; project_id?: string | null }>(
  tickets: T[],
  verifiedStatus: string,
  wm: WorkModes | undefined,
): T[] {
  if (!wm || wm.modes.size === 0) return tickets;
  return tickets.filter((t) => t.status !== verifiedStatus || modeOf(t, wm) !== 'manual');
}

/** `Name (mode)` per project, for `crew status`; an archived project reads `Name (archived)`. */
export function projectModeLabels(
  rows: Array<{ id: string; name?: string; mode: WorkMode; archived?: true }>,
): Array<{ id: string; name: string; mode: WorkMode; archived?: true; label: string }> {
  return rows.map((r) => {
    const name = r.name ?? r.id;
    return { id: r.id, name, mode: r.mode, ...(r.archived ? { archived: true as const } : {}), label: `${name} (${r.archived ? 'archived' : r.mode})` };
  });
}

/**
 * The log lines for seat restrictions not yet announced (CREW-4261): one per
 * seat whose list is new or changed since `previous`, naming the seat and the
 * projects it is limited to. `next` is what the caller persists afterwards;
 * it drops a seat whose list was cleared, so restricting it again announces again.
 */
export function seatRestrictionAnnouncements(
  previous: Record<string, string[]>,
  restrictions: Map<string, Set<string>>,
  seatName: (id: string) => string,
  projectName: (id: string) => string,
): { lines: string[]; next: Record<string, string[]> } {
  const next: Record<string, string[]> = {};
  const lines: string[] = [];
  for (const [seat, set] of restrictions) {
    const ids = [...set].sort();
    next[seat] = ids;
    const before = previous[seat];
    if (before && before.length === ids.length && before.every((x, i) => x === ids[i])) continue;
    lines.push(`seat ${seatName(seat)} is limited to project${ids.length === 1 ? '' : 's'} ${ids.map(projectName).join(', ')}; it takes no tickets from any other`);
  }
  return { lines, next };
}
