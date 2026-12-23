/**
 * The daemon's core supervisor loop (ISSUE-762).
 *
 * Today, the `run` route is a series of OS-timer-fired one-shot `crew run`
 * invocations roughly every ~120s (`install.ts`'s `INTERVAL_SECONDS`) — each
 * one polls (`poll.ts#decideCycle`), picks a role (`select.ts`), takes a
 * run-lock/slot (`state.ts#State.acquireRun`) and spawns one agent session,
 * then exits. There is always an idle gap even when there is obviously more
 * work, and concurrency across agent slots only ever happened by two timer
 * fires accidentally overlapping.
 *
 * This file wraps that same per-cycle logic in a persistent loop instead of
 * redesigning it, in two deliberately separate layers:
 *
 *  - `runDaemonLoop` is the scheduler ONLY: zero-idle chaining when a pass
 *    found work, exponential idle backoff up to the ceiling when it didn't,
 *    reset to the floor the moment work is found again. It knows nothing
 *    about tickets, roles or agents — it just calls the `runPass` it is
 *    handed and reacts to whether that pass started anything. This is what
 *    makes it fully unit-testable with a fake `runPass` and an injected
 *    `sleep` (see `daemon.test.ts`).
 *
 *  - `runOnePass` is the real per-pass work: calls `decideCycle` (unchanged),
 *    then walks its `selection.pending` roles most-urgent-first, trying to
 *    fill every open `maxConcurrentAgents` slot with a DIFFERENT eligible
 *    role via `state.acquireRun` (unchanged) — deliberate concurrent-slot
 *    filling, replacing the old accidental-overlap-only concurrency. Never
 *    reimplements `decideCycle`, `selectRole` or `acquireRun`; it only
 *    orchestrates calls to them, plus the same claim/checkout/spawn
 *    sequence `cli.ts`'s one-shot `run` command already performs for a
 *    winning role (`claim.ts#resolveTopCandidate`, `git.ts#ensureRepoCheckout`,
 *    `agent.ts#planAgentRun`/`spawnAgent`).
 *
 * `release` and `passengers` stay on their existing fixed timers, untouched —
 * only the `run` route's cadence changes here.
 *
 * ISSUE-763 (install/lifecycle) is done: `install.ts#planLaunchd`/
 * `planSystemd` now write a real persistent unit for the `run` job whose
 * `ProgramArguments`/`ExecStart` run `crew daemon` — this file's loop —
 * instead of one-shot `crew run`, and `cli.ts`'s `case 'daemon':` handles
 * `start`/`stop`/`status`/`restart` via `install.ts#planDaemonControl` before
 * falling through to the bare foreground-loop form (still used to run/test
 * this file end-to-end without going through a real OS service).
 *
 * ISSUE-764 (self-update) is also done: `computeTreeSignature`/
 * `makeStaleChecker` below give `runDaemonLoop` an optional `checkStale`
 * hook, consulted only on an idle pass (never while chaining on found
 * work — a busy daemon is never interrupted mid-cycle). Once the installed
 * tree's signature moves, the loop returns the `'stale'` stop reason instead
 * of sleeping again; `cli.ts` turns that into a clean `process.exit(0)` so
 * the SAME OS-level auto-restart ISSUE-763 already wired (`KeepAlive`/
 * `Restart=always`) relaunches the daemon against whatever is now on
 * disk. One mechanism covers both crash recovery and staleness, exactly as
 * this file originally proposed. `crew daemon restart` (`cli.ts`) is the
 * explicit, deterministic sibling for a manual `git pull` — it does not go
 * through this signature check at all, it just re-runs the same
 * stop-then-start commands `start`/`stop` already use.
 *
 * Known, deliberately flagged simplification: `buildEnvironment` below
 * (used to build the "Your environment" section of a spawned agent's
 * prompt) skips the ship/area worktree-prefix lookup that `cli.ts`'s
 * `resolvedRepos`/`areaWorktreePrefix` perform (a network round-trip to
 * resolve an area's shared `worktrees.prefix` default). A route with no
 * EXPLICIT `worktrees.prefix` in its own or its ship's config renders
 * `repo-config.ts`'s bare default instead of that resolved one. This is
 * cosmetic — which folder name a brief SUGGESTS a worktree live at — not a
 * scheduling or correctness gap in the loop itself. Worth revisiting
 * whenever this file's production wiring is next touched (plausibly
 * ISSUE-763).
 */

import { closeReviewForRoute, qaReviewStates, reviewAttention, reviewBrief, stillWaiting, type ReviewState } from './pr-review.ts';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { RoleName, Route, Ship } from './config.ts';
import { resolveApiKey, dirForRepo, hydrateApiKeys, repoIdForName, repoTargetFor, reposOf, routeSlug, rowSettingsFor } from './config.ts';
import { State } from './state.ts';
import { Emitter } from './events.ts';
import { isUpgradeRequired, raiseFromUpgradeRequired } from './crew-floor.ts';
import { discoverForRoute } from './pr-links.ts';
import { fileCopyTicketsForRoute } from './style-guide-copy.ts';
import { recordOverriddenSettings } from './repo-settings-overridden.ts';
import { briefMapFor } from './map-brief.ts';
import { briefPatternFor } from './pattern-brief.ts';
import { openRoundFor, feedbackRoundBrief } from './feedback-answer.ts';
import { sentBackBrief, SENT_BACK_EVENT } from './sent-back.ts';
import { decideCycle, rosterFor, writeDigest, type CycleDecision } from './poll.ts';
import { claimStatuses, parkReplyAt, rankedCandidates, roleTopTicket, withHoldCheck } from './select.ts';
import { applyHoldReleases, shipIdByName, noteReaccepted, noteTakeover, originBranchSha } from './ship-affinity.ts';
import { liveRuns } from './live-runs.ts';
import { claimStillHeld, namesOf, resolveTopCandidate } from './claim.ts';
import { markCrewAssistedAtLaunch } from './crew-assisted.ts';
import { refreshUnknownRepos, reportUnservable, repoLabelFor } from './repo-refresh.ts';
import { applySweep } from './blocked.ts';
import { applyOverlapDecision } from './overlap-run.ts';
import { applyEpicSync } from './epics.ts';
import { decideFleet } from './fleet.ts';
import { runStalledSweep } from './stalled.ts';
import { styleGuideForRun } from './style-guide.ts';
import { type AgentPlan, AgentSpawnError, WorkspaceAuthRefused, WorkspaceAllowanceExhausted, streamShowsAllowanceRefusal, planAgentRun, spawnAgent } from './agent.ts';
import { guardRunHandoff, replayRouteChecks, replayRoutePending, repoConfigFor, reviewIsGated } from './handoff-guard.ts';
import { listPendingChecks } from './pending-check.ts';
import { listPendingHandoffs } from './pending-handoff.ts';
import { replayQueuedAgentRuns, replayQueuedTicketCounters } from './agent-log.ts';
import { loadRepoConfigTolerant, resolveRepoConfig } from './repo-config.ts';
import { sandboxEnv } from './sandbox-brief.ts';
import { readSandboxState, sandboxImageMissing, sandboxMissingItem, sandboxFailedKey } from './sandbox-image.ts';
import { restoreVerifiedIfUnchanged } from './build-failure.ts';
import { DEFAULT_NOOP_REPEATS, noopBackedOff, settleNoopRun } from './noop-runs.ts';
import { renderEnvironment, type EnvironmentRepo } from './environment.ts';
import { withRepoMaps } from './repo-map.ts';
import { DEFAULT_CONTRACT } from './contract.ts';
import { settleRunEnd } from './live-runs.ts';
import { reportedWorktree } from './ticket-branch.ts';
import { SignedOutError, streamShowsSignedOut, streamShowsRealTurn, signedOutKey } from './signed-out.ts';
import { raiseSignOut, recheckSignedOut } from './toolchain-attention.ts';
import { Tracker, type Ticket, displayKey } from './tracker.ts';
import { reconcileRouteShipName } from './ship-name.ts';
import { resolveSeatKey, SEAT_KEY_ROLES } from './seat-keys.ts';
import { countCommits, ensureRepoCheckout, resolve as gitResolve, status as gitStatus, type GitError } from './git.ts';
import { skipsHostCheckout, repoContractFor } from './mirror-contract.ts';
import { interruptedComment, reconcileRuns } from './interrupted.ts';
import { runKilledComment } from './run-limit.ts';
import { fetchPersonaPrompt, personaPromptOptions, fetchSeatPersona, resolveAgentId } from './agents.ts';
import { fetchSkillOverrides } from './skills.ts';
import { isForbiddenError, forbiddenDetail, seatCannotWriteKey, seatCannotWriteItem, seatWriteStillRefused } from './seat-read-probe.ts';
import { probeSeats, reconcileSeatAttention, missingRoles, SEAT_MISSING_REMEDY } from './seat-missing.ts';
import { classifyFailure, runFailedKey, runFailedItem, checkoutFailedKey, checkoutFailedItem, routeStoppedKey, routeStopFor } from './failure-fault.ts';
import { raiseShipAttention, clearShipAttention, openShipAttention, workspaceAuthKey, workspaceAuthItem, roleParkedItem, workspaceAllowanceKey, workspaceAllowanceItem, seatKeyUnreadableItem, seatKeyUnreadableKey, type ShipAttentionItem } from './ship-attention.ts';
import { INTERVAL_SECONDS } from './install.ts';
import { readPeriscopeSidecars, writePeriscopeSidecar, updatePeriscopeSidecar } from './periscope-state.ts';
import { runPeriscopeTunnelPass, stopRecordedTunnel, isPreviewTunnel, staleTunnelKeys } from './periscope-relay.ts';
import { startPreviewTunnel } from './tunnel.ts';
import { ensureShipSshKeypair } from './ssh-keys.ts';
import { newestWorktreeMtime, runPeriscopeIdlePass } from './periscope-idle.ts';
import { periscopeCaps, type PeriscopeLimits } from './periscope-cmd.ts';
import { killGently, pidsInWorktree } from './ports.ts';
import { isTransientError, transientBackoffMs, OUTAGE_ESCALATE_AFTER } from './outage.ts';

/** The idle backoff floor: short, so a just-missed cycle doesn't wait long. */
export const DEFAULT_FLOOR_MS = 5_000;

/**
 * The idle backoff ceiling: today's fixed poll cadence
 * (`install.ts#INTERVAL_SECONDS`, the launchd/systemd `StartInterval` every
 * other one-shot invocation already fires on), reused rather than a second
 * hardcoded copy of the same number.
 */
export const DEFAULT_CEILING_MS = INTERVAL_SECONDS * 1000;
/** CREW-2796: how long a role waits after the endpoint refuses for the AI allowance before a pass tries it again. */
export const ALLOWANCE_PAUSE_MS = 5 * 60 * 1000;

// ---------------------------------------------------------------------------
// Layer 1: the scheduler. Pure — no tracker, no filesystem beyond whatever
// `runPass` itself does, no real timers unless the caller wants them.
// ---------------------------------------------------------------------------

export interface PassResult {
  /** Every role `decideCycle` found pending this pass, most-urgent-first. */
  pending: RoleName[];
  /** Roles this pass launched an agent for; a ticket role whose run claimed nothing is not included. */
  started: RoleName[];
  /** Roles that had work this pass but could not run, and why. */
  skipped: Array<{ role: RoleName; reason: string }>;
}

export type PassRunner = () => Promise<PassResult>;

