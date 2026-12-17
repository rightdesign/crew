/**
 * crew.yaml — what this ship is, and what it is connected to.
 *
 * Two levels, because a ship is not a project (CREW_PRD §1.1, §15):
 *
 *   ship:   facts about this machine — the agent binary, the shell its hooks
 *           are written for, where state and logs go. One per file.
 *   routes: one entry per project this ship works. A **route** is
 *           `workspace/project` — one slice of one work source, bound to one
 *           local directory — and a machine may hold many at once.
 *
 * IDS ARE RESOLVED, NOT AUTHORED. A route names its workspace and project as
 * one slug pair; the uuids for the tracker's data models and the crew's rows
 * are discovered from that project and cached in the STATE tree, at
 * `<stateDir>/resolved/<workspace>/<project>.json` (`resolvedPathFor`,
 * below) — not in this file. `crew connect` (ISSUE-285) is what writes that
 * cache; it may also be filled in by hand. Keeping it out of `crew.yaml`
 * entirely, rather than in a distinct block within it, means the file a
 * person actually authors and diffs never carries ids that are derivable and
 * regenerable, and that nothing under it should be edited to change
 * behaviour, on its face.
 */

import { parseReviewSettings, type PrReviewSettings } from './pr-review.ts';
import { parseRowCells, type RepoRowCells } from './repo-row-settings.ts';
import type { RunnerKind, SandboxConfig } from './runner.ts';
import { readFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve, dirname, isAbsolute, join, basename } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { parse } from 'yaml';
import { DEFAULT_EVENTS_ROTATE_BYTES } from './events.ts';
import { canonicalRouteName, fullRouteName } from './argv.ts';
import { PAIR_HARNESS_NAMES, DEFAULT_PAIR, isPairHarness } from './pair-install.ts';
import { TIERS, HARNESS_NAMES, LEGACY_TOOLCHAIN, adapterFor, isHarness, type ToolchainSpec, type ToolchainTier, type Tier } from './toolchain.ts';
import { ForgeError, parseForges, type ForgesConfig } from './forges.ts';
import { hostFromUrl, type SessionStore } from '@tablation/client';
import { configureSecretStore, getSessionStore, isSecretStoreMode, SECRET_STORE_MODES, type SecretStoreMode } from './secret-store.ts';
import {
  hostPlatform, isShipPlatform,
  type ShipPlatform,
} from './platform.ts';
import {
  MODES as RELEASE_MODES, PROVIDERS as CI_PROVIDERS, MATCHES as VERIFY_MATCHES, VERSIONINGS,
  worktreeNameProblem, parseIsolateMax, type ReleaseMode, type CiProvider, type VerifyMatch, type Versioning, type BranchNaming,
} from './repo-config.ts';

/**
 * Where a route talks to when nothing more specific says otherwise.
 *
 * Every route this crew has ever served has pointed here — a self-hosted or
 * otherwise different tracker is the override, not the common case — so a
 * `crew.yaml` that omits `baseUrl` entirely (at both route and ship level)
 * gets this rather than a hard config error.
 */
export const DEFAULT_BASE_URL = 'https://app.tablation.com';

/**
 * Applied whenever `ship.agent.maxThinkingTokens` is omitted, so extended
 * thinking — and with it, Agent Log Cycles reporting (ISSUE-558) — works out
 * of the box rather than needing a config edit before it does anything.
 * Modest on purpose: enough for a `thinking` block on most turns without a
 * large latency/cost jump. An operator who wants more, or wants the old
 * (cycles-empty) behavior back, sets `ship.agent.maxThinkingTokens`
 * explicitly — 0 disables it.
 */
export const DEFAULT_MAX_THINKING_TOKENS = 4096;

/**
 * Where a repo's checkout lives when `repos:` doesn't say so explicitly —
 * `<reposBasePath>/<workspace>/<repoName>`. `repos:` stays for the repos
 * that live somewhere else (an existing checkout, a shared location), but a
 * route no longer has to enumerate every repo its area covers just to be
 * usable: anything the tracker's own `Repos` table knows about that isn't
 * named here falls through to this convention, and gets cloned into it on
 * demand if nothing is there yet (see `ensureRepoCheckout` in git.ts).
 */
export const DEFAULT_REPOS_BASE_PATH = '~/Crew';

export type RoleName = 'dev' | 'design' | 'qa' | 'triage' | 'pair';
/**
 * `pair` is deliberately last, and deliberately never added to any of the
 * polling order arrays in select.ts/cli.ts (`['qa','triage','dev','design']`
 * and friends) — it is an interactive human-driven session, never a seat the
 * fleet picks up work for on its own. It rides ROLE_NAMES only so its Agents
 * row gets created/kept in sync the same way the four polled seats' do.
 */
export const ROLE_NAMES: RoleName[] = ['dev', 'design', 'qa', 'triage', 'pair'];
/**
 * The roles whose persona brief stands alone, without `common.md` in front of
 * it. `common.md` is the building lanes' shared policy — worktrees, one
 * stateless invocation per cycle, the dev/design/QA hand-off protocol. None
 * of it describes `pair` (an interactive session with full conversation
 * context and no lane of its own) or `triage` (which classifies tickets and
 * never cuts a worktree, builds, or hands anything to QA); prefixing either
 * brief with it misdescribed the seat and, for triage, turned a 6 KB brief
 * into a 60 KB prompt (CREW-1533).
 */
export const SELF_CONTAINED_ROLES: ReadonlySet<RoleName> = new Set<RoleName>(['pair', 'triage']);
export const ROLE_LABEL: Record<RoleName, string> = {
  dev: 'Dev', design: 'Design', qa: 'QA', triage: 'Triage', pair: 'Pair',
};

export interface HoldConfig { id: string; role?: string }

/** The ids a route discovers from its project. Regenerable; never authored. */
export interface ResolvedIds {
  workspaceId: string;
  /**
   * Set by `crew connect` when the app declares the work tracker interface
   * (CREW-3579): its tables and columns came from the app's mapping, `mappingKey`
   * is that mapping as connect read it (a change later is a mismatch until
   * connect reruns), and a `contract:` override in crew.yaml is ignored.
   */
  trackerInterface?: { declared: true; version: string; mappingKey: string };
  projectId?: string;
  /** The `Projects` table, and the row this route's `area` names. */
  areaModelId?: string;
  areaId?: string;
  /** The `Repos` table, and repo id -> name, so a ticket's repo resolves. */
  reposModelId?: string;
  repoNames?: Record<string, string>;
  /**
   * The `Repos` table's own `remote` column (`owner/repo`, GitHub-shaped),
   * keyed the same as `repoNames` — what `defaultRepoDir`'s auto-clone
   * clones from when a repo's derived checkout doesn't exist yet locally.
   */
  repoRemotes?: Record<string, string>;
  /**
   * The `Repos` table's `forge_host` column (CREW-2798), keyed like
   * `repoRemotes`. Absent for a row with none, which reads as `github.com`.
   */
  repoForgeHosts?: Record<string, string>;
  /**
   * The settings each `Repos` row holds (CREW-4260), keyed like `repoNames`:
   * non-empty cells only, refreshed every poll cycle. Absent when no row holds one.
   */
  repoSettings?: Record<string, RepoRowCells>;
  /**
   * Repo id -> the style guide its `Repos` row names (CREW-4263), refreshed
   * every poll cycle. Absent when none names one or there are no guide tables.
   */
  repoStyleGuides?: Record<string, string>;
  /** The four style guide tables (CREW-4263), when this workspace has them. */
  styleGuidesModelId?: string;
  styleGuideTokensModelId?: string;
  styleGuideEntriesModelId?: string;
  styleGuideExamplesModelId?: string;
  /**
   * The `Ships` table, when this workspace has one. The ship is matched by
   * NAME (`ship.name`) rather than by a stored id: a machine's name is what
   * an operator recognises on the board, and it is stable enough in practice.
   */
  shipsModelId?: string;
  /** The `Epics` table, when this workspace has one (ISSUE-384). */
  epicsModelId?: string;
  /** The `Maps` table, when this workspace has one (CREW-3444): an epic's requirements document. */
  mapsModelId?: string;
  /**
   * The `Periscopes` table, when this workspace has one (EPIC-077). Optional
   * like Epics: a workspace without it cannot host periscopes, nothing else
   * changes.
   */
  periscopesModelId?: string;
  /**
   * The optional `Questions` and `Answers` tables of the work tracker
   * interface's questions part (1.1, CREW-3588). Set only for an app that
   * declares the interface and maps the part; an undeclared app is read by
   * display name and never has them, so a seat's park writes the comment alone.
   */
  questionsModelId?: string;
  answersModelId?: string;
  /**
   * The `Locks` table, when this workspace has one (ISSUE-394) — rows this
   * route's ships CAS against for cross-machine exclusion (the release
   * lock today; ISSUE-395's ticket-claim lock will share the mechanism).
   * Optional like Ships and Epics: a workspace without one just keeps the
   * local-only pid lock it always had.
   */
  locksModelId?: string;
  /**
   * The record-link-only View bound to Issues (ISSUE-928) — minting the
   * public `/v/<slug>/r/<token>` link an attention event carries. `crew
   * connect` resolves this automatically when exactly one such view
   * exists; absent otherwise (no view, or several — see `discover()`'s own
   * doc comment), which just means an attention event carries no link.
   */
  recordLinkViewId?: string;
  models: { issues: string; comments: string; crew: string };
  seats: Partial<Record<RoleName, string>>;
  /**
   * This ship's own "Release" Crew row (CREW-1371). Release-phase comments and
   * failure tickets are written as this row, so a release alert is not credited
   * to the Developer agent. Deliberately NOT a `seats` entry: `RoleName` is the
   * fixed set of polled roles, and this row is never assigned work. Absent when
   * the workspace has no Crew table or no Ships row for this machine — the
   * release phase then falls back to the dev seat (see `releaseSeat()`).
   */
  releaseSeat?: string;
  /** When `crew connect` last wrote this snapshot (ISO time, CREW-3274); doctor prints its age. */
  connectedAt?: string;
  /**
   * The Agents row backing the release seat's Crew row (CREW-1605), written by
   * `crew agents sync`. It carries no persona prompt: it exists so the release
   * phase can write as its own agent principal rather than the ship's key.
   */
  releaseAgentId?: string;
  /** This key's own role in the workspace (`/auth/me`), stamped by `crew connect` (CREW-1797): non-admin keys never write the Agents / Agent Skills tables. */
  role?: string;
  /**
   * Checklist items `crew connect` found missing for this key (CREW-2240), as
   * `<label> — ask a workspace admin for <what>` lines. Stored so `crew doctor`
   * repeats them until a reconnect with the grant in place clears them.
   */
  capabilityMisses?: string[];
  operator: string;
  holds: HoldConfig[];
  /**
   * What this workspace's own status/priority/severity choices mean — see
   * `contract.ts`. Workspace data, same as everything else in this file: it
   * describes choices made on the tracker (a status renamed, a new terminal
   * status added), not anything about this machine, so it belongs in the
   * discovered state tree rather than requiring a person to hand-maintain a
   * copy in `crew.yaml` every time the workspace's own choices change.
   */
  contract?: Partial<import('./contract.ts').Contract>;
  /**
   * The workspace Agents-table row backing each of crew's four personas, and
   * the row `updated_at` `crew agents sync` (agents.ts) last wrote itself —
   * ISSUE-416. Absent entirely until that command has been run once; a role
   * missing from the map just hasn't been synced yet. `lastSyncedUpdatedAt`
   * is what makes a later sync's divergence check possible: if the row's
   * current `updated_at` no longer matches, a workspace admin edited the
   * prompt since crew last wrote it, and the sync must not clobber that.
   *
   * `historyId` (ISSUE-377/529) is the Agents row's own version-history
   * entry id current as of the same sync that wrote `lastSyncedUpdatedAt` —
   * `agents.ts` looks it up right after establishing the row's state, so a
   * later run's `planAgentRun` can stamp `prompt_version` on its Agent Log
   * row without a network call of its own. Absent when the sync's history
   * lookup itself failed (best-effort, same as everything else here) or
   * predates this field.
   */
  agentPersonas?: Partial<Record<RoleName, { agentId: string; lastSyncedUpdatedAt: string; historyId?: string }>>;
  /**
   * The workspace Agent Skills-table row backing each of crew's local skill
   * files (`prompts/<promptSet>/skills/*.md`), and the row `updated_at`
   * `crew skills sync` (skills.ts) last wrote itself. Absent entirely until
   * that command has been run once; a skill missing from the map just
   * hasn't been synced yet. Keyed by the skill's own `name` (its
   * frontmatter, not a fixed role union — skills are open-ended) rather
   * than `RoleName`, unlike `agentPersonas` above.
   */
  agentSkills?: Record<string, { skillId: string; lastSyncedUpdatedAt: string }>;
}

