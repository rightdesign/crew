/**
 * `.crew.yaml` — the repo contract. See docs/REPO_SPEC.md, which is the
 * specification this implements and the thing to change first if the two
 * ever disagree.
 *
 * The repo describes ITSELF: what a ship must be to build it, and what the
 * commands are. What it cannot know — which area it serves, which other repos
 * must release before it — lives on the tracker's `Repos` row instead.
 *
 * Hooks are deliberately here rather than in the tracker: a hook is code and
 * belongs beside what it builds, and shell stored in a workspace record would
 * make that record a remote-code-execution vector on every connected ship.
 */

import { readFileSync, existsSync as hostExists } from 'node:fs';
import { existsAt, readTextAt } from './remote-dir.ts';
import { join, basename, dirname } from 'node:path';
import { parse } from 'yaml';
import { gitOk } from './git.ts';
import { parseSandboxNetwork } from './sandbox-policy.ts';
import { compareVersions, parseVersion } from './version-compare.ts';
import { minVersionGap, type MinVersionGap } from './contract-key-versions.ts';
import { isPlatformRequirement, type PlatformRequirement } from './platform.ts';
import { REPO_ROW_SETTINGS, parseRowCells, repoPathProblem, rowDifference, type RepoRowCells, type RepoRowDifference, type RepoRowProblem, type RepoRowValues } from './repo-row-settings.ts';

export const SPEC_VERSION = 1;
export const REPO_CONFIG_FILENAMES = ['.crew.yaml', '.crew.yml', '.crew.json'] as const;

/**
 * Who releases this repo.
 *
 *   local      the crew merges, versions and runs the deploy hook itself
 *   integrate  the crew merges, versions, changelogs and tags — and there is
 *              nothing to deploy. Merging to the base branch IS the release:
 *              a CLI, a library, a tool an operator upgrades by pulling. No
 *              deploy hook, no CI provider, no `released` verification,
 *              because there is nothing to verify against.
 *   ci_manual  the crew merges, then triggers CI and waits
 *   ci_auto    the crew merges; CI releases on its own and the crew watches
 *   pipeline   the crew merges, versions and pushes the release commit; a CI
 *              pipeline builds it and deploys it to QA by itself, and a person
 *              releases production from the same pipeline. The crew never
 *              triggers or deploys anything: it waits for the run, confirms
 *              QA reports the commit, marks the tickets released to QA, and
 *              marks them deployed when production reports their commit
 *              (CREW-2290; `release.pipeline`).
 *   external   the crew does NOT release at all. It pushes a branch and
 *              stops — a human merges the PR and someone else's pipeline
 *              takes it from there. No merge, no version, no changelog, no
 *              tag, no deploy. The crew's only remaining interest is whether
 *              the work landed (`hooks.merged`).
 *
 * `external` exists because the alternative was composing three settings
 * (review + ci_auto + versioning:none) that had to agree, and a wrong
 * combination read as contradictory rather than merely unusual.
 *
 * `integrate` exists for the same reason, and against a specific temptation:
 * declaring `local` with `deploy: exit 0`. A hook that exits zero without
 * shipping anything reports success for something that did not happen, and
 * the release then stamps tickets as deployed on the strength of it. The
 * crew's own repository is the first instance (ISSUE-345); before this it was
 * declared `external`, which meant its verified branches were never merged and
 * every Crew ticket had to be closed by hand.
 */
export type ReleaseMode = 'local' | 'integrate' | 'ci_manual' | 'ci_auto' | 'external' | 'pipeline';
export type CiProvider = 'github' | 'buildkite' | 'other' | 'none';

export interface RepoHooks {
  test?: string;
  build?: string;
  /**
   * Makes a freshly created worktree usable: install dependencies, generate
   * clients, whatever this repo needs before anything can run in it.
   *
   * A hook rather than a convention because a fresh worktree is missing more
   * than dependencies — gitignored files it needs are not in git by
   * definition, and which ones matter is not inferable (see
   * `worktrees.copy`).
   */
  setup?: string;
  deploy?: string;
  ports?: string;
  /**
   * Prints environment overrides (`KEY=value` per line) that point this
   * worktree at state of its OWN — typically a separate database.
   *
   * Receives `CREW_TICKET` and `CREW_BRANCH`. The principle it exists to
   * enforce is that a headless session must not be able to destroy the
   * operator's working state: migrating the shared dev database is not
   * reversible, and an agent asked to change a schema will otherwise do
   * exactly that. The principle is general; where a repo keeps its state is
   * not, so the repo prints the answer.
   */
  isolate?: string;
  /**
   * Leaves the operator able to open what was built, and prints how.
   *
   * Receives `CREW_TICKET` and `CREW_BRANCH`, and whatever `isolate` printed.
   * For this project it seeds an admin login, because isolated state means a
   * database nobody has an account on, there is no password reset on local
   * dev and no mail to send one — so an un-seeded database can only be fixed
   * by re-provisioning it. Whatever a repo's version of that is, its output
   * belongs in the agent's progress comment.
   */
  handoff?: string;
  /**
   * Starts this worktree's dev server for a viewer and prints its URL.
   *
   * Runs from the worktree after `setup` and `ports`. Receives the `ports`
   * output exported in its environment, plus `CREW_PREVIEW_HOST` (default
   * `localhost`; the address the server must bind so the viewer can reach
   * it), `CREW_TICKET` and `CREW_BRANCH`. It must start the server so it
   * outlives the hook process (detached), and its LAST stdout line is the URL.
   * There is no stop hook: a caller stops the server by killing whatever
   * listens on the worktree's ports.
   *
   * A hook, not something a session improvises, because the hooks table is
   * the only source of commands an agent may run in a worktree. Not `handoff`:
   * that prints prose for a progress comment and cannot carry a bind host.
   * `crew repos hooks` never proposes one — a server start is not inferable
   * from a manifest.
   */
  preview?: string;
  /**
   * Starts this worktree's symbol service and prints its URL.
   *
   * Runs from the worktree after `setup`, with the `ports` output exported in
   * its environment, plus `CREW_TICKET` and `CREW_BRANCH`. It must start a
   * symbol service that outlives the hook process (detached), bound to the
   * loopback interface, and its LAST stdout line is a local http(s) URL that
   * answers an MCP `initialize` request. There is no stop hook: the service
   * dies with the worktree.
   *
   * The documented minimum tool set is: find symbols by name, references to
   * a symbol, a symbol's definition, and a file's symbol outline. A service
   * may offer more. Crew stays language-agnostic: the repository picks an
   * existing bridge over its own language server. Optional; without it the
   * brief says no symbol service is available. `crew repos hooks` never
   * proposes one — a server start is not inferable from a manifest.
   */
  intel?: string;
  /**
   * A file or a command (CREW-2919). A single relative `.md` path (no spaces
   * or shell syntax, no `..`) is read from the checkout and used as the map,
   * never run; anything else is a command that prints the outline:
   *
   * Prints a plain-text or Markdown outline of the repository on stdout: the
   * top-level areas, the registries where labels and routes live, the
   * directories that matter and the ones to ignore. How it is produced is the
   * repository's business — a committed outline (`cat docs/MAP.md`) is the
   * place to start, a generated, reference-ranked one the place to move to
   * when the structure changes often.
   *
   * Runs from the repository's checkout. The crew places the output in the
   * brief under "Repository map", after the hooks table, capped at
   * `ship.mapTokenBudget` (`src/repo-map.ts`): the repository owns the
   * content, the crew owns the budget so a map can never crowd out the
   * ticket. A hook that fails or prints nothing omits the section and never
   * blocks the run.
   */
  map?: string;
  /**
   * Is CI green for the pushed branch? Exit 0 = yes, non-zero = no (or not yet).
   *
   * Receives `CREW_TICKET` and `CREW_BRANCH`. The dev lane runs it after
   * pushing and before setting a ticket to the hand-off status: a failure
   * means fix and push again, and a run still pending is reported in the
   * progress comment rather than hidden. A hook because the repo knows its CI
   * provider and the crew must not. Optional; without it nothing is checked.
   */
  ci_status?: string;
  /**
   * Prints this repo's current version, on one line. Where a version lives is
   * entirely a repo's business — package.json, Cargo.toml, pyproject.toml, a
   * VERSION file, `git describe --tags`.
   */
  version?: string;
  /**
   * Applies a version increment and prints the NEW version, on one line.
   * Receives `CREW_BUMP` = major | minor | patch in its environment.
   *
   * Defining this replaces `release.versionFiles`: the repo owns both where
   * the version is written and how it is computed, which is the only way a
   * project that is not npm-shaped can be released at all. The crew uses what
   * the hook printed rather than recomputing, so a calendar version or a
   * build counter is correct by construction instead of a disagreement.
   */
  bump?: string;
  /**
   * Opens a pull request for the pushed branch. Optional: without it the crew
   * pushes and prints where to open one by hand.
   *
   * Receives CREW_TICKET, CREW_TICKET_TAG, CREW_BRANCH, CREW_BASE and
   * CREW_TITLE. CREW_TICKET is the stable key (the `issue_id`);
   * CREW_TICKET_TAG is what a person reads (the ticket's tag, or the
   * `issue_id` when it has none). Typically:
   *
   *   gh pr create --head "$CREW_BRANCH" --base "$CREW_BASE" \
   *     --title "$CREW_TITLE" --body "Worked by the crew for $CREW_TICKET_TAG."
   *
   * A hook rather than built-in forge support, for the same reason as the
   * rest: the repo knows its forge and the crew must not.
   */
  pr?: string;
  /**
   * Answers "did this ticket's work land?" — exit 0 for yes, non-zero for no.
   *
   * Receives CREW_TICKET (ISSUE-326), CREW_TICKET_TAG (the ticket's tag, or
   * the `issue_id` when it has none), CREW_BRANCH (the pushed branch) and
   * CREW_BASE in its environment.
   *
   * This exists because the crew's own detection is a heuristic and the repo
   * usually knows better. On a forge-based process one line is definitive:
   *
   *   gh pr list --head "$CREW_BRANCH" --state merged --json number \
   *     | grep -q number
   *
   * Without it the crew falls back to searching the base branch for the
   * ticket key, which a squash merge preserves only if whoever merged left
   * the PR title alone. That is good enough to be useful and too fragile to
   * be authoritative — so where closure matters, define this.
   */
  merged?: string;
  /**
   * Prints, on one line, what is live right now — a commit sha or a version.
   *
   * This is how the crew learns the outcome of a release it did not perform,
   * which is the whole difficulty of `ci_manual` and `ci_auto`: it pushes or
   * triggers, and then has to observe. A hook rather than a URL because "what
   * is live" is answered very differently per project — an HTTP health
   * endpoint, `npm view <pkg> version`, a registry query, a kubectl lookup.
   */
  released?: string;
}

export type VerifyMatch = 'commit' | 'version';

/** One deployed role of the service (`web`, `worker`) and the address that answers for it. */
export interface PipelineRole { role: string; url: string }

/**
 * `release.pipeline` (CREW-2290): what `release.mode: pipeline` needs to know
 * that the crew does not do itself. The CI provider is `release.ci.provider`.
 */
