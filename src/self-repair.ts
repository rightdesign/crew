/**
 * Crew repairs its own bookkeeping during a cycle (CREW-4038, EPIC-107 Map §1).
 *
 * A repair qualifies only when it is idempotent, uses the key the ship already
 * holds, touches data crew owns (its stored snapshot, lock rows, seat links, its
 * own Ships and Crew rows) and makes no choice for the operator. Choosing among
 * candidates is never a repair: it raises a `pick_seat` item.
 *
 * Once per occurrence: a failed attempt is remembered with the signature of the
 * condition it was made for, and nothing is retried until that signature
 * changes, the condition ends, or `crew connect` succeeds for the route. A
 * failure that says the tracker was not reached (network, 429, 502-504) is not
 * an attempt; the outage has its own item and the next cycle tries again.
 *
 * Every success is one `self_repair` event and one entry of `ship.repairs`.
 */

import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { PERSONA_NAME, RELEASE_AGENT_NAME, isAdminRole, personaRow } from './agents.ts';
import { CREW_WRITE_FAILURE, connectIncompleteItem, connectIncompleteKey, refusesWrites } from './connect-attention.ts';
import { ROLE_NAMES, resolveApiKey, resolvedPathFor, splitRoute, type ResolvedIds, type RoleName, type Route, type Ship } from './config.ts';
import { hostFromUrl } from '@tablation/client';
import type { Emitter } from './events.ts';
import { refreshable, refreshInterfaceSnapshot } from './interface-refresh.ts';
import { ensureMachineId, matchShipRows } from './machine-id.ts';
import { isTransientError } from './outage.ts';
import type { Remedy } from './remedy.ts';
import type { StepFailure } from './connect-attention.ts';
import { SEAT_KEY_ROLES, mayMintFor, mintMissingSeatKeys, mintRefusalDetail, seatAgentId, seatKeySlug, staleSeatKeys, type MintOutcome } from './seat-keys.ts';
import { getSessionStore } from './secret-store.ts';
import { clearShipAttention, raiseShipAttention, type ShipAttentionItem } from './ship-attention.ts';
import { ensureShipSshKeypair } from './ssh-keys.ts';
import type { SelfRepair, State } from './state.ts';
import { getterFor, mappingKey, type InterfaceState } from './tracker-interface-read.ts';
import type { CrewRow, ShipRow } from './tracker.ts';

/** How long a repair stays in `ship.repairs`. */
export const REPAIR_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export interface RepairContext {
  route: Route;
  ship: Ship;
  state: State;
  emit: Emitter;
}

/** Repairs of the last seven days, most recent first. */
export function recentRepairs(state: State, nowMs = Date.now()): SelfRepair[] {
  return state.repairs().previous()
    .filter((r) => nowMs - Date.parse(r.at) < REPAIR_RETENTION_MS)
    .sort((a, b) => b.at.localeCompare(a.at));
}

export function recordRepair(
  o: { state: State; emit: Emitter }, r: { route: string; what: string; cause: string }, nowMs = Date.now(),
): void {
  const entry: SelfRepair = { at: new Date(nowMs).toISOString(), ...r };
  o.state.repairs().persist([entry, ...recentRepairs(o.state, nowMs)]);
  o.emit.emit(`repaired: ${r.what} (${r.cause})`, {
    step: 'sweep', data: { event: 'self_repair', route: r.route, repaired: r.what, cause: r.cause },
  });
}

export const selfRepairKey = (route: string, condition: string): string => `self_repair_failed:${route}:${condition}`;

function statusOf(e: unknown): number | undefined {
  const s = (e as { status?: unknown } | null)?.status;
  return typeof s === 'number' ? s : undefined;
}

const unreached = (e: unknown): boolean => isTransientError(e) || [429, 502, 503, 504].includes(statusOf(e) ?? 0);

function remedyFor(route: string, e: unknown): Remedy {
  const status = statusOf(e);
  if (status === 401) return { action: 'sign_in', route };
  if (status === 403) return { action: 'needs_admin', route, detail: "give this ship's key write access to the workspace's tracker tables" };
  return { action: 'reconnect', route };
}

export function selfRepairItem(route: string, condition: string, message: string, remedy: Remedy): ShipAttentionItem {
  return {
    kind: 'self_repair_failed', key: selfRepairKey(route, condition), since: new Date().toISOString(),
    message: `${route}: ${message}`, remedy,
  };
}

function forget(state: State, key: string): void {
  const all = state.repairFailures().previous();
  if (!(key in all)) return;
  delete all[key];
  state.repairFailures().persist(all);
}

/** The condition is over: whatever was remembered or raised about it goes. */
export function settleCondition(state: State, route: string, condition: string): void {
  const key = selfRepairKey(route, condition);
  forget(state, key);
  clearShipAttention(state, key);
}