export interface Route {
  /**
   * `workspace-slug/project-slug` — the work source, addressed the same way
   * `crew connect` takes it. This is the route's own identity: what `crew run
   * <route>` matches, what names its log lines, and what keys its state file
   * (`resolvedPathFor`) — there is no separate `name:` to keep in sync with
   * it.
   */
  route: string;
  /**
   * Which row of the work source's `Projects` table this route works — one
   * *area of development*, named rather than numbered.
   *
   * Note the deliberate word: the route's own project (half of `route`
   * above) is the **Tablation project** that contains the tracker's tables,
   * while `area` is a **row in the Projects table inside it**. Both are
   * called "project" in conversation and they are not the same thing; a
   * route binds one area to one checkout, and a ship holds many such routes.
   *
   * Omit it and the route sees every ticket, whatever its area — which is
   * right for a tracker that has not been sliced.
   */
  area?: string;
  /** Per-route interlock: this one route polls and runs. */
  enabled: boolean;
  /**
   * How fast this route's aging (ISSUE-383) erodes an unpicked ticket's
   * rank toward 0 — "the operator maintains steering of their ship" (Brad),
   * ranking their own commitments rather than a property of the board.
   * Undefined means 1 (pure aging, the documented default). A SCALAR on the
   * RATE, never on the rank itself: to stop a route's work being picked at
   * all, disable it — `weight` cannot starve one, only make its work
   * surface less often.
   */
  weight?: number;
  /**
   * The checkout this route works, when its area has exactly one repo. Kept
   * for the common case; `repos` is what a multi-repo area needs.
   */
  dir: string;
  /**
   * True when the route declared no `dir:` and no checkouts under `repos:`
   * (a first-run `crew connect` writes neither), so `dir` is only the
   * clone base `<reposBasePath>/<workspace>` and is NOT a checkout. `reposOf`
   * then derives targets from the tracker's Repos rows instead of using it.
   */
  dirIsCloneBase?: boolean;
  /**
   * Repo name (as the tracker's `Repos` table calls it) -> local checkout.
   *
   * An area has many repos (ISSUE-331), and each needs its own directory on
   * this machine. A ticket names its repo; this is how the crew turns that
   * into a path. Without it a ticket for a second repo would be worked in the
   * first one's checkout, which is the failure `crew connect` refuses by
   * verifying a repo's remote against the local origin.
   */
  repos: Record<string, string>;
  /**
   * Resolved: route's own `reposBasePath:` if given, else the ship's, else
   * `DEFAULT_REPOS_BASE_PATH` — always has a value, never re-derived at a
   * call site. Used for any repo `repos` doesn't explicitly place; see
   * `DEFAULT_REPOS_BASE_PATH`'s own doc comment.
   */
  reposBasePath: string;
  /**
   * A ship-level fallback for repos on this route that declare no
   * `worktrees.prefix` of their own (ISSUE-350). Optional: a route that
   * says nothing lets every repo fall through to its own derived default
   * instead of this one value overriding all of them regardless of which
   * repo it actually fits (ISSUE-400).
   */
  worktreePrefix?: string;
  baseUrl: string;
  apiKey?: string;
  apiKeyFile?: string;
  apiKeyVar?: string;
  hooks: { test?: string; build?: string; deploy?: string; notify?: string };
  labels: { test?: string; build?: string; deploy?: string };
  /** CREW-4875: the opt-in pull request review step; undefined (off) when the route does not name it. */
  prReview?: PrReviewSettings;
  /**
   * Release settings the SHIP declares for a repo that has no `.crew.yaml`.
   * Every field undefined when nothing was declared — a synthesised default
   * here would be passed on as though the operator had written it, and would
   * silently shadow the repo's own contract. Mirrors
   * `Partial<RepoConfig['release']>` (see `ShipRepoSettings` in
   * repo-config.ts) field for field, since that is exactly what this becomes
   * once `resolveRepoConfig` merges it with a repo's own `.crew.yaml`.
   */
  release: {
    mode?: ReleaseMode;
    ci?: { provider?: CiProvider; ref?: string };
    verify?: { match?: VerifyMatch; timeoutSeconds?: number; intervalSeconds?: number };
    isolateFailures?: { maxCandidates?: number };
    versioning?: Versioning;
    versionFiles?: string[];
    changelog?: string;
    tag?: string;
    tagPattern?: string;
  };
  /**
   * A ship-level fallback for a repo that has no `.crew.yaml` of its own —
   * same shape and same reasoning as `release` above (mirrors
   * `ShipRepoSettings['branch']` in repo-config.ts field for field). A repo
   * synced some OTHER way than the tracker's own naming convention (a
   * Synology-shared checkout, say, where `master` is the real base and
   * always will be) has no reason to also carry a `.crew.yaml` just to say
   * one field — this is that one field, on the ship.
   */
  branch?: Partial<BranchNaming>;
  /**
   * Per-repo overrides of `hooks`/`labels`/`release`/`branch`, keyed the same
   * as `repos` — a hook is a fact about a REPO (its test/build/deploy
   * commands, its release mode, its base branch), not about the route, and a
   * route with several repos of wildly different tooling (a multi-repo area)
   * had no way to say that other than giving every one of them the same
   * commands or pushing each into its own `.crew.yaml`. Authored as `repos:
   * <name>: { dir, hooks, labels, release, branch }` instead of a bare dir
   * string; a name absent here (or a bare-string repo) falls straight
   * through to the route-wide `hooks`/`labels`/`release`/`branch` above.
   * Still only a FALLBACK at every level — a repo's own `.crew.yaml` wins
   * over this, which wins over the route-wide block, which wins over the
   * built-in default.
   */
  repoOverrides: Record<string, {
    hooks?: { test?: string; build?: string; deploy?: string; notify?: string };
    labels?: { test?: string; build?: string; deploy?: string };
    release?: Route['release'];
    branch?: Partial<BranchNaming>;
    /**
     * A `worktrees.name` template for THIS repo on THIS ship (CREW-1504).
     * Outranks the repo's own `.crew.yaml` `worktrees.name`.
     */
    worktreeName?: string;
    /**
     * Which `ship.toolchains` entry runs agent sessions working a ticket in
     * THIS repo (CREW-1529). Outranks the route's `toolchain` and the ship
     * default; lives in the operator's crew.yaml, never the repo's own
     * `.crew.yaml`, because the vendor is an operator/billing decision.
     */
    toolchain?: string;
    /**
     * Per-connection opt-OUT of Host Passengers (ISSUE-553), when this
     * route's own `hostPassengers: true` would otherwise include every repo
     * it serves in that workspace's container. Absent (the common case)
     * means included — the design (CREW_PRD.md §9.8) is "every repo that
     * ship already has a connection for in that workspace", not a second
     * opt-in gate on top of the route-level one. Set `hostPassengers: false`
     * on one `repos: <name>:` entry to keep that one repo's checkout out of
     * the container while the rest of the route's repos are still exposed —
     * e.g. a repo with sensitive history the others don't have.
     */
    hostPassengers?: boolean;
  }>;
  /**
   * This workspace's own rules, where they differ from the default (see
   * docs/CONTRACT.md). Absent means the workspace means what the unmodified
   * Issue Tracker template means. Belongs per route, not per ship: one
   * machine may serve several workspaces with different conventions.
   */
  contract?: Partial<import('./contract.ts').Contract> | null;
  /** True when crew.yaml itself carries a `contract:` override for this route (CREW-3579 reports it ignored once the app declares the interface). */
  contractAuthored?: boolean;
  resolved?: ResolvedIds;
  /**
   * Where this route's four prompt files (`common.md` + `lane-<role>.md`)
   * actually live — always resolved to a real directory, never re-derived
   * at a call site (same convention as `reposBasePath`). Comes from the
   * route's own `promptSet:` (a bare name resolves under
   * `<crewHome>/prompts/`, a path is expanded relative to this route's
   * config the same way `apiKeyFile` is); absent `promptSet` falls
   * through to `<crewHome>/prompts/default`, which is what every route
   * used unconditionally before per-route prompt sets existed. This is
   * per-ROUTE, not per-ship, for the same reason `contract` above is: one
   * machine may
   * serve several workspaces, each with its own process — a design-gated
   * three-lane flow for one, a plain dev+QA flow for another — and
   * nothing about which prompt policy a workspace wants is a fact about
   * this machine.
   */
  promptsDir: string;
  /**
   * Opt this route's ship into Host Passengers for this route's workspace
   * (ISSUE-644): `crew connect` syncs this flag onto that workspace's own
   * `Ships` row, alongside the live `tunnel_status`. Config-truth lives on
   * this machine, not on the Ships row — the row is a read-only reflection
   * of what this route says, never the other way around. Default false:
   * hosting is opt-in per route, not implied by connecting.
   */
  hostPassengers?: boolean;
  /**
   * Let a Passenger on this route open a periscope: a preview of the work
   * in progress, served from this ship (EPIC-077). Requires `hostPassengers:
   * true` on the same route, because a Passenger must be able to board
   * before they can open one; loading refuses the combination otherwise.
   * `crew connect` syncs it onto the workspace's `Ships` row (`host_periscopes`)
   * the way it does `hostPassengers`. Default false.
   */
  hostPeriscopes?: boolean;
  /**
   * Which `ship.toolchains` entry runs this route's agent sessions,
   * overriding `ship.toolchain` (CREW-1511, EPIC-035 §3). A single repo may
   * override it again with `repos.<name>.toolchain` (CREW-1529), see
   * `repoOverrides`.
   */
  toolchain?: string;
  /**
   * Wall-clock limit in minutes for this route's agent runs, overriding the
   * toolchain's `maxRunMinutes` (CREW-2786). 0 disables the limit.
   */
  maxRunMinutes?: number;
  /**
   * Roles whose run start marks the ticket `crew_assisted` (CREW-3258).
   * Absent means the default, `DEFAULT_ASSISTED_ROLES`; an empty list turns
   * the marking off for this route.
   */
  assistedRoles?: RoleName[];
  /** CREW-4859: false stops this route's automatic persona and skill sync (`crew agents sync` still works). Absent = the ship's setting. */
  autoSyncAgents?: boolean;
}

/** The roles that count as the crew having worked a ticket. */
export const DEFAULT_ASSISTED_ROLES: readonly RoleName[] = ['dev', 'qa'];

export interface Ship {
  name: string;
  platform: ShipPlatform;
  /**
   * `maxThinkingTokens` is what turns extended thinking on for the CLI
   * invocation (`spawnAgent`'s `MAX_THINKING_TOKENS` env var) — without it
   * the session never emits `thinking` stream blocks, so Agent Log Cycles
   * reporting (`agent-log.ts`) has nothing to report and silently shows no
   * cycles for every lane (ISSUE-558). 0 disables it and restores the old
   * behavior, for an operator who wants to opt back out of the extra
   * latency/cost.
   */
  agent: { bin: string; model: string; maxThinkingTokens: number };
  /**
   * The explicit `toolchains:` map from crew.yaml (CREW-1511), in file order.
   * The legacy `agent:` block above additionally defines an implicit entry
   * named `claude` — resolved by `shipToolchains` (toolchain.ts), so a
   * hand-built `Ship` carrying only `agent` keeps working.
   */
  toolchains?: ToolchainSpec[];
  /** Name of the default toolchain; absent means `claude`. */
  toolchain?: string;
  /**
   * Where agent runs execute (CREW-2793): `host` (default) spawns the harness
   * on this machine; `sandbox` runs each one inside an OpenShell sandbox
   * created for that run. `sandbox` carries its settings.
   */
  runner?: RunnerKind;
  sandbox?: Partial<SandboxConfig>;
  /**
   * Harnesses `crew connect` installs Pair for (CREW-1517, EPIC-035 §8):
   * the Claude session-start hook's counterpart for CLIs without one. Absent
   * means `[claude]`, which is what a ship always had.
   */
  pair?: string[];
  shell?: string;
  extraPath?: string;
  useNvm: boolean;
  nvmSh?: string;
  stateDir: string;
  logFile: string;
  userAgent: string;
  /**
   * How many agent sessions this machine will run at once (ISSUE-381).
   *
   * A fact about this machine's capacity, not about any board. On its own
   * it only lets DIFFERENT roles overlap; two runs of one role also need
   * `roleConcurrency` (CREW-2821). Default 2: dev/design building while QA verifies is the case that
   * was actually measured costing idle time (ISSUE-353: QA sat behind a
   * 68-minute dev session that held the ship's one lock).
   */
  maxConcurrentAgents: number;
  /**
   * Whether `maxConcurrentAgents` was written in crew.yaml. When it is not and
   * `roleConcurrency` is set, `maxConcurrentAgents` is derived: the sum of the
   * role caps, plus 1 for each polled role the map leaves out (CREW-2821).
   */
  maxConcurrentAgentsSet?: boolean;
  /**
   * Per-role cap on simultaneous runs of ONE role (CREW-2821), under the
   * ship-wide `maxConcurrentAgents`. A role absent from the map is capped
   * at 1, which is exactly the pre-CREW-2821 behavior (one run per role, the
   * plain `crew-role-<role>` lock). `dev: 2, qa: 2` lets two builders and two
   * verifiers run at once; with `maxConcurrentAgents` unset the ship cap is
   * derived from the map, so nothing else needs raising.
   */
  roleConcurrency: Partial<Record<RoleName, number>>;
  /**
   * How many days of `<stateDir>/streams` artifacts (ISSUE-401 — the raw
   * `stream-json` NDJSON, its mapped events, and per-run sidecars) to keep
   * before the sweep deletes them. Default 7, same reasoning as the
   * shared `events.jsonl` retention: unbounded per-run capture on a
   * machine that runs agents constantly becomes real disk with no owner.
   */
  streamRetentionDays: number;
  /**
   * Rotate the shared `<stateDir>/events.jsonl` to `events.<stamp>.jsonl`
   * once it passes this many bytes (CREW-1509). Default 64 MB. Rotated files
   * are swept with the same `streamRetentionDays` rule as `streams/`.
   */
  eventsRotateBytes: number;
  /**
   * Total size cap for the stream artifacts and rotated event logs the
   * retention sweep keeps (CREW-3318). Beyond `streamRetentionDays`, the
   * oldest are removed until the total fits. Default 2 GB.
   */
  stateMaxBytes: number;
  /**
   * The Host Passengers relay this ship dials out to (`ssh -R
   * <bindAddr>:0:127.0.0.1:<port> <relayHost>`) — README.md in the
   * crew-relay repo, e.g. `crewd@ships.tablation.dev`. Ship-level, not
   * per-route: one ship dials one relay deployment regardless of how many
   * workspaces' containers it's tunneling. `undefined` means Host
   * Passengers containers still run locally (any route with
   * `hostPassengers: true` still gets its container), but no tunnel client
   * starts for them — `crew doctor` flags this as "toggle armed, nothing to
   * dial" rather than crashing the poll loop trying to `ssh` to nothing.
   */
  relayHost?: string;
  /**
   * The port `relayHost` listens for `ssh -R` on (ISSUE-681) — the relay's
   * own `RELAY_SSH_PORT` (crew-relay README), deliberately NOT 22 so it never
   * collides with a box's own admin SSH daemon. Default 2222 matches the
   * relay's own default. This has to be a separate field, not folded into
   * `relayHost` itself: `relayHost` is handed to `ssh` as a plain
   * `user@host` destination argument, which has no port syntax of its own
   * (unlike an `ssh://user@host:port` URI) — every tunnel this ship ever
   * spawned connected to the default port 22 instead of the relay's real
   * port until this field existed, silently hanging forever against a
   * firewalled port with zero visible error.
   */
  relayPort: number;
  /**
   * The port the relay's public HTTPS side answers on (CREW-1320) — part of
   * the passenger URL this ship registers (`https://<slug>.<domain>[:port]/mcp`).
   * Default 443, omitted from the URL when it is.
   */
  relayHttpPort: number;
  /**
   * The domain the relay serves `<slug>.<domain>` under. Defaults to the host
   * part of `relayHost`; set it when the SSH host and the public domain differ.
   */
  relayPublicDomain?: string;
  /**
   * Overrides the Host Passengers container image (CREW-1369). Unset, the
   * ship runs `tablation/crew-passenger-mcp:<this crew's version>`, the image
   * the release workflow publishes for every `v*` tag. Set it to run a locally
   * built image instead, e.g. `crew-passenger-mcp:dev` while developing the
   * container. `CREW_PASSENGER_IMAGE` in the environment takes precedence over
   * this. See `passengerImageRef` in passenger-containers.ts.
   */
  passengerImage?: string;
  /**
   * Which GitHub URL scheme crew clones with when it has no primary checkout
   * to copy one from (CREW-1414) — Host Passengers' dedicated checkouts use
   * the scheme of the repo's own `origin` when that checkout exists. Default
   * `ssh`; set `https` on a ship whose GitHub access is HTTPS-only.
   */
  cloneScheme?: 'ssh' | 'https';
  /**
   * This ship's own git-forge credentials, keyed by host (CREW-2783). See
   * forges.ts. Unset means crew leaves git authentication to the host.
   */
  forges?: ForgesConfig;
  /**
   * The host a Passenger reaches this ship by (a LAN name or a
   * private-network hostname). Handed to the `preview` hook as
   * `CREW_PREVIEW_HOST` for Passenger-opened periscopes; `localhost`
   * otherwise. Required when any route sets `hostPeriscopes: true`
   * (`crew doctor` reports it missing). The preview URL is never relayed, so
   * the bind host is a ship setting rather than a relay URL.
   */
  previewHost?: string;
  /**
   * Relay every periscope's preview through the ship's relay (CREW-3059): `crew periscope up`
   * opens a `preview` tunnel and records `https://<slug>.<relay domain>` as the periscope's URL,
   * reachable from anywhere by anyone holding the link. Needs `relayHost` and a route key, like
   * the passenger tunnel. Off by default; `crew periscope up --no-relay` skips it for one periscope.
   */
  relayPreviews?: boolean;
  /** Most periscopes this ship keeps open at once. Default 3. */
  maxPeriscopes: number;
  /** Minutes without traffic before an open periscope is closed. Default 120. */
  periscopeIdleMinutes: number;
  /** Seconds to wait for a repository's `intel` symbol service to answer an MCP initialize. Default 20. */
  intelStartupSeconds: number;
  /** Token budget (characters / 4) for a repository's `map` hook output in the brief. Default 1000. */
  mapTokenBudget: number;
  /** Consecutive runs of one ticket that push and hand off nothing before the ticket is bounced to a person. Default 3 (CREW-3014). */
  noopRunRepeats?: number;
  /** CREW-4859: false stops the automatic persona and skill sync on every route of this ship. A route's own setting wins. Absent = on. */
  autoSyncAgents?: boolean;
  /**
   * Where keys live (CREW-2785): `auto` (the OS secret service when one is
   * reachable, else files under `<stateDir>/keys`), `os`, or `file`.
   */
  secretStore?: SecretStoreMode;
  /**
   * Environment variables the installed units carry alongside `PATH`
   * (CREW-2792), so a declared environment (a proxy, a cloud region) reaches
   * the daemon without hand-editing unit files. `PATH` is owned by
   * `ship.extraPath` and may not be set here.
   */
  env?: Record<string, string>;
}

