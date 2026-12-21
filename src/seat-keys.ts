/**
 * Per-seat agent API keys (CREW-1603).
 *
 * Every tracker write a lane makes used to authenticate as the ship's human
 * key, so the event log and the table rule context (`actor.kind`) could not
 * tell a seat from a person. The platform mints workspace-scoped keys that
 * authenticate as an Agents-table row's own principal
 * (`POST /workspaces/:ws/agents/:agentId/api-keys`); this module mints one per
 * seat persona, keeps it in the OS keychain beside the ship key, and resolves
 * it per role.
 *
 * Minting (`mintMissingSeatKeys`) happens in `crew connect`, `crew agents
 * sync` and, for a member's key, the cycle's self-repair (CREW-4041). The raw
 * key is shown once, so the store is probed before any mint and the repair is
 * attempted once per occurrence: a box with no keychain never mints on every
 * pass. A seat with no stored key falls back to the ship key with a warning,
 * never a failed cycle.
 */

import { hostFromUrl, type SessionStore, type StoredSession } from '@tablation/client';
import { isTransientError } from './outage.ts';
import { getSessionStore } from './secret-store.ts';
import { ROLE_NAMES, resolveApiKey, splitRoute, type RoleName, type Route } from './config.ts';

/** `pair` stays on the ship key: a Pair session is a person's, and must keep writing as `user`. */
export const SEAT_KEY_ROLES: readonly RoleName[] = ROLE_NAMES.filter((r) => r !== 'pair');

/** CREW-1797: only an admin's `crew agents sync` can create a missing Agents row. An unrecorded role is treated as admin. */
function keyIsAdmin(route: Route): boolean {
  const role = route.resolved?.role;
  return role === undefined || role === 'WORKSPACE_ADMIN' || role === 'PLATFORM_ADMIN';
}

/** What the keychain holds for a seat: the ship-login session shape plus the server id of the key, so this ship can revoke it. */
type SeatSession = StoredSession & {
  keyId?: string;
  /**
   * CREW-5007: the Crew row the key was minted to sign events as. A key stored
   * without it predates CREW-2950, so the server cannot tell this ship's seat
   * from another ship's and guesses.
   */
  actorRecordId?: string;
};

export type SeatIdentity =
  /** The seat writes as its own agent principal. */
  | { kind: 'agent'; apiKey: string; agentId: string; /** The key's server id (CREW-4923), when it was recorded at mint. */ keyId?: string }
  /** No seat key: the seat writes with the ship key, and `reason` says why. */
  | { kind: 'ship'; apiKey: string; reason: string; storeError?: string };

/** Keychain slug for one agent's key: unique per workspace + agent, distinct from the ship key's plain workspace slug. */
export function seatKeySlug(workspaceSlug: string, agentId: string): string {
  return `${workspaceSlug}#agent:${agentId}`;
}

function slugFor(route: Route, agentId: string): string {
  const [workspaceSlug] = splitRoute(route.route);
  return seatKeySlug(workspaceSlug, agentId);
}

/**
 * `route` with the seats a connect just found (CREW-2938). Minting reads the
 * release seat and its Agents row from `resolved`, so a route resolved before
 * the release seat existed minted keys for the five role seats and none for
 * release.
 */
export function withFoundSeats(
  route: Route, found: { seats: Record<string, string>; releaseSeat?: string }, previousReleaseAgentId?: string,
): Route {
  const resolved = route.resolved;
  if (!resolved) return route;
  const releaseSeat = found.releaseSeat ?? resolved.releaseSeat;
  const releaseAgentId = resolved.releaseAgentId ?? previousReleaseAgentId;
  return {
    ...route,
    resolved: {
      ...resolved, seats: found.seats as typeof resolved.seats,
      ...(releaseSeat ? { releaseSeat } : {}), ...(releaseAgentId ? { releaseAgentId } : {}),
    },
  };
}