export interface PipelineSettings {
  /** QA's address per role. A bare string is the single role `app`. */
  qa: PipelineRole[];
  /** Production's address per role, watched but never released to by the crew. */
  production: PipelineRole[];
  /** The provider's pipeline identifier: `org/slug` for Buildkite. */
  pipeline: string;
  /** How long after a passed run QA has to report the release commit before the release is called failed. */
  qaTimeoutSeconds: number;
  /** How often QA is asked inside that window. */
  qaIntervalSeconds: number;
  /** How long a pushed release may go without the pipeline showing any run for it before that is reported. */
  startTimeoutSeconds: number;
}

/**
 * Whether the crew touches this repo's version at all.
 *
 *   auto  the crew bumps on release — via `hooks.bump`, or by rewriting
 *         `versionFiles` when there is none.
 *   none  the crew never writes a version. A release is identified by its
 *         commit. Right for a repo that does not version, and for one whose
 *         version a human or another tool controls — `hooks.version` is still
 *         read, if defined, so releases can be *reported* by version without
 *         the crew ever setting one.
 */
export type Versioning = 'auto' | 'none';

export interface ReleaseVerify {
  /** What `hooks.released` prints: a sha (prefix-matched) or a version (exact). */
  match: VerifyMatch;
  /**
   * How long to keep asking before calling a release unconfirmed, and how
   * often. Unconfirmed is NOT failed — the deploy may simply be slower than
   * the window — so it is reported rather than treated as an error.
   */
  timeoutSeconds: number;
  intervalSeconds: number;
}

/**
 * How this repo names the branches the crew creates, and what it is called
 * when pushed for review.
 *
 * A convention, not a constant: `issue-326` suits one org, `feature/ISSUE-326`
 * or `bc/issue-326-add-widget` another, and a repo with branch protection may
 * require a prefix to be pushable at all.
 *
 * Placeholders: {key} (ISSUE-326), {number} (326), {slug} (title, slugified),
 * {role} (dev/design/qa), {prefix} (a ticket's project prefix, lowercased —
 * `tabl`, from its Issue Tag, ISSUE-969), {tag} (the tag itself — `TABL-326`).
 * The last two render empty when the ticket carries no tag (see
 * `effectiveBranchTemplate`, which is what actually decides whether they
 * appear in the default template at all).
 */
export interface BranchNaming {
  /**
   * The branch work is cut from and merged back into. NOT assumed to be
   * `main`: an established repo may integrate on `master`, `develop`, or a
   * release train, and the crew has to fit an existing process rather than
   * require one.
   */
  base: string;
  /** The local working branch. */
  name: string;
  /** What it is called on the remote, if different. Defaults to `name`. */
  push: string;
  /** Where a review branch is pushed. */
  remote: string;
  /**
   * Lowercase the whole rendered `name` and `push` after substitution
   * (CREW-1807), for a template mixing `{tag}`/`{key}`/`{slug}` with literal
   * text. Absent means false. Applies to every place a branch name is
   * rendered or looked up, so the local, pushed and searched-for names agree.
   */
  lowercase?: boolean;
}

/**
 * What a freshly cut worktree needs before work can start in it.
 *
 * A worktree is a clean checkout, which means it is missing precisely the
 * files git was told to ignore — and those are often the ones without which
 * nothing runs. Which ones matter cannot be inferred: an `.env` must usually
 * be carried over, `node_modules` must NOT (it is rebuilt, and copying it
 * across is both slow and wrong when native modules are involved).
 */
export interface Worktrees {
  /**
   * True when `prefix` came from the repository's home project (CREW-4142) and
   * nothing more specific declared one; a ticket's own project prefix then
   * names its worktree. Never read from `.crew.yaml`.
   */
  prefixFromArea?: boolean;
  /**
   * Gitignored paths to copy from the main checkout into a new worktree,
   * relative to the repository root. Copied before `hooks.setup` runs.
   */
  copy: string[];
  /**
   * What this repository's worktrees are called: a ticket's worktree is cut
   * beside the checkout at `../<prefix><number>`.
   *
   * A fact about the repository, not about the ship or the board — the same
   * kind of convention as `branch.name`, and it lived on the CONNECTION until
   * ISSUE-350. A route spans several repos (ISSUE-331), so one prefix
   * there told a session working the second repo to cut its worktree under
   * the first repo's name.
   *
   * Defaults to the checkout's own directory name plus `-issue-`, which is
   * what every repo the crew works was already doing by hand. A ship-level
   * `worktreePrefix` still overrides that default, and this overrides both.
   */
  prefix: string;
  /**
   * A template for the whole worktree DIRECTORY name (CREW-1504), rendered
   * beside the checkout: `{dir}` (the checkout's directory name), `{issue}`
   * (the ticket's tag, lower-cased — `cmac-1501`), plus every `branch.name`
   * placeholder. Wins over `prefix`; absent means "not declared here".
   */
  name?: string;
}

/**
 * Documents in this repository that a brief needs to point at.
 *
 * A brief may not contain a path (ISSUE-293), but some of what a seat must
 * follow genuinely lives in the project rather than in the crew — a triage
 * policy is the project's own decision about what its statuses mean and when
 * a ticket may be accepted. So the repo says where, and the brief says "the
 * policy document, if this project has one".
 */
export interface RepoDocs {
  /** The contract the triage seat follows for this project. */
  triagePolicy?: string;
  /**
   * How this project designs: its own design brief, house style, component
   * conventions. The design seat reads it before working any surface out.
   */
  designGuide?: string;
  /** Where the repository keeps a committed copy of its style guide. Absent means no copy. */
  styleGuideCopy?: string;
}

/**
 * What a sandboxed run of this repo needs installed (CREW-2794). Everything is
 * baked into an image on the ship at build time; nothing installs inside a
 * sandbox at run time. See `sandbox-image.ts` for the layers and the tag.
 */
export interface RepoSandbox {
  /** A reference the repository already publishes; used as the repo layer's base instead of crew's layer. Mutually exclusive with `packages`. */
  image?: string;
  /** Distribution packages (apt names) installed into the repo layer. */
  packages: string[];
  /** Commands baked at build time, in order. Distinct from the per-checkout `hooks.setup`. */
  setup: string[];
  /**
   * Repo-relative file globs (`*` matches within one path segment) copied into
   * the build context at the ref the build is for, so a `setup` step can warm a
   * cache from them (`pnpm fetch` from the lockfile). Their content is part of
   * the image tag. Steps then run in `/tmp/crew-warm`, which is removed after.
   */
  warm?: string[];
  /**
   * Not read from `.crew.yaml`: set from the repository's `hooks.intel` when it names the
   * `serena` flavor (CREW-2915), so the image carries the bridge and its language servers.
   */
  intel?: 'serena';
}

/** Who delivers the periscope inspector overlay and writes the drop file (CREW-2880). */
export type PeriscopeInspector = 'proxy' | 'repo';

export interface RepoPeriscope {
  /**
   * `proxy` (the default): crew fronts the preview URL, injects the overlay and
   * appends to the drop file itself. `repo`: the repository's dev server does
   * both, and the proxy injects nothing.
   */
  inspector: PeriscopeInspector;
}

/** `feedback:` (CREW-4681): whether the crew acts on a pull request's approved feedback, and how long the pull request must be quiet first. */
export interface RepoFeedback {
  /** `false` opts the repository out: no request to GitHub and no round. Absent means on. */
  enabled?: boolean;
  /** Minutes without any activity on the pull request before a round starts. Absent means `DEFAULT_FEEDBACK_QUIET_MINUTES`. */
  quietMinutes?: number;
  /**
   * GitHub accounts of automated reviewers whose feedback needs no approver (CREW-4845, Map v2 §5). Each entry is
   * kept as written; `automatedReviewerMatches` compares them. Absent or empty means none.
   */
  autoReviewers?: string[];
}

/** Map v1 §8: ten minutes. */
export const DEFAULT_FEEDBACK_QUIET_MINUTES = 10;

export interface RepoConfig {
  version: number;
  /** Absent means the defaults (on, ten minutes). */
  feedback?: RepoFeedback;
  /** Set when an older crew ignored keys of a newer contract and still serves the repository (CREW-3874). */
  newerContract?: NewerContractNote;
  /** Set when the contract uses keys a crew older than `needed` refuses, and declares no `minCrewVersion` that says so (CREW-4963). */
  minVersionGap?: MinVersionGap;
  /** Absent means the defaults (`inspector: proxy`). */
  periscope?: RepoPeriscope;
  sandbox?: RepoSandbox;
  branch: BranchNaming;
  worktrees: Worktrees;
  docs: RepoDocs;
  platform: PlatformRequirement;
  shell?: string;
  hooks: RepoHooks;
  labels: Partial<Record<keyof RepoHooks, string>>;
  /**
   * What a sandboxed run of this repo may reach beyond the forge, the tracker
   * and the model route (CREW-2801): `sandbox.hosts` (`host` or `host:port`)
   * and `sandbox.toolchains` (names crew knows the run-time download hosts of).
   * See `sandbox-policy.ts`.
   */
  sandboxNetwork?: { hosts: string[]; toolchains: string[] };
  release: {
    mode: ReleaseMode;
    /**
     * The one ship (a Ships row name) that runs the release phase for this
     * repo, or null when any ship may (CREW-1384). Only meaningful for
     * `local` and `integrate`, where a release is merged, versioned and
     * pushed from a laptop-class machine and N ships racing to do it is a
     * guaranteed collision. CI-mode repos keep multi-ship merging: their
     * deploy is not a ship's own, and the board lock plus the
     * fast-forward-only push already serialise them.
     */
    ship: string | null;
    ci: { provider: CiProvider; ref?: string };
    verify: ReleaseVerify;
    /** `release.mode: pipeline` only (CREW-2290); repo-only, like `ship`. */
    pipeline?: PipelineSettings;
    /**
     * When the combined release build/test fails with several branches merged,
     * how many may be built one at a time to find the culprit. Unset means
     * `DEFAULT_ISOLATE_MAX_CANDIDATES`; 0 turns isolation off.
     */
    isolateFailures?: { maxCandidates: number };
    /**
     * How long a ticket handed back for a merge conflict keeps right of way
     * over the paths it conflicted in (CREW-3386). Unset means
     * `DEFAULT_RIGHT_OF_WAY_MINUTES`; 0 turns the right of way off.
     */
    rightOfWayMinutes?: number;
    /**
     * Run the build gate at the same time as the test gate (CREW-3865). Off
     * unless the repo opts in: the version is bumped first, then both hooks
     * start together. Costs load on a busy ship; see docs/REPO_SPEC.md.
     */
    parallelGates?: boolean;
    /**
     * Hold a ticket's start while an active ticket of the repo shares a file
     * with its footprint (CREW-3387). Off unless the repo opts in (CREW-4966):
     * two tickets that touch the same file usually do not conflict, and a hold
     * can last as long as a `verified`, unmerged ticket sits unmerged.
     */
    footprintHolds?: boolean;
    /**
     * Rebuild the primary checkout with `hooks.build` after a release
     * fast-forwards it (CREW-3864). Off unless a repo executes its own built
     * output from the primary checkout (the crew repo's `dist/cli.js`).
     */
    rebuildPrimary?: boolean;
    versioning: Versioning;
    versionFiles: string[];
    /** null when this repo keeps no changelog — not every project does. */
    changelog: string | null;
    /**
     * The tag written when a release ships, e.g. "v{version}". **null** for a
     * repo that does not tag.
     *
     * Tags rather than a private ref because a ref is local-only — a second
     * ship would have no idea what was released — and does not survive a
     * fresh clone. A tag is durable, shareable and already meaningful to
     * anyone else looking at the repository.
     */
    tag: string | null;
    /** How to FIND those tags. Derived from `tag` unless stated. */
    tagPattern: string;
  };
  /** Where this was read from, for error messages and `doctor`. */
  file: string;
  /**
   * Which settings the file states itself, of those a `Repos` row can hold
   * plus `release.tag` and `release.tagPattern` (CREW-4260, CREW-4268). The
   * parser fills defaults in, so only this distinguishes "the file says main"
   * from "the file says nothing"; precedence is decided from it, never from
   * whether a value differs from the default.
   */
  declared?: string[];
}

