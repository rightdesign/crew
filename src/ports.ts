/**
 * Ports and the processes holding them.
 *
 * Every worktree derives its own ports from its ticket number, so parallel
 * checkouts never race each other or the operator's own dev stack. The
 * consequence is that a removed worktree can leave a server running on a port
 * nothing will ever reclaim — which is what `reap` is for.
 *
 * Ported from reap_orphan_ports / drop_worktree / the `ports` subcommand in
 * bin/crew. `lsof` is preferred and `ss` is the fallback, because lsof is not
 * installed by default on a minimal Linux.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

export interface Listener { pid: number; port: number }

const run = (cmd: string, args: string[]): string => {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return '';
  }
};

/** Everything listening on TCP, as {pid, port}. */
export function listeners(): Listener[] {
  const out: Listener[] = [];
  const seen = new Set<string>();
  const add = (pid: number, port: number) => {
    const key = `${pid}:${port}`;
    if (!Number.isFinite(pid) || !Number.isFinite(port) || seen.has(key)) return;
    seen.add(key);
    out.push({ pid, port });
  };

  const lsof = run('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN']);
  if (lsof) {
    for (const line of lsof.split('\n').slice(1)) {
      const cols = line.split(/\s+/);
      const addr = cols[8];
      if (!addr) continue;
      add(Number(cols[1]), Number(addr.slice(addr.lastIndexOf(':') + 1)));
    }
    return out;
  }
  // Linux without lsof: ss reports users:(("node",pid=123,fd=20)).
  const ss = run('ss', ['-ltnpH']);
  for (const line of ss.split('\n')) {
    const local = line.trim().split(/\s+/)[3];
    const pid = /pid=(\d+)/.exec(line)?.[1];
    if (!local || !pid) continue;
    add(Number(pid), Number(local.slice(local.lastIndexOf(':') + 1)));
  }
  return out;
}

export const pidsOnPort = (port: number): number[] =>
  listeners().filter((l) => l.port === port).map((l) => l.pid);

export interface PortScheme {
  backendBase: number;
  frontendBase: number;
  /** A periscope's proxy (CREW-2880): the third band beside the backend and frontend ones. */
  proxyBase?: number;
  /** A worktree's crew-managed symbol service (CREW-2914): the fourth band. */
  intelBase?: number;
  /** Where symbol services listened before CREW-4515: recognized so they can still be stopped. */
  oldIntelBase?: number;
  /** Ports at or above base+span belong to something else. */
  span: number;
}

/**
 * The bands are 10000 apart and a ticket's ports are `base + number`, so each
 * covers tickets up to 9999 (CREW-4515). Past that they overlap. The symbol
 * service sits below the others because 60000 + number leaves the port range at
 * ticket 5536 (10000, not 20000: passenger containers use 28765 and up).
 */
export const DEFAULT_PORTS: PortScheme = {
  backendBase: 30000, frontendBase: 40000, proxyBase: 50000, intelBase: 10000, oldIntelBase: 60000, span: 10000,
};

/** The bands a scheme declares, each with what listens in it. */
const bands = (s: PortScheme): { base: number; role: string }[] =>
  ([[s.backendBase, 'backend'], [s.frontendBase, 'frontend'], [s.proxyBase, 'proxy'], [s.intelBase, 'intel'], [s.oldIntelBase, 'intel']] as const)
    .flatMap(([base, role]) => (base === undefined ? [] : [{ base, role }]));

/** Which ticket a port belongs to, or null if it is nothing of ours. */
export function ticketForPort(port: number, s: PortScheme = DEFAULT_PORTS): { n: number; role: string } | null {
  for (const { base, role } of bands(s)) {
    if (port >= base && port < base + s.span) return { n: port - base, role };
  }
  return null;
}

/**
 * Should `crew ports` print this listener? From 49152 up the OS hands ports to
 * any program, and a band covers thousands of them, so there a port with neither
 * a worktree nor an orphan says nothing about a ticket.
 */
export const worthListing = (port: number, live: boolean, orphaned: boolean): boolean => live || orphaned || port < 49152;

/** The port a ticket's crew-managed symbol service listens on. */
export const intelPortFor = (n: number, s: PortScheme = DEFAULT_PORTS): number => (s.intelBase ?? DEFAULT_PORTS.intelBase!) + n;

/** The port a ticket's periscope proxy listens on. */
export const proxyPortFor = (n: number, s: PortScheme = DEFAULT_PORTS): number => (s.proxyBase ?? DEFAULT_PORTS.proxyBase!) + n;

/**
 * Does a worktree for this ticket still exist?
 *
 * Tests for the `.git` FILE, not merely the directory. A removed worktree
 * whose leaked server rebuilt `dist/` leaves a directory behind that is no
 * longer a worktree at all — and matching on the directory let that skeleton
 * shield the very process that recreated it from being reaped.
 */
export function worktreeExists(parent: string, prefix: string, n: number): boolean {
  for (const name of [`${prefix}${n}`, `${prefix}${String(n).padStart(3, '0')}`]) {
    if (existsSync(join(parent, name, '.git'))) return true;
  }
  // CREW-4159: a default-named worktree is `<checkout>-<branch>`, so no prefix
  // names it. Match by ticket number, as the worktree sweep does: any sibling
  // ending `-<n>` (or zero padded) that is a worktree. Two projects sharing a
  // number can only make this answer "alive" wrongly, which spares a process.
  const tail = new RegExp(`-0*${n}$`);
  let names: string[] = [];
  try { names = readdirSync(parent); } catch { return false; }
  return names.some((name) => tail.test(name) && existsSync(join(parent, name, '.git')));
}

