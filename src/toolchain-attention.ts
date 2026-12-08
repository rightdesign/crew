/**
 * A signed-out toolchain on this ship (CREW-4040, EPIC-107 Map §7): the one
 * `toolchain_signed_out` item per toolchain, the seats it stops, what clears it,
 * and how a client signs it in. Detection belongs to the harness adapters.
 *
 * While the item is open the seats that would run that toolchain are skipped at
 * selection (`seatStop`). It clears on a run or `crew selftest` that passes;
 * because skipped seats make no runs, the cycle also repeats the selftest every
 * `SIGNED_OUT_PAUSE_MS`, so a login made in a terminal is noticed on its own.
 */

import { fetchSeatPersona } from './agents.ts';
import { repoTargetFor, type Route, type RoleName, type Ship } from './config.ts';
import { findOnPath, pathFor } from './install.ts';
import type { BlockedSeat } from './remedy.ts';
import { selftestToolchains, type SelftestResult } from './selftest.ts';
import {
  clearShipAttention, openShipAttention, raiseShipAttention, upsert, type RaiseOptions, type ShipAttentionItem,
} from './ship-attention.ts';
import { signedOutItem, signedOutKey, SIGNED_OUT_PAUSE_MS } from './signed-out.ts';
import type { CycleDecision } from './poll.ts';
import { roleHasWork } from './select.ts';
import type { State } from './state.ts';
import { adapterFor, resolveSeat, shipToolchains, type PersonaChoice, type ToolchainSpec } from './toolchain.ts';
import { wrapInvocation } from './launcher.ts';

/** The roles the loop starts on its own. */
const SEAT_ROLES: RoleName[] = ['dev', 'design', 'qa', 'triage'];

export type PersonaOf = (route: Route, role: RoleName) => Promise<PersonaChoice | undefined>;

const personaFrom = (ship: Ship): PersonaOf => (route, role) =>
  fetchSeatPersona(route, role, { userAgent: ship.userAgent }).catch(() => undefined);

const signedOutItems = (state: State): ShipAttentionItem[] =>
  openShipAttention(state).filter((i) => i.kind === 'toolchain_signed_out');

const toolchainOf = (item: ShipAttentionItem): string => item.key.slice('toolchain_signed_out:'.length);

function seatToolchain(ship: Ship, route: Route, role: RoleName, persona: PersonaChoice | undefined, repo?: string): string | undefined {
  try {
    return resolveSeat(ship, route, role, persona, repo).toolchain.name;
  } catch {
    return undefined; // an undefined toolchain name is the run's own error to report
  }
}

/** `item` with this route's entries in `blocks.seats` replaced by `seats`. */
function withRouteSeats(item: ShipAttentionItem, route: string, seats: BlockedSeat[]): ShipAttentionItem {
  const all = [...(item.blocks?.seats ?? []).filter((s) => s.route !== route), ...seats];
  const next = signedOutItem(toolchainOf(item), item.remedy.detail ?? '', item.since, all);
  return { ...next, lastFailedAt: item.lastFailedAt ?? item.since };
}

export type SeatStop = (role: RoleName, repo?: string) => string | null;

/**
 * Which of `route`'s seats are stopped by a signed-out toolchain, as a function
 * of role and repository (a repository may override the toolchain); undefined
 * when nothing is signed out. Also brings each open item's seat list up to date
 * for this route. `failed` is a seat just seen to run the toolchain, listed even
 * when it cannot be derived from config.
 */
