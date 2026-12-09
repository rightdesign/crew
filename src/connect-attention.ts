/**
 * Nothing `crew connect` warns about is lost (CREW-4039, EPIC-107 Map §8).
 *
 * Connect carries on past a piece it could not provision, link or write, and
 * says so in a line that scrolls past. Each such step is also a
 * `connect_incomplete` ship attention item, keyed by route and step, and an
 * `attention` event under `--json`. Release lock rows keep their runtime kind
 * (`release_lock_missing`), so the release phase clears them too.
 *
 * Failures are held until the route is known (`name`) and the caller flushes,
 * so the events follow `signed_in` and its neighbors. `finish` clears the
 * route's items whose step did not fail this time, except the steps this run
 * never attempted (`hold`). A cycle clears what it can see is in place
 * (`self-repair.ts`). `finish` also clears what other phases raised about the
 * route's key being refused (CREW-4536).
 *
 * Items are stored without being announced: connect has already printed its
 * own line, and the text output does not change.
 */

import { stripCommandHint, type Blocks, type Remedy, type RemedyAction } from './remedy.ts';
import { clearShipAttention, upsert, type ShipAttentionItem, type ShipAttentionKind } from './ship-attention.ts';
import type { State } from './state.ts';

export const connectIncompleteKey = (route: string, step: string): string => `connect_incomplete:${route}:${step}`;

/**
 * Kinds that, with remedy `sign_in`, say only that the tracker refused the
 * route's key (CREW-4536). Each is raised again if it still does.
 */
const REFUSED_KEY_KINDS: ReadonlySet<ShipAttentionKind> = new Set(['agent_log_refused', 'route_stopped', 'run_failed', 'release_stopped']);

export interface StepFailure {
  /** Stable name of the step, unique within a route: `ssh_key`, `seat:qa`. */
  step: string;
  /** What is not in place. Any trailing command instruction is stripped. */
  message: string;
  action: RemedyAction;
  role?: string;
  /** On `needs_admin`, what to ask for. */
  detail?: string;
  /** Present when this stops work; `seat` and `release` take `role`. */
  blocks?: Blocks['scope'];
}

export function connectIncompleteItem(route: string, f: StepFailure, nowIso = new Date().toISOString()): ShipAttentionItem {
  const at = { route, ...(f.role ? { role: f.role } : {}) };
  const remedy: Remedy = { action: f.action, ...at, ...(f.detail ? { detail: f.detail } : {}) };
  return {
    kind: 'connect_incomplete', key: connectIncompleteKey(route, f.step), since: nowIso,
    message: `${route}: ${stripCommandHint(f.message)}`, remedy,
    ...(f.blocks ? { blocks: { scope: f.blocks, ...at } } : {}),
  };
}

export class ConnectSteps {
  private route: string | undefined;
  private flushed = false;
  private readonly pending: Array<StepFailure | ShipAttentionItem> = [];
  private readonly failed = new Set<string>();
  private readonly held: string[] = [];
  private readonly state: State | undefined;
  private readonly announce: (item: ShipAttentionItem) => void;

  /** No `state` is a dry run: nothing was written, so nothing is recorded. */
  constructor(state: State | undefined, announce: (item: ShipAttentionItem) => void) {
    this.state = state;
    this.announce = announce;
  }

  name(route: string): void {
    this.route = route;
  }

  fail(failure: StepFailure): void {
    this.pending.push(failure);
    if (this.flushed) this.flush();
  }

  /** An item of another kind, under its own key. */
  raise(item: ShipAttentionItem): void {
    this.pending.push(item);
    if (this.flushed) this.flush();
  }

  /** `step`, and every `step:<more>`, was not attempted: leave its items as they are. */
  hold(step: string): void {
    this.held.push(step);
  }

  flush(): void {
    if (!this.route) return;
    this.flushed = true;
    for (const p of this.pending.splice(0)) {
      const item = 'kind' in p ? p : connectIncompleteItem(this.route, p);
      // The first report of a step is the specific one.
      if (this.failed.has(item.key)) continue;
      this.failed.add(item.key);
      if (!this.state) continue;
      const store = this.state.shipAttention();
      store.persist(upsert(store.previous(), item));
      this.announce(item);
    }
  }

  /** The connect got through: what did not fail is in place, and the key is accepted. */
  finish(): void {
    this.flush();
    if (!this.state || !this.route) return;
    const prefix = connectIncompleteKey(this.route, '');
    for (const { kind, key, remedy } of this.state.shipAttention().previous()) {
      // An item an older crew stored has no remedy.
      if (REFUSED_KEY_KINDS.has(kind) && remedy?.action === 'sign_in' && remedy.route === this.route) {
        clearShipAttention(this.state, key);
        continue;
      }
      if (!key.startsWith(prefix) || this.failed.has(key)) continue;
      const step = key.slice(prefix.length);
      if (this.held.some((h) => step === h || step.startsWith(`${h}:`))) continue;
      clearShipAttention(this.state, key);
    }
  }
}

/** The remedy a refused or failed write calls for. */
export function writeRemedy(e: unknown): { action: RemedyAction; detail?: string } {
  const status = (e as { status?: unknown } | null)?.status;
  if (status === 401) return { action: 'sign_in' };
  if (status === 403) return { action: 'needs_admin', detail: "give this ship's key write access to the workspace's tracker tables" };
  return { action: 'reconnect' };
}

/**
 * No write access to the Crew table (CREW-4041). Every Crew write refused for
 * it reports this one step, so the route carries one item naming the table. A
 * refusal of a write the key's table access allows keeps its own step.
 */
export const CREW_WRITE_FAILURE: StepFailure = {
  step: 'capability:crew-table', message: 'this key cannot write the Crew table',
  action: 'needs_admin', detail: 'give your account WRITE access on the Crew table', blocks: 'route',
};

/** Whether a `/data-models/<id>/access` answer is one that refuses record writes; an unknown answer does not. */
export const refusesWrites = (access: string | undefined): boolean => access === 'NONE' || access === 'READ';

export const failedWrite = (e: unknown, f: Omit<StepFailure, 'action' | 'detail'>): StepFailure =>
  ({ ...f, message: `${f.message} (${(e as Error).message})`, ...writeRemedy(e) });

/** Runs a write connect cannot carry on without: records the step, then throws as before. */
export async function stepWrite<T>(
  steps: ConnectSteps | undefined, failure: Omit<StepFailure, 'action' | 'detail'>, write: () => Promise<T>,
  report: (e: unknown, failure: Omit<StepFailure, 'action' | 'detail'>) => StepFailure | Promise<StepFailure> = failedWrite,
): Promise<T> {
  try {
    return await write();
  } catch (e) {
    steps?.fail(await report(e, failure));
    throw e;
  }
}
