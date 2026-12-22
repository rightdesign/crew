/**
 * Ship-level attention items (CREW-1373): conditions that belong to the ship
 * rather than to a ticket, so `attention.ts` (ticket-scoped) cannot carry
 * them — a role parked by the spawn breaker, a repo hook whose command is not
 * on the scheduler PATH, a release timer that has stopped firing.
 *
 * Three surfaces, none of which needs a client installed anywhere: the Ships
 * row's `attention` column (written on every heartbeat), `crew status`, and a
 * `sweep`-step event for a client that wants to announce it (crew-macos's
 * `AttentionAnnouncer`, or a configured `hooks.notify`).
 *
 * Detector-sourced items are persisted in `.ship-attention.json`;
 * `release_stale` is never stored — it is derived at read time from the
 * timestamp the release phase touches, so it clears itself the moment a
 * release cycle runs again.
 */

import type { Emitter } from './events.ts';
import { splitHint, stripCommandHint, withHint, type Blocks, type Remedy } from './remedy.ts';
import { rowSettingsFor, repoTargetFor, reposOf, type Route, type Ship } from './config.ts';
import { notify } from './notify.ts';
import { INTERVAL_SECONDS, findOnPath, pathFor, dockerPathProblem } from './install.ts';
import { existsSync, statfsSync } from 'node:fs';
import type { State } from './state.ts';
import { baseBranchUnsafe, describeUnsafeBase, refreshBaseBranch, type BaseRefreshOutcome } from './git.ts';
import { loadRepoConfig, loadRepoConfigTolerant, resolveRepoConfig, NEWER_CONTRACT_PHRASE, UPDATE_CREW_PHRASE, newerContractSummary, type NewerContractNote } from './repo-config.ts';
import { mapFilePath } from './repo-map.ts';

export type ShipAttentionKind = 'role_parked' | 'hook_missing' | 'release_stale' | 'docker_missing' | 'base_unsafe' | 'base_stale' | 'stalled' | 'disk_low' | 'worktree_held' | 'crew_outdated' | 'tracker_unreachable' | 'seat_forbidden' | 'agent_log_refused' | 'periscope_idle' | 'seat_key_unreadable' | 'workspace_auth' | 'workspace_allowance' | 'repo_unservable' | 'sandbox_cache' | 'sandbox_build_failed' | 'repo_contract_refused' | 'repo_contract_newer' | 'tunnel_rejected' | 'relay_control_unsupported' | 'release_merge_failed' | 'deploy_guarded' | 'toolchain_signed_out' | 'seat_cannot_write' | 'noop_runs' | 'sandbox_leak' | 'disk_pressure' | 'disk_full' | 'daemon_start_failed' | 'repo_platform_unreleasable' | 'list_truncated' | 'seat_missing' | 'ci_run_failed' | 'tracker_interface' | 'release_lock_missing' | 'run_failed' | 'release_stopped' | 'release_setup_failing' | 'checkout_failed' | 'route_stopped' | 'tickets_unplaceable' | 'self_repair_failed' | 'connect_incomplete' | 'pr_feedback_unreadable' | 'pr_feedback_reply_failed' | 'pr_feedback_question' | 'push_auth';

/** What an item or finding is about. `board`: nothing on this computer has to change. */
export type AttentionAbout = 'board' | 'ship';

export interface ShipAttentionItem {
  kind: ShipAttentionKind;
  /** Disambiguates within a kind: `role_parked:qa`, `hook_missing:crew/setup`. */
  key: string;
  /** Describes the condition only; what to do about it is `remedy` (CREW-4035). */
  message: string;
  /** What would resolve it. Every item has one; the per-kind assignment is in `docs/remedies.md`. */
  remedy: Remedy;
  /** What is stopped while the item is open; absent when nothing is. */
  blocks?: Blocks;
  /** CREW-5018: absent means `ship`. */
  about?: AttentionAbout;
  /** CREW-5018: tags of the affected tickets, on `tickets_unplaceable` and `repo_unservable`. */
  tickets?: string[];
  /** CREW-5015: the key of the open item that causes this one, when known. */
  causedBy?: string;
  /** ISO time the condition was first raised; kept across re-raises of the same key. */
  since: string;
  /** Present on `sandbox_cache` items (CREW-2961): when the refresh last failed, which moves on every failing pass while `since` stays. */
  lastFailedAt?: string;
  /** Present on `sandbox_leak` items (CREW-3034): containers removed so far, and when the latest was. `tickets_unplaceable` (CREW-4037): how many tickets. */
  count?: number;
  lastReapedAt?: string;
  /** Present on `worktree_held` items: the refused worktree, for `crew status --json`. */
  held?: HeldWorktree;
  /**
   * Present on `ci_run_failed` items (CREW-3475), so a client need not parse `message`.
   * `blocking` is true while `released` has not reported the version, false once it has;
   * `url` is the failing run's URL and absent when the provider gave none.
   */
  ci?: { url?: string; blocking: boolean; repo: string; version: string };
  /**
   * Present on `release_lock_missing` items (CREW-4026), so a client need not parse `message`.
   * `cause` is `forbidden` when the tracker refused the write for lack of permission, `error` otherwise.
   */
  route?: string;
  repo?: string;
  cause?: 'forbidden' | 'error';
}

/** A worktree the sweep refused to remove (CREW-2051). */
export interface HeldWorktree {
  repo: string;
  path: string;
  ticket: string;
  status: string;
  /** Short and stable (`uncommitted changes`, `unpushed commits`): a change of it re-announces. */
  reason: string;
  firstSeenAt: string;
  /** When the sweep last logged a warning for it; the daily reminder is measured from here. */
  lastWarnedAt: string;
}

