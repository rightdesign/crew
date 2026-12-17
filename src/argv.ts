/**
 * Flags that consume the next argv entry as their value. Every other `--flag`
 * is boolean and must NOT swallow what follows it: `crew agents sync --force
 * paradium/issues` has to read `paradium/issues` as the route (CREW-1539).
 * Keep in step with the `value('<name>')` reads in cli.ts.
 */
export const VALUE_FLAGS: ReadonlySet<string> = new Set([
  'state-dir',
  'agent-bin', 'area', 'base-url', 'choose', 'clear', 'dir', 'extra-path', 'forge-host', 'harness', 'hook', 'host', 'key', 'level', 'limit', 'machine-id', 'max-roles', 'mcp',
  'member', 'name', 'project', 'repo', 'role', 'route', 'recipes', 'ship-name', 'ship-kind', 'instance-class', 'relay-host', 'relay-http-port', 'max-concurrent-agents', 'url', 'tail', 'ticket', 'toolchain', 'workspace',
  'workspace-id', 'write', 'token', 'source', 'var', 'path', 'prefix', 'work-mode', 'service', 'topic', 'assignee', 'requested-by', 'issue', 'shell', 'resume', 'question', 'answer', 'to',
]);

/** argv minus every `--flag` and the value of each value-taking flag. */
export function positionalArgs(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a.startsWith('--')) {
      // `--flag=value` carries its own value; otherwise a value flag takes the next entry.
      if (!a.includes('=') && VALUE_FLAGS.has(a.slice(2))) i++;
      continue;
    }
    out.push(a);
  }
  return out;
}

/** The project a route reference that names only a workspace stands for (CREW-4930). */
const DEFAULT_PROJECT = 'issues';

/** A route name with its project: `paradium` is `paradium/issues`, a name with a `/` is itself. */
export function fullRouteName(name: string): string {
  return !name || name.includes('/') ? name : `${name}/${DEFAULT_PROJECT}`;
}

/**
 * The configured route a person's reference means (CREW-4930). An exact match
 * wins; otherwise a reference with no `/` (`paradium`, `paradium:pauldb`) means
 * `<reference>/issues`. A reference matching neither comes back unchanged, so
 * the caller's "no route" message quotes what was typed. Every command that
 * takes a route argument goes through this. A `route:` in crew.yaml gets the
 * same default from `fullRouteName`, so `routeNames` are always full.
 */
export function canonicalRouteName(ref: string, routeNames: readonly string[]): string {
  if (routeNames.includes(ref)) return ref;
  const full = fullRouteName(ref);
  return routeNames.includes(full) ? full : ref;
}

const namesRoute = (ref: string, routeNames: readonly string[]): boolean =>
  routeNames.includes(canonicalRouteName(ref, routeNames));

const WORKTREE_ROLES = ['dev', 'design', 'qa'];

const isTicketArg = (s: string | undefined): boolean => !!s && /^(?:[A-Za-z]+-)?\d+$/.test(s.trim());

/**
 * `crew worktree [route] NNN (CREW-1551): the route is optional, so a lone
 * ticket number at positional[1] must never be looked up as a route name —
 * that was `no route "1534" (have: ...)` on every `crew worktree 1534`.
 * `route` is the explicit route when one was typed (a first argument that is
 * not a ticket number, or that is the name of a route), `ticket` the raw
 * ticket argument. When `route` is undefined the caller resolves it from the
 * ticket's own repo.
 */
export function splitWorktreeArgs(
  positional: readonly string[],
  routeNames: readonly string[],
): { route?: string; ticket?: string } {
  // A trailing lane word (`crew worktree NNN qa`) is the role, not a route or
  // ticket; the caller reads it separately from positional.
  const args = positional.slice(1);
  if (args.length > 1 && WORKTREE_ROLES.includes(args[args.length - 1] ?? '')) args.pop();
  const [a, b] = [args[0], args[1]];
  if (b !== undefined) return { route: a, ticket: b };
  if (a !== undefined && isTicketArg(a) && !namesRoute(a, routeNames)) return { ticket: a };
  return { route: a, ticket: undefined };
}

/**
 * Which route serves `crew worktree NNN` when none was named (CREW-1551).
 * Pure so the multi-route lookup is testable without a tracker: `candidates`
 * is each route looked on, with the ticket's repo id when that route's board
 * has the ticket (`hit`) and the repo ids its checkouts serve. A route wins
 * when it has the ticket and serves its repo; with a single candidate the hit
 * wins regardless (the route's own default repo is the fallback).
 */
