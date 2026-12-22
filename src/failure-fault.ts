/**
 * Whose failure was it (CREW-4037, EPIC-107 Map §3)? Something about the ship
 * (credentials, tools, disk, tracker access, configuration) raises a blocking
 * attention item; something about a ticket's own work stays on the ticket.
 *
 * `classifyFailure` is the one place that decides, so a new failure path has to
 * choose a source and get an answer. The items for the stop paths that had none
 * live here too, with their keys.
 */

import type { ShipAttentionItem } from './ship-attention.ts';
import { seatBlocks, splitUnsafeBase } from './ship-attention.ts';
import { stripCommandHint, type Remedy } from './remedy.ts';
import { isTransientError } from './outage.ts';

/**
 * Where the failure surfaced, which decides what an unrecognized one means:
 * - `run`: a seat's agent run. Unrecognized stays on the ticket.
 * - `hook`: a repo hook's output during a release. Mostly the ticket's own
 *   code, so only unmistakable machine faults count.
 * - `release` / `pass`: an error that escaped the release phase or a route's
 *   cycle. No ticket owns it, so unrecognized is the ship's.
 */
export type FailureSource = 'run' | 'hook' | 'release' | 'pass';

export type FaultCause = 'credentials' | 'tools' | 'disk' | 'tracker_access' | 'configuration' | 'unknown';

export type Fault =
  | { fault: 'ship'; cause: FaultCause; remedy: Remedy }
  | { fault: 'ticket' }
  /** A network blip or 5xx: `tracker_unreachable` already covers an outage that lasts. */
  | { fault: 'transient' };

export interface FailureWhere { route?: string; repo?: string; role?: string }

const DISK = /ENOSPC|EDQUOT|no space left on device|disk quota exceeded/i;

/** A shell saying it has no such command, or Node failing to spawn one. Not a missing file a test opened. */
const MISSING_TOOL = [
  /(?:^|\n)(?:\/bin\/)?(?:ba|z|da)?sh: (?:line \d+: |\d+: )?([\w.+-]+): (?:command )?not found/,
  /(?:^|\n)(?:zsh|env): (?:command not found: )?([\w.+-]+)(?:: No such file or directory)?$/m,
  /\bspawn(?:Sync)? (\S+) ENOENT/,
];