export async function signOutStops(
  state: State, ship: Ship, route: Route, personaOf: PersonaOf = personaFrom(ship), failed?: { toolchain: string; role: RoleName },
): Promise<SeatStop | undefined> {
  const open = signedOutItems(state);
  if (!open.length) return undefined;
  const roles = SEAT_ROLES.filter((r) => route.resolved?.seats[r] || r === failed?.role);
  const personas = new Map<RoleName, PersonaChoice | undefined>();
  for (const role of roles) personas.set(role, await personaOf(route, role));
  const overridden = Object.entries(route.repoOverrides ?? {}).filter(([, o]) => o?.toolchain).map(([repo]) => repo);

  const store = state.shipAttention();
  let items = openShipAttention(state).filter((i) => i.kind !== 'release_stale');
  for (const item of open) {
    const name = toolchainOf(item);
    const seats = roles
      .filter((role) => (failed?.toolchain === name && failed.role === role) ||
        [undefined, ...overridden].some((repo) => seatToolchain(ship, route, role, personas.get(role), repo) === name))
      .map((role) => ({ route: route.route, role }));
    items = upsert(items, withRouteSeats(item, route.route, seats));
  }
  store.persist(items);

  const byName = new Map(open.map((i) => [toolchainOf(i), i]));
  return (role, repo) => {
    const name = seatToolchain(ship, route, role, personas.get(role), repo);
    const item = name ? byName.get(name) : undefined;
    return item ? `toolchain ${name} is signed out (see attention)` : null;
  };
}

/** A run of `role` ended signed out: raise (or refresh) the item and list the seats it stops. */
export async function raiseSignOut(
  o: RaiseOptions & { route: Route; ship: Ship }, toolchain: string, hint: string, role: RoleName,
  deps: { personaOf?: PersonaOf } = {},
): Promise<void> {
  const seats = signedOutItems(o.state).find((i) => i.key === signedOutKey(toolchain))?.blocks?.seats ?? [];
  const mine = { route: o.route.route, role };
  const listed = seats.some((s) => s.route === mine.route && s.role === mine.role) ? seats : [...seats, mine];
  await raiseShipAttention(o, signedOutItem(toolchain, hint, new Date().toISOString(), listed));
  await signOutStops(o.state, o.ship, o.route, deps.personaOf, { toolchain, role });
}

/**
 * A one-shot `crew run` picks its fall-through seats from a decision made before
 * the sign-out was seen (CREW-4481). Applies the stop to that decision, so
 * `failed`'s toolchain starts nothing more this cycle, and returns the roles
 * dropped. A role with a ticket in a repository on another toolchain stays.
 */
export async function stopPendingSeats(
  state: State, ship: Ship, route: Route, decision: Pick<CycleDecision, 'selection' | 'selectionInput'>,
  failed: { toolchain: string; role: RoleName }, ran: RoleName[], personaOf?: PersonaOf,
): Promise<{ role: RoleName; reason: string }[]> {
  const stop = await signOutStops(state, ship, route, personaOf, failed);
  if (!stop) return [];
  decision.selectionInput.seatStop = ticketSeatStop(route, stop);
  const dropped: { role: RoleName; reason: string }[] = [];
  decision.selection.pending = decision.selection.pending.filter((role) => {
    const { hasWork, reason } = roleHasWork(role, decision.selectionInput);
    if (!hasWork && !ran.includes(role)) dropped.push({ role, reason });
    return hasWork;
  });
  return dropped;
}

/** A passing self-test clears its toolchain's item; one that is signed out raises it. */
export function applySelftestResults(state: State, ship: Ship, results: SelftestResult[]): void {
  for (const r of results) {
    const key = signedOutKey(r.toolchain);
    if (r.ok) { clearShipAttention(state, key); continue; }
    const spec = shipToolchains(ship).find((t) => t.name === r.toolchain);
    if (!r.signedOut || !spec) continue;
    const old = signedOutItems(state).find((i) => i.key === key);
    const item = signedOutItem(r.toolchain, loginHint(spec), new Date().toISOString(), old?.blocks?.seats);
    state.shipAttention().persist(upsert(openShipAttention(state).filter((i) => i.kind !== 'release_stale'), item));
  }
}

/** The login hint for `spec`, as a run of it would see the environment. */
export function loginHint(spec: ToolchainSpec, hostEnv: NodeJS.ProcessEnv = process.env): string {
  return adapterFor(spec.harness).login(spec, runEnvironment(spec, hostEnv)).hint;
}