/**
 * The same question across every repository a route serves.
 *
 * A route spans several repos (ISSUE-331) and each names its worktrees
 * after itself (ISSUE-350), so asking one directory whether ISSUE-346's
 * worktree exists answers "no" for a ticket whose worktree is alive next
 * door — and `reap` acts on that answer by killing processes.
 */
export interface WorktreeLocation {
  parent: string;
  prefix: string;
  /** The checkout's directory name, which starts a default-named `<checkout>-<branch>` worktree. */
  checkout?: string;
}

export const worktreeExistsIn = (where: WorktreeLocation[], n: number): boolean =>
  where.some((w) => worktreeExists(w.parent, w.prefix, n));

export interface Orphan extends Listener { n: number; role: string }

export function findOrphans(parent: string, prefix: string, s: PortScheme = DEFAULT_PORTS): Orphan[] {
  return findOrphansIn([{ parent, prefix }], s);
}

/**
 * Orphans across every repository — see `worktreeExistsIn`. A port with no
 * worktree is not enough (CREW-4432): `base + n` can fall in the OS's ephemeral
 * range, and `reap` kills what this returns. The process must also point into a
 * directory named like one of these repositories' worktrees for that number.
 */
export function findOrphansIn(where: WorktreeLocation[], s: PortScheme = DEFAULT_PORTS): Orphan[] {
  const orphans: Orphan[] = [];
  for (const l of listeners()) {
    const t = ticketForPort(l.port, s);
    if (!t) continue;
    if (worktreeExistsIn(where, t.n)) continue;
    if (l.pid === process.pid || !tiedToRemovedWorktree(l.pid, where, t.n)) continue;
    orphans.push({ ...l, ...t });
  }
  return orphans;
}

/** SIGTERM, a moment to unwind, then SIGKILL. */
export async function killGently(pids: number[], graceMs = 2000): Promise<void> {
  for (const pid of pids) { try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ } }
  if (pids.length === 0) return;
  await new Promise((r) => setTimeout(r, graceMs));
  for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
}

/** A process's working directory, or '' when it cannot be read. */
function cwdOf(pid: number): string {
  try { return readlinkSync(`/proc/${pid}/cwd`); } catch { /* no /proc, as on macOS */ }
  return /^n(.*)$/m.exec(run('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn']))?.[1] ?? '';
}

/** A process's full command line, or '' when it cannot be read. */
export const commandOf = (pid: number): string => run('ps', ['-ww', '-p', String(pid), '-o', 'command=']).trim();

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Is this process running in, or naming, a directory that was a worktree for
 * ticket `n`? The directory itself is usually gone, so this goes by name:
 * `<prefix><n>` or `<checkout>-…-<n>`, beside the checkout. A deleted working
 * directory is still reported by its old path (Linux appends ` (deleted)`).
 */
function tiedToRemovedWorktree(pid: number, where: WorktreeLocation[], n: number): boolean {
  const seen = [cwdOf(pid), commandOf(pid)];
  return where.some((w) => {
    const names = [escapeRegExp(w.prefix)];
    if (w.checkout) names.push(`${escapeRegExp(w.checkout)}-(?:[^/\\s]*-)?`);
    let real = w.parent;
    try { real = realpathSync(w.parent); } catch { /* keep the given path */ }
    return [w.parent, real].some((parent) => {
      const dir = new RegExp(`(?:^|[\\s=])${escapeRegExp(parent)}/(?:${names.join('|')})0*${n}(?=[/\\s]|$)`);
      return seen.some((text) => dir.test(text));
    });
  });
}

/**
 * Can this process be tied to the worktree: running in it, or naming it on its
 * command line? The path must end there or continue with `/`, so `proj-44`
 * does not claim `proj-440`'s processes. Unreadable answers "no", which spares
 * the process.
 */
function tiedToWorktree(pid: number, path: string): boolean {
  let real = path;
  try { real = realpathSync(path); } catch { /* already removed */ }
  const cwd = cwdOf(pid);
  if (cwd === real || cwd.startsWith(`${real}/`)) return true;
  const command = commandOf(pid);
  return [path, real].some((p) => new RegExp(`${escapeRegExp(p)}(?=[/\\s]|$)`).test(command));
}

/**
 * Processes with a foot in a worktree: anything naming a path inside it, plus
 * whatever holds one of its ports AND is tied to it. The port alone proves
 * nothing (CREW-4424): `base + n` can fall in the OS's ephemeral range, where
 * unrelated programs are handed ports, and callers kill what this returns.
 */
export function pidsInWorktree(path: string, n: number, s: PortScheme = DEFAULT_PORTS): number[] {
  const pids = new Set<number>();
  const ports = new Set(bands(s).map((b) => b.base + n));
  for (const l of listeners()) {
    if (ports.has(l.port) && l.pid !== process.pid && tiedToWorktree(l.pid, path)) pids.add(l.pid);
  }
  const matched = run('pgrep', ['-f', `${path}/`]);
  for (const line of matched.split('\n')) {
    const pid = Number(line.trim());
    if (Number.isFinite(pid) && pid > 0 && pid !== process.pid) pids.add(pid);
  }
  return [...pids];
}