export function pickWorktreeRoute(
  tried: string,
  candidates: readonly { route: string; hit?: { repoId: string | null }; servedRepoIds: readonly string[] }[],
): { route: string } | { error: string } {
  for (const c of candidates) {
    if (c.hit && (candidates.length === 1 || c.servedRepoIds.includes(c.hit.repoId ?? ''))) return { route: c.route };
  }
  const looked = candidates.map((c) => c.route).join(', ');
  const found = candidates.filter((c) => c.hit).map((c) => `${c.route} (repo ${c.hit?.repoId ?? 'none'})`);
  return {
    error: `no open ticket matching ${tried} served by this ship — looked on ${looked}` +
      (found.length ? `; found it only on ${found.join(', ')}, which has no checkout for its repo` : ''),
  };
}

/**
 * The route typed on `crew footprint|ask|unassign|drop [route] NNN` (CREW-4270,
 * CREW-4381): the first positional, unless it is a ticket number. The briefs,
 * the lane skills and the commands' own usage hints print these without a
 * route, so a ticket number there must never be looked up as a route name.
 */
export function ticketCommandRoute(positional: readonly string[], routeNames: readonly string[]): string | undefined {
  const a = positional[1];
  return a !== undefined && isTicketArg(a) && !namesRoute(a, routeNames) ? undefined : a;
}

/**
 * Which route `crew footprint|ask|unassign|drop NNN` acts on when none was
 * named on a multi-route ship (CREW-4270). Unlike `pickWorktreeRoute` it needs
 * no checkout, and it never takes the first of two matches: ticket numbers are
 * per board, and these commands write to (or remove from) the one they pick.
 * `scope` is empty when the hits include closed tickets (`drop`).
 */
export function pickTicketRoute(
  arg: string,
  candidates: readonly { route: string; hit?: { repoId: string | null }; servedRepoIds: readonly string[] }[],
  tried: string = arg,
  scope: 'open ' | '' = 'open ',
): { route: string } | { error: string } {
  const hits = candidates.filter((c) => c.hit);
  const served = hits.filter((c) => c.servedRepoIds.includes(c.hit?.repoId ?? ''));
  const best = served.length ? served : hits;
  const names = (list: typeof candidates) => list.map((c) => c.route).join(', ');
  const [only] = best;
  if (only && best.length === 1) return { route: only.route };
  if (!only) return { error: `no ${scope}ticket matching ${tried} on any enabled route — looked on ${names(candidates)}` };
  return { error: `${arg} is ${scope}on more than one route (${names(best)}) — name one before the ticket number` };
}

/**
 * `crew connect`'s positional: `<workspace>[/<project>]`, split on the first
 * `/`. The workspace part may itself contain a colon — a secondary workspace
 * is addressed as `<primary>:<slug>` (EPIC-051) — and is passed through
 * verbatim; only `/` separates the project.
 */
export function splitConnectArg(arg: string | undefined): [string | undefined, string | undefined] {
  if (!arg?.includes('/')) return [arg, undefined];
  const i = arg.indexOf('/');
  return [arg.slice(0, i), arg.slice(i + 1)];
}

/**
 * `crew --version` / `crew version` (CREW-2404): the version request, or null
 * for any other argv. Only the first argument counts, and only `--json` may
 * follow, so every other unknown flag still falls through to usage (exit 2).
 */
export function versionRequest(argv: readonly string[]): { json: boolean } | null {
  if (argv[0] !== '--version' && argv[0] !== 'version') return null;
  const rest = argv.slice(1);
  if (rest.some((a) => a !== '--json')) return null;
  return { json: rest.length > 0 };
}

/**
 * `crew --help` / `-h` / `help` (CREW-2410): a requested usage, which succeeds.
 * Only the first argument counts here; `crew poll --help` is `commandHelpRequest` (CREW-3446).
 */
export function helpRequest(argv: readonly string[]): boolean {
  return argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help';
}

/**
 * `crew <command> --help` / `-h` (CREW-3446): a help flag anywhere after the
 * command asks for usage instead of running the command. A value-taking flag's
 * value is skipped, so `--name --help` is still a name. Anything after a literal `--` is not a help request.
 */
export function commandHelpRequest(argv: readonly string[]): boolean {
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === '--') return false;
    if (a === '--help' || a === '-h') return true;
    if (a.startsWith('--') && !a.includes('=') && VALUE_FLAGS.has(a.slice(2))) i++;
  }
  return false;
}
