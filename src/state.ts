/**
 * The installation's state directory: the poll watermark, pause sentinels and
 * the release-block counter. Everything here belongs to one installation on
 * one machine, which is why none of it is in the repo or the tracker.
 *
 * Ported from the state-file handling in bin/crew. Paths are built with
 * node:path throughout — a state dir on Windows is as valid as one on POSIX.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync, statSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { RoleName } from './config.ts';
import type { ShipAttentionItem } from './ship-attention.ts';
import type { StandDown } from './release-backoff.ts';

/** Before the first poll, everything is new. */
export const EPOCH = '1970-01-01T00:00:00.000Z';

/**
 * CREW-3100: one watermark per route. Two routes on one ship read different
 * tickets, so a shared file flipped between their windows every cycle. No
 * scope keeps the original file name (single-route ships, tests).
 */
const watermarkFile = (scope?: string): string => (scope ? `.poll-watermark-${scope}` : '.poll-watermark');

/** One repair crew made by itself (CREW-4038). */
export interface SelfRepair {
  at: string;
  route: string;
  what: string;
  cause: string;
}

/** CREW-4954: the ticket locks this process holds, by lock file, each with the acquisition that owns it. */
const ticketHolders = new Map<string, symbol>();

export class State {
  readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
  }

  private path(...parts: string[]): string {
    return join(this.dir, ...parts);
  }

  /**
   * The timestamp every "new since last poll" check is measured against.
   *
   * Read once per cycle and advanced only AFTER every role has been
   * evaluated: bumping it inside the first role's check would hide that
   * role's new comments from the second.
   */
  watermark(scope?: string): string {
    try {
      const v = readFileSync(this.path(watermarkFile(scope)), 'utf8').trim();
      return v || EPOCH;
    } catch {
      // CREW-3103: a route with no watermark of its own yet starts from the legacy
      // shared file, so the first cycle after upgrade does not treat every
      // comment on a watched ticket as new.
      if (scope) return this.watermark();
      return EPOCH;
    }
  }

  setWatermark(at: string, scope?: string): void {
    writeFileSync(this.path(watermarkFile(scope)), `${at}\n`);
  }

  /**
   * Advance to the newest thing this cycle actually saw, never to "now".
   *
   * Using the clock would silently skip any comment written between the fetch
   * and the write — a race that loses work rather than repeating it, which is
   * the wrong way round. Repeating a cycle is free; missing one is not.
   */
  advanceWatermark(seen: Array<{ created_at?: string; updated_at?: string }>, scope?: string): string {
    const stamps = seen
      .flatMap((s) => [s.created_at, s.updated_at])
      .filter((v): v is string => typeof v === 'string' && v.length > 0);
    const next = stamps.length ? stamps.reduce((a, b) => (a > b ? a : b)) : this.watermark(scope);
    this.setWatermark(next, scope);
    return next;
  }

  /** Whole-crew pause, and the per-role sentinels one level down. */
  isPaused(): boolean {
    return existsSync(this.path('.crew-paused'));
  }
  isRolePaused(role: RoleName): boolean {
    return existsSync(this.path(`.role-paused-${role}`));
  }
  pausedRoles(roles: RoleName[]): Set<RoleName> {
    return new Set(roles.filter((r) => this.isRolePaused(r)));
  }
  pause(role?: RoleName): void {
    writeFileSync(role ? this.path(`.role-paused-${role}`) : this.path('.crew-paused'), '');
  }
  resume(role?: RoleName): void {
    rmSync(role ? this.path(`.role-paused-${role}`) : this.path('.crew-paused'), { force: true });
  }

  /**
   * The release phase (merge, deploy, release) has its own sentinel, one
   * level below the whole-crew pause: `crew pause release` stops shipping
   * while agents keep working.
   */
  isReleasePaused(): boolean {
    return existsSync(this.path('.release-paused'));
  }
  setReleasePaused(paused: boolean): void {
    if (paused) writeFileSync(this.path('.release-paused'), '');
    else rmSync(this.path('.release-paused'), { force: true });
  }
  /**
   * Why a release cycle must not run right now, or null when it may. Every
   * release entry point checks this first — the release timer, `crew release`,
   * `crew merge`, `crew deploy` and the inline release a `run` cycle used to
   * do — so a paused ship cannot merge, deploy, or file release alerts.
   * A release already in flight when the pause lands finishes; only new
   * cycles are refused.
   */
  releaseSkipReason(): string | null {
    if (this.isPaused()) return 'the crew is paused';
    if (this.isReleasePaused()) return 'releases are paused';
    return null;
  }

  /**
   * Take an exclusive lock, or report who holds it.
   *
   * A timer fires every couple of minutes and an agent run takes minutes, so
   * overlapping fires are certain rather than hypothetical — and two agents
   * on one checkout would fight over the same worktree and the same tickets.
   *
   * A lock naming a DEAD pid is stale and taken over: a run killed mid-cycle
   * (a reboot, a Ctrl-C) must not wedge the crew until someone notices.
   */
  /**
   * Lock names become filenames, so anything that could be read as a path has
   * to go. A scope like `route/repo` otherwise produced
   * `.release-route/repo.lock` — a write into a directory that does not exist.
   */
  private static safe(name: string): string {
    return name.replace(/[^A-Za-z0-9_-]/g, '_');
  }

  acquire(rawName: string): { ok: true; release: () => void } | { ok: false; heldBy: number } {
    const name = State.safe(rawName);
    const file = this.path(`.${name}.lock`);
    try {
      const existing = Number.parseInt(readFileSync(file, 'utf8').trim(), 10);
      if (Number.isFinite(existing) && existing > 0) {
        try {
          process.kill(existing, 0);        // signal 0 tests liveness only
          return { ok: false, heldBy: existing };
        } catch { /* the pid is gone; the lock is stale */ }
      }
    } catch { /* no lock file */ }
    writeFileSync(file, `${process.pid}\n`);
    return {
      ok: true,
      release: () => { try { rmSync(file, { force: true }); } catch { /* ignore */ } },
    };
  }

  /**
   * Whether a release is running right now: any `.release-<scope>.lock` in the
   * state directory naming a live process (the locks `releasePhase` takes per
   * scope). A lock naming a dead pid is ignored, as `acquire` ignores it.
   */
  releaseInProgress(): boolean {
    let names: string[];
    try { names = readdirSync(this.dir); } catch { return false; }
    for (const n of names) {
      if (!/^\.release-.+\.lock$/.test(n)) continue;
      let pid = 0;
      try { pid = Number.parseInt(readFileSync(this.path(n), 'utf8').trim(), 10); } catch { continue; }
      if (!Number.isFinite(pid) || pid <= 0) continue;
      try { process.kill(pid, 0); return true; } catch { /* dead pid: stale lock */ }
    }
    return false;
  }

  /**
   * Like `acquire`, but for a resource with `max` interchangeable slots
   * rather than one exclusive holder — this machine's overall concurrency
   * capacity (ISSUE-381), which nothing needs to name a particular slot to
   * use. Takes whichever numbered slot is free first.
   */
  acquireN(rawPrefix: string, max: number): { ok: true; release: () => void } | { ok: false; heldBy: number[] } {
    const heldBy: number[] = [];
    for (let i = 1; i <= max; i++) {
      const got = this.acquire(`${rawPrefix}-${i}`);
      if (got.ok) return got;
      heldBy.push(got.heldBy);
    }
    return { ok: false, heldBy };
  }

  /**
   * The run lock (ISSUE-381, CREW-2821): role-capped AND capacity-limited,
   * checked together.
   *
   * Two sessions of one role must never take the same ticket. Before
   * CREW-2821 that was guaranteed by an exclusive per-role lock; now the
   * guarantee is the per-ticket lock (`acquireTicket`), so the role lock is a
   * counted one: `roleMax` interchangeable slots, default 1. Slot 1 keeps the
   * historical name `crew-role-<role>` (crew-macos reads it for the live pid),
   * further slots are `crew-role-<role>-<n>`. `max` is this machine's separate
   * limit on how many runs of ANY role may overlap; a role that clears its own
   * lock but finds every slot taken must give its role lock back, or a
   * locked-but-not-running role would wedge itself out for the rest of the
   * machine's uptime.
   */
  acquireRun(role: string, max: number, roleMax = 1): { ok: true; release: () => void } | { ok: false; reason: string } {
    let roleLock: { ok: true; release: () => void } | undefined;
    const roleHolders: number[] = [];
    for (let i = 1; i <= roleMax; i++) {
      const got = this.acquire(i === 1 ? `crew-role-${role}` : `crew-role-${role}-${i}`);
      if (got.ok) { roleLock = got; break; }
      roleHolders.push(got.heldBy);
    }
    if (!roleLock) {
      return {
        ok: false,
        reason: roleMax === 1
          ? `${role} is already running (pid ${roleHolders[0]})`
          : `${role} is already running ${roleMax} agents (its roleConcurrency cap; pid${roleHolders.length > 1 ? 's' : ''} ${[...new Set(roleHolders)].join(', ')})`,
      };
    }
    const slot = this.acquireN('crew-slot', max);
    if (!slot.ok) {
      roleLock.release();
      return {
        ok: false,
        reason: `at capacity — ${max} agent(s) already running (pid${slot.heldBy.length > 1 ? 's' : ''} ${slot.heldBy.join(', ')})`,
      };
    }
    return { ok: true, release: () => { slot.release(); roleLock!.release(); } };
  }

  /**
   * The per-ticket run lock (CREW-2821): held for the life of a run that works
   * the ticket (`crew-ticket-<record id>`), so a second run of the same role
   * on this ship walks past it instead of being handed the first run's
   * ticket. Same stale-pid rule as every lock here.
   *
   * CREW-4954: the release frees only this acquisition, once. It used to delete
   * whatever lock file was there, so a finishing run removed the lock of the
   * run that had since taken it and a third run could start on the ticket.
   */
  acquireTicket(recordId: string): { ok: true; release: () => void } | { ok: false; heldBy: number } {
    const got = this.acquire(`crew-ticket-${recordId}`);
    if (!got.ok) return got;
    const file = this.ticketLockFile(recordId);
    const holder = Symbol(recordId);
    ticketHolders.set(file, holder);
    return {
      ok: true,
      release: () => {
        if (ticketHolders.get(file) !== holder) return;
        ticketHolders.delete(file);
        got.release();
      },
    };
  }

  private ticketLockFile(recordId: string): string {
    return this.path(`.${State.safe(`crew-ticket-${recordId}`)}.lock`);
  }

  /**
   * CREW-4216: a ticket lock naming THIS process that no run in it holds is
   * leaked. The stale-pid rule cannot free it because the daemon outlives the
   * run. It is reclaimed when no live run works the ticket and the file is
   * older than `minAgeMs`. Another process's lock is never touched; that is
   * the stale-pid rule's business. Returns whether a lock was removed.
   *
   * CREW-4954: a lock this process still holds is never leaked, whatever its
   * age. A run stops counting as live when its agent exits, but keeps its
   * ticket while it checks the hand-off and settles.
   */
  reclaimLeakedTicketLock(recordId: string, hasLiveRun: (recordId: string) => boolean, minAgeMs = 15 * 60_000): boolean {
    const file = this.ticketLockFile(recordId);
    if (ticketHolders.has(file)) return false;
    try {
      const pid = Number.parseInt(readFileSync(file, 'utf8').trim(), 10);
      if (pid !== process.pid) return false;
      // A file timestamp can read slightly ahead of Date.now() (coarser or skewed fs clock); clamp so a zero grace never sees a negative age.
      if (Math.max(0, Date.now() - statSync(file).mtimeMs) < minAgeMs) return false;
      if (hasLiveRun(recordId)) return false;
      rmSync(file, { force: true });
      return true;
    } catch { return false; }
  }

  /** `reclaimLeakedTicketLock` over every ticket lock file in the state directory; the record ids reclaimed. */
  reclaimLeakedTicketLocks(hasLiveRun: (recordId: string) => boolean, minAgeMs?: number): string[] {
    let names: string[];
    try { names = readdirSync(this.dir); } catch { return []; }
    const out: string[] = [];
    for (const n of names) {
      const m = /^\.crew-ticket-(.+)\.lock$/.exec(n);
      if (m && this.reclaimLeakedTicketLock(m[1]!, hasLiveRun, minAgeMs)) out.push(m[1]!);
    }
    return out;
  }

  /** Whether a live run on this ship holds `recordId`'s ticket lock. */
  ticketInFlight(recordId: string): boolean {
    const file = this.ticketLockFile(recordId);
    try {
      const pid = Number.parseInt(readFileSync(file, 'utf8').trim(), 10);
      if (!Number.isFinite(pid) || pid <= 0) return false;
      process.kill(pid, 0);
      return true;
    } catch { return false; }
  }

  /**
   * How many consecutive cycles the release phase has refused to deploy.
   *
   * Refusing is correct — a dirty tree or a non-main checkout must never be
   * released — but it used to be SILENT, and eight commits once sat unreleased
   * behind a single untracked file with nothing saying so (ISSUE-174). One
   * blocked cycle is normal; the count is what makes a persistent one loud.
   */
  /**
   * Release bookkeeping, scoped to one route.
   *
   * Scoped because a ship serves several boards and releases each repo
   * independently (ISSUE-338). These were single global files, so a deploy
   * failure on one route suppressed releases on every other one, and a
   * release blocked in one repo counted cycles for all of them — a dirty tree
   * in one checkout would have silently held up an unrelated project.
   */
  release(route: string) {
    const suffix = State.safe(route);
    const blocked = `.release-blocked-${suffix}`;
    const failed = `.deploy-failed-sha-${suffix}`;
    const gateFailed = `.test-gate-failed-${suffix}`;
    const gateReported = `.test-gate-reported-${suffix}`;
    const heldReported = `.release-held-${suffix}`;
    const prodSeen = `.pipeline-production-${suffix}`;
    const cappedFailed = `.capped-batch-failed-${suffix}`;
    const standDownFile = `.release-standdown-${suffix}`;
    const read = (f: string): string | null => {
      try { return readFileSync(this.path(f), 'utf8').trim() || null; } catch { return null; }
    };
    return {
      blockedCount: (): number => Number.parseInt(read(blocked) ?? '', 10) || 0,
      noteBlocked: (): number => {
        const n = (Number.parseInt(read(blocked) ?? '', 10) || 0) + 1;
        writeFileSync(this.path(blocked), `${n}\n`);
        return n;
      },
      clearBlocked: (): void => { rmSync(this.path(blocked), { force: true }); },

      /**
       * The commit a deploy last failed on.
       *
       * Without this the crew retries a broken deploy on every cycle — every
       * two minutes, indefinitely — hammering the target and burying the
       * original failure under identical ones. A failed commit is retried
       * only when a NEW commit lands, or when an operator forces it by hand.
       */
      deployFailedSha: (): string | null => read(failed),
      noteDeployFailed: (sha: string): void => { writeFileSync(this.path(failed), `${sha}\n`); },
      clearDeployFailed: (): void => { rmSync(this.path(failed), { force: true }); },

      /**
       * Consecutive test-gate failures on the same head (CREW-1368). A failure
       * on a new head restarts the count. Held on disk because one process is
       * one cycle, and "failed three cycles running" only exists across them.
       */
      noteTestGateFailed: (sha: string, onBase = false): number => {
        const [prev, n] = (read(gateFailed) ?? '').split(' ');
        const next = prev === sha ? (Number.parseInt(n ?? '', 10) || 0) + 1 : 1;
        writeFileSync(this.path(gateFailed), `${sha} ${next}${onBase ? ' on-base' : ''}\n`);
        return next;
      },
      clearTestGateFailed: (): void => { rmSync(this.path(gateFailed), { force: true }); },
      /**
       * The head the test gate last failed on, how many cycles running, and when; null when the last
       * run passed (CREW-4903). `onBase` says the head was committed on the local base branch itself,
       * not on a temporary release branch. Whether the record still applies is `currentTestGateFailure`'s call.
       */
      testGateFailure: (): { sha: string; count: number; lastFailedAt: string; onBase: boolean } | null => {
        const [sha, n, where] = (read(gateFailed) ?? '').trim().split(' ');
        const count = Number.parseInt(n ?? '', 10);
        if (!sha || !(count > 0)) return null;
        // Every failure rewrites the file, so its mtime is when the gate last failed.
        const lastFailedAt = statSync(this.path(gateFailed)).mtime.toISOString();
        return { sha, count, lastFailedAt, onBase: where === 'on-base' };
      },
      /**
       * Consecutive unisolated failures of one capped batch (CREW-4215). A different batch
       * restarts the count.
       */
      cappedFailures: (signature: string): number => {
        const [prev, n] = (read(cappedFailed) ?? '').split(' ');
        return prev === signature ? Number.parseInt(n ?? '', 10) || 0 : 0;
      },
      noteCappedFailed: (signature: string): void => {
        const [prev, n] = (read(cappedFailed) ?? '').split(' ');
        writeFileSync(this.path(cappedFailed), `${signature} ${prev === signature ? (Number.parseInt(n ?? '', 10) || 0) + 1 : 1}\n`);
      },
      clearCappedFailed: (): void => { rmSync(this.path(cappedFailed), { force: true }); },
      /** CREW-4447: the failures of this ship's own that it is stepping back from; null when there are none. */
      standDown: (): StandDown | null => {
        try { return JSON.parse(read(standDownFile) ?? 'null') as StandDown | null; } catch { return null; }
      },
      noteStandDown: (record: StandDown | null): void => {
        if (record) writeFileSync(this.path(standDownFile), JSON.stringify(record));
        else rmSync(this.path(standDownFile), { force: true });
      },
      /** Whether the board was already told about this head's red gate. */
      heldReported: (): string | null => {
        try { return readFileSync(this.path(heldReported), 'utf8').replace(/\n$/, '') || null; } catch { return null; }
      },
      noteHeldReported: (signature: string): void => { writeFileSync(this.path(heldReported), `${signature}\n`); },
      clearHeldReported: (): void => { rmSync(this.path(heldReported), { force: true }); },
      /** `release.mode: pipeline` (CREW-2290): the commit production reported on the last look, for rollback detection. */
      pipelineProductionSeen: (): string | null => read(prodSeen),
      notePipelineProductionSeen: (sha: string): void => { writeFileSync(this.path(prodSeen), `${sha}\n`); },
      testGateReported: (sha: string): boolean => read(gateReported) === sha,
      noteTestGateReported: (sha: string): void => { writeFileSync(this.path(gateReported), `${sha}\n`); },
    };
  }

  /**
   * Starvation bookkeeping, scoped to one route (ISSUE-382).
   *
   * `decideFleet` already renders the winner and each role's rank; what it
   * throws away is the other side — a route that had work and did not
   * win, and the same ticket sitting at the front of that route's queue
   * cycle after cycle. This is state, not memory: a single process is one
   * cycle, so "how long has this been waiting" only exists if it survives
   * between them.
   */
  fairness(route: string) {
    const suffix = State.safe(route);
    const streakFile = `.fairness-streak-${suffix}`;
    const ticketFile = `.fairness-ticket-${suffix}`;
    const sinceFile = `.fairness-since-${suffix}`;
    const ticketStreakFile = `.fairness-ticket-streak-${suffix}`;
    const read = (f: string): string | null => {
      try { return readFileSync(this.path(f), 'utf8').trim() || null; } catch { return null; }
    };
    const clear = (): void => {
      for (const f of [streakFile, ticketFile, sinceFile, ticketStreakFile]) rmSync(this.path(f), { force: true });
    };
    return {
      /** Consecutive cycles this route had actionable work and did not win. */
      streak: (): number => Number.parseInt(read(streakFile) ?? '', 10) || 0,
      /**
       * The ticket sitting at the front of this route's queue, how long
       * it has been there and its own consecutive-passed-over count — or
       * undefined if nothing is waiting.
       */
      waiting: (): { ticket: string; since: string; streak: number } | undefined => {
        const ticket = read(ticketFile);
        const since = read(sinceFile);
        if (!ticket || !since) return undefined;
        return { ticket, since, streak: Number.parseInt(read(ticketStreakFile) ?? '', 10) || 0 };
      },
      /**
       * Record what one cycle saw for this route: how many tickets were
       * actionable, which one was most urgent, and whether this route
       * won. Winning or running dry both reset the streak — there is nothing
       * left being passed over.
       */
      record: (actionable: number, topTicket: string | undefined, won: boolean): void => {
        if (won || actionable === 0) { clear(); return; }
        writeFileSync(this.path(streakFile), `${this.readInt(streakFile) + 1}\n`);
        const prior = read(ticketFile);
        if (topTicket && topTicket === prior) {
          writeFileSync(this.path(ticketStreakFile), `${this.readInt(ticketStreakFile) + 1}\n`);
        } else if (topTicket) {
          writeFileSync(this.path(ticketFile), `${topTicket}\n`);
          writeFileSync(this.path(sinceFile), `${new Date().toISOString()}\n`);
          writeFileSync(this.path(ticketStreakFile), '1\n');
        }
      },
    };
  }

  /**
   * The previous cycle's "needs a person" set, scoped to one route
   * (ISSUE-928) — `{ ticketId: [reason, ...] }`. `poll.ts` reads it once
   * per cycle to compute transitions and the caller (`cli.ts`'s run path,
   * `fleet.ts`'s per-route loop) persists the new set afterward, beside the
   * existing `fairness(route).record(...)` call — never inside `decideCycle`
   * itself, which does no writes. A corrupt or missing file reads as empty,
   * which is also deliberately what a fresh install sees: everything
   * currently needing a person emits once, rather than being silently
   * skipped as though already notified.
   */
  attention(route: string) {
    const file = `.attention-${State.safe(route)}.json`;
    return {
      previous: (): Record<string, string[]> => {
        try {
          const parsed = JSON.parse(readFileSync(this.path(file), 'utf8'));
          return parsed && typeof parsed === 'object' ? parsed : {};
        } catch {
          return {};
        }
      },
      persist: (next: Record<string, string[]>): void => {
        writeFileSync(this.path(file), JSON.stringify(next));
      },
    };
  }

  /**
   * The previous cycle's unroutable ticket ids for one route (CREW-2548): open
   * tickets with no repository that are not exempt. `poll.ts` diffs against it
   * so each ticket warns once when it becomes unroutable, not every cycle; the
   * caller persists the new set beside `attention(route).persist(...)`. A
   * missing or corrupt file reads as empty, so a fresh install warns once.
   */
  unroutable(route: string) {
    const file = `.unroutable-${State.safe(route)}.json`;
    return {
      previous: (): string[] => {
        try {
          const parsed = JSON.parse(readFileSync(this.path(file), 'utf8'));
          return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
        } catch {
          return [];
        }
      },
      persist: (next: string[]): void => {
        writeFileSync(this.path(file), JSON.stringify(next));
      },
    };
  }

  /**
   * The seat project restrictions already announced in the log for one route
   * (CREW-4261), seat id -> sorted project ids. `poll.ts` logs a restricted
   * seat once, when its list first appears or changes, and persists the new
   * map. A missing or corrupt file reads as empty, so the first cycle after an
   * upgrade announces every restricted seat once.
   */
  seatProjectsAnnounced(route: string) {
    const file = `.seat-projects-${State.safe(route)}.json`;
    return {
      previous: (): Record<string, string[]> => {
        try {
          const parsed = JSON.parse(readFileSync(this.path(file), 'utf8'));
          return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, string[]> : {};
        } catch {
          return {};
        }
      },
      persist: (next: Record<string, string[]>): void => {
        writeFileSync(this.path(file), JSON.stringify(next));
      },
    };
  }

  /**
   * Open ship-level attention items (CREW-1373), ship-wide rather than
   * per-route: a parked role or a missing hook command is about this
   * machine. A corrupt or missing file reads as empty.
   */
  shipAttention() {
    const file = '.ship-attention.json';
    return {
      previous: (): ShipAttentionItem[] => {
        try {
          const parsed: unknown = JSON.parse(readFileSync(this.path(file), 'utf8'));
          return Array.isArray(parsed) ? (parsed as ShipAttentionItem[]) : [];
        } catch {
          return [];
        }
      },
      persist: (next: ShipAttentionItem[]): void => {
        writeFileSync(this.path(file), JSON.stringify(next));
      },
    };
  }

  /** What crew repaired by itself (CREW-4038); `self-repair.ts` prunes it. */
  repairs() {
    const file = '.self-repairs.json';
    return {
      previous: (): SelfRepair[] => {
        try {
          const parsed: unknown = JSON.parse(readFileSync(this.path(file), 'utf8'));
          return Array.isArray(parsed) ? (parsed as SelfRepair[]) : [];
        } catch {
          return [];
        }
      },
      persist: (next: SelfRepair[]): void => {
        writeFileSync(this.path(file), JSON.stringify(next));
      },
    };
  }

  /**
   * What the last automatic persona and skill sync saw, per route (CREW-4859):
   * the signature of crew's own prompt files and the crew version that checked.
   */
  agentSync() {
    type Entry = { signature: string; version: string | null };
    const file = '.agent-sync.json';
    return {
      previous: (): Record<string, Entry> => {
        try {
          const parsed: unknown = JSON.parse(readFileSync(this.path(file), 'utf8'));
          return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, Entry>) : {};
        } catch {
          return {};
        }
      },
      persist: (next: Record<string, Entry>): void => {
        writeFileSync(this.path(file), JSON.stringify(next));
      },
    };
  }

  /** Failed repairs, item key -> the occurrence that was tried (CREW-4038), so none is tried twice. */
  repairFailures() {
    const file = '.self-repair-failed.json';
    return {
      previous: (): Record<string, string> => {
        try {
          const parsed: unknown = JSON.parse(readFileSync(this.path(file), 'utf8'));
          return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, string>) : {};
        } catch {
          return {};
        }
      },
      persist: (next: Record<string, string>): void => {
        writeFileSync(this.path(file), JSON.stringify(next));
      },
    };
  }

  /**
   * Worktree refusals not yet old enough to publish as `worktree_held` items
   * (CREW-3204), keyed by the item key. Kept apart from `shipAttention()` so no
   * client sees a refusal that may clear on its own. A corrupt or missing file
   * reads as empty.
   */
  pendingHeldWorktrees() {
    const file = '.worktree-held-pending.json';
    return {
      previous: (): Record<string, { reason: string; firstSeenAt: string; sweeps: number }> => {
        try {
          const parsed: unknown = JSON.parse(readFileSync(this.path(file), 'utf8'));
          return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, { reason: string; firstSeenAt: string; sweeps: number }>) : {};
        } catch {
          return {};
        }
      },
      persist: (next: Record<string, { reason: string; firstSeenAt: string; sweeps: number }>): void => {
        writeFileSync(this.path(file), JSON.stringify(next));
      },
    };
  }

  /**
   * When the release phase last ran a cycle (CREW-1373), as the mtime of a
   * marker file. `touch()` is called at the start and the end of every cycle
   * so a long deploy does not read as a stopped timer.
   */
  releaseHeartbeat() {
    const file = '.release-last-run';
    return {
      touch: (): void => { writeFileSync(this.path(file), new Date().toISOString()); },
      at: (): number | null => {
        try { return statSync(this.path(file)).mtimeMs; } catch { return null; }
      },
    };
  }

  private readInt(file: string): number {
    try { return Number.parseInt(readFileSync(this.path(file), 'utf8').trim(), 10) || 0; } catch { return 0; }
  }
}