/** The Agents row backing `role`'s seat, as `crew agents sync` last linked it. */
export function seatAgentId(route: Route, role: RoleName): string | undefined {
  return route.resolved?.agentPersonas?.[role]?.agentId;
}

/**
 * The key the release phase writes with (CREW-1605): the ship's own "Release"
 * Crew row is not a `RoleName` seat, so its Agents row is tracked on its own
 * (`resolved.releaseAgentId`, written by `crew agents sync`) and the same
 * ship-key fallback applies.
 */
export async function resolveReleaseKey(
  route: Route,
  getStore: () => SessionStore = getSessionStore,
): Promise<SeatIdentity> {
  const ship = (reason: string): SeatIdentity => ({ kind: 'ship', apiKey: resolveApiKey(route), reason });
  const agentId = route.resolved?.releaseAgentId;
  if (!agentId) return ship(keyIsAdmin(route) ? 'release seat has no linked Agents row (run `crew agents sync`)' : 'release seat has no linked Agents row');
  try {
    const session = await getStore().get(hostFromUrl(route.baseUrl), slugFor(route, agentId));
    if (session?.apiKey) return { kind: 'agent', apiKey: session.apiKey, agentId };
    return ship('no agent key stored for the release seat (run `crew agents sync`)');
  } catch (e) {
    // CREW-2785: a store that cannot be read is not "no key stored" — the caller refuses the run.
    const reason = describeReadError(e);
    return { kind: 'ship', apiKey: resolveApiKey(route), reason, storeError: reason };
  }
}

/**
 * The key `role` should write with. The keychain read is async; this never
 * throws. A missing key is a `ship` identity carrying the reason; a store that
 * cannot be read at all also sets `storeError`, and a lane run must be refused
 * rather than proceed under the ship's identity (CREW-2785).
 */
export async function resolveSeatKey(
  route: Route,
  role: RoleName,
  getStore: () => SessionStore = getSessionStore,
): Promise<SeatIdentity> {
  const ship = (reason: string): SeatIdentity => ({ kind: 'ship', apiKey: resolveApiKey(route), reason });
  if (!SEAT_KEY_ROLES.includes(role)) return ship(`${role} always writes as the ship`);
  const agentId = seatAgentId(route, role);
  if (!agentId) return ship('seat has no linked Agents row (run `crew agents sync`)');
  try {
    const session = (await getStore().get(hostFromUrl(route.baseUrl), slugFor(route, agentId))) as SeatSession | undefined;
    if (session?.apiKey) return { kind: 'agent', apiKey: session.apiKey, agentId, ...(session.keyId ? { keyId: session.keyId } : {}) };
    return ship('no agent key stored for this seat (run `crew agents sync`)');
  } catch (e) {
    // CREW-2785: a store that cannot be read is not "no key stored" — the caller refuses the run.
    const reason = describeReadError(e);
    return { kind: 'ship', apiKey: resolveApiKey(route), reason, storeError: reason };
  }
}

/** The first stderr line of a failed `security` read that is safe to print: never an argv echo (`Command failed: ...`, anything with `-w`). */
function safeStderrLine(e: unknown): string | undefined {
  const err = e as { stderr?: unknown; message?: unknown } | null;
  const raw = typeof err?.stderr === 'string' && err.stderr.trim() ? err.stderr : typeof err?.message === 'string' ? err.message : '';
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t || /^Command failed:/i.test(t) || /(^|\s)-w(\s|$)/.test(t)) continue;
    return t.slice(0, 120);
  }
  return undefined;
}

/**
 * CREW-2606: why a keychain READ failed, as `OS keychain unavailable (security
 * exited 128: User canceled)`. `selftest` parses the exit code back out of this
 * to tell a locked keychain (36) from every other failure. A read's argv holds
 * only the service and account names, but the stderr line is still filtered
 * the way CREW-1800 requires for writes.
 */