export interface CrewConfig {
  ship: Ship;
  routes: Route[];
  crewHome: string;
  configFile: string;
  /**
   * Routes that failed to parse and were dropped (ISSUE tbd) — a bad key or
   * missing field in one route's block used to `process.exit` the whole
   * ship, taking every OTHER route down with it. One malformed route is now
   * that route's own problem: it's excluded from `routes` and reported here
   * so the caller can warn loudly without refusing to start. Empty unless
   * something was actually dropped.
   */
  warnings: string[];
}

export class ConfigError extends Error {}

export const DEFAULT_MAX_PERISCOPES = 3;
export const DEFAULT_PERISCOPE_IDLE_MINUTES = 120;
export const DEFAULT_INTEL_STARTUP_SECONDS = 20;
export const DEFAULT_MAP_TOKEN_BUDGET = 1000;

function parseCloneScheme(v: unknown): 'ssh' | 'https' | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (v === 'ssh' || v === 'https') return v;
  throw new ConfigError(`ship.cloneScheme must be "ssh" or "https", got ${JSON.stringify(v)}`);
}

function parseShipRunner(v: unknown): RunnerKind | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (v === 'host' || v === 'sandbox') return v;
  throw new ConfigError(`ship.runner must be "host" or "sandbox", got ${JSON.stringify(v)}`);
}

const SANDBOX_KEYS = ['bin', 'image', 'policy', 'cacheVolume', 'mirrorDir', 'workDir', 'agentBin', 'forgeTokenVar',
  'engine', 'cacheWorkspace', 'cacheImage', 'depsImage', 'depsCommand', 'depsLockfile'] as const;

/** `ship.sandbox`: string settings for the sandbox runner; every one is optional. */
export function parseShipSandbox(v: unknown): Partial<SandboxConfig> | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'object' || Array.isArray(v)) throw new ConfigError('ship.sandbox must be a map of settings');
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (!(SANDBOX_KEYS as readonly string[]).includes(k)) throw new ConfigError(`ship.sandbox: unknown setting "${k}" (known: ${SANDBOX_KEYS.join(', ')})`);
    if (typeof val !== 'string' || !val) throw new ConfigError(`ship.sandbox.${k} must be a non-empty string`);
    out[k] = val;
  }
  return out as Partial<SandboxConfig>;
}

/** `ship.env`: a map of variable name to string (numbers and booleans are stringified). */
export function parseShipEnv(v: unknown): Record<string, string> | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'object' || Array.isArray(v)) throw new ConfigError('ship.env must be a map of variable name to value');
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new ConfigError(`ship.env: "${k}" is not a valid variable name`);
    if (k === 'PATH') throw new ConfigError('ship.env: PATH is set from ship.extraPath, not here');
    if (typeof val !== 'string' && typeof val !== 'number' && typeof val !== 'boolean') {
      throw new ConfigError(`ship.env.${k} must be a string, number or boolean`);
    }
    const text = String(val);
    if (/[\r\n\0]/.test(text)) throw new ConfigError(`ship.env.${k} must be a single line`);
    out[k] = text;
  }
  return Object.keys(out).length ? out : undefined;
}

function parseShipForges(v: unknown): ForgesConfig | undefined {
  try {
    return parseForges(v);
  } catch (e) {
    if (e instanceof ForgeError) throw new ConfigError(e.message);
    throw e;
  }
}

const SHIP_KEYS = new Set([
  'name', 'platform', 'agent', 'toolchains', 'toolchain', 'pair', 'shell', 'extraPath', 'useNvm', 'nvmSh',
  'stateDir', 'logFile', 'userAgent', 'baseUrl', 'apiKey', 'maxConcurrentAgents', 'roleConcurrency', 'streamRetentionDays', 'eventsRotateBytes', 'stateMaxBytes',
  'reposBasePath', 'relayHost', 'relayPort', 'relayHttpPort', 'relayPublicDomain', 'passengerImage', 'cloneScheme', 'forges',
  'previewHost', 'relayPreviews', 'maxPeriscopes', 'periscopeIdleMinutes', 'intelStartupSeconds', 'mapTokenBudget', 'noopRunRepeats', 'autoSyncAgents', 'secretStore', 'env', 'runner', 'sandbox',
]);
const ROUTE_KEYS = new Set([
  'route', 'enabled', 'area', 'dir', 'repos', 'reposBasePath', 'worktreePrefix', 'weight',
  'baseUrl', 'apiKey', 'apiKeyFile', 'apiKeyVar',
  'hooks', 'labels', 'release', 'branch', 'contract', 'resolved', 'promptSet', 'hostPassengers', 'hostPeriscopes', 'toolchain', 'maxRunMinutes', 'assistedRoles', 'autoSyncAgents', 'prReview',
]);
/** What an object-shaped `repos:` entry may say, on top of the bare dir string form. */
/** A route repo's `worktreeName`, validated like `worktrees.name` in a repo's own `.crew.yaml`. */
function parseWorktreeName(v: unknown, where: string, file: string): string {
  const problem = typeof v === 'string' ? worktreeNameProblem(v) : 'must be a string';
  if (problem) throw new ConfigError(`${file}: ${where}.worktreeName ("${String(v)}") ${problem}`);
  return String(v);
}

const REPO_ENTRY_KEYS = new Set(['dir', 'hooks', 'labels', 'release', 'branch', 'hostPassengers', 'worktreeName', 'toolchain']);
const BRANCH_OVERRIDE_KEYS = new Set(['base', 'name', 'push', 'remote', 'lowercase']);
// `versionFile` (singular) is a ship-level-only alias for a one-entry
// `versionFiles` — never accepted in a repo's own `.crew.yaml`, only here.
const RELEASE_OVERRIDE_KEYS = new Set([
  'mode', 'ci', 'verify', 'isolateFailures', 'versioning', 'versionFiles', 'versionFile', 'changelog', 'tag', 'tagPattern',
]);
const CI_OVERRIDE_KEYS = new Set(['provider', 'ref']);
const VERIFY_OVERRIDE_KEYS = new Set(['match', 'timeoutSeconds', 'intervalSeconds']);
const ISOLATE_OVERRIDE_KEYS = new Set(['maxCandidates']);

/**
 * An unknown key is an ERROR, not something to ignore — the same rule the
 * repo contract uses, and for the same reason.
 *
 * This exists because of a real mistake: removing a `hooks:` key left its
 * children (`test:`, `build:`, `deploy:`) dangling at route level, where they
 * were silently dropped. The file still LOOKED like it configured a test
 * command. Config that reads as meaningful and does nothing is worse than
 * config that is absent.
 */
function rejectUnknownKeys(obj: unknown, allowed: Set<string>, where: string, file: string): void {
  if (!obj || typeof obj !== 'object') return;
  const unknown = Object.keys(obj as object).filter((k) => !allowed.has(k));
  if (unknown.length === 0) return;
  throw new ConfigError(
    `${file}: unknown ${where} ${unknown.length === 1 ? 'key' : 'keys'}: ${unknown.join(', ')}\n` +
      `  allowed: ${[...allowed].sort().join(', ')}`,
  );
}

/**
 * A ship-level `release:` block — the route-wide one, or one repo's own
 * `repos: <name>: release:` override. Every field is genuinely optional here
 * (unlike a repo's own `.crew.yaml`, parsed by repo-config.ts's
 * `parseRepoConfig`): this is a FALLBACK, so an enum is validated when given
 * but never defaulted, and mode/hook consistency (e.g. "local needs a
 * deploy hook") is left to `validateEffective` once this is merged with
 * whatever hooks the repo actually declares.
 */
function parseReleaseOverride(raw: any, where: string, file: string): Route['release'] {
  if (!raw || typeof raw !== 'object') return {};
  rejectUnknownKeys(raw, RELEASE_OVERRIDE_KEYS, `${where}.release`, file);
  if (raw.ci !== undefined) rejectUnknownKeys(raw.ci, CI_OVERRIDE_KEYS, `${where}.release.ci`, file);
  if (raw.verify !== undefined) rejectUnknownKeys(raw.verify, VERIFY_OVERRIDE_KEYS, `${where}.release.verify`, file);
  if (raw.isolateFailures !== undefined) rejectUnknownKeys(raw.isolateFailures, ISOLATE_OVERRIDE_KEYS, `${where}.release.isolateFailures`, file);

  const mode = raw.mode === undefined ? undefined : (String(raw.mode) as ReleaseMode);
  if (mode !== undefined && !RELEASE_MODES.includes(mode)) {
    throw new ConfigError(`${file}: ${where}.release.mode must be one of ${RELEASE_MODES.join('|')} (got "${raw.mode}")`);
  }
  const provider = raw.ci?.provider === undefined ? undefined : (String(raw.ci.provider) as CiProvider);
  if (provider !== undefined && !CI_PROVIDERS.includes(provider)) {
    throw new ConfigError(
      `${file}: ${where}.release.ci.provider must be one of ${CI_PROVIDERS.join('|')} (got "${raw.ci.provider}")`,
    );
  }
  const match = raw.verify?.match === undefined ? undefined : (String(raw.verify.match) as VerifyMatch);
  if (match !== undefined && !VERIFY_MATCHES.includes(match)) {
    throw new ConfigError(`${file}: ${where}.release.verify.match must be commit|version (got "${raw.verify.match}")`);
  }
  const versioning = raw.versioning === undefined ? undefined : (String(raw.versioning) as Versioning);
  if (versioning !== undefined && !VERSIONINGS.includes(versioning)) {
    throw new ConfigError(`${file}: ${where}.release.versioning must be auto|none (got "${raw.versioning}")`);
  }
  const num = (v: unknown, key: string): number | undefined => {
    if (v === undefined || v === null) return undefined;
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) {
      throw new ConfigError(`${file}: ${where}.release.verify.${key} must be a positive number (got "${v}")`);
    }
    return n;
  };
  const timeoutSeconds = num(raw.verify?.timeoutSeconds, 'timeoutSeconds');
  const intervalSeconds = num(raw.verify?.intervalSeconds, 'intervalSeconds');
  const isolateMax = parseIsolateMax(
    raw.isolateFailures?.maxCandidates, `${where}.release.isolateFailures`, (m) => new ConfigError(`${file}: ${m}`),
  );
  const versionFiles: string[] | undefined = Array.isArray(raw.versionFiles)
    ? raw.versionFiles
    : raw.versionFile ? [String(raw.versionFile)] : undefined;

  return {
    mode,
    ci: (provider !== undefined || raw.ci?.ref !== undefined)
      ? { provider, ref: raw.ci?.ref !== undefined ? String(raw.ci.ref) : undefined }
      : undefined,
    verify: (match !== undefined || timeoutSeconds !== undefined || intervalSeconds !== undefined)
      ? { match, timeoutSeconds, intervalSeconds }
      : undefined,
    ...(isolateMax === undefined ? {} : { isolateFailures: { maxCandidates: isolateMax } }),
    versioning,
    versionFiles,
    changelog: raw.changelog !== undefined ? String(raw.changelog) : undefined,
    tag: raw.tag !== undefined ? String(raw.tag) : undefined,
    tagPattern: raw.tagPattern !== undefined ? String(raw.tagPattern) : undefined,
  };
}