/** The release timer is stale once it has not run for this many intervals. */
export const RELEASE_STALE_AFTER_INTERVALS = 3;

/**
 * An item as every surface shows it: one an older crew stored (in
 * `.ship-attention.json` or on a Ships row) has no `remedy` and may still tell
 * the reader to run a command. It reads `none` until it is raised again.
 */
export function normalizeItem(item: ShipAttentionItem): ShipAttentionItem {
  // CREW-4040 renamed `signed_out`; one stored by an older crew still skips its seats.
  if ((item.kind as string) === 'signed_out') {
    item = { ...item, kind: 'toolchain_signed_out', key: item.key.replace(/^signed_out:/, 'toolchain_signed_out:') };
  }
  const message = stripCommandHint(item.message);
  if (item.remedy && message === item.message) return item;
  return { ...item, message, remedy: item.remedy ?? { action: 'none' } };
}

/** The unsafe-base description split into what is wrong and how to reconcile it. */
export function splitUnsafeBase(text: string): { message: string; hint?: string } {
  const at = text.indexOf(' — reconcile it');
  return at < 0 ? splitHint(text) : { message: text.slice(0, at), hint: text.slice(at + ' — '.length) };
}

/** What a seat's stop blocks: that role's seat, or releases for the release phase's own seat. */
export function seatBlocks(route: string | undefined, role: string): Blocks {
  return { scope: role === 'release' ? 'release' : 'seat', ...(route ? { route } : {}), role };
}

/** What a hook that cannot run stops: `setup` stops tickets being worked, the others stop releases. */
export function hookBlocks(hook: string, route: string | undefined, repo: string | undefined): Blocks {
  return { scope: hook === 'setup' ? 'route' : 'release', ...(route ? { route } : {}), ...(repo ? { repo } : {}) };
}

export function hookMissingItem(
  o: { key: string; message: string; hook: string; route?: string; repo?: string; command?: string; sandboxFix?: string },
  nowIso = new Date().toISOString(),
): ShipAttentionItem {
  const at = { ...(o.route ? { route: o.route } : {}), ...(o.repo ? { repo: o.repo } : {}) };
  return {
    kind: 'hook_missing', key: o.key, since: nowIso, message: o.message,
    remedy: o.sandboxFix
      ? { action: 'none', ...at, detail: o.sandboxFix }
      : { action: 'locate_tool', ...at, ...(o.command ? { tool: o.command } : {}) },
    blocks: hookBlocks(o.hook, o.route, o.repo),
  };
}

/** CREW-1373: `docker` is off the scheduler PATH while Host Passengers is on; `problem` is `dockerPathProblem`'s text. */
export function dockerPathItem(problem: string, nowIso = new Date().toISOString()): ShipAttentionItem {
  const at = problem.indexOf('; ');
  return {
    kind: 'docker_missing', key: 'docker_missing', since: nowIso,
    message: `Host Passengers is on but ${at < 0 ? stripCommandHint(problem) : problem.slice(0, at)}`,
    remedy: { action: 'locate_tool', tool: 'docker', ...(at < 0 ? {} : { detail: problem.slice(at + 2) }) },
    blocks: { scope: 'ship' },
  };
}

export function workspaceAuthItem(route: string, role: string, reason: string, remedy?: Remedy, nowIso = new Date().toISOString()): ShipAttentionItem {
  const { message, hint } = splitHint(reason);
  return {
    kind: 'workspace_auth', key: workspaceAuthKey(role), since: nowIso, message: `${route}: ${message}`,
    remedy: remedy ?? { action: 'none', route, role, ...(hint ? { detail: hint } : {}) },
    blocks: seatBlocks(route, role),
  };
}

/** A role the spawn breaker parked (CREW-1373). A missing binary is something a client can locate. */
export function roleParkedItem(
  route: string, role: string, failures: number, reason: string, bin?: string, nowIso = new Date().toISOString(),
): ShipAttentionItem {
  const notFound = /ENOENT|not found/i.test(reason);
  return {
    kind: 'role_parked', key: `role_parked:${role}`, since: nowIso,
    message: `${role} agent is parked after ${failures} failed starts: ${stripCommandHint(reason)}`,
    remedy: notFound
      ? { action: 'locate_tool', route, role, ...(bin ? { tool: bin } : {}) }
      : { action: 'none', route, role, detail: 'check that ship.agent.bin is installed and on PATH' },
    blocks: seatBlocks(route, role),
  };
}

export const TRACKER_OUTAGE_ITEM_KEY = 'tracker_unreachable';

export function trackerOutageItem(route: string | undefined, message: string, nowIso = new Date().toISOString(), key = TRACKER_OUTAGE_ITEM_KEY): ShipAttentionItem {
  return {
    kind: 'tracker_unreachable', key, since: nowIso, message: stripCommandHint(message),
    remedy: { action: 'none', ...(route ? { route } : {}) },
    blocks: route ? { scope: 'route', route } : { scope: 'ship' },
  };
}

export function sandboxCacheItem(key: string, message: string, failedAt: string): ShipAttentionItem {
  return { kind: 'sandbox_cache', key, message, since: failedAt, lastFailedAt: failedAt, remedy: { action: 'none' } };
}

/** A merge that failed for a reason that is not a conflict (CREW-2954): the ship's, so releases for the repo wait. */
export function releaseMergeFailedItem(scope: string, repo: string | undefined, message: string, nowIso = new Date().toISOString()): ShipAttentionItem {
  const at = repo ? { repo } : {};
  return {
    kind: 'release_merge_failed', key: `release_merge_failed:${scope}`, since: nowIso, message: stripCommandHint(message),
    remedy: { action: 'none', ...at }, blocks: { scope: 'release', ...at },
  };
}