export function describeReadError(e: unknown): string {
  // CREW-2785: the file store's failures are filesystem errors (`path` set), not `security` ones.
  const fsErr = e as { code?: unknown; path?: unknown } | null;
  if (typeof fsErr?.path === 'string' && typeof fsErr.code === 'string') return `key file store unreadable (${fsErr.code})`;
  const code = (e as { code?: unknown } | null)?.code;
  const line = safeStderrLine(e);
  const what = typeof code === 'number' ? `security exited ${code}` : typeof code === 'string' ? `security failed: ${code}` : undefined;
  const detail = [what, line].filter(Boolean).join(what && line ? ': ' : '');
  return detail ? `OS keychain unavailable (${detail})` : 'OS keychain unavailable';
}

/** The `security` exit code `describeReadError` put in a reason, if any. */
export function keychainExitCode(reason: string): number | undefined {
  const m = /security exited (\d+)/.exec(reason);
  return m ? Number(m[1]) : undefined;
}

/**
 * CREW-1800: a keychain error must never reach the terminal as-is. The macOS
 * store shells out to `security add-generic-password ... -w <session json>`,
 * and Node's `execFile` error message is `Command failed: <full argv>`, so the
 * freshly minted key is inside it. Only a fixed reason is ever returned, plus,
 * for the file store, the filesystem's error code (CREW-4505).
 */
export function describeStoreError(e: unknown, kind: 'os' | 'file' = 'os'): string {
  if (kind === 'file') {
    const code = (e as NodeJS.ErrnoException | undefined)?.code;
    return typeof code === 'string' ? `could not write the key file (${code})` : 'could not write the key file';
  }
  const msg = e instanceof Error ? e.message : String(e);
  if (/User interaction is not allowed/i.test(msg)) {
    return 'keychain unavailable (User interaction is not allowed — run from a logged-in session, or `security unlock-keychain` first)';
  }
  return 'keychain unavailable (could not write to the OS keychain)';
}

/** One seat's stored key that does not name this ship's own seat row (CREW-5007). */
export interface StaleSeatKey { role: RoleName | 'release'; agentId: string; actorRecordId: string; keyId?: string }

/**
 * The stored seat keys that must be minted again: a key with no recorded
 * `actorRecordId` (minted before CREW-2950, or by a crew that did not record
 * it), or one recorded for another row. The tracker's key list does not return
 * the actor record, so the record kept beside the key is the evidence. A seat
 * with no stored key is not stale: it is simply missing. Throws when the store
 * cannot be read.
 */
export async function staleSeatKeys(route: Route, getStore: () => SessionStore = getSessionStore): Promise<StaleSeatKey[]> {
  const resolved = route.resolved;
  if (!resolved) return [];
  const store = getStore();
  const host = hostFromUrl(route.baseUrl);
  const targets = [
    ...SEAT_KEY_ROLES.filter((r) => resolved.seats[r]).map((role) => ({ role: role as RoleName | 'release', agentId: seatAgentId(route, role), actorRecordId: resolved.seats[role] })),
    ...(resolved.releaseSeat ? [{ role: 'release' as const, agentId: resolved.releaseAgentId, actorRecordId: resolved.releaseSeat }] : []),
  ];
  const out: StaleSeatKey[] = [];
  for (const t of targets) {
    if (!t.agentId || !t.actorRecordId) continue;
    const session = (await store.get(host, slugFor(route, t.agentId))) as SeatSession | undefined;
    if (!session?.apiKey || session.actorRecordId === t.actorRecordId) continue;
    out.push({ role: t.role, agentId: t.agentId, actorRecordId: t.actorRecordId, ...(session.keyId ? { keyId: session.keyId } : {}) });
  }
  return out;
}

export interface MintOutcome {
  role: RoleName | 'release';
  action: 'minted' | 'already_stored' | 'no_agent' | 'failed' | 'forbidden';
  detail?: string;
  /** `forbidden` only (CREW-4041): the tracker predates seat-table issuing (TABL-4036), so only the capability allows it. */
  legacy?: boolean;
  /** `failed` only: the tracker was not reached (network, 429, 502-504), so the same request may well work later. */
  transient?: boolean;
}