/** A successful `crew connect` for the route: every condition may be tried afresh. */
export function clearSelfRepairs(state: State, route: string): void {
  const prefix = selfRepairKey(route, '');
  const all = state.repairFailures().previous();
  for (const key of new Set([...Object.keys(all), ...state.shipAttention().previous().map((i) => i.key)])) {
    if (!key.startsWith(prefix)) continue;
    delete all[key];
    clearShipAttention(state, key);
  }
  state.repairFailures().persist(all);
}

export interface RepairSpec {
  condition: string;
  /** What this occurrence looks like; a different value is a new occurrence. */
  signature: string;
  what: string;
  cause: string;
  run: () => Promise<void>;
  /** The item's text when the attempt fails; null when another item already reports the condition. */
  failure: string | null;
  /** The item a failure raises, when it is not the usual one for `failure`. */
  failureItem?: (e: unknown) => ShipAttentionItem | undefined;
  /** Other connect steps the failure's item also covers. */
  covers?: string[];
  /** True when the run found nothing to change: no repair is recorded (CREW-4859). */
  quiet?: () => boolean;
}

/** Runs one repair, at most once per occurrence. True when the condition was repaired. */
export async function attemptRepair(o: RepairContext, spec: RepairSpec): Promise<boolean> {
  const route = o.route.route;
  const key = selfRepairKey(route, spec.condition);
  if (o.state.repairFailures().previous()[key] === spec.signature) return false;
  try {
    await spec.run();
  } catch (e) {
    if (unreached(e)) return false;
    o.state.repairFailures().persist({ ...o.state.repairFailures().previous(), [key]: spec.signature });
    o.emit.warn(`could not repair ${spec.what}: ${(e as Error).message}`, { step: 'sweep' });
    // The cycle's item takes over from the ones connect left for the same thing.
    if (spec.failure) for (const step of [spec.condition, ...(spec.covers ?? [])]) clearShipAttention(o.state, connectIncompleteKey(route, step));
    if (spec.failure) await raiseShipAttention(o, spec.failureItem?.(e) ?? selfRepairItem(route, spec.condition, spec.failure, remedyFor(route, e)));
    return false;
  }
  settleCondition(o.state, route, spec.condition);
  if (spec.quiet?.()) return false;
  recordRepair(o, { route, what: spec.what, cause: spec.cause });
  return true;
}

/** The route's one item naming the table, for a Crew write this key may not make at all (CREW-4041). */
const crewRefused = (route: string) => (e: unknown): ShipAttentionItem | undefined =>
  (e as { crewTable?: boolean } | null)?.crewTable ? connectIncompleteItem(route, CREW_WRITE_FAILURE) : undefined;

/** A condition only a person can settle: nothing is attempted. */
async function needsChoice(o: RepairContext, condition: string, role: string, message: string): Promise<void> {
  const route = o.route.route;
  clearShipAttention(o.state, connectIncompleteKey(route, condition));
  await raiseShipAttention(o, selfRepairItem(route, condition, message, { action: 'pick_seat', route, role }));
}

/**
 * Lays `change` over the route's resolved file (atomic, `.bak` kept) and then
 * over the running route. Only the keys `change` touches differ.
 */
function patchResolved(o: RepairContext, change: (target: ResolvedIds) => void): void {
  const path = resolvedPathFor(o.ship.stateDir, o.route.route);
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as ResolvedIds;
    change(raw);
    copyFileSync(path, `${path}.bak`);
    const tmp = `${path}.tmp${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(raw, null, 2)}\n`);
    renameSync(tmp, path);
  } catch (e) {
    // Rewrapped: a corrupt file's SyntaxError would otherwise read as an unreachable tracker.
    throw new Error(`${path} could not be rewritten (${(e as NodeJS.ErrnoException).code ?? 'invalid content'})`);
  }
  change(o.route.resolved!);
}

// ---- the stored work-tracker mapping ---------------------------------------

/**
 * The stored snapshot follows the app's declaration. A failure raises nothing
 * of its own: `checkTrackerInterface` reports the mismatch (remedy `reconnect`).
 */
export async function repairInterfaceMapping(
  o: RepairContext, live: InterfaceState, listModels?: () => Promise<Array<{ id: string; name: string }>>,
): Promise<void> {
  const r = o.route.resolved;
  if (!r?.projectId || !refreshable(live)) return;
  const list = listModels ?? (() => getterFor(o.route, o.ship)<Array<{ id: string; name: string }>>(`/data-models?projectId=${r.projectId}`));
  const want = mappingKey(live.mapping);
  if (r.trackerInterface?.mappingKey === want) {
    settleCondition(o.state, o.route.route, 'tracker_mapping');
    // Same mapping, but a part this crew has since learned is unresolved (CREW-3922).
    const patch = await refreshInterfaceSnapshot({ route: o.route, stateDir: o.ship.stateDir }, live, list);
    if (patch) recordRepair(o, { route: o.route.route, what: 'the stored work-tracker mapping', cause: 'a part of the app’s declaration was not resolved' });
    return;
  }
  await attemptRepair(o, {
    condition: 'tracker_mapping', signature: want,
    what: 'the stored work-tracker mapping', cause: 'it no longer matched the app’s declaration',
    failure: null,
    run: async () => {
      let refused: unknown;
      await refreshInterfaceSnapshot(
        { route: o.route, stateDir: o.ship.stateDir, retry: true }, live,
        () => list().catch((e: unknown) => { refused = e; throw e; }),
      );
      if (refused) throw refused;
      if (o.route.resolved?.trackerInterface?.mappingKey !== want) throw new Error('the stored snapshot could not be rewritten');
    },
  });
}