/** CREW-4727: the failed-deploy guard is holding a route that has verified tickets waiting. Clears on the next pass that gets past it. */
export function deployGuardedItem(scope: string, repo: string | undefined, message: string, nowIso = new Date().toISOString()): ShipAttentionItem {
  const at = repo ? { repo } : {};
  return {
    kind: 'deploy_guarded', key: `deploy_guarded:${scope}`, since: nowIso, message: stripCommandHint(message),
    remedy: { action: 'none', ...at }, blocks: { scope: 'release', ...at },
  };
}

export function ciRunFailedItem(
  key: string, message: string, ci: NonNullable<ShipAttentionItem['ci']>, nowIso = new Date().toISOString(),
): ShipAttentionItem {
  return {
    kind: 'ci_run_failed', key, since: nowIso, message, ci,
    remedy: { action: 'none', repo: ci.repo },
    ...(ci.blocking ? { blocks: { scope: 'release' as const, repo: ci.repo } } : {}),
  };
}

/** Adds `item`, or refreshes the message of the same key while keeping its original `since`. */
export function upsert(items: ShipAttentionItem[], item: ShipAttentionItem): ShipAttentionItem[] {
  const existing = items.find((i) => i.key === item.key);
  if (!existing) return [...items, item];
  return items.map((i) => (i.key === item.key ? { ...item, since: existing.since } : i));
}

/** Drops the item with `key`, if any. */
export function clear(items: ShipAttentionItem[], key: string): ShipAttentionItem[] {
  return items.filter((i) => i.key !== key);
}

/**
 * Items present in `current` but absent from `previous` — the same
 * present-now/absent-before rule as `attentionTransitions`, so an item that
 * stays open does not re-announce every cycle, and one that clears and
 * returns announces again.
 */
export function transitions(previous: ShipAttentionItem[], current: ShipAttentionItem[]): ShipAttentionItem[] {
  const before = new Set(previous.map((i) => i.key));
  return current.filter((i) => !before.has(i.key));
}

/**
 * `release_stale`, derived. `lastRunMs` is when the release phase last
 * touched its heartbeat file, or null if it never has: a ship that has never
 * run a release cycle (no release timer installed, a fresh install) is not
 * stale, it is simply not a releasing ship — flagging it would be noise.
 */
export function staleRelease(
  lastRunMs: number | null, nowMs: number, intervalSeconds = INTERVAL_SECONDS,
): ShipAttentionItem | null {
  if (lastRunMs === null) return null;
  const limitMs = RELEASE_STALE_AFTER_INTERVALS * intervalSeconds * 1000;
  const ageMs = nowMs - lastRunMs;
  if (ageMs <= limitMs) return null;
  const minutes = Math.round(ageMs / 60_000);
  return {
    kind: 'release_stale',
    key: 'release_stale',
    message: `This ship has not run a release cycle for ${minutes} minute${minutes === 1 ? '' : 's'}`,
    remedy: { action: 'install_scheduler', detail: 'check its release timer (`crew install` writes it)' },
    blocks: { scope: 'release' },
    since: new Date(lastRunMs + limitMs).toISOString(),
  };
}

/** The key of a repo's `base_unsafe` item; one per repo, so two repos' stops do not mask each other. */
export const baseUnsafeKey = (repo: string): string => `base_unsafe:${repo}`;

/** The key of a repo's `base_stale` item; one per repo. */
export const baseStaleKey = (repo: string): string => `base_stale:${repo}`;

/**
 * What a base-branch check means for the ship (CREW-1388). A diverged base is
 * the ship's problem, not the ticket's: the ticket is fine and keeps its hold,
 * so the stop is written on the ship where `crew status`, the Ships row and
 * the menubar read it, instead of in a comment only a person who opens the
 * ticket would see. Returns `raise` for an unsafe base or a stale one (behind
 * and not refreshable, CREW-4386: reported, but it stops no ticket), `clear`
 * for the items the check shows to be over (so a condition resolves itself the
 * next time anything checks), and null when the check says nothing either way
 * (not-applicable, fetch-failed, a dry run's would-fast-forward).
 */
export function baseAttention(
  repo: string, outcome: BaseRefreshOutcome, remote: string, base: string, nowIso = new Date().toISOString(),
  /** The checkout judged; with it, a diverged or ahead base gets a remedy a client can run. */
  dir?: string,
): { raise: ShipAttentionItem; clear?: string[] } | { clear: string[] } | null {
  if (outcome.action === 'stale') {
    // Leaves any `base_unsafe` item alone: this check could not judge it.
    return {
      raise: {
        kind: 'base_stale', key: baseStaleKey(repo), since: nowIso,
        message: `${repo}: the primary checkout is out of date, so agent briefs read its old .crew.yaml and hooks — ${outcome.detail}. No ticket is stopped`,
        remedy: { action: 'none', repo, detail: `commit, stash or move what holds it back (or return to ${base}), then run \`crew sync\`` },
      },
    };
  }
  if (baseBranchUnsafe(outcome)) {
    const unsafe = splitUnsafeBase(describeUnsafeBase(outcome, remote, base));
    return {
      clear: [baseStaleKey(repo)],
      raise: {
        kind: 'base_unsafe', key: baseUnsafeKey(repo), since: nowIso,
        message: `${repo}: no worktree can be cut until the primary checkout's ${base} is reconciled — ${unsafe.message}. Resumes automatically once it is level with ${remote}/${base}`,
        remedy: {
          ...(dir && outcome.action !== 'ff-failed'
            ? {
              action: 'reconcile_base' as const, dir, base, remote, ahead: outcome.ahead,
              behind: outcome.action === 'diverged' ? outcome.behind : 0, commits: outcome.commits ?? [],
              command: ['crew', 'reconcile', dir],
            }
            : { action: 'none' as const }),
          repo, ...(unsafe.hint ? { detail: unsafe.hint } : {}),
        },
        blocks: { scope: 'route', repo },
      },
    };
  }
  if (outcome.action === 'level' || outcome.action === 'fast-forwarded') return { clear: [baseUnsafeKey(repo), baseStaleKey(repo)] };
  return null;
}