export class RepoConfigError extends Error {}

/**
 * A contract written for a newer crew than the one running (CREW-3874): it
 * declares `minCrewVersion` above this crew's version and uses a key this crew
 * does not know in a group that cannot safely be ignored. The file is not
 * invalid and waiting does not fix it, so the message says to upgrade.
 */
export class NewerContractError extends RepoConfigError {}

/** The words every surface (loader, attention item, `crew doctor`) uses for a repo this crew is too old to serve. */
export const NEWER_CONTRACT_PHRASE = 'needs a newer crew';

/** Said after an unknown-key refusal that a newer crew may fix (CREW-4963); `repoContractRefusedItem` keys off it. */
export const UPDATE_CREW_PHRASE = 'updating crew may fix it';

/** What an older crew skipped in a newer contract and still served the repository (CREW-3874). */
export interface NewerContractNote {
  /** The `minCrewVersion` the contract declares. */
  required: string;
  /** The crew version that read it. */
  running: string;
  /** Dotted paths of the unknown keys that were ignored, e.g. `release.rebuildPrimary`. */
  keys: string[];
}

/** One sentence naming the versions and keys; shared so `crew doctor` and the attention item agree. */
export function newerContractSummary(n: NewerContractNote): string {
  return `this contract was written for crew ${n.required} and this is crew ${n.running}; ignoring ${n.keys.join(', ')}. Upgrading crew clears this`;
}

/**
 * The crew version reading contracts, set once at startup. Unset means unknown,
 * and an unknown version never excuses an unknown key.
 */
let runningCrewVersion: string | undefined;
export function setRunningCrewVersion(v: string | undefined): void { runningCrewVersion = v; }

/**
 * Where an unknown key is safe to ignore on a crew older than the contract.
 * Anything not listed (the top level, `hooks`, `release.verify`, `release.ci`,
 * `branch`, `worktrees`, `platform`, `sandbox`) can gate or redirect a release,
 * so an unknown key there still takes the repository out of service.
 */
export const IGNORABLE_UNKNOWN_KEY_GROUPS = new Set(['release', 'release.isolateFailures', 'labels', 'periscope', 'docs']);

/**
 * Why `text` cannot serve as a built-in version file, or null when it can.
 * The built-in bump path reads and rewrites a JSON object with a string
 * `version`; anything else (a plain `VERSION` file, say) needs `hooks.bump`.
 * Shared by the config loader and the release version step so both name the
 * file and the remedy instead of surfacing a raw JSON parse error.
 */
export function versionFileProblem(name: string, text: string): string | null {
  const remedy = `a version file that is not a JSON object with a string "version" needs hooks.bump instead of release.versionFiles (docs/REPO_SPEC.md)`;
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return `release.versionFiles entry "${name}" is not a JSON document — ${remedy}`;
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || typeof (doc as { version?: unknown }).version !== 'string') {
    return `release.versionFiles entry "${name}" has no string "version" field — ${remedy}`;
  }
  return null;
}

/** The hook names the loader accepts under `hooks` and `labels`. Exported for the prompt drift test (CREW-3310). */
export const HOOK_NAMES: Array<keyof RepoHooks> = [
  'test', 'build', 'setup', 'deploy', 'ports', 'isolate', 'handoff', 'preview', 'intel', 'map', 'ci_status',
  'version', 'bump', 'pr', 'merged', 'released',
];
/** The values `CREW_BUMP` may take. */
export const BUMP_SIZES = ['major', 'minor', 'patch'] as const;
export type BumpSize = (typeof BUMP_SIZES)[number];
export const TOP_LEVEL = new Set([
  'version', 'minCrewVersion', 'platform', 'shell', 'branch', 'worktrees', 'docs', 'hooks', 'labels', 'release', 'sandbox', 'periscope', 'feedback',
]);
/** The keys the loader accepts under `feedback` and `docs`; exported for the introduced-version test (CREW-4963). */
export const FEEDBACK_KEYS = new Set(['enabled', 'quietMinutes', 'autoReviewers']);
export const DOCS_KEYS = new Set(['triagePolicy', 'designGuide', 'styleGuideCopy']);
/** The keys the loader accepts under `sandbox`. */
export const SANDBOX_KEYS = new Set(['image', 'packages', 'setup', 'warm', 'hosts', 'toolchains']);
const BRANCH_KEYS = new Set(['base', 'name', 'push', 'remote', 'lowercase']);
const PLACEHOLDER = /\{(key|number|slug|role|prefix|tag|issue)\}/g;
/** What a `worktrees.name` template may use: the branch placeholders plus the two that only make sense for a directory. */
export const WORKTREE_PLACEHOLDERS = ['dir', 'issue', 'number', 'key', 'slug', 'role', 'prefix', 'tag'] as const;

/**
 * Why `template` is not a usable worktree-name template, or null when it is.
 * Run at config load (repo `.crew.yaml` and a route's `worktreeName`) so a
 * typo fails loudly instead of cutting `crew-{bogus}` directories.
 */
export function worktreeNameProblem(template: string): string | null {
  const valid = `Valid placeholders: ${WORKTREE_PLACEHOLDERS.map((p) => `{${p}}`).join(' ')}.`;
  if (template.trim() === '') return `must be a non-empty string. ${valid}`;
  if (/[/\\]/.test(template)) {
    return 'must not contain a path separator — a worktree is cut beside the checkout, not inside a directory of its own';
  }
  const stripped = template.replace(/\{([^{}]*)\}/g, (_m, name: string) => {
    if (!(WORKTREE_PLACEHOLDERS as readonly string[]).includes(name)) return '\u0000';
    return '';
  });
  if (stripped.includes('\u0000')) {
    const bad = [...template.matchAll(/\{([^{}]*)\}/g)]
      .map((m) => m[1] ?? '').filter((n) => !(WORKTREE_PLACEHOLDERS as readonly string[]).includes(n));
    return `names unknown placeholder ${bad.map((b) => `{${b}}`).join(', ')}. ${valid}`;
  }
  if (/[{}]/.test(stripped)) return `has an unbalanced brace. ${valid}`;
  if (!/\{(issue|number|key|slug|tag)\}/.test(template)) {
    return 'names no per-ticket placeholder — every ticket would get the same worktree. Use at least one of {issue} {number} {key} {slug} {tag}.';
  }
  return null;
}
export const RELEASE_KEYS = new Set([
  'mode', 'ship', 'ci', 'verify', 'isolateFailures', 'rightOfWayMinutes', 'parallelGates', 'footprintHolds', 'versioning', 'versionFiles', 'changelog', 'tag', 'tagPattern',
  'mode', 'ship', 'ci', 'verify', 'pipeline', 'isolateFailures', 'rightOfWayMinutes', 'rebuildPrimary', 'footprintHolds', 'versioning', 'versionFiles', 'changelog', 'tag', 'tagPattern',
]);
/** Exported so `config.ts` validates a ship's `release:` fallback against the same lists. */
export const VERSIONINGS: Versioning[] = ['auto', 'none'];
const CI_KEYS = new Set(['provider', 'ref']);
export const PIPELINE_KEYS = new Set(['qa', 'production', 'pipeline', 'qaTimeoutSeconds', 'qaIntervalSeconds', 'startTimeoutSeconds']);
const VERIFY_KEYS = new Set(['match', 'timeoutSeconds', 'intervalSeconds']);
const ISOLATE_KEYS = new Set(['maxCandidates']);
/** How many merged branches a failed release build may build one by one. */
export const DEFAULT_ISOLATE_MAX_CANDIDATES = 8;

/** Minutes a conflict hand-back keeps right of way over its paths (CREW-3386). */
export const DEFAULT_RIGHT_OF_WAY_MINUTES = 60;

/** `feedback.enabled`, `feedback.quietMinutes` (CREW-4681) and `feedback.autoReviewers` (CREW-4845); undefined when none is given. */
export function parseFeedback(raw: unknown, fail: (m: string) => Error): RepoFeedback | undefined {
  if (raw === undefined || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  const out: RepoFeedback = {};
  if (r.enabled !== undefined && r.enabled !== null) {
    if (typeof r.enabled !== 'boolean') throw fail(`feedback.enabled must be true or false (got "${String(r.enabled)}")`);
    out.enabled = r.enabled;
  }
  if (r.quietMinutes !== undefined && r.quietMinutes !== null) {
    const n = Number(r.quietMinutes);
    if (!Number.isInteger(n) || n < 0) throw fail(`feedback.quietMinutes must be a non-negative integer (got "${String(r.quietMinutes)}")`);
    out.quietMinutes = n;
  }
  if (r.autoReviewers !== undefined && r.autoReviewers !== null) {
    if (!Array.isArray(r.autoReviewers)) throw fail('feedback.autoReviewers must be a list of GitHub account names');
    const names: string[] = [];
    for (const v of r.autoReviewers) {
      if (typeof v !== 'string' || v.trim() === '') throw fail(`feedback.autoReviewers must hold only non-empty account names (got "${String(v)}")`);
      names.push(v.trim());
    }
    if (names.length) out.autoReviewers = names;
  }
  return Object.keys(out).length ? out : undefined;
}

/** `release.rebuildPrimary`: a boolean, undefined when not given (CREW-3864). */
export function parseRebuildPrimary(raw: unknown, fail: (m: string) => Error): boolean | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'boolean') throw fail(`release.rebuildPrimary must be true or false (got "${raw}")`);
  return raw;
}

/** `release.rightOfWayMinutes`: a non-negative integer, undefined when not given. */
export function parseRightOfWayMinutes(raw: unknown, fail: (m: string) => Error): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw fail(`release.rightOfWayMinutes must be a non-negative integer (got "${raw}")`);
  return n;
}

/** `release.isolateFailures.maxCandidates`: a non-negative integer, undefined when not given. */
export function parseIsolateMax(raw: unknown, where: string, fail: (m: string) => Error): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw fail(`${where}.maxCandidates must be a non-negative integer (got "${raw}")`);
  return n;
}
export const MATCHES: VerifyMatch[] = ['commit', 'version'];
export const MODES: ReleaseMode[] = ['local', 'integrate', 'ci_manual', 'ci_auto', 'external', 'pipeline'];

/**
 * `release.pipeline.qa` / `.production`: a URL (the single role `app`) or a
 * map of role to URL. Each address is the service root; `/api/ready` and
 * `/api/health-check` are read below it.
 */
export function parsePipelineRoles(raw: unknown, where: string, fail: (m: string) => Error): PipelineRole[] {
  const url = (v: unknown, at: string): string => {
    if (typeof v !== 'string' || !/^https?:\/\/[^\s/]+/i.test(v.trim())) throw fail(`${at} must be an http(s) address (got "${String(v)}")`);
    return v.trim().replace(/\/+$/, '');
  };
  if (typeof raw === 'string') return [{ role: 'app', url: url(raw, where) }];
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const roles = Object.entries(raw as Record<string, unknown>).map(([role, v]) => ({ role, url: url(v, `${where}.${role}`) }));
    if (roles.length) return roles;
  }
  throw fail(`${where} must be an address, or a map of role to address`);
}
export const PROVIDERS: CiProvider[] = ['github', 'buildkite', 'other', 'none'];