/** git's own wording for a credential that was refused or never offered. */
const GIT_CREDENTIALS = /Permission denied \(publickey|could not read (?:Username|Password) for|terminal prompts disabled|fatal: Authentication failed for|remote: Permission to \S+ denied/i;

/** Error classes that only ever describe how this ship is set up. */
const CONFIGURATION_ERRORS = new Set([
  'ConfigError', 'RepoConfigError', 'NewerContractError', 'SandboxPolicyError', 'ForgeError', 'SkillSyncError',
]);

/** By constructor name, so this module imports none of the modules that throw them. */
function isConfigurationError(error: unknown): boolean {
  for (let p = error as object | null; p; p = Object.getPrototypeOf(p) as object | null) {
    const name = (p as { constructor?: { name?: string } }).constructor?.name ?? '';
    // `AgentError` itself is only thrown for a brief that cannot be assembled; its subclasses are other things.
    if (CONFIGURATION_ERRORS.has(name)) return true;
  }
  return (error as { constructor?: { name?: string } } | null)?.constructor?.name === 'AgentError';
}

/**
 * The part of a hook's output the machine could have said. A test runner's report
 * lines, indented dumps and diffs, and quoted strings are the ticket's own code
 * talking about a fault, not the fault.
 */
function machineLines(output: string): string[] {
  return output.split('\n').filter((line) => {
    if (/^(?: {2,}|\t|\s*(?:not ok\b|ok \d|#|✓|✔|✗|✖|●|×|[-+] |AssertionError\b|expected\b|actual\b))/i.test(line)) return false;
    const at = [DISK, GIT_CREDENTIALS].map((p) => p.exec(line)?.index).find((i) => i !== undefined);
    return at === undefined || !/(?:^|[\s([{=:])["'`]/.test(line.slice(0, at));
  });
}

export function classifyFailure(source: FailureSource, failure: unknown, where: FailureWhere = {}): Fault {
  const raw = failure instanceof Error ? failure.message : String(failure);
  const text = source === 'hook' ? machineLines(raw).join('\n') : raw;
  const ship = (cause: FaultCause, remedy: Omit<Remedy, keyof FailureWhere>): Fault =>
    ({ fault: 'ship', cause, remedy: { ...where, ...remedy } });

  if (DISK.test(text)) return ship('disk', { action: 'none', detail: 'free disk space on this machine' });
  for (const pattern of MISSING_TOOL) {
    const tool = pattern.exec(text)?.[1];
    if (tool) return ship('tools', { action: 'locate_tool', tool });
  }
  if (GIT_CREDENTIALS.test(text)) {
    return ship('credentials', { action: 'none', detail: 'check the git credentials this machine uses for the repository' });
  }
  // A hook's output is the ticket's code talking: an app test printing 401 or ECONNREFUSED is not the ship.
  if (source === 'hook') return { fault: 'ticket' };

  const status = (failure as { status?: unknown } | null)?.status;
  if (status === 401) return ship('tracker_access', { action: 'sign_in' });
  if (status === 403) return ship('tracker_access', { action: 'needs_admin', detail: "give this ship's key the access it was refused" });
  if (isTransientError(failure)) return { fault: 'transient' };
  if (isConfigurationError(failure)) return ship('configuration', { action: 'none' });
  if (source === 'run') return { fault: 'ticket' };
  return ship('unknown', { action: 'none' });
}

/** `git push origin main: ` as a `GitError` opens, before what git said. */
const GIT_INVOCATION = /\bgit (?:-c \S+ )*(?:add|branch|checkout|clone|commit|config|fetch|log|ls-remote|merge|merge-base|pull|push|rebase|remote|reset|rev-list|rev-parse|show|status|switch|tag|worktree)(?: \S+)*?: /g;

/** Error text fit for an item: one line, no command to run, no credential in a URL. */
export function conditionText(failure: unknown, max = 300): string {
  const text = failure instanceof Error ? failure.message : String(failure);
  // git's own `hint:` lines are all advice on what to type.
  const said = text.split('\n').filter((l) => !/^\s*hint:/.test(l)).join(' ');
  const flat = stripCommandHint(said.replace(/\s+/g, ' ').trim())
    .replace(GIT_INVOCATION, '')
    .replace(/`crew\b[^`]*`/g, 'crew')
    .replace(/(\/\/)[^/\s@]+@/g, '$1');
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export const runFailedKey = (route: string, role: string): string => `run_failed:${route}:${role}`;

export function runFailedItem(route: string, role: string, failure: unknown, remedy: Remedy, nowIso = new Date().toISOString()): ShipAttentionItem {
  return {
    kind: 'run_failed', key: runFailedKey(route, role), since: nowIso, remedy, blocks: seatBlocks(route, role),
    message: `${route}: the ${role} seat's run failed because of this ship: ${conditionText(failure)}. Clears once a ${role} run gets through`,
  };
}

export const releaseStoppedKey = (scope: string): string => `release_stopped:${scope}`;

export function releaseStoppedItem(
  route: string, repo: string, why: unknown, remedy: Remedy = { action: 'none', route, repo }, nowIso = new Date().toISOString(),
): ShipAttentionItem {
  return {
    kind: 'release_stopped', key: releaseStoppedKey(`${route}/${repo}`), since: nowIso, route, repo, remedy,
    blocks: { scope: 'release', route, repo },
    message: `${route}: releases for ${repo} are stopped: ${conditionText(why)}`,
  };
}

export const releaseSetupFailingKey = (scope: string): string => `release_setup_failing:${scope}`;

/**
 * CREW-4447: the setup hook has failed `count` releases running on this ship. Apart from
 * `release_stopped` because nothing verified does not end it: only a setup that passes does.
 */
export function releaseSetupFailingItem(
  route: string, repo: string, count: number, tail: string, nowIso = new Date().toISOString(),
): ShipAttentionItem {
  const said = tail.split('\n').filter((l) => l.trim()).slice(-3).join(' / ');
  return {
    kind: 'release_setup_failing', key: releaseSetupFailingKey(`${route}/${repo}`), since: nowIso, route, repo, count,
    remedy: { action: 'none', route, repo, detail: 'fix what the setup hook reports on this machine; releasing resumes by itself' },
    blocks: { scope: 'release', route, repo },
    message: `${route}: the setup hook for ${repo} has failed ${count} times running on this ship, which is standing down from its release lock: ${conditionText(said)}`,
  };
}

/** The parts of a release outcome that say whether the ship stopped it. */
export interface ReleaseStopInput {
  stopped?: string;
  /** Set by the release run where the stop is the ship's by construction. */
  shipStop?: string;
  /** The key of the attention item behind the stop, when the run knows it. */
  causedBy?: string;
  hookFailure?: { hook: string; tail: string };
  /** Hooks that raised their own `hook_missing` item in this run, which already says the release is stopped. */
  missingHooks?: string[];
}

/** Stops that say nothing either way, so an open item stays as it is. */
const UNDECIDED = new Set([
  'previous deploy failed on this commit', 'release lock lost', 'base branch moved during release', 'pipeline run in flight',
]);

/** What a finished release run means for the repository's `release_stopped` item. */
export function releaseStopVerdict(
  o: ReleaseStopInput, where: { route: string; repo: string },
): { raise: ShipAttentionItem } | 'clear' | 'keep' {
  if (o.shipStop) {
    // An unsafe base carries its way out after the condition: that goes in the remedy, not the message.
    const { message, hint } = splitUnsafeBase(o.shipStop);
    const f = classifyFailure('release', message, where);
    const remedy: Remedy = f.fault === 'ship' ? f.remedy : { action: 'none', ...where };
    const item = releaseStoppedItem(where.route, where.repo, message, hint ? { ...remedy, detail: hint } : remedy);
    return { raise: o.causedBy ? { ...item, causedBy: o.causedBy } : item };
  }
  if (o.hookFailure && !o.missingHooks?.includes(o.hookFailure.hook)) {
    const f = classifyFailure('hook', o.hookFailure.tail, where);
    if (f.fault === 'ship') {
      const line = machineLines(o.hookFailure.tail).reverse().find((l) => DISK.test(l) || GIT_CREDENTIALS.test(l) || MISSING_TOOL.some((p) => p.test(l)));
      return { raise: releaseStoppedItem(where.route, where.repo, `the ${o.hookFailure.hook} hook cannot run on this ship: ${line ?? f.cause}`, f.remedy) };
    }
  }
  if (o.stopped && UNDECIDED.has(o.stopped)) return 'keep';
  return 'clear';
}

export const checkoutFailedKey = (route: string, repo: string): string => `checkout_failed:${route}/${repo}`;

export function checkoutFailedItem(route: string, repo: string, failure: unknown, nowIso = new Date().toISOString()): ShipAttentionItem {
  const f = classifyFailure('pass', failure, { route, repo });
  return {
    kind: 'checkout_failed', key: checkoutFailedKey(route, repo), since: nowIso, route, repo,
    remedy: f.fault === 'ship' ? f.remedy : { action: 'none', route, repo },
    blocks: { scope: 'route', route, repo },
    message: `${route}: ${repo} cannot be checked out, so its tickets are not worked: ${conditionText(failure)}`,
  };
}

export const routeStoppedKey = (route: string): string => `route_stopped:${route}`;

export function routeStoppedItem(route: string, why: unknown, remedy: Remedy = { action: 'none', route }, nowIso = new Date().toISOString()): ShipAttentionItem {
  return {
    kind: 'route_stopped', key: routeStoppedKey(route), since: nowIso, route, remedy, blocks: { scope: 'route', route },
    message: `${route}: no ticket is being picked up: ${conditionText(why)}`,
  };
}

/**
 * A route's cycle failed or got through: raise or clear its `route_stopped`
 * item. A transient failure changes nothing (the outage item covers it).
 */
export function routeStopFor(route: string, failure: unknown): ShipAttentionItem | null {
  const f = classifyFailure('pass', failure, { route });
  return f.fault === 'ship' ? routeStoppedItem(route, failure, f.remedy) : null;
}

export const unplaceableKey = (route: string): string => `tickets_unplaceable:${route}`;

export interface UnplaceableTickets { noRepo: string[]; unknownRepo: string[]; notServed: string[] }

/** One item per route naming the verified tickets no release here can take; null when there are none. */
export function unplaceableItem(route: string, t: UnplaceableTickets, nowIso = new Date().toISOString()): ShipAttentionItem | null {
  const parts: string[] = [];
  const details: string[] = [];
  if (t.noRepo.length) {
    parts.push(`${t.noRepo.length} with no repository (${t.noRepo.join(', ')})`);
    details.push('set the Repo field on the tickets that have none');
  }
  if (t.unknownRepo.length) {
    parts.push(`${t.unknownRepo.length} naming a repository this ship does not know (${t.unknownRepo.join(', ')})`);
    details.push('the Repo field names a Repos row this ship has not read');
  }
  if (t.notServed.length) {
    parts.push(`${t.notServed.length} in a repository this ship does not serve (${t.notServed.join(', ')})`);
    details.push('another ship releases the repositories this one does not serve');
  }
  if (!parts.length) return null;
  const tickets = [...t.noRepo, ...t.unknownRepo, ...t.notServed];
  const count = tickets.length;
  // Only a missing Repo field is certainly ticket data: an unknown or unserved repository may be this ship's to fix.
  const ticketDataOnly = t.noRepo.length === count;
  return {
    kind: 'tickets_unplaceable', key: unplaceableKey(route), since: nowIso, route, count, tickets,
    ...(ticketDataOnly ? { about: 'board' as const } : {}),
    remedy: { action: 'none', route, detail: details.join('; ') },
    message: `${route}: ${count} verified ticket(s) cannot be released from this ship: ${parts.join('; ')}`,
  };
}