/** The key of a seat's `seat_key_unreadable` item (CREW-2785); `seat` is a role name or `release`. */
export const seatKeyUnreadableKey = (route: string, seat: string): string => `seat_key_unreadable:${route}:${seat}`;

/**
 * Raised when a seat's agent key cannot be read from the key store. The run is
 * refused rather than made under the ship key, which would credit the seat's
 * writes to the ship's identity with nothing saying so. Cleared once the seat's
 * key resolves again.
 */
export function seatKeyUnreadableItem(route: string, seat: string, storeError: string, nowIso = new Date().toISOString(), routeName = route): ShipAttentionItem {
  return {
    kind: 'seat_key_unreadable', key: seatKeyUnreadableKey(route, seat), since: nowIso,
    message: `${route}: the ${seat} seat's agent key cannot be read (${stripCommandHint(storeError)}) — its runs are refused until the key store is readable. Resumes automatically once it is`,
    remedy: { action: 'none', route: routeName, role: seat, detail: '`crew doctor` names the key store in use' },
    blocks: seatBlocks(routeName, seat),
  };
}

/** The key of a repo's `repo_contract_refused` item; one per repo, so one refused contract does not mask another. */
export const repoContractRefusedKey = (repo: string): string => `repo_contract_refused:${repo}`;

/**
 * A repository whose `.crew.yaml` is refused (CREW-2928). Only that repository
 * is skipped by the per-route passes (passenger sync, poll); the route's other
 * repositories carry on. Cleared the next time the file loads.
 */
export function repoContractRefusedItem(repo: string, detail: string, nowIso = new Date().toISOString()): ShipAttentionItem {
  // CREW-3874: a contract this crew is too old for is not an invalid file, and waiting does not fix it.
  if (detail.includes(NEWER_CONTRACT_PHRASE)) {
    return {
      kind: 'repo_contract_refused', key: repoContractRefusedKey(repo), since: nowIso,
      message: `${repo}: this crew is older than its repo contract needs and the repository is skipped — ${stripCommandHint(detail)}`,
      remedy: { action: 'none', repo, detail: 'upgrade crew to resume; `crew doctor` names the versions', crewUpdate: 'required' },
      blocks: { scope: 'route', repo },
    };
  }
  // CREW-4963: an unknown key is a mistake or a setting from a newer crew; the file is not necessarily wrong.
  const maybeNewer = detail.includes(UPDATE_CREW_PHRASE);
  return {
    kind: 'repo_contract_refused', key: repoContractRefusedKey(repo), since: nowIso,
    message: `${repo}: its repo contract is refused and the repository is skipped — ${stripCommandHint(detail)}. Resumes automatically once the file is valid on its base${maybeNewer ? ' or this crew is updated' : ''}`,
    remedy: maybeNewer
      ? { action: 'none', repo, detail: 'the file has a key this crew does not know: fix it if it is a typo, otherwise update crew (the Crew app updates it, or `npm install -g @tablation/crew`)', crewUpdate: 'possible' }
      : { action: 'none', repo, detail: 'fix the file; `crew doctor` names the problem' },
    blocks: { scope: 'route', repo },
  };
}

/** The key of a repo's `repo_contract_newer` item; one per repo. */
export const repoContractNewerKey = (repo: string): string => `repo_contract_newer:${repo}`;

/**
 * A repository whose contract was written for a newer crew, served anyway with
 * the keys this crew does not know ignored (CREW-3874). Cleared once the crew
 * meets the minimum or the file stops using the keys.
 */
export function repoContractNewerItem(repo: string, note: NewerContractNote, nowIso = new Date().toISOString()): ShipAttentionItem {
  return {
    kind: 'repo_contract_newer', key: repoContractNewerKey(repo), since: nowIso,
    message: `${repo}: ${newerContractSummary(note)}; the repository is still served`,
    remedy: { action: 'none', repo },
  };
}

/** The key of a repo's `repo_platform_unreleasable` item; one per repo. */
export const repoPlatformUnreleasableKey = (repo: string): string => `repo_platform_unreleasable:${repo}`;

/**
 * Verified work in a repository whose `platform` this ship does not satisfy, with
 * no verified branch changing it (CREW-3104). Without this the release pass logs
 * a skip every cycle and nothing else says the repository is stuck. Cleared once
 * the ship can release the repository or nothing verified waits on it.
 */
export function repoPlatformUnreleasableItem(repo: string, detail: string, nowIso = new Date().toISOString()): ShipAttentionItem {
  return {
    kind: 'repo_platform_unreleasable', key: repoPlatformUnreleasableKey(repo), since: nowIso,
    message: `${detail}. Resumes automatically once a ship that satisfies the platform serves the route or a verified branch changes it`,
    remedy: { action: 'none', repo },
    blocks: { scope: 'release', repo },
  };
}

/** The key of a repo's `release_lock_missing` item; `scope` is `releaseLockScope(route, repo)`. */
export const releaseLockMissingKey = (scope: string): string => `release_lock_missing:${scope}`;

