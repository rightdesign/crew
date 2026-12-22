/**
 * Performing a release.
 *
 * `release.ts` decides; this does. Every step reports what it would do before
 * doing it, and `dryRun` stops short of every mutation — so the printed plan
 * and the real run are the same code path rather than two descriptions that
 * can drift.
 *
 * Single-repo. The multi-repo DAG (ISSUE-331) is a follow-up.
 */

import { hookMissingItem, releaseMergeFailedItem, deployGuardedItem, ciRunFailedItem } from './ship-attention.ts';
import { isPushRefusal, pushAuthKey } from './push-auth.ts';
import { baseAttention, baseStaleKey, baseUnsafeKey, type ShipAttentionItem } from './ship-attention.ts';
import { describeCiFailure, type CiProvider, type CiQuery, type CiRunFailure } from './ci-provider.ts';
import { readFileSync, writeFileSync, existsSync, copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { existsAt, readTextAt, remoteOf, writeTextAt } from './remote-dir.ts';
import { tmpdir, hostname } from 'node:os';
import {
  BRANCH_TIP_TRAILER, createReleaseTag, detectClosure, fileAtRef, git, gitOk, GitError, headSha,
  isAncestor, latestReleaseTag, pushBranch, pushTag, refreshBaseBranch, describeUnsafeBase, recoverStrandedReleaseCheckouts, sweepStaleReleaseRoots, remoteBranchExists, remoteConfigured, fetchRemote, resolve, tagCommit, tagExists,
  type ClosureCheck,
} from './git.ts';
import type { BlockerInfo } from './blocked.ts';
import {
  decideRelease, checkGuards, subjectsSince, isReleaseCommitLine, insertChangelogSection, renderChangelogSection, renderTag,
  type MergeCandidate, type ReleaseBlock, type ReleaseDecision, type HeldTicket, describeHeld,
} from './release.ts';
import type { EffectiveRepoConfig } from './repo-config.ts';
import { branchPaths, planRightOfWay, type RightOfWayCandidate, type RightOfWayPlan } from './right-of-way.ts';
import { hookLabel, versionFileProblem, DEFAULT_ISOLATE_MAX_CANDIDATES, DEFAULT_RIGHT_OF_WAY_MINUTES, REPO_CONFIG_FILENAMES } from './repo-config.ts';
import {
  failingPaths, culpritByFiles, filesNamed, failureExcerpt, saveGateOutput, failingBlocks, reportedFailingFiles, type BuildCulprit,
} from './build-failure.ts';
import { locateBranchForTicket, materializeBranchForTicket } from './ticket-branch.ts';
import { movedPastVerified } from './verified-tip.ts';
import { runScript, resolveShell } from './shell.ts';
import type { Emitter } from './events.ts';
import { displayKey, referenceKeys, type RunnerEvent, type Ticket } from './tracker.ts';
import { planStamp } from './stamp.ts';
import { pushedBranchForTicket } from './ticket-branch.ts';
import {
  reviewApplies, reviewProblems, runReview, type ReviewColumns, type ReviewItem, type ReviewOutcome, type ReviewRequeue,
} from './review.ts';
import { GATE_RED_AFTER, lastLines, type GateRed } from './gate-red.ts';
import { failureSummary, type GateComposition } from './test-evidence.ts';
import type { Contract } from './contract.ts';
import { withFix } from './cli-output.ts';
import { gateFailureHeadlines } from './notify.ts';

export interface ReleaseRunOptions {
  /** Collects gate flakes across a release's recursive passes (CREW-3220); set by `mergeAndRelease`. */
  flakeLog?: GateFlake[];
  /**
   * Remembers a failed deploy and counts consecutive refusals, for THIS
   * route — `State#release(name)`. Scoped, because a ship releases each
   * board's repo independently and one repo's broken deploy must not suppress
   * another's release.
   */
  state?: {
    deployFailedSha(): string | null;
    noteDeployFailed(sha: string): void;
    clearDeployFailed(): void;
    blockedCount(): number;
    noteBlocked(): number;
    clearBlocked(): void;
    // Optional so a caller that only cares about deploy/blocked bookkeeping
    // (and the tests that stub it) need not supply the gate-red counters.
    noteTestGateFailed?(sha: string, onBase?: boolean): number;
    /** Consecutive unisolated failures of the capped batch `signature` (CREW-4215). */
    cappedFailures?(signature: string): number;
    noteCappedFailed?(signature: string): void;
    clearCappedFailed?(): void;
    clearTestGateFailed?(): void;
    testGateReported?(sha: string): boolean;
    noteTestGateReported?(sha: string): void;
    // The held-by-blockers signature last reported (CREW-1506), so a held
    // ticket is said once per change of blocker state, not every cycle.
    heldReported?(): string | null;
    noteHeldReported?(signature: string): void;
    clearHeldReported?(): void;
  };
  /**
   * Ship-level attention (CREW-1373): a hook that exits 127 had a command
   * missing from the scheduler PATH, which is the operator's to fix and
   * otherwise visible only in a scheduler log; a later clean run closes it.
   * Optional so a caller with no ship state (most of this file's tests) skips it.
   */
  attention?: {
    raise(item: ShipAttentionItem): Promise<unknown> | void;
    clear(key: string): void;
    /** Drops every item of a kind whose key starts with `keyPrefix`; absent in callers that only raise and clear by key. */
    clearKind?(kind: ShipAttentionItem['kind'], keyPrefix: string): void;
  };
  /**
   * The provider behind `release.ci.provider` and where the repository lives
   * on its forge (CREW-3470). Supplied only for a `ci_*` release whose provider
   * the crew can query; absent means the release waits on `hooks.released`
   * alone, exactly as before.
   */
  ci?: { provider: CiProvider; host: string; remote: string };
  /**
   * `ci_auto`/`ci_manual` only (CREW-2820): called once the squash merges are
   * on `<remote>/<base>` (or would be, in a dry run), before the wait for CI
   * to confirm the release. The caller records `commit_sha`/`merged_at` then.
   * Failures here must not reach the release; the caller swallows them.
   */
  /**
   * CREW-3870: asked before the steps that cannot be undone (the base push and
   * the deploy). False means another ship has taken the board lock, so this
   * release stops without publishing anything more.
   */
  stillHoldsLock?: () => Promise<boolean>;
  onBasePushed?: (merged: MergeCandidate[]) => Promise<void>;
  /**
   * `release.mode: pipeline` (CREW-2290): set when the pipeline run for the
   * newest release is still going or cannot be read. The release then merges
   * and pushes nothing, so tickets verified meanwhile join the next release.
   * `crew merge` (which pushes nothing) is not held back.
   */
  pipelineInFlight?: { why: string; url?: string };
  /**
   * Called just before a verified branch is squash-merged (never in a dry run),
   * so the caller can assign the ticket to the release seat while the release
   * holds it (CREW-3811). Failures are warned and never stop the merge.
   */
  onClaim?: (ticket: Ticket) => Promise<void>;
  /** Undoes `onClaim` when the branch did not merge (a conflict or an error), so the claim never outlives the attempt. */
  onUnclaim?: (ticket: Ticket) => Promise<void>;
  cwd: string;
  repo: EffectiveRepoConfig;
  /**
   * Re-resolves the repository's effective config from a checkout (CREW-2925).
   * Called after the squash merges when they changed `.crew.yaml`, so the
   * release runs under the contract the merge produced rather than the one
   * the base carried before it. Absent: the config read at the start stands.
   */
  reloadRepo?: (dir: string) => EffectiveRepoConfig | null;
  /**
   * Set when the base's repo contract was refused (CREW-2928): `repo` is then
   * the route's defaults only. The merge must replace the file with one that
   * loads, or the release is refused with this message.
   */
  contractRefusal?: string;
  contract: Contract;
  tickets: Ticket[];
  /** Status of every blocker `tickets` name; a verified ticket one still gates is held, not merged (CREW-1506). */
  blockerInfo?: BlockerInfo;
  /**
   * Which of the optional review columns (`verified_sha`, `pr_ref`) the Issues
   * table carries. Unset reads as neither: no re-verification, no PR reference
   * recorded — the push and the move to `reviewing` still happen.
   */
  reviewColumns?: ReviewColumns;
  /**
   * CREW-4980: ids of tickets that go through the pull request hand-off whatever
   * the repo's release mode: a ticket in a `hybrid` project, in a repo whose origin
   * is on GitHub, when the contract has a `reviewing` status. At `verified` these are
   * pushed, get a PR and move to `reviewing` instead of being squash-merged; a person
   * merges on the forge. Absent or empty: nothing changes.
   */
  hybridReviewIds?: Set<string>;
  /** CREW-5040: the review gate's tickets and `prReview.draft`, for the `CREW_DRAFT` their `hooks.pr` gets. */
  gatedDraft?: { ids: ReadonlySet<string>; draft: boolean };
  /**
   * CREW-5005: ticket ids another living ship built. This ship neither pushes
   * them for review nor opens their pull request; it still records a merge.
   */
  builtElsewhereIds?: Set<string>;
  /** The repo's forge host and `owner/repo` (CREW-3255), to build `pr_url` from a printed pull request number. */
  forge?: { host?: string; remote?: string };
  /**
   * What QA verified, by ticket id (CREW-1637): a verified ticket whose branch
   * carries work beyond its sha is left out of the release and returned in
   * `ReleaseOutcome.movedPast`. A ticket absent from the map is not checked.
   */
  verifiedShas?: ReadonlyMap<string, string>;
  /**
   * The `conflict_handed_back` and `conflict_escalated` events (CREW-3386): a
   * verified branch touching the paths of an open hand-back waits its turn.
   * Absent reads as none, so nothing is deferred.
   */
  rightOfWayEvents?: RunnerEvent[];
  /**
   * The repo's last release failed its gate and no culprit was isolated
   * (CREW-3872): this release takes at most `release.isolateFailures.maxCandidates`
   * branches. Read from the board by the caller so every ship agrees.
   */
  batchCapped?: boolean;
  /** Filled in by `runRelease`: branches this release left out because the batch was shrunk or capped. */
  batch?: BatchDeferral;
  /** Filled in by `runRelease`: whether the setup hook ran and passed (CREW-4447). */
  setupLog?: { passed: boolean };
  /** Internal (CREW-4980): where the hybrid pull request hand-off leaves its findings. */
  hybrid?: HybridReviewSink;
  /** Clock for the right of way's time limit; tests set it. */
  now?: () => number;
  emit: Emitter;
  /**
   * `route/repo`, prefixed onto a message that would otherwise read the same
   * whether this ship has one repo or a dozen — `emit`'s own `route` field
   * (on the underlying JSONL event) never told you WHICH of a route's
   * several repos a refusal was about, only which route. Optional: a caller
   * exercising this against a scratch repo with no real route/repo identity
   * (most of this file's own tests) has nothing meaningful to put here.
   */
  scope?: string;
  /** The repository's name on the ship, which keys its `base_stale` item (CREW-4386); absent raises none. */
  repoName?: string;
  dryRun: boolean;
  /** Skip the test gate — a hotfix that cannot wait on a red suite. */
  skipTests?: boolean;
  /**
   * Merge what QA verified and stop. No version, no build, no deploy, no tag.
   * `crew merge` — for getting verified work onto the integration branch
   * without waiting for a cycle, or shipping it.
   */
  mergeOnly?: boolean;
  /**
   * Release even when nothing new merged this cycle. `crew deploy` — for a
   * commit a previous deploy failed on, where the work IS unreleased but the
   * merge phase has nothing left to do.
   */
  force?: boolean;
  /**
   * Set only for `crew deploy`'s own fan-out, never for `crew merge`,
   * `crew release`, or the inline release at the tail of `crew run` (even
   * with `--force`, which also sets `force` above but is a different act).
   * A repo on `release.mode: integrate` with no `hooks.deploy` has nothing
   * that `crew deploy` could ship — the test gate protects a deploy that
   * isn't happening — so this skips just that hook, just for this command.
   * Routine merge-time test gating for the same repo is untouched: it still
   * runs on `crew merge`/`crew release`/`crew run`, which is the whole
   * point of the gate.
   */
  isDeployCommand?: boolean;
  shell?: string;
}

/**
 * CI runs for a release that the provider reported failed (CREW-3470).
 * `blocking` is true when the release was not live when the wait ended, so the
 * failed run is the reason it did not ship; false when the version went live
 * anyway and some other run (the base-branch push's, say) is what is broken.
 */
export interface CiReport {
  failures: CiRunFailure[];
  blocking: boolean;
  /** The release commit the runs belong to. */
  sha: string;
  tag?: string;
}

export interface ReleaseOutcome {
  /**
   * Rebuilds the primary checkout after a release fast-forwarded it (CREW-3864). Present only when
   * `release.rebuildPrimary` is on. The caller runs it once the tickets are stamped and the release
   * lock is released; it never throws and a failure is a warning.
   */
  primaryRebuild?: () => Promise<void>;
  /** Failed CI runs seen while waiting for this release to go live. */
  ci?: CiReport;
  /** The runs were all green (and at least one existed) when the wait ended. */
  ciGreen?: boolean;
  merged: MergeCandidate[];
  version?: string;
  tag?: string;
  deployed: boolean;
  confirmed?: boolean;
  /**
   * `release.mode: integrate` — merged, versioned and tagged, with nothing to
   * deploy. Separate from `deployed` because saying a thing deployed when
   * there was no deploy is the lie this mode exists to avoid; the tickets
   * still have to be stamped, and this is what says so.
   */
  integrated?: boolean;
  /**
   * Everything merged this cycle was already present on the base branch, and
   * nothing else was unreleased. Nothing shipped because nothing needed to —
   * but the tickets are live and must still be stamped.
   */
  alreadyLive?: boolean;
  /**
   * Set when a cycle that had nothing new to release re-confirmed the LAST
   * release for tickets still `verified` (see `reconfirmLastRelease`): the
   * base of the range `planStamp` should read, since `decision.lastReleased`
   * is HEAD itself and so names nothing.
   */
  stampFrom?: string | null;
  /** Why nothing happened, when nothing did. */
  stopped?: string;
  /** Set where the stop is the ship's by construction, in words for a `release_stopped` item (CREW-4037). */
  shipStop?: string;
  /** CREW-5015: the attention item behind `shipStop`, when it is one. */
  causedBy?: string;
  /**
   * Verified branches that would not merge. Empty on almost every cycle.
   *
   * The release does not act on these — it has already shipped everything
   * else by the time they are known, and resolving a merge is not a thing to
   * do while holding the release lock. The caller turns them into work on the
   * board instead.
   */
  conflicts?: ConflictFailure[];
  /**
   * Verified tickets with no branch here AND no commit on the base naming
   * their key — `planMerge`'s `never-built` skip reason. Empty on almost
   * every cycle.
   *
   * Not acted on here for the same reason `conflicts` isn't: the release has
   * already shipped everything else, and this is a call for a person, not
   * something to decide while holding the release lock. The caller turns
   * this into work on the board — see stranded-verified.ts.
   */
  unbuildable?: MergeCandidate[];
  /**
   * Set when the test gate failed on a head it has now failed on repeatedly
   * (CREW-1368). The caller turns it into a note on the tickets the red head
   * is holding back — see gate-red.ts.
   */
  gateRed?: GateRed;
  /**
   * Set when the setup, build or deploy hook failed: which hook, and the last
   * lines of its output. `describeRelease` puts it in the alert so a reader
   * on another machine can see which command failed without this ship's log.
   */
  hookFailure?: { hook: string; label: string; tail: string };
  /** On a failed test gate: what it ran on (base, candidate head, merged branches), for the alert. */
  composition?: GateComposition;
  /** Why culprit isolation named nobody, when the gate failed and it ran (CREW-2777). */
  isolation?: string;
  /**
   * Merged branches a failed build/test was pinned on and left out of this
   * release (CREW-1581). The caller hands each back to the dev lane; the rest
   * of the release carries on without them, so this is set on a release that
   * may well have shipped.
   */
  buildCulprits?: BuildCulprit[];
  /**
   * Gate hooks that failed once and passed on an immediate rerun of the same
   * composition (CREW-3220): a flake, not a branch's fault. The release went
   * on; the caller records each on a ticket.
   */
  flakes?: GateFlake[];
  decision: ReleaseDecision;
  /**
   * Verified tickets left out of this release because their branch moved past
   * the commit QA verified (CREW-1637). The caller returns each to the
   * hand-off status; set on any outcome, shipped or not.
   */
  movedPast?: ReviewRequeue[];
  /**
   * Verified tickets left out because of this ship's local ref (a branch the
   * remote does not agree with), not because of the ticket (CREW-2528). The
   * caller says so on the ticket instead of leaving it to the event log.
   */
  localRefSkips?: LocalRefSkip[];
  /** Verified branches left out of this cycle for a hand-back's right of way (CREW-3386). */
  rightOfWay?: RightOfWayPlan;
  /** Verified branches left for a later cycle because the batch was shrunk after a failed gate or capped after one (CREW-3872). */
  batchDeferral?: BatchDeferral;
  /**
   * The gate failed and no branch was isolated, so the next release takes a capped batch
   * until one ships (CREW-3872). Set only on a release that merged something.
   */
  unisolatedFailure?: boolean;
  /**
   * The gate also fails on the base with no branch merged (CREW-4215): the failure is no evidence
   * against the batch, so it writes no cap and lifts one already in force.
   */
  baseRed?: boolean;
  /**
   * The named gate failed on the base and the bounded search found no branch that fixes it
   * (CREW-4447): as likely this machine as the base, so the ship may step back from the lock.
   */
  unfixedGate?: 'test' | 'build';
  /** The setup hook ran and passed (CREW-4447). */
  setupPassed?: boolean;
  /**
   * Consecutive cycles `decision.block` has refused this release, from
   * `state.release(route).noteBlocked()`. Only set when a block just
   * happened — `describeRelease` uses it to escalate a persisting block
   * (ISSUE-174 made it loud in the log; this is what makes it loud beyond
   * the log too, once it has had more than one cycle to resolve itself).
   */
  blockedCycles?: number;
  /**
   * `decision.block.kind`, alongside `blockedCycles` — a stable (no file
   * names) category `describeRelease` can put in a dedupable headline.
   */
  blockKind?: ReleaseBlock['kind'];
  /**
   * `release.mode: external` only: whether each verified ticket's branch has
   * landed on the other side of the handoff, per `hooks.merged` (or the
   * heuristic fallback), and — when the repo also defines `hooks.released` —
   * whether that merge has actually shipped. The crew does not act on this
   * itself — it does not merge, version, tag or deploy an external repo,
   * that authority belongs to whatever released it — but the caller needs
   * `state`/`mergedAt` to write the same `commit_sha`/`merged_at` fields the
   * automated-merge path stamps (ISSUE-218), and `confirmed`/`version` to
   * additionally close the ticket out to `deployed` once a real release has
   * carried it (ISSUE-811), so an external ticket's record means the same
   * thing regardless of which path closed it.
   */
  externalClosures?: ExternalClosure[];
  /**
   * `release.mode: external` with a `statuses.reviewing` contract: tickets
   * whose branch was pushed for review this cycle, and tickets whose branch
   * moved past what QA verified. The caller writes both to the tracker
   * (`applyReview`) — the git side has already happened.
   */
  review?: ReviewOutcome;
}

/**
 * One verified ticket's external-mode status: whether its branch landed
 * (`closure`), and — only once `hooks.released` has been polled — whether a
 * real release has carried that landing (`confirmed`) and, if the repo
 * versions, what version that was (`version`).
 */
export interface ExternalClosure {
  ticket: Ticket;
  closure: ClosureCheck;
  confirmed?: boolean;
  version?: string;
}

/**
 * One repo's outcome from a release phase, for the fan-out summary the CLI
 * prints once every repo on a route has run.
 *
 * `crew deploy <route>` (and `merge`/`release`) run every repo of a route
 * one after another, each through its own independent test/build/deploy
 * gate. Streamed together with no per-repo roll-up, a run where one repo's
 * tests genuinely failed (correctly skipping its deploy) and another's
 * passed and shipped read as "test failures didn't block the deploy" — they
 * did, for the repo that failed; the other repo was never gated by it. This
 * is that roll-up (ISSUE-583).
 */
export interface RepoReleaseSummary {
  scope: string;
  tests: 'pass' | 'fail' | 'skipped';
  outcome:
    | 'deployed' | 'merged' | 'integrated' | 'nothing'
    | 'build-failed' | 'deploy-failed' | 'tag-push-failed' | 'skipped' | 'error';
  detail: string;
}

/** A summary row plus the route it belongs to — what the roll-up labels its events by. */
export type RoutedReleaseSummary = RepoReleaseSummary & { route: string };

/**
 * One line per repo, emitted once every repo a fan-out touched has run.
 *
 * Only when there is more than one: a single-repo release already has its
 * own outcome in the log immediately above with nothing to disambiguate it
 * from. The ambiguity this exists to remove — a mixed pass/fail run reading
 * as "tests didn't block the deploy" — only arises once a route or `--fleet`
 * run spans more than one repo (ISSUE-583).
 *
 * One block per route, each through `emit.forRoute(...)` (CREW-994): a
 * fleet-wide run's top-level Emitter is stamped with just `routes[0]`, so
 * emitting the roll-up through it labelled every row with whichever route
 * came first in crew.yaml, even when none of the rows were about it — the
 * one release call site CREW-979 missed.
 */
export function emitReleaseSummary(emit: Emitter, summaries: RoutedReleaseSummary[]): void {
  if (summaries.length <= 1) return;
  const routes = [...new Set(summaries.map((s) => s.route))];
  for (const route of routes) {
    const rows = summaries.filter((s) => s.route === route);
    const remit = emit.forRoute(route);
    remit.enter('release');
    // CREW-3285: at a terminal the roll-up is one line per repo that had something
    // to release (or failed) and one closing count; the full table is `--verbose`.
    remit.note(`release summary — ${rows.length} repo(s):`);
    for (const s of rows) {
      const testLabel = s.tests === 'pass' ? 'tests passed' : s.tests === 'fail' ? 'tests FAILED' : 'tests skipped';
      const failed = s.outcome === 'error' || s.tests === 'fail';
      const line = `  ${s.scope}: ${testLabel}, ${s.outcome} — ${s.detail}`;
      if (s.outcome === 'nothing' && !failed) remit.note(line);
      else remit.emit(line, { level: failed ? 'warn' : 'info' });
    }
    const idle = rows.filter((s) => s.outcome === 'nothing' && s.tests !== 'fail').length;
    if (idle > 0) remit.echo(`${idle} of ${rows.length} repo(s) had nothing to release`);
  }
}

/**
 * Turns a completed `runRelease` outcome into one summary row.
 *
 * `hadTestHook` is whether the test gate actually ran for this repo at all
 * (a test hook configured and `--skip-tests` not passed) — several of
 * `outcome.stopped`'s reasons return before the test gate runs, so
 * "no test hook" and "returned before testing" both read as `'skipped'`
 * rather than a false `'pass'`.
 */
export function summarizeOutcome(o: ReleaseOutcome, scope: string, hadTestHook: boolean): RepoReleaseSummary {
  const tests: 'pass' | 'fail' | 'skipped' =
    o.stopped === 'tests failed' ? 'fail' : hadTestHook ? 'pass' : 'skipped';
  switch (o.stopped) {
    case 'tests failed':
      return { scope, tests, outcome: 'nothing', detail: 'test gate failed — not deployed' };
    case 'nothing to release':
    case 'nothing merged and no release marker':
    case 'already contained in the base branch':
      // Tests never ran on any of these paths — they return before the test
      // gate because there is genuinely nothing to test yet.
      return { scope, tests: 'skipped', outcome: 'nothing', detail: o.stopped };
    case 'setup failed':
      return { scope, tests: 'skipped', outcome: 'nothing', detail: 'setup failed — not tested or deployed' };
    case 'build failed':
      return { scope, tests, outcome: 'build-failed', detail: 'build failed — not deployed' };
    case 'deploy failed':
      return { scope, tests, outcome: 'deploy-failed', detail: 'deploy failed' };
    case 'tag push failed':
      return { scope, tests, outcome: 'tag-push-failed', detail: 'tag push failed' };
  }
  if (o.deployed) return { scope, tests, outcome: 'deployed', detail: `deployed${o.version ? ` ${o.version}` : ''}` };
  if (o.integrated) {
    return { scope, tests, outcome: 'integrated', detail: `merged${o.version ? ` ${o.version}` : ''}, nothing to deploy` };
  }
  return {
    scope, tests, outcome: 'merged',
    detail: `${o.merged.length} merged${o.version ? `, ${o.version}` : ''}${o.tag ? `, tagged ${o.tag}` : ''}`,
  };
}

/** How many trailing lines of a failed hook's output go into the alert. */
const HOOK_FAILURE_TAIL_LINES = 15;

function hookFailure(o: ReleaseRunOptions, name: 'setup' | 'build' | 'deploy', output: string): NonNullable<ReleaseOutcome['hookFailure']> {
  return { hook: name, label: hookLabel(o.repo, name), tail: lastLines(output, HOOK_FAILURE_TAIL_LINES) };
}

/**
 * Whether a failed build/deploy hook's output looks like a bundler unable to
 * resolve an already-declared dependency, rather than a real code problem —
 * ISSUE-703: a release's `deploy` hook (`scripts/deploy-all.sh`, which builds
 * `apps/frontend` a second time, independently of `hooks.build`'s own build a
 * few seconds earlier in the same run) failed with `[vite]: Rolldown failed
 * to resolve import "react-router-dom"`, a package that was confirmed present
 * in both `package.json` and `node_modules` on that exact commit — a fresh
 * local rebuild with no code changes succeeded immediately. That signature
 * (bundler resolve failure, not a type/syntax error) means the checkout's
 * `node_modules` was transiently inconsistent at the moment this build read
 * it, not that the import is actually wrong — one retry a few seconds later
 * reads a settled `node_modules` and should succeed, same reasoning as
 * the generic rerun of a failed gate (`rerunOnce`).
 */
function looksLikeTransientResolveFailure(output: string): boolean {
  const resolveFailure = /Rolldown failed to resolve import|Could not resolve|\[vite\]: Failed to resolve import/i;
  const realBuildError = /(TS\d{4}:|SyntaxError|error TS|Cannot find module '\.)/;
  return resolveFailure.test(output) && !realBuildError.test(output);
}

/**
 * Exit code a `test`/`build` hook returns to say "failed, and a rerun on the same
 * tree will fail the same way" (CREW-3869): a static check such as compilation,
 * type checking or lint. The gate skips `rerunOnce` and goes straight to
 * isolation. Only the first run of the gate reads it; elsewhere it is just a
 * failure. Documented in docs/REPO_SPEC.md.
 */
export const HOOK_NO_RETRY_EXIT_CODE = 86;

/** A gate hook that failed once and passed on the immediate rerun (CREW-3220). */
export interface GateFlake {
  hook: 'test' | 'build';
  label: string;
  /** The failing blocks of the first run's output (`failingBlocks`). */
  tail: string;
  /** Files the test runner reports as failing, else those the output names. */
  files: string[];
}

/**
 * Rerun a failed `test`/`build` hook once on the same composition before any
 * branch is blamed (CREW-3220). One failing sample is not evidence: a flaky
 * test that fails in the merged run and passes in the base run satisfies the
 * isolation rule exactly (TABL-3216, 2026-11-10: two unrelated flakes handed a
 * backend-only branch back twice). A pass on the rerun is logged as a flake in
 * `o.flakeLog` and the release proceeds; a second failure is returned
 * and isolation runs on it as before.
 */
async function rerunOnce(
  o: ReleaseRunOptions, name: 'test' | 'build', first: NonNullable<Awaited<ReturnType<typeof hook>>>,
): Promise<NonNullable<Awaited<ReturnType<typeof hook>>>> {
  if (first.code === HOOK_NO_RETRY_EXIT_CODE) {
    o.emit.warn(`${name} gate reported a failure that a rerun cannot fix (exit ${HOOK_NO_RETRY_EXIT_CODE}) — not rerunning`);
    return first;
  }
  o.emit.warn(`${name} gate failed — rerunning once on the same composition before blaming a branch`);
  const again = await hook(o, name);
  if (!again || again.code !== 0) return again ?? first;
  o.emit.warn(`${name} gate passed on the rerun — treating the first failure as a flake and going on`);
  (o.flakeLog ??= []).push({
    hook: name, label: hookLabel(o.repo, name),
    tail: failingBlocks(first.output, o.cwd, HOOK_FAILURE_TAIL_LINES), files: reportedFailingFiles(first.output, o.cwd),
  });
  return again;
}

const hook = async (o: ReleaseRunOptions, name: 'setup' | 'test' | 'build' | 'deploy' | 'bump' | 'released' | 'pr',
                    env: Record<string, string> = {}) => {
  const script = o.repo.hooks[name];
  if (!script) return null;
  const lines: string[] = [];
  const result = await runScript(script, {
    cwd: o.cwd,
    env,
    shell: resolveShell(o.repo.shell ?? o.shell),
    onLine: (l) => { if (l.trim()) { lines.push(l.trim()); o.emit.note(l.trim(), { data: { hook: name } }); } },
  });
  // CREW-3285: hook output is routine unless the hook failed, then it is the point.
  if (result.code !== 0) o.emit.replay(lastLines(lines.join('\n'), HOOK_FAILURE_TAIL_LINES).split('\n'));
  if (o.attention && !o.dryRun) {
    const key = `hook_missing:${o.scope ?? 'release'}/${name}`;
    if (result.code === 127) {
      const command = /([\w.+-]+): (?:command )?not found/.exec(result.output)?.[1];
      await o.attention.raise(hookMissingItem({
        key, hook: name, command, repo: o.repoName,
        message: `${o.scope ?? 'release'}: the ${name} hook exited 127 — a command it runs is not on the scheduler PATH ` +
          `(${lastLines(result.output, 1).trim() || 'command not found'})`,
      }));
    } else if (result.code === 0) {
      o.attention.clear(key);
    }
  }
  return result;
};

/**
 * `release.mode: external`'s only remaining interest: has each verified
 * ticket's branch landed on the other side of the handoff? `hooks.merged` is
 * repo-config's own validation guarantees exist whenever `external` is
 * declared (repo-config.ts), so it is always defined here — the heuristic
 * fallback inside `detectClosure` is for callers with no hook, not this one.
 *
 * A ticket with no branch here (`c.branch === null`) is skipped: it is either
 * already accounted for (`already-merged`) or has never been built
 * (`never-built`), and stranded-verified.ts is what handles that, the same as
 * every other release mode — closure detection needs a branch name to ask
 * the hook about.
 */
async function detectExternalClosures(
  o: ReleaseRunOptions, candidates: Pick<MergeCandidate, 'ticket' | 'branch'>[],
): Promise<ExternalClosure[]> {
  const script = o.repo.hooks.merged;
  const mergedHook = script
    ? async (env: Record<string, string>) => (await runScript(script, {
        cwd: o.cwd,
        env,
        shell: resolveShell(o.repo.shell ?? o.shell),
        onLine: (l) => { if (l.trim()) o.emit.note(l.trim(), { data: { hook: 'merged' } }); },
      })).code
    : undefined;

  const out: ExternalClosure[] = [];
  for (const c of candidates) {
    if (!c.branch) continue;
    const prRef = (c.ticket as Record<string, unknown>)[o.contract.columns.prRef];
    const closure = await detectClosure({
      cwd: o.cwd, key: c.ticket.issue_id, name: displayKey(c.ticket), aliases: referenceKeys(c.ticket).slice(1),
      // The name the remote knows it by — `branch.push`, which is not the
      // local branch's when the repo sets one.
      pushedBranch: pushedBranchForTicket(o.repo, c.ticket),
      pr: typeof prRef === 'string' && prRef.trim() ? prRef.trim() : undefined,
      remote: o.repo.branch.remote, base: o.repo.branch.base, mergedHook,
    });
    o.emit.emit(closure.detail, { ticket: c.ticket.issue_id, ticketTag: c.ticket.issue_tag ?? undefined, data: { confidence: closure.confidence } });
    out.push({ ticket: c.ticket, closure });
  }
  return out;
}

/**
 * The review hand-off for an external repo (review.ts): push each `verified`
 * ticket that has not landed, open its PR, and catch any verified or reviewing
 * ticket whose branch moved past what QA verified. Nothing happens for a repo
 * whose contract has no `reviewing` status.
 */
async function reviewHandoff(
  o: ReleaseRunOptions, closures: ExternalClosure[],
  verifiedCandidates: MergeCandidate[], reviewing: ReviewItem[], hybrid = false,
): Promise<ReviewOutcome | undefined> {
  if (!reviewApplies(o.repo, o.contract, hybrid)) return undefined;
  const problems = reviewProblems(o.repo, o.contract, hybrid);
  if (problems.length) {
    for (const p of problems) o.emit.error(`${o.scope ?? 'release'}: ${p}`);
    return undefined;
  }
  // A landed ticket has nothing left to review.
  const open = new Set(closures.filter((c) => c.closure.state !== 'merged').map((c) => c.ticket.id));
  const verified: ReviewItem[] = verifiedCandidates
    .filter((c): c is MergeCandidate & { branch: string } => !!c.branch && open.has(c.ticket.id) && !o.builtElsewhereIds?.has(c.ticket.id))
    .map((c) => ({ ticket: c.ticket, branch: c.branch }));
  const outcome = await runReview({
    cwd: o.cwd, repo: o.repo, contract: o.contract, emit: o.emit, dryRun: o.dryRun,
    columns: o.reviewColumns ?? { verifiedSha: false, prRef: false },
    ...(o.forge ? { forge: o.forge } : {}),
    ...(o.gatedDraft ? { gatedDraft: o.gatedDraft } : {}),
    runPrHook: async (env) => {
      const r = await hook(o, 'pr', env);
      return r ? { code: r.code, output: r.output } : null;
    },
  }, verified, reviewing.filter((r) => open.has(r.ticket.id) && !o.builtElsewhereIds?.has(r.ticket.id)));
  return outcome.handoffs.length || outcome.requeues.length ? outcome : undefined;
}

/**
 * CREW-4980: the pull request hand-off for tickets in a hybrid project on a
 * GitHub origin, in a repo that otherwise merges. Those tickets are taken out
 * of the merge decision, pushed with a PR and moved to `reviewing`; tickets
 * already under review are watched so a person's merge on the forge is
 * recorded. Returns the decision without the handed-off tickets.
 */
async function hybridReviewStep(
  o: ReleaseRunOptions, decision: ReleaseDecision,
): Promise<ReleaseDecision> {
  const ids = o.hybridReviewIds!;
  const reviewingStatus = o.contract.statuses.reviewing;
  if (!reviewingStatus) return decision;
  const mine = decision.merges.filter((c) => ids.has(c.ticket.id));
  const reviewing: ReviewItem[] = [];
  for (const t of o.tickets.filter((x) => x.status === reviewingStatus && ids.has(x.id))) {
    const branch = locateBranchForTicket(o.cwd, o.repo, t)?.branch;
    if (branch) reviewing.push({ ticket: t, branch });
  }
  if (!mine.length && !reviewing.length) return decision;
  try {
    const landed = await detectExternalClosures(o, [...mine, ...reviewing]);
    const review = await reviewHandoff(o, landed, mine, reviewing, true);
    if (o.hybrid) {
      if (review) o.hybrid.review = review;
      o.hybrid.externalClosures = landed;
    }
  } catch (e) {
    o.emit.warn(`pull request hand-off skipped this cycle: ${(e as Error).message}`, { step: 'release' });
  }
  // Whatever happened above, the crew does not merge these.
  return { ...decision, merges: decision.merges.filter((c) => !ids.has(c.ticket.id)) };
}

/**
 * `release.mode: external`'s optional second question, only asked when the
 * repo also defines `hooks.released`: has a real release actually carried
 * each landed merge? `detectExternalClosures` above only knows the merge
 * happened — a separate CI pipeline (Buildkite, say) builds and deploys off
 * it independently, and until now nothing captured whether that pipeline
 * ever ran, let alone passed.
 *
 * Polls `hooks.released` once for a live commit, reusing `release.verify`'s
 * timeout/interval the same way `confirm()` does for the non-external
 * modes — then matches every landed closure against that ONE live commit by
 * ancestry (`isAncestor`, git.ts), not equality: a batched CI build on the
 * base branch commonly reports a commit later than any individual ticket's
 * own merge, so exact-prefix equality (right for `ci_auto`/`ci_manual`,
 * where the crew controls exactly what it pushed) would false-negative on
 * every ticket but the very last one folded into that build.
 *
 * A closure that never reached `state: 'merged'` (still open, or abandoned)
 * has nothing to confirm and passes through unchanged. `hooks.released`
 * returning nothing before the deadline is the same "unconfirmed, not
 * failed" outcome `confirm()` reports — the tracker is left exactly as
 * `detectExternalClosures` found it, to be asked again next cycle.
 */
async function confirmExternalReleased(
  o: ReleaseRunOptions, closures: ExternalClosure[],
): Promise<ExternalClosure[]> {
  if (!o.repo.hooks.released) return closures;
  const landed = closures.filter((c) => c.closure.state === 'merged' && c.closure.mergedAt);
  if (!landed.length) return closures;

  if (o.dryRun) {
    o.emit.emit(`would poll the released hook to confirm ${landed.length} landed ticket(s) actually shipped`);
    return closures;
  }

  const { timeoutSeconds, intervalSeconds } = o.repo.release.verify;
  const deadline = Date.now() + timeoutSeconds * 1000;
  let live = '';
  for (;;) {
    const r = await hook(o, 'released');
    live = r?.output.trim().split('\n').filter(Boolean).pop() ?? '';
    if (live) break;
    if (Date.now() >= deadline) {
      o.emit.warn(`not confirmed within ${timeoutSeconds}s — the released hook reported nothing`);
      return closures;
    }
    await new Promise((res) => setTimeout(res, intervalSeconds * 1000));
  }

  return closures.map((c) => {
    if (c.closure.state !== 'merged' || !c.closure.mergedAt) return c;
    const confirmed = isAncestor(o.cwd, c.closure.mergedAt, live);
    if (!confirmed) {
      o.emit.emit(`not yet carried by ${live.slice(0, 12)}`, { ticket: c.ticket.issue_id });
      return { ...c, confirmed };
    }
    const version = o.repo.release.versioning === 'none' || !o.repo.release.versionFiles[0]
      ? undefined
      : (() => {
          const content = fileAtRef(o.cwd, live, o.repo.release.versionFiles[0]!);
          if (!content) return undefined;
          try { return (JSON.parse(content) as { version?: string }).version; } catch { return undefined; }
        })();
    o.emit.emit(`confirmed shipped in ${live.slice(0, 12)}`, { ticket: c.ticket.issue_id, data: { version } });
    return { ...c, confirmed, version };
  });
}

/**
 * Squash-merges one verified branch.
 *
 * Squash rather than merge because the branch's own history is an agent's
 * working record — dozens of commits of trial and correction — and what
 * belongs on the integration branch is the change, once, with a message a
 * human wrote for the changelog.
 */
/**
 * `applied` wrote a commit (and names its sha); `noop` merged a branch whose
 * change was already present; `conflict` failed. The caller needs the
 * distinction: a cycle in which every merge was a no-op has nothing to
 * release, however many branches it merged.
 */
type MergeResult =
  | { applied: true; sha?: string }
  | 'noop'
  | { conflict: ConflictFailure }
  // The merge step failed for a reason that is not a conflict (CREW-2954): no
  // committer identity, a pre-commit hook, a lock, a full disk. The branch is
  // not at fault, so it is neither handed back nor escalated.
  | { error: string };

/** True for a `mergeOne` result that did not merge the branch, whatever the reason. */
const mergeFailed = (r: MergeResult): r is { conflict: ConflictFailure } | { error: string } =>
  typeof r === 'object' && ('conflict' in r || 'error' in r);

/**
 * A branch that would not merge, and what it disagreed about.
 *
 * Carried out of the release rather than merely logged: a conflict that only
 * reaches a log line is retried identically every cycle forever, which is
 * exactly what ISSUE-346 did six times in an hour. The caller turns this into
 * work on the board — see conflict.ts.
 */
export interface ConflictFailure {
  candidate: MergeCandidate;
  /** Paths git could not merge, read before the checkout was rewound. */
  paths: string[];
  message: string;
}

/**
 * Makes sure `git commit` in the release checkout has someone to commit as.
 *
 * A ship whose service user has no `user.name`/`user.email` fails every squash
 * with "Committer identity unknown", which used to be read as a merge conflict
 * (CREW-2954). `git var GIT_COMMITTER_IDENT` is git's own strict check, the
 * same one `git commit` makes, so it agrees with what the commit will do. When
 * it fails, a repo-local identity naming the ship is set — local config only,
 * never the operator's global one — and the release says it did.
 */
function ensureCommitterIdentity(o: ReleaseRunOptions): void {
  if (gitOk(o.cwd, ['var', 'GIT_COMMITTER_IDENT'])) return;
  const ship = hostname().split('.')[0] || 'ship';
  git(o.cwd, ['config', 'user.name', `Crew (${ship})`]);
  git(o.cwd, ['config', 'user.email', `crew@${ship}`]);
  o.emit.warn(`no git committer identity here — set a checkout-local one, Crew (${ship}), for the release commit`);
}

/** Does this failed `git merge --squash` / `git commit` output describe a merge conflict, as opposed to some other fault? */
function isConflict(message: string, unmergedPaths: string[]): boolean {
  return unmergedPaths.length > 0 || /CONFLICT \(|Automatic merge failed|unmerged (files|paths)/i.test(message);
}

/** Commits each deepening of a shallow release clone adds, and how many times it is tried before the merge proceeds. */
const DEEPEN_STEP = 200;
const DEEPEN_ATTEMPTS = 5;

/**
 * A release sandbox's clone is shallow (CREW-2940). A ticket branch that forked
 * before the window has no merge base with the base yet; deepen the clone until
 * it does, rather than fail a merge that history would have allowed. Stops once
 * a deepening adds nothing (the whole history is here) so it cannot spin.
 */
function deepenUntilMergeBase(o: ReleaseRunOptions, branch: string): void {
  const { remote } = o.repo.branch;
  for (let i = 0; i < DEEPEN_ATTEMPTS && gitOk(o.cwd, ['merge-base', 'HEAD', branch]) === null; i++) {
    const before = gitOk(o.cwd, ['rev-list', '--count', '--all']);
    if (gitOk(o.cwd, ['fetch', '--quiet', `--deepen=${DEEPEN_STEP}`, remote]) === null) return;
    o.emit.emit(`deepened the release clone to find the merge base of ${branch}`, { step: 'merge' });
    if (gitOk(o.cwd, ['rev-list', '--count', '--all']) === before) return;
  }
}

function mergeOne(o: ReleaseRunOptions, c: MergeCandidate): MergeResult {
  const subject = c.entries[0] ?? `${c.ticket.title ?? displayKey(c.ticket)} (${displayKey(c.ticket)})`;
  if (o.dryRun) {
    o.emit.emit(`would squash-merge ${c.branch} — "${subject}"`, { ticket: c.ticket.issue_id });
    return { applied: true };
  }
  // Where to rewind to if this branch does not apply cleanly. A squash merge
  // never writes MERGE_HEAD, so `git merge --abort` cannot undo one — it fails
  // with "no merge to abort", and when that failure came from inside the catch
  // block it replaced the real error and killed the whole cycle.
  const before = headSha(o.cwd);
  if (remoteOf(o.cwd)) deepenUntilMergeBase(o, c.branch!);
  // A merge that goes through means whatever raised release_merge_failed (an
  // identity, a hook, a lock) is fixed: drop the item so it does not outlive
  // the problem (CREW-2954).
  const clearFailure = (): void => { o.attention?.clear(`release_merge_failed:${o.scope ?? 'release'}`); };
  try {
    ensureCommitterIdentity(o);
    git(o.cwd, ['merge', '--squash', c.branch!]);

    // A verified branch can stage nothing: its change is already on the
    // integration branch, because another ticket's fix covered it or it was
    // cherry-picked. That is a MERGED branch with nothing to apply, not a
    // failure — and treating it as one is what stalled the whole release,
    // since `git commit` refuses an empty index and the error propagated.
    if (!git(o.cwd, ['diff', '--cached', '--name-only'])) {
      git(o.cwd, ['reset', '--hard', before]);   // drop SQUASH_MSG and the empty index
      o.emit.emit(
        `${c.branch} is already contained in the integration branch — nothing to apply`,
        { ticket: c.ticket.issue_id },
      );
      clearFailure();
      return 'noop';
    }

    // The ticket key goes in the SUBJECT deliberately: it is the only durable
    // link once a forge squashes this again, and closure detection reads it.
    // `Branch-tip` lets a later cycle on any ship recognise this branch as
    // already squashed even when replaying it would conflict (CREW-1408).
    const tip = gitOk(o.cwd, ['rev-parse', '--verify', '-q', `${c.branch}^{commit}`]);
    const trailer = tip ? `\n\n${BRANCH_TIP_TRAILER}: ${tip}` : '';
    git(o.cwd, ['commit', '-m', `${subject}\n\nCloses ${displayKey(c.ticket)}.${trailer}`]);
    const sha = headSha(o.cwd);
    o.emit.note(`merged ${c.branch}`, { ticket: c.ticket.issue_id });
    clearFailure();
    return { applied: true, sha };
  } catch (e) {
    // WHAT disagreed, read while the failed merge is still in the index —
    // after the rewind below there is nothing left to ask. This is the only
    // moment the information exists.
    const paths = (gitOk(o.cwd, ['diff', '--name-only', '--diff-filter=U']) ?? '')
      .split('\n').filter(Boolean);

    // Rewind to exactly where this branch started and stop touching it: a
    // half-applied squash is not something to paper over, and leaving conflict
    // markers staged would poison every later candidate in this run.
    //
    // Best-effort on purpose. If the rewind itself fails there is nothing
    // useful left to do about it here, and the ORIGINAL error is the one worth
    // reporting — the release phase reads this return value and stops.
    gitOk(o.cwd, ['reset', '--hard', before]);
    const message = (e as Error).message;
    o.emit.error(`could not merge ${c.branch}: ${message}`, { ticket: c.ticket.issue_id });
    // Only a real conflict is the branch's problem. Anything else is this
    // ship's: leave the ticket verified so the next pass retries it, and say
    // so where the operator looks (CREW-2954).
    if (!isConflict(message, paths)) {
      if (o.attention) {
        void o.attention.raise(releaseMergeFailedItem(
          o.scope ?? 'release', o.repoName,
          `${o.scope ?? 'release'}: could not merge ${c.branch} (${displayKey(c.ticket)}) — not a conflict, so the ticket stays verified and is retried: ${message.slice(0, 400)}`,
        ));
      }
      return { error: message };
    }
    return { conflict: { candidate: c, paths, message } };
  }
}

/** The new version, from the repo's own bump hook or from `versionFiles`. */
async function bump(o: ReleaseRunOptions, size: string): Promise<string | null> {
  if (o.repo.release.versioning === 'none') return null;

  if (o.repo.hooks.bump) {
    if (o.dryRun) {
      // The hook owns the version and only running it would reveal it — and
      // running it writes files. So a dry run reports the input, not a made-up
      // output; anything else would print a version that will not be the one.
      o.emit.emit(`would run the bump hook with CREW_BUMP=${size} — it decides the version`);
      return null;
    }
    const r = await hook(o, 'bump', { CREW_BUMP: size });
    if (!r || r.code !== 0) {
      o.emit.error(`bump hook failed (exit ${r?.code})`);
      return null;
    }
    // The hook prints the version it produced, and the crew uses THAT rather
    // than recomputing — a calendar version or build counter is then correct
    // by construction instead of a disagreement.
    const printed = r.output.trim().split('\n').filter(Boolean).pop() ?? '';
    if (!printed) { o.emit.error('bump hook printed no version'); return null; }
    return printed;
  }

  // The built-in path: npm-shaped, and documented as such.
  const files = o.repo.release.versionFiles.map((f) => join(o.cwd, f));
  const first = files[0]!;
  if (!existsAt(first, existsSync)) { o.emit.error(`no ${o.repo.release.versionFiles[0]} to read a version from`); return null; }
  const firstText = readTextAt(first, (p) => readFileSync(p, 'utf8'));
  const problem = versionFileProblem(o.repo.release.versionFiles[0]!, firstText);
  if (problem) { o.emit.error(problem); return null; }
  const current = (JSON.parse(firstText) as { version: string }).version;
  if (!current) { o.emit.error(`no version field in ${o.repo.release.versionFiles[0]}`); return null; }
  const [maj, min, pat] = current.split('.').map(Number) as [number, number, number];
  const next = size === 'major' ? [maj + 1, 0, 0] : size === 'minor' ? [maj, min + 1, 0] : [maj, min, pat + 1];
  const version = next.join('.');
  if (o.dryRun) { o.emit.emit(`would bump ${current} -> ${version} in ${files.length} file(s)`); return version; }
  for (const f of files) {
    const src = readTextAt(f, (p) => readFileSync(p, 'utf8'));
    const out = src.replace(/("version"\s*:\s*")[^"]*(")/, `$1${version}$2`);
    if (out === src) { o.emit.error(`no version field in ${f}`); return null; }
    writeTextAt(f, out, writeFileSync);
  }
  return version;
}

function writeChangelog(o: ReleaseRunOptions, version: string, entries: string[]): void {
  const file = o.repo.release.changelog;
  if (!file || entries.length === 0) return;
  const path = join(o.cwd, file);
  const section = renderChangelogSection(version, new Date().toISOString().slice(0, 10), entries);
  if (o.dryRun) {
    o.emit.emit(`would prepend ${entries.length} entr(ies) to ${file}`);
    return;
  }
  const existing = existsAt(path, existsSync) ? readTextAt(path, (p) => readFileSync(p, 'utf8')) : '# Changelog\n';
  writeTextAt(path, insertChangelogSection(existing, section), writeFileSync);
}

/**
 * Ask the target what it is actually running, rather than assuming the deploy
 * landed — a restarted-but-stale service is exactly the failure this catches.
 * Unconfirmed is NOT failed: the deploy may simply be slower than the window.
 */
async function confirm(o: ReleaseRunOptions, expected: string, ci?: CiWatch): Promise<boolean | undefined> {
  if (!o.repo.hooks.released) return undefined;
  const { timeoutSeconds, intervalSeconds, match } = o.repo.release.verify;
  if (o.dryRun) {
    o.emit.emit(`would poll the released hook for ${match}=${expected.slice(0, 8)} (up to ${timeoutSeconds}s)`);
    return undefined;
  }
  const deadline = Date.now() + timeoutSeconds * 1000;
  for (;;) {
    const r = await hook(o, 'released');
    const live = r?.output.trim().split('\n').filter(Boolean).pop() ?? '';
    const hit = match === 'commit' ? live.startsWith(expected.slice(0, 7)) || expected.startsWith(live.slice(0, 7)) : live === expected;
    if (ci) await sweepCi(o, ci, Boolean(live && hit));
    if (live && hit) { o.emit.emit(`confirmed live: ${live.slice(0, 12)}`); return true; }
    // The tag's own run failed and the release is not live: it will not become
    // live by waiting, so stop treating it as slow.
    if (ci?.failures.some((f) => f.run.ref === 'tag')) {
      o.emit.warn(`the CI run for ${ci.q.tag ?? 'the release tag'} failed — not waiting out the remaining ${Math.max(0, Math.round((deadline - Date.now()) / 1000))}s`);
      return false;
    }
    if (Date.now() >= deadline) {
      o.emit.warn(`not confirmed within ${timeoutSeconds}s — target reports ${live || 'nothing'}`);
      return false;
    }
    await new Promise((r2) => setTimeout(r2, intervalSeconds * 1000));
  }
}

/**
 * What the CI provider has said while one `confirm` waited (CREW-3470). The
 * wait owns it, so a note about an unreadable provider is once per release.
 */
interface CiWatch {
  provider: CiProvider;
  q: CiQuery;
  version: string;
  failures: CiRunFailure[];
  /** The provider could not be asked; no more requests this wait. */
  off: boolean;
  /** Seen at least one run and every run seen has passed. */
  green: boolean;
}

function newCiWatch(o: ReleaseRunOptions, sha: string, tag: string | undefined, version: string): CiWatch | undefined {
  if (!o.ci || o.dryRun) return undefined;
  return {
    provider: o.ci.provider, version, failures: [], off: false, green: false,
    q: { host: o.ci.host, remote: o.ci.remote, sha, tag, base: o.repo.branch.base },
  };
}

const ciKeyPrefix = (o: ReleaseRunOptions): string => `ci_run_failed:${o.scope ?? 'release'}/`;
const ciKey = (o: ReleaseRunOptions, version: string): string => `${ciKeyPrefix(o)}${version}`;

async function sweepCi(o: ReleaseRunOptions, w: CiWatch, live: boolean): Promise<void> {
  if (w.off) return;
  const got = await w.provider.runs(w.q);
  if (!got.ok) {
    w.off = true;
    o.emit.warn(`could not read the ${w.provider.name} CI runs for ${w.q.sha.slice(0, 8)} (${got.why}); waiting on the released hook alone`);
    return;
  }
  const failed = got.runs.filter((r) => r.state === 'failed');
  w.green = got.runs.length > 0 && got.runs.every((r) => r.state === 'passed' || r.state === 'other');
  if (failed.length === 0) {
    // A failed run that was re-run and passed is no longer a failure.
    w.failures = [];
    o.attention?.clear(ciKey(o, w.version));
    return;
  }
  for (const run of failed) {
    if (w.failures.some((f) => f.run.id === run.id)) continue;
    const f = await w.provider.failure(w.q, run);
    w.failures.push(f);
    o.emit.error(`CI run failed for ${w.version}: ${describeCiFailure(f)}`, { data: { run: run.id, ref: run.ref } });
  }
  w.failures = w.failures.filter((f) => failed.some((r) => r.id === f.run.id));
  if (o.attention) {
    const url = w.failures.find((f) => f.run.url)?.run.url;
    await o.attention.raise(ciRunFailedItem(
      ciKey(o, w.version),
      `${o.scope ?? 'release'}: CI failed for ${w.version} — ${w.failures.map(describeCiFailure).join('; ')}`,
      { ...(url ? { url } : {}), blocking: !live, repo: o.scope ?? 'release', version: w.version },
    ));
  }
}

/** What a finished wait leaves on the outcome: the failures, or that everything passed. */
function ciOutcome(o: ReleaseRunOptions, w: CiWatch | undefined, confirmed: boolean | undefined): Pick<ReleaseOutcome, 'ci' | 'ciGreen'> {
  if (!w) return {};
  if (w.failures.length) {
    return { ci: { failures: w.failures, blocking: confirmed !== true, sha: w.q.sha, ...(w.q.tag ? { tag: w.q.tag } : {}) } };
  }
  if (confirmed === true && w.green) o.attention?.clearKind?.('ci_run_failed', ciKeyPrefix(o));
  return w.green ? { ciGreen: true } : {};
}


/**
 * Take what the remote has before deciding anything.
 *
 * With one ship this is housekeeping. With SEVERAL it is the difference
 * between releasing and corrupting a release: ships share nothing but the
 * remote and the board, so another ship's merges exist only as commits on
 * `origin/<base>` until this one fetches them. Releasing without doing so
 * versions a base that is already behind, cuts a tag that omits shipped work,
 * and produces a push the remote will reject.
 *
 * `crew sync` has always been able to do this, but nothing in a cycle called
 * it — drift was unbounded until an operator typed it by hand.
 *
 * Three outcomes, and the third is why this returns anything:
 *   - no remote, or a base that tracks none: nothing to take, carry on. Three
 *     of the repos on this ship are exactly that, and it is not a fault.
 *   - behind: fast-forward, and release from what everyone else has.
 *   - DIVERGED: stop. Local commits the remote has not got AND remote commits
 *     this ship has not got means two ships have both written to the base.
 *     Fast-forwarding is impossible and merging would be this crew inventing a
 *     resolution nobody asked for, on the branch everything ships from.
 */
function refreshBase(o: ReleaseRunOptions): { ok: true; stale?: true } | { ok: false; why: string } {
  // The actual fetch-and-compare is `refreshBaseBranch` (git.ts), shared with
  // `crew sync`'s equivalent check before an agent cuts a new ticket's
  // worktree — this wrapper only adds the emitting and blocking this call
  // site wants around it.
  const r = refreshBaseBranch(o.cwd, o.repo.branch.remote, o.repo.branch.base, o.dryRun);
  if (o.repoName && !o.dryRun) {
    const att = baseAttention(o.repoName, r, o.repo.branch.remote, o.repo.branch.base, undefined, o.cwd);
    if (att && 'raise' in att) void o.attention?.raise(att.raise);
    if (r.action === 'level' || r.action === 'fast-forwarded') {
      o.attention?.clear(baseStaleKey(o.repoName));
      o.attention?.clear(baseUnsafeKey(o.repoName));
    }
  }
  switch (r.action) {
    // "Nothing to take, carry on": not on the base, no remote configured,
    // the remote has no base branch at all (three repos on this ship,
    // legitimately), or already level. None of these are a fault — warning
    // about them every cycle would train an operator to ignore the warning,
    // which is worse than not having one for the cycle a REAL fetch failure
    // (network, auth) needs it.
    case 'not-applicable':
    case 'level':
      return { ok: true };
    // Behind and held back by what the primary checkout holds (CREW-4386). The
    // release is cut from the remote in its own checkout, so it carries on.
    case 'stale':
      o.emit.warn(r.detail);
      return { ok: true };
    case 'fetch-failed':
      o.emit.warn(`${r.detail} — releasing from what this ship already has`);
      // Anything concluded about a MISSING branch is suspect too: it may be
      // sitting on the remote, unseen (CREW-1364).
      return { ok: true, stale: true };
    case 'would-fast-forward':
    case 'fast-forwarded':
      o.emit.emit(r.detail);
      return { ok: true };
    // DIVERGED: stop. Local commits the remote has not got AND remote
    // commits this ship has not got means two ships have both written to the
    // base. Fast-forwarding is impossible and merging would be this crew
    // inventing a resolution nobody asked for, on the branch everything
    // ships from.
    // AHEAD is a stop too (CREW-1379): local commits nobody asked for on the
    // base are how a second ship's release came to diverge from origin's.
    // Releasing on top of a hand commit is the failure; reconcile it first.
    case 'ahead':
    case 'diverged':
    case 'ff-failed':
      return { ok: false, why: describeUnsafeBase(r, o.repo.branch.remote, o.repo.branch.base) };
  }
}

/**
 * In ci_* modes the tickets are only stamped once `confirm()` sees the release
 * live. If that timed out (CI slower than `verify.timeoutSeconds`), the next
 * cycle sees `upToDate` and used to stop at "nothing to release", leaving the
 * batch `verified` until some unrelated ticket forced another release.
 *
 * So when up to date, look at whether any still-`verified` ticket is named in
 * the last release's own range; if so, confirm that release again and let the
 * caller stamp. No such ticket means no polling, so an idle repo costs nothing.
 */
async function reconfirmLastRelease(
  o: ReleaseRunOptions, decision: ReleaseDecision,
): Promise<({ confirmed: boolean; version: string; from: string } & Pick<ReleaseOutcome, 'ci' | 'ciGreen'>) | undefined> {
  if (!canReconfirm(o, decision)) return undefined;
  const prevTag = latestReleaseTag(o.cwd, o.repo.release.tagPattern ?? 'v*', `${decision.lastTag}^`);
  const from = prevTag ? tagCommit(o.cwd, prevTag) : null;
  if (!from) return undefined;
  const pending = planStamp(o.cwd, o.tickets, o.contract, from, decision.lastReleased!);
  if (pending.length === 0) return undefined;
  o.emit.emit(
    `${pending.length} verified ticket(s) were in ${decision.lastTag} but never confirmed live — re-checking`,
  );
  return { ...(await confirmLastRelease(o, decision)), from };
}

const canReconfirm = (o: ReleaseRunOptions, decision: ReleaseDecision): boolean =>
  !o.dryRun && (o.repo.release.mode === 'ci_manual' || o.repo.release.mode === 'ci_auto') &&
  !!o.repo.hooks.released && !!decision.lastTag && !!decision.lastReleased;

async function confirmLastRelease(
  o: ReleaseRunOptions, decision: ReleaseDecision,
): Promise<{ confirmed: boolean; version: string } & Pick<ReleaseOutcome, 'ci' | 'ciGreen'>> {
  const version = decision.lastTag!.replace(/^v/, '');
  const expected = o.repo.release.verify.match === 'version' ? version : decision.lastReleased!;
  const watch = newCiWatch(o, decision.lastReleased!, decision.lastTag!, version);
  const confirmed = (await confirm(o, expected, watch)) === true;
  if (!confirmed) o.emit.warn(`${decision.lastTag} is still not confirmed live — tickets stay verified`);
  return { confirmed, version, ...ciOutcome(o, watch, confirmed) };
}

/**
 * A temporary checkout of `<remote>/<base>` that a real release is cut in
 * (CREW-1383). The primary checkout's own `base` is never the thing a release
 * writes to: it is a cache of the remote, and a release that committed the
 * version bump there left a hand commit the next ship's release could not
 * fast-forward past. Everything the release does — squash-merges, the version
 * bump and changelog, the build and deploy hooks, the tag, the base push —
 * runs here, on a `crew/release-<ts>` branch, and the base is pushed to from
 * that branch as a plain fast-forward (`<branch>:<base>`, never forced).
 *
 * `copy` is the repo's own `worktrees.copy` list: gitignored files (an `.env`,
 * say) a fresh checkout cannot have, copied across the same way a ticket
 * worktree gets them, before `setup` runs.
 *
 * `close()` always removes the checkout and its branch. A rejected push
 * therefore leaves nothing behind: no branch, no tag, and the primary checkout
 * untouched, so the next cycle retries from a fresh `<remote>/<base>`.
 */
interface ReleaseCheckout { dir: string; branch: string; close(): void }

/**
 * Tear down a release checkout. The temp `root` is removed even when a git
 * step throws, so a failing `worktree remove` cannot strand it (CREW-1633).
 */
export function closeReleaseCheckout(
  cwd: string, root: string, dir: string, branch: string,
  run: typeof gitOk = gitOk,
): void {
  try {
    run(cwd, ['worktree', 'remove', '--force', dir]);
  } finally {
    try {
      rmSync(root, { recursive: true, force: true });
    } finally {
      run(cwd, ['worktree', 'prune']);
      run(cwd, ['branch', '-D', branch]);
    }
  }
}

function openReleaseCheckout(o: ReleaseRunOptions): ReleaseCheckout {
  const { remote, base } = o.repo.branch;
  const branch = `crew/release-${Date.now()}`;
  const root = mkdtempSync(join(tmpdir(), 'crew-release-'));
  const dir = join(root, 'checkout');
  o.emit.note(`release checkout: ${dir}`, { step: 'release' });
  const close = () => closeReleaseCheckout(o.cwd, root, dir, branch);
  try {
    git(o.cwd, ['worktree', 'add', '-q', '--no-track', '-b', branch, dir, `${remote}/${base}`]);
  } catch (e) {
    close();
    throw e;
  }
  for (const f of o.repo.worktrees.copy) {
    const src = join(o.cwd, f);
    if (!existsSync(src)) continue;
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    copyFileSync(src, join(dir, f));
  }
  return { dir, branch, close };
}

/**
 * Say which verified tickets are held by an unresolved blocker, once per change
 * of that set (CREW-1506). The signature is persisted because one process is
 * one cycle; clearing it when nothing is held means a ticket held again later
 * is reported again.
 */
export function reportHeld(o: Pick<ReleaseRunOptions, 'emit' | 'state' | 'dryRun'>, held: HeldTicket[]): void {
  if (held.length === 0) { o.state?.clearHeldReported?.(); return; }
  const lines = describeHeld(held);
  const signature = lines.join('\n');
  if (o.dryRun || o.state?.heldReported?.() === signature) return;
  for (const line of lines) o.emit.emit(line, { step: 'release' });
  o.state?.noteHeldReported?.(signature);
}

/** A verified ticket the release skipped for a reason in this ship's git refs. */
export interface LocalRefSkip { ticket: Ticket; problem: string }

/** CREW-4980: what the hybrid pull request hand-off found this cycle, merged into the outcome. */
interface HybridReviewSink { review?: ReviewOutcome; externalClosures?: ExternalClosure[] }

export async function runRelease(o: ReleaseRunOptions): Promise<ReleaseOutcome> {
  const movedPast: ReviewRequeue[] = [];
  const localRefSkips: LocalRefSkip[] = [];
  const rightOfWay: RightOfWayPlan = { deferrals: [], lapsed: [] };
  const batch: BatchDeferral = { deferred: [], left: [], reason: 'capped' };
  const setupLog = { passed: false };
  const hybrid: HybridReviewSink = {};
  const out = await runReleaseCycle({ ...o, batch, setupLog, hybrid }, movedPast, localRefSkips, rightOfWay);
  const gateFailed = out.stopped === 'tests failed' || out.stopped === 'build failed';
  const result: ReleaseOutcome = {
    ...out,
    ...(hybrid.review ? { review: hybrid.review } : {}),
    ...(hybrid.externalClosures?.length ? { externalClosures: [...(out.externalClosures ?? []), ...hybrid.externalClosures] } : {}),
    ...(setupLog.passed && out.stopped !== 'setup failed' ? { setupPassed: true } : {}),
    ...(batch.deferred.length ? { batchDeferral: batch } : {}),
    ...(gateFailed && !out.baseRed && !out.buildCulprits?.length && out.merged.length ? { unisolatedFailure: true } : {}),
    ...(movedPast.length ? { movedPast } : {}),
    ...(localRefSkips.length ? { localRefSkips } : {}),
    ...(rightOfWay.deferrals.length || rightOfWay.lapsed.length ? { rightOfWay } : {}),
  };
  // CREW-4215: count the capped batch's own failures, so it cannot hold the deferred branches back for good.
  if (batch.window && result.unisolatedFailure) o.state?.noteCappedFailed?.(batch.window);
  else if (result.deployed || result.integrated || result.baseRed) o.state?.clearCappedFailed?.();
  return result;
}

async function runReleaseCycle(
  o: ReleaseRunOptions, movedPast: ReviewRequeue[], localRefSkips: LocalRefSkip[], rightOfWay: RightOfWayPlan,
): Promise<ReleaseOutcome> {
  const scoped = (msg: string) => (o.scope ? `${o.scope}: ${msg}` : msg);
  const tagPattern = o.repo.release.tagPattern ?? 'v*';

  // Before anything is decided: what does the remote have? Every number the
  // decision below rests on — the last tag, the head, what is unreleased — is
  // wrong if another ship has pushed since this one last looked.
  o.emit.enter('release');
  const fresh = refreshBase(o);

  // CREW-1636: a verified ticket whose local branch is behind the remote and
  // cannot be moved (a worktree holds it with changes in flight) must not be
  // squashed from the stale ref — that merges something nobody verified. Say
  // so loudly and leave the ticket out of this cycle; it retries next one.
  let releasable = o.tickets;
  if (!o.dryRun) {
    const skipped = new Set<string>();
    for (const t of o.tickets) {
      if (t.status !== o.contract.statuses.verified) continue;
      materializeBranchForTicket(o.cwd, o.repo, t, undefined, (problem) => {
        skipped.add(t.id);
        localRefSkips.push({ ticket: t, problem });
        o.emit.error(`not releasing ${displayKey(t)} this cycle: ${problem}`, { ticket: t.issue_id });
      }, (note) => o.emit.emit(`${displayKey(t)}: ${note}`, { ticket: t.issue_id }));
    }
    if (skipped.size) releasable = o.tickets.filter((t) => !skipped.has(t.id));
  }

  // CREW-1637: the branch is now level with the remote. If it carries work
  // beyond what QA verified, squashing it would ship untested code: leave the
  // ticket out and let the caller send it back to QA.
  if (o.verifiedShas?.size) {
    const drop = new Set<string>();
    for (const t of releasable) {
      const verified = o.verifiedShas.get(t.id);
      if (t.status !== o.contract.statuses.verified || !verified) continue;
      const branch = locateBranchForTicket(o.cwd, o.repo, t)?.branch;
      const moved = branch ? movedPastVerified(o.cwd, branch, verified) : null;
      if (!moved) continue;
      drop.add(t.id);
      // CREW-1758: a requeue records `pushed <tip>`, which must be a sha the
      // remote has. A local tip the remote lacks is this ship's checkout, not
      // the ticket's branch: report it and leave the ticket where it is.
      const remoteTip = branch
        ? gitOk(o.cwd, ['rev-parse', '-q', '--verify', `refs/remotes/${o.repo.branch.remote}/${branch}^{commit}`])
        : null;
      if (remoteTip && remoteTip !== moved.tip) {
        o.emit.error(
          `not releasing ${displayKey(t)}: local ${branch} at ${moved.tip.slice(0, 8)} is not on ` +
            `${o.repo.branch.remote}/${branch} (${remoteTip.slice(0, 8)}); not requeuing it`,
          { ticket: t.issue_id },
        );
        localRefSkips.push({
          ticket: t,
          problem: `local ${branch} at ${moved.tip.slice(0, 8)} is not on ${o.repo.branch.remote}/${branch} (${remoteTip.slice(0, 8)})`,
        });
        continue;
      }
      movedPast.push({ ticket: t, verified: moved.verified, head: moved.tip, branch: pushedBranchForTicket(o.repo, t) });
      o.emit.error(
        `not releasing ${displayKey(t)}: ${branch} is at ${moved.tip.slice(0, 8)}, past the ${moved.verified.slice(0, 8)} QA verified`,
        { ticket: t.issue_id },
      );
    }
    if (drop.size) releasable = releasable.filter((t) => !drop.has(t.id));
  }

  // CREW-3386: a verified branch that touches the paths of a ticket handed back
  // for a conflict waits for it, so the base does not move under the repaired
  // branch again. Left out here, before the decision, so the pair and bisect
  // search never sees it: it is not a candidate this cycle, not a failure.
  if (o.rightOfWayEvents?.length && (o.repo.release.rightOfWayMinutes ?? DEFAULT_RIGHT_OF_WAY_MINUTES) > 0) {
    const baseRef = remoteBranchExists(o.cwd, o.repo.branch.remote, o.repo.branch.base)
      ? `${o.repo.branch.remote}/${o.repo.branch.base}` : o.repo.branch.base;
    const candidates: RightOfWayCandidate[] = [];
    for (const t of releasable) {
      if (t.status !== o.contract.statuses.verified) continue;
      const branch = locateBranchForTicket(o.cwd, o.repo, t)?.branch;
      if (branch) candidates.push({ ticket: t, paths: branchPaths(o.cwd, baseRef, branch) });
    }
    const plan = planRightOfWay(
      candidates, o.tickets, o.rightOfWayEvents, o.contract, (o.now ?? Date.now)(),
      o.repo.release.rightOfWayMinutes ?? DEFAULT_RIGHT_OF_WAY_MINUTES,
    );
    rightOfWay.deferrals.push(...plan.deferrals);
    rightOfWay.lapsed.push(...plan.lapsed);
    for (const h of plan.lapsed) {
      o.emit.warn(
        `${displayKey(h.ticket)}'s right of way over ${h.paths.join(', ')} lapsed after ` +
          `${o.repo.release.rightOfWayMinutes ?? DEFAULT_RIGHT_OF_WAY_MINUTES} minutes without it coming back verified — not deferring other branches for it`,
        { ticket: h.ticket.issue_id, step: 'release' },
      );
    }
    for (const d of plan.deferrals) {
      o.emit.emit(
        `not releasing ${displayKey(d.ticket)} this cycle: waiting for ${displayKey(d.waitingFor)}, handed back for a conflict in ${d.paths.join(', ')}`,
        { ticket: d.ticket.issue_id, step: 'release' },
      );
    }
    if (plan.deferrals.length) {
      const waiting = new Set(plan.deferrals.map((d) => d.ticket.id));
      releasable = releasable.filter((t) => !waiting.has(t.id));
    }
  }

  // CREW-2603: a real release runs in a temporary checkout cut from
  // `<remote>/<base>`, so the decision reads that ref and the primary's branch
  // and dirty state are irrelevant to it. The in-place paths (dry run, `crew
  // merge`, a remote with no base branch) keep reading HEAD behind the guard.
  const { remote, base } = o.repo.branch;
  const inPlace = o.dryRun || !!o.mergeOnly || !remoteBranchExists(o.cwd, remote, base);
  const remoteRef = `${remote}/${base}`;
  const decided = decideRelease(o.cwd, releasable, o.contract, {
    tagPattern, base, blockerInfo: o.blockerInfo,
    ...(inPlace ? {} : { ref: remoteRef, guard: false }),
    // CREW-1364: a branch another ship built and pushed at `fixed` exists
    // here only on the remote. Materialize it so the squash below has a ref.
    // A dry run only looks.
    branchFor: (t) => o.dryRun
      ? (locateBranchForTicket(o.cwd, o.repo, t)?.branch ?? null)
      : materializeBranchForTicket(o.cwd, o.repo, t),
  });

  // CREW-3872: after a gate failure nobody isolated, take a bounded batch so
  // it cannot grow across cycles and ships. Lifted by the first release that ships.
  let decision = decided;
  if (o.batchCapped && !o.dryRun && !o.mergeOnly && !o.force) {
    const cap = isolateCap(o);
    let trimmed = trimBatch(decided, cap);
    if (trimmed.left.length) {
      // The oldest window names the batch; once it has failed enough times running, the next
      // window of branches is tried in its place, so the deferred ones get a turn (CREW-4215).
      const window = trimmed.decision.merges.filter(isMergeable)
        .map((c) => `${c.branch}@${resolve(o.cwd, c.branch!) ?? ''}`).join(',');
      const turns = Math.floor((o.state?.cappedFailures?.(window) ?? 0) / CAPPED_FAILURES_BEFORE_ROTATE);
      if (turns) trimmed = trimBatch(decided, cap, turns * cap);
      if (o.batch) o.batch.window = window;
    }
    decision = trimmed.decision;
    noteDeferred(o, trimmed.left, 'capped', cap);
  }

  reportHeld(o, decision.held);

  if (fresh.ok && o.hybridReviewIds?.size) {
    decision = await hybridReviewStep(o, decision);
  }

  if (!fresh.ok) {
    // Deliberately not `--force`-able: `crew deploy` exists to retry a deploy
    // that failed, not to release over another ship's work.
    o.emit.error(scoped(`refusing to release — ${fresh.why}; a person has to reconcile the two`));
    return { merged: [], conflicts: [], deployed: false, stopped: fresh.why, shipStop: fresh.why, ...(o.repoName ? { causedBy: baseUnsafeKey(o.repoName) } : {}), decision };
  }

  if (decision.block) {
    // Refusing is correct; refusing SILENTLY is what let eight commits sit
    // unreleased behind one untracked file (ISSUE-174). One blocked cycle is
    // normal — someone is mid-edit — so the alarm starts at two.
    const n = o.state?.noteBlocked() ?? 1;
    const msg = scoped(`refusing to release — ${decision.block.detail}`);
    // `cycles`/`reason` go out on both branches, not only the LOUD one: a
    // watcher folding this cycle's events needs to tell "release blocked
    // since cycle 1" from "release in progress" from its very first cycle,
    // not only once the alarm escalates at two (ISSUE-399).
    const data = { cycles: n, reason: decision.block.detail };
    if (n >= 2) o.emit.error(`${msg} (blocked ${n} cycles running)`, { data });
    else o.emit.warn(msg, { data });
    return {
      merged: [], deployed: false, stopped: decision.block.detail, decision,
      blockedCycles: n, blockKind: decision.block.kind,
      // One blocked cycle is someone mid-edit; the same threshold as the alarm above.
      ...(n >= 2 ? { shipStop: decision.block.detail } : {}),
    };
  }
  o.state?.clearBlocked();

  // A commit a deploy already failed on is not retried until something
  // changes. Otherwise a broken deploy repeats every cycle forever, and the
  // original failure is buried under identical ones.
  // A "Release vX" commit from another ship is bookkeeping, not a fix: with
  // two ships on one route each failed deploy minted a version that lifted
  // the other ship's guard, every few minutes (CREW-2349). Only a commit that
  // is not a release commit lifts it.
  const failedAt = o.state?.deployFailedSha();
  const guardKey = `deploy_guarded:${o.scope ?? 'release'}`;
  if (!o.force && failedAt) {
    const since = failedAt === decision.head ? [] : subjectsSince(o.cwd, failedAt, inPlace ? 'HEAD' : remoteRef);
    const real = since?.filter((l) => !isReleaseCommitLine(l)) ?? null;
    // CREW-4727: a verified branch not yet on the base is the new commit the guard waits for. Where
    // the release is what puts commits on the base, nothing else can produce one, so without this a
    // route whose every ship failed a deploy is deadlocked. Verified tickets already merged are not new.
    const fresh = decision.merges.filter(isMergeable);
    if (real && real.length === 0 && fresh.length > 0) {
      o.emit.emit(`deploy guard passed: ${fresh.length} verified branch(es) not yet on the base since the deploy failed on ${failedAt.slice(0, 8)}: ${fresh.map((c) => c.branch).join(', ')}`);
    } else if (real && real.length === 0) {
      o.emit.warn(
        `a deploy already failed on ${failedAt.slice(0, 8)} — not retrying until a new commit lands ` +
          (since!.length > 0 ? `(${since!.length} release commit(s) from elsewhere since do not count: ${since!.join('; ')}) ` : '') +
          '(force it with `crew deploy`)',
      );
      if (o.attention && !o.dryRun && decision.merges.length > 0) {
        const waiting = decision.merges.map((c) => displayKey(c.ticket)).join(', ');
        void o.attention.raise(deployGuardedItem(
          o.scope ?? 'release', o.repoName,
          `${o.scope ?? 'release'}: the last deploy failed on ${failedAt.slice(0, 8)} and releases are held until a new commit or verified branch lands; waiting: ${waiting}`,
        ));
      }
      return { merged: [], deployed: false, stopped: 'previous deploy failed on this commit', decision };
    }
    if (real && real.length > 0) {
      o.emit.emit(`deploy guard lifted by ${real.length} new commit(s) since ${failedAt.slice(0, 8)}: ${real.join('; ')}`);
    }
  }
  o.attention?.clear(guardKey);

  // CREW-2290: one pipeline run at a time. A second release commit pushed while
  // the first is still being built would put two runs on the same QA environment.
  if (o.repo.release.mode === 'pipeline' && o.pipelineInFlight && !o.mergeOnly && !o.dryRun) {
    const f = o.pipelineInFlight;
    o.emit.emit(scoped(`not releasing — a pipeline run is in flight: ${f.why}${f.url ? ` (${f.url})` : ''}; verified tickets wait for the next release`), { step: 'release' });
    return { merged: [], deployed: false, stopped: 'pipeline run in flight', decision };
  }

  // `external` means the crew is not the thing that releases. It must not
  // merge, version, changelog, tag or deploy — doing any of them would fight
  // whatever does.
  if (o.repo.release.mode === 'external') {
    o.emit.emit('release.mode is external — the crew hands work off and does not release');
    // Tickets already handed off for review are watched too: `reviewing` is
    // open, so they are in `o.tickets`, and they are the ones a human merges.
    const reviewingStatus = o.contract.statuses.reviewing;
    const reviewing: ReviewItem[] = [];
    if (reviewingStatus) {
      for (const t of o.tickets.filter((x) => x.status === reviewingStatus)) {
        const branch = locateBranchForTicket(o.cwd, o.repo, t)?.branch;
        if (branch) reviewing.push({ ticket: t, branch });
      }
    }
    const landed = await detectExternalClosures(o, [...decision.merges, ...reviewing]);
    const externalClosures = await confirmExternalReleased(o, landed);
    const review = await reviewHandoff(o, externalClosures, decision.merges, reviewing);
    return { merged: [], deployed: false, stopped: 'external', decision, externalClosures, review };
  }

  // Dry runs write nothing, so they need no checkout of their own. `crew merge`
  // stays on the primary checkout, which is where its merges are meant to land
  // (it never pushes, so a discarded checkout would throw them away). A repo with
  // no base on its remote has no `origin/<base>` to cut from, so it releases the
  // way it always has.
  if (inPlace) {
    return mergeAndRelease(o, decision, fresh);
  }
  // CREW-2940: the clone in a release sandbox is itself disposable, so the release branch is cut in
  // place of a worktree and the sandbox's deletion is the cleanup.
  if (remoteOf(o.cwd)) {
    const releaseBranch = `crew/release-${Date.now()}`;
    git(o.cwd, ['checkout', '-q', '--no-track', '-b', releaseBranch, remoteRef]);
    o.emit.note('release checkout: the release sandbox clone', { step: 'release' });
    return mergeAndRelease(o, decision, fresh, releaseBranch);
  }
  // Informational only: the release does not depend on the primary, but an
  // operator should still see why it is behind (CREW-2603).
  const primary = checkGuards(o.cwd, base);
  if (primary) {
    o.emit.emit(scoped(`primary checkout not fast-forwarded: ${primary.detail}; its dist/ is stale until rebuilt`), { step: 'release' });
  }
  let checkout: ReleaseCheckout;
  const stranded = recoverStrandedReleaseCheckouts(o.cwd);
  if (stranded.length > 0) o.emit.warn(scoped(`dropped release checkout(s) stranded by a crash: ${stranded.join(', ')}`));
  const swept = sweepStaleReleaseRoots(tmpdir());
  if (swept.length > 0) o.emit.emit(scoped(`removed ${swept.length} stale crew-release-* temp dir(s)`), { step: 'release' });
  try {
    checkout = openReleaseCheckout(o);
  } catch (e) {
    o.emit.error(scoped(`could not cut a release checkout from ${remote}/${base} — ${(e as Error).message}`));
    return { merged: [], deployed: false, stopped: 'release checkout failed', shipStop: `could not cut a release checkout from ${remote}/${base}: ${(e as Error).message}`, decision };
  }
  let outcome: ReleaseOutcome;
  let rebuild: (() => Promise<void>) | undefined;
  try {
    outcome = await mergeAndRelease({ ...o, cwd: checkout.dir }, decision, fresh, checkout.branch);
  } finally {
    checkout.close();
    // The primary checkout catches up to whatever was just pushed. A plain
    // fast-forward, never over uncommitted work, so nothing a person has in
    // progress is touched; the next cycle's refresh covers any case this one skips.
    const refreshed = refreshBaseBranch(o.cwd, remote, base);
    // A repo that runs its own built output from the primary checkout (the crew
    // repo's `dist/cli.js`, ISSUE-584) opts in with `release.rebuildPrimary`: the
    // release's build wrote into the temporary checkout, so the primary's bundle
    // is stale until rebuilt here. Every other repo skips it (CREW-3864): the
    // rebuild is minutes of output nothing reads. The caller runs it after the
    // tickets are stamped and the release lock is released, so neither waits.
    if (refreshed.action === 'fast-forwarded' && o.repo.hooks.build && o.repo.release.rebuildPrimary) {
      rebuild = async () => {
        // The push already landed, so a failed rebuild is a warning, not a failed release.
        const r = await hook(o, 'build');
        if (r && r.code !== 0) {
          o.emit.warn(scoped(`rebuilding the primary checkout after the release failed (exit ${r.code}) — its dist/ is stale until \`${o.repo.hooks.build}\` is run there`));
        }
      };
    }
  }
  return rebuild ? { ...outcome, primaryRebuild: rebuild } : outcome;
}

/**
 * Rounds of culprit isolation one release may run (CREW-3872). The first
 * names a culprit; the release then re-gates the rest, and a second culprit
 * hiding behind the first gets one more round. Past that the release fails as
 * a whole and the alert says what was tried.
 */
const MAX_ISOLATE_ROUNDS = 2;

/** The event a repo's cap is written as, and the one that lifts it (CREW-3872). */
export const BATCH_CAPPED_EVENT = 'release_capped';
export const BATCH_CAP_CLEARED_EVENT = 'release_cap_cleared';

/** How many times running one capped batch may fail unisolated before the deferred branches are tried (CREW-4215). */
export const CAPPED_FAILURES_BEFORE_ROTATE = 3;

/** The cap event a finished release writes to the board, if any (CREW-3872, CREW-4215). */
export function batchCapEvent(
  out: Pick<ReleaseOutcome, 'unisolatedFailure' | 'deployed' | 'integrated' | 'baseRed'>,
  batchCapped: boolean,
): typeof BATCH_CAPPED_EVENT | typeof BATCH_CAP_CLEARED_EVENT | null {
  if (out.unisolatedFailure && !batchCapped) return BATCH_CAPPED_EVENT;
  if (batchCapped && (out.deployed || out.integrated || out.baseRed)) return BATCH_CAP_CLEARED_EVENT;
  return null;
}

/**
 * Whether a repo's last release ended in a gate failure nobody isolated, read
 * from the board's event log so every ship sees it (CREW-3872). `scope` is the
 * `route/repo` the events carry in `metadata.scope`; the newest of the two
 * event types decides, so a cleared cap stays cleared.
 */
export function batchCapActive(events: readonly RunnerEvent[], scope: string): boolean {
  const at = (e: RunnerEvent): number => Date.parse(e.occurred_at ?? e.created_at ?? '') || 0;
  const mine = events.filter((e) => e.metadata?.scope === scope
    && (e.event_type === BATCH_CAPPED_EVENT || e.event_type === BATCH_CAP_CLEARED_EVENT));
  if (!mine.length) return false;
  const newest = mine.reduce((a, b) => (at(b) > at(a) ? b : a));
  return newest.event_type === BATCH_CAPPED_EVENT;
}

const isMergeable = (c: MergeCandidate): boolean => !!c.branch && !c.mergedSha;

/**
 * Leave the newest branches out of a batch bigger than `cap` (CREW-3872). The
 * branches stay `verified` and come round on a later cycle; `decision.merges`
 * keeps its order, and entries that merge nothing (already on the base) stay.
 * `offset` starts the kept window that many branches in, wrapping round (CREW-4215).
 */
export function trimBatch(decision: ReleaseDecision, cap: number, offset = 0): { decision: ReleaseDecision; left: MergeCandidate[] } {
  const mergeable = decision.merges.filter(isMergeable);
  if (cap <= 0 || mergeable.length <= cap) return { decision, left: [] };
  const from = offset % mergeable.length;
  const left = [...mergeable.slice(from), ...mergeable.slice(0, from)].slice(cap);
  return { decision: { ...decision, merges: decision.merges.filter((c) => !left.includes(c)) }, left };
}

/**
 * Say, and record for the caller, that a batch was shrunk or capped. One line
 * on the event stream naming how many branches wait and why.
 */
function noteDeferred(o: ReleaseRunOptions, left: MergeCandidate[], reason: BatchDeferral['reason'], limit: number): void {
  if (!left.length) return;
  const why = reason === 'capped'
    ? `the last release failed its gate and was not isolated, so a batch is capped at ${limit}`
    : `the gate failed on a batch over release.isolateFailures.maxCandidates (${limit}), so the oldest ${limit} are tried first`;
  o.emit.warn(
    `${left.length} verified branch${left.length === 1 ? '' : 'es'} left for a later cycle: ${why}`,
    { step: 'release', data: { deferred: left.length, reason, limit } },
  );
  o.batch?.deferred.push(...left.map((c) => c.ticket));
  o.batch?.left.push(...left);
  if (o.batch) o.batch.reason = reason;
}

export interface BatchDeferral {
  /** Verified tickets left out of this release because the batch was shrunk or capped. */
  deferred: Ticket[];
  /** The same branches as merge candidates, so a red base can put them back (CREW-4215). */
  left: MergeCandidate[];
  reason: 'capped' | 'shrunk';
  /** The capped batch's oldest window, as `branch@tip` pairs; set when the cap left something out. */
  window?: string;
}

/**
 * The alert for a red test or build gate (CREW-4899). It names the repository
 * (a route serves several), says whether the base itself is red rather than a
 * verified branch, quotes the first line of what failed, and suggests nothing
 * that a multi-route ship refuses: a bare `crew doctor` names no route.
 */
export function gateRedAlert(
  o: Pick<ReleaseRunOptions, 'scope' | 'repo'>,
  what: 'test gate FAILED' | 'build failed',
  baseRed: boolean | undefined,
  unfixedGate: 'test' | 'build' | undefined,
  output: string,
): string {
  const gate = what.startsWith('test') ? 'test' : 'build';
  const base = o.repo.branch.base;
  const first = failureSummary(output, 1).trim().split('\n')[0]?.slice(0, 200);
  const where = o.scope ? `${o.scope}: ` : '';
  // An earlier test-gate isolation can leave baseRed set when the build gate fails, so the build gate claims a red base only when it was isolated itself.
  const red = unfixedGate === gate || (gate === 'test' && baseRed === true);
  const head = `${where}${what} — not deploying; the target stays on the previous release${first ? ` (${first})` : ''}`;
  return withFix(
    head,
    red
      ? `\`${base}\` fails its ${gate} hook with nothing merged, so no verified branch is at fault: fix it on \`${base}\`, or run the ${gate} hook in the release checkout`
      : `fix the failing ${gate === 'test' ? 'tests' : 'build'} on the verified branch, or run the ${gate} hook in the release checkout`,
  );
}

/** The `crew doctor` line for the isolation bound and loop guard (CREW-2777). */
export function selfRepairLine(maxCandidates: number | undefined): string {
  const cap = maxCandidates ?? DEFAULT_ISOLATE_MAX_CANDIDATES;
  return cap === 0
    ? 'culprit isolation is off (release.isolateFailures.maxCandidates: 0); a failed gate files an alert'
    : `culprit isolation bisects up to ${cap} merged branches (a larger failing batch is shrunk to the oldest ${cap}, and the next batch is capped at ${cap} until a release ships); a ticket handed back twice after a push escalates with an alert when the same check fails again (or after three laps)`;
}

const isolateCap = (o: ReleaseRunOptions): number =>
  o.repo.release.isolateFailures?.maxCandidates ?? DEFAULT_ISOLATE_MAX_CANDIDATES;

/** The scope's own failure-alert tickets first: their branches are the likeliest fix for a red base (CREW-4215). */
function alertsFirst(o: ReleaseRunOptions, merges: MergeCandidate[]): MergeCandidate[] {
  const headlines = new Set(o.scope ? gateFailureHeadlines(o.scope) : []);
  const isAlert = (c: MergeCandidate): boolean => headlines.has(c.ticket.title ?? '');
  return [...merges.filter(isAlert), ...merges.filter((c) => !isAlert(c))];
}

/** Branches built alone when the batch failed the same way the base does (CREW-4447). */
const RED_BASE_PROBES = 3;

type HookRun = NonNullable<Awaited<ReturnType<typeof hook>>>;

/** How a hook failed, with what differs between two runs of the same failure (times, counts, pids) blanked. */
const failureSignature = (r: Pick<HookRun, 'code' | 'output'>): string =>
  `${r.code}\n${lastLines(r.output, HOOK_FAILURE_TAIL_LINES).replace(/0x[0-9a-f]+|\d+(?:\.\d+)?/gi, '#')}`;

/**
 * The hook fails on the base with nothing merged (CREW-3774): no verified
 * branch is to blame, so none is handed back and every ticket stays verified.
 * A branch that makes the hook pass is the fix, though, and it may be one the
 * batch left out, so deferred branches are put back first and the whole release
 * runs again with them (CREW-4215). With nothing deferred, search for the
 * branches that make it pass and ship them with whichever others still pass
 * beside them; the rest wait for the base to be green. Returns the release
 * without the branches left out, or `{ tried }` when no branch fixes it (the
 * caller then files the one alert for the failing base).
 *
 * A broken machine fails the base too, and every branch then "fixes" it once it
 * is mended (CREW-4447). So the base is gated once more before anything is
 * searched, and again before a found fix is believed; if it passes, the whole
 * batch is gated once instead.
 *
 * Nor may a machine that stays broken cost a gate per branch, whatever it
 * prints. The search is bounded either way: `RED_BASE_PROBES` branches when the
 * batch failed the way the base does, otherwise a halving, the branch it ends
 * at, and the batch without that branch. Finding nothing sets `unfixedGate`,
 * which counts toward the ship's stand-down.
 *
 * Known misses (CREW-4519, accepted to keep that bound): a fix hidden behind two
 * broken branches. One broken branch is enough in two cases. If its failure has
 * the base's signature, the batch looks unchanged and a fix after the first
 * `RED_BASE_PROBES` branches is never tried. If the hook's last lines differ
 * between runs or with what is merged, the halving ends at the first branch. The
 * failure alert's own branch is merged first, so it is found in every case.
 */
async function redBase(
  o: ReleaseRunOptions,
  name: 'build' | 'test',
  failed: Pick<HookRun, 'code' | 'output'>,
  baseRun: HookRun,
  applied: MergeCandidate[],
  preMerge: string,
  head: string,
  decision: ReleaseDecision,
  fresh: ReturnType<typeof refreshBase>,
  releaseBranch: string | undefined,
  rounds: number,
): Promise<ReleaseOutcome | { tried: string; baseRed: true; unfixedGate?: 'test' | 'build' }> {
  const base = o.repo.branch.base;
  const tried = `Isolation found no culprit: the ${name} hook also fails on the base alone, without ${applied.length === 1 ? applied[0]!.branch : `any of the ${applied.length} merged branches`}, so there is no branch to hand back. Every verified ticket stays verified.`;
  o.emit.warn(`${name} fails on ${base} with no branch merged — not blaming any verified branch`);
  const baseFailure = failureSignature(baseRun);
  const unchanged = failureSignature(failed) === baseFailure;
  const baseRecovered = async (): Promise<boolean> => {
    gitOk(o.cwd, ['reset', '--hard', preMerge]);
    const r = await hook(o, name);
    return !r || r.code === 0;
  };
  const wholeBatch = (): Promise<ReleaseOutcome> => {
    o.emit.warn(`${name} passes on ${base} now, so the earlier failure was not ${base}'s — gating the whole batch once`);
    gitOk(o.cwd, ['reset', '--hard', preMerge]);
    return mergeAndRelease(o, decision, fresh, releaseBranch, rounds + 1);
  };
  if (await baseRecovered()) return wholeBatch();
  if (o.batch?.left.length) {
    const left = o.batch.left.splice(0);
    o.batch.deferred.splice(0);
    delete o.batch.window;
    o.emit.emit(`putting the ${left.length} deferred branch${left.length === 1 ? '' : 'es'} back in the batch — the fix for ${base} may be among them`);
    gitOk(o.cwd, ['reset', '--hard', preMerge]);
    const widened = alertsFirst(o, [...decision.merges, ...left]);
    return { ...await mergeAndRelease(o, { ...decision, merges: widened }, fresh, releaseBranch, rounds), baseRed: true };
  }
  /** The hook's run on the base plus `group`; null when the group does not merge. */
  const gate = async (group: MergeCandidate[]): Promise<Pick<HookRun, 'code' | 'output'> | null> => {
    gitOk(o.cwd, ['reset', '--hard', preMerge]);
    for (const c of group) if (mergeFailed(mergeOne(o, c))) return null;
    return await hook(o, name) ?? { code: 0, output: '' };
  };
  const passes = async (group: MergeCandidate[]): Promise<boolean> => (await gate(group))?.code === 0;
  const ordered = alertsFirst(o, applied);
  const keep: MergeCandidate[] = [];
  if (unchanged) {
    o.emit.warn(`${name} fails the same way with and without the batch — trying at most ${RED_BASE_PROBES} branches alone`);
    for (const c of ordered.slice(0, RED_BASE_PROBES)) {
      if (await passes([c])) { keep.push(c); break; }
    }
  } else {
    // The batch changed how it fails, so a fix may be in it. The shortest
    // merge-ordered prefix that no longer fails the base's way ends at it.
    let lo = 1, hi = ordered.length;
    let first: Awaited<ReturnType<typeof gate>> | undefined;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      const r = await gate(ordered.slice(0, mid));
      if (mid === 1) first = r;
      if (r && r.code !== 0 && failureSignature(r) === baseFailure) lo = mid + 1; else hi = mid;
    }
    const found = ordered[hi - 1]!;
    const others = ordered.filter((c) => c !== found);
    // A prefix of one is that branch alone, so it is not gated twice.
    const alone = hi === 1 && first !== undefined ? first : await gate([found]);
    if (alone?.code === 0) keep.push(found);
    // A broken branch can hide where the fix is: then everything but it.
    else if (others.length && await passes(others)) keep.push(...others);
  }
  if (!keep.length) {
    gitOk(o.cwd, ['reset', '--hard', head]);
    return { tried, baseRed: true, unfixedGate: name };
  }
  if (await baseRecovered()) return wholeBatch();
  // The others join in halves, so one broken branch among many costs a few gates, not one each.
  const grow = async (group: MergeCandidate[]): Promise<void> => {
    if (!group.length) return;
    if (await passes([...keep, ...group])) { keep.push(...group); return; }
    if (group.length === 1) return;
    const mid = Math.ceil(group.length / 2);
    await grow(group.slice(0, mid));
    await grow(group.slice(mid));
  };
  await grow(ordered.filter((c) => !keep.includes(c)));
  o.emit.emit(`${keep.map((c) => c.branch).join(', ')} make the ${name} hook pass on a red ${base} — releasing ${keep.length === 1 ? 'it' : 'them'}, the rest stay verified`);
  gitOk(o.cwd, ['reset', '--hard', preMerge]);
  const rest = decision.merges.filter((c) => !applied.includes(c) || keep.includes(c));
  const retried = await mergeAndRelease(o, { ...decision, merges: rest }, fresh, releaseBranch, MAX_ISOLATE_ROUNDS);
  return { ...retried, isolation: retried.isolation ?? tried, baseRed: true };
}

/**
 * Find the branch a failing batch owes its failure to with a few gate runs
 * instead of one per branch (CREW-3872). `applied` is in merge order and is
 * known to fail as a whole while the base alone passes.
 *
 * 1. The smallest merge-ordered prefix that fails ends at the owner; each step
 *    halves the range, so n branches cost ceil(log2 n) gates.
 * 2. The owner alone: a failure there is a solo culprit (one more gate).
 * 3. Otherwise it fails only beside an earlier branch, and a second bisection
 *    over the earlier branches names the sibling.
 *
 * A single culprit costs at most ceil(log2 n) + 1 gates; an interaction at most
 * 2·ceil(log2 n) + 2. A merge conflict inside a group counts as passing, the
 * way an unbuildable group always has. Null when nothing could be pinned down.
 */
async function bisectCulprit(
  o: ReleaseRunOptions, name: 'build' | 'test', applied: MergeCandidate[], output: string, preMerge: string,
): Promise<{ c: MergeCandidate; how: 'solo' | 'pair'; sibling?: MergeCandidate; output: string } | null> {
  const gate = async (group: MergeCandidate[]): Promise<{ failed: boolean; output: string }> => {
    gitOk(o.cwd, ['reset', '--hard', preMerge]);
    for (const c of group) if (mergeFailed(mergeOne(o, c))) return { failed: false, output: '' };
    const r = await hook(o, name);
    return { failed: !!r && r.code !== 0, output: r?.output ?? '' };
  };
  let lo = 1, hi = applied.length, tail = output;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const g = await gate(applied.slice(0, mid));
    if (g.failed) { hi = mid; tail = g.output; } else lo = mid + 1;
  }
  const owner = applied[hi - 1]!;
  if (hi === 1) return { c: owner, how: 'solo', output: tail };
  const alone = await gate([owner]);
  if (alone.failed) return { c: owner, how: 'solo', output: alone.output };
  const earlier = applied.slice(0, hi - 1);
  let from = 1, to = earlier.length;   // earlier[0..to) + owner fails; the sibling is earlier[m - 1]
  while (from < to) {
    const mid = Math.floor((from + to) / 2);
    const g = await gate([...earlier.slice(0, mid), owner]);
    if (g.failed) { to = mid; tail = g.output; } else from = mid + 1;
  }
  const sibling = earlier[to - 1]!;
  // Two or more earlier branches: the pair itself must fail, or the failure
  // needs three or more branches together and blaming one would be a guess.
  if (earlier.length > 1) {
    const pair = await gate([sibling, owner]);
    if (!pair.failed) return null;
    tail = pair.output;
  }
  return { c: owner, how: 'pair', sibling, output: tail };
}

/**
 * A combined `test`/`build` just failed with several branches merged: find the
 * branch(es) responsible (CREW-1581, see build-failure.ts). Returns the
 * outcome of re-running the release WITHOUT them, or null when nothing could
 * be pinned down (isolation off, over the cap, every
 * branch passes alone) — the caller then fails the release exactly as before.
 *
 * The checkout is rewound to `preMerge` either way, so a null return is
 * followed by the caller's own failure handling on a tree that is no worse
 * than a plain failure left it... except that the merges are gone, which the
 * failure path never relied on (the next cycle re-merges from the board).
 */
async function isolateAndRetry(
  o: ReleaseRunOptions,
  name: 'build' | 'test',
  failed: HookRun,
  merged: MergeCandidate[],
  preMerge: string,
  decision: ReleaseDecision,
  fresh: ReturnType<typeof refreshBase>,
  releaseBranch: string | undefined,
  rounds: number,
): Promise<ReleaseOutcome | { tried: string; baseRed?: true; unfixedGate?: 'test' | 'build' } | null> {
  const { output } = failed;
  const applied = merged.filter((c) => c.sha && c.branch);
  const cap = isolateCap(o);
  if (o.dryRun || !preMerge || applied.length < 1 || cap === 0) return null;
  const head = headSha(o.cwd);
  // The files of the combined tree that failed, to resolve the paths it printed.
  const tree = (gitOk(o.cwd, ['ls-tree', '-r', '--name-only', 'HEAD']) ?? '').split('\n').filter(Boolean);

  // 0. Does the hook fail on the base with none of the verified branches
  // merged? Then no branch broke it, and blaming one only sends a branch that
  // builds fine back through the lanes (CREW-3774). Asked before any shrink:
  // a branch the shrink would leave out may be the fix (CREW-4215).
  gitOk(o.cwd, ['reset', '--hard', preMerge]);
  const baseRun = await hook(o, name);
  if (baseRun && baseRun.code !== 0) {
    return redBase(o, name, failed, baseRun, applied, preMerge, head, decision, fresh, releaseBranch, rounds);
  }

  // Too many branches to bisect cheaply (CREW-3872): rather than give up and
  // let the batch grow, try the oldest `cap` on their own, in this release.
  // Where the failure names files only one branch changed, that is still
  // cheaper, so it goes first. The newer branches stay verified.
  if (applied.length > cap) {
    const named = failingPaths(output, o.cwd);
    const changed = (c: MergeCandidate): Set<string> => new Set(
      (gitOk(o.cwd, ['diff', '--name-only', `${preMerge}...${c.branch}`]) ?? '').split('\n').filter(Boolean),
    );
    if (!culpritByFiles(applied.map((c) => ({ c, changed: changed(c) })), named, tree)) {
      const { decision: smaller, left } = trimBatch(decision, cap);
      noteDeferred(o, left, 'shrunk', cap);
      for (const c of left) {
        if (!o.onUnclaim || o.dryRun) break;
        try { await o.onUnclaim(c.ticket); } catch { /* the ticket stays with the release seat until the next stamp */ }
      }
      gitOk(o.cwd, ['reset', '--hard', preMerge]);
      return mergeAndRelease(o, smaller, fresh, releaseBranch, rounds);
    }
  }

  // 1. The failure names files. Cheap: nothing is rebuilt.
  const withFiles = applied.map((c) => ({
    c,
    changed: new Set(
      (gitOk(o.cwd, ['diff', '--name-only', `${preMerge}...${c.branch}`]) ?? '').split('\n').filter(Boolean),
    ),
  }));
  const culprits: Array<{ c: MergeCandidate; how: 'files' | 'solo' | 'pair'; output: string; paths: string[]; sibling?: MergeCandidate }> = [];
  const byFile = culpritByFiles(withFiles, failingPaths(output, o.cwd), tree);
  if (byFile) {
    o.emit.warn(`${name} failed; its output names files only ${byFile.c.branch} changed — treating it as the culprit`, { ticket: byFile.c.ticket.issue_id });
    culprits.push({ c: byFile.c, how: 'files', output, paths: failingPaths(output, o.cwd) });
  } else if (applied.length === 1) {
    // The combined tree is the base plus this one branch, and the base alone
    // passed (step 0), so the branch is the culprit: building it alone again
    // would only repeat this run. The usual case is a clean textual merge that
    // breaks at runtime against work that landed on the base after the branch
    // was cut (CREW-2208).
    const only = applied[0]!;
    o.emit.warn(`${name} failed with only ${only.branch} merged and passes without it — treating it as the culprit`, { ticket: only.ticket.issue_id });
    culprits.push({ c: only, how: 'solo', output, paths: failingPaths(output, o.cwd) });
  } else {
    // 2. Bisect (CREW-3872): the smallest merge-ordered prefix that fails ends
    // at the culprit, so a handful of gates settles what one gate per branch
    // used to.
    o.emit.warn(`${name} failed with ${applied.length} branches merged — bisecting to find the culprit`);
    const found = await bisectCulprit(o, name, applied, output, preMerge);
    if (found) {
      o.emit.warn(
        found.how === 'solo'
          ? `${found.c.branch} fails the ${name} hook on its own`
          : `${found.c.branch} fails the ${name} hook together with ${found.sibling!.branch}`,
        { ticket: found.c.ticket.issue_id },
      );
      culprits.push({ ...found, paths: failingPaths(found.output, o.cwd) });
    }
  }

  gitOk(o.cwd, ['reset', '--hard', preMerge]);
  if (culprits.length === 0) {
    o.emit.warn('no single branch could be blamed — failing the release as a whole');
    gitOk(o.cwd, ['reset', '--hard', head]);
    return { tried: `Isolation found no culprit: bisecting the ${applied.length} merged branches named no single branch, and no pair among them, that fails the ${name} hook.` };
  }
  const out = new Set(culprits.map((x) => x.c.ticket.id));
  const rest = decision.merges.filter((c) => !out.has(c.ticket.id));
  // The squash merges are replayed from scratch. A still-red release may
  // isolate once more (a second culprit); past MAX_ISOLATE_ROUNDS it fails
  // normally.
  const retried = await mergeAndRelease(o, { ...decision, merges: rest }, fresh, releaseBranch, rounds + 1);
  return {
    ...retried,
    buildCulprits: [...culprits.map((x) => {
      const ex = failureExcerpt(x.output, x.paths, HOOK_FAILURE_TAIL_LINES);
      const tip = gitOk(o.cwd, ['rev-parse', x.c.branch!])?.trim();
      const logPath = saveGateOutput(x.c.ticket.issue_tag ?? x.c.ticket.issue_id, name, x.output);
      return {
        ticket: x.c.ticket, branch: x.c.branch!, hook: name, tail: ex.text, how: x.how, cwd: o.cwd,
        pathCentered: ex.pathCentered, ...(logPath ? { outputPath: logPath } : {}),
        ...(tip ? { tip } : {}),
        failingFiles: x.paths,
        inBranch: x.paths.length === 0 ? null : x.paths.some((p) => filesNamed(p, tree).some((f) => withFiles.find((w) => w.c === x.c)?.changed.has(f))),
        ...(x.sibling ? { sibling: { key: x.sibling.ticket.issue_tag ?? x.sibling.ticket.issue_id, branch: x.sibling.branch! } } : {}),
      };
    }), ...(retried.buildCulprits ?? [])],
  };
}

/**
 * The merge-and-release body of `runRelease`: everything from the squash-merges
 * onward. `releaseBranch` is the temporary branch the release was cut on, when
 * there is one (CREW-1383); its push is then `<releaseBranch>:<base>`.
 */
async function mergeAndRelease(
  o: ReleaseRunOptions,
  decision: ReleaseDecision,
  fresh: ReturnType<typeof refreshBase>,
  releaseBranch?: string,
  isolationRounds = 0,
): Promise<ReleaseOutcome> {
  const flakeLog: GateFlake[] = o.flakeLog ?? [];
  const outcome = await mergeAndReleaseBody({ ...o, flakeLog }, decision, fresh, releaseBranch, isolationRounds);
  return flakeLog.length ? { ...outcome, flakes: [...flakeLog] } : outcome;
}

async function mergeAndReleaseBody(
  o: ReleaseRunOptions,
  decision: ReleaseDecision,
  fresh: ReturnType<typeof refreshBase>,
  releaseBranch?: string,
  isolationRounds = 0,
): Promise<ReleaseOutcome> {
  o.emit.enter('merge');
  // Where the base stood before any candidate merged, so a failed combined
  // build can be replayed branch by branch (CREW-1581).
  const preMerge = o.dryRun ? '' : headSha(o.cwd);
  const merged: MergeCandidate[] = [];
  const conflicts: ConflictFailure[] = [];
  // `never-built` candidates: no branch here, and the key names no commit on
  // the base either. Carried out rather than only logged, same reasoning as
  // `conflicts` — reported once per cycle forever otherwise (ISSUE-379). The
  // caller turns this into work on the board; see stranded-verified.ts.
  const unbuildable: MergeCandidate[] = [];
  let applied = 0;
  // What culprit isolation tried when it found nobody (CREW-2777), for the alert.
  let isolation: string | undefined;
  let baseRed: boolean | undefined;
  let unfixedGate: 'test' | 'build' | undefined;
  for (const c of decision.merges) {
    if (!c.branch || c.mergedSha) {
      if (c.skipReason === 'already-released') {
        o.emit.emit(
          `verified and already released (on the base as ${c.mergedSha?.slice(0, 7)}), waiting to be stamped`,
          { ticket: c.ticket.issue_id },
        );
      } else if (c.skipReason === 'already-merged') {
        o.emit.emit(
          `verified and already merged${c.mergedSha ? ` (on the base as ${c.mergedSha.slice(0, 7)})` : ''}, waiting on a successful release`,
          { ticket: c.ticket.issue_id },
        );
      } else {
        o.emit.emit('verified but has no branch and nothing on the base carries it — nothing to merge', { ticket: c.ticket.issue_id });
        // Not flagged on a stale view: with the fetch failed, the branch may
        // exist on the remote and this ship simply cannot see it.
        if (fresh.ok && fresh.stale) {
          o.emit.warn('not flagging as stranded — the remote could not be fetched, so the branch may exist there', { ticket: c.ticket.issue_id });
        } else unbuildable.push(c);
      }
      continue;
    }
    if (o.onClaim && !o.dryRun) {
      try { await o.onClaim(c.ticket); }
      catch (e) { o.emit.warn(`could not assign the ticket to the release seat: ${(e as Error).message}`, { ticket: c.ticket.issue_id }); }
    }
    const r = mergeOne(o, c);
    if (o.onUnclaim && !o.dryRun && typeof r === 'object' && ('conflict' in r || 'error' in r)) {
      try { await o.onUnclaim(c.ticket); }
      catch (e) { o.emit.warn(`could not hand the ticket back from the release seat: ${(e as Error).message}`, { ticket: c.ticket.issue_id }); }
    }
    if (typeof r === 'object' && 'conflict' in r) { conflicts.push(r.conflict); continue; }
    if (typeof r === 'object' && 'error' in r) continue;   // not a conflict: stays verified, retried next pass (CREW-2954)
    if (typeof r === 'object' && r.applied) {
      applied++;
      c.sha = r.sha;
    }
    merged.push(c);
  }

  // The first ticket of a new repository adds `.crew.yaml` itself, so the
  // config read before the merge is the defaults (local mode, no gate, no
  // versioning). Re-read it from the merged tree (CREW-2925).
  if (applied > 0 && !o.dryRun && !o.mergeOnly && o.reloadRepo) {
    const changed = gitOk(o.cwd, ['diff', '--name-only', preMerge, 'HEAD', '--', ...REPO_CONFIG_FILENAMES]);
    if (changed) {
      try {
        const next = o.reloadRepo(o.cwd);
        if (next) {
          o = { ...o, repo: next };
          o.emit.emit(`${changed.split('\n')[0]} changed in this release — continuing under the merged contract`);
        }
      } catch (e) {
        if (o.contractRefusal) throw new Error(`${o.contractRefusal}; the merged contract is also refused: ${(e as Error).message}`);
        o.emit.warn(`could not re-read the merged repo config: ${(e as Error).message}; releasing under the earlier one`);
      }
    } else if (o.contractRefusal) {
      throw new Error(`${o.contractRefusal}; nothing merged replaces it`);
    }
  }

  if (o.mergeOnly) {
    o.emit.emit(`merge only: ${merged.length} branch(es) merged, not releasing`);
    return { merged, conflicts, unbuildable, deployed: false, stopped: 'merge only', decision };
  }

  o.emit.enter('release');
  const head = o.dryRun ? decision.head : headSha(o.cwd);
  if (merged.length === 0 && decision.upToDate && !o.force) {
    const re = await reconfirmLastRelease(o, decision);
    if (re) {
      return {
        merged, conflicts, unbuildable, deployed: false, version: re.version, confirmed: re.confirmed || undefined,
        stampFrom: re.from, stopped: 'nothing to release', decision,
        ...(re.ci ? { ci: re.ci } : {}), ...(re.ciGreen ? { ciGreen: true } : {}),
      };
    }
    o.emit.note('nothing to release');
    return { merged, conflicts, unbuildable, deployed: false, stopped: 'nothing to release', decision };
  }

  // Nothing merged, and no tag to measure against.
  //
  // `upToDate` is `lastReleased === head`, so a repo that has never been
  // tagged reports "not up to date" forever — there is no marker saying what
  // shipped. That is indistinguishable from genuinely-unshipped work, and the
  // release proceeded on it: an untagged repo with `versioning: none` ran its
  // full test suite and build on EVERY cycle, every two minutes, merging
  // nothing and stamping nothing. The test gate exists to protect a release;
  // with nothing merged and no marker, there is no release to protect.
  //
  // A repo that will legitimately never tag (`versioning: none`) therefore
  // releases exactly when something merges, which is the only moment it can
  // have anything to do.
  //
  // Except a verified ticket already squashed onto that untagged base: it is
  // work waiting for its first release, not nothing (CREW-2925).
  const waiting = decision.merges.some((c) => c.skipReason === 'already-merged' && c.mergedSha);
  if (merged.length === 0 && decision.unseeded && !waiting && !o.force) {
    o.emit.emit(
      `nothing merged, and ${o.repo.branch.base} carries no release tag to compare against — ` +
        'nothing to release',
    );
    return { merged, conflicts, unbuildable, deployed: false, stopped: 'nothing merged and no release marker', decision };
  }

  // Branches were merged, but none of them wrote a commit and nothing else was
  // waiting: every one was already contained in the base. There is nothing to
  // version, build, deploy or tag — the work is live already, under whatever
  // release carried it.
  //
  // Their tickets DO still have to be stamped, which is why this returns
  // `alreadyLive` rather than simply stopping. Cutting a version whose entire
  // diff is its own version bump, purely to have something to stamp against,
  // is what produced two empty releases (ISSUE-342).
  if (applied === 0 && merged.length > 0 && decision.upToDate && !o.force) {
    // The branches survive until the stamp, so a ci_* release whose confirm
    // timed out comes back through here rather than the case above. Their work
    // is in the last tag but not necessarily live yet: confirm before stamping.
    if (canReconfirm(o, decision)) {
      const re = await confirmLastRelease(o, decision);
      if (!re.confirmed) {
        return { merged, conflicts, unbuildable, deployed: false, stopped: 'release not yet confirmed live', decision };
      }
    }
    o.emit.emit(
      `nothing to release — ${merged.length} branch(es) were already contained in ` +
        `${o.repo.branch.base}; stamping without cutting a version`,
    );
    return {
      merged, conflicts, unbuildable, deployed: false, alreadyLive: true,
      version: decision.lastTag?.replace(/^v/, ''),
      stopped: 'already contained in the base branch', decision,
    };
  }
  if (merged.length === 0 && decision.upToDate && o.force) {
    o.emit.emit('forced: nothing new merged and nothing unreleased, releasing anyway');
  }

  const nothingToDeploy = o.repo.release.mode === 'integrate' && !o.repo.hooks.deploy;
  if (o.isDeployCommand && nothingToDeploy) {
    o.emit.emit(
      `${hookLabel(o.repo, 'test')} skipped — release.mode is integrate with no deploy hook, ` +
        `so this "crew deploy" run has nothing to ship`,
    );
  }

  // The release checkout is the operator's primary checkout, which nobody
  // installed dependencies into unless they happened to do it by hand — a
  // freshly added repo has no node_modules, so every test-gate file died with
  // ERR_MODULE_NOT_FOUND and the release looked like a test failure forever
  // (CREW-1323). Run the repo's own setup hook (same command a ticket worktree
  // gets) before anything that needs the toolchain. A failure here stops the
  // release as `setup failed` rather than masquerading as a failed test gate.
  const gatesNeedSetup = (!o.skipTests && o.repo.hooks.test && !(o.isDeployCommand && nothingToDeploy)) ||
    o.repo.hooks.build;
  if (o.repo.hooks.setup && gatesNeedSetup) {
    if (o.dryRun) o.emit.emit(`would run setup: ${hookLabel(o.repo, 'setup')}`);
    else {
      const r = await hook(o, 'setup');
      if (r && r.code !== 0) {
        o.emit.error(withFix(`setup FAILED (exit ${r.code}) — not testing or deploying; the target stays on the previous release`, '`crew doctor`'));
        return { merged, conflicts, unbuildable, deployed: false, stopped: 'setup failed', decision, hookFailure: hookFailure(o, 'setup', r.output) };
      }
      if (r && o.setupLog) o.setupLog.passed = true;
    }
  }

  const testGateRuns = !(o.isDeployCommand && nothingToDeploy) && !o.skipTests && !!o.repo.hooks.test;
  const buildGateRuns = !!o.repo.hooks.build;
  // CREW-3865: with `release.parallelGates` the version is cut first and the
  // two gates run together. A dry run only describes the steps, so it keeps
  // the sequential order.
  const parallelGates = !!o.repo.release.parallelGates && testGateRuns && buildGateRuns && !o.dryRun;

  // Read off the BRANCHES, before the squash flattened them — not out of the
  // merged history, where the crew's own commit subject has replaced them.
  const size: 'major' | 'minor' | 'patch' =
    merged.some((m) => m.bump === 'minor') ? 'minor' : 'patch';
  const majorRequested = merged.some((m) => m.majorRequested);
  // Where `base` stood before the Release commit, so a failed build can
  // take that commit back (CREW-1326).
  let preBump = '';
  let version: string | undefined;
  const cutVersion = async (): Promise<void> => {
    if (majorRequested) {
      o.emit.warn('a branch asked for a MAJOR bump — honoured as minor; major is the operator\'s call');
    }
    preBump = headSha(o.cwd);
    version = (await bump(o, size)) ?? undefined;
    if (!version && o.dryRun && o.repo.hooks.bump) {
      o.emit.emit('would then commit the version bump and changelog');
    } else if (version) {
      writeChangelog(o, version, merged.flatMap((m) => m.entries));
      if (!o.dryRun) {
        git(o.cwd, ['add', '-A']);
        git(o.cwd, ['commit', '-m', `Release ${o.repo.release.tag ? renderTag(o.repo.release.tag, version) : version}`]);
      } else {
        o.emit.emit(`would commit the version bump and changelog`);
      }
    }
  };
  // The Release commit must not outlive the release it describes: left
  // in place, every failed cycle stacked another bump on the base
  // branch and the eventual real release skipped version numbers. The
  // merge commits stay (they are verified work); only the bump goes.
  const dropVersionCommit = (): void => {
    if (version && !o.dryRun && headSha(o.cwd) !== preBump) {
      git(o.cwd, ['reset', '--hard', preBump]);
      o.emit.warn(`dropped the unreleased version commit for ${version} (reset ${o.repo.branch.base} to ${preBump.slice(0, 8)}) so a retry starts clean`);
    }
  };

  type GateRun = Awaited<ReturnType<typeof hook>>;
  /** After the test hook ran: rerun, isolate, and fail the release, or return undefined to go on. */
  const settleTest = async (first: GateRun): Promise<ReleaseOutcome | undefined> => {
    let r = first;
    if (r && r.code !== 0 && !o.dryRun) r = await rerunOnce(o, 'test', r);
    if (r && r.code !== 0 && isolationRounds < MAX_ISOLATE_ROUNDS) {
      const out = await isolateAndRetry(o, 'test', r, merged, preMerge, decision, fresh, releaseBranch, isolationRounds);
      if (out && 'tried' in out) { isolation = out.tried; baseRed = out.baseRed; unfixedGate = out.unfixedGate; }
      else if (out) return out;
    }
    if (r && r.code !== 0) {
      o.emit.error(gateRedAlert(o, 'test gate FAILED', baseRed, unfixedGate, r.output));
      // Before the sha is read: the failure is keyed to the composition that
      // was tested, which must not include a version commit that is gone.
      if (parallelGates) dropVersionCommit();
      const sha = headSha(o.cwd);
      const count = o.state?.noteTestGateFailed?.(sha, !releaseBranch) ?? 1;
      const gateRed = count >= GATE_RED_AFTER && !o.state?.testGateReported?.(sha)
        ? { sha, count, hook: hookLabel(o.repo, 'test'), tail: lastLines(r.output, 15) }
        : undefined;
      const composition: GateComposition = {
        head: sha, base: preMerge,
        branches: merged.filter((c) => c.branch).map((c) => ({
          key: c.ticket.issue_tag ?? c.ticket.issue_id, branch: c.branch!, tip: resolve(o.cwd, c.branch!) ?? '',
        })),
      };
      const hookFailure = {
        hook: 'test', label: hookLabel(o.repo, 'test'), tail: failureSummary(r.output, HOOK_FAILURE_TAIL_LINES),
      };
      return { merged, conflicts, unbuildable, deployed: false, stopped: 'tests failed', decision, gateRed, hookFailure, composition, ...(isolation ? { isolation } : {}), ...(baseRed ? { baseRed } : {}), ...(unfixedGate ? { unfixedGate } : {}) };
    }
    o.state?.clearTestGateFailed?.();
    return undefined;
  };
  /** After the build hook ran: rerun, isolate, and fail the release, or return undefined to go on. */
  const settleBuild = async (first: GateRun): Promise<ReleaseOutcome | undefined> => {
    let r = first;
    if (r && r.code !== 0) r = await rerunOnce(o, 'build', r);
    if (r && r.code !== 0 && isolationRounds < MAX_ISOLATE_ROUNDS) {
      const out = await isolateAndRetry(o, 'build', r, merged, preMerge, decision, fresh, releaseBranch, isolationRounds);
      if (out && 'tried' in out) { isolation = out.tried; baseRed = out.baseRed; unfixedGate = out.unfixedGate; }
      else if (out) return out;
    }
    if (r && r.code !== 0) {
      o.emit.error(gateRedAlert(o, 'build failed', baseRed, unfixedGate, r.output));
      dropVersionCommit();
      return { merged, conflicts, unbuildable, version, deployed: false, stopped: 'build failed', decision, hookFailure: hookFailure(o, 'build', r.output), ...(isolation ? { isolation } : {}), ...(baseRed ? { baseRed } : {}), ...(unfixedGate ? { unfixedGate } : {}) };
    }
    return undefined;
  };

  if (parallelGates) {
    o.emit.emit(`release.parallelGates: cutting the version, then running the ${hookLabel(o.repo, 'test')} and ${hookLabel(o.repo, 'build')} gates together`);
    await cutVersion();
    const [testRun, buildRun] = await Promise.all([hook(o, 'test'), hook(o, 'build')]);
    // Both gates have finished before either failure is handled: rerun and
    // isolation rewrite the checkout, which a hook still running would read.
    // The test failure goes first, so two failures make one alert.
    const testOut = await settleTest(testRun);
    if (testOut) return testOut;
    const buildOut = await settleBuild(buildRun);
    if (buildOut) return buildOut;
  } else {
    if (testGateRuns) {
      if (o.dryRun) o.emit.emit(`would run the test gate: ${hookLabel(o.repo, 'test')}`);
      else {
        const testOut = await settleTest(await hook(o, 'test'));
        if (testOut) return testOut;
      }
    }
    await cutVersion();
    if (buildGateRuns) {
      if (o.dryRun) {
        o.emit.emit(`would run: ${hookLabel(o.repo, 'build')}`);
        if (applied >= 1) {
          o.emit.emit(
            `if it fails, would find the one of ${applied} merged branches that broke it (by the files it names, ` +
              `else by bisecting up to ${isolateCap(o)} branches), hand that back to the dev lane and ship the rest`,
          );
        }
      } else {
        const buildOut = await settleBuild(await hook(o, 'build'));
        if (buildOut) return buildOut;
      }
    }
  }

  // Another ship may have released while this one was testing and building. Its
  // push would be rejected, so look first as a cheap early exit (the push below
  // is what actually decides).
  if (releaseBranch && !o.dryRun) {
    const { remote, base } = o.repo.branch;
    if (fetchRemote(o.cwd, remote) && remoteBranchExists(o.cwd, remote, base)) {
      const moved = resolve(o.cwd, `${remote}/${base}`);
      if (moved && !isAncestor(o.cwd, moved, 'HEAD')) {
        o.emit.warn(`${remote}/${base} moved during the release — discarding it; the tickets stay verified and the next cycle retries`);
        return { merged, conflicts, unbuildable, version, deployed: false, decision, stopped: 'base branch moved during release' };
      }
    }
  }

  // Publish the release BEFORE deploying it (CREW-1400). What is deployed must
  // be a commit already on `<remote>/<base>`: the fast-forward push is the one
  // atomic serialization point between ships, so a ship that loses the race is
  // rejected here, with nothing deployed, instead of having shipped a build
  // `main` never carries. The fetch-and-check above is only an early exit; two
  // ships can both pass it, and only this push decides. After a successful push
  // a failing deploy does NOT unwind the base — the merge and version commit
  // are published, `deployFailedSha` is set, and `crew deploy` is the remedy.
  //
  // Merging a verified branch onto `base` has always been local-only — nothing
  // pushed it, so a repo whose release.mode never pushes anything else
  // (local, integrate) left every merge stranded on this one ship's disk,
  // and even ci_manual/ci_auto only pushed the release TAG, whose objects
  // reach the remote without moving `<remote>/<base>` itself. A repo with no
  // remote configured is never asked to push and this is never an error for
  // them. A failed push is a failed release, not a warning.
  if (!o.dryRun && o.stillHoldsLock && !(await o.stillHoldsLock())) {
    o.emit.error('the board lock is no longer held by this release — not pushing or deploying; the tickets stay verified');
    return { merged, conflicts, unbuildable, version, deployed: false, decision, stopped: 'release lock lost' };
  }
  if (remoteConfigured(o.cwd, o.repo.branch.remote)) {
    if (o.dryRun) {
      o.emit.emit(`would push ${o.repo.branch.base} to ${o.repo.branch.remote}`);
    } else {
      try {
        pushBranch(o.cwd, o.repo.branch.remote, releaseBranch ?? o.repo.branch.base, o.repo.branch.base);
        o.emit.note(`pushed ${o.repo.branch.base} to ${o.repo.branch.remote}`);
      } catch (e) {
        o.emit.error(
          `failed to push ${o.repo.branch.base} to ${o.repo.branch.remote} — ${(e as GitError).message}; not deploying`,
        );
        return {
          merged, conflicts, unbuildable, version, deployed: false, integrated: false, decision,
          stopped: 'base branch push failed',
          shipStop: `could not push ${o.repo.branch.base} to ${o.repo.branch.remote}: ${(e as GitError).message}`,
          ...(o.repoName && isPushRefusal((e as GitError).message) ? { causedBy: pushAuthKey(o.repoName) } : {}),
        };
      }
    }
  }

  if (o.repo.release.mode === 'ci_auto' || o.repo.release.mode === 'ci_manual' || o.repo.release.mode === 'pipeline') {
    try { await o.onBasePushed?.(merged); }
    catch (e) { o.emit.warn(`could not record merged tickets: ${(e as Error).message}`); }
  }

  let deployed = false;
  let integrated = false;
  if (o.repo.release.mode === 'integrate') {
    // Merging to the base branch WAS the release. Nothing to deploy, so
    // nothing to fail and nothing to verify — but the tickets are live and
    // must be stamped, which is what `integrated` carries.
    o.emit.emit('release.mode is integrate — merged and versioned; there is nothing to deploy');
    integrated = true;
  } else if (o.repo.release.mode === 'local' && o.repo.hooks.deploy) {
    if (o.dryRun) o.emit.emit(`would run: ${hookLabel(o.repo, 'deploy')}`);
    else if (o.stillHoldsLock && !(await o.stillHoldsLock())) {
      o.emit.error('the board lock is no longer held by this release — not deploying; run `crew deploy` once the other release has finished');
      return { merged, conflicts, unbuildable, version, deployed: false, decision, stopped: 'release lock lost' };
    } else {
      let r = await hook(o, 'deploy');
      if (r && r.code !== 0 && looksLikeTransientResolveFailure(r.output)) {
        o.emit.warn('deploy failed with what looks like a transient dependency-resolution glitch, not a real failure — retrying once');
        r = await hook(o, 'deploy');
      }
      // CREW-4902: nothing watches the lock while the hook runs (the board
      // lease is renewed by a timer in this process, so a ship that sleeps or
      // stalls past the TTL can lose it). Killing a deploy half-way is worse
      // than finishing it, so the hook is left to end and the loss is reported.
      if (o.stillHoldsLock && !(await o.stillHoldsLock())) {
        o.emit.error(
          'release lock lost during deploy — another ship may have taken the lock and deployed the same target at the same time; check the target before the next release',
        );
      }
      if (r && r.code !== 0) {
        o.emit.error(
          `deploy FAILED (exit ${r.code}) — the target may be partially deployed` +
            (remoteConfigured(o.cwd, o.repo.branch.remote) ? `; ${version ?? 'this release'} is already merged to ${o.repo.branch.remote}/${o.repo.branch.base} but NOT live — run \`crew deploy\`, do not re-release` : ''),
        );
        o.state?.noteDeployFailed(headSha(o.cwd));
        return { merged, conflicts, unbuildable, version, deployed: false, stopped: 'deploy failed', decision, hookFailure: hookFailure(o, 'deploy', r.output) };
      }
      deployed = true;
      o.state?.clearDeployFailed();
    }
  } else if (o.repo.release.mode === 'pipeline') {
    o.emit.emit('release.mode is pipeline — the pipeline builds and deploys to QA; the tickets are marked released to QA once the run passes and QA reports this commit');
  } else if (o.repo.release.mode !== 'local') {
    o.emit.emit(`release.mode is ${o.repo.release.mode} — CI takes it from here`);
  }

  // Tag AFTER a successful deploy, never before: a tag is the record that
  // this version shipped, and tagging a failed release would make the next
  // cycle believe it already had.
  let tag: string | undefined;
  if (!version && o.dryRun && o.repo.hooks.bump && o.repo.release.tag) {
    o.emit.emit(`would then tag using ${o.repo.release.tag}, with whatever version the hook printed`);
  } else if (version && o.repo.release.tag) {
    tag = renderTag(o.repo.release.tag, version);
    const at = o.dryRun ? head : headSha(o.cwd);
    if (o.dryRun) o.emit.emit(`would tag ${tag} at ${at.slice(0, 8)}`);
    else if (tagExists(o.cwd, tag)) o.emit.warn(`tag ${tag} already exists — not retagging`);
    else { createReleaseTag(o.cwd, tag, at, `Release ${tag}`); o.emit.note(`tagged ${tag}`); }
  }

  // For ci_manual/ci_auto the tag push IS the CI trigger, so it has to
  // happen AFTER the version commit but BEFORE the verify wait below starts
  // — otherwise `confirm` polls the whole timeout for a release nobody
  // asked CI to start. Every other mode pushes the tag too (CREW-1412), as the
  // marker other ships read, but only when a remote is configured and a
  // failure there is a warning. A repo with no remote is never asked to push.
  //
  // This is the first thing in the release phase that reaches the outside
  // world, so it gets the same treatment as the deploy hook: a failed push
  // is a failed release, not a warning — the version commit already landed
  // on the base branch, and something has to say the release did not
  // actually happen.
  const tagIsCiTrigger = o.repo.release.mode === 'ci_manual' || o.repo.release.mode === 'ci_auto';
  if (tag && (tagIsCiTrigger || remoteConfigured(o.cwd, o.repo.branch.remote))) {
    if (o.dryRun) {
      o.emit.emit(`would push tag ${tag} to ${o.repo.branch.remote}`);
    } else {
      try {
        pushTag(o.cwd, o.repo.branch.remote, tag);
        o.emit.note(`pushed tag ${tag} to ${o.repo.branch.remote}`);
      } catch (e) {
        const msg = `failed to push tag ${tag} to ${o.repo.branch.remote} — ${(e as GitError).message}`;
        if (tagIsCiTrigger) {
          o.emit.error(msg);
          return { merged, conflicts, unbuildable, version, tag, deployed, integrated, decision, stopped: 'tag push failed', shipStop: msg };
        }
        // Outside ci_* the tag is only the release marker other ships read
        // (CREW-1412); the release itself has already landed and deployed.
        o.emit.warn(`${msg}; other ships will not see this release marker`);
      }
    }
  }

  // `match: version` compares against what the released hook prints, which is
  // a version (e.g. `npm view <pkg> version`) — never the HEAD sha. Handing it
  // the sha made every ci_* release time out.
  const expected = o.repo.release.verify.match === 'version' && version ? version : o.dryRun ? head : headSha(o.cwd);
  const watch = newCiWatch(o, o.dryRun ? head : headSha(o.cwd), tag, version ?? '');
  const confirmed = await confirm(o, expected, watch);
  o.emit.emit(
    `release ${o.dryRun ? 'plan complete' : 'complete'}: ${merged.length} merged` +
      `${version ? `, ${version}` : ''}${tag ? `, tagged ${tag}` : ''}`,
    { data: { merged: merged.length, version, tag, deployed, integrated, confirmed } },
  );
  return { merged, conflicts, unbuildable, version, tag, deployed, integrated, confirmed, decision, ...ciOutcome(o, watch, confirmed) };
}

/**
 * Most consecutive fleet passes one `crew release --fleet` process runs
 * (CREW-3868): a fault that keeps producing "verified tickets waiting" must
 * not loop forever. Past it the process exits normally and the timer takes over.
 */
export const MAX_CONSECUTIVE_RELEASE_PASSES = 5;

/** Outcomes that count as "this pass released the repo"; every other one waits for the timer. */
const RELEASED_OUTCOMES: ReadonlySet<RepoReleaseSummary['outcome']> = new Set(['deployed', 'merged', 'integrated']);

/**
 * Run a fleet release pass, then another for each repo it released that already
 * has verified tickets waiting, until a pass finds none or the cap is reached.
 *
 * Tickets that become `verified` while a release runs wait for the next one, and
 * without this that next one started only when the timer fired. A repo whose pass
 * failed, was refused or merged nothing is never repeated (no tight retry loop),
 * a pause set during the release stops the repetition, and the "waiting" board
 * query is made only for repos that were actually released.
 *
 * `K` identifies one repo to release; `pass(undefined)` is the full first pass,
 * `pass(keys)` a repeat for just those repos.
 */
export async function runFleetPasses<K>(deps: {
  pass: (only: K[] | undefined) => Promise<Array<{ key: K; summary: RepoReleaseSummary }>>;
  waiting: (key: K) => Promise<number>;
  refused: () => boolean;
  describe: (key: K) => string;
  emit: (line: string) => void;
  cap?: number;
}): Promise<number> {
  const cap = deps.cap ?? MAX_CONSECUTIVE_RELEASE_PASSES;
  let passes = 0;
  let only: K[] | undefined;
  for (;;) {
    const results = await deps.pass(only);
    passes++;
    const released = results.filter((r) => RELEASED_OUTCOMES.has(r.summary.outcome));
    if (released.length === 0 || deps.refused()) return passes;
    const next: Array<{ key: K; count: number }> = [];
    for (const r of released) {
      const count = await deps.waiting(r.key);
      if (count > 0) next.push({ key: r.key, count });
    }
    if (next.length === 0) return passes;
    if (passes >= cap) {
      deps.emit(`release: ${cap} consecutive passes run with verified tickets still waiting — leaving the rest to the timer`);
      return passes;
    }
    for (const n of next) {
      deps.emit(`release: repeating ${deps.describe(n.key)} — ${n.count} verified ticket${n.count === 1 ? '' : 's'} waiting`);
    }
    only = next.map((n) => n.key);
  }
}