/**
 * A ship-level `branch:` block — the route-wide one, or one repo's own
 * `repos: <name>: branch:` override. A FALLBACK like `release` above: only
 * ever read when the repo has no `.crew.yaml` of its own to say it there
 * (repo-config.ts's `pick()`), so an absent field here must stay absent
 * rather than defaulting to `main` — that default belongs to whichever layer
 * actually resolves the effective config, not to every layer that merely
 * contributes to it.
 */
function parseBranchOverride(raw: any, where: string, file: string): Partial<BranchNaming> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  rejectUnknownKeys(raw, BRANCH_OVERRIDE_KEYS, `${where}.branch`, file);
  const base = raw.base !== undefined ? String(raw.base) : undefined;
  const name = raw.name !== undefined ? String(raw.name) : undefined;
  const push = raw.push !== undefined ? String(raw.push) : undefined;
  const remote = raw.remote !== undefined ? String(raw.remote) : undefined;
  if (raw.lowercase !== undefined && typeof raw.lowercase !== 'boolean') {
    throw new ConfigError(`${file}: ${where}.branch.lowercase must be true or false`);
  }
  const lowercase = raw.lowercase as boolean | undefined;
  if (base === undefined && name === undefined && push === undefined && remote === undefined && lowercase === undefined) return undefined;
  return { base, name, push, remote, ...(lowercase !== undefined ? { lowercase } : {}) };
}

/**
 * A repo's own `repos: <name>: release:` override, merged onto the
 * route-wide `release:` fallback field by field — same precedence as
 * `hooks`/`labels`: an override naming only `mode` still inherits the
 * route's `versionFiles`/`changelog`/etc. What `resolveRepoConfig` receives
 * as ITS ship-level fallback, in `resolvedRepos()`/`releasePhase()`.
 */
export function mergeRouteRelease(route: Route['release'], override?: Route['release']): Route['release'] {
  const provider = override?.ci?.provider ?? route.ci?.provider;
  const ref = override?.ci?.ref ?? route.ci?.ref;
  const match = override?.verify?.match ?? route.verify?.match;
  const timeoutSeconds = override?.verify?.timeoutSeconds ?? route.verify?.timeoutSeconds;
  const intervalSeconds = override?.verify?.intervalSeconds ?? route.verify?.intervalSeconds;
  const isolateMax = override?.isolateFailures?.maxCandidates ?? route.isolateFailures?.maxCandidates;
  return {
    mode: override?.mode ?? route.mode,
    ci: (provider !== undefined || ref !== undefined) ? { provider, ref } : undefined,
    verify: (match !== undefined || timeoutSeconds !== undefined || intervalSeconds !== undefined)
      ? { match, timeoutSeconds, intervalSeconds }
      : undefined,
    ...(isolateMax === undefined ? {} : { isolateFailures: { maxCandidates: isolateMax } }),
    versioning: override?.versioning ?? route.versioning,
    versionFiles: override?.versionFiles ?? route.versionFiles,
    changelog: override?.changelog ?? route.changelog,
    tag: override?.tag ?? route.tag,
    tagPattern: override?.tagPattern ?? route.tagPattern,
  };
}

function expand(p: string, base: string): string {
  let out = p.startsWith('~') ? p.replace(/^~/, homedir()) : p;
  out = out.replace(/\$\{?HOME\}?/g, homedir());
  return isAbsolute(out) ? out : resolve(base, out);
}

/**
 * A bare name ("dev-qa") is one of the preset directories crew ships under
 * `prompts/`; anything that looks like a path (contains a `/`, or starts
 * with `.`/`~`) is a fork living outside the crew install and is expanded
 * relative to this route's own config directory, same as `apiKeyFile`
 * above — so adopting a fully custom policy never requires forking crew
 * itself, just pointing `promptSet` at a copied-and-edited directory.
 */
function resolvePromptsDir(promptSet: string | undefined, crewHome: string, base: string): string {
  if (!promptSet) return join(crewHome, 'prompts', 'default');
  if (promptSet.includes('/') || promptSet.startsWith('.') || promptSet.startsWith('~')) {
    return expand(promptSet, base);
  }
  return join(crewHome, 'prompts', promptSet);
}

class Missing {
  private readonly paths: string[] = [];
  req<T>(v: T | undefined | null, path: string): T {
    if (v === undefined || v === null || v === '') { this.paths.push(path); return '' as unknown as T; }
    return v;
  }
  add(path: string) { this.paths.push(path); }
  throwIfAny(file: string): void {
    if (this.paths.length === 0) return;
    throw new ConfigError(
      this.paths.length === 1
        ? `${file}: ${this.paths[0]} is required`
        : `${file}: these settings are required and missing:\n` +
          this.paths.map((p) => `  - ${p}`).join('\n'),
    );
  }
}

/**
 * Where this machine's config lives, in order of preference.
 *
 * The config describes the MACHINE, not the checkout: which projects this
 * ship serves, where they are, which agent binary to run. Keeping it outside
 * the repo means the checkout can be replaced or reinstalled without losing
 * it, the repo stays uncluttered, and an eventual `npm i -g crew` works with
 * no checkout at all.
 *
 *   1. $CREW_CONFIG              — explicit, wins always
 *   2. $XDG_CONFIG_HOME/crew/    — respected where set
 *   3. ~/.config/crew/crew.yaml  — the normal home
 *   4. <checkout>/crew.yaml      — legacy, for installs that predate this
 */
/**
 * This crew checkout's own version, for the default User-Agent.
 *
 * Read from `package.json` at runtime rather than baked in at build time —
 * a global install and a checkout run from source should both report what
 * they actually are. Falls back rather than throwing: a User-Agent that
 * cannot be built is not a reason to refuse to run.
 */
