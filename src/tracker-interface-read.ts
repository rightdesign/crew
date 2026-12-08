/**
 * Reading what the app declares about the work tracker interface (CREW-3579),
 * and the per-cycle check built on it.
 *
 * `readInterfaceState` asks the platform which apps in the workspace implement
 * `work-tracker` (the platform's find operation) and, for this route's app,
 * for the declaration's conformance. `checkTrackerInterface` turns that into
 * ship attention the way `checkCrewFloor` does for the crew version: one item
 * per condition, not repeated while open, cleared the cycle it is resolved.
 */

import { withHint, type Remedy } from './remedy.ts';
import type { ResolvedIds, Route, Ship } from './config.ts';
import { resolveApiKey } from './config.ts';
import {
  clearShipAttention, raiseShipAttention, type RaiseOptions, type ShipAttentionItem,
} from './ship-attention.ts';
import {
  ALLOW_UNDECLARED_TRACKER_APPS, TRACKER_INTERFACE_NAME, questionsPartMapped, acceptedLabel, describeDifferences, sideToUpdate,
  versionAccepted, versionLabel,
  type InterfaceMapping, type InterfaceVersion, type UnmetRoleLike,
} from './tracker-interface.ts';

/**
 * The legacy ship-wide keys. Items are keyed per route now (CREW-3643); these
 * remain as the base of the new keys and so the checker can drop any item an
 * older crew left open under them.
 */
export const INTERFACE_MISMATCH_KEY = 'tracker_interface';
export const INTERFACE_UNDECLARED_KEY = 'tracker_interface_undeclared';
export const INTERFACE_OVERRIDE_KEY = `${INTERFACE_MISMATCH_KEY}_override`;

/** One item per route and condition, so one route's clean read never closes another's item. */
export const interfaceKey = (base: string, route: string): string => `${base}:${route}`;

const routeLabel = (route: string): string => `route ${route}: `;

export type Getter = <T>(path: string) => Promise<T>;

export type InterfaceState =
  | { kind: 'undeclared' }
  /** The platform could not be asked (offline, or a failure other than "the feature is absent"). */
  | { kind: 'unreadable' }
  | {
      kind: 'declared';
      version: InterfaceVersion;
      accepted: boolean;
      mapping: InterfaceMapping;
      /** Null when the platform would not show conformance to this key (it needs a workspace admin). */
      conforms: boolean | null;
      unmet: UnmetRoleLike[];
    };

interface Implementer {
  project: { id: string };
  interfaceName: string;
  version: InterfaceVersion;
  mapping: Partial<InterfaceMapping>;
}
interface DeclarationRow { name: string; conforms: boolean; unmet: UnmetRoleLike[] }

function statusOf(e: unknown): number | undefined {
  return typeof (e as { status?: unknown })?.status === 'number' ? (e as { status: number }).status : undefined;
}

/** Every app in the workspace declaring the interface, at any version. */
export async function findImplementers(get: Getter, workspaceId: string): Promise<Implementer[] | 'unreadable'> {
  try {
    return await get<Implementer[]>(
      `/app-interfaces/implementers?workspaceId=${encodeURIComponent(workspaceId)}&name=${encodeURIComponent(TRACKER_INTERFACE_NAME)}`);
  } catch (e) {
    // A platform that predates app interfaces has no such route: nothing is declared there.
    if (statusOf(e) === 404) return [];
    return 'unreadable';
  }
}

