/**
 * A post-run hand-off check the board could not answer, kept until it can (CREW-5065).
 *
 * `pending-handoff.ts` covers the writes a session itself failed to make. This
 * covers the other side: the session handed off, and crew's own check (push,
 * acceptance checklist, pull request review) then met a 5xx. That check ran
 * once, so it was lost with nothing on the ticket. One record per ticket under
 * `<stateDir>/pending-checks/`, replayed with backoff on every daemon pass.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HandoffLog, HandoffOutcome } from './handoff-guard.ts';
import { sleepBackoff } from './pending-backoff.ts';
import { PENDING_MAX_AGE_MS } from './pending-handoff.ts';

export interface PendingCheck {
  version: 1;
  route: string;
  role: string;
  ticketRecordId: string;
  /** The ticket tag, when the failed check got far enough to read it. */
  ticket?: string;
  /** When the run being checked began: the acceptance and takeover checks are judged from it. */
  since?: string;
  createdAt: string;
  attempts: number;
  nextAttemptAt: string;
}

const dirFor = (stateDir: string): string => join(stateDir, 'pending-checks');

export function writePendingCheck(stateDir: string, rec: PendingCheck): void {
  mkdirSync(dirFor(stateDir), { recursive: true });
  writeFileSync(join(dirFor(stateDir), `${rec.ticketRecordId}.json`), JSON.stringify(rec, null, 2));
}

export function listPendingChecks(stateDir: string, route?: string): PendingCheck[] {
  const dir = dirFor(stateDir);
  if (!existsSync(dir)) return [];
  const out: PendingCheck[] = [];
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.json')).sort()) {
    try {
      const rec = JSON.parse(readFileSync(join(dir, f), 'utf8')) as PendingCheck;
      if (rec.version === 1 && rec.ticketRecordId && (!route || rec.route === route)) out.push(rec);
    } catch { /* an unreadable record is not one to act on */ }
  }
  return out;
}

export function removePendingCheck(stateDir: string, ticketRecordId: string): void {
  rmSync(join(dirFor(stateDir), `${ticketRecordId}.json`), { force: true });
}

export interface ReplayChecksInput {
  stateDir: string;
  route: string;
  role?: string;
  /** Runs the check again; an outcome carrying `retry` keeps the record. */
  run(rec: PendingCheck): Promise<HandoffOutcome | null>;
  /** Records on the ticket that its check ran late. */
  note(rec: PendingCheck, outcome: HandoffOutcome): Promise<void>;
  log: HandoffLog;
  now?: Date;
}

/** Records being replayed by this process: a pass and a run's own guard can overlap. */
const inFlight = new Set<string>();

export async function replayPendingChecks(i: ReplayChecksInput): Promise<void> {
  const now = i.now ?? new Date();
  for (const rec of listPendingChecks(i.stateDir, i.route).filter((r) => !i.role || r.role === i.role)) {
    const named = rec.ticket ?? rec.ticketRecordId;
    const at = { ticket: rec.ticket, step: 'handoff' };
    if (now.getTime() - Date.parse(rec.createdAt) > PENDING_MAX_AGE_MS) {
      i.log.warn(`${named}: gave up on a hand-off check older than ${PENDING_MAX_AGE_MS / 3600_000}h`, at);
      removePendingCheck(i.stateDir, rec.ticketRecordId);
      continue;
    }
    const key = `${i.stateDir}/${rec.ticketRecordId}`;
    if (now.toISOString() < rec.nextAttemptAt || inFlight.has(key)) continue;
    inFlight.add(key);
    try {
      const outcome = await i.run(rec);
      if (outcome && 'retry' in outcome && outcome.retry) {
        const attempts = rec.attempts + 1;
        writePendingCheck(i.stateDir, { ...rec, attempts, nextAttemptAt: new Date(now.getTime() + sleepBackoff(attempts)).toISOString() });
        continue;
      }
      removePendingCheck(i.stateDir, rec.ticketRecordId);
      if (outcome && ['pushed', 'bounced', 'restored', 'answered'].includes(outcome.kind)) {
        await i.note(rec, outcome).catch((e: unknown) => i.log.warn(`${named}: the late hand-off check ran, but its note failed to post: ${(e as Error).message}`, at));
      }
    } finally {
      inFlight.delete(key);
    }
  }
}