/**
 * What to pass on when the tracker refused to issue a key. A tracker with
 * TABL-4036 names the seats table in its refusal; given write access to the
 * Crew table, what is left is an app whose agents or seats table it cannot tie
 * to this project.
 */
export function mintRefusalDetail(refused: readonly MintOutcome[]): string {
  return refused.some((r) => r.legacy)
    ? 'give your account the "Mint agent keys" capability on a project role'
    : `update the tracker app so its ${refused.map((r) => r.role).join(', ')} agents belong to this project and its Crew table is declared as the seats table`;
}

/**
 * Mints a key for every seat persona that is linked to an Agents row and does
 * not already have one stored. Uses the ship key once per mint. `dryRun`
 * reports what would be minted without touching the server or keychain.
 */
export async function mintMissingSeatKeys(
  route: Route,
  o: {
    userAgent?: string; dryRun?: boolean; shipName?: string; getStore?: () => SessionStore; fetchImpl?: typeof fetch;
    /** CREW-5007: also replace a stored key that does not name the seat's own Crew row, then revoke the old one. */
    restamp?: boolean;
  },
): Promise<MintOutcome[]> {
  const out: MintOutcome[] = [];
  if (!route.resolved) return out;
  const resolved = route.resolved;
  const doFetch = o.fetchImpl ?? fetch;
  // The release seat is not a RoleName, so it is minted for alongside the roles.
  // `actorRecordId` is the seat's own Crew row: ships share one Agents row per
  // role, so the key must name the Crew row for event bylines to tell them apart.
  const targets: Array<{ role: RoleName | 'release'; agentId: string | undefined; actorRecordId: string | undefined }> = [
    ...SEAT_KEY_ROLES.filter((r) => resolved.seats[r]).map((role) => ({ role, agentId: seatAgentId(route, role), actorRecordId: resolved.seats[role] })),
    ...(resolved.releaseSeat ? [{ role: 'release' as const, agentId: resolved.releaseAgentId, actorRecordId: resolved.releaseSeat }] : []),
  ];
  let store: SessionStore;
  try {
    store = (o.getStore ?? getSessionStore)();
  } catch (e) {
    return targets.map(({ role }) => ({
      role, action: 'failed' as const, detail: describeStoreError(e),
    }));
  }
  const host = hostFromUrl(route.baseUrl);
  const base = route.baseUrl.replace(/\/+$/, '');
  // Probe the keychain once, before any mint: a key that cannot be stored is a
  // live credential nobody holds, and a locked keychain would strand one per seat.
  if (!o.dryRun) {
    const probeSlug = seatKeySlug(splitRoute(route.route)[0], '_probe');
    try {
      await store.set(host, probeSlug, {
        apiKey: 'probe', workspaceId: resolved.workspaceId, identityId: '_probe', createdAt: new Date().toISOString(),
      });
      await store.clear(host, probeSlug);
    } catch (e) {
      const detail = `${describeStoreError(e)}; no keys minted`;
      return targets.map(({ role, agentId }) => (agentId ? { role, action: 'failed' as const, detail } : { role, action: 'no_agent' as const }));
    }
  }
  for (const { role, agentId, actorRecordId } of targets) {
    if (!agentId) { out.push({ role, action: 'no_agent' }); continue; }
    const slug = slugFor(route, agentId);
    try {
      const stored = (await store.get(host, slug)) as SeatSession | undefined;
      // CREW-5007: the old key stays in place until its replacement is stored.
      const replacing = !!stored?.apiKey && !!o.restamp && !!actorRecordId && stored.actorRecordId !== actorRecordId ? stored : undefined;
      if (stored?.apiKey && !replacing) { out.push({ role, action: 'already_stored' }); continue; }
      if (o.dryRun) { out.push({ role, action: 'minted', detail: replacing ? 'dry run; would replace a key that names no seat' : 'dry run' }); continue; }
      const res = await doFetch(`${base}/api/workspaces/${resolved.workspaceId}/agents/${agentId}/api-keys`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resolveApiKey(route)}`,
          'Content-Type': 'application/json',
          'User-Agent': o.userAgent ?? 'Mozilla/5.0 TablationCrewAgent/1.0',
        },
        body: JSON.stringify({ name: `crew ${o.shipName ?? 'ship'} ${role}`, ...(actorRecordId ? { actorRecordId } : {}) }),
      });
      if (res.status === 403) {
        // Per agent, not per caller (TABL-4036): the other seats may still be allowed.
        const why = await res.text().catch(() => '');
        out.push({ role, action: 'forbidden', ...(/seats table/i.test(why) ? {} : { legacy: true }) });
        continue;
      }
      if (!res.ok) {
        out.push({ role, action: 'failed', detail: `${res.status} ${res.statusText}`, ...([429, 502, 503, 504].includes(res.status) ? { transient: true } : {}) });
        continue;
      }
      const body = (await res.json()) as { key?: string; id?: string };
      if (!body.key) { out.push({ role, action: 'failed', detail: 'response carried no key' }); continue; }
      try {
        // StoredSession is the ship-login shape; only `apiKey` is read back.
        const session: SeatSession = {
          apiKey: body.key,
          workspaceId: resolved.workspaceId,
          identityId: agentId,
          createdAt: new Date().toISOString(),
          ...(body.id ? { keyId: body.id } : {}),
          ...(actorRecordId ? { actorRecordId } : {}),
        };
        await store.set(host, slug, session);
      } catch (e) {
        // Minted but unstorable: revoke it so no live key exists that nobody holds.
        let revoked = false;
        if (body.id) {
          try {
            const del = await doFetch(`${base}/api/workspaces/${resolved.workspaceId}/agents/${agentId}/api-keys/${body.id}`, {
              method: 'DELETE',
              headers: { Authorization: `Bearer ${resolveApiKey(route)}`, 'User-Agent': o.userAgent ?? 'Mozilla/5.0 TablationCrewAgent/1.0' },
            });
            revoked = del.ok;
          } catch { revoked = false; }
        }
        out.push({
          role, action: 'failed',
          detail: revoked
            ? `minted but could not be stored (${describeStoreError(e)}); revoked`
            : `a key for ${role} is live on the server and not stored (${describeStoreError(e)}) — revoke it from that seat's Agents row`,
        });
        continue;
      }
      if (!replacing) { out.push({ role, action: 'minted' }); continue; }
      // The replaced key is revoked on the server; failing to is reported, never fatal (a member's key may not own it).
      let detail = 'replaced a key that named no seat';
      if (replacing.keyId) {
        try {
          const del = await doFetch(`${base}/api/workspaces/${resolved.workspaceId}/agents/${agentId}/api-keys/${replacing.keyId}`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${resolveApiKey(route)}`, 'User-Agent': o.userAgent ?? 'Mozilla/5.0 TablationCrewAgent/1.0' },
          });
          if (!del.ok && del.status !== 404) detail += `; the old key could not be revoked (${del.status}), revoke it from the seat's Agents row`;
        } catch { detail += "; the old key could not be revoked, revoke it from the seat's Agents row"; }
      } else {
        detail += "; the old key's id was not recorded, revoke it from the seat's Agents row";
      }
      out.push({ role, action: 'minted', detail });
    } catch (e) {
      // Redacted: a network/keychain error message can carry argv or key material.
      out.push({
        role, action: 'failed',
        detail: /Command failed|security|sk_|-w /i.test((e as Error).message) ? describeStoreError(e) : (e as Error).message,
        ...(isTransientError(e) ? { transient: true } : {}),
      });
    }
  }
  return out;
}