export async function readInterfaceState(get: Getter, workspaceId: string, projectId: string): Promise<InterfaceState> {
  const found = await findImplementers(get, workspaceId);
  if (found === 'unreadable') return { kind: 'unreadable' };
  const mine = found.find((i) => i.project.id === projectId && i.interfaceName === TRACKER_INTERFACE_NAME);
  if (!mine) return { kind: 'undeclared' };
  const mapping: InterfaceMapping = {
    tables: { ...mine.mapping.tables }, fields: { ...mine.mapping.fields }, values: { ...mine.mapping.values },
  };
  const accepted = versionAccepted(mine.version);
  let conforms: boolean | null = null;
  let unmet: UnmetRoleLike[] = [];
  try {
    const rows = await get<DeclarationRow[]>(`/projects/${encodeURIComponent(projectId)}/interfaces`);
    const row = rows.find((r) => r.name === TRACKER_INTERFACE_NAME);
    if (row) { conforms = row.conforms; unmet = row.unmet ?? []; }
  } catch { /* conformance is shown to workspace admins only; the mapping alone still reads */ }
  return { kind: 'declared', version: mine.version, accepted, mapping, conforms, unmet };
}

export function mappingKey(m: InterfaceMapping): string {
  return JSON.stringify([m.tables, m.fields, m.values], (_k, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
      : v);
}

// ---- the messages --------------------------------------------------------

/** Why crew claims nothing, and what would resolve it. */
export interface InterfaceStop { message: string; remedy: Remedy }

function versionStop(v: InterfaceVersion): InterfaceStop {
  return {
    message: `the app declares work-tracker interface ${versionLabel(v)} but this crew reads ${acceptedLabel()} — no ticket will be picked. Resumes automatically once the versions agree`,
    remedy: sideToUpdate(v) === 'crew'
      ? { action: 'none', detail: 'update crew (`npm install -g @tablation/crew`, or the Crew app)' }
      : { action: 'needs_admin', detail: 'update the app: apply the newest Issues template to the project' },
  };
}

export function versionMismatchMessage(v: InterfaceVersion): string {
  const stop = versionStop(v);
  return withHint(stop.message, stop.remedy);
}

function nonConformingStop(unmet: readonly UnmetRoleLike[]): InterfaceStop {
  return {
    message: `the app declares the work-tracker interface but does not conform — no ticket will be picked. ${describeDifferences(unmet).join('; ')}. Resumes automatically once it conforms`,
    remedy: { action: 'needs_admin', detail: 'fix the app’s tables or its mapping (Settings → Interfaces)' },
  };
}

export function nonConformingMessage(unmet: readonly UnmetRoleLike[]): string {
  const stop = nonConformingStop(unmet);
  return withHint(stop.message, stop.remedy);
}

const MAPPING_CHANGED: InterfaceStop = {
  message: 'the app’s work-tracker mapping changed since this ship connected — no ticket will be picked. Resumes automatically once the stored mapping matches',
  remedy: { action: 'reconnect' },
};

const UNDECLARED_CONDITION = 'the app declares no work-tracker interface, so crew reads it from its built-in defaults by table name; nothing is blocked meanwhile. Clears itself once the app declares it';
const UNDECLARED_FIX = 'ask the operator to update the app’s Issues template so it declares one';

export const UNDECLARED_MESSAGE = `${UNDECLARED_CONDITION} — ${UNDECLARED_FIX}`;

export const OVERRIDE_IGNORED_MESSAGE =
  'crew.yaml carries a `contract:` override for this route, but the app declares the work-tracker interface and its declaration wins — the override is ignored';

/** What stops crew working the app, or null when it may. */
export function blockingStop(state: InterfaceState, storedMappingKey: string | undefined): InterfaceStop | null {
  if (state.kind !== 'declared') return null;
  if (!state.accepted) return versionStop(state.version);
  if (state.conforms === false) return nonConformingStop(state.unmet);
  if (storedMappingKey !== undefined && storedMappingKey !== mappingKey(state.mapping)) return MAPPING_CHANGED;
  return null;
}

/** The stop as one line with its fix, or null when crew may work the app. */
export function blockingMessage(state: InterfaceState, storedMappingKey: string | undefined): string | null {
  const stop = blockingStop(state, storedMappingKey);
  return stop ? withHint(stop.message, stop.remedy) : null;
}

// ---- the per-cycle check -------------------------------------------------

export function mismatchItem(route: string, stop: InterfaceStop, nowIso = new Date().toISOString()): ShipAttentionItem {
  const at = route ? { route } : {};
  return {
    kind: 'tracker_interface', key: interfaceKey(INTERFACE_MISMATCH_KEY, route), since: nowIso, message: routeLabel(route) + stop.message,
    remedy: { ...stop.remedy, ...at }, blocks: route ? { scope: 'route', route } : { scope: 'ship' },
  };
}
export function undeclaredItem(route: string, nowIso = new Date().toISOString()): ShipAttentionItem {
  return {
    kind: 'tracker_interface', key: interfaceKey(INTERFACE_UNDECLARED_KEY, route), since: nowIso, message: routeLabel(route) + UNDECLARED_CONDITION,
    remedy: { action: 'needs_admin', ...(route ? { route } : {}), detail: UNDECLARED_FIX },
  };
}
export function overrideItem(route: string, nowIso = new Date().toISOString()): ShipAttentionItem {
  return {
    kind: 'tracker_interface', key: interfaceKey(INTERFACE_OVERRIDE_KEY, route), since: nowIso, message: routeLabel(route) + OVERRIDE_IGNORED_MESSAGE,
    remedy: { action: 'none', ...(route ? { route } : {}) },
  };
}

function open(state: RaiseOptions['state'], key: string): string | null {
  const item = state.shipAttention().previous().find((i) => i.key === key);
  return item ? withHint(item.message, item.remedy) : null;
}

/**
 * Raises or clears the interface items for this cycle. Returns the stop
 * message while crew must claim nothing, else null. A state that could not be
 * read leaves every item as it was.
 */
export async function checkTrackerInterface(
  o: RaiseOptions & { route: Route; ship: Ship },
  deps: { read?: (route: Route, ship: Pick<Ship, 'userAgent'>) => Promise<InterfaceState> } = {},
): Promise<string | null> {
  const r = o.route.resolved;
  if (!r?.projectId) return null;
  const name = o.route.route;
  const mismatchKey = interfaceKey(INTERFACE_MISMATCH_KEY, name);
  const undeclaredKey = interfaceKey(INTERFACE_UNDECLARED_KEY, name);
  const overrideKey = interfaceKey(INTERFACE_OVERRIDE_KEY, name);
  // An older crew kept these three ship-wide; drop whatever it left open so none is stranded.
  for (const legacy of [INTERFACE_MISMATCH_KEY, INTERFACE_UNDECLARED_KEY, INTERFACE_OVERRIDE_KEY]) clearShipAttention(o.state, legacy);
  const state = await (deps.read ?? readForRoute)(o.route, o.ship);
  if (state.kind === 'unreadable') return open(o.state, mismatchKey);

  if (state.kind === 'undeclared') {
    clearShipAttention(o.state, mismatchKey);
    clearShipAttention(o.state, overrideKey);
    if (ALLOW_UNDECLARED_TRACKER_APPS) {
      await raiseShipAttention(o, undeclaredItem(name));
      return null;
    }
    const stop: InterfaceStop = {
      message: 'the app declares no work-tracker interface and this crew requires one — no ticket will be picked. Resumes automatically once it declares one',
      remedy: { action: 'needs_admin', detail: 'update the app’s Issues template' },
    };
    await raiseShipAttention(o, mismatchItem(name, stop));
    return withHint(stop.message, stop.remedy);
  }

  clearShipAttention(o.state, undeclaredKey);
  if (o.route.contractAuthored) await raiseShipAttention(o, overrideItem(name));
  else clearShipAttention(o.state, overrideKey);

  // Read through the route: the read above may have re-resolved the snapshot (CREW-4038).
  const stop = blockingStop(state, o.route.resolved?.trackerInterface?.mappingKey);
  if (stop) {
    await raiseShipAttention(o, mismatchItem(name, stop));
    return withHint(stop.message, stop.remedy);
  }
  clearShipAttention(o.state, mismatchKey);
  return null;
}

/** A GET against the route's platform with the route's own key. */
export function getterFor(route: Route, ship: Pick<Ship, 'userAgent'>): Getter {
  return async <T>(path: string): Promise<T> => {
    const res = await fetch(`${route.baseUrl.replace(/\/+$/, '')}/api${path}`, {
      headers: { Authorization: `Bearer ${resolveApiKey(route)}`, 'User-Agent': ship.userAgent },
    });
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
    return (await res.json()) as T;
  };
}

/** The live read for a route, with the route's own key. */
export async function readForRoute(route: Route, ship: Pick<Ship, 'userAgent'>): Promise<InterfaceState> {
  const r = route.resolved;
  if (!r?.projectId) return { kind: 'unreadable' };
  try {
    return await readInterfaceState(getterFor(route, ship), r.workspaceId, r.projectId);
  } catch {
    return { kind: 'unreadable' };
  }
}

/**
 * What `crew doctor` and `crew connect` report about the interface, as lines
 * and whether any of them is a problem (a blocking one). Reads live.
 */
export function interfaceReport(
  state: InterfaceState, o: { storedMappingKey?: string; contractAuthored?: boolean; stored?: ResolvedIds },
): { line: string; problem: boolean }[] {
  if (state.kind === 'unreadable') return [{ line: 'work tracker interface: could not be read from the platform', problem: false }];
  if (state.kind === 'undeclared') {
    return [{
      line: ALLOW_UNDECLARED_TRACKER_APPS
        ? `work tracker interface: not declared — read from built-in defaults by table name (non-blocking). ${UNDECLARED_MESSAGE}`
        : 'work tracker interface: not declared, and this crew requires one',
      problem: !ALLOW_UNDECLARED_TRACKER_APPS,
    }];
  }
  const lines: { line: string; problem: boolean }[] = [];
  const blocking = blockingMessage(state, o.storedMappingKey);
  // CREW-3922: a snapshot older than the declaration reads as "the app maps no part".
  const unresolved = state.accepted && state.conforms !== false && !blocking && o.stored && !o.stored.trackerInterface
    ? 'this route was connected before the app declared the interface, so it is still read by default names'
    : state.accepted && state.conforms !== false && !blocking && o.stored && questionsPartMapped(state.mapping) && !(o.stored.questionsModelId && o.stored.answersModelId)
      ? 'the questions part is declared by the app but not resolved on this ship, so `crew ask` would write nothing'
      : null;
  // A snapshot the refresh already brought up to this declaration cannot fix itself: the mapped tables are not in the project.
  const refreshed = o.stored?.trackerInterface?.mappingKey === mappingKey(state.mapping);
  if (!state.accepted) lines.push({ line: `work tracker interface: ${versionMismatchMessage(state.version)}`, problem: true });
  else if (state.conforms === false) {
    lines.push({ line: `work tracker interface ${versionLabel(state.version)}: does not conform`, problem: true });
    for (const d of describeDifferences(state.unmet)) lines.push({ line: `  - ${d}`, problem: true });
  } else if (blocking) lines.push({ line: `work tracker interface: ${blocking}`, problem: true });
  else if (unresolved) lines.push({
    line: refreshed
      ? `work tracker interface: ${unresolved} — the Questions and Answers tables the app maps were not found in this project, so a refresh cannot resolve them; fix the app's mapping`
      : `work tracker interface: ${unresolved} — the daemon refreshes it on its next poll`,
    problem: true,
  });
  else lines.push({ line: `work tracker interface ${versionLabel(state.version)}: ${state.conforms ? 'conforms' : 'declared (conformance not visible to this key)'}`, problem: false });
  if (o.contractAuthored) lines.push({ line: `work tracker interface: ${OVERRIDE_IGNORED_MESSAGE}`, problem: false });
  return lines;
}
