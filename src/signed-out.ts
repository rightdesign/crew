/**
 * A lane run whose harness answered with its own sign-out error (CREW-2958).
 *
 * The harness exits 0 after one `result` turn reading `Failed to authenticate: OAuth session
 * expired and could not be refreshed`, so the exit code alone logs the run a success, leaves the
 * ticket held and the ship engaged, and says nothing to the operator. This module classifies
 * the stream the way `streamShowsAllowanceRefusal` does (only the harness's own error reporting
 * counts, never a phrase inside a tool result or a user turn). What a sign-out looks like and
 * how to fix it belong to each harness adapter (`signOut`, `login`; CREW-4040).
 */
import { readFileSync } from 'node:fs';
import { adapterFor } from './toolchain.ts';
import { SIGNED_OUT_PATTERN, authModeOf, eventsShowSignedOut, type AuthMode } from './adapters/claude.ts';
import type { ShipAttentionItem } from './ship-attention.ts';
import type { BlockedSeat } from './remedy.ts';

export { SIGNED_OUT_PATTERN, authModeOf, eventsShowSignedOut, type AuthMode };

const signedOutCondition = (toolchain: string): string => `toolchain ${toolchain} is signed out — its runs end at the harness's sign-out error`;

/** The condition with its fix, for a run's error and `crew selftest`; an attention item carries the two apart. */
export function signedOutMessage(toolchain: string, hint: string): string {
  return `${signedOutCondition(toolchain)}. To fix: ${hint}`;
}

export const signedOutKey = (toolchain: string): string => `toolchain_signed_out:${toolchain}`;

/** `w/issues: dev, qa; w/other: dev`, for the item's own message. */
function describeSeats(seats: BlockedSeat[]): string {
  const byRoute = new Map<string, string[]>();
  for (const s of seats) byRoute.set(s.route, [...(byRoute.get(s.route) ?? []), s.role]);
  return [...byRoute].map(([route, roles]) => `${route}: ${roles.join(', ')}`).join('; ');
}

/**
 * The one item per signed-out toolchain (CREW-4040). `blocks.seats` lists every seat that
 * uses it; `route` and `role` are also set when there is only one. `lastFailedAt` is when the
 * login was last seen not to work, which paces the recheck.
 */
export function signedOutItem(
  toolchain: string, hint: string, nowIso = new Date().toISOString(), seats: BlockedSeat[] = [],
): ShipAttentionItem {
  return {
    kind: 'toolchain_signed_out', key: signedOutKey(toolchain), since: nowIso, lastFailedAt: nowIso,
    message: `${signedOutCondition(toolchain)}${seats.length ? `. Skipped until it is signed in again: ${describeSeats(seats)}` : ''}`,
    remedy: { action: 'vendor_login', toolchain, detail: hint },
    blocks: { scope: 'seat', ...(seats.length === 1 ? seats[0] : {}), ...(seats.length ? { seats } : {}) },
  };
}

/** The parsed JSON lines of a run's stream file; unreadable or unparseable lines count as nothing. */
function streamEvents(streamPath: string): unknown[] {
  let raw: string;
  try { raw = readFileSync(streamPath, 'utf8'); } catch { return []; }
  const events: unknown[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { events.push(JSON.parse(line)); } catch { /* not an event */ }
  }
  return events;
}

/** Whether a finished run ended signed out, as its harness reports that (output and exit code). */
export function streamShowsSignedOut(streamPath: string, harness = 'claude', code: number | null = null): boolean {
  return adapterFor(harness).signOut.detect(streamEvents(streamPath), code);
}

/** Whether the model did anything in the run, so the toolchain's login works. */
export function streamShowsRealTurn(streamPath: string, harness = 'claude'): boolean {
  return adapterFor(harness).signOut.worked(streamEvents(streamPath));
}

/** Thrown by the daemon after a run ended at the sign-out error, so the role pauses and the item is raised. */
export class SignedOutError extends Error {
  readonly toolchain: string;
  readonly hint: string;
  constructor(toolchain: string, hint: string) {
    super(signedOutMessage(toolchain, hint));
    this.toolchain = toolchain;
    this.hint = hint;
  }
}

/** How long after a sign-out was last seen the cycle checks the login again. */
export const SIGNED_OUT_PAUSE_MS = 15 * 60 * 1000;