export function describeMintOutcome(o: MintOutcome): string {
  switch (o.action) {
    case 'minted': return `${o.role}: agent key minted${o.detail ? ` (${o.detail})` : ''}`;
    case 'already_stored': return `${o.role}: agent key already stored`;
    case 'no_agent': return `${o.role}: no linked Agents row — writes as the ship until \`crew agents sync\` links one`;
    case 'forbidden': return `${o.role}: agent key not issued, the tracker refused it (${mintRefusalDetail([o])}) — writes as the ship`;
    case 'failed': return `${o.role}: could not mint an agent key (${o.detail ?? 'unknown'}) — writes as the ship`;
  }
}

export interface RevokeOutcome {
  role: RoleName | 'release';
  action: 'revoked' | 'not_stored' | 'no_agent' | 'failed';
  detail?: string;
}

/**
 * CREW-1802: deletes the agent keys this ship holds, server-side first and then
 * from the keychain, so an engineer can rotate their own ship's keys. A stored
 * key from before the mint response's id was recorded cannot be revoked from
 * here; it is left in place (clearing it would orphan a live key) and reported.
 */
export async function revokeSeatKeys(
  route: Route,
  o: { userAgent?: string; dryRun?: boolean; shipName?: string; getStore?: () => SessionStore; fetchImpl?: typeof fetch },
): Promise<RevokeOutcome[]> {
  const out: RevokeOutcome[] = [];
  if (!route.resolved) return out;
  const resolved = route.resolved;
  const doFetch = o.fetchImpl ?? fetch;
  // `actorRecordId` is the seat's own Crew row: ships share one Agents row per
  // role, so the key must name the Crew row for event bylines to tell them apart.
  const targets: Array<{ role: RoleName | 'release'; agentId: string | undefined; actorRecordId: string | undefined }> = [
    ...SEAT_KEY_ROLES.filter((r) => resolved.seats[r]).map((role) => ({ role, agentId: seatAgentId(route, role), actorRecordId: resolved.seats[role] })),
    ...(resolved.releaseSeat ? [{ role: 'release' as const, agentId: resolved.releaseAgentId, actorRecordId: resolved.releaseSeat }] : []),
  ];
  let store: SessionStore;
  try {
    store = (o.getStore ?? getSessionStore)();
  } catch (e) {
    return targets.map(({ role }) => ({ role, action: 'failed' as const, detail: describeStoreError(e) }));
  }
  const host = hostFromUrl(route.baseUrl);
  const base = route.baseUrl.replace(/\/+$/, '');
  const headers = { Authorization: `Bearer ${resolveApiKey(route)}`, 'User-Agent': o.userAgent ?? 'Mozilla/5.0 TablationCrewAgent/1.0' };
  // CREW-2984: the keychain only knows the keys it recorded. A lease that failed
  // after minting and was wiped left live keys the next wipe could not name, so
  // with a ship name the server's own list is swept for `crew <ship> <role>`.
  const sweepNamedKeys = async (role: RoleName | 'release', agentId: string): Promise<void> => {
    const prefix = `crew ${o.shipName} `;
    try {
      const res = await doFetch(`${base}/api/workspaces/${resolved.workspaceId}/agents/${agentId}/api-keys`, { headers });
      // 403/404: the caller cannot list this seat's keys, so there is nothing it could revoke by name.
      if (!res.ok) return;
      const keys = (await res.json()) as Array<{ id?: string; name?: string; revokedAt?: string | null }>;
      for (const k of Array.isArray(keys) ? keys : []) {
        if (!k.id || k.revokedAt || !k.name?.startsWith(prefix)) continue;
        if (o.dryRun) { out.push({ role, action: 'revoked', detail: `dry run; key "${k.name}" found on the server` }); continue; }
        const del = await doFetch(`${base}/api/workspaces/${resolved.workspaceId}/agents/${agentId}/api-keys/${k.id}`, { method: 'DELETE', headers });
        if (del.ok || del.status === 404) out.push({ role, action: 'revoked', detail: `key "${k.name}" found on the server, not in the keychain` });
        else out.push({ role, action: 'failed', detail: `key "${k.name}": ${del.status} ${del.statusText}` });
      }
    } catch (e) {
      out.push({ role, action: 'failed', detail: `could not sweep keys named for this ship (${(e as Error).message})` });
    }
  };
  for (const { role, agentId } of targets) {
    if (!agentId) { out.push({ role, action: 'no_agent' }); continue; }
    const slug = slugFor(route, agentId);
    try {
      const session = (await store.get(host, slug)) as SeatSession | undefined;
      if (!session?.apiKey) {
        out.push({ role, action: 'not_stored' });
        if (o.shipName) await sweepNamedKeys(role, agentId);
        continue;
      }
      if (!session.keyId) {
        out.push({ role, action: 'failed', detail: "no key id was recorded when this key was minted — revoke it from the seat's Agents row" });
        continue;
      }
      if (o.dryRun) { out.push({ role, action: 'revoked', detail: 'dry run' }); continue; }
      const del = await doFetch(`${base}/api/workspaces/${resolved.workspaceId}/agents/${agentId}/api-keys/${session.keyId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${resolveApiKey(route)}`, 'User-Agent': o.userAgent ?? 'Mozilla/5.0 TablationCrewAgent/1.0' },
      });
      // 404 means the server has no such key (already revoked), so the stored copy is dead weight.
      if (!del.ok && del.status !== 404) { out.push({ role, action: 'failed', detail: `${del.status} ${del.statusText}` }); continue; }
      await store.clear(host, slug);
      out.push({ role, action: 'revoked', detail: del.ok ? undefined : 'server already had no such key' });
      if (o.shipName) await sweepNamedKeys(role, agentId);
    } catch (e) {
      out.push({ role, action: 'failed', detail: /Command failed|security|sk_|-w /i.test((e as Error).message) ? describeStoreError(e) : (e as Error).message });
    }
  }
  return out;
}

