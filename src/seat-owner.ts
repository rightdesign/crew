/**
 * Which ship a hybrid ticket belongs to (CREW-5005).
 *
 * In a hybrid project a person hands a ticket to a ship's seat, and that means
 * that ship's accounts do the work through to the pull request. Two facts say
 * which ship that is:
 *
 * - While a seat is assigned (`fixed`, `qa`), the Crew row's `ship_id`.
 * - After QA, when the assignee is a person again and the ship hold is gone
 *   (`verified`, `reviewing`), the event log: the ship of the newest `pushed`
 *   event, moved on by any later `taken_over` from that ship.
 *
 * Another ship acts only when the owner is dead by ship affinity's own rule.
 * Anything that cannot be established (no Ships rows, an unreadable log) reads
 * as the owner's: skipping a cycle costs little, opening a pull request under
 * the wrong person's forge sign-in cannot be taken back.
 *
 * Automatic projects are never pinned. Pure apart from `buildOwnership`'s
 * injected event read.
 */

import { shipStillOwns } from './ship-affinity.ts';
import type { RunnerEvent, ShipRow, Ticket } from './tracker.ts';

export interface SeatPins {
  /** True when the assignee is a seat of another ship that is still around. */
  ownedElsewhere(t: { assignee_id?: string | null }): boolean;
  /** The dead ship whose QA seat the ticket is assigned to, so this ship may take it; else null. */
  takeoverFrom(t: { assignee_id?: string | null }): string | null;
  /** Other ships' QA seats whose ship is dead: they count as agent assignees again. */
  orphanedQaSeats: string[];
}

export interface SeatPinInput {
  crewRows: Array<{ id: string; agent_id?: string | null; ship_id?: string | null }>;
  ships: ShipRow[];
  /** This ship's Ships row id; null when it has none, and then nothing is pinned. */
  myShipId: string | null;
  /** This ship's configured seats, whatever their rows' `ship_id` says. */
  seats: Partial<Record<string, string>>;
  now?: number;
}

export function seatPins(i: SeatPinInput): SeatPins {
  const mine = new Set(Object.values(i.seats).filter((s): s is string => !!s));
  const qaAgent = i.crewRows.find((r) => r.id === i.seats.qa)?.agent_id;
  const others = new Map(
    i.myShipId
      ? i.crewRows
        .filter((r) => !!r.agent_id && !!r.ship_id && r.ship_id !== i.myShipId && !mine.has(r.id))
        .map((r) => [r.id, r])
      : [],
  );
  const rowOf = (t: { assignee_id?: string | null }) => (t.assignee_id ? others.get(t.assignee_id) : undefined);
  const alive = (shipId: string, t?: { assignee_id?: string | null }) =>
    shipStillOwns(i.ships, shipId, t as Ticket | undefined, i.now ?? Date.now());
  return {
    ownedElsewhere: (t) => {
      const row = rowOf(t);
      return !!row && alive(row.ship_id!, t);
    },
    takeoverFrom: (t) => {
      const row = rowOf(t);
      return row && qaAgent && row.agent_id === qaAgent && !alive(row.ship_id!, t) ? row.ship_id! : null;
    },
    orphanedQaSeats: [...others.values()]
      .filter((r) => !!qaAgent && r.agent_id === qaAgent && !alive(r.ship_id!))
      .map((r) => r.id),
  };
}

const metaString = (e: RunnerEvent, key: string): string | null => {
  const v = e.metadata?.[key];
  return typeof v === 'string' && v ? v : null;
};
const when = (e: RunnerEvent): number => Date.parse(e.occurred_at ?? e.created_at ?? '') || 0;

/** The ship that built a ticket, from its own events; null when the log does not say. */
export function builderShipId(events: RunnerEvent[]): string | null {
  let owner: string | null = null;
  for (const e of [...events].sort((a, b) => when(a) - when(b))) {
    const ship = metaString(e, 'ship_id');
    if (!ship) continue;
    if (e.event_type === 'pushed') owner = ship;
    else if (e.event_type === 'taken_over' && metaString(e, 'from') === owner) owner = ship;
  }
  return owner;
}

export interface Ownership {
  /** Ticket ids this ship must not push, open a pull request for, or start a feedback round on. */
  elsewhere: Set<string>;
  /** Ticket ids whose builder is dead, with that ship's id: this ship may take them over. */
  takeover: Map<string, string>;
}

export async function buildOwnership(i: {
  tickets: Ticket[];
  ships: ShipRow[];
  myShipId: string | null;
  /** One ticket's events; a throw reads as "another ship's" for this cycle. */
  events(ticketId: string): Promise<RunnerEvent[]>;
  now?: number;
}): Promise<Ownership> {
  const out: Ownership = { elsewhere: new Set(), takeover: new Map() };
  if (!i.myShipId) return out;
  for (const t of i.tickets) {
    let owner: string | null;
    try {
      owner = builderShipId(await i.events(t.id));
    } catch {
      out.elsewhere.add(t.id);
      continue;
    }
    if (!owner || owner === i.myShipId) continue;
    if (shipStillOwns(i.ships, owner, t, i.now ?? Date.now())) out.elsewhere.add(t.id);
    else out.takeover.set(t.id, owner);
  }
  return out;
}