const runEnvironment = (spec: ToolchainSpec, hostEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const unset = new Set(adapterFor(spec.harness).unsetEnv);
  return Object.fromEntries(Object.entries(hostEnv).filter(([k]) => !unset.has(k)));
};

export interface RecheckDeps {
  now?: () => number;
  /** Whether the toolchain's self-test passes now. */
  selftest?: (spec: ToolchainSpec) => Promise<boolean>;
}

/**
 * Repeats the self-test for each sign-out last seen over `SIGNED_OUT_PAUSE_MS`
 * ago, and clears the ones that pass. An `auth: workspace` toolchain cannot be
 * self-tested, so its item just expires and the next run tries it.
 */
export async function recheckSignedOut(
  o: { state: State; emit: RaiseOptions['emit']; ship: Ship; route: Route }, deps: RecheckDeps = {},
): Promise<void> {
  const now = deps.now ?? Date.now;
  const selftest = deps.selftest ?? (async (spec: ToolchainSpec) =>
    (await selftestToolchains(o.ship, o.route, [spec]))[0]!.ok);
  for (const item of signedOutItems(o.state)) {
    if (now() - Date.parse(item.lastFailedAt ?? item.since) < SIGNED_OUT_PAUSE_MS) continue;
    const spec = shipToolchains(o.ship).find((t) => t.name === toolchainOf(item));
    if (!spec || spec.auth === 'workspace') { clearShipAttention(o.state, item.key); continue; }
    // Stamped first, so a second route's pass does not start the same check.
    const items = openShipAttention(o.state).filter((i) => i.kind !== 'release_stale');
    o.state.shipAttention().persist(upsert(items, { ...item, lastFailedAt: new Date(now()).toISOString() }));
    let ok = false;
    try { ok = await selftest(spec); } catch { /* still signed out as far as we know */ }
    if (ok) {
      clearShipAttention(o.state, item.key);
      o.emit.emit(`toolchain ${spec.name} is signed in again — its seats resume`, { step: 'select' });
    }
  }
}

export interface LoginDescription {
  toolchain: string;
  harness: string;
  command: string;
  args: string[];
  /** Variables to set. Secrets from the toolchain's `env:` are left out. */
  env: Record<string, string>;
  /** Variables to remove from the inherited environment first. */
  unsetEnv: string[];
  interactive: boolean;
  hostable: boolean;
  opensBrowser: boolean;
  known: boolean;
  hint: string;
}

const SECRET_VAR = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|HEADERS/i;

/** What a client needs to host `spec`'s login. Runs nothing. */
export function loginDescription(ship: Ship, spec: ToolchainSpec, hostEnv: NodeJS.ProcessEnv = process.env): LoginDescription {
  const adapter = adapterFor(spec.harness);
  const login = adapter.login(spec, runEnvironment(spec, hostEnv));
  const PATH = pathFor(ship);
  let { command, args, known } = login;
  if (spec.launcher) {
    // A launcher fronts some other account; the harness's own login is only a guess.
    known = false;
    if (command === spec.bin) ({ bin: command, args } = wrapInvocation(spec, { model: spec.model, args }));
  }
  const env = Object.fromEntries(Object.entries(spec.env).filter(([k]) => !SECRET_VAR.test(k)));
  return {
    toolchain: spec.name, harness: spec.harness,
    command: findOnPath(command, PATH) ?? command, args,
    env: { PATH, ...env }, unsetEnv: adapter.unsetEnv,
    interactive: login.interactive, hostable: login.hostable, opensBrowser: login.opensBrowser,
    known, hint: login.hint,
  };
}

/** `SeatStop` as `SelectionInput.seatStop`: a ticket names its repository. */
export function ticketSeatStop(route: Route, stop: SeatStop): (role: RoleName, t?: { repo_id?: string | null }) => string | null {
  return (role, t) => stop(role, t ? repoTargetFor(route, t.repo_id)?.name : undefined);
}