// ---- the cached list of the tracker's repositories ------------------------

type RepoListRow = { id: string; name?: string | null; remote?: string | null; forge_host?: string | null };
type RepoList = Pick<ResolvedIds, 'repoNames' | 'repoRemotes' | 'repoForgeHosts'>;

const sorted = (m: Record<string, string> | undefined): Array<[string, string]> =>
  Object.entries(m ?? {}).sort(([a], [b]) => a.localeCompare(b));
const listSignature = (l: RepoList): string => JSON.stringify([sorted(l.repoNames), sorted(l.repoRemotes), sorted(l.repoForgeHosts)]);

function repoListOf(rows: RepoListRow[]): RepoList {
  const map = (value: (r: RepoListRow) => string | undefined) =>
    Object.fromEntries(rows.flatMap((r) => { const v = value(r); return v === undefined ? [] : [[r.id, v] as const]; }));
  const remotes = map((r) => r.remote || undefined);
  const hosts = map((r) => r.forge_host?.trim().toLowerCase() || undefined);
  return {
    repoNames: map((r) => r.name ?? ''),
    ...(Object.keys(remotes).length ? { repoRemotes: remotes } : {}),
    ...(Object.keys(hosts).length ? { repoForgeHosts: hosts } : {}),
  };
}

/** `rows` is every `Repos` row; an empty list is not trusted to mean "forget them all". */
export async function repairRepoList(o: RepairContext, rows: RepoListRow[]): Promise<void> {
  const r = o.route.resolved;
  if (!r?.reposModelId || rows.length === 0 || !existsSync(resolvedPathFor(o.ship.stateDir, o.route.route))) return;
  const next = repoListOf(rows);
  const signature = listSignature(next);
  if (listSignature(r) === signature) { settleCondition(o.state, o.route.route, 'repo_list'); return; }
  await attemptRepair(o, {
    condition: 'repo_list', signature,
    what: 'the cached list of the tracker’s repositories', cause: 'the Repos table had changed',
    failure: 'the stored list of the tracker’s repositories is out of date and could not be rewritten',
    run: async () => patchResolved(o, (t) => {
      delete t.repoRemotes;
      delete t.repoForgeHosts;
      Object.assign(t, next);
    }),
  });
}

// ---- seat links, the Pair and release seats, the operator, the ship's key -----------

export interface RowRepairInput extends RepairContext {
  crewRows: CrewRow[];
  ships: ShipRow[];
}