/**
 * A repository whose release lock row is missing and could not be created
 * (CREW-4026), so its releases are not running. Names the cause, never a
 * command to run. Cleared once a claim for the scope succeeds or the repo is
 * no longer served by the route.
 */
export function releaseLockMissingItem(
  route: string, repo: string, cause: 'forbidden' | 'error', nowIso = new Date().toISOString(),
): ShipAttentionItem {
  const why = cause === 'forbidden'
    ? "this ship's key may not add rows to the workspace's Locks table"
    : "the tracker could not be reached or refused the write";
  return {
    kind: 'release_lock_missing', key: releaseLockMissingKey(`${route}/${repo}`), since: nowIso, route, repo, cause,
    message: `${route}: releases for ${repo} are not running — its release lock row is missing and could not be created, because ${why}. Resumes automatically once the row exists or can be created`,
    remedy: cause === 'forbidden'
      ? { action: 'needs_admin', route, repo, detail: "give this ship's key write access to the workspace's Locks table" }
      // Crew's own create failed; `crew connect` provisions the same row.
      : { action: 'reconnect', route, repo },
    blocks: { scope: 'release', route, repo },
  };
}

/** Keys of `release_lock_missing` items for `route` whose repo is no longer in `served`. */
export function staleReleaseLockKeys(openKeys: string[], route: string, served: string[]): string[] {
  const prefix = releaseLockMissingKey(`${route}/`);
  const keep = new Set(served.map((r) => releaseLockMissingKey(`${route}/${r}`)));
  return openKeys.filter((k) => k.startsWith(prefix) && !keep.has(k));
}

/** The key of a route's `agent_log_refused` item; one per route, so a second refused run does not add another. */
export const agentLogRefusedKey = (route: string): string => `agent_log_refused:${route}`;

/**
 * The item raised when the tracker refuses (4xx) a run's Agent Log report
 * (CREW-2832). A refusal is not retried, so without this the only trace is a
 * per-run warn line and every run's record and ticket spend is silently lost.
 * Cleared the next time a report for the route is accepted.
 */
export function agentLogRefusedItem(route: string, role: string, status: number, request?: string, nowIso = new Date().toISOString()): ShipAttentionItem {
  // Long ids (uuids) are cut to their first eight characters so the item stays readable.
  const what = request ? request.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, (id) => id.slice(0, 8)) : 'the report';
  return {
    kind: 'agent_log_refused', key: agentLogRefusedKey(route), since: nowIso,
    message: `${route}: the tracker refused ${what} (${status}) for the ${role} seat — runs and ticket spend are not being recorded`,
    // 401: the key is no longer accepted. 403: it is, but may not write. Anything else is the report itself.
    remedy: status === 401 ? { action: 'sign_in', route, role }
      : status === 403 ? { action: 'needs_admin', route, role, detail: "give this ship's key write access to the workspace's Agent Log" }
      : { action: 'none', route, role, detail: 'update crew if a newer version exists, otherwise report this' },
  };
}

/** CREW-3453: a tracker list a decision depends on came back full and could not be read past. */
export const listTruncatedKey = (route: string, what: string): string => `list_truncated:${route}:${what}`;

export function listTruncatedItem(route: string, what: string, limit: number, nowIso = new Date().toISOString()): ShipAttentionItem {
  return {
    kind: 'list_truncated', key: listTruncatedKey(route, what), since: nowIso,
    message: `${route}: the ${what} list came back full at ${limit} rows and may be missing more — decisions made from it can skip tickets`,
    remedy: { action: 'none', route, detail: 'report this' },
  };
}

/** CREW-2796: a seat with `auth: workspace` that cannot run; cleared by the role's next accepted start. */
export const workspaceAuthKey = (role: string): string => `workspace_auth:${role}`;
export const workspaceAllowanceKey = (role: string): string => `workspace_allowance:${role}`;

/** The endpoint refused a run because the workspace is past its AI allowance. */
export function workspaceAllowanceItem(route: string, role: string, nowIso = new Date().toISOString()): ShipAttentionItem {
  return {
    kind: 'workspace_allowance', key: workspaceAllowanceKey(role), since: nowIso,
    message: `${route}: the ${role} seat is paused — the workspace is past its AI allowance; it resumes on its own once the limit is raised`,
    remedy: { action: 'needs_admin', route, role, detail: "raise the workspace's AI allowance" },
    blocks: seatBlocks(route, role),
  };
}

/** The key of a repo's `disk_low` item. */
export const diskLowKey = (repo: string): string => `disk_low:${repo}`;

/** Below this much free space beside a repo, a fresh worktree plus its `setup` install is unlikely to fit. */
export const LOW_DISK_BYTES = 2 * 1024 ** 3;

const gib = (bytes: number): string => (bytes / 1024 ** 3).toFixed(1);

/**
 * What a free-space reading means for a repo (ISSUE-1406): `raise` below the
 * threshold, `clear` once there is room again. A worktree cannot be cut and
 * set up with no disk, and the failure otherwise surfaces mid-`setup` as an
 * opaque install error.
 */
export function diskAttention(
  repo: string, freeBytes: number, thresholdBytes = LOW_DISK_BYTES, nowIso = new Date().toISOString(),
): { raise: ShipAttentionItem } | { clear: string } {
  if (freeBytes >= thresholdBytes) return { clear: diskLowKey(repo) };
  return {
    raise: {
      kind: 'disk_low', key: diskLowKey(repo), since: nowIso,
      message: `${repo}: only ${gib(freeBytes)} GiB free beside the checkout (need ${gib(thresholdBytes)}) — no worktree can be set up until space is freed. Resumes automatically once there is room`,
      remedy: { action: 'none', repo, detail: 'free disk space beside the checkout' },
      blocks: { scope: 'route', repo },
    },
  };
}