/** The path of the repo contract in `dir`, or null if it has none. */
export function findRepoConfig(dir: string): string | null {
  for (const name of REPO_CONFIG_FILENAMES) {
    const p = join(dir, name);
    if (existsAt(p, hostExists)) return p;
  }
  return null;
}

/**
 * Unknown keys are an ERROR, not a warning: a typo in a hook name would
 * otherwise mean a suite that silently never runs, which is the worst
 * outcome available for a test hook.
 */
function rejectUnknown(obj: unknown, allowed: Set<string>, where: string, file: string, newer?: NewerContext, running?: string): void {
  if (!obj || typeof obj !== 'object') return;
  const unknown = Object.keys(obj as object).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    if (newer) {
      const paths = unknown.map((k) => (where === 'top-level' ? k : `${where}.${k}`));
      if (IGNORABLE_UNKNOWN_KEY_GROUPS.has(where)) {
        newer.ignored.push(...paths);
        return;
      }
      throw new NewerContractError(
        `${file}: ${paths.join(', ')} ${paths.length === 1 ? 'is' : 'are'} not known to crew ${newer.running}, and the file declares minCrewVersion ${newer.required}: ` +
          `this repository ${NEWER_CONTRACT_PHRASE} (${newer.required} or later) and is skipped until crew is upgraded`,
      );
    }
    // CREW-4963: with no newer minimum declared, an unknown key is a mistake or a
    // setting from a crew newer than this one; the message says both, so the
    // reader does not chase a typo in a valid file.
    const upgrade = running !== undefined ? ` — or a setting from a newer crew than ${running}; ${UPDATE_CREW_PHRASE}` : '';
    throw new RepoConfigError(
      `${file}: unknown ${where} ${unknown.length === 1 ? 'key' : 'keys'}: ${unknown.join(', ')}` +
        ` (allowed: ${[...allowed].sort().join(', ')})${upgrade}`,
    );
  }
}

/** A debian package name; narrow on purpose, since it reaches a RUN line unquoted. */
const PACKAGE_NAME = /^[a-z0-9][a-z0-9+.\-]*(=[A-Za-z0-9.+:~\-]+)?$/;

function stringList(raw: unknown, where: string, file: string): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new RepoConfigError(`${file}: ${where} must be a list of strings`);
  return raw.map((v) => {
    if (typeof v !== 'string' || v.trim() === '') throw new RepoConfigError(`${file}: ${where} entries must be non-empty strings`);
    return v;
  });
}

/** Present only when the contract declares a minimum above the running crew; collects what gets ignored. */
interface NewerContext { required: string; running: string; ignored: string[] }

function parseSandbox(raw: unknown, file: string): RepoSandbox | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new RepoConfigError(`${file}: sandbox must be a mapping`);
  const r = raw as Record<string, unknown>;
  const packages = stringList(r.packages, 'sandbox.packages', file);
  const setup = stringList(r.setup, 'sandbox.setup', file);
  const warm = stringList(r.warm, 'sandbox.warm', file);
  for (const w of warm) {
    if (w.startsWith('/') || w.split('/').some((seg) => seg === '..' || seg === '' || seg === '.') || /[\\\s]/.test(w)) {
      throw new RepoConfigError(`${file}: sandbox.warm entry "${w}" must be a repo-relative path or glob with no "..", empty segments, backslashes or whitespace`);
    }
  }
  for (const p of packages) {
    if (!PACKAGE_NAME.test(p)) throw new RepoConfigError(`${file}: sandbox.packages entry "${p}" is not a package name (lowercase letters, digits, + . - and an optional =version)`);
  }
  let image: string | undefined;
  if (r.image !== undefined && r.image !== null) {
    if (typeof r.image !== 'string' || r.image.trim() === '' || /\s/.test(r.image)) {
      throw new RepoConfigError(`${file}: sandbox.image must be an image reference with no whitespace`);
    }
    image = r.image;
    if (packages.length > 0) {
      throw new RepoConfigError(`${file}: sandbox.image and sandbox.packages are alternatives — a published image already carries its packages; put the rest in sandbox.setup`);
    }
  }
  // A section that only declares network access (`hosts`, `toolchains`; parsed
  // by `parseSandboxNetwork`) declares no image, so it must not make the repo
  // look like it wants one built (CREW-2801). `warm` counts as a build input.
  if (!image && packages.length === 0 && setup.length === 0 && warm.length === 0) return undefined;
  return { ...(image ? { image } : {}), packages, setup, warm };
}