export interface DaemonLoopOptions {
  runPass: PassRunner;
  /** Idle backoff floor, ms. Defaults to `DEFAULT_FLOOR_MS` (~5s). */
  floorMs?: number;
  /** Idle backoff ceiling, ms. Defaults to today's ~120s poll cadence. */
  ceilingMs?: number;
  /** Injected so tests never actually wait. */
  sleep?: (ms: number) => Promise<void>;
  /** Stops the loop once the in-flight pass returns. */
  signal?: AbortSignal;
  /** Test-only escape hatch: stop after this many passes regardless of `signal`. */
  maxPasses?: number;
  /**
   * Observability hook, called once after every pass with the backoff the
   * loop is about to sleep for (0 when it is about to chain immediately).
   */
  onPass?: (result: PassResult, nextBackoffMs: number) => void;
  /**
   * CREW-3170: a cap on the idle backoff while something wants quick passes (a live run takes comments as
   * messages). Undefined or absent means the ceiling alone applies.
   */
  backoffCapMs?: () => number | undefined;
  /**
   * CREW-1774: called with whatever a rejected `runPass` threw. The loop backs
   * off like an idle pass and carries on; without this hook it still survives,
   * just silently. Only the `'stale'` path ends the process.
   */
  onPassError?: (err: unknown) => void;
  /**
   * CREW-2383: a failed pass whose cause `isTransientError` (tracker
   * restarting or unreachable). The loop sleeps `backoffMs` (15/30/60 s)
   * instead of reaching `onPassError`.
   */
  onTransient?: (info: { err: unknown; consecutive: number; backoffMs: number; downMs: number }) => void;
  /** Called once, on the `OUTAGE_ESCALATE_AFTER`th consecutive transient failure. */
  onOutage?: (info: { err: unknown; consecutive: number; downMs: number }) => void;
  /** First successful pass after at least one transient failure. */
  onRecovered?: (info: { downMs: number }) => void;
  /** Test clock. */
  now?: () => number;
  /**
   * Self-update detection (ISSUE-764). Consulted only on an IDLE pass, right
   * before the loop would otherwise sleep — never while chaining on found
   * work, so an actively-busy daemon is never interrupted mid-cycle to pick
   * up an update. Returning `true` stops the loop with the `'stale'` reason
   * instead of sleeping again. Typically `makeStaleChecker(...)` below.
   */
  checkStale?: () => boolean;
  /**
   * CREW-2887: agent runs launched by `runPass` that have not ended (the same
   * set `runOnePass` fills). While `checkStale` reports an update or a reload
   * request and this is non-empty, the loop stops starting passes and waits
   * for the set to drain, then stops with `'stale'`; with it empty the stale
   * stop happens on any pass, chaining or idle.
   */
  inFlight?: Set<Promise<void>>;
  /** Called when a stale stop is waiting on in-flight runs, and again every `RELOAD_WARN_MS` it keeps waiting. */
  onStaleDeferred?: (info: { runs: number; waitedMs: number }) => void;
}

/** CREW-2887: how often a stale stop that is waiting on a running agent says so again. */
export const RELOAD_WARN_MS = 10 * 60 * 1000;

/** Why `runDaemonLoop` returned. `'maxPasses'` only ever fires in a test. */
export type DaemonStopReason = 'aborted' | 'stale' | 'maxPasses';

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The persistent loop itself.
 *
 * Replaces the old model — a fresh OS-timer-fired process does exactly one
 * pass and exits, always waiting out the full interval even right after
 * finishing real work — with one long-running process that:
 *
 * - Chains immediately (no sleep at all) whenever `runPass` started
 *   anything: there may be more work worth starting right away, whether
 *   that's a different pending role this same pass didn't have a slot for,
 *   or the same role's queue moving again the moment its lock frees up.
 * - Backs off when a pass starts nothing: waits `backoff` ms, then doubles
 *   `backoff` up to `ceilingMs` for the next idle pass.
 * - Resets `backoff` to `floorMs` the instant a pass finds work again — a
 *   quiet patch must not leave the next burst of real work waiting out a
 *   ceiling-sized backoff it earned while idle.
 */
export async function runDaemonLoop(o: DaemonLoopOptions): Promise<DaemonStopReason> {
  const floor = o.floorMs ?? DEFAULT_FLOOR_MS;
  const ceiling = o.ceilingMs ?? DEFAULT_CEILING_MS;
  const sleep = o.sleep ?? defaultSleep;
  let backoff = floor;
  let passes = 0;
  const now = o.now ?? Date.now;
  let transientRun = 0;
  let downSince = 0;

  /**
   * An update or reload request is pending. Waits for any in-flight agent run
   * to end (warning periodically), starting nothing new meanwhile so a stream
   * of short runs cannot starve the relaunch. True to stop with `'stale'`,
   * false when the signal aborted first.
   */
  const staleStop = async (): Promise<boolean> => {
    const since = now();
    let warned = false;
    while (o.inFlight && o.inFlight.size > 0) {
      if (o.signal?.aborted) return false;
      if (!warned || now() - since >= RELOAD_WARN_MS) {
        o.onStaleDeferred?.({ runs: o.inFlight.size, waitedMs: now() - since });
        warned = true;
      }
      const drained = Promise.all([...o.inFlight].map((p) => p.catch(() => undefined))).then(() => undefined);
      await Promise.race([drained, sleep(RELOAD_WARN_MS)]);
    }
    return true;
  };

  for (;;) {
    if (o.signal?.aborted) return 'aborted';
    let result: PassResult;
    try {
      result = await o.runPass();
      if (transientRun > 0) {
        o.onRecovered?.({ downMs: now() - downSince });
        transientRun = 0;
      }
    } catch (err) {
      if (isTransientError(err)) {
        passes++;
        if (transientRun === 0) downSince = now();
        transientRun++;
        const wait = transientBackoffMs(transientRun);
        const downMs = now() - downSince;
        o.onTransient?.({ err, consecutive: transientRun, backoffMs: wait, downMs });
        if (transientRun === OUTAGE_ESCALATE_AFTER) o.onOutage?.({ err, consecutive: transientRun, downMs });
        if (o.maxPasses !== undefined && passes >= o.maxPasses) return 'maxPasses';
        if (o.signal?.aborted) return 'aborted';
        await sleep(wait);
        continue;
      }
      // CREW-1774: a failed tracker read must not end the daemon — launchd's
      // restart kills every in-flight agent run with it.
      passes++;
      o.onPassError?.(err);
      if (o.maxPasses !== undefined && passes >= o.maxPasses) return 'maxPasses';
      if (o.signal?.aborted) return 'aborted';
      await sleep(backoff);
      backoff = Math.min(backoff * 2, ceiling);
      continue;
    }
    passes++;

    if (result.started.length > 0) {
      backoff = floor;
      o.onPass?.(result, 0);
      if (o.maxPasses !== undefined && passes >= o.maxPasses) return 'maxPasses';
      // CREW-2887: honored here too — a daemon that keeps chaining never
      // reaches the idle branch. Real work in flight is still never cut off:
      // `staleStop` waits for it to end first.
      if (o.checkStale?.() && await staleStop()) return 'stale';
      continue;   // zero-idle chaining: no sleep at all
    }

    o.onPass?.(result, backoff);
    if (o.maxPasses !== undefined && passes >= o.maxPasses) return 'maxPasses';
    if (o.signal?.aborted) return 'aborted';
    if (o.checkStale?.() && await staleStop()) return 'stale';
    const cap = o.backoffCapMs?.();
    await sleep(cap === undefined ? backoff : Math.min(backoff, cap));
    backoff = Math.min(backoff * 2, ceiling);
  }
}

// ---------------------------------------------------------------------------
// Self-update detection (ISSUE-764). A cheap mtime-based signature over
// whichever paths the caller names — deliberately not a content hash: every
// real update (a `git pull`, a redeploy overwriting `dist/`, a new compiled
// binary replacing the old one) touches mtimes for what it changes, and
// stat-ing every file in `src`/`dist`/`bin` once per idle tick is negligible
// next to `INTERVAL_SECONDS`-scale backoff.
// ---------------------------------------------------------------------------

/**
 * The latest mtime (ms since epoch) under `path`, recursing into
 * directories. `0` for a path that doesn't exist (a compiled-binary install
 * has no `src`, a fresh checkout with no build step has no `dist`) so a
 * caller can watch several candidate paths without checking existence
 * itself; a missing path just never moves the combined signature.
 */
function latestMtime(path: string): number {
  let stat;
  try {
    stat = statSync(path);
  } catch {
    return 0;
  }
  if (stat.isFile()) return stat.mtimeMs;
  if (!stat.isDirectory()) return 0;
  let latest = stat.mtimeMs;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    latest = Math.max(latest, latestMtime(join(path, entry.name)));
  }
  return latest;
}

/**
 * A signature for the given paths, stable as long as nothing under them
 * changes. `cli.ts` passes the paths that actually matter for how THIS
 * process was launched (compiled binary vs. `src`/`dist`/`bin` checkout) —
 * this function itself doesn't know or care which.
 */
export function computeTreeSignature(paths: string[]): string {
  return paths.map((p) => String(latestMtime(p))).join(':');
}

/**
 * Captures the current signature over `paths` and returns a closure that
 * reports whether it has since moved — the `checkStale` hook
 * `DaemonLoopOptions` expects.
 */
export function makeStaleChecker(paths: string[], opts: { reloadSentinel?: string } = {}): () => boolean {
  const initial = computeTreeSignature(paths);
  return () =>
    computeTreeSignature(paths) !== initial ||
    (opts.reloadSentinel !== undefined && existsSync(opts.reloadSentinel));
}

/**
 * CREW-1532: `crew reload` writes this file into `ship.stateDir`; the stale
 * checker honors it exactly like a changed tree, so a busy daemon finishes
 * its in-flight pass and then exits for the OS-level restart to relaunch it.
 */
export function reloadSentinelFor(stateDir: string): string {
  return join(stateDir, 'reload-requested');
}

/**
 * CREW-2887: when a pending `crew reload` request was written (ms since
 * epoch), or null when none is waiting. The sentinel is removed at daemon
 * startup, so its existence means the running daemon has not yet honored it.
 */
export function readReloadRequestedAt(stateDir: string): number | null {
  try {
    return statSync(reloadSentinelFor(stateDir)).mtimeMs;
  } catch {
    return null;
  }
}

/** Written at daemon startup; `crew doctor` compares it with crew.yaml's mtime. */
export function daemonStampFor(stateDir: string): string {
  return join(stateDir, 'daemon.started');
}

/**
 * Daemon startup: drop any reload request that triggered this very launch
 * (otherwise it would exit again at once) and stamp the start time.
 */
export function noteDaemonStarted(stateDir: string, now: number = Date.now()): void {
  mkdirSync(stateDir, { recursive: true });
  rmSync(reloadSentinelFor(stateDir), { force: true });
  writeFileSync(daemonStampFor(stateDir), `${JSON.stringify({ pid: process.pid, startedAt: now })}\n`);
}

/** Start time (ms) recorded by `noteDaemonStarted`, or null when absent/unreadable. */
export function readDaemonStarted(stateDir: string): number | null {
  try {
    const v = (JSON.parse(readFileSync(daemonStampFor(stateDir), 'utf8')) as { startedAt?: unknown }).startedAt;
    return typeof v === 'number' ? v : null;
  } catch {
    return null;
  }
}