/** Free bytes on the filesystem holding `dir`, or null when it cannot be read. */
export function freeBytesAt(dir: string): number | null {
  try {
    const s = statfsSync(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null;
  }
}

/**
 * Reads free space beside every repo of `route`, raising or clearing `disk_low`
 * (ISSUE-1406). Run by the poll each cycle: a statfs is cheap, and checking
 * here is what lets the stop clear itself with no agent run noticing.
 */
export async function checkRepoDisks(
  o: RaiseOptions & { route: Route },
  freeAt: (dir: string) => number | null = freeBytesAt,
  thresholdBytes = LOW_DISK_BYTES,
): Promise<void> {
  for (const target of reposOf(o.route)) {
    const free = freeAt(target.dir);
    if (free === null) continue;
    const att = diskAttention(target.name, free, thresholdBytes);
    if ('raise' in att) await raiseShipAttention(o, att.raise);
    else clearShipAttention(o.state, att.clear);
  }
}

/** `hook_missing:<route>/<repo>/<hook>` split into its repo and hook, or null for another route's or shape. */
function parseHookMissing(key: string, routeName: string): { repo: string; hook: string } | null {
  const prefix = `hook_missing:${routeName}/`;
  if (!key.startsWith(prefix)) return null;
  const rest = key.slice(prefix.length);
  const slash = rest.lastIndexOf('/');
  if (slash <= 0) return null;
  return { repo: rest.slice(0, slash), hook: rest.slice(slash + 1) };
}

/**
 * Why a ticket's repo is stopped on this ship (CREW-1403), or null when it is
 * not. Reads the persisted items that make a worktree impossible to cut or
 * set up — a diverged base, a missing `setup` tool (ISSUE-1406: the other
 * hooks only run at release, so they stop nothing here), a full disk — so the
 * building lanes skip such a repo and the digest says why, instead of each
 * run claiming a ticket and then stopping on it.
 */
export function repoStopFor(items: ShipAttentionItem[], route: Route): (t: { repo_id?: string | null }) => string | null {
  const stops = new Map<string, string>();
  for (const i of items) {
    let repo: string | null = null;
    if (i.kind === 'base_unsafe') repo = i.key.slice('base_unsafe:'.length);
    else if (i.kind === 'push_auth') repo = i.key.slice('push_auth:'.length);
    else if (i.kind === 'disk_low') repo = i.key.slice('disk_low:'.length);
    else if (i.kind === 'hook_missing') {
      const h = parseHookMissing(i.key, route.route);
      if (h?.hook === 'setup') repo = h.repo;
    }
    if (repo && !stops.has(repo)) stops.set(repo, withHint(i.message, i.remedy));
  }
  if (stops.size === 0) return () => null;
  return (t) => {
    const name = repoTargetFor(route, t.repo_id)?.name;
    return name ? (stops.get(name) ?? null) : null;
  };
}

/** CREW-3275: the one item for a Docker daemon that does not answer. Distinct from the PATH item (`docker_missing`), which `recheckEnvironmentStops` clears. */
export const DOCKER_DAEMON_KEY = 'docker_missing:daemon';
export const DOCKER_REMEDY = 'start the Docker daemon (on macOS open Docker Desktop and add it to login items)';

export function dockerDaemonItem(nowIso = new Date().toISOString()): ShipAttentionItem {
  return {
    kind: 'docker_missing', key: DOCKER_DAEMON_KEY, since: nowIso,
    message: 'the Docker daemon does not answer. Sandbox image builds and Host Passengers containers wait; relay tunnels stay up for control',
    remedy: { action: 'none', tool: 'docker', detail: DOCKER_REMEDY },
    blocks: { scope: 'ship' },
  };
}

/**
 * Re-checks the open missing-tool stops (`hook_missing`, `docker_missing`) and
 * clears those whose command now resolves on the scheduler PATH (ISSUE-1406),
 * so a stop resolves itself once the operator fixes `ship.extraPath` or
 * installs the tool, with no `crew doctor` run. A hook whose script no longer
 * names a command is cleared too — nothing is left to be missing. Only a
 * positive answer clears; an item it cannot place (another route, an unknown
 * repo) is left alone.
 */
export function recheckEnvironmentStops(
  state: State, route: Route, ship: Ship,
  deps: { onPath?: (bin: string, path: string) => string | undefined; dockerProblem?: (ship: Ship) => string | undefined } = {},
): string[] {
  const onPath = deps.onPath ?? findOnPath;
  const dockerProblem = deps.dockerProblem ?? dockerPathProblem;
  const cleared: string[] = [];
  for (const item of state.shipAttention().previous()) {
    if (item.kind === 'docker_missing') {
      if (item.key === DOCKER_DAEMON_KEY) continue; // cleared by the cycle that sees the daemon answer
      if (!dockerProblem(ship)) { clearShipAttention(state, item.key); cleared.push('docker'); }
      continue;
    }
    if (item.kind !== 'hook_missing') continue;
    const h = parseHookMissing(item.key, route.route);
    const target = h && reposOf(route).find((t) => t.name === h.repo);
    if (!h || !target) continue;
    let cfg: ReturnType<typeof resolveRepoConfig>;
    try { cfg = resolveRepoConfig(loadRepoConfig(target.dir), undefined, target.dir); } catch { continue; } // unreadable config: leave the stop, `crew doctor` reports it
    const script = (cfg.hooks as Record<string, string | undefined>)[h.hook];
    const cmd = script ? hookCommand(script) : null;
    if (!cmd || onPath(cmd, pathFor(ship))) {
      clearShipAttention(state, item.key);
      cleared.push(`${h.repo}/${h.hook}`);
    }
  }
  return cleared;
}

/**
 * Re-checks every open `base_unsafe` stop (and `base_stale` item) against its
 * checkout and clears the ones that are over (CREW-1403). Returns the repos
 * whose stop lifted. Run by the poll before it
 * selects, so a stop resolves itself without anyone running `crew sync` or an
 * agent run having to notice. Uses a dry-run refresh: it fetches but never
 * moves a branch. A checkout the check cannot judge (not on a clean base,
 * fetch failed) keeps its stop — only a positive "level"/"can fast-forward"
 * answer clears it, the same rule `baseAttention` applies.
 */
export function recheckBaseStops(state: State, route: Route): string[] {
  const open = state.shipAttention().previous().filter((i) => i.kind === 'base_unsafe' || i.kind === 'base_stale');
  const cleared: string[] = [];
  for (const item of open) {
    const keyOf = item.kind === 'base_stale' ? baseStaleKey : baseUnsafeKey;
    const target = reposOf(route).find((t) => keyOf(t.name) === item.key);
    if (!target) continue;
    const cfg = resolveRepoConfig(loadRepoConfigTolerant(target.dir), undefined, target.dir, rowSettingsFor(route, target.name));
    const outcome = refreshBaseBranch(target.dir, cfg.branch.remote, cfg.branch.base, true);
    if (outcome.action === 'level' || outcome.action === 'would-fast-forward') {
      clearShipAttention(state, item.key);
      // Only a lifted stop is returned: a stale base never stopped a lane.
      if (item.kind === 'base_unsafe') cleared.push(target.name);
    } else if (item.kind === 'base_unsafe' && baseBranchUnsafe(outcome)) {
      // Still unsafe: keep the counts and commits current.
      const att = baseAttention(target.name, outcome, cfg.branch.remote, cfg.branch.base, undefined, target.dir);
      const store = state.shipAttention();
      if (att && 'raise' in att) store.persist(upsert(store.previous(), att.raise));
    }
  }
  return cleared;
}

/** The key of a refused worktree's item; one per path. */
export const heldWorktreeKey = (repo: string, path: string): string => `worktree_held:${repo}:${path}`;

/** A held worktree is re-warned about this often while it stays held. */
export const HELD_WORKTREE_REMINDER_MS = 24 * 60 * 60 * 1000;

/** CREW-3204: a refusal opens an item once seen on this many consecutive sweeps... */
export const HELD_WORKTREE_MIN_SWEEPS = 2;
/** ...or once it has been refused this long. */
export const HELD_WORKTREE_MIN_AGE_MS = 10 * 60 * 1000;

/**
 * Records that the sweep refused a worktree (CREW-2051) and says whether this
 * cycle should log a warning for it: the first time (once the refusal has
 * persisted, CREW-3204; until then null and nothing is published), when the reason changes,
 * and once per `HELD_WORKTREE_REMINDER_MS` thereafter. The sweep runs every
 * cycle, so anything more frequent drowns the event stream (a ship logged 366
 * identical warnings overnight); the open item on `crew status` is what keeps
 * the condition visible in between.
 */
export function noteHeldWorktree(
  state: State, h: Pick<HeldWorktree, 'repo' | 'path' | 'ticket' | 'status' | 'reason'>, nowMs = Date.now(),
): 'first' | 'changed' | 'reminder' | null {
  const store = state.shipAttention();
  const previous = store.previous();
  const key = heldWorktreeKey(h.repo, h.path);
  const existing = previous.find((i) => i.key === key)?.held;
  const nowIso = new Date(nowMs).toISOString();
  // CREW-3204: a first refusal may clear on its own (a seat still finishing, a
  // step's untracked output), so it is only recorded until the same refusal
  // persists across two sweeps or HELD_WORKTREE_MIN_AGE_MS. `since` stays the
  // first refusal.
  let firstSeenAt = existing?.firstSeenAt;
  if (!existing) {
    const pending = state.pendingHeldWorktrees();
    const all = pending.previous();
    const p = all[key]?.reason === h.reason ? all[key] : undefined;
    const sweeps = (p?.sweeps ?? 0) + 1;
    firstSeenAt = p?.firstSeenAt ?? nowIso;
    if (sweeps < HELD_WORKTREE_MIN_SWEEPS && nowMs - Date.parse(firstSeenAt) < HELD_WORKTREE_MIN_AGE_MS) {
      pending.persist({ ...all, [key]: { reason: h.reason, firstSeenAt, sweeps } });
      return null;
    }
    const { [key]: _promoted, ...rest } = all;
    if (key in all) pending.persist(rest);
  }
  const lastWarned = existing ? Date.parse(existing.lastWarnedAt) : NaN;
  const warn = !existing ? 'first'
    : existing.reason !== h.reason ? 'changed'
      : !(nowMs - lastWarned < HELD_WORKTREE_REMINDER_MS) ? 'reminder'
        : null;
  const held: HeldWorktree = {
    ...h, firstSeenAt: firstSeenAt!, lastWarnedAt: warn ? nowIso : existing!.lastWarnedAt,
  };
  const n = h.ticket.replace(/^\D+/, '');
  const item: ShipAttentionItem = {
    kind: 'worktree_held', key, since: held.firstSeenAt, held,
    message: `${h.repo}: worktree ${h.path} for ${h.ticket} (${h.status}) is not swept: ${h.reason}`,
    remedy: { action: 'none', repo: h.repo, detail: `fix by hand: \`crew drop ${n}\`, or commit/push or discard what is in it` },
  };
  if (!existing || existing.reason !== h.reason || warn) store.persist(upsert(previous, item));
  return warn;
}

/**
 * Clears the `worktree_held` items of `repo` that no longer hold, logging one
 * `info` per clear. An item clears when its directory is gone, or — when the
 * sweep ran and passes the paths it refused (`stillRefused`) — when the sweep
 * no longer refuses it (removed, committed, or the ticket reopened).
 */
export function reconcileHeldWorktrees(
  state: State, repo: string, log: { emit(msg: string, extra?: Record<string, unknown>): unknown },
  stillRefused?: ReadonlySet<string>,
): void {
  // CREW-3204: a pending refusal that is gone or no longer refused never reaches an item.
  const pending = state.pendingHeldWorktrees();
  const waiting = pending.previous();
  const keep = Object.fromEntries(Object.entries(waiting).filter(([key]) => {
    const [, r, ...rest] = key.split(':');
    const path = rest.join(':');
    if (r !== repo) return true;
    return existsSync(path) && !(stillRefused && !stillRefused.has(path));
  }));
  if (Object.keys(keep).length !== Object.keys(waiting).length) pending.persist(keep);
  for (const i of state.shipAttention().previous()) {
    if (i.kind !== 'worktree_held' || !i.held || i.held.repo !== repo) continue;
    const gone = !existsSync(i.held.path);
    if (!gone && !(stillRefused && !stillRefused.has(i.held.path))) continue;
    clearShipAttention(state, i.key);
    log.emit(
      gone ? `worktree ${i.held.path} is gone; clearing the hold` : `worktree ${i.held.path} is no longer held; clearing the hold`,
      { ticket: i.held.ticket, step: 'worktree' },
    );
  }
}

/**
 * Every open item: the persisted ones plus the derived `release_stale`.
 * A release in progress counts as fresh whatever the heartbeat's age: the
 * scheduler does not start a second instance, so nothing refreshes the
 * heartbeat while a long release runs, and the item means "the release
 * process has not started in three intervals" (CREW-2679).
 */
export function openShipAttention(state: State, nowMs = Date.now()): ShipAttentionItem[] {
  const stale = state.releaseInProgress() ? null : staleRelease(state.releaseHeartbeat().at(), nowMs);
  const stored = state.shipAttention().previous().map(normalizeItem);
  return stale ? [...stored, stale] : stored;
}

/** The sweep event a client announces: `attention: ['ship:<kind>']`, no ticket, no url. */
export function announce(emit: Emitter, item: ShipAttentionItem): void {
  emit.warn(withHint(item.message, item.remedy), {
    step: 'sweep',
    data: { attention: [`ship:${item.kind}`], title: item.message },
  });
}

export interface RaiseOptions {
  state: State;
  emit: Emitter;
  /** With these, a newly raised item also goes through the route's `hooks.notify`. */
  route?: Route;
  ship?: Ship;
}

/** Persists `item` and announces it once, when it was not already open. Returns whether it was new. */
export async function raiseShipAttention(o: RaiseOptions, item: ShipAttentionItem): Promise<boolean> {
  const store = o.state.shipAttention();
  const previous = store.previous().map(normalizeItem);
  const next = upsert(previous, item);
  store.persist(next);
  // CREW-2961: a cache refresh that keeps failing for a different reason is a new fact, not the same report; announce when its detail changes.
  const changed = item.kind === 'sandbox_cache' && previous.some((i) => i.key === item.key && i.message !== item.message);
  if (transitions(previous, next).length === 0 && !changed) return false;
  announce(o.emit, item);
  if (o.route && o.ship) {
    await notify(o.route, o.ship, { level: 'warn', headline: withHint(item.message, item.remedy) }, o.emit);
  }
  return true;
}

/** Closes the item with `key`. Silent: nothing needs announcing about a problem going away. */
export function clearShipAttention(state: State, key: string): void {
  const store = state.shipAttention();
  const previous = store.previous().map(normalizeItem);
  const next = clear(previous, key);
  if (next.length !== previous.length) store.persist(next);
}

/**
 * Drops every item of `kind` whose key starts with `keyPrefix` (CREW-3470: a
 * confirmed release clears the CI failures of earlier versions of its own
 * repository). The store is ship-wide, so the prefix is what keeps one
 * repository's release from closing another's item.
 */
export function clearShipAttentionKind(state: State, kind: ShipAttentionKind, keyPrefix: string): void {
  const store = state.shipAttention();
  const previous = store.previous();
  const next = previous.filter((i) => !(i.kind === kind && i.key.startsWith(keyPrefix)));
  if (next.length !== previous.length) store.persist(next);
}

/**
 * The command a hook script starts with, for `crew doctor`'s PATH check: the
 * first word of the first line that is not blank, a comment or a `VAR=value`
 * assignment. Deliberately only the first command — a script's later lines
 * may be shell builtins, functions or branches, and guessing at those would
 * raise false alarms. Null when the script has no plain command word to check
 * (a leading `if`/`for`, a path, a subshell).
 */
export function hookCommand(script: string): string | null {
  if (mapFilePath(script)) return null; // a `.md` map is read, not run (CREW-2919)
  for (const raw of script.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const word = line.split(/\s+/)[0]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) continue;
    if (!/^[A-Za-z0-9._+-]+$/.test(word)) return null;
    if (SHELL_WORDS.has(word)) return null;
    return word;
  }
  return null;
}

const SHELL_WORDS = new Set([
  'if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac',
  'cd', 'echo', 'export', 'set', 'exit', 'test', 'true', 'false', 'source', '.', 'eval', 'exec', 'ok',
]);