export function parseRepoConfig(text: string, file: string, opts: { crewVersion?: string } = {}): RepoConfig {
  let raw: any;
  try {
    raw = file.endsWith('.json') ? JSON.parse(text) : parse(text);
  } catch (e) {
    throw new RepoConfigError(`${file}: could not be parsed — ${(e as Error).message}`);
  }
  if (!raw || typeof raw !== 'object') throw new RepoConfigError(`${file} is empty or not a mapping`);

  // `minCrewVersion` is read before anything else: it decides whether an
  // unknown key below is a typo or a key a newer crew added (CREW-3874).
  const minRaw = raw.minCrewVersion;
  if (minRaw !== undefined && (typeof minRaw !== 'string' || !/^\d+\.\d+\.\d+$/.test(minRaw.trim()))) {
    throw new RepoConfigError(`${file}: minCrewVersion must be a version like "0.167.0" (got "${String(minRaw)}")`);
  }
  const running = opts.crewVersion ?? runningCrewVersion;
  const newerThanRunning = typeof minRaw === 'string' && running !== undefined && parseVersion(running) !== null
    && (compareVersions(running, minRaw) ?? 0) < 0;
  const newer: NewerContext | undefined = newerThanRunning ? { required: (minRaw as string).trim(), running: running as string, ignored: [] } : undefined;

  rejectUnknown(raw, TOP_LEVEL, 'top-level', file, newer, running);
  rejectUnknown(raw.hooks, new Set(HOOK_NAMES), 'hooks', file, newer, running);
  rejectUnknown(raw.labels, new Set(HOOK_NAMES), 'labels', file, newer, running);
  rejectUnknown(raw.release, RELEASE_KEYS, 'release', file, newer, running);
  rejectUnknown(raw.release?.ci, CI_KEYS, 'release.ci', file, newer, running);
  rejectUnknown(raw.release?.verify, VERIFY_KEYS, 'release.verify', file, newer, running);
  rejectUnknown(raw.release?.isolateFailures, ISOLATE_KEYS, 'release.isolateFailures', file, newer, running);
  rejectUnknown(raw.branch, BRANCH_KEYS, 'branch', file, newer, running);
  rejectUnknown(raw.worktrees, new Set(['copy', 'prefix', 'name']), 'worktrees', file, newer, running);
  rejectUnknown(raw.periscope, new Set(['inspector']), 'periscope', file, newer, running);
  rejectUnknown(raw.feedback, FEEDBACK_KEYS, 'feedback', file, newer, running);
  rejectUnknown(raw.docs, DOCS_KEYS, 'docs', file, newer, running);
  rejectUnknown(raw.sandbox, SANDBOX_KEYS, 'sandbox', file, newer, running);

  const sandboxNetwork = parseSandboxNetwork(raw.sandbox, file, (m) => new RepoConfigError(m));

  if (raw.version === undefined) throw new RepoConfigError(`${file}: version is required`);
  if (raw.version !== SPEC_VERSION) {
    throw new RepoConfigError(
      `${file}: version ${raw.version} is not supported by this crew (understands ${SPEC_VERSION})`,
    );
  }

  const branchName = String(raw.branch?.name ?? 'issue-{number}');
  // A template naming none of the placeholders would give every ticket the
  // same branch, and the second one would fail to be created.
  if (!PLACEHOLDER.test(branchName)) {
    PLACEHOLDER.lastIndex = 0;
    throw new RepoConfigError(
      `${file}: branch.name ("${branchName}") names no placeholder — every ticket ` +
        'would get the same branch. Use at least one of {key} {number} {slug} {role} {prefix} {tag} {issue}.',
    );
  }
  PLACEHOLDER.lastIndex = 0;
  const branch: BranchNaming = {
    base: String(raw.branch?.base ?? 'main'),
    name: branchName,
    push: String(raw.branch?.push ?? branchName),
    remote: String(raw.branch?.remote ?? 'origin'),
    ...(raw.branch?.lowercase !== undefined ? { lowercase: parseLowercase(raw.branch.lowercase, file) } : {}),
  };

  const copyRaw = raw.worktrees?.copy;
  if (copyRaw !== undefined && !Array.isArray(copyRaw)) {
    throw new RepoConfigError(`${file}: worktrees.copy must be a list of paths`);
  }
  const prefixRaw = raw.worktrees?.prefix;
  if (prefixRaw !== undefined && (typeof prefixRaw !== 'string' || prefixRaw.trim() === '')) {
    throw new RepoConfigError(`${file}: worktrees.prefix must be a non-empty string`);
  }
  // A worktree sits beside the checkout, so a prefix that escapes that
  // directory puts it somewhere nobody is looking for it.
  if (typeof prefixRaw === 'string' && /[/\\]/.test(prefixRaw)) {
    throw new RepoConfigError(
      `${file}: worktrees.prefix ("${prefixRaw}") must not contain a path separator — ` +
        'a worktree is cut beside the checkout, not inside a directory of its own',
    );
  }
  const nameRaw = raw.worktrees?.name;
  if (nameRaw !== undefined) {
    const problem = typeof nameRaw === 'string' ? worktreeNameProblem(nameRaw) : 'must be a string';
    if (problem) throw new RepoConfigError(`${file}: worktrees.name ("${String(nameRaw)}") ${problem}`);
  }
  const worktrees: Worktrees = {
    ...(nameRaw !== undefined ? { name: String(nameRaw) } : {}),
    copy: (copyRaw ?? []).map((c: unknown) => String(c)),
    // Empty means "not declared" here; the effective config fills it in, since
    // only that layer knows the ship's setting and the checkout's directory.
    prefix: prefixRaw === undefined ? '' : String(prefixRaw),
  };
  const docs: RepoDocs = {};
  if (raw.docs?.triagePolicy) docs.triagePolicy = String(raw.docs.triagePolicy);
  if (raw.docs?.designGuide) docs.designGuide = String(raw.docs.designGuide);
  if (raw.docs?.styleGuideCopy) {
    // Crew writes this file, so unlike the two read-only documents it is checked.
    docs.styleGuideCopy = String(raw.docs.styleGuideCopy);
    if (repoPathProblem(docs.styleGuideCopy)) {
      throw new RepoConfigError(`${file}: docs.styleGuideCopy ("${docs.styleGuideCopy}") must be a path inside the repository`);
    }
  }
  for (const c of worktrees.copy) {
    // An absolute path or a climb out of the tree would copy something that is
    // not this repo's to copy, into a worktree, on every ticket.
    if (c.startsWith('/') || c.split('/').includes('..')) {
      throw new RepoConfigError(
        `${file}: worktrees.copy entry "${c}" must be a path inside the repository`,
      );
    }
  }

  const sandbox = parseSandbox(raw.sandbox, file);

  const platform = String(raw.platform ?? 'any');
  if (!isPlatformRequirement(platform)) {
    throw new RepoConfigError(
      `${file}: platform must be one of any|unix|macos|linux|windows (got "${platform}")`,
    );
  }

  const hooks: RepoHooks = {};
  for (const h of HOOK_NAMES) {
    const v = raw.hooks?.[h];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'string') throw new RepoConfigError(`${file}: hooks.${h} must be a string`);
    if (v.trim() === '') throw new RepoConfigError(`${file}: hooks.${h} is empty`);
    hooks[h] = v;
  }

  const labels: RepoConfig['labels'] = {};
  for (const h of HOOK_NAMES) if (raw.labels?.[h]) labels[h] = String(raw.labels[h]);

  const mode = String(raw.release?.mode ?? 'local') as ReleaseMode;
  if (!MODES.includes(mode)) {
    throw new RepoConfigError(`${file}: release.mode must be one of ${MODES.join('|')} (got "${mode}")`);
  }
  let ship: string | null = null;
  if (raw.release?.ship !== undefined && raw.release?.ship !== null) {
    ship = String(raw.release.ship).trim();
    if (ship === '') throw new RepoConfigError(`${file}: release.ship is empty`);
    if (mode !== 'local' && mode !== 'integrate') {
      throw new RepoConfigError(
        `${file}: release.ship only applies to release.mode "local" or "integrate" (got "${mode}") — ` +
          'CI-mode repos keep multi-ship merging, protected by the board lock and the fast-forward-only push',
      );
    }
  }
  const provider = String(raw.release?.ci?.provider ?? 'none') as CiProvider;
  if (!PROVIDERS.includes(provider)) {
    throw new RepoConfigError(
      `${file}: release.ci.provider must be one of ${PROVIDERS.join('|')} (got "${provider}")`,
    );
  }
  // A CI release with nothing to trigger or watch cannot work, and failing
  // here is far better than discovering it mid-release.
  // `external` needs no CI provider: the crew is not watching a pipeline it
  // triggered, it has simply handed the work over.
  // `integrate` needs none either: there is no pipeline, which is the point.
  if (mode !== 'local' && mode !== 'external' && mode !== 'integrate' && provider === 'none') {
    throw new RepoConfigError(`${file}: release.mode "${mode}" needs release.ci.provider`);
  }
  if (mode === 'integrate' && hooks.deploy) {
    throw new RepoConfigError(
      `${file}: release.mode "integrate" means there is nothing to deploy, but hooks.deploy ` +
        'is defined — use "local" if the crew should deploy it',
    );
  }
  if (mode === 'external' && hooks.deploy) {
    throw new RepoConfigError(
      `${file}: release.mode "external" means the crew does not release, but hooks.deploy is defined — ` +
        'remove one, or use ci_manual/ci_auto if the crew should be involved',
    );
  }
  if (mode === 'pipeline' && hooks.deploy) {
    throw new RepoConfigError(
      `${file}: release.mode "pipeline" means a pipeline deploys, but hooks.deploy is defined — ` +
        'the crew never runs a deploy script in this mode. Remove it',
    );
  }
  rejectUnknown(raw.release?.pipeline, PIPELINE_KEYS, 'release.pipeline', file, newer, running);
  let pipeline: PipelineSettings | undefined;
  if (raw.release?.pipeline !== undefined && raw.release?.pipeline !== null) {
    const pr = raw.release.pipeline;
    const fail = (m: string): Error => new RepoConfigError(`${file}: ${m}`);
    if (typeof pr !== 'object' || Array.isArray(pr)) throw fail('release.pipeline must be a map');
    if (typeof pr.pipeline !== 'string' || !pr.pipeline.trim()) throw fail('release.pipeline.pipeline must name the CI pipeline (for Buildkite, org/slug)');
    const pnum = (v: unknown, key: string, dflt: number): number => {
      if (v === undefined || v === null) return dflt;
      const n = Number(v);
      if (!Number.isFinite(n) || n <= 0) throw fail(`release.pipeline.${key} must be a positive number (got "${String(v)}")`);
      return n;
    };
    pipeline = {
      qa: parsePipelineRoles(pr.qa, 'release.pipeline.qa', fail),
      production: parsePipelineRoles(pr.production, 'release.pipeline.production', fail),
      pipeline: pr.pipeline.trim(),
      qaTimeoutSeconds: pnum(pr.qaTimeoutSeconds, 'qaTimeoutSeconds', 600),
      qaIntervalSeconds: pnum(pr.qaIntervalSeconds, 'qaIntervalSeconds', 15),
      startTimeoutSeconds: pnum(pr.startTimeoutSeconds, 'startTimeoutSeconds', 1800),
    };
  }
  if (mode === 'pipeline' && !pipeline) {
    throw new RepoConfigError(`${file}: release.mode "pipeline" needs release.pipeline (qa, production and pipeline)`);
  }
  if (mode !== 'pipeline' && pipeline) {
    throw new RepoConfigError(`${file}: release.pipeline only applies to release.mode "pipeline" (got "${mode}")`);
  }
  // Without this the crew would report a CI release as successful purely on
  // the basis of having pushed. Refuse at load, not at release time.
  if (mode !== 'local' && mode !== 'external' && mode !== 'integrate' && mode !== 'pipeline' && !hooks.released) {
    throw new RepoConfigError(
      `${file}: release.mode "${mode}" needs a hooks.released — the crew cannot ` +
        'observe a release it did not perform without one',
    );
  }
  if (mode === 'local' && !hooks.deploy) {
    throw new RepoConfigError(`${file}: release.mode "local" needs a hooks.deploy`);
  }

  const vmatch = String(raw.release?.verify?.match ?? 'commit') as VerifyMatch;
  if (!MATCHES.includes(vmatch)) {
    throw new RepoConfigError(`${file}: release.verify.match must be commit|version (got "${vmatch}")`);
  }
  const num = (v: unknown, key: string, dflt: number): number => {
    if (v === undefined || v === null) return dflt;
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) {
      throw new RepoConfigError(`${file}: release.verify.${key} must be a positive number (got "${v}")`);
    }
    return n;
  };
  const verify: ReleaseVerify = {
    match: vmatch,
    timeoutSeconds: num(raw.release?.verify?.timeoutSeconds, 'timeoutSeconds', 600),
    intervalSeconds: num(raw.release?.verify?.intervalSeconds, 'intervalSeconds', 15),
  };
  if (verify.intervalSeconds > verify.timeoutSeconds) {
    throw new RepoConfigError(
      `${file}: release.verify.intervalSeconds (${verify.intervalSeconds}) exceeds timeoutSeconds ` +
        `(${verify.timeoutSeconds}) — it would never be asked twice`,
    );
  }

  const isolateMax = parseIsolateMax(
    raw.release?.isolateFailures?.maxCandidates, 'release.isolateFailures', (m) => new RepoConfigError(`${file}: ${m}`),
  );

  const rightOfWay = parseRightOfWayMinutes(raw.release?.rightOfWayMinutes, (m) => new RepoConfigError(`${file}: ${m}`));

  const footprintHoldsRaw = raw.release?.footprintHolds;
  if (footprintHoldsRaw !== undefined && typeof footprintHoldsRaw !== 'boolean') {
    throw new RepoConfigError(`${file}: release.footprintHolds must be true or false (got "${String(footprintHoldsRaw)}")`);
  }

  const parallelGatesRaw = raw.release?.parallelGates;
  if (parallelGatesRaw !== undefined && typeof parallelGatesRaw !== 'boolean') {
    throw new RepoConfigError(`${file}: release.parallelGates must be true or false (got "${String(parallelGatesRaw)}")`);
  }
  const rebuildPrimary = parseRebuildPrimary(raw.release?.rebuildPrimary, (m) => new RepoConfigError(`${file}: ${m}`));

  const versioning = String(raw.release?.versioning ?? 'auto') as Versioning;
  if (!VERSIONINGS.includes(versioning)) {
    throw new RepoConfigError(`${file}: release.versioning must be auto|none (got "${versioning}")`);
  }
  // A repo that has opted out of versioning but still defines the machinery
  // has almost certainly changed its mind in one place only.
  if (versioning === 'none' && hooks.bump) {
    throw new RepoConfigError(
      `${file}: release.versioning is "none" but hooks.bump is defined — ` +
        'the crew would never call it. Remove one.',
    );
  }
  const tagGiven = raw.release?.tag !== undefined;
  // A repo that does not version has nothing to tag WITH, so the default tag
  // simply does not apply — only an explicit one is a contradiction worth
  // refusing. Erroring on the default would make `versioning: none` require a
  // second, unrelated setting to be turned off.
  const tag = raw.release?.tag === false || raw.release?.tag === null
    ? null
    : versioning === 'none' && !tagGiven
      ? null
      : String(raw.release?.tag ?? 'v{version}');
  if (tag !== null && !tag.includes('{version}')) {
    throw new RepoConfigError(
      `${file}: release.tag ("${tag}") does not include {version} — every release would ` +
        'try to create the same tag, and the second would fail',
    );
  }
  if (tag !== null && versioning === 'none') {
    throw new RepoConfigError(
      `${file}: release.versioning is "none" but release.tag is set — there is no version to tag with. ` +
        'Set release.tag: false, or turn versioning on.',
    );
  }
  // "v{version}" -> "v*": what `git describe --match` needs to find them again.
  const tagPattern = String(
    raw.release?.tagPattern ?? (tag ? tag.replace(/\{version\}/g, '*') : 'v*'),
  );

  const versionFilesGiven = Array.isArray(raw.release?.versionFiles);
  if (versioning === 'none' && versionFilesGiven) {
    throw new RepoConfigError(
      `${file}: release.versioning is "none" but release.versionFiles is set — ` +
        'the crew would never write them. Remove one.',
    );
  }
  if (hooks.bump && versionFilesGiven) {
    throw new RepoConfigError(
      `${file}: define either hooks.bump or release.versionFiles, not both — ` +
        'two mechanisms writing the version is how they drift apart',
    );
  }
  const versionFiles = versionFilesGiven ? raw.release.versionFiles.map(String) : ['package.json'];
  if (versionFiles.length === 0) {
    throw new RepoConfigError(`${file}: release.versionFiles cannot be empty`);
  }
  // Only files that already exist are judged; one the release will create is
  // left alone. (hooks.bump together with versionFiles was refused above.)
  if (versionFilesGiven) {
    for (const name of versionFiles) {
      const path = join(dirname(file), name);
      if (!existsAt(path, hostExists)) continue;
      let text: string;
      try {
        text = readTextAt(path, (p) => readFileSync(p, 'utf8'));
      } catch (e) {
        throw new RepoConfigError(
          `${file}: release.versionFiles entry "${name}" cannot be read (${(e as NodeJS.ErrnoException).code ?? 'read error'})`,
        );
      }
      const problem = versionFileProblem(name, text);
      if (problem) throw new RepoConfigError(`${file}: ${problem}`);
    }
  }

  const inspectorRaw = raw.periscope?.inspector;
  if (inspectorRaw !== undefined && inspectorRaw !== 'proxy' && inspectorRaw !== 'repo') {
    throw new RepoConfigError(`${file}: periscope.inspector must be "proxy" or "repo"`);
  }

  const gap = minVersionGap(raw, typeof minRaw === 'string' ? minRaw.trim() : undefined);
  const feedback = parseFeedback(raw.feedback, (m) => new RepoConfigError(`${file}: ${m}`));

  return {
    version: SPEC_VERSION,
    ...(feedback ? { feedback } : {}),
    ...(newer && newer.ignored.length > 0 ? { newerContract: { required: newer.required, running: newer.running, keys: newer.ignored } } : {}),
    ...(gap ? { minVersionGap: gap } : {}),
    branch,
    worktrees,
    ...(inspectorRaw ? { periscope: { inspector: inspectorRaw as PeriscopeInspector } } : {}),
    docs,
    ...(sandbox ? { sandbox } : {}),
    platform: platform as PlatformRequirement,
    shell: raw.shell ? String(raw.shell) : undefined,
    hooks,
    labels,
    ...(sandboxNetwork ? { sandboxNetwork } : {}),
    release: {
      mode,
      ship,
      ci: { provider, ref: raw.release?.ci?.ref ? String(raw.release.ci.ref) : undefined },
      verify,
      ...(pipeline ? { pipeline } : {}),
      isolateFailures: isolateMax === undefined ? undefined : { maxCandidates: isolateMax },
      rightOfWayMinutes: rightOfWay,
      ...(parallelGatesRaw ? { parallelGates: true } : {}),
      ...(footprintHoldsRaw ? { footprintHolds: true } : {}),
      rebuildPrimary,
      versioning,
      versionFiles,
      tag,
      tagPattern,
      // `changelog: false` (or null) means this repo keeps none.
      changelog:
        raw.release?.changelog === false || raw.release?.changelog === null
          ? null
          : String(raw.release?.changelog ?? 'CHANGELOG.md'),
    },
    file,
    declared: declaredSettings(raw),
  };
}