export function crewVersion(crewHome: string): string {
  try {
    const pkg = JSON.parse(readFileSync(join(crewHome, 'package.json'), 'utf8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export function configSearchPath(crewHome: string): string[] {
  if (process.env.CREW_CONFIG) return [resolve(process.env.CREW_CONFIG)];
  const xdg = process.env.XDG_CONFIG_HOME;
  return [
    ...(xdg ? [join(xdg, 'crew', 'crew.yaml')] : []),
    join(homedir(), '.config', 'crew', 'crew.yaml'),
    resolve(crewHome, 'crew.yaml'),
  ];
}

export function findConfigFile(crewHome: string): string {
  const candidates = configSearchPath(crewHome);
  return candidates.find((c) => existsSync(c)) ?? candidates[candidates.length - 1]!;
}

/** Where a fresh install should write its config. */
export const defaultConfigPath = (): string =>
  join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'crew', 'crew.yaml');

/**
 * A route's `workspace/project` string, in single-token form — for a log
 * line, a digest filename, a stream directory entry, anywhere a `/` would
 * be read as a path separator or make a label harder to grep for. There is
 * no `name:` to use instead any more (that was the whole point), so this is
 * what every place that used to read one now derives it from.
 */
export function routeSlug(route: string): string {
  return route.replace(/\//g, '-');
}

/**
 * Where `crew connect` writes one route's discovered ids, and where
 * `loadConfig` reads them back from —
 * `<stateDir>/resolved/<workspace>/<project>.json`, mirroring the route
 * string's own `workspace/project` shape.
 *
 * Not in `crew.yaml`: the ids are a cache of what the tracker itself already
 * says (ISSUE-285), regenerable by re-running `crew connect`, and belong
 * beside the rest of this machine's derived state rather than in the file a
 * person actually authors and reviews diffs of.
 */
export function resolvedPathFor(stateDir: string, route: string): string {
  const [workspace, project] = splitRoute(route);
  return join(stateDir, 'resolved', workspace, `${project}.json`);
}

/**
 * Where `crew connect`'s device-authorization path (ISSUE-609) writes the
 * API key it minted, so the printed route block's `apiKeyFile`/`apiKeyVar`
 * point at a real file instead of a `REPLACE` placeholder — mirrors
 * `resolvedPathFor`'s own `<stateDir>/<kind>/<workspace>/<project>` shape,
 * a sibling tree kept out of `crew.yaml` for the same reason `resolved` is:
 * regenerable, not something a person authors by hand. `CREW_API_KEY=...`
 * is the one line inside, in the same `VAR=value` shape `apiKeyFile`
 * parsing already expects (see `resolveApiKey` below) — a manually-provided
 * `--key` is never written anywhere; this path only exists because a
 * device-authorization key has nowhere else to live once minted.
 */
export function apiKeyPathFor(stateDir: string, route: string): string {
  const [workspace, project] = splitRoute(route);
  return join(stateDir, 'keys', workspace, `${project}.env`);
}

/** `"workspace/project"` -> `["workspace", "project"]`, validated. */
export function splitRoute(route: string): [string, string] {
  const parts = route.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new ConfigError(`route must be "workspace/project" (got "${route}")`);
  }
  return [parts[0], parts[1]];
}

function readResolvedFile(stateDir: string, route: string): any {
  const path = resolvedPathFor(stateDir, route);
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new ConfigError(`${path}: not valid JSON — ${(e as Error).message}`);
  }
}

/**
 * A release row `connect` created but has not yet stored in the resolved file
 * (CREW-4486). The release row has no Agent to be matched by and is never
 * matched by name, so a run that stops for a choice (or dies) after creating it
 * would otherwise create another on every re-run.
 */
const pendingReleaseSeatPath = (stateDir: string, route: string): string => `${resolvedPathFor(stateDir, route)}.release-seat`;

export function rememberPendingReleaseSeat(stateDir: string, route: string, id: string): void {
  const path = pendingReleaseSeatPath(stateDir, route);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${id}\n`);
}

/** Once the resolved file holds the release seat, the pending id has done its job. */
export function forgetPendingReleaseSeat(stateDir: string, route: string): void {
  rmSync(pendingReleaseSeatPath(stateDir, route), { force: true });
}

/**
 * The seat ids a route's resolved state already holds (CREW-3448), for
 * `connect` to keep a seat it cannot match by Agent reference. Best effort: an
 * unreadable or absent file is "nothing stored". A pending release row wins
 * over the resolved file's: it was only created because that one was gone.
 */
export function readStoredSeats(stateDir: string, route: string): { seats: Partial<Record<RoleName, string>>; releaseSeat?: string } | undefined {
  let raw: any;
  try { raw = readResolvedFile(stateDir, route); } catch { raw = undefined; }
  if (!raw || typeof raw !== 'object') raw = undefined;
  let pending: string | undefined;
  try { pending = readFileSync(pendingReleaseSeatPath(stateDir, route), 'utf8').trim() || undefined; } catch { /* none pending */ }
  if (!raw && !pending) return undefined;
  const seats: Partial<Record<RoleName, string>> = {};
  for (const role of ROLE_NAMES) if (typeof raw?.seats?.[role] === 'string' && raw.seats[role]) seats[role] = raw.seats[role];
  const releaseSeat = pending ?? (typeof raw?.releaseSeat === 'string' && raw.releaseSeat ? raw.releaseSeat : undefined);
  return { seats, ...(releaseSeat ? { releaseSeat } : {}) };
}

function parseResolved(raw: any, m: Missing, where: string): ResolvedIds | undefined {
  if (!raw) return undefined;
  const seats: Partial<Record<RoleName, string>> = {};
  for (const role of ROLE_NAMES) if (raw.seats?.[role]) seats[role] = raw.seats[role];
  const holds: HoldConfig[] = Array.isArray(raw.holds)
    ? raw.holds.map((h: any) => (typeof h === 'string' ? { id: h } : { id: h?.id, role: h?.role ?? '' }))
    : [];
  const agentPersonas: ResolvedIds['agentPersonas'] = {};
  for (const role of ROLE_NAMES) {
    const p = raw.agentPersonas?.[role];
    if (p?.agentId && p?.lastSyncedUpdatedAt) {
      agentPersonas[role] = {
        agentId: p.agentId,
        lastSyncedUpdatedAt: p.lastSyncedUpdatedAt,
        ...(typeof p.historyId === 'string' ? { historyId: p.historyId } : {}),
      };
    }
  }
  const agentSkills: NonNullable<ResolvedIds['agentSkills']> = {};
  for (const [name, s] of Object.entries(raw.agentSkills ?? {})) {
    const skill = s as { skillId?: unknown; lastSyncedUpdatedAt?: unknown };
    if (typeof skill?.skillId === 'string' && typeof skill?.lastSyncedUpdatedAt === 'string') {
      agentSkills[name] = { skillId: skill.skillId, lastSyncedUpdatedAt: skill.lastSyncedUpdatedAt };
    }
  }
  return {
    workspaceId: m.req(raw.workspaceId, `${where}.resolved.workspaceId`),
    projectId: raw.projectId,
    areaModelId: raw.areaModelId,
    areaId: raw.areaId,
    shipsModelId: raw.shipsModelId,
    epicsModelId: raw.epicsModelId,
    mapsModelId: raw.mapsModelId,
    periscopesModelId: raw.periscopesModelId,
    questionsModelId: raw.questionsModelId,
    answersModelId: raw.answersModelId,
    locksModelId: raw.locksModelId,
    recordLinkViewId: raw.recordLinkViewId,
    reposModelId: raw.reposModelId,
    repoNames: raw.repoNames,
    repoRemotes: raw.repoRemotes,
    repoForgeHosts: raw.repoForgeHosts,
    ...(raw.repoSettings && typeof raw.repoSettings === 'object' ? { repoSettings: raw.repoSettings } : {}),
    ...(raw.repoStyleGuides && typeof raw.repoStyleGuides === 'object' ? { repoStyleGuides: raw.repoStyleGuides } : {}),
    styleGuidesModelId: raw.styleGuidesModelId,
    styleGuideTokensModelId: raw.styleGuideTokensModelId,
    styleGuideEntriesModelId: raw.styleGuideEntriesModelId,
    styleGuideExamplesModelId: raw.styleGuideExamplesModelId,
    models: {
      issues: m.req(raw.models?.issues, `${where}.resolved.models.issues`),
      comments: m.req(raw.models?.comments, `${where}.resolved.models.comments`),
      crew: m.req(raw.models?.crew, `${where}.resolved.models.crew`),
    },
    seats,
    operator: m.req(raw.operator, `${where}.resolved.operator`),
    holds,
    contract: raw.contract ?? undefined,
    ...(raw.trackerInterface?.declared === true && typeof raw.trackerInterface.mappingKey === 'string'
      ? { trackerInterface: { declared: true as const, version: String(raw.trackerInterface.version ?? ''), mappingKey: raw.trackerInterface.mappingKey } }
      : {}),
    ...(typeof raw.releaseSeat === 'string' && raw.releaseSeat ? { releaseSeat: raw.releaseSeat } : {}),
    ...(typeof raw.connectedAt === 'string' && raw.connectedAt ? { connectedAt: raw.connectedAt } : {}),
    ...(typeof raw.releaseAgentId === 'string' && raw.releaseAgentId ? { releaseAgentId: raw.releaseAgentId } : {}),
    ...(typeof raw.role === 'string' && raw.role ? { role: raw.role } : {}),
    ...(Array.isArray(raw.capabilityMisses) && raw.capabilityMisses.length > 0
      ? { capabilityMisses: raw.capabilityMisses.filter((x: unknown): x is string => typeof x === 'string') }
      : {}),
    ...(Object.keys(agentPersonas).length > 0 ? { agentPersonas } : {}),
    ...(Object.keys(agentSkills).length > 0 ? { agentSkills } : {}),
  };
}

export interface LoadConfigOptions {
  /**
   * Config text to parse as though it were the contents of `configFile`, which
   * need not exist. `crew connect`'s first-run wizard (CREW-1286) answers the
   * `ship:` questions before any file is written, and writes the file only once
   * the connection has actually resolved.
   */
  text?: string;
  /** Accept a config declaring no routes — the same first-run case. */
  allowNoRoutes?: boolean;
}

export function loadConfig(crewHome: string, configFile?: string, opts: LoadConfigOptions = {}): CrewConfig {
  const file = configFile ?? findConfigFile(crewHome);
  if (opts.text === undefined && !existsSync(file)) {
    throw new ConfigError(
      `no config found. Looked in:\n` +
        configSearchPath(crewHome).map((c) => `  - ${c}`).join('\n') +
        `\n\nCreate the first of those:\n` +
        `  mkdir -p ${dirname(defaultConfigPath())} && cp ${join(crewHome, 'crew.example.yaml')} ${defaultConfigPath()}`,
    );
  }
  let raw: Record<string, any> | null;
  try {
    raw = parse(opts.text ?? readFileSync(file, 'utf8')) as Record<string, any> | null;
  } catch (e) {
    // The YAML library throws with a stack trace naming its own internals,
    // which tells an operator nothing about their file.
    throw new ConfigError(`${file}: not valid YAML — ${(e as Error).message}`);
  }
  if (!raw || typeof raw !== 'object') throw new ConfigError(`${file} is empty or not a mapping`);
  const base = dirname(file);
  const missing = new Missing();

  rejectUnknownKeys(raw, new Set(['ship', 'routes']), 'top-level', file);
  const shipRaw = raw.ship ?? {};
  rejectUnknownKeys(shipRaw, SHIP_KEYS, 'ship', file);
  const declaredPlatform = shipRaw.platform ? String(shipRaw.platform) : undefined;
  if (declaredPlatform && !isShipPlatform(declaredPlatform)) {
    missing.add(`ship.platform must be one of macos|linux|windows (got "${declaredPlatform}")`);
  }
  const maxConcurrentAgentsSet = shipRaw.maxConcurrentAgents !== undefined;
  let maxConcurrentAgents = maxConcurrentAgentsSet ? Number(shipRaw.maxConcurrentAgents) : 2;
  if (!Number.isInteger(maxConcurrentAgents) || maxConcurrentAgents < 1) {
    missing.add(`ship.maxConcurrentAgents must be a positive integer (got "${shipRaw.maxConcurrentAgents}")`);
  }
  const roleConcurrency: Partial<Record<RoleName, number>> = {};
  const roleConcurrencyRaw: unknown = shipRaw.roleConcurrency;
  if (roleConcurrencyRaw !== undefined && roleConcurrencyRaw !== null) {
    if (typeof roleConcurrencyRaw !== 'object' || Array.isArray(roleConcurrencyRaw)) {
      missing.add('ship.roleConcurrency must be a map of role to a positive integer');
    } else {
      for (const [role, v] of Object.entries(roleConcurrencyRaw)) {
        if (!(ROLE_NAMES as string[]).includes(role)) {
          missing.add(`ship.roleConcurrency.${role} is not a role (expected one of ${ROLE_NAMES.join(', ')})`);
          continue;
        }
        const n = Number(v);
        if (!Number.isInteger(n) || n < 1) {
          missing.add(`ship.roleConcurrency.${role} must be a positive integer (got "${String(v)}")`);
          continue;
        }
        roleConcurrency[role as RoleName] = n;
      }
    }
  }
  // CREW-2821: an operator who sets roleConcurrency should not also have to raise
  // the ship cap. Unset, it defaults to the sum of the role caps; set, it stays
  // an explicit machine-wide ceiling.
  if (!maxConcurrentAgentsSet && Object.keys(roleConcurrency).length > 0) {
    maxConcurrentAgents = ROLE_NAMES.filter((r) => r !== 'pair').reduce((n, r) => n + (roleConcurrency[r] ?? 1), 0);
  }
  const streamRetentionDays = shipRaw.streamRetentionDays === undefined ? 7 : Number(shipRaw.streamRetentionDays);
  if (!Number.isInteger(streamRetentionDays) || streamRetentionDays < 1) {
    missing.add(`ship.streamRetentionDays must be a positive integer (got "${shipRaw.streamRetentionDays}")`);
  }
  const stateMaxBytes = shipRaw.stateMaxBytes === undefined ? 2 * 1024 * 1024 * 1024 : Number(shipRaw.stateMaxBytes);
  if (!Number.isInteger(stateMaxBytes) || stateMaxBytes < 1) {
    missing.add(`ship.stateMaxBytes must be a positive integer (got "${shipRaw.stateMaxBytes}")`);
  }
  const maxPeriscopes = shipRaw.maxPeriscopes === undefined ? DEFAULT_MAX_PERISCOPES : Number(shipRaw.maxPeriscopes);
  if (!Number.isInteger(maxPeriscopes) || maxPeriscopes < 1) {
    missing.add(`ship.maxPeriscopes must be a positive integer (got "${shipRaw.maxPeriscopes}")`);
  }
  if (shipRaw.relayPreviews !== undefined && typeof shipRaw.relayPreviews !== 'boolean') {
    missing.add(`ship.relayPreviews must be true or false (got "${String(shipRaw.relayPreviews)}")`);
  }
  if (shipRaw.relayPreviews === true && !shipRaw.relayHost) {
    missing.add('ship.relayPreviews is true but ship.relayHost is not set — a relayed preview needs the relay');
  }
  const periscopeIdleMinutes = shipRaw.periscopeIdleMinutes === undefined ? DEFAULT_PERISCOPE_IDLE_MINUTES : Number(shipRaw.periscopeIdleMinutes);
  if (!Number.isInteger(periscopeIdleMinutes) || periscopeIdleMinutes < 1) {
    missing.add(`ship.periscopeIdleMinutes must be a positive integer (got "${shipRaw.periscopeIdleMinutes}")`);
  }
  const intelStartupSeconds = shipRaw.intelStartupSeconds === undefined ? DEFAULT_INTEL_STARTUP_SECONDS : Number(shipRaw.intelStartupSeconds);
  if (!Number.isInteger(intelStartupSeconds) || intelStartupSeconds < 1) {
    missing.add(`ship.intelStartupSeconds must be a positive integer (got "${shipRaw.intelStartupSeconds}")`);
  }
  const mapTokenBudget = shipRaw.mapTokenBudget === undefined ? DEFAULT_MAP_TOKEN_BUDGET : Number(shipRaw.mapTokenBudget);
  if (!Number.isInteger(mapTokenBudget) || mapTokenBudget < 1) {
    missing.add(`ship.mapTokenBudget must be a positive integer (got "${shipRaw.mapTokenBudget}")`);
  }
  const noopRunRepeats = shipRaw.noopRunRepeats === undefined ? undefined : Number(shipRaw.noopRunRepeats);
  if (noopRunRepeats !== undefined && (!Number.isInteger(noopRunRepeats) || noopRunRepeats < 1)) {
    missing.add(`ship.noopRunRepeats must be a positive integer (got "${shipRaw.noopRunRepeats}")`);
  }
  const secretStoreRaw = shipRaw.secretStore === undefined ? 'auto' : shipRaw.secretStore;
  if (!isSecretStoreMode(secretStoreRaw)) {
    missing.add(`ship.secretStore must be one of ${SECRET_STORE_MODES.join(' | ')} (got "${String(shipRaw.secretStore)}")`);
  }
  const secretStore: SecretStoreMode = isSecretStoreMode(secretStoreRaw) ? secretStoreRaw : 'auto';
  const eventsRotateBytes = shipRaw.eventsRotateBytes === undefined ? DEFAULT_EVENTS_ROTATE_BYTES : Number(shipRaw.eventsRotateBytes);
  if (!Number.isInteger(eventsRotateBytes) || eventsRotateBytes < 1) {
    missing.add(`ship.eventsRotateBytes must be a positive integer (got "${shipRaw.eventsRotateBytes}")`);
  }
  const maxThinkingTokens = shipRaw.agent?.maxThinkingTokens === undefined
    ? DEFAULT_MAX_THINKING_TOKENS
    : Number(shipRaw.agent.maxThinkingTokens);
  if (!Number.isInteger(maxThinkingTokens) || maxThinkingTokens < 0) {
    missing.add(`ship.agent.maxThinkingTokens must be a non-negative integer (got "${shipRaw.agent?.maxThinkingTokens}")`);
  }
  const toolchains = parseToolchains(shipRaw.toolchains, base, missing, file);
  const toolchainNames = new Set([LEGACY_TOOLCHAIN, ...toolchains.map((x) => x.name)]);
  const pair = parsePair(shipRaw.pair, missing);
  const shipToolchain = shipRaw.toolchain === undefined ? undefined : String(shipRaw.toolchain);
  if (shipToolchain !== undefined && !toolchainNames.has(shipToolchain)) {
    missing.add(`ship.toolchain "${shipToolchain}" is not defined (have: ${[...toolchainNames].join(', ')})`);
  }
  // Relative to the CONFIG's directory, not the checkout: config and state
  // belong to the machine and should travel together. Computed here, ahead
  // of the ship object below, because the routes loop needs it too — each
  // route's resolved ids are read from underneath it.
  const stateDir = expand(shipRaw.stateDir ?? 'state', base);

  const routesRaw = raw.routes;
  if (!opts.allowNoRoutes && (!Array.isArray(routesRaw) || routesRaw.length === 0)) {
    missing.add('routes (at least one)');
  }

  // Each route gets its OWN `Missing` and its own try/catch: a route is
  // someone else's project on this same ship, so a typo in ITS block (an
  // unknown key, a missing dir) must not `process.exit` a ship that is also
  // mid-release for every other route. See the `warnings` doc comment.
  const routeWarnings: string[] = [];
  const routes: Route[] = (Array.isArray(routesRaw) ? routesRaw : []).flatMap((c: any, i: number) => {
    const where = `routes[${i}]`;
    const routeMissing = new Missing();
    try {
      return [parseOneRoute(c, where, file, base, stateDir, raw, routeMissing, crewHome, toolchainNames)];
    } catch (e) {
      const label = typeof c?.route === 'string' && c.route ? `"${c.route}"` : where;
      routeWarnings.push(`route ${label} dropped — ${(e as Error).message}`);
      return [];
    }
  });

  // Every declared route failed — there is nothing this ship could run, so
  // this IS fatal, same as declaring no routes at all — unless the caller
  // opted into `allowNoRoutes` (`crew repos add`, which exists to fix a route
  // that is dropped only because it names no `dir`/`repos` yet).
  if (!opts.allowNoRoutes && Array.isArray(routesRaw) && routesRaw.length > 0 && routes.length === 0) {
    throw new ConfigError(routeWarnings.join('\n'));
  }

  const seen = routes.map((r) => r.route);
  const dupe = seen.find((n, i) => n && seen.indexOf(n) !== i);
  if (dupe) missing.add(`routes: duplicate route "${dupe}" — a route addresses itself, so it must be unique`);

  missing.throwIfAny(file);

  // Every default session store (seat keys, hydrateApiKeys, connect) follows this ship's setting.
  configureSecretStore({ mode: secretStore, stateDir });

  const shipRunner = parseShipRunner(shipRaw.runner);
  const shipSandbox = parseShipSandbox(shipRaw.sandbox);

  return {
    ship: {
      name: shipRaw.name ?? 'this ship',
      platform: (declaredPlatform as ShipPlatform) ?? hostPlatform(),
      agent: {
        bin: expandCommand(String(shipRaw.agent?.bin ?? 'claude'), base),
        model: shipRaw.agent?.model ?? 'claude-sonnet-5',
        maxThinkingTokens,
      },
      ...(shipRunner ? { runner: shipRunner, ...(shipSandbox ? { sandbox: shipSandbox } : {}) } : {}),
      ...(toolchains.length > 0 ? { toolchains } : {}),
      ...(shipToolchain !== undefined ? { toolchain: shipToolchain } : {}),
      ...(pair ? { pair } : {}),
      shell: shipRaw.shell,
      extraPath: shipRaw.extraPath,
      useNvm: shipRaw.useNvm !== false,
      nvmSh: shipRaw.nvmSh,
      stateDir,
      logFile: expand(shipRaw.logFile ?? join(tmpdir(), 'crew.log'), base),
      userAgent: shipRaw.userAgent ?? `Mozilla/5.0 CrewAgent/${crewVersion(crewHome)}`,
      maxConcurrentAgents,
      maxConcurrentAgentsSet,
      roleConcurrency,
      streamRetentionDays,
      eventsRotateBytes,
      stateMaxBytes,
      relayHost: shipRaw.relayHost ? String(shipRaw.relayHost) : undefined,
      // 2222 matches the relay's own RELAY_SSH_PORT default (crew-relay README).
      relayPort: shipRaw.relayPort !== undefined ? Number(shipRaw.relayPort) : 2222,
      relayHttpPort: shipRaw.relayHttpPort !== undefined ? Number(shipRaw.relayHttpPort) : 443,
      relayPublicDomain: shipRaw.relayPublicDomain ? String(shipRaw.relayPublicDomain) : undefined,
      passengerImage: shipRaw.passengerImage ? String(shipRaw.passengerImage) : undefined,
      cloneScheme: parseCloneScheme(shipRaw.cloneScheme),
      forges: parseShipForges(shipRaw.forges),
      previewHost: shipRaw.previewHost ? String(shipRaw.previewHost).trim() || undefined : undefined,
      relayPreviews: shipRaw.relayPreviews === true ? true : undefined,
      maxPeriscopes,
      periscopeIdleMinutes,
      intelStartupSeconds,
      mapTokenBudget,
      ...(noopRunRepeats !== undefined ? { noopRunRepeats } : {}),
      ...(typeof shipRaw.autoSyncAgents === 'boolean' ? { autoSyncAgents: shipRaw.autoSyncAgents } : {}),
      secretStore,
      env: parseShipEnv(shipRaw.env),
    },
    routes,
    crewHome,
    configFile: file,
    warnings: routeWarnings,
  };
}

/** A bare command name stays bare, so PATH finds it; anything path-like is expanded like other paths. */
function expandCommand(cmd: string, base: string): string {
  return cmd.includes('/') || cmd.startsWith('~') ? expand(cmd, base) : cmd;
}

const TOOLCHAIN_KEYS = new Set(['harness', 'bin', 'launcher', 'launcherBin', 'model', 'tiers', 'args', 'env', 'maxThinkingTokens', 'auth', 'maxRunMinutes']);

/**
 * The largest `maxRunMinutes` the daemon's timer can honour: Node clamps a
 * `setTimeout` delay above 2^31-1 ms to 1 ms, which would kill every run at once.
 */
export const MAX_RUN_MINUTES_CEILING = Math.floor((2 ** 31 - 1) / 60_000);

/** A `maxRunMinutes` value (CREW-2786): a non-negative integer, 0 meaning no limit; undefined when absent. */
function parseMaxRunMinutes(raw: unknown, where: string, missing: Missing): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    missing.add(`${where} must be a non-negative integer number of minutes, 0 for no limit (got "${String(raw)}")`);
    return undefined;
  }
  if (n > MAX_RUN_MINUTES_CEILING) {
    missing.add(`${where} is too large (${n}); the most it can be is ${MAX_RUN_MINUTES_CEILING} minutes — use 0 for no limit`);
    return undefined;
  }
  return n;
}

/** A route's `assistedRoles` (CREW-3258): a list of role names, [] meaning off; undefined when absent. */
function parseAssistedRoles(raw: unknown, where: string, missing: Missing): RoleName[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    missing.add(`${where} must be a list of roles (expected any of ${ROLE_NAMES.join(', ')}), [] to turn the marking off`);
    return undefined;
  }
  const out: RoleName[] = [];
  for (const r of raw) {
    if (!(ROLE_NAMES as string[]).includes(String(r))) {
      missing.add(`${where} has "${String(r)}", which is not a role (expected any of ${ROLE_NAMES.join(', ')})`);
      continue;
    }
    if (!out.includes(r as RoleName)) out.push(r as RoleName);
  }
  return out;
}

/** `ship.pair`: a list of harness names (CREW-1517). Undefined when absent. */
function parsePair(raw: unknown, missing: Missing): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    missing.add('ship.pair must be a list of harness names');
    return undefined;
  }
  const out: string[] = [];
  for (const h of raw.map(String)) {
    if (!isPairHarness(h)) missing.add(`ship.pair "${h}" is not a harness Pair can be installed for (have: ${PAIR_HARNESS_NAMES.join(', ')})`);
    else if (!out.includes(h)) out.push(h);
  }
  return out;
}

/** The harnesses Pair is installed for on this ship. */
export function shipPair(ship: Ship): string[] {
  return ship.pair ?? DEFAULT_PAIR;
}

/**
 * Parses the ship's `toolchains:` map (CREW-1511). Every problem is reported
 * against `ship.toolchains.<name>` so a typo points at its own entry; the
 * defaults for `bin`, `model` and `tiers` come from the entry's harness.
 */
function parseToolchains(raw: unknown, base: string, missing: Missing, file: string): ToolchainSpec[] {
  if (raw === undefined || raw === null) return [];
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    missing.add('ship.toolchains must be a mapping of name → toolchain');
    return [];
  }
  const out: ToolchainSpec[] = [];
  for (const [name, entryRaw] of Object.entries(raw as Record<string, any>)) {
    const where = `ship.toolchains.${name}`;
    if (!entryRaw || typeof entryRaw !== 'object' || Array.isArray(entryRaw)) {
      missing.add(`${where} must be a mapping`);
      continue;
    }
    rejectUnknownKeys(entryRaw, TOOLCHAIN_KEYS, where, file);
    const harness = String(entryRaw.harness ?? '');
    if (!isHarness(harness)) {
      missing.add(`${where}.harness must be one of ${HARNESS_NAMES.join('|')} (got "${harness}")`);
      continue;
    }
    const adapter = adapterFor(harness);
    const tiers: Partial<Record<Tier, ToolchainTier>> = { ...adapter.defaultTiers };
    for (const [tier, v] of Object.entries((entryRaw.tiers ?? {}) as Record<string, any>)) {
      if (!(TIERS as readonly string[]).includes(tier)) {
        missing.add(`${where}.tiers.${tier} is not a tier (have: ${TIERS.join(', ')})`);
        continue;
      }
      if (!v || typeof v.model !== 'string' || !v.model) {
        missing.add(`${where}.tiers.${tier}.model is required`);
        continue;
      }
      tiers[tier as Tier] = { model: v.model, ...(v.reasoning !== undefined ? { reasoning: String(v.reasoning) } : {}) };
    }
    const args = entryRaw.args ?? [];
    if (!Array.isArray(args)) missing.add(`${where}.args must be a list of strings`);
    const env = entryRaw.env ?? {};
    if (typeof env !== 'object' || Array.isArray(env)) missing.add(`${where}.env must be a mapping of name → value`);
    const maxThinkingTokens = entryRaw.maxThinkingTokens === undefined ? DEFAULT_MAX_THINKING_TOKENS : Number(entryRaw.maxThinkingTokens);
    if (!Number.isInteger(maxThinkingTokens) || maxThinkingTokens < 0) {
      missing.add(`${where}.maxThinkingTokens must be a non-negative integer (got "${entryRaw.maxThinkingTokens}")`);
    }
    const maxRunMinutes = parseMaxRunMinutes(entryRaw.maxRunMinutes, `${where}.maxRunMinutes`, missing);
    let auth: 'subscription' | 'inherit' | 'workspace' | undefined;
    if (entryRaw.auth !== undefined) {
      if (entryRaw.auth !== 'subscription' && entryRaw.auth !== 'inherit' && entryRaw.auth !== 'workspace') {
        missing.add(`${where}.auth must be subscription|inherit|workspace (got "${entryRaw.auth}")`);
      } else if (harness !== 'claude') {
        missing.add(`${where}.auth is only supported on the claude harness (${entryRaw.auth === 'workspace' ? 'workspace is not available for codex or gemini yet' : 'got ' + harness})`);
      } else {
        auth = entryRaw.auth;
      }
    }
    out.push({
      name, harness,
      ...(auth ? { auth } : {}),
      bin: expandCommand(String(entryRaw.bin ?? adapter.defaultBin), base),
      ...(entryRaw.launcher ? { launcher: expandCommand(String(entryRaw.launcher), base) } : {}),
      ...(entryRaw.launcher && entryRaw.launcherBin ? { launcherBin: expandCommand(String(entryRaw.launcherBin), base) } : {}),
      model: String(entryRaw.model ?? tiers.standard?.model ?? adapter.defaultModel),
      tiers,
      args: Array.isArray(args) ? args.map(String) : [],
      env: Object.fromEntries(Object.entries(env as Record<string, unknown>).map(([k, v]) => [k, String(v)])),
      maxThinkingTokens,
      ...(maxRunMinutes !== undefined ? { maxRunMinutes } : {}),
    });
  }
  return out;
}

function parseOneRoute(
  c: any, where: string, file: string, base: string, stateDir: string, raw: Record<string, any>,
  missing: Missing, crewHome: string, toolchainNames: Set<string>,
): Route {
  rejectUnknownKeys(c, ROUTE_KEYS, `${where}`, file);
  const toolchain = c?.toolchain === undefined ? undefined : String(c.toolchain);
  const maxRunMinutes = parseMaxRunMinutes(c?.maxRunMinutes, `${where}.maxRunMinutes`, missing);
  const assistedRoles = parseAssistedRoles(c?.assistedRoles, `${where}.assistedRoles`, missing);
  if (toolchain !== undefined && !toolchainNames.has(toolchain)) {
    missing.add(`${where}.toolchain "${toolchain}" is not defined in ship.toolchains (have: ${[...toolchainNames].join(', ')})`);
  }
  // A workspace alone is `<workspace>/issues` (CREW-4930), normalized here so state files, logs and duplicate checks only see the full name.
  const declared = missing.req(c?.route, `${where}.route`) as string;
  const route = typeof declared === 'string' ? fullRouteName(declared) : declared;
  if (c?.hostPeriscopes === true && c?.hostPassengers !== true) {
    missing.add(`${where} (route "${route}") sets hostPeriscopes: true without hostPassengers: true — a Passenger must be able to board before they can open a periscope`);
  }
  const routeParts = route ? route.split('/') : [];
  const routeWellFormed = routeParts.length === 2 && routeParts.every(Boolean);
  if (route && !routeWellFormed) {
    missing.add(`${where}.route must be "workspace/project" (got "${route}")`);
  }
  // `repos` or `dir` — one of them must say where the code is. An entry may
  // be a bare dir string, or an object naming its dir plus its own
  // hooks/labels/release overrides — see Route.repoOverrides.
  const repoDirs: Record<string, string> = {};
  const repoOverrides: Route['repoOverrides'] = {};
  if (c?.repos && typeof c.repos === 'object') {
    for (const [name, entry] of Object.entries(c.repos as Record<string, unknown>)) {
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const e = entry as Record<string, any>;
        rejectUnknownKeys(e, REPO_ENTRY_KEYS, `${where}.repos.${name}`, file);
        repoDirs[name] = expand(String(missing.req(e.dir, `${where}.repos.${name}.dir`) || ''), base);
        const repoToolchain = e.toolchain === undefined ? undefined : String(e.toolchain);
        if (repoToolchain !== undefined && !toolchainNames.has(repoToolchain)) {
          missing.add(`${where}.repos.${name}.toolchain "${repoToolchain}" is not defined in ship.toolchains (have: ${[...toolchainNames].join(', ')})`);
        }
        if (e.hooks || e.labels || e.release || e.branch || e.hostPassengers !== undefined || e.worktreeName !== undefined || repoToolchain !== undefined) {
          repoOverrides[name] = {
            hooks: e.hooks, labels: e.labels,
            release: e.release ? parseReleaseOverride(e.release, `${where}.repos.${name}`, file) : undefined,
            // Omitted entirely rather than `branch: undefined` when absent —
            // an explicit key with an undefined value is not the same object
            // shape as one that never had the key, and existing callers
            // compare this literally.
            ...(e.branch ? { branch: parseBranchOverride(e.branch, `${where}.repos.${name}`, file) } : {}),
            ...(e.hostPassengers !== undefined ? { hostPassengers: e.hostPassengers === true } : {}),
            ...(e.worktreeName !== undefined ? { worktreeName: parseWorktreeName(e.worktreeName, `${where}.repos.${name}`, file) } : {}),
            ...(repoToolchain !== undefined ? { toolchain: repoToolchain } : {}),
          };
        }
      } else {
        repoDirs[name] = expand(String(entry), base);
      }
    }
  }
  const hasRepos = Object.keys(repoDirs).length > 0;
  const reposBasePath = expand(String(c?.reposBasePath ?? raw.ship?.reposBasePath ?? DEFAULT_REPOS_BASE_PATH), base);
  // A route naming neither `dir:` nor any `repos:` entry (an absent key or an
  // explicit empty map, as 0.75.x wrote) is the first-run shape (CREW-2516):
  // nothing is checked out yet, and `crew repos clone` fills it. `dir` is then
  // the clone base, flagged so nothing treats it as a checkout.
  const dirIsCloneBase = !c?.dir && !hasRepos && !Array.isArray(c?.repos);
  const dir = c?.dir
    ? expand(String(c.dir), base)
    : hasRepos
      ? Object.values(repoDirs)[0]!
      : dirIsCloneBase
        ? join(reposBasePath, splitRoute(route)[0])
        : '';
  // A rate scalar, never a switch: 0 or below would let a weight silently
  // starve the route, exactly the misuse `enabled: false` exists to do
  // honestly instead (see the Route.weight doc comment).
  const weight: number | undefined = c?.weight === undefined ? undefined : Number(c.weight);
  if (weight !== undefined && !(Number.isFinite(weight) && weight > 0)) {
    missing.add(`${where}.weight must be a positive number (got "${c?.weight}")`);
  }
  const result: Route = {
    route,
    enabled: c?.enabled === true,
    area: c?.area,
    dir,
    ...(dirIsCloneBase ? { dirIsCloneBase: true } : {}),
    repos: repoDirs,
    reposBasePath,
    repoOverrides,
    worktreePrefix: c?.worktreePrefix ? String(c.worktreePrefix) : undefined,
    ...(toolchain !== undefined ? { toolchain } : {}),
    ...(maxRunMinutes !== undefined ? { maxRunMinutes } : {}),
    ...(assistedRoles !== undefined ? { assistedRoles } : {}),
    ...(typeof c?.autoSyncAgents === 'boolean' ? { autoSyncAgents: c.autoSyncAgents } : {}),
    promptsDir: resolvePromptsDir(c?.promptSet ? String(c.promptSet) : undefined, crewHome, base),
    weight,
    baseUrl: String(c?.baseUrl ?? raw.ship?.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, ''),
    // Keys are workspace-scoped in general, so a route normally brings its
    // own — but nothing stops one key being valid for several workspaces
    // (a personal account key, say), and a ship declaring it once is one
    // fewer secret to keep in sync across routes.
    apiKey: c?.apiKey ?? raw.ship?.apiKey,
    apiKeyFile: c?.apiKeyFile ? expand(c.apiKeyFile, dir) : undefined,
    apiKeyVar: c?.apiKeyVar,
    hooks: { test: c?.hooks?.test, build: c?.hooks?.build, deploy: c?.hooks?.deploy, notify: c?.hooks?.notify },
    labels: {
      test: c?.labels?.test ?? c?.hooks?.test,
      build: c?.labels?.build ?? c?.hooks?.build,
      deploy: c?.labels?.deploy ?? c?.hooks?.deploy,
    },
    release: parseReleaseOverride(c?.release, where, file),
    branch: parseBranchOverride(c?.branch, where, file),
    ...(c?.prReview !== undefined ? (() => { const v = parseReviewSettings(c.prReview, (m) => new ConfigError(`${file}: ${where}.${m}`)); return v ? { prReview: v } : {}; })() : {}),
    hostPassengers: c?.hostPassengers === true,
    hostPeriscopes: c?.hostPeriscopes === true,
  };
  // The state-tree file wins when both exist: it's what `crew connect`
  // manages going forward, and an authored `resolved:`/`contract:` block in
  // crew.yaml is only a legacy or hand-filled fallback (see the file
  // comment at the top) — a workspace's own status/priority/severity
  // choices are tracker data, not a fact about this machine, so once
  // discovery can populate them the state file is the source of truth and
  // `crew.yaml` is the escape hatch, not the primary path.
  const resolvedFile = routeWellFormed ? readResolvedFile(stateDir, route) : undefined;
  result.resolved = parseResolved(resolvedFile ?? c?.resolved, missing, where);
  // CREW-3579: an app that declares the interface is read through its own
  // declaration; a `contract:` override in crew.yaml never applies to it.
  const declaredApp = resolvedFile?.trackerInterface?.declared === true;
  result.contract = declaredApp ? resolvedFile?.contract ?? null : resolvedFile?.contract ?? c?.contract ?? null;
  result.contractAuthored = !!c?.contract;
  missing.throwIfAny(file);
  return result;
}

/**
 * Which route (if any) owns the checkout at `dir` — how something started
 * from inside a repo (an IDE session, a shell) rather than by an operator
 * naming a route on the command line, works out which board it belongs to.
 * Matches `dir` itself or any ancestor of it against every checkout
 * `reposOf` lists for each route, so it works from a subdirectory of the
 * checkout too. Returns undefined rather than throwing — the caller (e.g. a
 * `SessionStart` hook) treats "not a crew checkout" as a normal, silent case.
 */
export function routeForDir(cfg: CrewConfig, dir: string): Route | undefined {
  return locateDir(cfg, dir)?.route;
}

/** A configured checkout found from a directory. */
export interface DirLocation { route: Route; repo: RepoTarget; checkout: string }

/**
 * Which route and repository own `dir` — `routeForDir` plus the repository,
 * and able to see through a git worktree (CREW-2866). A worktree lives beside
 * its checkout (`../crew-2866`), not inside it, so when `dir` is in no
 * configured checkout `commonDirOf(dir)` (the `.git` directory it shares with
 * its parent checkout, as `git rev-parse --git-common-dir` prints it) is
 * resolved and its parent directory tried. Returns undefined rather than
 * throwing: "not a crew checkout" is an ordinary answer.
 */
export function locateDir(
  cfg: CrewConfig,
  dir: string,
  commonDirOf?: (dir: string) => string | undefined,
): DirLocation | undefined {
  const within = (base: string, target: string) => {
    const b = resolve(base);
    return target === b || target.startsWith(`${b}/`);
  };
  const find = (target: string): DirLocation | undefined => {
    for (const route of cfg.routes) {
      const repo = reposOf(route).find((x) => within(x.dir, target));
      if (repo) return { route, repo, checkout: resolve(repo.dir) };
    }
    return undefined;
  };
  const target = resolve(dir);
  const direct = find(target);
  if (direct) return direct;
  const common = commonDirOf?.(target);
  return common ? find(dirname(resolve(target, common))) : undefined;
}

/**
 * Look a route up by the reference a person typed — how `crew run <route>` addresses one:
 * its `workspace/project` string, or the workspace alone for `<workspace>/issues`.
 */
export function findRoute(cfg: CrewConfig, route?: string): Route {
  if (!route) {
    const enabled = cfg.routes.filter((r) => r.enabled);
    if (enabled.length === 1) return enabled[0] as Route;
    if (cfg.routes.length === 1) return cfg.routes[0] as Route;
    throw new ConfigError(
      `this ship has ${cfg.routes.length} routes — name one: ${cfg.routes.map((r) => r.route).join(', ')}`,
    );
  }
  const names = cfg.routes.map((r) => r.route);
  const wanted = canonicalRouteName(route, names);
  const found = cfg.routes.find((r) => r.route === wanted);
  if (!found) {
    throw new ConfigError(`no route "${route}" (have: ${names.join(', ')}; a workspace alone means <workspace>/issues)`);
  }
  return found;
}

/**
 * Where a ticket's work happens on this machine.
 *
 * ticket.repo_id -> the Repos row's name -> the configured directory. Falls
 * back to the route's single `dir` when the area has one repo, which is the
 * common case and what every route looked like before areas could span
 * several.
 *
 * Returns null when a ticket names a repo this ship has no checkout for —
 * that is a real state (another ship may serve it), and the caller reports it
 * rather than working the wrong directory.
 */
export function dirForRepo(r: Route, repoId?: string | null): string | null {
  return repoTargetFor(r, repoId)?.dir ?? null;
}

/**
 * The full target (dir, and a `remote` when the dir is a derived one that
 * may not exist yet) for the repo a ticket names — what `ensureRepoCheckout`
 * (git.ts) needs before handing that ticket to an agent, one step up from
 * `dirForRepo`'s bare path.
 */
export function repoTargetFor(r: Route, repoId?: string | null): RepoTarget | null {
  const names = r.resolved?.repoNames;
  if (!repoId || !names) return Object.keys(r.repos).length || r.dirIsCloneBase ? null : { name: basename(r.dir), dir: r.dir };
  const name = names[repoId];
  if (!name) return null;
  return reposOf(r).find((t) => t.name === name) ?? null;
}

/**
 * The reverse of `resolved.repoNames` (id -> name): given a repo's name as
 * the route's own `repos` map or `RepoTarget` uses it, find its row id in
 * the tracker's `Repos` table. Needed wherever a NEW ticket has to be filed
 * with a `repo` column pointing at an existing Repos row (ISSUE-411).
 */
export function repoIdForName(r: Route, name: string): string | undefined {
  const names = r.resolved?.repoNames;
  if (!names) return undefined;
  for (const [id, n] of Object.entries(names)) if (n === name) return id;
  return undefined;
}

/**
 * The `Repos` row settings of one of this route's checkouts, from the resolved
 * snapshot. A one-repository route names its checkout after the directory, which
 * need not match the row, so a lone row is that checkout's.
 */
export function rowSettingsFor(r: Route, name: string): RepoRowCells | undefined {
  const rows = Object.keys(r.resolved?.repoNames ?? {});
  const id = repoIdForName(r, name) ?? (rows.length === 1 && reposOf(r).length === 1 ? rows[0] : undefined);
  return id ? r.resolved?.repoSettings?.[id] : undefined;
}

/**
 * The branch a sandbox ship reads a repository's contract from in its mirror: it
 * has to be known before the file is, so it comes from the ship, else the row.
 */
export function mirrorBaseOf(r: Route, name: string): string {
  return r.branch?.base ?? parseRowCells(rowSettingsFor(r, name)).values.branchBase ?? 'main';
}

/**
 * The API key for one route. Never logged. Resolution order: explicit
 * `apiKey`, then the `apiKeyVar` line inside `apiKeyFile`, then the
 * `CREW_API_KEY` process environment variable (one documented name, no
 * per-route variants — a ship with routes on different keys keeps using
 * per-route config). Under launchd the variable must be in the job's own
 * environment, not an interactive shell's. The OS keychain is filled into
 * `route.apiKey` ahead of this by `hydrateApiKeys`.
 */
export function resolveApiKey(r: Route): string {
  if (r.apiKey) return r.apiKey;
  if (r.apiKeyFile && r.apiKeyVar && existsSync(r.apiKeyFile)) {
    for (const line of readFileSync(r.apiKeyFile, 'utf8').split('\n')) {
      const m = line.match(new RegExp(`^${r.apiKeyVar}=(.*)$`));
      if (m) return (m[1] ?? '').trim().replace(/^["']|["']$/g, '');
    }
  }
  const fromEnv = process.env.CREW_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  throw new ConfigError(
    `route "${r.route}": no API key (looked for, in order: apiKey; ${r.apiKeyVar ?? 'VAR'} in ${r.apiKeyFile ?? '<unset>'}; CREW_API_KEY in the environment)`,
  );
}

/**
 * Where `resolveApiKey` finds this route's key, in the same order, without
 * returning the key (CREW-2350). `keychain` means `hydrateApiKeys` filled
 * `route.apiKey` from the OS keychain; `none` means no key resolves.
 */
export function credentialSource(r: Route): 'inline' | 'keychain' | 'apiKeyFile' | 'CREW_API_KEY' | 'none' {
  if (r.apiKey) return KEYCHAIN_ELIGIBLE_ROUTES.has(r) ? 'keychain' : 'inline';
  if (r.apiKeyFile && r.apiKeyVar && existsSync(r.apiKeyFile)) {
    const re = new RegExp(`^${r.apiKeyVar}=`);
    if (readFileSync(r.apiKeyFile, 'utf8').split('\n').some((l) => re.test(l))) return 'apiKeyFile';
  }
  return process.env.CREW_API_KEY?.trim() ? 'CREW_API_KEY' : 'none';
}

/**
 * The key of a configured route on the same host and the same workspace as a
 * `crew connect <workspace>` run (CREW-3912), with how that route stores it, so
 * the block connect renders for a sibling project names the key the same way.
 * Never a route on another host or in another workspace: a key belongs to one
 * workspace on one host. `sameWorkspace` lets the caller fold in the
 * secondary-workspace address forms; `undefined` when no route qualifies.
 */
export function siblingRouteKey(
  routes: Route[], host: string, sameWorkspace: (routeWorkspace: string) => boolean,
  hostOf: (baseUrl: string) => string,
): { apiKey: string; source: 'inline' | 'keychain' | 'apiKeyFile' | 'CREW_API_KEY'; workspace: string; apiKeyFile?: string; apiKeyVar?: string } | undefined {
  for (const r of routes) {
    const [workspace] = splitRoute(r.route);
    if (hostOf(r.baseUrl) !== host || !sameWorkspace(workspace)) continue;
    const source = credentialSource(r);
    if (source === 'none') continue;
    try {
      return {
        apiKey: resolveApiKey(r), source, workspace,
        ...(source === 'apiKeyFile' ? { apiKeyFile: r.apiKeyFile, apiKeyVar: r.apiKeyVar } : {}),
      };
    } catch { /* unreadable key: try the next route */ }
  }
  return undefined;
}

/**
 * Routes `hydrateApiKeys` has decided are keychain-backed — those that had
 * neither an explicit `apiKey` nor a working `apiKeyFile`/`apiKeyVar` pair
 * the FIRST time it ever saw them. Remembered per `Route` object (not
 * recomputed from `route.apiKey`, which this same function goes on to set)
 * so a later call — the daemon's per-cycle re-hydrate — knows which routes
 * it is allowed to keep refreshing from the keychain even after the first
 * call already gave one an in-memory `apiKey`, while a route with a real
 * `crew.yaml`-declared `apiKey`/`apiKeyFile` is never added here and so is
 * never touched by a later call either, however that file later behaves.
 */
const KEYCHAIN_ELIGIBLE_ROUTES = new WeakSet<Route>();

/**
 * Fills in `route.apiKey` (in memory only — this never writes back to
 * `crew.yaml`) for any route with no other way to resolve one, from
 * whatever `@tablation/client`'s OS keychain (`getSessionStore` — macOS
 * Keychain, Linux libsecret, Windows Credential Manager) already holds for
 * that route's `baseUrl` host + workspace slug. That's the exact store
 * `crew connect`'s device-login path (and `tablation login`) write a fresh
 * session into (ISSUE-966) — this is the read side.
 *
 * Called once, right after `loadConfig`, in `cli.ts`'s entry point, and
 * again every cycle by the daemon's poll loop (`daemon.ts#runOnePass`) so a
 * re-`crew connect` (a new keychain session) takes effect on the next cycle
 * without a restart — see `KEYCHAIN_ELIGIBLE_ROUTES` above for how repeat
 * calls stay scoped to only the routes that were ever keychain-eligible in
 * the first place. `resolveApiKey` itself stays synchronous and unaware
 * this ran; the ~15 existing call sites are unchanged. A route this can't
 * help (no keychain support on this platform, no session stored, or a
 * malformed `route` string) is simply left as `resolveApiKey` already
 * treats it — this function never throws.
 */
export async function hydrateApiKeys(
  routes: Route[],
  // Injectable for tests, which must never touch a real OS keychain — see
  // hydrateApiKeys.test.ts. Defaults to the real `@tablation/client` backend.
  getStore: () => SessionStore = getSessionStore,
): Promise<void> {
  let store: SessionStore | undefined;
  let storeUnavailable = false;

  for (const route of routes) {
    if (!KEYCHAIN_ELIGIBLE_ROUTES.has(route)) {
      try {
        resolveApiKey(route);
        continue; // an explicit apiKey or a working apiKeyFile already covers this route
      } catch {
        KEYCHAIN_ELIGIBLE_ROUTES.add(route);
      }
    }
    if (storeUnavailable) continue;
    if (!store) {
      try {
        store = getStore();
      } catch {
        storeUnavailable = true;
        continue;
      }
    }
    let workspaceSlug: string;
    try {
      [workspaceSlug] = splitRoute(route.route);
    } catch {
      continue; // malformed route string — resolveApiKey already reports this route's real problem
    }
    try {
      const session = await store.get(hostFromUrl(route.baseUrl), workspaceSlug);
      if (session?.apiKey) route.apiKey = session.apiKey;
    } catch {
      // No Secret Service / Credential Manager available on this machine
      // (e.g. a headless systemd unit with no libsecret) — leave it
      // unresolved; resolveApiKey's own "no API key" error is still the
      // right one to surface, exactly as before this existed.
    }
  }
}

/**
 * The Crew row the release phase writes as: this ship's own "Release" row
 * (CREW-1371), falling back to the dev seat and then the QA seat on an install
 * that has not provisioned one yet. Every release-phase comment and failure
 * ticket goes through this one helper so the fallback order lives in one place.
 * The fallback is a `crew doctor` note, not an error — the write still lands.
 */
export function releaseSeat(rt: Route): string {
  const r = rt.resolved;
  return r?.releaseSeat ?? r?.seats.dev ?? r?.seats.qa ?? '';
}

/** Seats and holds as the roster builder wants them. Requires resolved ids. */
export function configuredMembers(rt: Route) {
  const r = rt.resolved;
  if (!r) throw new ConfigError(`route "${rt.route}" has no resolved ids — run \`crew connect\``);
  const out: Array<{ id: string; role: string; kind: 'seat' | 'hold' }> = [];
  for (const role of ROLE_NAMES) {
    const id = r.seats[role];
    // `pair`'s Crew row is stored the same way a polled seat's is, but it is
    // a HOLD, not a seat: it is never assigned work by the poll loop, and a
    // ticket it IS working (a live, human-paired session) must be off-limits
    // to every polled seat the same way one a person is driving already is
    // (roster.ts's `isHold`, and the `holds` Set `poll.ts` builds from this).
    if (id) out.push({ id, role: ROLE_LABEL[role], kind: role === 'pair' ? 'hold' : 'seat' });
  }
  if (r.operator) out.push({ id: r.operator, role: 'Operator', kind: 'hold' });
  for (const h of r.holds) if (h.id) out.push({ id: h.id, role: h.role ?? '', kind: 'hold' });
  return out;
}

/** One checkout the crew works in, and the name the board knows it by. */
export interface RepoTarget {
  /** The board's slug for it, or this checkout's own directory name for a single-repo setup. */
  name: string;
  dir: string;
  /**
   * `owner/repo`, when `crew connect` discovered one for it (`resolved.
   * repoRemotes`) and `dir` was DERIVED rather than explicit — absent for an
   * explicit `repos:` entry, since an operator-placed checkout is never
   * something crew decides to clone into. `ensureRepoCheckout` (git.ts)
   * reads this to clone `dir` into existence the first time it's needed.
   */
  remote?: string;
  /** The Repos row's `forge_host`, when it has one; `cloneUrlFor` defaults to `github.com`. */
  forgeHost?: string;
}

/**
 * `<basePath>/<workspace>/<repoName>` — see `DEFAULT_REPOS_BASE_PATH`.
 * `basePath` is `Route.reposBasePath`, already `~`-expanded and absolute by
 * the time a `Route` exists, so this is only ever a join.
 */
export function defaultRepoDir(basePath: string, workspace: string, repoName: string): string {
  return join(basePath, workspace, repoName);
}

/**
 * Every checkout this route covers.
 *
 * A route is a board; a board's area of development spans several
 * repositories (ISSUE-331). Release, merge, deploy and sync are all
 * REPOSITORY operations, so they iterate this rather than using `dir` —
 * `route.dir` is only the fallback for a route that declares no `repos`
 * map, and using it as "the" directory meant every repo but the first was
 * never released at all.
 *
 * `repos:` listing anything at all is still a closed enumeration, exactly
 * as before: several ships can divide a multi-repo area's work between
 * them, and a repo the tracker knows about that isn't named here is
 * deliberately another ship's, not an oversight — `not-served-here`
 * (`ticketsByRepo`) depends on that staying true. The new behaviour only
 * applies when `repos:` is left out ENTIRELY: every repo the tracker's own
 * `Repos` table lists (`resolved.repoNames`) then gets a target at its
 * `defaultRepoDir`, so a route that wants "just work everything this area
 * covers" no longer has to enumerate it by hand. A route with one repo (or
 * none resolved yet) is unaffected either way — it keeps using `route.dir`,
 * which an operator may have placed anywhere.
 */
export function reposOf(r: Route): RepoTarget[] {
  const named = Object.entries(r.repos);
  if (named.length > 0) return named.map(([name, dir]) => ({ name, dir }));

  const trackerNames = r.resolved?.repoNames ? Object.values(r.resolved.repoNames) : [];
  if (r.dirIsCloneBase) {
    // No checkout declared and `dir` is only the clone base: never a phantom
    // repo named after the workspace.
    const [workspace] = splitRoute(r.route);
    const remotes = r.resolved?.repoRemotes ?? {};
    const hosts = r.resolved?.repoForgeHosts ?? {};
    return Object.entries(r.resolved?.repoNames ?? {}).map(([id, name]) => ({
      name, dir: defaultRepoDir(r.reposBasePath, workspace, name), remote: remotes[id],
      ...(hosts[id] ? { forgeHost: hosts[id] } : {}),
    }));
  }
  if (trackerNames.length <= 1) return [{ name: basename(r.dir), dir: r.dir }];

  const remotes = r.resolved?.repoRemotes ?? {};
  const remoteByName: Record<string, string> = {};
  const hostByName: Record<string, string> = {};
  for (const [id, name] of Object.entries(r.resolved!.repoNames!)) {
    if (remotes[id]) remoteByName[name] = remotes[id];
    const h = r.resolved?.repoForgeHosts?.[id];
    if (h) hostByName[name] = h;
  }
  const [workspace] = splitRoute(r.route);
  return trackerNames.map((name) => ({
    name, dir: defaultRepoDir(r.reposBasePath, workspace, name), remote: remoteByName[name],
    ...(hostByName[name] ? { forgeHost: hostByName[name] } : {}),
  }));
}

/**
 * Which of this route's repos actually go into its workspace's Host
 * Passengers container (ISSUE-553) — every repo `reposOf` lists, minus any
 * one whose `repos: <name>: hostPassengers: false` opts it out (see
 * `Route.repoOverrides`'s own doc comment). Returns `[]` when the route
 * itself has `hostPassengers` off; the caller (`passenger-containers.ts`)
 * shouldn't need to check both.
 */
export function passengerRepoTargets(r: Route): RepoTarget[] {
  if (!r.hostPassengers) return [];
  return reposOf(r).filter((t) => r.repoOverrides[t.name]?.hostPassengers !== false);
}

/**
 * `<basePath>/<workspace>/.passenger-checkouts/<repoName>` — the directory
 * `crewd` clones and fast-forwards for Host Passengers (ISSUE-554, decision
 * 7 in the Map, b9f59bd9-8ed5-4479-b85d-f0a64d00726c). Deliberately its own
 * subtree, distinct from `defaultRepoDir` (a repo's ordinary working
 * checkout — an explicit `repos:` entry or the derived multi-repo default —
 * which a builder role can leave dirty or mid-branch) and from any ticket's
 * ephemeral worktree. Nothing but `syncPassengerCheckouts` ever writes here.
 */
export function passengerCheckoutDir(basePath: string, workspace: string, repoName: string): string {
  return join(basePath, workspace, '.passenger-checkouts', repoName);
}

/**
 * Where a sandbox-runner ship keeps the read-only checkouts Host Passengers
 * mount (CREW-2807): `<stateDir>/passenger-sources/<workspace>/<repo>`. Such a
 * ship has no primary checkouts, only the cache volume's bare mirrors, so the
 * passenger sync materializes each served repository's base-branch tip here
 * from its mirror. Undefined on a host-runner ship, which keeps using the
 * `.passenger-checkouts` clones.
 */
export function passengerMirrorArea(ship: Pick<Ship, 'runner' | 'stateDir'>): string | undefined {
  return ship.runner === 'sandbox' ? join(ship.stateDir, 'passenger-sources') : undefined;
}

/**
 * `passengerRepoTargets`, but pointed at each repo's dedicated passenger
 * checkout rather than its ordinary working directory, and carrying the
 * `owner/repo` remote a first clone needs even for a repo named explicitly
 * under `repos:` (which has no `remote` of its own — `reposOf` only derives
 * one for a repo it placed itself). `repoIdForName` + `resolved.repoRemotes`
 * recovers it the same way `crew connect` populated it, regardless of
 * whether this route named the repo explicitly or let it default.
 */
export function passengerCheckoutTargets(r: Route, mirrorArea?: string): RepoTarget[] {
  if (!r.hostPassengers) return [];
  const [workspace] = splitRoute(r.route);
  const remotes = r.resolved?.repoRemotes ?? {};
  return passengerRepoTargets(r).map((t) => {
    const id = repoIdForName(r, t.name);
    const forgeHost = t.forgeHost ?? (id ? r.resolved?.repoForgeHosts?.[id] : undefined);
    return {
      name: t.name,
      dir: mirrorArea ? join(mirrorArea, workspace, t.name) : passengerCheckoutDir(r.reposBasePath, workspace, t.name),
      remote: t.remote ?? (id ? remotes[id] : undefined),
      ...(forgeHost ? { forgeHost } : {}),
    };
  });
}

/**
 * The route's `worktreePrefix`, but only where it is unambiguous.
 *
 * A single-repo route has exactly one checkout to name, so the route-level
 * value fits it and only it. An area with several repos (ISSUE-331) has one
 * `worktreePrefix` string for however many checkouts it serves — passing it
 * to `resolveRepoConfig` for every one of them made it win for whichever
 * repo it happened to match and shadow every other repo's own derived
 * default (ISSUE-398). Returning `undefined` here lets each of those repos
 * fall through to its own `.crew.yaml` prefix or `defaultWorktreePrefix(dir)`
 * instead.
 */
export function shipWorktreePrefixFor(r: Route): string | undefined {
  return reposOf(r).length === 1 ? r.worktreePrefix : undefined;
}

/**
 * Why a ticket could not be placed in one of this ship's checkouts.
 *
 * Three states that were one list until ISSUE-351, reported with a sentence
 * true of only the first — so a perfectly well-formed ticket for another
 * ship's repository warned, every cycle, that it "names no repository".
 *
 * - `no-repo`         the ticket names none. A board problem; someone must fix it.
 * - `unknown-repo`    it names one this ship's `repoNames` has never heard of.
 *                     A stale cache, fixed by `crew connect` — not by editing
 *                     the ticket.
 * - `not-served-here` it names one this ship has no checkout for. NOTHING IS
 *                     WRONG: another ship serves it, and this one is right to
 *                     decline. Never a warning.
 */
export type UnplaceableReason = 'no-repo' | 'unknown-repo' | 'not-served-here';

export interface Unplaceable<T> {
  ticket: T;
  reason: UnplaceableReason;
  /** The repository's name, when it is known — `not-served-here` only. */
  repo?: string;
}

/**
 * Split a route's tickets by which repository they belong to.
 *
 * A ticket with no repo set cannot be placed once a route has more than one
 * checkout, and guessing would merge a branch into the wrong repository.
 * Those are returned separately so the caller can say so out loud rather than
 * silently dropping them.
 */
export function ticketsByRepo<T extends { repo_id?: string | null | undefined }>(
  r: Route, tickets: T[],
): { byRepo: Map<string, T[]>; unplaceable: Array<Unplaceable<T>> } {
  const targets = reposOf(r);
  const byRepo = new Map<string, T[]>(targets.map((t) => [t.name, []]));
  const unplaceable: Array<Unplaceable<T>> = [];
  // An empty `repos:` map with more than one tracker-known repo is now
  // genuinely multi-repo (`reposOf` derives a target per repo) and must
  // route by repo_id like any other multi-repo route, rather than dumping
  // everything into targets[0] the way a true single-repo route does.
  const single = Object.keys(r.repos).length === 0 && targets.length === 1;
  const names = r.resolved?.repoNames ?? {};

  for (const t of tickets) {
    if (single) { byRepo.get(targets[0]!.name)!.push(t); continue; }
    const name = t.repo_id ? names[t.repo_id] : undefined;
    if (name && byRepo.has(name)) byRepo.get(name)!.push(t);
    else if (!t.repo_id) unplaceable.push({ ticket: t, reason: 'no-repo' });
    else if (!name) unplaceable.push({ ticket: t, reason: 'unknown-repo' });
    else unplaceable.push({ ticket: t, reason: 'not-served-here', repo: name });
  }
  return { byRepo, unplaceable };
}