const request = async (o: RepairContext, path: string, body: Record<string, unknown>): Promise<void> => {
  const res = await fetch(`${o.route.baseUrl.replace(/\/+$/, '')}/api${path}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${resolveApiKey(o.route)}`, 'User-Agent': o.ship.userAgent, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw Object.assign(new Error(`PATCH ${path} -> ${res.status}`), { status: res.status });
};

/** This key's access to the Crew table, or undefined when it cannot be read. */
async function crewAccess(o: RepairContext): Promise<string | undefined> {
  try { return (await getterFor(o.route, o.ship)<{ access?: string }>(`/data-models/${o.route.resolved!.models.crew}/access`)).access; } catch { return undefined; }
}

async function writeCrewRow(o: RepairContext, rowId: string, body: Record<string, unknown>): Promise<void> {
  try {
    await request(o, `/data-models/${o.route.resolved!.models.crew}/records/${rowId}`, body);
  } catch (e) {
    if (statusOf(e) === 403 && refusesWrites(await crewAccess(o))) throw Object.assign(e as Error, { crewTable: true });
    throw e;
  }
}

function machineIdOf(ship: Ship): string | undefined {
  try { return ensureMachineId(ship.stateDir); } catch { return undefined; }
}

/** This machine's one Ships row, or undefined when there is none or it is ambiguous. */
function myRow(o: Pick<RowRepairInput, 'ships' | 'ship'>, machineId = machineIdOf(o.ship)): { row: ShipRow; claims?: string } | undefined {
  if (o.ships.length === 0) return undefined;
  const { rows, by } = matchShipRows(o.ships, o.ship.name, machineId);
  const row = rows.length === 1 ? rows[0]! : undefined;
  if (!row) return undefined;
  if (by === 'machine_id') return { row };
  // A row carrying another machine's id only shares this hostname.
  if (row.machine_id && machineId) return undefined;
  return { row, ...(machineId && 'machine_id' in row ? { claims: machineId } : {}) };
}

type AgentRows = Array<{ id: string; name?: string | null; project_id?: string | null; updated_at?: string }>;

/** The workspace's Agents rows, read at most once and only when a repair needs them; undefined when unreadable. */
function agentsReader(o: Pick<RepairContext, 'route' | 'ship'>): () => Promise<AgentRows | undefined> {
  let read: Promise<AgentRows | undefined> | undefined;
  return () => (read ??= (async () => {
    try {
      const get = getterFor(o.route, o.ship);
      const model = await get<{ id: string }>(`/data-models/agents?workspaceId=${o.route.resolved!.workspaceId}`);
      return await get<AgentRows>(`/data-models/${model.id}/records?limit=200`);
    } catch { return undefined; }
  })());
}

/**
 * What `crew periscope up` reports for a route with no stored Pair seat
 * (CREW-5172). `reconnect` only when `crew connect` would store one: it takes a
 * row of this ship linked to the Pair agent, else one that names no ship, and
 * never creates a Pair row. Anything else needs a person, since a client runs
 * `reconnect` unattended. A table that cannot be read proves nothing and leaves
 * `reconnect`.
 */
export async function pairSeatFailure(
  o: Pick<RepairContext, 'route' | 'ship'>,
  read: { ships: () => Promise<ShipRow[]>; crew: () => Promise<CrewRow[]> },
): Promise<StepFailure> {
  const step = { step: 'seat:pair', role: 'pair', blocks: 'seat' as const };
  const connect: StepFailure = { ...step, message: 'no Pair seat is stored for this route, so it cannot host a periscope', action: 'reconnect' };
  const agents = await agentsReader(o)();
  if (!agents) return connect;
  let ships: ShipRow[];
  let crew: CrewRow[];
  try { [ships, crew] = await Promise.all([read.ships(), read.crew()]); } catch { return connect; }
  const pairAgent = personaRow(agents, PERSONA_NAME.pair, o.route.resolved!.projectId)?.id;
  if (!pairAgent) {
    return { ...step, message: 'the workspace has no Pair agent, so no Crew row can be the Pair seat', action: 'needs_admin', detail: 'update the tracker app so it carries the "Pair" agent' };
  }
  const linked = crew.filter((c) => c.agent_id === pairAgent);
  const shipId = myRow({ ships, ship: o.ship })?.row.id;
  const mine = shipId ? linked.filter((c) => c.ship_id === shipId) : [];
  const usable = mine.length > 0 ? mine : linked.filter((c) => !c.ship_id);
  if (usable.length === 1) return connect;
  return {
    ...step, action: 'pick_seat',
    message: usable.length === 0
      ? 'no Crew row of this ship is linked to the Pair agent — add a Pair row for this ship in the Crew table and link it to the Pair agent'
      : `${usable.length} Crew rows are linked to the Pair agent, so the pair seat is ambiguous — unlink all but one`,
  };
}

/** A seat kept by its stored id whose Crew row references no Agents row is linked to its role's. */
async function repairSeatLinks(o: RowRepairInput, agents: () => Promise<AgentRows | undefined>, shipId: string | undefined): Promise<void> {
  const resolved = o.route.resolved!;
  for (const role of ROLE_NAMES) {
    const condition = `seat_link:${role}`;
    const seatId = resolved.seats[role];
    const row = seatId ? o.crewRows.find((c) => c.id === seatId) : undefined;
    // No `agent_id` key at all is a Crew table without the field: schema, not a link.
    if (!row || !('agent_id' in row) || row.agent_id) { settleCondition(o.state, o.route.route, condition); continue; }
    if (row.ship_id && row.ship_id !== shipId) continue;
    const agentId = personaRow((await agents()) ?? [], PERSONA_NAME[role], resolved.projectId)?.id;
    if (!agentId) continue;
    const rivals = o.crewRows.filter((c) => c.id !== row.id && c.agent_id === agentId && (c.ship_id ?? null) === (row.ship_id ?? null));
    if (rivals.length > 0) {
      await needsChoice(o, condition, role, `the ${role} seat is not linked to its agent and another Crew row of this ship already is, so a person has to choose which row is the seat`);
      continue;
    }
    await attemptRepair(o, {
      condition, signature: `${row.id}>${agentId}`,
      what: `the ${role} seat’s link to its agent`, cause: 'its Crew row referenced no Agents row',
      failure: `the ${role} seat is not linked to its agent and the link could not be written`,
      failureItem: crewRefused(o.route.route),
      run: async () => {
        await writeCrewRow(o, row.id, { agent_id: agentId });
        row.agent_id = agentId;
      },
    });
  }
}

/**
 * The Crew rows that could be this ship's release seat: those linked to the
 * release agent, else those crew itself would have created (its name, no agent,
 * no person). Undefined when the Agents table is needed and cannot be read.
 */
async function releaseSeatCandidates(
  route: Route, crewRows: CrewRow[], shipId: string, agents: () => Promise<AgentRows | undefined>,
): Promise<CrewRow[] | undefined> {
  const seats = new Set(Object.values(route.resolved!.seats));
  const mine = crewRows.filter((c) => c.ship_id === shipId && !seats.has(c.id));
  if (mine.length === 0) return [];
  const agentRows = await agents();
  if (!agentRows) return undefined;
  const releaseAgent = personaRow(agentRows, RELEASE_AGENT_NAME, route.resolved!.projectId)?.id;
  const linked = releaseAgent ? mine.filter((c) => c.agent_id === releaseAgent) : [];
  return linked.length ? linked : mine.filter((c) => !c.agent_id && !c.user_id && c.name === RELEASE_AGENT_NAME);
}

/**
 * What the next cycle would find for a route storing no release seat (CREW-4494),
 * so doctor promises only what the cycle does. Writes nothing.
 */
export async function repairableReleaseSeats(
  o: Pick<RowRepairInput, 'route' | 'ship' | 'ships' | 'crewRows'>, machineId: string | undefined,
): Promise<CrewRow[]> {
  const shipId = myRow(o, machineId)?.row.id;
  if (!shipId) return [];
  return (await releaseSeatCandidates(o.route, o.crewRows, shipId, agentsReader(o))) ?? [];
}

/**
 * The route stores no release seat although the Crew table has this ship's row
 * (see {@link releaseSeatCandidates}). Two of them are a person's choice.
 */
async function repairReleaseSeat(o: RowRepairInput, agents: () => Promise<AgentRows | undefined>, shipId: string | undefined): Promise<void> {
  const resolved = o.route.resolved!;
  const condition = 'release_seat';
  if (resolved.releaseSeat || !shipId) { settleCondition(o.state, o.route.route, condition); return; }
  if (!existsSync(resolvedPathFor(o.ship.stateDir, o.route.route))) return;
  const candidates = await releaseSeatCandidates(o.route, o.crewRows, shipId, agents);
  if (!candidates) return;
  if (candidates.length === 0) { settleCondition(o.state, o.route.route, condition); return; }
  if (candidates.length > 1) {
    await needsChoice(o, condition, 'release', `${candidates.length} Crew rows of this ship could be its release seat, so a person has to choose one`);
    return;
  }
  const id = candidates[0]!.id;
  await attemptRepair(o, {
    condition, signature: id,
    what: 'the release seat', cause: 'the Crew table had this ship’s row and the route stored none',
    failure: 'this ship’s release seat is not stored and could not be written',
    run: async () => patchResolved(o, (t) => {
      t.releaseSeat = id;
      if (t.holds) t.holds = t.holds.filter((h) => h.id !== id);
    }),
  });
}

/**
 * The route stores no Pair seat although one Crew row of this ship is linked to
 * the Pair agent, such as a row added after the last connect (CREW-5171). Two
 * are a person's choice. None is nothing to say: Pair is optional, and its row
 * is never claimed or created.
 */
async function repairPairSeat(o: RowRepairInput, agents: () => Promise<AgentRows | undefined>, shipId: string | undefined): Promise<void> {
  const resolved = o.route.resolved!;
  const condition = 'seat:pair';
  if (resolved.seats.pair || !shipId) { settleCondition(o.state, o.route.route, condition); return; }
  if (!existsSync(resolvedPathFor(o.ship.stateDir, o.route.route))) return;
  const taken = new Set([...Object.values(resolved.seats), resolved.releaseSeat]);
  const mine = o.crewRows.filter((c) => c.ship_id === shipId && c.agent_id && !taken.has(c.id));
  let candidates: CrewRow[] = [];
  if (mine.length > 0) {
    const agentRows = await agents();
    if (!agentRows) return;
    const pairAgent = personaRow(agentRows, PERSONA_NAME.pair, resolved.projectId)?.id;
    candidates = mine.filter((c) => c.agent_id === pairAgent);
  }
  if (candidates.length === 0) { settleCondition(o.state, o.route.route, condition); return; }
  if (candidates.length > 1) {
    await needsChoice(o, condition, 'pair', `${candidates.length} Crew rows of this ship are linked to the Pair agent, so a person has to choose the Pair seat`);
    return;
  }
  const id = candidates[0]!.id;
  await attemptRepair(o, {
    condition, signature: id,
    what: 'the Pair seat', cause: 'the Crew table had this ship’s row and the route stored none',
    failure: 'this ship’s Pair seat is not stored and could not be written',
    run: async () => patchResolved(o, (t) => {
      t.seats.pair = id;
      if (t.holds) t.holds = t.holds.filter((h) => h.id !== id);
    }),
  });
}

/** The release seat's Crew row references no Agents row, and the tracker app has one for it. */
async function repairReleaseLink(o: RowRepairInput, agents: () => Promise<AgentRows | undefined>, shipId: string | undefined): Promise<void> {
  const resolved = o.route.resolved!;
  const condition = 'seat_link:release';
  const row = o.crewRows.find((c) => c.id === resolved.releaseSeat);
  if (!row || !('agent_id' in row) || row.agent_id) { settleCondition(o.state, o.route.route, condition); return; }
  if (row.ship_id && row.ship_id !== shipId) return;
  const agentId = personaRow((await agents()) ?? [], RELEASE_AGENT_NAME, resolved.projectId)?.id;
  if (!agentId) return;
  await attemptRepair(o, {
    condition, signature: `${row.id}>${agentId}`,
    what: 'the release seat’s link to its agent', cause: 'its Crew row referenced no Agents row',
    failure: 'the release seat is not linked to its agent and the link could not be written',
    failureItem: crewRefused(o.route.route),
    run: async () => {
      await writeCrewRow(o, row.id, { agent_id: agentId });
      row.agent_id = agentId;
    },
  });
}

/** Whether the key store holds this agent's key for the route. Throws when the store is unreadable. */
async function holdsSeatKey(route: Route, agentId: string): Promise<boolean> {
  const [workspaceSlug] = splitRoute(route.route);
  return !!(await getSessionStore().get(hostFromUrl(route.baseUrl), seatKeySlug(workspaceSlug, agentId)))?.apiKey;
}

/** `crew connect`'s step for one seat whose key could not be issued. */
const seatKeyStep = (role: RoleName | 'release'): string => `seat_key:${role}`;

/**
 * A seat that holds its key loses connect's item for it, whoever issued the
 * key. The key store is read only for a seat with such an item open.
 */
async function settleSeatKeySteps(o: RowRepairInput): Promise<void> {
  const resolved = o.route.resolved!;
  const open = new Set(o.state.shipAttention().previous().map((i) => i.key));
  for (const role of [...SEAT_KEY_ROLES, 'release' as const]) {
    const key = connectIncompleteKey(o.route.route, seatKeyStep(role));
    if (!open.has(key)) continue;
    const agentId = role === 'release' ? resolved.releaseAgentId : seatAgentId(o.route, role);
    if (agentId && await holdsSeatKey(o.route, agentId)) clearShipAttention(o.state, key);
  }
}

/**
 * CREW-4041: a member's ship needs no `crew agents sync` by anyone else. Each
 * seat linked to its role's agent is stored as that seat's persona and gets its
 * key. Only for a member's key: an admin's connect and sync do this themselves.
 */
async function repairSeatKeys(o: RowRepairInput, agents: () => Promise<AgentRows | undefined>, shipId: string | undefined): Promise<void> {
  const resolved = o.route.resolved!;
  const route = o.route.route;
  const condition = 'seat_keys';
  if (isAdminRole(resolved.role) || !existsSync(resolvedPathFor(o.ship.stateDir, route))) return;

  const personas: NonNullable<ResolvedIds['agentPersonas']> = {};
  let releaseAgentId: string | undefined;
  const wanted: Array<{ role: RoleName | 'release'; agentId: string }> = [];
  const seats = [
    ...SEAT_KEY_ROLES.map((role) => ({ role: role as RoleName | 'release', seatId: resolved.seats[role], stored: resolved.agentPersonas?.[role]?.agentId, name: PERSONA_NAME[role] })),
    { role: 'release' as const, seatId: resolved.releaseSeat, stored: resolved.releaseAgentId, name: RELEASE_AGENT_NAME },
  ];
  for (const seat of seats) {
    const row = seat.seatId ? o.crewRows.find((c) => c.id === seat.seatId) : undefined;
    if (!row || (row.ship_id && row.ship_id !== shipId)) continue;
    let agentId = seat.stored;
    if (row.agent_id && row.agent_id !== seat.stored) {
      // Only an agent of the seat's own role is adopted.
      const agent = (await agents())?.find((a) => a.id === row.agent_id && a.name === seat.name);
      if (agent) {
        agentId = agent.id;
        if (seat.role === 'release') releaseAgentId = agent.id;
        else personas[seat.role] = { agentId: agent.id, lastSyncedUpdatedAt: agent.updated_at ?? '' };
      }
    }
    if (agentId) wanted.push({ role: seat.role, agentId });
  }

  const held = (agentId: string): Promise<boolean> => holdsSeatKey(o.route, agentId);
  const missing: typeof wanted = [];
  try {
    for (const w of wanted) if (!(await held(w.agentId))) missing.push(w);
  } catch {
    return; // an unreadable key store has its own item (CREW-2785)
  }
  const adopted = Object.keys(personas).length > 0 || !!releaseAgentId;
  if (!adopted && missing.length === 0) {
    settleCondition(o.state, route, condition);
    if (wanted.length > 0) clearShipAttention(o.state, connectIncompleteKey(route, condition));
    return;
  }

  // An agent the tracker would now issue for is a new occurrence, so a refusal
  // that has since been lifted (capability granted, app updated) is retried.
  const signature = (await Promise.all(missing.map(async (m) =>
    `${m.role}:${m.agentId}${(await mayMintFor(o.route, m.agentId, { userAgent: o.ship.userAgent })) ? '+' : ''}`))).join(' ');
  let refused: MintOutcome[] = [];
  let crewWritable = true;
  await attemptRepair(o, {
    condition, signature,
    what: 'the seats’ agent keys', cause: missing.length ? 'seats of this ship had no key' : 'their agents were not stored',
    failure: 'agent keys could not be issued for this ship',
    covers: missing.map((m) => seatKeyStep(m.role)),
    failureItem: () => {
      if (refused.length === 0) return undefined;
      if (!crewWritable) return connectIncompleteItem(route, CREW_WRITE_FAILURE);
      return selfRepairItem(route, condition, 'agent keys could not be issued for this ship', { action: 'needs_admin', route, detail: mintRefusalDetail(refused) });
    },
    run: async () => {
      patchResolved(o, (t) => {
        if (Object.keys(personas).length) t.agentPersonas = { ...t.agentPersonas, ...personas };
        if (releaseAgentId) t.releaseAgentId = releaseAgentId;
      });
      if (missing.length === 0) return;
      const outcomes = await mintMissingSeatKeys(o.route, { userAgent: o.ship.userAgent, shipName: o.ship.name });
      // Before anything is judged: an unreached tracker is not an attempt, whatever else it answered.
      const unanswered = outcomes.find((m) => m.transient);
      if (unanswered) throw Object.assign(new Error(`${unanswered.role}: ${unanswered.detail}`), { status: 503 });
      refused = outcomes.filter((m) => m.action === 'forbidden');
      if (refused.length > 0) {
        crewWritable = !refusesWrites(await crewAccess(o));
        throw Object.assign(new Error('the tracker refused to issue them'), { status: 403 });
      }
      const failed = outcomes.find((m) => m.action === 'failed');
      if (failed) throw new Error(`${failed.role}: ${failed.detail ?? 'unknown error'}`);
      // A store that accepts a key and does not keep it would be minted for on every cycle.
      for (const m of missing) if (!(await held(m.agentId))) throw new Error(`the ${m.role} key was issued and not kept by the key store`);
    },
  });
}

/**
 * CREW-5007: a seat key stored without its seat row (minted before CREW-2950)
 * makes the tracker guess which ship's row signs the seat's events. It is
 * minted again with the row and the old one revoked, whatever the key's role.
 * When the tracker will not issue it, the item names the route and the two
 * commands, which `crew status` and `crew doctor` both print.
 */
async function repairStaleSeatKeys(o: RowRepairInput): Promise<void> {
  const route = o.route.route;
  const condition = 'seat_key_actor';
  let stale: Awaited<ReturnType<typeof staleSeatKeys>>;
  try { stale = await staleSeatKeys(o.route); } catch { return; } // an unreadable key store has its own item (CREW-2785)
  if (stale.length === 0) { settleCondition(o.state, route, condition); return; }
  const roles = stale.map((s) => s.role).join(', ');
  await attemptRepair(o, {
    condition, signature: stale.map((s) => `${s.role}:${s.agentId}:${s.actorRecordId}`).join(' '),
    what: `the ${roles} agent keys`, cause: 'they were minted without naming this ship’s seat, so the tracker could attribute their writes to another ship’s seat',
    failure: `the ${roles} agent keys name no seat of this ship, so events they write may show another ship’s seat`,
    failureItem: () => selfRepairItem(route, condition, `the ${roles} agent keys name no seat of this ship, so events they write may show another ship’s seat`, {
      action: 'needs_admin', route,
      detail: `rotate this ship’s seat keys with: crew agents sync --revoke-seat-keys ${route}, then crew agents sync ${route}`,
    }),
    run: async () => {
      const outcomes = await mintMissingSeatKeys(o.route, { userAgent: o.ship.userAgent, shipName: o.ship.name, restamp: true });
      const unanswered = outcomes.find((m) => m.transient);
      if (unanswered) throw Object.assign(new Error(`${unanswered.role}: ${unanswered.detail}`), { status: 503 });
      const refused = outcomes.find((m) => m.action === 'forbidden' || m.action === 'failed');
      if (refused) throw Object.assign(new Error(`${refused.role}: ${refused.detail ?? 'the tracker refused to issue a key'}`), { status: refused.action === 'forbidden' ? 403 : undefined });
      if ((await staleSeatKeys(o.route)).length > 0) throw new Error('the new keys were issued and not kept by the key store');
    },
  });
}

/** Write access to the Crew table came back: drop its item and let the refused repairs run again. */
async function settleCrewWrite(o: RowRepairInput): Promise<void> {
  const key = connectIncompleteKey(o.route.route, CREW_WRITE_FAILURE.step);
  if (!o.state.shipAttention().previous().some((i) => i.key === key)) return;
  const access = await crewAccess(o);
  if (access !== 'WRITE' && access !== 'DELETE') return;
  clearShipAttention(o.state, key);
  clearSelfRepairs(o.state, o.route.route);
}

/** The operator's Crew row carries no `user_id`, so their comments read as nobody's. */
async function repairOperatorLink(o: RowRepairInput): Promise<void> {
  const resolved = o.route.resolved!;
  const condition = 'operator_link';
  const row = o.crewRows.find((c) => c.id === resolved.operator);
  if (!row || !('user_id' in row) || row.user_id || row.agent_id) { settleCondition(o.state, o.route.route, condition); return; }
  let me: { id?: string; email?: string };
  try { me = await getterFor(o.route, o.ship)(`/auth/me?workspaceId=${resolved.workspaceId}`); } catch { return; }
  if (!me.id) return;
  const other = o.crewRows.some((c) => c.user_id === me.id);
  const differs = !!row.email && !!me.email && row.email.trim().toLowerCase() !== me.email.trim().toLowerCase();
  if (other || differs) {
    await needsChoice(o, condition, 'operator', other
      ? 'the operator’s Crew row is not linked and this ship’s account is already linked to another row, so a person has to choose which is the operator'
      : 'the operator’s Crew row is not linked and carries another email address than this ship’s account, so a person has to choose the operator');
    return;
  }
  await attemptRepair(o, {
    condition, signature: `${row.id}>${me.id}`,
    what: 'the operator’s Crew row', cause: 'it was not linked to their account',
    failure: 'the operator’s Crew row is not linked to their account and the link could not be written',
    failureItem: crewRefused(o.route.route),
    run: async () => {
      const body = { user_id: me.id!, ...(!row.email && me.email ? { email: me.email } : {}) };
      await writeCrewRow(o, row.id, body);
      Object.assign(row, body);
    },
  });
}

/**
 * The ship's public key is not on its Ships row. A row matched by name alone is
 * claimed in the same write, so the key and the machine id always agree.
 */
async function repairShipKey(o: RowRepairInput, mine: ReturnType<typeof myRow>): Promise<void> {
  const condition = 'ship_key';
  const model = o.route.resolved!.shipsModelId;
  if (!model || !mine || !('ssh_public_key' in mine.row)) return;
  let publicKey: string;
  try { publicKey = ensureShipSshKeypair(o.ship.stateDir).publicKey; } catch { return; }
  if (mine.row.ssh_public_key === publicKey) { settleCondition(o.state, o.route.route, condition); return; }
  await attemptRepair(o, {
    condition, signature: `${mine.row.id}>${publicKey}`,
    what: 'the ship’s key on its Ships row', cause: 'the row did not carry it',
    failure: 'this ship’s key is not on its Ships row and could not be written',
    run: async () => {
      const body = { ssh_public_key: publicKey, ...(mine.claims ? { machine_id: mine.claims } : {}) };
      await request(o, `/data-models/${model}/records/${mine.row.id}`, body);
      Object.assign(mine.row, body);
    },
  });
}

/**
 * Clears what `crew connect` could not complete (CREW-4039) once this cycle can
 * see it in place. Only positive evidence clears; every other step waits for
 * the next connect.
 */
function settleConnectSteps(o: RowRepairInput, mine: ReturnType<typeof myRow>): void {
  const resolved = o.route.resolved!;
  const exists = (id: string | undefined) => !!id && o.crewRows.some((c) => c.id === id);
  const done: string[] = [];
  if (mine) done.push('ships_row');
  if (mine?.row.machine_id && mine.row.machine_id === machineIdOf(o.ship)) done.push('machine_id');
  let publicKey: string | undefined;
  try { publicKey = ensureShipSshKeypair(o.ship.stateDir).publicKey; } catch { /* still no keypair */ }
  if (publicKey && mine?.row.ssh_public_key === publicKey) done.push('ssh_key');
  for (const role of ROLE_NAMES) if (exists(resolved.seats[role])) done.push(`seat:${role}`);
  if (exists(resolved.releaseSeat)) done.push('release_seat');
  if (exists(resolved.operator)) done.push('operator_row');
  if (o.crewRows.some((c) => c.id === resolved.operator && c.user_id)) done.push('operator_link');
  for (const step of done) clearShipAttention(o.state, connectIncompleteKey(o.route.route, step));
}

/**
 * Every repair of a tracker row or seat, before the route's work. The rows
 * passed in are updated in place, so this cycle already sees the repair.
 */
export async function repairRows(o: RowRepairInput): Promise<void> {
  if (!o.route.resolved) return;
  const agents = agentsReader(o);
  const mine = myRow(o);
  const steps = [
    () => settleCrewWrite(o),
    () => repairPairSeat(o, agents, mine?.row.id),
    () => repairSeatLinks(o, agents, mine?.row.id),
    () => repairReleaseSeat(o, agents, mine?.row.id),
    () => repairReleaseLink(o, agents, mine?.row.id),
    () => repairSeatKeys(o, agents, mine?.row.id),
    () => settleSeatKeySteps(o),
    () => repairStaleSeatKeys(o),
    () => repairOperatorLink(o),
    () => repairShipKey(o, mine),
    async () => settleConnectSteps(o, mine),
  ];
  for (const step of steps) {
    // A repair is never a reason to lose the cycle.
    try { await step(); } catch (e) { o.emit.warn(`self-repair failed: ${(e as Error).message}`, { step: 'sweep' }); }
  }
}