export function describeRevokeOutcome(o: RevokeOutcome): string {
  switch (o.action) {
    case 'revoked': return `${o.role}: agent key revoked and cleared from the keychain${o.detail ? ` (${o.detail})` : ''}`;
    case 'not_stored': return `${o.role}: no agent key stored on this ship`;
    case 'no_agent': return `${o.role}: no linked Agents row`;
    case 'failed': return `${o.role}: could not revoke the agent key (${o.detail ?? 'unknown'}) — left in the keychain`;
  }
}

/**
 * Whether the ship key may mint a key for this agent: `GET .../api-keys` is
 * guarded like the mint itself, answering 200 or 403 (there is no dry-run
 * mint). `undefined` when the answer is neither.
 */
export async function mayMintFor(
  route: Route, agentId: string, o: { userAgent?: string; fetchImpl?: typeof fetch } = {},
): Promise<boolean | undefined> {
  const resolved = route.resolved;
  if (!resolved) return undefined;
  try {
    const res = await (o.fetchImpl ?? fetch)(`${route.baseUrl.replace(/\/+$/, '')}/api/workspaces/${resolved.workspaceId}/agents/${agentId}/api-keys`, {
      headers: { Authorization: `Bearer ${resolveApiKey(route)}`, 'User-Agent': o.userAgent ?? 'Mozilla/5.0 TablationCrewAgent/1.0' },
    });
    if (res.ok) return true;
    return res.status === 403 ? false : undefined;
  } catch { return undefined; }
}

/** `mayMintFor` on a linked seat's agent; `undefined` when no seat is linked. */
export async function canMintAgentKeys(
  route: Route,
  o: { userAgent?: string; fetchImpl?: typeof fetch } = {},
): Promise<boolean | undefined> {
  const agentId = seatAgentId(route, 'dev') ?? SEAT_KEY_ROLES.map((r) => seatAgentId(route, r)).find(Boolean);
  return agentId ? mayMintFor(route, agentId, o) : undefined;
}