/** Newest mtime among the config file and key files; null when none exist. */
export function configChangedAfter(files: string[], startedAt: number): string | null {
  for (const f of files) {
    try {
      if (statSync(f).mtimeMs > startedAt) return f;
    } catch { /* missing file: nothing to compare */ }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Layer 2: one real pass — decideCycle, sweep, and deliberate concurrent-slot
// filling across every pending role via the existing acquireRun lock.
// ---------------------------------------------------------------------------

export interface RoleAgentContext {
  route: Route;
  ship: Ship;
  state: State;
  emit: Emitter;
  /** Keychain backend for seat-key lookups; tests inject one, production uses the real store. */
  getSessionStore?: () => import('@tablation/client').SessionStore;
}

/** The real claim+checkout+spawn sequence for one role, or an injectable fake in tests. */
export type SpawnRoleAgent = (
  role: RoleName, decision: CycleDecision, ctx: RoleAgentContext, hooks?: RunHooks,
) => Promise<void>;

/**
 * What a run tells the pass that started it (CREW-2821). `ready(true)` says the
 * run has settled which ticket it works and holds that ticket's run lock, so
 * the pass may start another run of the same role; `ready(false)` says it has
 * no ticket (nothing claimable, or a failed start), so asking again is
 * pointless. A run that settles without calling it counts as `false`.
 *
 * For dev, design and qa the pass also counts the role as started only when the
 * run reports `true` (CREW-2886), so a run that claimed nothing lets the loop sleep.
 */
export interface RunHooks {
  ready: (tookTicket: boolean) => void;
}

/** Roles whose runs claim and lock a ticket, and so may run several at once (CREW-2821). */
const TICKET_ROLES: ReadonlySet<RoleName> = new Set<RoleName>(['dev', 'design', 'qa']);

/** The real per-cycle decision, or an injectable fake in tests (`decideCycle` needs a live tracker). */
export type Decide = (ctx: RoleAgentContext) => Promise<CycleDecision>;

// ---------------------------------------------------------------------------
// Spawn-failure backoff (ISSUE-1365). A role whose agent binary cannot be
// started (ENOENT on `ship.agent.bin`) used to count as started, so the loop
// chained straight into another pass and retried as fast as the tracker poll
// allowed: 38 passes in two minutes, one Agent Log error row each.
// ---------------------------------------------------------------------------

/** Consecutive failed starts for one role before it is parked for a ceiling interval. */
export const SPAWN_PARK_AFTER = 3;

export interface SpawnFailureReport {
  /** This failure reached `SPAWN_PARK_AFTER`: the role is parked. */
  parked: boolean;
  /** The message differs from this role's previous failure, so it is worth a fresh log line. */
  firstOfMessage: boolean;
  /** Consecutive failed starts for this role, including this one. */
  failures: number;
  /** How long the role must wait before it may be started again. */
  retryInMs: number;
}

interface SpawnFailureState {
  failures: number;
  retryAt: number;
  lastMessage: string;
}

/**
 * Per-role memory of failed starts. A failed start waits `floor * 2^(n-1)`
 * (5s, then 10s, ...) before the role may start again. At `SPAWN_PARK_AFTER`
 * consecutive failures the role is parked for the ceiling interval instead.
 * Any run that spawns successfully clears the role's history.
 *
 * Held by the caller across passes (`cli.ts` keeps one per daemon process).
 * `now` is injectable so tests never wait.
 */
export class SpawnBreaker {
  private readonly states = new Map<RoleName, SpawnFailureState>();
  private readonly now: () => number;
  private readonly floorMs: number;
  private readonly ceilingMs: number;

  constructor(opts: { now?: () => number; floorMs?: number; ceilingMs?: number } = {}) {
    this.now = opts.now ?? Date.now;
    this.floorMs = opts.floorMs ?? DEFAULT_FLOOR_MS;
    this.ceilingMs = opts.ceilingMs ?? DEFAULT_CEILING_MS;
  }

  /** Whether `role` may be started right now. */
  allows(role: RoleName): boolean {
    const s = this.states.get(role);
    return !s || this.now() >= s.retryAt;
  }

  /** Records a failed start of `role` and says what to report about it. */
  recordFailure(role: RoleName, message: string): SpawnFailureReport {
    const prev = this.states.get(role);
    const failures = (prev?.failures ?? 0) + 1;
    const parked = failures >= SPAWN_PARK_AFTER;
    const retryInMs = parked ? this.ceilingMs : Math.min(this.floorMs * 2 ** (failures - 1), this.ceilingMs);
    this.states.set(role, { failures, retryAt: this.now() + retryInMs, lastMessage: message });
    return { parked, firstOfMessage: prev?.lastMessage !== message, failures, retryInMs };
  }

  /** CREW-2796: holds `role` back for `ms` without counting a failed start (an allowance pause). */
  pause(role: RoleName, ms: number): void {
    this.states.set(role, { failures: 0, retryAt: this.now() + ms, lastMessage: 'paused' });
  }

  /** A run for `role` spawned: forget its earlier failed starts. */
  recordSuccess(role: RoleName): void {
    this.states.delete(role);
  }
}

export interface RunOnePassOptions {
  route: Route;
  ship: Ship;
  state: State;
  /** This machine's overall agent concurrency capacity — `ship.maxConcurrentAgents`. */
  maxConcurrentAgents: number;
  /** `ship.roleConcurrency` (CREW-2821): runs of one role allowed at once; absent roles allow 1. */
  roleConcurrency?: Partial<Record<RoleName, number>>;
  /**
   * A fresh `Emitter` per pass: every `decideCycle`/digest/stream artifact
   * downstream is keyed by `emit.cycle`, the same way one-shot `crew run`
   * treats one process invocation as one cycle.
   */
  newEmitter: () => Emitter;
  /**
   * Bookkeeping only, for a caller that wants to await every agent this pass
   * launched before it exits (e.g. a future graceful `crew daemon stop` —
   * ISSUE-763's concern, not built here). Correctness never depends on
   * this: `state.acquireRun`'s lock files are what actually prevent
   * double-running a role or exceeding capacity, in this process or any
   * other `crew` invocation on the machine.
   */
  inFlight?: Set<Promise<void>>;
  /** Injected for testing. Defaults to the real `decideCycle`. */
  decide?: Decide;
  /** Injected for testing. Defaults to the real claim+checkout+spawn (`runRoleAgent`). */
  spawnRoleAgent?: SpawnRoleAgent;
  /** Injected for testing (CREW-2963). Whether a role held by `seat_cannot_write` is still refused. */
  seatWriteRefused?: (role: RoleName) => Promise<boolean>;
  /**
   * Injected for testing (ISSUE-966) — forwarded to `hydrateApiKeys`'s own
   * `getStore` parameter so a test never touches a real OS keychain.
   * Defaults to `hydrateApiKeys`'s own default (the real
   * `@tablation/client` backend) when left undefined.
   */
  getSessionStore?: () => import('@tablation/client').SessionStore;
  /**
   * Spawn-failure memory (ISSUE-1365). Must be the same instance across every
   * pass of one daemon run — a fresh one per pass forgets its failures and
   * re-enables the retry storm. Left unset, a per-call one is used, which is
   * only correct for a single pass (tests).
   */
  spawnBreaker?: SpawnBreaker;
  /**
   * Injected for testing. Defaults to `reconcileForRoute`: adopt or report any
   * run a previous crew process left behind (CREW-1775).
   */
  reconcile?: (ctx: RoleAgentContext, o: RunOnePassOptions) => Promise<void>;
  /**
   * crew.yaml's path (CREW-2495). Given, each pass reconciles the ship name
   * with this machine's Ships row before anything else reads it. Left unset
   * (tests), no name sync is attempted.
   */
  configFile?: string;
  /**
   * CREW-2799: the sandbox cache refresh, called at the start of each pass and
   * throttled by its owner. A throw is logged and the pass carries on with the
   * previous mirror state.
   */
  sandboxCache?: () => Promise<unknown>;
  /** CREW-3034: reaps sandbox containers no live run owns and checks the docker host's disk; run before the poll so a disk stop is read this pass. */
  sandboxHygiene?: () => Promise<void>;
}

/**
 * One pass: decide, sweep, then try to fill every open slot with a different
 * eligible pending role.
 *
 * Every attempt goes through `state.acquireRun`, exactly as `cli.ts`'s
 * one-shot `run` command does — its role-exclusive lock is what stops this
 * pass (or a future one, or any other `crew` process on the machine) from
 * double-running a role already in flight, and its N-slot capacity lock is
 * what stops the fleet exceeding `maxConcurrentAgents` overall. Walking
 * every PENDING role (not just the single highest-ranked `selection.selected`
 * `decideCycle` already computes) is what makes the filling deliberate
 * rather than one-role-per-pass: dev, design and qa can all be mid-agent at
 * once, bounded only by capacity.
 *
 * Never awaits the agents it starts — it returns as soon as it has tried
 * every pending role, so `runDaemonLoop` can chain into the next pass
 * immediately (zero-idle chaining) while those agents are still running.
 */
function hasLiveRunFor(stateDir: string, ticketRecordId: string): boolean {
  return liveRuns(stateDir).some((r) => r.ticketRecordId === ticketRecordId);
}

export async function runOnePass(o: RunOnePassOptions): Promise<PassResult> {
  try {
    return await runOnePassUnguarded(o);
  } catch (e) {
    // EPIC-053 §4: the floor was raised while this daemon ran. Raise the item
    // once and end the pass quietly; the next poll's floor check stops picking.
    if (!isUpgradeRequired(e)) throw e;
    const emit = o.newEmitter();
    await raiseFromUpgradeRequired({ state: o.state, emit, route: o.route, ship: o.ship }, e);
    return { pending: [], started: [], skipped: [] };
  }
}

async function runOnePassUnguarded(o: RunOnePassOptions): Promise<PassResult> {
  // CREW-1372: `crew pause` is honored here too, the same refusal the one-shot
  // `run` makes before `decideCycle` (cli.ts). A paused pass does no keychain
  // read, no poll, no sweep and no spawn, so the loop backs off like any idle
  // pass. A run already in flight when the marker appears is not touched.
  // Per-role pauses need no check here: `decideCycle` already drops paused
  // roles from selection (poll.ts `pausedRoles`), so they never reach the loop.
  if (o.state.isPaused()) return { pending: [], started: [], skipped: [] };

  // CREW-4216: every pass (so also the first one after start-up) frees a ticket
  // lock this daemon leaked, before any claim can see the ticket as in flight.
  const leaked = o.state.reclaimLeakedTicketLocks((id) => hasLiveRunFor(o.ship.stateDir, id));
  if (leaked.length) {
    o.newEmitter().emit(`took over ${leaked.length} leaked ticket lock(s) (${leaked.join(', ')}): held by this daemon with no live run`, { step: 'sweep' });
  }

  const { ctx } = await prepareRoutePass(o);
  const decision = await (o.decide ?? decideCycle)(ctx);
  await applyRouteDecision(o, ctx, decision);
  const pending = await dropRolesWithMissingSeat(o, ctx, decision.selection.pending);
  const { started, skipped } = await fillSlots(o, [{ ctx, decision, roles: pending }]);
  await publishShipAttention(o.state, o.route, o.ship);
  return { pending, started, skipped };
}

/**
 * CREW-3449: a role whose configured seat has no Crew row can never match a
 * ticket's assignee, so it is left out of this pass's slots, said once on the
 * event stream, and kept as a `seat_missing` attention item until the seat
 * resolves again. Other roles carry on. A read that cannot decide (network,
 * permission) neither skips a role nor changes the item.
 */
async function dropRolesWithMissingSeat(o: RunOnePassOptions, ctx: RoleAgentContext, pending: RoleName[]): Promise<RoleName[]> {
  if (!o.route.resolved) return pending;
  try {
    const tracker = new Tracker(o.route, o.ship);
    const probes = await probeSeats(o.route, (id) => tracker.crewRow(id));
    await reconcileSeatAttention(o.route, probes, {
      raise: (item) => raiseShipAttention({ state: o.state, emit: ctx.emit, route: o.route, ship: o.ship }, item),
      clear: (key) => clearShipAttention(o.state, key),
    });
    const missing = new Set(missingRoles(probes));
    for (const role of missing) {
      ctx.emit.warn(`${role} skipped this cycle: its configured seat's Crew row no longer exists (${SEAT_MISSING_REMEDY})`, { step: 'select', role: role === 'release' ? undefined : role });
    }
    return pending.filter((r) => !missing.has(r));
  } catch (e) {
    ctx.emit.warn(`could not check the configured seats: ${(e as Error).message}`, { step: 'select' });
    return pending;
  }
}

/**
 * Everything a route's pass does before it decides: re-reads its API key, runs
 * the sandbox cache, reconciles the ship name and accounts for runs an earlier
 * process left behind.
 */
async function prepareRoutePass(o: RunOnePassOptions): Promise<{ ctx: RoleAgentContext }> {
  // Re-check the OS keychain for this route on every cycle (ISSUE-966) —
  // cheap for a route that isn't keychain-backed at all (see
  // `hydrateApiKeys`'s own doc comment), and what lets a re-`crew connect`
  // (a new device-login session) take effect on the very next pass instead
  // of requiring a daemon restart.
  await hydrateApiKeys([o.route], o.getSessionStore);
  const emit = o.newEmitter();
  const ctx: RoleAgentContext = { route: o.route, ship: o.ship, state: o.state, emit, getSessionStore: o.getSessionStore };
  if (o.sandboxCache) {
    try { await o.sandboxCache(); } catch (e) { emit.warn(`sandbox cache refresh failed: ${e instanceof Error ? e.message : String(e)}`); }
  }

  clearRestoredCheckouts(o.state, o.route);

  // CREW-2495: a rename made in the Ships table (or in crew.yaml) lands before
  // this pass's heartbeat, whose row lookup is by the ship's current name.
  if (o.configFile) await reconcileRouteShipName({ route: o.route, ship: o.ship, configFile: o.configFile, emit });

  // CREW-1775: before deciding anything, account for runs a previous process
  // left behind — a live one keeps its role and capacity slot, a dead one is
  // reported (and its ticket told) so this pass's digest already shows it.
  try {
    await (o.reconcile ?? reconcileForRoute)(ctx, o);
  } catch (e) {
    emit.warn(`could not reconcile earlier agent runs: ${(e as Error).message}`, { step: 'agent' });
  }

  if (o.sandboxHygiene) {
    try { await o.sandboxHygiene(); } catch (e) { emit.warn(`sandbox hygiene failed: ${e instanceof Error ? e.message : String(e)}`); }
  }
  // CREW-4040: before deciding, so a toolchain signed in since is selectable this pass.
  try { await recheckSignedOut({ state: o.state, emit, ship: o.ship, route: o.route }); }
  catch (e) { emit.warn(`could not recheck a signed-out toolchain: ${(e as Error).message}`, { step: 'select' }); }
  return { ctx };
}

/**
 * What a route's pass does with its decision besides spawning: persists the
 * attention set, then applies the sweep, hold releases, the stalled sweep and
 * the idle-periscope pass.
 */
async function applyRouteDecision(o: RunOnePassOptions, ctx: RoleAgentContext, decision: CycleDecision): Promise<void> {
  const { emit } = ctx;

  // CREW-1413: persist this pass's attention set so the next pass diffs
  // against it. `decideCycle` only emits transitions relative to
  // `state.attention(route).previous()`; the one-shot `run` and fleet paths
  // persist, and without it here every pass saw `{}` and re-announced
  // "needs a person" for every ticket on every cycle.
  o.state.attention(o.route.route).persist(decision.attention);
  o.state.unroutable(o.route.route).persist(decision.unroutable);

  await applyOverlapDecision(o.route, o.ship, decision.overlaps, emit);
  if (decision.sweep.length) {
    const tracker = new Tracker(o.route, o.ship);
    const seat = o.route.resolved?.seats.qa ?? o.route.resolved?.seats.dev ?? '';
    try {
      const r = await applySweep(tracker, decision.sweep, seat, emit);
      emit.emit(
        `swept ${r.parked} parked, ${r.restored} restored` +
          `${r.failed ? `, ${r.failed} failed` : ''}${r.contended ? `, ${r.contended} contended` : ''}`,
        { step: 'sweep', data: r },
      );
    } catch (e) {
      emit.warn(`could not sweep: ${(e as Error).message}`, { step: 'sweep' });
    }
  }
  if (decision.epicSync.length) {
    const tracker = new Tracker(o.route, o.ship);
    try {
      await applyEpicSync(tracker, decision.epicSync, tracker.contract, emit);
    } catch (e) {
      emit.warn(`could not sync epics: ${(e as Error).message}`, { step: 'sweep' });
    }
  }
  if (decision.holdReleases?.length) {
    const tracker = new Tracker(o.route, o.ship);
    await applyHoldReleases(tracker, decision.holdReleases, tracker.contract, emit);
  }
  // CREW-3255: a pull request a person opened is linked on the ticket.
  await discoverForRoute(o.route, o.ship, decision.tickets, emit);
  // CREW-4875: pull requests the review step opened are closed once the ticket is released or called off.
  if (o.route.prReview) {
    await closeReviewForRoute(
      o.route.prReview, new Tracker(o.route, o.ship), o.route.resolved?.seats.qa ?? o.route.resolved?.seats.dev,
      o.ship.forges, o.ship.stateDir, (m) => emit.warn(m, { step: 'review' }),
    );
  }
  // CREW-4266: a committed style guide copy that is behind gets one ticket.
  await fileCopyTicketsForRoute(o.route, o.ship, emit);
  // CREW-4265: which app settings each repository's file overrides.
  await recordOverriddenSettings({ route: o.route, tracker: new Tracker(o.route, o.ship), rows: decision.repoRows, log: emit });
  // CREW-1401: stalled work is flagged every pass, and this ship's own
  // `stalled:*` attention items clear here once the ticket moves again.
  {
    const tracker = new Tracker(o.route, o.ship);
    const memberId = o.route.resolved?.seats.qa ?? o.route.resolved?.seats.dev;
    try {
      // No seat to author the event comment as: skip rather than post one with an empty author.
      if (memberId) await runStalledSweep({
        tracker, state: o.state, emit, route: o.route, ship: o.ship, ships: decision.ships,
        memberId,
        myShipId: shipIdByName(decision.ships, o.ship.name),
      }, decision.stalled ?? []);
    } catch (e) {
      emit.warn(`could not sweep stalled tickets: ${(e as Error).message}`, { step: 'sweep' });
    }
  }

  // EPIC-077 (CREW-2856): idle periscopes lose their server and raise an
  // attention item; the worktree and its edits are never touched.
  if (o.route.resolved?.periscopesModelId) {
    const tracker = new Tracker(o.route, o.ship);
    try {
      await runPeriscopeIdlePass({
        idleMinutes: periscopeCaps(o.ship as Ship & PeriscopeLimits).idleMinutes,
        now: () => new Date(),
        listLive: () => tracker.liveShipPeriscopes(),
        mtimeOf: newestWorktreeMtime,
        update: (id, fields) => tracker.updatePeriscope(id, fields),
        recordActivity: (row, lastActivityAt, expiresAt) => {
          const sc = readPeriscopeSidecars(o.ship.stateDir).find((s) => s.ticketRecordId === row.issue_id);
          if (sc) writePeriscopeSidecar(o.ship.stateDir, { ...sc, lastActivityAt, expiresAt });
        },
        ticketOf: async (row) => {
          const t = await tracker.ticket(row.issue_id);
          return {
            tag: t.issue_tag ?? t.issue_id,
            number: t.issue_id.replace(/^\D+/, ''),
            repo: (t.repo_id && o.route.resolved?.repoNames?.[t.repo_id]) || 'unknown repository',
          };
        },
        stopTunnel: (row) => {
          const sc = readPeriscopeSidecars(o.ship.stateDir).find((s) => s.ticketRecordId === row.issue_id);
          if (!sc?.slug) return;
          stopRecordedTunnel(sc);
          updatePeriscopeSidecar(o.ship.stateDir, sc.ticketRecordId, { tunnelPid: undefined, tunnelStopped: true });
        },
        stopServer: (worktree, number) => killGently(pidsInWorktree(worktree, Number(number))),
        raise: async (item) => { await raiseShipAttention({ state: o.state, emit, route: o.route, ship: o.ship }, item); },
        clear: (key) => clearShipAttention(o.state, key),
        openKeys: () => openShipAttention(o.state).filter((i) => i.kind === 'periscope_idle').map((i) => i.key),
        warn: (message) => emit.warn(message, { step: 'sweep' }),
      });
      // CREW-3239: a periscope that ended (or whose tunnel was stopped) leaves its tunnel_rejected item behind otherwise.
      for (const key of staleTunnelKeys(openShipAttention(o.state).map((i) => i.key), readPeriscopeSidecars(o.ship.stateDir))) clearShipAttention(o.state, key);
      // CREW-3059: a relayed preview whose tunnel died later (network drop, relay restart) is restarted.
      if (o.ship.relayPreviews && o.ship.relayHost) {
        const ship = o.ship;
        const relayHost = ship.relayHost!;
        const workspaceId = o.route.resolved.workspaceId;
        await runPeriscopeTunnelPass({
          sidecars: () => readPeriscopeSidecars(ship.stateDir).filter((s) => s.route === o.route.route),
          isAlive: (sc) => sc.tunnelPid !== undefined && !!sc.slug && isPreviewTunnel(sc.tunnelPid, sc.slug),
          respawn: (sc) => {
            if (!sc.slug || !sc.localUrl) return undefined;
            const target = new URL(sc.localUrl);
            return startPreviewTunnel({
              relayHost, relayPort: ship.relayPort, workspaceId, slug: sc.slug, apiKey: resolveApiKey(o.route),
              privateKeyPath: ensureShipSshKeypair(ship.stateDir).privateKeyPath,
              targetHost: target.hostname.replace(/^\[|\]$/g, ''), targetPort: Number(target.port) || (target.protocol === 'https:' ? 443 : 80),
            }).pid;
          },
          patch: (id, patch) => { updatePeriscopeSidecar(ship.stateDir, id, patch); },
          raise: async (item) => { await raiseShipAttention({ state: o.state, emit, route: o.route, ship: o.ship }, item); },
          clear: (key) => clearShipAttention(o.state, key),
          now: () => new Date(),
          warn: (message) => emit.warn(message, { step: 'sweep' }),
        });
      }
    } catch (e) {
      emit.warn(`could not check idle periscopes: ${(e as Error).message}`, { step: 'sweep' });
    }
  }
}

/**
 * Options for a pass over every enabled route of a ship (CREW-3063). The
 * ship-wide fields are `RunOnePassOptions`'s; the route-scoped ones become
 * functions of the route.
 */
export interface RunFleetPassOptions extends Omit<RunOnePassOptions, 'route' | 'newEmitter' | 'sandboxCache' | 'decide'> {
  routes: Route[];
  newEmitter: (route: Route) => Emitter;
  sandboxCache?: (route: Route) => Promise<unknown>;
  /** Injected for testing, per route. Defaults to the real `decideCycle`. */
  decide?: Decide;
}

/** What a seat's run getting through ends. */
export function clearRunItems(state: State, route: string, role: string): void {
  clearShipAttention(state, `role_parked:${role}`);
  clearShipAttention(state, workspaceAuthKey(role));
  clearShipAttention(state, workspaceAllowanceKey(role));
  clearShipAttention(state, runFailedKey(route, role));
}

/** The item a failed `crew run` seat raises, or null when the failure stays on the ticket. */
export function runFailureItem(route: string, role: string, e: unknown): ShipAttentionItem | null {
  if (e instanceof WorkspaceAllowanceExhausted) return workspaceAllowanceItem(route, role);
  if (e instanceof WorkspaceAuthRefused) return workspaceAuthItem(route, role, e.message, e.remedy);
  const fault = classifyFailure('run', e, { route, role });
  return fault.fault === 'ship' ? runFailedItem(route, role, e, fault.remedy) : null;
}

/**
 * One pass over every enabled route: each is prepared the way `runOnePass`
 * prepares its own, all are polled through `decideFleet`, every route's sweep,
 * epic sync and the rest are applied (not only the winner's — a route that
 * never wins would otherwise never park or restore a blocked ticket), every
 * workspace's Ships row is beaten, and then slots are filled starting with
 * the fleet winner.
 *
 * A ship with one enabled route is exactly `runOnePass`.
 */
export async function runFleetPass(o: RunFleetPassOptions): Promise<PassResult> {
  // A single route is served as given (`crew daemon <route>`); several are the enabled ones.
  const routes = o.routes.length === 1 ? o.routes : o.routes.filter((r) => r.enabled);
  const one = routes.length === 1 ? routes[0] : undefined;
  const perRoute = (route: Route): RunOnePassOptions => ({
    ...o, route, newEmitter: () => o.newEmitter(route),
    sandboxCache: o.sandboxCache ? () => o.sandboxCache!(route) : undefined, decide: o.decide,
  });
  if (one) {
    try {
      const result = await runOnePass(perRoute(one));
      clearShipAttention(o.state, routeStoppedKey(one.route));
      return result;
    } catch (e) {
      await noteRouteStop(o, one, e);
      throw e;
    }
  }
  try {
    if (o.state.isPaused()) return { pending: [], started: [], skipped: [] };
    const ctxs = new Map<string, RoleAgentContext>();
    for (const route of routes) {
      try { ctxs.set(route.route, (await prepareRoutePass(perRoute(route))).ctx); }
      catch (e) {
        if (isUpgradeRequired(e) || isTransientError(e)) throw e;
        o.newEmitter(route).warn(`${route.route}: could not prepare the pass: ${(e as Error).message}`, { step: 'poll' });
        await noteRouteStop(o, route, e);
      }
    }
    const decide = o.decide ?? decideCycle;
    const fleet = await decideFleet({
      routes: routes.filter((r) => ctxs.has(r.route)), ship: o.ship, state: o.state, emit: o.newEmitter(routes[0]!),
      decide: (c) => decide({ ...ctxs.get(c.route.route)!, emit: c.emit }),
    });
    // CREW-4037: before the all-failed throw below, so a refused key is raised even on every route at once.
    for (const e of fleet.entries) {
      if (e.error) await noteRouteStop(o, e.route, e.cause ?? e.error);
      else clearShipAttention(o.state, routeStoppedKey(e.route.route));
    }
    // Every route unreachable is a tracker outage, which the loop backs off from as it does for one route.
    if (fleet.entries.length && fleet.entries.every((e) => e.error)) throw new Error(fleet.entries[0]!.error);
    const live: Array<{ ctx: RoleAgentContext; decision: CycleDecision; roles: RoleName[] }> = [];
    for (const e of fleet.entries) {
      const ctx = ctxs.get(e.route.route)!;
      if (e.error || !e.decision) continue;
      await applyRouteDecision(perRoute(e.route), ctx, e.decision);
      live.push({ ctx, decision: e.decision, roles: e.decision.selection.pending });
    }
    // Every enabled route's Ships row beats on every pass, best effort (ISSUE-380).
    await Promise.all(live.map(async ({ ctx }) => {
      try { await new Tracker(ctx.route, o.ship).beatShip(o.ship.name); }
      catch (e) { ctx.emit.warn(`could not beat ship for ${ctx.route.route}: ${(e as Error).message}`, { step: 'poll' }); }
    }));
    const { started, skipped } = await fillSlots(o, live, fleet.winner && { route: fleet.winner.route.route, role: fleet.winner.role });
    for (const { ctx } of live) await publishShipAttention(o.state, ctx.route, o.ship);
    return { pending: [...new Set(live.flatMap((l) => l.roles))], started, skipped };
  } catch (e) {
    if (!isUpgradeRequired(e)) throw e;
    const route = routes[0]!;
    await raiseFromUpgradeRequired({ state: o.state, emit: o.newEmitter(route), route, ship: o.ship }, e);
    return { pending: [], started: [], skipped: [] };
  }
}

/** CREW-4037: raises a route's `route_stopped` item for a failed cycle; an outage or an old crew has its own item. */
export async function noteRouteStop(o: Pick<RunFleetPassOptions, 'state' | 'ship' | 'newEmitter'>, route: Route, failure: unknown): Promise<void> {
  if (isUpgradeRequired(failure)) return;
  const item = routeStopFor(route.route, failure);
  if (item) await raiseShipAttention({ state: o.state, emit: o.newEmitter(route), route, ship: o.ship }, item);
}

/**
 * CREW-4037: clones the ticket's repository when this ship lacks it. A failure
 * stops every ticket of that repository, so it is raised, not only logged.
 * Returns false when the run cannot go on.
 */
export async function checkoutForRun(
  o: { state: State; emit: Emitter; route: Route; ship: Ship },
  target: { name: string; dir: string },
  checkout: () => boolean,
  onCloned: () => void = () => {},
  label: string = target.name,
): Promise<boolean> {
  try {
    if (checkout()) onCloned();
  } catch (e) {
    o.emit.error(`could not check out ${target.name} for ${label}: ${(e as GitError).message}`);
    await raiseShipAttention(o, checkoutFailedItem(o.route.route, target.name, e));
    return false;
  }
  clearShipAttention(o.state, checkoutFailedKey(o.route.route, target.name));
  return true;
}

/** Clears `checkout_failed` items whose checkout is there now, so a repair needs no ticket to prove it. */
export function clearRestoredCheckouts(state: State, route: Route): void {
  for (const t of reposOf(route)) {
    if (existsSync(join(t.dir, '.git'))) clearShipAttention(state, checkoutFailedKey(route.route, t.name));
  }
}

/** One route's roles that may start this pass, with the decision and context they start from. */
interface Candidate { role: RoleName; ctx: RoleAgentContext; decision: CycleDecision }

/**
 * Tries to start every candidate, most urgent first (CREW-2821's rounds for
 * roles with a per-role cap). `routes` is each route's decision with the roles
 * it has pending; the candidates are ordered by rank, a route listed first
 * winning a tie, and `first` (the fleet winner, whose rank was aged) goes
 * ahead of the rest. Capacity and role locks are the ship's, so two routes
 * competing for one role take turns however the order falls.
 */
async function fillSlots(
  o: Pick<RunOnePassOptions, 'state' | 'ship' | 'maxConcurrentAgents' | 'roleConcurrency' | 'spawnRoleAgent' | 'seatWriteRefused' | 'spawnBreaker' | 'inFlight'>,
  routes: Array<{ ctx: RoleAgentContext; decision: CycleDecision; roles: RoleName[] }>,
  first?: { route: string; role: RoleName },
): Promise<{ started: RoleName[]; skipped: Array<{ role: RoleName; reason: string }> }> {
  const spawn = o.spawnRoleAgent ?? runRoleAgent;
  const breaker = o.spawnBreaker ?? new SpawnBreaker();
  const fleet = routes.length > 1;
  // Most urgent first, same comparator `decideCycle`/`selectRole` already
  // ranked with — a role with no rank (shouldn't happen for a pending role,
  // but `ranks` is a Partial) sorts last rather than crashing the pass.
  const rankOf = (c: Candidate): number => c.decision.selection.ranks[c.role] ?? Number.POSITIVE_INFINITY;
  const isFirst = (c: Candidate): boolean => !!first && c.ctx.route.route === first.route && c.role === first.role;
  const order: Candidate[] = routes
    .flatMap((r) => r.roles.map((role) => ({ role, ctx: r.ctx, decision: r.decision })))
    .sort((a, b) => Number(isFirst(b)) - Number(isFirst(a)) || rankOf(a) - rankOf(b));
  const { state } = o;

  const started: RoleName[] = [];
  const skipped: Array<{ role: RoleName; reason: string }> = [];

  const roleCap = (role: RoleName): number => (TICKET_ROLES.has(role) ? o.roleConcurrency?.[role] ?? 1 : 1);

  // Walk the roles most-urgent-first, and keep going round while any role can
  // still take a run: below its own cap, a free ship slot, and a run before it
  // that settled on a ticket (CREW-2821). A role drops out of the rounds on its
  // first refusal, so a ship with no per-role cap makes exactly one attempt per
  // role, as before.
  const live = new Map<Candidate, number>(order.map((c) => [c, 0]));
  while (live.size) {
    for (const cand of order) {
      const count = live.get(cand);
      if (count === undefined) continue;
      const { role, ctx, decision } = cand;
      const skip = (reason: string): void => { if (count === 0) skipped.push({ role, reason: fleet ? `${ctx.route.route}: ${reason}` : reason }); };
      // CREW-2963: a seat whose role cannot write the hand-off fields would only re-run the same ticket into the same 403.
      if (openShipAttention(state).some((i) => i.key === seatCannotWriteKey(role))) {
        if (await (o.seatWriteRefused ?? ((r) => seatWriteStillRefused(ctx.route, r, { userAgent: o.ship.userAgent })))(role)) {
          skip('seat role cannot write the hand-off fields — see attention');
          live.delete(cand);
          continue;
        }
        clearShipAttention(state, seatCannotWriteKey(role));
      }
      if (!breaker.allows(role)) {
        skip('agent recently failed to start — waiting before retry');
        live.delete(cand);
        continue;
      }
      const lock = state.acquireRun(role, o.maxConcurrentAgents, roleCap(role));
      if (!lock.ok) {
        skip(lock.reason);
        live.delete(cand);
        continue;
      }
      // `undefined`: the run settled without ever reporting, which counts as a launch.
      let settle: (tookTicket: boolean | undefined) => void = () => {};
      const settled = new Promise<boolean | undefined>((resolve) => { settle = resolve; });
      const ready = (tookTicket: boolean): void => settle(tookTicket);
      const run = spawn(role, decision, ctx, { ready })
        .then(() => {
          breaker.recordSuccess(role);
          clearRunItems(state, ctx.route.route, role);
        })
        .catch(async (e) => {
          const message = (e as Error).message;
          if (e instanceof SignedOutError) {
            // CREW-4040: the open item is what keeps the seats on this toolchain from starting again.
            ctx.emit.warn(`${role} paused: ${message}`, { step: 'agent', role });
            await raiseSignOut({ state, emit: ctx.emit, route: ctx.route, ship: o.ship }, e.toolchain, e.hint, role);
            return;
          }
          if (e instanceof WorkspaceAllowanceExhausted) {
            // No retry now: hold the role, and let the next pass after the pause try again.
            breaker.pause(role, ALLOWANCE_PAUSE_MS);
            ctx.emit.warn(`${role} paused: ${message}`, { step: 'agent', role });
            await raiseShipAttention({ state, emit: ctx.emit, route: ctx.route, ship: o.ship }, workspaceAllowanceItem(ctx.route.route, role));
            return;
          }
          if (e instanceof WorkspaceAuthRefused) {
            breaker.recordFailure(role, message);
            ctx.emit.warn(`${role} agent refused: ${message}`, { step: 'agent', role });
            await raiseShipAttention({ state, emit: ctx.emit, route: ctx.route, ship: o.ship }, workspaceAuthItem(ctx.route.route, role, message, e.remedy));
            return;
          }
          if (!(e instanceof AgentSpawnError)) {
            ctx.emit.warn(`${role} agent run failed: ${message}`, { step: 'agent', role });
            // CREW-4037: the ship's fault is raised; the ticket's own stays on the ticket.
            const fault = classifyFailure('run', e, { route: ctx.route.route, role });
            if (fault.fault === 'ship') {
              await raiseShipAttention({ state, emit: ctx.emit, route: ctx.route, ship: o.ship }, runFailedItem(ctx.route.route, role, e, fault.remedy));
            }
            return;
          }
          // Nothing ran, so this is not an agent run failure: warn once per
          // distinct message, and say so when the role is parked.
          const report = breaker.recordFailure(role, message);
          if (report.firstOfMessage || report.parked) {
            ctx.emit.warn(`${role} agent could not start: ${message}`, { step: 'agent', role });
          }
          if (report.parked) {
            ctx.emit.error(
              `${role} parked for ${Math.round(report.retryInMs / 1000)}s after ${report.failures} ` +
                'consecutive failed starts — check that ship.agent.bin is installed and on PATH',
            );
            // CREW-1373: visible from the board and `crew status`, not only this ship's log.
            await raiseShipAttention({ state, emit: ctx.emit, route: ctx.route, ship: o.ship },
              roleParkedItem(ctx.route.route, role, report.failures, message, /cannot run (\S+):/.exec(message)?.[1]));
          }
        })
        .finally(() => { lock.release(); settle(undefined); });
      if (o.inFlight) {
        const set = o.inFlight;
        set.add(run);
        void run.finally(() => set.delete(run));
      }
      // Wait for a ticket role's run to settle on its ticket (or give up on
      // finding one) before counting it. A run that walked past every
      // candidate (unservable, contended, held) launched nothing, and counting
      // it as started made the loop chain with no sleep and never reach its
      // stale check (CREW-2886). Its claim and ticket lock are also what the
      // next run of the role walks past. Other roles launch an agent whenever
      // they run.
      const reported = TICKET_ROLES.has(role) ? await settled : true;
      const tookTicket = reported !== false;
      // CREW-4217: the run holds the role's lock until it ends. One that found nothing ends within
      // moments, and the same role on another route must not be refused as "already running" for it.
      if (!tookTicket) await run;
      if (tookTicket) started.push(role);
      if (roleCap(role) <= 1) {
        live.delete(cand);
        continue;
      }
      if (tookTicket && count + 1 < roleCap(role)) live.set(cand, count + 1);
      else live.delete(cand);
    }
  }

  return { started, skipped };
}

const lastPublishedAttention = new Map<string, string>();

async function publishShipAttention(state: State, route: Route, ship: Ship): Promise<void> {
  const key = JSON.stringify(openShipAttention(state).map((i) => i.key));
  if (key === lastPublishedAttention.get(route.route)) return;
  try {
    await new Tracker(route, ship).publishShipAttention(ship.name);
    lastPublishedAttention.set(route.route, key);
  } catch { /* the board being unreachable must not fail a pass; the next change retries */ }
}

// ---------------------------------------------------------------------------
// The real per-role work: claim (dev/design only), check out the ticket's
// repo, plan the session and spawn it. Mirrors `cli.ts`'s one-shot `run`
// command's own claim/spawn sequence for a winning role — see this file's
// module doc for why that sequence lives here too rather than being
// imported from `cli.ts` (a script, not a library: importing it would
// re-run its own argv-driven top-level dispatch).
// ---------------------------------------------------------------------------

/** Retries what an earlier run could not write (CREW-2363): pending hand-offs and queued Agent Log reports. */
async function replayPendingWrites(ctx: RoleAgentContext): Promise<void> {
  const { route, ship, emit } = ctx;
  try {
    const roles = [...new Set(listPendingHandoffs(ship.stateDir, routeSlug(route.route)).map((r) => r.role))] as RoleName[];
    for (const role of roles) {
      const identity = await resolveSeatKey(route, role, ctx.getSessionStore);
      await replayRoutePending(route, ship, new Tracker(route, ship, { apiKey: identity.apiKey }), emit, role);
    }
    const unchecked = [...new Set(listPendingChecks(ship.stateDir, routeSlug(route.route)).map((r) => r.role))] as RoleName[];
    for (const role of unchecked) {
      const identity = await resolveSeatKey(route, role, ctx.getSessionStore);
      await replayRouteChecks(route, ship, new Tracker(route, ship, { apiKey: identity.apiKey }), emit, role);
    }
    await replayQueuedAgentRuns(ship.stateDir, routeSlug(route.route),
      async (role) => (await resolveSeatKey(route, role as RoleName, ctx.getSessionStore)).apiKey, emit);
    await replayQueuedTicketCounters(ship.stateDir, routeSlug(route.route),
      async (role) => (await resolveSeatKey(route, role as RoleName, ctx.getSessionStore)).apiKey, emit);
  } catch (e) {
    emit.warn(`could not replay pending writes: ${(e as Error).message}`, { step: 'agent' });
  }
}

/**
 * `reconcileRuns` wired to this route: the seat's key reports the Agent Log
 * row, and the follow-up is the tracker work `runRoleAgent` does around a run
 * it started itself (an interrupted ticket is told so, the seat goes idle, a
 * completed run's hand-off is checked).
 */
async function reconcileForRoute(ctx: RoleAgentContext, o: RunOnePassOptions): Promise<void> {
  const { route, ship, emit } = ctx;
  // CREW-2363: whatever an earlier run could not write while the tracker was
  // down (its hand-off, its Agent Log report) is retried on every pass.
  await replayPendingWrites(ctx);
  await reconcileRuns({
    stateDir: ship.stateDir, routeLabel: routeSlug(route.route), emit, state: o.state,
    maxConcurrentAgents: o.maxConcurrentAgents, roleConcurrency: o.roleConcurrency, inFlight: o.inFlight,
    agentLogKey: async (role) => (await resolveSeatKey(route, role as RoleName, ctx.getSessionStore)).apiKey,
    afterRun: async (sc, result) => {
      const identity = await resolveSeatKey(route, sc.role, ctx.getSessionStore);
      const tracker = new Tracker(route, ship, { apiKey: identity.apiKey });
      const memberId = route.resolved?.seats[sc.role];
      try {
        if (!sc.ticketRecordId) return;
        if (result.interrupted) {
          if (!memberId) return;
          const t = await tracker.ticket(sc.ticketRecordId);
          const target = repoTargetFor(route, t.repo_id as string | null | undefined);
          const wt = target ? reportedWorktree(route, target, { ...t, issue_id: String(t[tracker.contract.columns.key] ?? '') }, sc.role) : null;
          let dirty: boolean | null = null;
          try { if (wt) dirty = gitStatus(wt.path).length > 0; } catch { /* unreadable: say so */ }
          await tracker.postEvent(sc.ticketRecordId, result.killed
            ? runKilledComment({ limitMinutes: result.killed.limitMinutes, branch: wt?.branch ?? null, dirty })
            : interruptedComment({
              branch: wt?.branch ?? null, dirty, reason: result.interrupted === 'daemon-exit' ? 'the crew daemon exited' : 'it exited without a result',
            }), memberId, 'interrupted');
        } else {
          await guardRunHandoff(route, ship, tracker, sc.role, sc.ticketRecordId, emit, sc.spawnedAt);
        }
      } finally {
        await settleRunEnd({
          tracker, shipName: ship.name, route, role: sc.role, memberId, ownTicketRecordId: sc.ticketRecordId,
          stateDir: ship.stateDir, emit,
        });
      }
    },
  });
}

/** Tells the ticket its run was stopped at the wall-clock limit; the worktree is left as it was. */
async function postRunKilled(
  route: Route, tracker: Tracker, ticketId: string | undefined | null, memberId: string | undefined,
  limitMinutes: number, emit: Emitter,
): Promise<void> {
  if (!ticketId || !memberId) return;
  try {
    const t = await tracker.ticket(ticketId);
    const target = repoTargetFor(route, t.repo_id as string | null | undefined);
    const wt = target ? reportedWorktree(route, target, { ...t, issue_id: String(t[tracker.contract.columns.key] ?? '') }) : null;
    let dirty: boolean | null = null;
    try { if (wt) dirty = gitStatus(wt.path).length > 0; } catch { /* unreadable: say so */ }
    await tracker.postEvent(ticketId, runKilledComment({ limitMinutes, branch: wt?.branch ?? null, dirty }), memberId, 'interrupted');
  } catch (e) {
    emit.warn(`could not post the wall-clock limit comment: ${(e as Error).message}`, { step: 'agent' });
  }
}

/**
 * CREW-3014: drops the candidates this ship must not start a run on right now. A ticket inside its
 * no-op back-off window is skipped; so is one whose repository declares `sandbox:` on a sandbox ship
 * with no image built yet, which would otherwise run in the bare crew layer with no toolchain. The
 * second raises the build's attention item unless a build failure already holds that key.
 */
async function skipUnrunnable(candidates: Ticket[], ctx: RoleAgentContext): Promise<Ticket[]> {
  const { route, ship, emit } = ctx;
  const backedOff: Ticket[] = [];
  const noImage = new Set<string>();
  const imageSkipped: Ticket[] = [];
  const state = ship.runner === 'sandbox' ? readSandboxState(ship.stateDir) : null;
  // CREW-3032: whether the repository declares `sandbox:` is read the way the run reads it (the mirror's
  // contract on a sandbox ship), once per repository.
  const declares = new Map<string, boolean>();
  const out: Ticket[] = [];
  for (const t of candidates) {
    if (noopBackedOff(ship.stateDir, t.id)) { backedOff.push(t); continue; }
    const target = repoTargetFor(route, t.repo_id);
    if (state && target) {
      if (!declares.has(target.name)) declares.set(target.name, Boolean((await repoContractFor(ship, route, target))?.sandbox));
      if (sandboxImageMissing(state, target.name, declares.get(target.name)!)) {
        noImage.add(target.name);
        imageSkipped.push(t);
        continue;
      }
    }
    out.push(t);
  }
  if (backedOff.length) emit.emit(`skipped ${backedOff.map(displayKey).join(', ')} — recent runs changed nothing, backing off`, { step: 'select' });
  if (imageSkipped.length) emit.emit(`skipped ${imageSkipped.map(displayKey).join(', ')} — the sandbox image for their repo is not built yet`, { step: 'select' });
  for (const repo of noImage) {
    if (openShipAttention(ctx.state).some((i) => i.key === sandboxFailedKey(repo))) continue;
    try { await raiseShipAttention({ state: ctx.state, emit, route, ship }, sandboxMissingItem(repo)); } catch { /* the emit line says it */ }
  }
  return out;
}

/**
 * What a ticket's branch has to show for a run: the origin branch's sha, and the local worktree
 * branch's tip when it has commits beyond the base. Equal before and after means nothing was
 * committed or pushed (a worktree merely cut from the base does not count).
 */
export function branchProgress(route: Route, t: Ticket): string {
  try {
    const target = repoTargetFor(route, t.repo_id as string | null | undefined);
    if (!target) return '';
    const origin = originBranchSha(target.dir, t, gitResolve) ?? '';
    const wt = reportedWorktree(route, target, t);
    let local = '';
    if (wt) {
      const o = route.repoOverrides[target.name];
      const base = resolveRepoConfig(loadRepoConfigTolerant(target.dir), { hooks: {}, labels: {}, branch: { ...route.branch, ...o?.branch }, worktrees: {} }, target.dir, rowSettingsFor(route, target.name)).branch.base;
      if (countCommits(wt.path, `origin/${base}..HEAD`) > 0) local = (gitResolve(wt.path, 'HEAD') ?? '').slice(0, 7);
    }
    return `${origin}|${local}`;
  } catch { return ''; }
}

/**
 * The run-end settlement of a dev or design run (CREW-3014), taken against the ticket as it was
 * when the run started. The daemon and `crew run` share it (CREW-4160), so a ticket a run
 * left unchanged backs off and bounces whichever of them started the run.
 */
export function noopSettlement(o: {
  tracker: Tracker; ship: Ship; route: Route; role: RoleName; ticketId: string; before: Ticket; runStart: string;
  memberId: string | undefined; tipBefore: string; parkReply?: string; state: State; emit: Emitter;
}): () => Promise<void> {
  const { tracker, ship, route, before, memberId } = o;
  const col = tracker.contract.columns;
  return async () => {
    await settleNoopRun({
      tracker, stateDir: ship.stateDir, role: o.role, ticketId: o.ticketId, before, tipBefore: o.tipBefore, tipAfter: branchProgress(route, before),
      runStart: o.runStart, memberId, parkReply: o.parkReply, operatorId: route.resolved?.operator, columns: { status: col.status, assignee: col.assignee },
      statuses: { building: tracker.contract.statuses.building, needsHuman: tracker.contract.statuses.needsHuman },
      repeats: ship.noopRunRepeats ?? DEFAULT_NOOP_REPEATS,
      restoreVerified: async (after) => {
        if (!memberId) return false;
        const target = repoTargetFor(route, before.repo_id as string | null | undefined);
        const tip = target ? originBranchSha(target.dir, before, gitResolve) : null;
        const hold = await tracker.claimAffinity();
        return restoreVerifiedIfUnchanged(tracker, after, tip, tracker.contract, memberId, hold ? { column: hold.column } : undefined);
      },
      raise: (item) => raiseShipAttention({ state: o.state, emit: o.emit, route, ship }, item),
      clear: (key) => clearShipAttention(o.state, key),
    });
  };
}

async function runRoleAgent(
  role: RoleName, decision: CycleDecision, ctx: RoleAgentContext, hooks?: RunHooks,
): Promise<void> {
  // The ticket lock this run takes at claim time lives until the run ends,
  // whichever way it ends (CREW-2821).
  const held: { release?: () => void } = {};
  try {
    await runRoleAgentLocked(role, decision, ctx, hooks, held);
  } finally {
    held.release?.();
    hooks?.ready(false);
  }
}

async function runRoleAgentLocked(
  role: RoleName, decision: CycleDecision, ctx: RoleAgentContext, hooks: RunHooks | undefined,
  held: { release?: () => void },
): Promise<void> {
  const { route, ship, emit } = ctx;
  const runId = randomBytes(3).toString('hex');
  // CREW-1603: the lane's own writes (claim, status, hand-off) and the key its
  // harness gets use the seat's agent key; a seat without one keeps working as
  // the ship, with the reason on the run log.
  const identity = await resolveSeatKey(route, role, ctx.getSessionStore);
  // CREW-2785: an unreadable key store is a refusal, not a quiet fall-back to the ship's identity.
  if (identity.kind === 'ship' && identity.storeError && SEAT_KEY_ROLES.includes(role)) {
    emit.warn(`${role} run refused: its agent key cannot be read (${identity.storeError})`, { step: 'agent', role });
    try {
      await raiseShipAttention({ state: ctx.state, emit, route, ship },
        seatKeyUnreadableItem(routeSlug(route.route), role, identity.storeError, new Date().toISOString(), route.route));
    } catch { /* the warn line above still says it */ }
    return;
  }
  if (SEAT_KEY_ROLES.includes(role)) {
    try { clearShipAttention(ctx.state, seatKeyUnreadableKey(routeSlug(route.route), role)); } catch { /* attention is a convenience */ }
  }
  if (identity.kind === 'ship' && SEAT_KEY_ROLES.includes(role)) {
    emit.warn(`${role} writes as the ship, not its own agent: ${identity.reason}`, { step: 'agent', role });
  } else if (identity.kind === 'agent') {
    emit.emit(`${role} writes as its own agent principal`, { step: 'agent', role });
  }
  const tracker = new Tracker(route, ship, { apiKey: identity.apiKey });
  const top = roleTopTicket(role, decision.selectionInput);
  let ticketHint = top?.issue_id;
  let ticketKey = top ? displayKey(top) : undefined;
  let ticketRepo = repoTargetFor(route, top?.repo_id)?.name;
  let ticketRepoId = top?.repo_id;
  let workingId = top?.id ?? null;
  let parkReply: string | undefined;

  if (role === 'dev' || role === 'design' || role === 'qa') {
    const seat = route.resolved?.seats[role];
    if (seat) {
      const candidates = rankedCandidates(role, decision.selectionInput);
      const parkReplies = parkReplyAt(role, decision.selectionInput);
      const contract = decision.selectionInput.contract ?? DEFAULT_CONTRACT;
      // A Repos row made after `crew connect` is not in the resolved map yet (CREW-2885).
      await refreshUnknownRepos({ route, stateDir: ship.stateDir, fetchRows: () => tracker.repoRowsForMap(), tickets: candidates });
      let runnable = await skipUnrunnable(candidates, ctx);
      // CREW-4875: QA is not offered a ticket whose review was requested and is still inside its wait.
      let reviewStates = new Map<string, ReviewState>();
      if (role === 'qa' && route.prReview) {
        reviewStates = await qaReviewStates({
          settings: route.prReview, contract, events: (type) => tracker.events(type), forges: ship.forges, stateDir: ship.stateDir,
          // CREW-5061: a head no hand-off asked a review for is asked for here, before QA takes it.
          catchUp: { writer: tracker, seatId: seat }, labelNames: (ids) => tracker.labelNames(ids),
          gated: async (t) => {
            const r = repoConfigFor(route, t);
            return !!r && reviewIsGated(route, tracker, r.cfg, r.target.forgeHost, t);
          },
          onError: (w) => emit.warn(`pull request reviews not looked up: ${w}`, { step: 'select', role }),
        }, runnable);
        // CREW-5044: a review that cannot be read is a fault of this ship, not an empty review.
        const attention = reviewAttention(route.route, reviewStates);
        for (const item of attention.raise) await raiseShipAttention({ state: ctx.state, emit, route, ship }, item);
        for (const key of attention.clear) clearShipAttention(ctx.state, key);
        const waiting = runnable.filter((t) => stillWaiting(reviewStates.get(t.id) ?? null));
        if (waiting.length) {
          emit.emit(`QA waits for the pull request review of ${namesOf(waiting.map((t) => t.id), candidates)} (up to ${route.prReview.waitMinutes} min)`, { step: 'select', role });
          runnable = runnable.filter((t) => !waiting.includes(t));
        }
      }
      const result = await resolveTopCandidate(
        tracker, runnable, seat, claimStatuses(role, contract).approved, claimStatuses(role, contract).building,
        (t) => dirForRepo(route, t.repo_id) !== null,
        withHoldCheck(await tracker.claimAffinity(), decision.selectionInput),
        (t) => {
          if (ctx.state.reclaimLeakedTicketLock(t.id, (id) => hasLiveRunFor(ship.stateDir, id))) {
            emit.emit(`took over a leaked ticket lock for ${displayKey(t)}: held by this daemon with no live run`, { step: 'select', role });
          }
          const got = ctx.state.acquireTicket(t.id);
          return got.ok ? got.release : null;
        },
      );
      held.release = result.releaseTicket;
      if (result.contended.length) {
        emit.emit(`claim contended for ${namesOf(result.contended, candidates)} — moved to the next candidate`, {
          step: 'select', role,
        });
      }
      if (result.unservable.length) {
        emit.emit(`skipped ${namesOf(result.unservable, candidates)} — no local checkout for their repo`, {
          step: 'select', role,
        });
      }
      await reportUnservable({ state: ctx.state, emit, route, ship }, result.unservable,
        (id) => repoLabelFor(route, candidates.find((c) => c.issue_id === id)),
        (id) => namesOf([id], candidates));
      if (result.held.length) {
        emit.emit(`skipped ${namesOf(result.held, candidates)} — held by another live ship`, { step: 'select', role: role });
      }
      await noteReaccepted(tracker, result, seat, ship.name);
      await noteTakeover(
        tracker, result, seat, decision.selectionInput.ships?.rows ?? [], ship.name,
        (t) => { const d = dirForRepo(route, t.repo_id); return d ? originBranchSha(d, t, gitResolve) : null; },
      );
      if (!result.ticket) {
        emit.emit(`${role} skipped this cycle — every candidate was already claimed elsewhere`);
        return;
      }
      // CREW-3037: the claim write is the arbiter, but re-read once before an agent is
      // started on it: a run on a ticket another ship holds is a full duplicate.
      if (role !== 'qa') {
        const lost = await claimStillHeld(tracker, result.ticket, claimStatuses(role, contract).building, await tracker.claimAffinity(), contract.statuses.needsHuman);
        if (lost) {
          emit.warn(`${role} run refused: ${lost}`, { step: 'select', role });
          return;
        }
      }
      if (result.claimed) {
        const idx = decision.tickets.findIndex((t) => t.id === result.ticket!.id);
        if (idx >= 0) decision.tickets[idx] = result.ticket;
        writeDigest({ route, ship, state: ctx.state, emit }, decision, role, ship.stateDir);
      }
      // CREW-3444: the Map behind the ticket's epic, for every building and QA seat.
      const mapBrief = await briefMapFor(tracker, result.ticket, route.resolved?.mapsModelId, contract)
        .catch(() => null);
      // CREW-4855: the pattern behind the ticket's epic, from its frozen snapshot.
      const patternBrief = await briefPatternFor(tracker, result.ticket, contract).catch(() => null);
      // CREW-4682: a building seat resuming a ticket that came back from review is told which feedback items it carries.
      const runTicket = result.ticket;
      const feedbackBrief = role !== 'qa' && runTicket.status === contract.statuses.building
        ? await openRoundFor(tracker, runTicket).then((r) => (r ? feedbackRoundBrief(runTicket, r) : null)).catch(() => null)
        : null;
      // CREW-5009: a ticket a person sent back from review to this seat carries its comments, beside the round's items.
      const sentBack = role !== 'qa' && runTicket.status === contract.statuses.building
        ? await tracker.events(SENT_BACK_EVENT)
          .then(async (ev) => {
            if (!ev.some((e) => e.record_id === runTicket.id)) return null;
            const [cm, statusChanges] = await Promise.all([tracker.commentsForTickets([runTicket.id]), tracker.statusChanges()]);
            const seatIds = Object.values(route.resolved?.seats ?? {}).filter((x): x is string => typeof x === 'string');
            return sentBackBrief(runTicket, ev, cm, seatIds, { building: contract.statuses.building, statusChanges });
          })
          .catch(() => null)
        : null;
      const rs = reviewStates.get(result.ticket.id) ?? null;
      const reviewBriefText = role === 'qa' && route.prReview && rs ? reviewBrief(rs, route.prReview.waitMinutes) : null;
      writeDigest({ route, ship, state: ctx.state, emit }, decision, role, ship.stateDir, runId, {
        ticket: result.ticket,
        reviewBrief: reviewBriefText,
        inFlight: (id) => ctx.state.ticketInFlight(id),
        mapBrief,
        patternBrief,
        feedbackBrief: [sentBack, feedbackBrief].filter(Boolean).join('\n\n') || null,
      });
      hooks?.ready(true);
      ticketHint = result.ticket.issue_id;
      ticketKey = displayKey(result.ticket);
      workingId = result.ticket.id;
      parkReply = parkReplies.get(result.ticket.id);

      const target = repoTargetFor(route, result.ticket.repo_id);
      ticketRepo = target?.name;
      ticketRepoId = result.ticket.repo_id;
      if (target && !skipsHostCheckout(ship) && !(await checkoutForRun(
        { state: ctx.state, emit, route, ship }, target,
        () => ensureRepoCheckout(target.dir, target.remote, { scheme: ship.cloneScheme, host: target.forgeHost }),
        () => emit.emit(`cloned ${target.name} into ${target.dir}`, { step: 'select', role }),
        displayKey(result.ticket),
      ))) return;
    } else {
      // No seat to claim as: the run goes on to launch an agent with no ticket.
      hooks?.ready(true);
    }
  }

  const ticketTarget = ship.runner === 'sandbox' ? reposOf(route).find((r) => r.name === ticketRepo) : undefined;
  const plan = planAgentRun({
    repoContract: ticketTarget ? await repoContractFor(ship, route, ticketTarget) : undefined,
    role, route, ship, stateDir: ship.stateDir, roster: rosterFor(decision, route, role),
    environment: await buildEnvironment(route, ship, ticketKey),
    apiKey: identity.apiKey, seatKind: identity.kind,
    cycle: emit.cycle, runId, ticket: ticketHint, repo: ticketRepo,
    styleGuide: await styleGuideForRun({
      route, stateDir: ship.stateDir, repoId: ticketRepoId,
      source: () => new Tracker(route, ship).styleGuideSource(), warn: (m) => emit.warn(m, { step: 'agent' }),
    }),
    ticketRecordId: workingId,
    ticketTag: decision.tickets.find((t) => t.id === workingId)?.issue_tag,
    ...personaPromptOptions(await fetchPersonaPrompt(route, role, { userAgent: ship.userAgent })),
    skillOverrides: await fetchSkillOverrides(route, { userAgent: ship.userAgent }),
    agentPersona: await fetchSeatPersona(route, role, { userAgent: ship.userAgent }),
    resolvedAgentId: await resolveAgentId(route, role, { userAgent: ship.userAgent }),
  });

  // CREW-2963: a 403 on the Crew or Ships patch by the seat's own key is the same stuck role as a refused
  // hand-off; a log warning nobody reads left a stale `engaged` for days.
  const raiseIfSeatForbidden = async (e: unknown, what: string): Promise<void> => {
    if (identity.kind !== 'agent' || !isForbiddenError(e)) return;
    const d = forbiddenDetail(e, route);
    try {
      await raiseShipAttention({ state: ctx.state, emit, route, ship },
        seatCannotWriteItem(role, `${what} refused${d.table ? ` on ${d.table}` : ''}${d.verb ? ` (no ${d.verb} access)` : ''}`));
    } catch { /* the warn line says it */ }
  };
  emit.enter('agent', role);
  emit.emit(`starting agent run for ${route.route}`);
  const memberId = route.resolved?.seats[role];
  if (memberId) {
    try {
      await tracker.setCrewStatus(memberId, 'working', workingId);
    } catch (e) {
      emit.warn(`could not set crew status: ${(e as Error).message}`, { step: 'agent' });
      await raiseIfSeatForbidden(e, 'status write');
    }
  }
  try {
    await tracker.beatEngaged(ship.name, route.route, workingId);
  } catch (e) {
    emit.warn(`could not beat ship engaged: ${(e as Error).message}`, { step: 'agent' });
    await raiseIfSeatForbidden(e, 'Ships heartbeat');
  }
  try {
    const runStart = new Date().toISOString();
    // Snapshot the dispatched ticket so the run's end can tell whether it
    // moved (status/assignee) even when the hand-off went through MCP tools
    // crew cannot see as tracker writes (CREW-2598).
    let hintMoved: (() => Promise<boolean>) | undefined;
    let settleNoop: (() => Promise<void>) | undefined;
    if (workingId) {
      try {
        const before = await tracker.ticket(workingId);
        await markCrewAssistedAtLaunch(tracker, route, role, workingId, before, (m) => emit.warn(m, { step: 'agent' }));
        const col = tracker.contract.columns;
        const tipBefore = branchProgress(route, before);
        if (role === 'dev' || role === 'design') {
          settleNoop = noopSettlement({ tracker, ship, route, role, ticketId: workingId, before, runStart, memberId, tipBefore, parkReply, state: ctx.state, emit });
        }
        hintMoved = async () => {
          const after = await tracker.ticket(workingId);
          return after[col.status] !== before[col.status] || after[col.assignee] !== before[col.assignee];
        };
      } catch { /* no snapshot, no read-back */ }
    }
    const result = await spawnAgent(plan, emit, hintMoved);
    if (result.killed) {
      // CREW-2786: stopped at its wall-clock limit — hand back the way an orphaned run is.
      await postRunKilled(route, tracker, workingId, memberId, result.killed.limitMinutes, emit);
      // ISSUE-4155: a park the stopped run never touched would be handed out again next cycle.
      if (parkReply && settleNoop) {
        try { await settleNoop(); } catch (e) { emit.warn(`could not settle a no-op run: ${(e as Error).message}`, { step: 'agent' }); }
      }
    } else {
      // The hand-off guard runs first: a limit hit after the run already moved the ticket must
      // still get its push check and replay, then the role pauses.
      await guardRunHandoff(route, ship, tracker, role, workingId, emit, runStart);
      if (plan.workspaceAuth && streamShowsAllowanceRefusal(plan.streamPath)) {
        throw new WorkspaceAllowanceExhausted('the inference endpoint refused the run: the workspace is past its AI allowance');
      }
      await settleSignOut(plan, tracker, ctx.state, workingId, emit, result.code);
      // CREW-3014: a clean run that moved nothing must not be started again at once.
      if (settleNoop) {
        try { await settleNoop(); } catch (e) { emit.warn(`could not settle a no-op run: ${(e as Error).message}`, { step: 'agent' }); }
      }
    }
  } finally {
    await settleRunEnd({
      tracker, shipName: ship.name, route, role, memberId, ownTicketRecordId: workingId,
      stateDir: ship.stateDir, emit,
    });
  }
}

/**
 * `settleSignOut` for a one-shot `crew run`, raising the item where the daemon's
 * own catch would (CREW-4040). Returns whether the run ended signed out.
 */
export async function settleCliSignOut(
  o: { state: State; emit: Emitter; route: Route; ship: Ship }, plan: AgentPlan, tracker: Tracker,
  role: RoleName, ticketId: string | null, code: number,
): Promise<boolean> {
  try {
    await settleSignOut(plan, tracker, o.state, ticketId, o.emit, code);
    return false;
  } catch (e) {
    if (!(e instanceof SignedOutError)) throw e;
    o.emit.warn(`${role} paused: ${e.message}`, { step: 'agent', role });
    await raiseSignOut(o, e.toolchain, e.hint, role);
    return true;
  }
}

/**
 * The "Your environment" section of a spawned agent's prompt.
 *
 * See this file's module doc for the one deliberate simplification versus
 * `cli.ts`'s `resolvedRepos`: no ship/area worktree-prefix network lookup.
 */
async function buildEnvironment(route: Route, ship: Ship, ticket?: string | null): Promise<string> {
  const tracker = new Tracker(route, ship);
  const contract = tracker.contract;
  const repos: EnvironmentRepo[] = reposOf(route).map((t) => {
    const id = repoIdForName(route, t.name);
    const o = route.repoOverrides[t.name];
    return {
      name: t.name,
      dir: t.dir,
      id,
      config: resolveRepoConfig(loadRepoConfigTolerant(t.dir), {
        hooks: { ...route.hooks, ...o?.hooks },
        labels: { ...route.labels, ...o?.labels },
        branch: { ...route.branch, ...o?.branch },
        worktrees: { nameOverride: o?.worktreeName },
      }, t.dir, rowSettingsFor(route, t.name)),
    };
  });
  // The authorship probe is best-effort guidance for the brief: a failed read
  // leaves the filing block without authorship lines, never a failed cycle.
  const authorship = await tracker.authorshipProbe().catch(() => null);
  const attachments = await tracker.attachmentsProbe().catch(() => null);
  return renderEnvironment({ route, userAgent: ship.userAgent, repos: await withRepoMaps(repos, ship.mapTokenBudget, ship.shell), contract, sourceTicket: ticket, authorship, attachments, shipName: ship.name, ...sandboxEnv(ship) });
}

/**
 * CREW-2958: a run whose stream ends at the harness's own sign-out error did no work. Release the
 * ticket hold this ship stamped (its status and assignee stay as they were, so the next run can
 * claim it), then throw so a `toolchain_signed_out:<toolchain>` item is raised. A run
 * that produced a real turn clears the item for its toolchain instead.
 */
export async function settleSignOut(
  plan: AgentPlan, tracker: Tracker, state: State, ticketId: string | null, emit: Emitter, code: number | null = null,
): Promise<void> {
  const toolchain = plan.toolchain;
  if (!toolchain) return;
  if (!streamShowsSignedOut(plan.streamPath, plan.harness, code)) {
    if (streamShowsRealTurn(plan.streamPath, plan.harness)) clearShipAttention(state, signedOutKey(toolchain));
    return;
  }
  if (ticketId) {
    try {
      const affinity = await tracker.claimAffinity();
      const current = await tracker.ticket(ticketId);
      if (affinity && current[affinity.column] === affinity.shipId) {
        await tracker.updateTicket(ticketId, { [affinity.column]: null }, current.updated_at);
      }
    } catch (e) {
      emit.warn(`could not release the ticket hold after a sign-out: ${(e as Error).message}`, { step: 'agent' });
    }
  }
  throw new SignedOutError(toolchain, plan.loginHint ?? 'sign the toolchain in again on this machine');
}