/** The settings `raw` states. A null `changelog` or `tag` is a statement ("keeps none"); elsewhere null is not. */
function declaredSettings(raw: unknown): string[] {
  return [...REPO_ROW_SETTINGS.map((r) => r.setting), 'release.tag', 'release.tagPattern'].filter((setting) => {
    let at: unknown = raw;
    for (const part of setting.split('.')) {
      if (!at || typeof at !== 'object') return false;
      at = (at as Record<string, unknown>)[part];
    }
    return at !== undefined && (at !== null || setting === 'release.changelog' || setting === 'release.tag');
  });
}

/**
 * The repo contract for `dir`, or null when the repo has none — which is not
 * an error: the crew falls back to whatever the ship's own crew.yaml declares
 * for that repo, so a repo that has not adopted the spec still gets worked.
 */
export function loadRepoConfig(dir: string): RepoConfig | null {
  const file = findRepoConfig(dir);
  if (!file) return null;
  return parseRepoConfig(readTextAt(file, (p) => readFileSync(p, 'utf8')), file);
}

/**
 * `loadRepoConfig` for a pass that serves many repositories (CREW-2928): a
 * refused contract is reported through `refused` and reads as no contract, so
 * one repository's bad file never fails the pass for the others. Anything but
 * a `RepoConfigError` still throws.
 */
export function loadRepoConfigTolerant(dir: string, refused?: (e: RepoConfigError) => void): RepoConfig | null {
  try {
    return loadRepoConfig(dir);
  } catch (e) {
    if (!(e instanceof RepoConfigError)) throw e;
    refused?.(e);
    return null;
  }
}

/** A hook's readable name, for a log line or a filed ticket. */
export function hookLabel(cfg: RepoConfig, hook: keyof RepoHooks): string {
  return cfg.labels[hook] ?? cfg.hooks[hook] ?? hook;
}

/** Lowercase, hyphenated, trimmed — safe in a git ref and readable in a PR list. */
export function slugify(title: string, maxLength = 40): string {
  const s = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/, '');
  return s || 'work';
}

function parseLowercase(v: unknown, where: string): boolean {
  if (typeof v !== 'boolean') throw new RepoConfigError(`${where}: branch.lowercase must be true or false`);
  return v;
}

export interface BranchContext {
  key: string;
  title?: string;
  role?: string;
  /** The ticket's own tag (`TABL-326`), when the workspace has one. */
  tag?: string;
  /** The tag's prefix, lowercased (`tabl`) — usually derived from `tag`. */
  prefix?: string;
  /** Lowercase the rendered result (`branch.lowercase`). */
  lowercase?: boolean;
}

export function renderBranchName(template: string, ctx: BranchContext): string {
  const number = ctx.key.replace(/^\D+/, '');
  const rendered = template.replace(PLACEHOLDER, (_m, name: string) => {
    switch (name) {
      case 'key': return ctx.key;
      case 'number': return number;
      case 'slug': return slugify(ctx.title ?? '');
      case 'role': return ctx.role ?? '';
      case 'tag': return ctx.tag ?? ctx.key;
      case 'prefix': return ctx.prefix ?? '';
      case 'issue': return (ctx.tag ?? ctx.key).toLowerCase();
      default: return '';
    }
  });
  return ctx.lowercase ? rendered.toLowerCase() : rendered;
}

/** Renders a `worktrees.name` template: `{dir}` here, everything else (`{issue}` included) as a branch name. */
export function renderWorktreeName(template: string, ctx: BranchContext & { dir: string }): string {
  return renderBranchName(template.replace(/\{dir\}/g, ctx.dir), ctx);
}

// ---------------------------------------------------------------------------
// Effective config: the repo contract, or the ship's own settings for a repo
// that has not adopted one.
// ---------------------------------------------------------------------------

/**
 * What a ship's `crew.yaml` may say about a repo. Every field is optional and
 * acts as a FALLBACK — the repo's own `.crew.yaml` wins wherever it speaks,
 * so a repo can adopt the spec one field at a time without the ship's config
 * silently disagreeing with it.
 */
export interface ShipRepoSettings {
  /** `ship.mapTokenBudget`, so `crew repos check` can say how a file-form `map` fits (CREW-2919). */
  mapTokenBudget?: number;
  branch?: Partial<BranchNaming>;
  /** The route's `worktreePrefix`, if it declares one (ISSUE-350). */
  worktrees?: {
    prefix?: string;
    /**
     * Set when `prefix` is the repository's home project's issue prefix rather
     * than something the route declared (CREW-4142). It then no longer names
     * the worktree directory (CREW-4159): `effectiveWorktreeDirName` keeps the
     * default `<checkout>-<branch>`, which the branch's own project prefix
     * already makes per-project.
     */
    prefixFromArea?: boolean;
    /**
     * A route's per-repo `worktreeName` (CREW-1504). Unlike every other ship
     * setting this OUTRANKS the repo's own `worktrees.name`: it is the one
     * place a ship can say "on this machine, name this repo's worktrees so".
     */
    nameOverride?: string;
  };
  shell?: string;
  hooks?: RepoHooks;
  labels?: Partial<Record<keyof RepoHooks, string>>;
  // `Partial<RepoConfig['release']>` alone still leaves `ci`/`verify`
  // themselves non-optional-field-wise (RepoConfig['release'] is the fully
  // RESOLVED shape, where e.g. `ci.provider` always has a concrete value) —
  // a ship's fallback may reasonably know a release's `ci.ref` without its
  // `provider`, so those two need their own fields optional too.
  release?: Partial<Omit<RepoConfig['release'], 'ci' | 'verify' | 'isolateFailures'>> & {
    isolateFailures?: { maxCandidates?: number };
    ci?: Partial<RepoConfig['release']['ci']>;
    verify?: Partial<RepoConfig['release']['verify']>;
  };
}

/**
 * The stored DEFAULT value of `worktrees.prefix` when nobody configures one —
 * consulted only by `EffectiveRepoConfig.worktrees.prefix` itself and by
 * `effectiveWorktreePrefix`'s own legacy fallback, NOT by how a worktree
 * DIRECTORY is actually named today.
 *
 * That directory naming moved on twice (ISSUE-969): first to a per-ticket
 * `{prefix}-{number}` (this function's `<checkout>-issue-` was its last
 * resort, for a ticket with no project tag), then — Brad's final call,
 * confirmed 2026-09-20 — to `effectiveWorktreeDirName`'s
 * `<checkout directory name>-<branch name>`, which needs no prefix concept
 * at all in the default case. This function's `<checkout>-issue-` string
 * therefore only still matters for a repo/ship that sets an EXPLICIT
 * `worktrees.prefix` (`effectiveWorktreeDirName`'s non-default branch) or for
 * legacy worktree/branch lookup elsewhere in this file — never for the
 * default worktree-naming path any more.
 */
export function defaultWorktreePrefix(dir: string): string {
  const name = basename(dir.replace(/[/\\]+$/, ''));
  return name ? `${name}-issue-` : 'issue-';
}

/** `tracker` is the repository's `Repos` row (CREW-4260), ranked above defaults and below the ship. */
export type Source = 'repo' | 'ship' | 'tracker' | 'default';

export interface EffectiveRepoConfig extends RepoConfig {
  /** Where each setting actually came from. `doctor` renders this. */
  provenance: Record<string, Source>;
  /**
   * Settings the ship declared that the repo overrode. Not an error — the
   * repo is the source of truth — but reported rather than swallowed, since
   * a shadowed hook is otherwise invisible and reads as if it were in use.
   */
  shadowed: string[];
  /** Row values refused, for `doctor`. Absent when there are none. */
  rowProblems?: RepoRowProblem[];
  /** Settings the row and the file both state, differently (CREW-4264). Absent when there are none. */
  rowDifferences?: RepoRowDifference[];
}

const DEFAULTS = {
  platform: 'any' as PlatformRequirement,
  mode: 'local' as ReleaseMode,
  provider: 'none' as CiProvider,
  versionFiles: ['package.json'],
  changelog: 'CHANGELOG.md' as string | null,
  versioning: 'auto' as Versioning,
  match: 'commit' as VerifyMatch,
  timeoutSeconds: 600,
  intervalSeconds: 15,
};

/**
 * The base branch of a checkout whose contract, ship and row state none
 * (CREW-4721): `main` unless the checkout has no `main` but does have `master`.
 * `main` wins whenever it exists (remote-tracking or local), and anything
 * undeterminable (no repository, no remote yet) is `main`, the old default.
 */
export function detectBaseBranch(dir: string, remote = 'origin'): string {
  const has = (ref: string) => gitOk(dir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]) !== null;
  if (has(`refs/remotes/${remote}/main`) || has('refs/heads/main')) return 'main';
  if (has(`refs/remotes/${remote}/master`) || has('refs/heads/master')) return 'master';
  return 'main';
}

/**
 * Merge a repo's own contract with the ship's fallback settings for it and the
 * cells of its tracker `Repos` row.
 *
 * Precedence is repo > ship > row > default, per field. A repo with no `.crew.yaml`
 * is driven entirely by the ship's settings, which is how a repo that has not
 * adopted the spec still gets worked.
 */
export function resolveRepoConfig(
  repo: RepoConfig | null,
  ship: ShipRepoSettings | undefined,
  dir: string,
  row?: RepoRowCells,
): EffectiveRepoConfig {
  const provenance: Record<string, Source> = {};
  const shadowed: string[] = [];

  const pick = <T>(key: string, fromRepo: T | undefined, fromShip: T | undefined, fallback: T): T => {
    // A null from the repo is a statement (`changelog: false`), so only
    // undefined means unstated; the ship has no way to say "none".
    if (fromRepo !== undefined) {
      if (fromShip !== undefined && fromShip !== null) shadowed.push(key);
      provenance[key] = 'repo';
      return fromRepo;
    }
    if (fromShip !== undefined && fromShip !== null) {
      provenance[key] = 'ship';
      return fromShip;
    }
    provenance[key] = 'default';
    return fallback;
  };

  // The parsed file carries defaults for what it does not say, so only a
  // setting it declares counts as the repo's.
  const stated = <T>(setting: string, value: T): T | undefined => (repo?.declared?.includes(setting) ? value : undefined);
  // An unstated tagPattern is derived from the tag, so a tag the file states
  // brings its pattern with it: a ship's pattern would not find those tags.
  const statedTagPattern = stated('release.tagPattern', repo?.release.tagPattern)
    ?? (stated('release.tag', repo?.release.tag) ? repo?.release.tagPattern : undefined);

  if (ship?.worktrees?.nameOverride) {
    if (repo?.worktrees.name) shadowed.push('worktrees.name');
    provenance['worktrees.name'] = 'ship';
  } else if (repo?.worktrees.name) provenance['worktrees.name'] = 'repo';

  const hooks: RepoHooks = {};
  const labels: RepoConfig['labels'] = {};
  for (const h of HOOK_NAMES) {
    const v = pick(`hooks.${h}`, repo?.hooks[h], ship?.hooks?.[h], undefined as string | undefined);
    if (v !== undefined) hooks[h] = v;
    else delete provenance[`hooks.${h}`]; // an absent hook has no source to report
    const l = pick(`labels.${h}`, repo?.labels[h], ship?.labels?.[h], undefined as string | undefined);
    if (l !== undefined) labels[h] = l;
    else delete provenance[`labels.${h}`];
  }

  provenance['platform'] = repo ? 'repo' : 'default';

  const mode = pick('release.mode', stated('release.mode', repo?.release.mode), ship?.release?.mode, DEFAULTS.mode);
  const provider = pick(
    'release.ci.provider',
    stated('release.ci.provider', repo?.release.ci.provider),
    ship?.release?.ci?.provider,
    DEFAULTS.provider,
  );

  const effective: EffectiveRepoConfig = {
    version: SPEC_VERSION,
    ...(repo?.newerContract ? { newerContract: repo.newerContract } : {}),
    ...(repo?.minVersionGap ? { minVersionGap: repo.minVersionGap } : {}),
    // Repo-only, like platform: what a repo needs installed is a fact about it.
    ...(repo?.sandbox ? { sandbox: repo.sandbox } : {}),
    ...(repo?.feedback ? { feedback: repo.feedback } : {}),
    worktrees: {
      // Not merged: which gitignored files a worktree needs is a fact about
      // the repository and nothing else, so a ship cannot supply or override
      // it.
      copy: repo?.worktrees.copy ?? [],
      // Merged, unlike `copy`: this one HAS a ship-level source, because it
      // lived on the route before it lived here (ISSUE-350). The default
      // is derived from the checkout rather than fixed, so a repo that
      // declares nothing and a ship that declares nothing still get the
      // convention already in use.
      prefix: pick('worktrees.prefix', repo?.worktrees.prefix || undefined,
        ship?.worktrees?.prefix, defaultWorktreePrefix(dir)),
      ...(ship?.worktrees?.prefixFromArea && !repo?.worktrees.prefix && ship.worktrees.prefix ? { prefixFromArea: true } : {}),
      ...(ship?.worktrees?.nameOverride || repo?.worktrees.name
        ? { name: ship?.worktrees?.nameOverride || repo?.worktrees.name }
        : {}),
    },
    docs: repo?.docs ?? {},
    branch: {
      base: pick('branch.base', stated('branch.base', repo?.branch.base), ship?.branch?.base,
        detectBaseBranch(dir, stated('branch.remote', repo?.branch.remote) ?? ship?.branch?.remote ?? 'origin')),
      name: pick('branch.name', stated('branch.name', repo?.branch.name), ship?.branch?.name, 'issue-{number}'),
      push: pick('branch.push', stated('branch.push', repo?.branch.push),
        ship?.branch?.push, repo?.branch.name ?? 'issue-{number}'),
      remote: pick('branch.remote', stated('branch.remote', repo?.branch.remote), ship?.branch?.remote, 'origin'),
      ...(pick('branch.lowercase', repo?.branch.lowercase, ship?.branch?.lowercase, false)
        ? { lowercase: true } : {}),
    },
    // Unlike every other field here, platform has no ship-level fallback: what
    // a repo needs of a host is a fact about that repo alone (its build
    // tooling, its hooks), never about the crew that happens to be serving it
    // — so only the repo's own `.crew.yaml` can say anything but the default.
    platform: repo?.platform ?? DEFAULTS.platform,
    shell: pick('shell', repo?.shell, ship?.shell, undefined as string | undefined),
    hooks,
    labels,
    release: {
      mode,
      // Repo-only, like `platform`: which ship releases a repo is a fact the
      // repo declares (CREW-1384), never something a ship's own fallback sets.
      ship: repo?.release.ship ?? null,
      ci: {
        provider,
        ref: pick('release.ci.ref', repo?.release.ci.ref, ship?.release?.ci?.ref, undefined as string | undefined),
      },
      verify: {
        match: pick('release.verify.match', stated('release.verify.match', repo?.release.verify.match),
          ship?.release?.verify?.match, DEFAULTS.match),
        timeoutSeconds: pick('release.verify.timeoutSeconds',
          stated('release.verify.timeoutSeconds', repo?.release.verify.timeoutSeconds),
          ship?.release?.verify?.timeoutSeconds, DEFAULTS.timeoutSeconds),
        intervalSeconds: pick('release.verify.intervalSeconds',
          stated('release.verify.intervalSeconds', repo?.release.verify.intervalSeconds),
          ship?.release?.verify?.intervalSeconds, DEFAULTS.intervalSeconds),
      },
      ...(repo?.release.pipeline ? { pipeline: repo.release.pipeline } : {}),
      isolateFailures: {
        maxCandidates: pick('release.isolateFailures.maxCandidates', repo?.release.isolateFailures?.maxCandidates,
          ship?.release?.isolateFailures?.maxCandidates, DEFAULT_ISOLATE_MAX_CANDIDATES),
      },
      rightOfWayMinutes: repo?.release.rightOfWayMinutes ?? ship?.release?.rightOfWayMinutes ?? DEFAULT_RIGHT_OF_WAY_MINUTES,
      ...(repo?.release.parallelGates ? { parallelGates: true } : {}),
      footprintHolds: repo?.release.footprintHolds ?? false,
      rebuildPrimary: repo?.release.rebuildPrimary ?? false,
      versioning: pick('release.versioning', stated('release.versioning', repo?.release.versioning),
        ship?.release?.versioning, DEFAULTS.versioning),
      versionFiles: pick('release.versionFiles', stated('release.versionFiles', repo?.release.versionFiles),
        ship?.release?.versionFiles, DEFAULTS.versionFiles),
      tag: pick('release.tag', stated('release.tag', repo?.release.tag), ship?.release?.tag, 'v{version}'),
      tagPattern: pick('release.tagPattern', statedTagPattern, ship?.release?.tagPattern, 'v*'),
      changelog: pick('release.changelog', stated('release.changelog', repo?.release.changelog),
        ship?.release?.changelog, DEFAULTS.changelog),
    },
    file: repo?.file ?? `${dir} (no .crew.yaml — configured by this ship)`,
    provenance,
    shadowed,
  };
  if (row) applyRow(effective, repo, ship, row);
  // An unstated tagPattern follows the tag that is in force, wherever that tag came from
  // (a ship or the tracker row, not only the repo file): the search must find what a release writes.
  if (effective.provenance['release.tagPattern'] === 'default' && effective.release.tag?.includes('{version}')) {
    effective.release.tagPattern = effective.release.tag.replace(/\{version\}/g, '*');
  }
  return effective;
}

/** One row-capable setting: how to set it, and what the ship says about it (where a ship can). */
interface RowTarget {
  set: (c: EffectiveRepoConfig, v: unknown) => void;
  get: (c: EffectiveRepoConfig) => unknown;
  ship?: (s: ShipRepoSettings) => unknown;
}

const ROW_TARGETS: Record<keyof RepoRowValues, RowTarget> = {
  platform: { get: (c) => c.platform, set: (c, v) => { c.platform = v as PlatformRequirement; } },
  releaseMode: { get: (c) => c.release.mode, set: (c, v) => { c.release.mode = v as ReleaseMode; }, ship: (s) => s.release?.mode },
  ciProvider: { get: (c) => c.release.ci.provider, set: (c, v) => { c.release.ci.provider = v as CiProvider; }, ship: (s) => s.release?.ci?.provider },
  versioning: { get: (c) => c.release.versioning, set: (c, v) => { c.release.versioning = v as Versioning; }, ship: (s) => s.release?.versioning },
  versionFiles: { get: (c) => c.release.versionFiles, set: (c, v) => { c.release.versionFiles = v as string[]; }, ship: (s) => s.release?.versionFiles },
  changelogPath: { get: (c) => c.release.changelog, set: (c, v) => { c.release.changelog = v as string | null; }, ship: (s) => s.release?.changelog },
  verifyMatch: { get: (c) => c.release.verify.match, set: (c, v) => { c.release.verify.match = v as VerifyMatch; }, ship: (s) => s.release?.verify?.match },
  verifyTimeoutSeconds: { get: (c) => c.release.verify.timeoutSeconds, set: (c, v) => { c.release.verify.timeoutSeconds = v as number; }, ship: (s) => s.release?.verify?.timeoutSeconds },
  verifyIntervalSeconds: { get: (c) => c.release.verify.intervalSeconds, set: (c, v) => { c.release.verify.intervalSeconds = v as number; }, ship: (s) => s.release?.verify?.intervalSeconds },
  branchBase: { get: (c) => c.branch.base, set: (c, v) => { c.branch.base = v as string; }, ship: (s) => s.branch?.base },
  branchName: { get: (c) => c.branch.name, set: (c, v) => { c.branch.name = v as string; }, ship: (s) => s.branch?.name },
  branchPush: { get: (c) => c.branch.push, set: (c, v) => { c.branch.push = v as string; }, ship: (s) => s.branch?.push },
  branchRemote: { get: (c) => c.branch.remote, set: (c, v) => { c.branch.remote = v as string; }, ship: (s) => s.branch?.remote },
  branchLowercase: {
    get: (c) => c.branch.lowercase,
    set: (c, v) => { if (v) c.branch.lowercase = true; else delete c.branch.lowercase; },
    ship: (s) => s.branch?.lowercase,
  },
  worktreePrefix: {
    get: (c) => c.worktrees.prefix,
    set: (c, v) => { c.worktrees.prefix = v as string; delete c.worktrees.prefixFromArea; },
    // A prefix that is only the home project's issue prefix is crew's own derivation, not a ship setting.
    ship: (s) => (s.worktrees?.prefixFromArea ? undefined : s.worktrees?.prefix),
  },
  worktreeCopy: { get: (c) => c.worktrees.copy, set: (c, v) => { c.worktrees.copy = v as string[]; } },
  triagePolicyPath: { get: (c) => c.docs.triagePolicy, set: (c, v) => { c.docs.triagePolicy = v as string; } },
  designGuidePath: { get: (c) => c.docs.designGuide, set: (c, v) => { c.docs.designGuide = v as string; } },
  styleGuideCopyPath: { get: (c) => c.docs.styleGuideCopy, set: (c, v) => { c.docs.styleGuideCopy = v as string; } },
};

/**
 * Lay the row over a config resolved without it. A setting the row does not
 * hold is not touched at all, so an empty row changes nothing.
 */
function applyRow(
  c: EffectiveRepoConfig, repo: RepoConfig | null, ship: ShipRepoSettings | undefined, row: RepoRowCells,
): void {
  const { values, problems } = parseRowCells(row);
  c.docs = { ...c.docs };
  const pushFollowsName = c.provenance['branch.push'] === 'default';
  const differences: RepoRowDifference[] = [];
  const before = new Map<keyof RepoRowValues, { value: unknown; source: Source | undefined }>();
  for (const { key, setting } of REPO_ROW_SETTINGS) {
    const value = values[key];
    if (value === undefined) continue;
    const target = ROW_TARGETS[key];
    if (repo?.declared?.includes(setting)) {
      // `pick` already credits the repo; copy and the docs paths do not go through it.
      if ((c.provenance[setting] ?? 'default') === 'default') c.provenance[setting] = 'repo';
      const differs = rowDifference(key, setting, value, target.get(c));
      if (differs) differences.push(differs);
      continue;
    }
    before.set(key, { value: target.get(c), source: c.provenance[setting] });
    const fromShip = ship && target.ship?.(ship);
    if (fromShip !== undefined && fromShip !== null) {
      target.set(c, fromShip);
      c.provenance[setting] = 'ship';
    } else {
      target.set(c, value);
      c.provenance[setting] = 'tracker';
    }
  }

  // A branch name that came from the row also names the pushed branch unless something names that.
  if (pushFollowsName && c.provenance['branch.name'] === 'tracker' && c.provenance['branch.push'] !== 'tracker') {
    c.branch.push = c.branch.name;
  }
  // A repo that does not version has nothing to tag with (the same rule the file parser applies).
  if (c.provenance['release.versioning'] === 'tracker' && c.release.versioning === 'none' && c.provenance['release.tag'] === 'default') {
    c.release.tag = null;
  }

  const { verify } = c.release;
  if (verify.intervalSeconds > verify.timeoutSeconds) {
    for (const key of ['verifyIntervalSeconds', 'verifyTimeoutSeconds'] as const) {
      const setting = `release.verify.${key === 'verifyIntervalSeconds' ? 'intervalSeconds' : 'timeoutSeconds'}`;
      const was = before.get(key);
      if (!was || c.provenance[setting] !== 'tracker') continue;
      problems.push({ setting, value: String(row[key]), reason: 'would leave the verify interval longer than the timeout' });
      ROW_TARGETS[key].set(c, was.value);
      c.provenance[setting] = was.source ?? 'default';
    }
  }
  if (problems.length > 0) c.rowProblems = problems;
  if (differences.length > 0) c.rowDifferences = differences;
}

/**
 * Which branch-name template actually applies for ONE ticket's render.
 *
 * A repo or ship that named its own template (`provenance['branch.name']`
 * is not `'default'`) wins outright — that is a real decision, not
 * something a ticket's own tag should override. Absent that, a ticket
 * carrying a project prefix (ISSUE-969's Issue Tag) gets `{prefix}-{number}`;
 * one that doesn't — a workspace with no per-project prefixing, or simply an
 * older ticket — keeps the plain `issue-{number}` every repo already used.
 *
 * Deliberately a function of the CALL, not of `resolveRepoConfig`: the same
 * repo checkout hosts tickets from more than one project (synthesis has
 * carried CREW tickets alongside TABL ones), so which template applies can
 * only be decided once a specific ticket is in hand, never once per repo.
 */
export function effectiveBranchTemplate(cfg: EffectiveRepoConfig, prefix: string | undefined): string {
  if (cfg.provenance['branch.name'] !== 'default') return cfg.branch.name;
  return prefix ? '{prefix}-{number}' : 'issue-{number}';
}

/**
 * A worktree PREFIX (a string a number gets appended to) for an explicit
 * `worktrees.prefix` override, or for a ticket's project prefix on its own.
 *
 * Superseded as the default worktree-naming path by `effectiveWorktreeDirName`
 * (ISSUE-969, Brad's final call 2026-09-20): the default worktree directory is
 * now `<checkout directory name>-<branch name>`, not `<prefix><number>`, so
 * nothing in this codebase calls this function for that any more. Kept for an
 * explicit `worktrees.prefix` override's own `<prefix><number>` form, which
 * `effectiveWorktreeDirName` still defers to verbatim.
 */
export function effectiveWorktreePrefix(cfg: EffectiveRepoConfig, prefix: string | undefined): string {
  if (cfg.provenance['worktrees.prefix'] !== 'default') return cfg.worktrees.prefix;
  return prefix ? `${prefix}-` : cfg.worktrees.prefix;
}

/**
 * Where a ticket's worktree goes, beside the checkout — as a directory name,
 * not merely a prefix.
 *
 * Brad's call (Pair session, 2026-09-20, ISSUE-969), superseding the
 * `{prefix}-{number}` worktree-naming default this same ticket shipped
 * first: the worktree directory is `<checkout directory name>-<branch name>`,
 * e.g. checkout `synthesis`, branch `tabl-123` -> `synthesis-tabl-123`; checkout
 * `crew`, branch `crew-971` -> `crew-crew-971` (confirmed against Brad's own
 * worked example). It needs no project-prefix concept of its own — the
 * branch name (`effectiveBranchTemplate`, already prefix-aware) is the only
 * per-ticket input, and the checkout's own directory name supplies the rest,
 * so a repo hosting tickets from several projects still gets each one right
 * with no per-ticket configuration.
 *
 * An explicit `worktrees.prefix` (repo or ship) still wins outright, exactly
 * as it did before this change — paradium's routes rely on it — using the
 * older `<prefix><number>` form; nothing here is default for those repos.
 */
/**
 * Does this config name worktree directories `<prefix><number>`? Only an
 * explicit prefix (repo or ship) does; one derived from the tracker's area
 * (CREW-4159) leaves the default `<checkout>-<branch>`. The brief, `doctor`
 * and `status --json` ask this so they print what `effectiveWorktreeDirName` cuts.
 */
export function usesLegacyPrefixDir(cfg: EffectiveRepoConfig): boolean {
  return !cfg.worktrees.name && !cfg.worktrees.prefixFromArea && cfg.provenance['worktrees.prefix'] !== 'default';
}

/**
 * The default directory name, `<checkout>-<branch>`. A `/` in the branch name
 * (`feature/{number}`) is written `-`: kept, it would cut the worktree inside a
 * `<checkout>-feature/` folder instead of beside the checkout (CREW-4417).
 */
export function defaultWorktreeDirName(dir: string, branchName: string): string {
  return `${basename(dir.replace(/[/\\]+$/, ''))}-${branchName.replace(/\//g, '-')}`;
}

export function effectiveWorktreeDirName(
  cfg: EffectiveRepoConfig, dir: string, branchName: string, number: string,
  renderName?: (template: string) => string,
): string {
  // CREW-1504 precedence: route-repo `worktreeName` -> repo `worktrees.name`
  // (already merged into `cfg.worktrees.name`) -> explicit prefix (legacy,
  // `<prefix><number>`) -> default `<checkout dir>-<branch>`. The default is
  // the `{dir}-{issue}` the template docs describe whenever the branch is
  // named for the ticket tag, which is every repo that has not set `branch.name`.
  if (cfg.worktrees.name && renderName) return renderName(cfg.worktrees.name);
  // CREW-4159: a prefix that is only the repository's home project's (read from
  // the tracker by the CLI, never by the poll that renders the digest) must not
  // rename the directory, or `crew worktree` cuts `tabl-123` where the digest
  // says `synthesis-tabl-123`. The branch name already carries the ticket's own
  // project prefix (CREW-4142's aim), so the default form names it per project.
  if (cfg.worktrees.prefixFromArea) return defaultWorktreeDirName(dir, branchName);
  if (cfg.provenance['worktrees.prefix'] !== 'default') return `${cfg.worktrees.prefix}${number}`;
  return defaultWorktreeDirName(dir, branchName);
}

/**
 * The same consistency rules the repo contract enforces, applied to the
 * MERGED result — a repo with no `.crew.yaml` must not escape them just
 * because its settings arrived from the ship.
 */
export function validateEffective(cfg: EffectiveRepoConfig): string[] {
  const problems: string[] = [];
  if (
    cfg.release.mode !== 'local' && cfg.release.mode !== 'integrate' && cfg.release.mode !== 'external'
    && cfg.release.ci.provider === 'none'
  ) {
    problems.push(`release.mode "${cfg.release.mode}" needs a CI provider`);
  }
  if (cfg.release.mode === 'local' && !cfg.hooks.deploy) {
    problems.push('release.mode "local" needs a deploy hook');
  }
  if (cfg.release.ship && cfg.release.mode !== 'local' && cfg.release.mode !== 'integrate') {
    problems.push(
      `release.ship "${cfg.release.ship}" only applies to release.mode "local" or "integrate" ` +
        `(this ship's settings make it "${cfg.release.mode}") — CI-mode repos keep multi-ship merging`,
    );
  }
  // The parser refuses this pair in one file; here either half may be the ship's.
  if ((cfg.release.mode === 'integrate' || cfg.release.mode === 'external') && cfg.hooks.deploy) {
    problems.push(
      `release.mode "${cfg.release.mode}" never runs a deploy hook, so the configured one will not run — ` +
        'remove it, or use "local" if the crew should deploy',
    );
  }
  if (cfg.release.mode === 'external' && !cfg.hooks.merged) {
    problems.push(
      'release.mode "external" without a merged hook — the crew hands work off and then ' +
        'has no reliable way to learn whether it landed',
    );
  }
  if (cfg.release.mode === 'pipeline' && !cfg.release.pipeline) {
    problems.push('release.mode "pipeline" needs release.pipeline (qa, production and pipeline) in the repo\'s .crew.yaml');
  }
  if (cfg.release.mode === 'pipeline' && cfg.hooks.deploy) {
    problems.push('release.mode "pipeline" never runs a deploy hook — the pipeline deploys');
  }
  if (
    cfg.release.mode !== 'local' && cfg.release.mode !== 'external'
    && cfg.release.mode !== 'integrate' && cfg.release.mode !== 'pipeline' && !cfg.hooks.released
  ) {
    problems.push(
      `release.mode "${cfg.release.mode}" needs a released hook — without one a CI release ` +
        'would be reported as successful merely for having been pushed',
    );
  }
  // A repo that defines `bump` cannot also declare versionFiles, so a ship's
  // setting reaches the effective config; the shadow list covers a config
  // where the repo's value displaced it instead.
  if (cfg.release.versioning === 'none' && cfg.hooks.bump) {
    problems.push('release.versioning is "none", so the bump hook will never be called');
  }
  if (cfg.hooks.bump && (cfg.shadowed.includes('release.versionFiles')
      || cfg.provenance['release.versionFiles'] === 'ship')) {
    problems.push(
      'this repo defines a bump hook, but the ship also configures versionFiles — ' +
        'the bump hook wins and the ship setting is ignored',
    );
  }
  if (!cfg.hooks.test) problems.push('no test hook — a release cannot be gated');
  if (!cfg.hooks.build) problems.push('no build hook');
  return problems;
}
