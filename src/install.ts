/**
 * `crew install` / `crew uninstall` — writing and loading the platform's own
 * scheduler unit, instead of the hand-edited plist this used to require.
 *
 * Every mistake below was hit for real, running this project's own board:
 *
 *   - A relative interpreter (`node`, or `#!/usr/bin/env node`) fails on
 *     every fire, silently, because a scheduler hands a job a minimal PATH.
 *     `process.execPath` is already absolute; nothing to detect.
 *   - Pointing the scheduler's own stdout/stderr at the SAME file the crew's
 *     own emitter writes doubles every line. They must be different files.
 *   - No working directory means a relative config or state path resolves
 *     against `/`.
 *   - A hook still needs its own PATH (a package manager, a language
 *     runtime) — `ship.extraPath` exists for exactly this and was unused
 *     until this file.
 *   - Loading a periodic unit must not also start it: RunAtLoad / OnBootSec=0
 *     turns "installed" into "running right now", which is not what an
 *     operator asked for. This still holds for `release`/`passengers`, which
 *     stay periodic. `run` is the deliberate exception (ISSUE-763): it is a
 *     genuine persistent service now, not a timer, so "installed" IS meant
 *     to mean "running" — see `planLaunchd`/`planSystemd`'s own comments.
 *
 * One mechanism per host, chosen from `hostPlatform()` — Windows is not
 * handled yet (see the ticket; Task Scheduler is "eventually"). Linux always
 * prefers systemd **user** units (no root) and falls back to crontab only
 * when `systemctl` itself is unusable on this host — a caller-supplied
 * `hasSystemd` boolean, not a guess made in here, so the pure planning stays
 * testable without touching the real machine.
 *
 * `plan*` is pure — it only computes paths, unit text and the argv this host
 * would run. `apply*` is the only place that touches disk or spawns a
 * process, and is skipped entirely under `--dry-run`.
 */

import { dirname, join, extname } from 'node:path';
import { homedir, userInfo } from 'node:os';
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, unlinkSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { findConfigFile, type Ship } from './config.ts';
import type { ShipPlatform } from './platform.ts';
import { isCompiledBinary } from './runtime-info.ts';

/**
 * The argv that launches crew: `node bin/crew` from a checkout, or just the
 * binary itself when this is a `bun build --compile` executable — there is
 * no separate script for a compiled binary's own `process.execPath` to run.
 */
export function crewInvocation(crewHome: string): string[] {
  if (isCompiledBinary(import.meta.url)) return [process.execPath];
  return [process.execPath, join(crewHome, 'bin', 'crew')];
}

/** How often the timer fires. Matches the plist this replaces (2 minutes). */
export const INTERVAL_SECONDS = 120;

/**
 * `run` (poll, select, one agent session), `release` (test, build, deploy)
 * and `passengers` (Host Passengers container/tunnel lifecycle sync) are
 * three SEPARATE scheduler units, each on its own timer — see the
 * release-lane comment on `case 'run'` in cli.ts. A release is minutes, not
 * seconds, and used to run inline at the end of `run`, so every board sat
 * idle behind whichever one's release was slow; `passengers` used to run
 * inline at the top of `run` for the same reason — a long agent turn could
 * block the next container/tunnel health check for as long as that turn
 * took, even though passenger health has nothing to do with which ticket a
 * cycle happens to work (ISSUE-677). `install` writes all three units by
 * default; `run`'s own gets `--no-release` appended, since the `release`
 * unit now owns that.
 */
export type InstallJob = 'run' | 'release' | 'passengers';

/**
 * A launchd label / systemd unit stem / cron marker unique to this checkout
 * AND job. Hashing the checkout's own real path — rather than a fixed
 * constant — is what keeps two checkouts (a real production install and a
 * ticket worktree testing this very file, say) from writing, loading or
 * unloading each other's scheduler unit; the job suffix does the same
 * between `run` and `release` on the SAME checkout, which would otherwise
 * hash identically and silently overwrite one another's unit file.
 * `crewHome`, not `process.cwd()`: the label must stay the same across
 * `install` and a later `uninstall` run from anywhere within the checkout.
 * `realpathSync` collapses symlinks so a checkout reached two different ways
 * still hashes to one label.
 */
export function labelFor(crewHome: string, job: InstallJob): string {
  const real = (() => {
    try {
      return realpathSync(crewHome);
    } catch {
      return crewHome;
    }
  })();
  const hash = createHash('sha1').update(real).digest('hex').slice(0, 8);
  const stem =
    job === 'release' ? 'com.tablation.crew-release' :
    job === 'passengers' ? 'com.tablation.crew-passengers' :
    'com.tablation.crew';
  return `${stem}.${hash}`;
}

function cronMarkerFor(label: string): string {
  return `# crew:${label} — managed by \`crew install\`, do not edit by hand`;
}

/**
 * The subcommand a unit actually runs, per job and mechanism.
 *
 * `release` and `passengers` are unchanged by ISSUE-763: they stay on their
 * own fixed timers, one-shot per fire. `run` becomes a persistent service
 * (`crew daemon`, the long-running loop from ISSUE-762) on launchd and
 * systemd, since both can supervise a real process. Plain cron cannot — a
 * crontab line only ever fires a fresh invocation and has no concept of "keep
 * this process alive" — so a `run` job on cron keeps the old one-shot
 * `crew run --no-release` invocation, deliberately not cut over. See
 * `planCron`'s own comment for the consequence of that.
 */
function subcommandFor(job: InstallJob, mechanism: InstallMechanism): string[] {
  if (job === 'release') return ['release', '--fleet'];
  if (job === 'passengers') return ['passengers'];
  if (mechanism === 'cron') return ['run', '--no-release'];
  return ['daemon'];
}

export type InstallMechanism = 'launchd' | 'systemd' | 'cron';

export interface InstallPlan {
  mechanism: InstallMechanism;
  /** Absolute path to the unit file(s) this plan writes. Empty for cron. */
  unitPaths: string[];
  /** path -> content, for whatever `unitPaths` names. */
  unitContent: Record<string, string>;
  /** The one line appended to the user's crontab. Only set for `cron`. */
  crontabLine: string | null;
  /**
   * argv to run, in order, BEFORE `loadCommands`, on a reinstall. Only
   * launchd needs this: `launchctl load` on an already-loaded job is a
   * documented no-op that keeps running the OLD in-memory definition even
   * after the plist on disk has changed, so a reinstall must unload first.
   * systemd's `daemon-reload` + `enable --now` and cron's plain crontab
   * overwrite both already pick up a changed unit on every install with no
   * separate unload step, so they leave this empty. Tolerated to fail (a
   * fresh install has nothing loaded yet) — see `applyInstall`.
   */
  preLoadCommands: string[][];
  /** argv to run, in order, once the unit files exist. */
  loadCommands: string[][];
  /** Where the crew's own emitter writes — from config, never invented here. */
  crewLog: string;
  /** Where the scheduler's own stdout/stderr goes — always a DIFFERENT file. */
  schedulerLog: string;
  /**
   * The crontab marker this plan's job/checkout owns, when `crontabLine` is
   * set. Carried on the plan (rather than recomputed by `apply*` from
   * `crewHome` alone) so `applyInstall`/`applyUninstall` never have to know
   * which job they were handed — `run` and `release` on the same checkout
   * need DIFFERENT markers, or one job's crontab entry would silently
   * replace the other's on every reinstall.
   */
  cronMarker: string | null;
  /**
   * `loginctl enable-linger <user>` for a systemd USER unit (CREW-2792): without
   * lingering the user manager, and the daemon with it, stops at logout. Run
   * after the load commands; a failure is reported but does not fail the install.
   */
  lingerCommand?: string[];
  /** Why lingering was not planned, or what to do by hand; printed when the command fails. */
  lingerHint?: string;
}

export interface UninstallPlan {
  mechanism: InstallMechanism | 'none';
  unitPaths: string[];
  crontabLine: string | null;
  unloadCommands: string[][];
  /**
   * launchd only: the job's label, removed with `launchctl remove` after the
   * unload attempt. `unload <file>` cannot drop a job whose plist is already
   * gone from disk, which is how a job outlives its own uninstall (CREW-1376).
   */
  removeLabel?: string;
}

/**
 * The scheduler's own log, derived from the crew's so the two never collide.
 * The `release` job gets its own suffix too — same reasoning as `labelFor`'s
 * job suffix: two units on one checkout must not share a file the way `run`
 * alone always has, or one job's crash-before-crew's-own-emitter-starts
 * output is unreadable interleaved with the other's.
 */
export function schedulerLogFor(crewLog: string, job: InstallJob): string {
  const ext = extname(crewLog);
  const stem = ext ? crewLog.slice(0, -ext.length) : crewLog;
  const suffix =
    job === 'release' ? 'release-scheduler' :
    job === 'passengers' ? 'passengers-scheduler' :
    'scheduler';
  return `${stem}.${suffix}${ext || '.log'}`;
}

/**
 * `PATH` a launched unit needs to find both node and whatever hooks use.
 * Exported so `crew doctor` checks the agent binary and git against the same
 * PATH the daemon actually gets, not the operator's interactive shell.
 */
export function pathFor(ship: Ship, hasDir: DirCheck = isDirectory): string {
  const parts = [dirname(process.execPath)];
  if (ship.extraPath) parts.push(ship.extraPath);
  parts.push(...SYSTEM_PATH_DIRS);
  return withHomebrewBin(parts.join(':'), hasDir);
}

const SYSTEM_PATH_DIRS = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];

/** Where Homebrew puts its tools on Apple silicon; no scheduler PATH has it by default. */
export const HOMEBREW_BIN = '/opt/homebrew/bin';

type DirCheck = (dir: string) => boolean;

function isDirectory(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * `searchPath` with Homebrew's directory ahead of the system directories (as in
 * a login shell), when that directory exists and the PATH does not name it
 * already (CREW-4376). Anything listed earlier, `ship.extraPath` included,
 * still wins.
 *
 * Applied to this process's own PATH at startup as well as in `pathFor`: a unit
 * carries the PATH it was written with, and hooks and agents inherit it from
 * the daemon, so an existing install gets the directory without `crew install`.
 */
export function withHomebrewBin(searchPath: string, hasDir: DirCheck = isDirectory): string {
  const parts = searchPath.split(':');
  if (parts.some((p) => p.replace(/\/+$/, '') === HOMEBREW_BIN) || !hasDir(HOMEBREW_BIN)) return searchPath;
  const system = parts.findIndex((p) => SYSTEM_PATH_DIRS.includes(p));
  parts.splice(system < 0 ? parts.length : system, 0, HOMEBREW_BIN);
  return parts.join(':');
}

/**
 * Where `bin` resolves to on `searchPath`, or undefined. A name with a slash
 * is checked as a path, as the OS does; a bare name is looked up in each
 * PATH directory in order. Only an existing, executable regular file counts.
 */
export function findOnPath(bin: string, searchPath: string): string | undefined {
  const candidates = bin.includes('/')
    ? [bin]
    : searchPath.split(':').filter(Boolean).map((dir) => join(dir, bin));
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Not here, or not executable — keep looking down the PATH.
    }
  }
  return undefined;
}

/**
 * Why Host Passengers cannot see `docker` under the scheduler (CREW-1375), or
 * undefined when it can. A Docker Desktop CLI in `/usr/local/bin` answers
 * `docker info` in the operator's shell but is absent from `pathFor(ship)`,
 * so the timer logs a bare "Docker is not available" while `crew install`'s
 * pull (run in the shell) succeeds. When the shell does find it, the message
 * names the directory `ship.extraPath` needs.
 */
/** Where Docker's CLI usually lives, for a unit that has no interactive PATH to consult. */
export const COMMON_DOCKER_DIRS = ['/usr/local/bin', '/opt/homebrew/bin', join(homedir(), '.docker', 'bin')].join(':');

export function dockerPathProblem(ship: Ship, shellPath: string = process.env.PATH ?? ''): string | undefined {
  const schedulerPath = pathFor(ship);
  if (findOnPath('docker', schedulerPath)) return undefined;
  const inShell = findOnPath('docker', shellPath);
  return inShell
    ? `\`docker\` is not on the scheduler PATH (${schedulerPath}) but is at ${inShell} in your shell; ` +
        `add ${dirname(inShell)} to ship.extraPath in crew.yaml and run \`crew install\``
    : `\`docker\` is not on the scheduler PATH (${schedulerPath}) or your shell PATH; install Docker, ` +
        'then add its directory to ship.extraPath in crew.yaml and run `crew install`';
}

/**
 * Who a systemd unit is for (CREW-2792). Run as root, `crew install` writes
 * SYSTEM units (`/etc/systemd/system`, `User=<user>`) because a root account
 * usually has no user manager to host a `--user` unit; run as anyone else it
 * writes user units and enables lingering so they outlive the login session.
 * `user` is the account the daemon runs as: `SUDO_USER` when root got here
 * through sudo, else the current account.
 */
export interface InstallContext {
  root: boolean;
  user: string;
}

/** The default for pure planning and tests: a non-root user unit. */
export const USER_INSTALL: InstallContext = { root: false, user: '' };

export function installContext(env: NodeJS.ProcessEnv = process.env): InstallContext {
  const root = typeof process.getuid === 'function' && process.getuid() === 0;
  const user = (root && env.SUDO_USER) || userInfo().username;
  return { root, user };
}

export const SYSTEM_UNIT_DIR = '/etc/systemd/system';

/** Where a label's system-scope unit would live; its presence means the unit was installed by root. */
export function systemUnitPathFor(label: string, suffix: 'service' | 'timer' = 'service'): string {
  return join(SYSTEM_UNIT_DIR, `${label}.${suffix}`);
}

const realOrSame = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

/**
 * The config a unit with no `CREW_CONFIG` ends up reading: a scheduler starts it
 * without the installing shell's `CREW_CONFIG` or `XDG_CONFIG_HOME`.
 */
function schedulerDefaultConfig(crewHome: string, home: string = homedir()): string {
  const usual = join(home, '.config', 'crew', 'crew.yaml');
  return existsSync(usual) ? usual : join(crewHome, 'crew.yaml');
}

/**
 * The `CREW_CONFIG` a unit must carry so it runs the config it was installed
 * with (CREW-4438), or null when that is the one it would read anyway, which
 * keeps an ordinary install's unit unchanged.
 */
export function configForUnit(crewHome: string): string | null {
  const current = findConfigFile(crewHome);
  return realOrSame(current) === realOrSame(schedulerDefaultConfig(crewHome)) ? null : current;
}

/** The variables a unit carries: `PATH` first, the config when it needs naming, then `ship.env` in file order. */
export function unitEnvironment(ship: Ship, config: string | null = null): Array<[string, string]> {
  const env = ship.env ?? {};
  const named: Array<[string, string]> = config && !env.CREW_CONFIG ? [['CREW_CONFIG', config]] : [];
  return [['PATH', pathFor(ship)], ...named, ...Object.entries(env)];
}

/** The `CREW_CONFIG` written into a plist, a `.service` file or a crontab line, as each planner below writes it. */
export function configInUnit(text: string): string | null {
  const plist = /<key>CREW_CONFIG<\/key>\s*<string>([\s\S]*?)<\/string>/.exec(text);
  if (plist) return xmlUnescape(plist[1]!);
  const systemd = /^Environment="CREW_CONFIG=(.*)"$/m.exec(text);
  if (systemd) return systemd[1]!.replace(/%%/g, '%').replace(/\\(["\\])/g, '$1');
  const cron = / CREW_CONFIG=('(?:[^']|'\\'')*'|\S+)/.exec(text);
  if (!cron) return null;
  const v = cron[1]!;
  return v.startsWith("'") ? v.slice(1, -1).replace(/'\\''/g, "'") : v;
}

/**
 * Whether any installed unit of this checkout runs a different config than the
 * one this command is using. The label hashes only the checkout path, so
 * without this a run under another `CREW_CONFIG` overwrites or removes the
 * ship's own jobs (CREW-4438).
 */
export function unitConfigMismatch(
  installed: string[], o: { crewHome: string; current: string; home?: string },
): { installed: string; current: string } | null {
  for (const text of installed) {
    const runs = configInUnit(text) ?? schedulerDefaultConfig(o.crewHome, o.home);
    if (realOrSame(runs) !== realOrSame(o.current)) return { installed: runs, current: o.current };
  }
  return null;
}

/**
 * Why this process must not load, unload or remove scheduler jobs: its HOME is
 * not the account's. launchd, `systemctl --user` and crontab are per account,
 * so from a throwaway HOME the real jobs look like ones whose files are gone,
 * and a job loaded from there runs with the real HOME and config (CREW-4438).
 * Root is exempt: its jobs are its own, and `sudo` may keep the caller's HOME.
 */
export function foreignHomeRefusal(
  o: { home: string; accountHome: string | null; root: boolean } = {
    home: homedir(), accountHome: accountHome(), root: process.getuid?.() === 0,
  },
): string | null {
  if (o.root || !o.accountHome || realOrSame(o.home) === realOrSame(o.accountHome)) return null;
  return (
    `HOME is ${o.home}, not this account's home (${o.accountHome}). Scheduler jobs belong to the account, not to HOME, ` +
    `so this could unload the jobs already installed and start one that reads ${o.accountHome}'s config. ` +
    `Nothing in the scheduler was changed; run it with HOME=${o.accountHome} to manage them.`
  );
}

/** The home in the account database, which ignores `HOME`. Null where the account has no entry (some containers). */
function accountHome(): string | null {
  try {
    return userInfo().homedir || null;
  } catch {
    return null;
  }
}

/** What is installed now for this checkout's three jobs: unit files, or its crontab lines. */
export function installedUnitTexts(plans: Array<Pick<InstallPlan, 'unitPaths' | 'cronMarker'>>): string[] {
  const crontab = plans.some((p) => p.cronMarker) ? readCrontab().split('\n') : [];
  return plans.flatMap((p) => {
    // Only the `.service` carries an environment; a `.timer` would read as "no CREW_CONFIG".
    const files = p.unitPaths.filter((f) => !f.endsWith('.timer') && existsSync(f)).map((f) => readFileSync(f, 'utf8'));
    const at = p.cronMarker ? crontab.indexOf(p.cronMarker) : -1;
    return at >= 0 && crontab[at + 1] ? [...files, crontab[at + 1]!] : files;
  });
}

/** `Environment=` lines for a systemd unit. `PATH` keeps the bare form; others are quoted so spaces survive. */
function systemdEnvLines(ship: Ship, config: string | null): string {
  return unitEnvironment(ship, config).map(([k, v]) => {
    if (k === 'PATH') return `Environment=PATH=${v}`;
    const escaped = `${k}=${v}`.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%');
    return `Environment="${escaped}"`;
  }).join('\n');
}

function shQuote(v: string): string {
  if (/^[A-Za-z0-9_/.:,@%+=-]+$/.test(v)) return v;
  return `'${v.replace(/'/g, `'\\''`)}'`;
}

function xmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function planLaunchd(ship: Ship, crewHome: string, job: InstallJob, config: string | null): InstallPlan {
  const label = labelFor(crewHome, job);
  const unitPath = join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
  const crewLog = ship.logFile;
  const schedulerLog = schedulerLogFor(crewLog, job);
  // `run` (ISSUE-763) is now a persistent service: KeepAlive restarts it
  // whenever it exits (crash or otherwise) instead of the timer re-firing a
  // fresh one-shot invocation, and RunAtLoad starts it the moment `crew
  // install` loads the plist — the whole point of "installed" for a
  // persistent service is "running". `release`/`passengers` keep the old
  // fixed-interval, load-but-don't-run-yet shape untouched.
  //
  // AbandonProcessGroup (CREW-1775): without it launchd kills every process in
  // the job's group whenever it relaunches the daemon, taking the in-flight
  // agent run down with it. Agents are spawned in their own group and the next
  // daemon reattaches to them, so the relaunch must leave them be.
  const persistent = job === 'run';
  const scheduleKeys = persistent
    ? `  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>AbandonProcessGroup</key>
  <true/>`
    : `  <key>StartInterval</key>
  <integer>${INTERVAL_SECONDS}</integer>
  <key>RunAtLoad</key>
  <false/>`;
  const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Written by \`crew install\` — re-run it rather than hand-editing this file. -->
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>ProgramArguments</key>
  <array>
    ${crewInvocation(crewHome).map((a) => `<string>${xmlEscape(a)}</string>`).join('\n    ')}
    ${subcommandFor(job, 'launchd').map((a) => `<string>${xmlEscape(a)}</string>`).join('\n    ')}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${unitEnvironment(ship, config).map(([k, v]) => `    <key>${xmlEscape(k)}</key>\n    <string>${xmlEscape(v)}</string>`).join('\n')}
  </dict>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(crewHome)}</string>
${scheduleKeys}
  <key>StandardOutPath</key>
  <string>${xmlEscape(schedulerLog)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(schedulerLog)}</string>
</dict>
</plist>
`;
  return {
    mechanism: 'launchd',
    unitPaths: [unitPath],
    unitContent: { [unitPath]: content },
    crontabLine: null,
    cronMarker: null,
    preLoadCommands: [['launchctl', 'unload', unitPath]],
    loadCommands: [['launchctl', 'load', unitPath]],
    crewLog,
    schedulerLog,
  };
}

function planSystemd(ship: Ship, crewHome: string, job: InstallJob, ctx: InstallContext, config: string | null): InstallPlan {
  const label = labelFor(crewHome, job);
  // Root installs SYSTEM units (CREW-2792); anyone else a user unit plus lingering.
  const unitDir = ctx.root ? SYSTEM_UNIT_DIR : join(homedir(), '.config', 'systemd', 'user');
  const ctl = ctx.root ? ['systemctl'] : ['systemctl', '--user'];
  const userLine = ctx.root && ctx.user && ctx.user !== 'root' ? `User=${ctx.user}\n` : '';
  const wantedBy = ctx.root ? 'multi-user.target' : 'default.target';
  const linger: Pick<InstallPlan, 'lingerCommand' | 'lingerHint'> = ctx.root || !ctx.user ? {} : {
    lingerCommand: ['loginctl', 'enable-linger', ctx.user],
    lingerHint: `the daemon will stop when ${ctx.user} logs out; run \`sudo loginctl enable-linger ${ctx.user}\` once, or run \`crew install\` as root for a system unit`,
  };
  const servicePath = join(unitDir, `${label}.service`);
  const crewLog = ship.logFile;
  const schedulerLog = schedulerLogFor(crewLog, job);
  const description =
    job === 'release' ? 'Tablation crew — release' :
    job === 'passengers' ? 'Tablation crew — Host Passengers sync' :
    'Tablation crew — persistent supervisor loop';

  // `run` (ISSUE-763) is a persistent service now: a plain `.service`, no
  // companion `.timer` — `Type=simple` (the default; the process is meant to
  // keep running, not exit) plus `Restart=always` is systemd's own
  // equivalent of launchd's KeepAlive. `always`, not `on-failure` (CREW-2943):
  // the daemon exits 0 on purpose for `crew reload` and a self-upgrade swap,
  // and only a restart-on-clean-exit relaunches it. A deliberate
  // `systemctl stop` is still honored. `enable --now` both starts it
  // immediately and re-starts it at every future login, matching "installed"
  // meaning "running" for a persistent service. `release`/`passengers` keep
  // the original oneshot service + timer pair, untouched.
  if (job === 'run') {
    const service = `# Written by \`crew install\` — re-run it rather than hand-editing this file.
[Unit]
Description=${description}

[Service]
Type=simple
${userLine}ExecStart=${[...crewInvocation(crewHome), ...subcommandFor(job, 'systemd')].join(' ')}
WorkingDirectory=${crewHome}
${systemdEnvLines(ship, config)}
StandardOutput=append:${schedulerLog}
StandardError=append:${schedulerLog}
Restart=always
RestartSec=5
# A restart stops only the daemon; agent runs it started live in
# their own process groups and the next daemon reattaches to them.
KillMode=process

[Install]
WantedBy=${wantedBy}
`;
    return {
      mechanism: 'systemd',
      unitPaths: [servicePath],
      unitContent: { [servicePath]: service },
      crontabLine: null,
      cronMarker: null,
      preLoadCommands: [],
      loadCommands: [
        [...ctl, 'daemon-reload'],
        [...ctl, 'enable', '--now', `${label}.service`],
      ],
      crewLog,
      schedulerLog,
      ...linger,
    };
  }

  const timerPath = join(unitDir, `${label}.timer`);
  const service = `# Written by \`crew install\` — re-run it rather than hand-editing this file.
[Unit]
Description=${description}

[Service]
Type=oneshot
${userLine}ExecStart=${[...crewInvocation(crewHome), ...subcommandFor(job, 'systemd')].join(' ')}
WorkingDirectory=${crewHome}
${systemdEnvLines(ship, config)}
StandardOutput=append:${schedulerLog}
StandardError=append:${schedulerLog}${job === 'passengers' ? `
# The sync spawns the relay tunnel (a detached ssh) and exits. The
# default KillMode=control-group would kill that ssh with the rest of this
# one-shot unit's cgroup, so no tunnel would ever survive to "connected".
KillMode=process` : ''}
`;

  // OnActiveSec (not OnBootSec) + no Persistent=true: the first fire is a
  // full interval after the timer is enabled, never at load. OnUnitActiveSec
  // repeats it every interval after that fire finishes.
  const timer = `# Written by \`crew install\` — re-run it rather than hand-editing this file.
[Unit]
Description=${description} — timer

[Timer]
OnActiveSec=${INTERVAL_SECONDS}
OnUnitActiveSec=${INTERVAL_SECONDS}
AccuracySec=5

[Install]
WantedBy=timers.target
`;

  return {
    mechanism: 'systemd',
    unitPaths: [servicePath, timerPath],
    unitContent: { [servicePath]: service, [timerPath]: timer },
    crontabLine: null,
    cronMarker: null,
    preLoadCommands: [],
    loadCommands: [
      [...ctl, 'daemon-reload'],
      [...ctl, 'enable', '--now', `${label}.timer`],
    ],
    crewLog,
    schedulerLog,
    ...linger,
  };
}

function planCron(ship: Ship, crewHome: string, job: InstallJob, config: string | null): InstallPlan {
  const label = labelFor(crewHome, job);
  const crewLog = ship.logFile;
  const schedulerLog = schedulerLogFor(crewLog, job);
  const minutes = Math.max(1, Math.round(INTERVAL_SECONDS / 60));
  const line =
    `*/${minutes} * * * * ` +
    `cd ${crewHome} && ${unitEnvironment(ship, config).map(([k, v]) => `${k}=${shQuote(v)}`).join(' ')} ${[...crewInvocation(crewHome), ...subcommandFor(job, 'cron')].join(' ')} >> ${schedulerLog} 2>&1`;
  return {
    mechanism: 'cron',
    unitPaths: [],
    unitContent: {},
    crontabLine: line,
    cronMarker: cronMarkerFor(label),
    preLoadCommands: [],
    loadCommands: [],
    crewLog,
    schedulerLog,
  };
}

/**
 * Which mechanism this host gets. `hasSystemd` is supplied by the caller
 * (a real check against this machine) rather than probed in here, so the
 * choice stays a pure function of its inputs. `job` defaults to `'run'` so
 * every existing caller (and every test written before the release lane
 * existed) keeps behaving exactly as it did.
 */
/**
 * Whether the installed `run` unit lets a daemon restart leave agent runs
 * alone (CREW-1775): `AbandonProcessGroup` for launchd, `KillMode=process` for
 * systemd. `null` when there is nothing to judge — no unit on disk, or cron,
 * which has no restart that kills a process group.
 */
export function unitAbandonsAgents(plan: InstallPlan, read: (path: string) => string | null): boolean | null {
  const path = plan.unitPaths[0];
  if (!path || (plan.mechanism !== 'launchd' && plan.mechanism !== 'systemd')) return null;
  const text = read(path);
  if (text === null) return null;
  return plan.mechanism === 'launchd'
    ? /<key>AbandonProcessGroup<\/key>\s*<true\/>/.test(text)
    : /^KillMode=process\s*$/m.test(text);
}

export function planInstall(
  ship: Ship, crewHome: string, hostShip: ShipPlatform, hasSystemd: boolean, job: InstallJob = 'run',
  ctx: InstallContext = USER_INSTALL, config: string | null = configForUnit(crewHome),
): InstallPlan {
  if (hostShip === 'macos') return planLaunchd(ship, crewHome, job, config);
  if (hostShip === 'linux' && hasSystemd) return planSystemd(ship, crewHome, job, ctx, config);
  if (hostShip === 'linux') return planCron(ship, crewHome, job, config);
  throw new Error(`crew install: no scheduler support yet for ${hostShip} (Windows is planned, not built)`);
}

export function planUninstall(
  ship: Ship, crewHome: string, hostShip: ShipPlatform, hasSystemd: boolean, job: InstallJob = 'run',
): UninstallPlan {
  const label = labelFor(crewHome, job);
  if (hostShip === 'macos') {
    const unitPath = join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
    return {
      mechanism: 'launchd',
      unitPaths: [unitPath],
      crontabLine: null,
      unloadCommands: [['launchctl', 'unload', unitPath]],
      removeLabel: label,
    };
  }
  if (hostShip === 'linux' && hasSystemd) {
    // A unit `crew install` wrote as root lives in the system directory (CREW-2792).
    const system = existsSync(systemUnitPathFor(label));
    const unitDir = system ? SYSTEM_UNIT_DIR : join(homedir(), '.config', 'systemd', 'user');
    const ctl = system ? ['systemctl'] : ['systemctl', '--user'];
    // `run` (ISSUE-763) is a lone persistent `.service`, disabled/stopped
    // directly — no `.timer` unit exists for it any more. `release` and
    // `passengers` keep the original service+timer pair.
    if (job === 'run') {
      return {
        mechanism: 'systemd',
        unitPaths: [join(unitDir, `${label}.service`)],
        crontabLine: null,
        unloadCommands: [[...ctl, 'disable', '--now', `${label}.service`]],
      };
    }
    return {
      mechanism: 'systemd',
      unitPaths: [join(unitDir, `${label}.service`), join(unitDir, `${label}.timer`)],
      crontabLine: null,
      unloadCommands: [[...ctl, 'disable', '--now', `${label}.timer`]],
    };
  }
  if (hostShip === 'linux') {
    return {
      mechanism: 'cron',
      unitPaths: [],
      crontabLine: cronMarkerFor(label),
      unloadCommands: [],
    };
  }
  return { mechanism: 'none', unitPaths: [], crontabLine: null, unloadCommands: [] };
}

export interface DaemonControlPlan {
  mechanism: InstallMechanism | 'none';
  /** null when this mechanism has no persistent process to control (cron, none). */
  startCommand: string[] | null;
  stopCommand: string[] | null;
  statusCommand: string[] | null;
}

/**
 * `crew daemon start/stop/status` (ISSUE-763) — thin wrappers around
 * whichever OS service manager `crew install` already handed the `run` job
 * to, always targeting the SAME label/unit `planInstall(..., 'run')` writes.
 *
 * launchd has no clean "stop, but stay startable" verb for a `KeepAlive:
 * true` job — `launchctl stop` on one just gets relaunched. `unload`/`load`
 * (the same pair `applyInstall`'s `preLoadCommands`/`loadCommands` already
 * use) is what actually stops it and, combined with `RunAtLoad: true`,
 * starts it again — so `stop` unloads and `start` loads, not `launchctl
 * start`/`stop`.
 *
 * systemd's `start`/`stop` verbs don't have that gotcha: `Restart=always`
 * relaunches on any exit but never after a deliberate `systemctl stop`.
 *
 * Cron cannot supervise a persistent process at all (see `subcommandFor`'s
 * doc comment) — there is no service for these commands to control there,
 * so all three come back null and the caller should say so rather than
 * running nothing silently.
 */
export function planDaemonControl(crewHome: string, hostShip: ShipPlatform, hasSystemd: boolean): DaemonControlPlan {
  const label = labelFor(crewHome, 'run');
  if (hostShip === 'macos') {
    const unitPath = join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
    return {
      mechanism: 'launchd',
      startCommand: ['launchctl', 'load', unitPath],
      stopCommand: ['launchctl', 'unload', unitPath],
      statusCommand: ['launchctl', 'list', label],
    };
  }
  if (hostShip === 'linux' && hasSystemd) {
    const unit = `${label}.service`;
    const ctl = existsSync(systemUnitPathFor(label)) ? ['systemctl'] : ['systemctl', '--user'];
    return {
      mechanism: 'systemd',
      startCommand: [...ctl, 'start', unit],
      stopCommand: [...ctl, 'stop', unit],
      statusCommand: [...ctl, 'status', unit],
    };
  }
  if (hostShip === 'linux') {
    return { mechanism: 'cron', startCommand: null, stopCommand: null, statusCommand: null };
  }
  return { mechanism: 'none', startCommand: null, stopCommand: null, statusCommand: null };
}

export interface InstallLog {
  emit(msg: string, extra?: Record<string, unknown>): unknown;
  warn(msg: string, extra?: Record<string, unknown>): unknown;
}

/**
 * `systemctl --user` reaches the user manager through `XDG_RUNTIME_DIR` (and the bus
 * address). A headless caller (a system unit with `User=`, `sudo -u crew env -i`) has
 * neither, so the call fails even where the user lingers (CREW-2937). Returns `env`
 * with both defaulted from `/run/user/<uid>` when unset and that directory exists;
 * anything already set is left alone. Linux only; elsewhere `env` comes back as is.
 */
export function withUserBusEnv(
  env: NodeJS.ProcessEnv = process.env,
  opts: { platform?: string; uid?: number | null; exists?: (p: string) => boolean } = {},
): NodeJS.ProcessEnv {
  const platform = opts.platform ?? process.platform;
  const uid = opts.uid === undefined ? (process.getuid?.() ?? null) : opts.uid;
  if (platform !== 'linux' || uid === null) return env;
  const dir = `/run/user/${uid}`;
  if (env.XDG_RUNTIME_DIR && env.DBUS_SESSION_BUS_ADDRESS) return env;
  if (!(opts.exists ?? existsSync)(dir)) return env;
  return {
    ...env,
    XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR || dir,
    DBUS_SESSION_BUS_ADDRESS: env.DBUS_SESSION_BUS_ADDRESS || `unix:path=${env.XDG_RUNTIME_DIR || dir}/bus`,
  };
}

/** Runs a plan's argv list in order, stopping at the first failure. */
function runAll(commands: string[][], cwd: string, log: InstallLog): boolean {
  for (const [bin, ...args] of commands) {
    const res = spawnSync(bin!, args, { cwd, encoding: 'utf8', env: withUserBusEnv() });
    if (res.error || res.status !== 0) {
      log.warn(`${bin} ${args.join(' ')} exited ${res.status ?? 'error'}`, {
        output: `${res.stdout ?? ''}${res.stderr ?? ''}${res.error ? String(res.error) : ''}`,
      });
      return false;
    }
  }
  return true;
}

/**
 * Writes and loads a plan. Returns whether a unit file differed from what was
 * on disk (CREW-2792): `crew provision` reports `already provisioned` when a
 * re-run changes nothing. A cron plan counts as changed only on a dry run's
 * absence of the line, which is not worth a crontab diff; it reports changed.
 */
export async function applyInstall(plan: InstallPlan, crewHome: string, dryRun: boolean, log: InstallLog): Promise<{ changed: boolean; action: 'installed' | 'replaced' | 'unchanged' }> {
  let changed = plan.crontabLine !== null;
  // CREW-3284: a unit file that existed and differed is a replacement, one that
  // did not exist is a first install; the command reports each differently.
  let replaced = false;
  for (const path of plan.unitPaths) {
    if (dryRun) { log.emit(`would write ${path}`); continue; }
    const before = existsSync(path) ? readFileSync(path, 'utf8') : null;
    if (before !== plan.unitContent[path]) {
      changed = true;
      if (before !== null) replaced = true;
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, plan.unitContent[path]!);
    log.emit(`wrote ${path}`);
  }

  if (plan.crontabLine) {
    if (dryRun) {
      log.emit(`would add to crontab: ${plan.crontabLine}`);
    } else {
      addCrontabLine(plan.cronMarker!, plan.crontabLine);
      log.emit('added crontab entry');
    }
  }

  if (plan.preLoadCommands.length) {
    if (dryRun) {
      for (const c of plan.preLoadCommands) log.emit(`would run: ${c.join(' ')}`);
    } else {
      // A unit that isn't loaded yet (first install) fails to unload — that
      // is expected, not a failure of this install, so it's only logged,
      // never thrown. See preLoadCommands' own doc comment for why this
      // step exists at all.
      const ok = runAll(plan.preLoadCommands, crewHome, { emit: log.emit.bind(log), warn: (m) => log.emit(m) });
      if (!ok) log.emit('unload before reload failed — likely not loaded yet, continuing');
    }
  }

  if (plan.loadCommands.length) {
    if (dryRun) {
      for (const c of plan.loadCommands) log.emit(`would run: ${c.join(' ')}`);
    } else {
      const ok = runAll(plan.loadCommands, crewHome, log);
      if (!ok) throw new Error('crew install: loading the unit failed — see the warning above');
      log.emit(`loaded (${plan.mechanism}), firing every ${INTERVAL_SECONDS}s starting ${INTERVAL_SECONDS}s from now`);
    }
  }

  if (plan.lingerCommand) {
    if (dryRun) {
      log.emit(`would run: ${plan.lingerCommand.join(' ')}`);
    } else if (runAll([plan.lingerCommand], crewHome, { emit: log.emit.bind(log), warn: () => undefined })) {
      log.emit(`lingering enabled for ${plan.lingerCommand[2]}: the unit survives logout`);
    } else {
      // Not fatal: the unit is installed and running; it just will not outlive the login session.
      log.warn(`could not enable lingering — ${plan.lingerHint ?? 'run loginctl enable-linger by hand'}`);
    }
  }

  log.emit(`crew's own log: ${plan.crewLog}`);
  log.emit(`scheduler log (only what escapes the crew, e.g. a crash before it starts): ${plan.schedulerLog}`);
  return { changed, action: !changed ? 'unchanged' : replaced ? 'replaced' : 'installed' };
}

/** Returns whether anything was actually removed (a unit file, a loaded job or a crontab entry); a dry run reports false. */
export async function applyUninstall(plan: UninstallPlan, crewHome: string, dryRun: boolean, log: InstallLog): Promise<{ changed: boolean }> {
  let changed = false;
  if (plan.mechanism === 'none') { log.emit('nothing to uninstall on this platform'); return { changed }; }

  if (plan.unloadCommands.length) {
    if (dryRun) {
      for (const c of plan.unloadCommands) log.emit(`would run: ${c.join(' ')}`);
    } else {
      // A unit that was never loaded fails to unload; that is not this
      // command's problem to escalate, only to note.
      // Expected for a unit that was never loaded, so it is a note, not a warning.
      const ok = runAll(plan.unloadCommands, crewHome, { emit: log.emit.bind(log), warn: (m) => log.emit(m) });
      if (!ok) log.emit('unload command failed — it may not have been loaded; continuing to remove files');
    }
  }

  if (plan.removeLabel) {
    if (dryRun) {
      log.emit(`would run: launchctl remove ${plan.removeLabel}`);
    } else {
      // Quiet on purpose: `remove` exits non-zero for a label that was never
      // loaded, which is the normal case on a clean uninstall. Only a real
      // removal is reported.
      if (spawnSync('launchctl', ['remove', plan.removeLabel], { encoding: 'utf8' }).status === 0) {
        changed = true;
        log.emit(`removed loaded job ${plan.removeLabel}`);
      }
    }
  }

  for (const path of plan.unitPaths) {
    if (!existsSync(path)) continue;
    if (dryRun) { log.emit(`would remove ${path}`); continue; }
    unlinkSync(path);
    changed = true;
    log.emit(`removed ${path}`);
  }

  if (plan.crontabLine) {
    if (dryRun) {
      log.emit('would remove crontab entry');
    } else {
      // For uninstall, `crontabLine` on a cron plan IS the marker itself
      // (see `planUninstall`'s cron branch) — there is no separate line to
      // remove, only the marked block `addCrontabLine` wrote.
      removeCrontabLine(plan.crontabLine);
      changed = true;
      log.emit('removed crontab entry');
    }
  }
  return { changed };
}

/**
 * A `com.tablation.crew*` launchd unit found in ~/Library/LaunchAgents — this
 * checkout's own or another checkout's. `labelFor` hashes the checkout's real
 * path, so a crew installed from a new location writes a second set of units
 * the old set never sees (CREW-1376).
 */
export interface LaunchdUnit {
  label: string;
  plistPath: string;
  /**
   * The crew binary the unit runs: the `bin/crew` argument of a checkout, or
   * argv[0] of a compiled binary. Null when the plist has no readable
   * ProgramArguments.
   */
  program: string | null;
  /** Whether `program` still exists. A unit whose program is gone exits 78 on every fire. */
  programExists: boolean;
  /** Loaded in launchd with no plist on disk: nothing to read or delete, only `launchctl remove` reaches it (CREW-1381). */
  orphan?: boolean;
}

const CREW_LAUNCHD_PREFIX = 'com.tablation.crew';

function launchAgentsDir(): string {
  return join(homedir(), 'Library', 'LaunchAgents');
}

function xmlUnescape(s: string): string {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

/**
 * The program a plist's ProgramArguments runs, as `planLaunchd` writes it: a
 * checkout's `…/bin/crew` argument, or argv[0] for a compiled binary.
 */
export function programFromPlist(text: string): string | null {
  const block = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text);
  if (!block) return null;
  const args = [...block[1]!.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => xmlUnescape(m[1]!));
  return args.find((a) => a.endsWith('/bin/crew')) ?? args[0] ?? null;
}

/** The `com.tablation.crew*` labels `launchctl list` reports as registered right now. */
export function loadedCrewLabels(): string[] {
  const list = spawnSync('launchctl', ['list'], { encoding: 'utf8' });
  if (list.status !== 0) return [];
  return [...parseLaunchctlList(list.stdout ?? '').keys()].filter((l) => l.startsWith(CREW_LAUNCHD_PREFIX));
}

/**
 * Every `com.tablation.crew*` launchd unit in `dir`, whichever checkout wrote
 * it. Pass `loaded` (see `loadedCrewLabels`) to also report jobs launchd still
 * has registered whose plist is already gone, as `orphan` units — a deleted
 * plist does not unregister the job, and a foreign hash is otherwise invisible.
 */
export function listLaunchdUnits(dir: string = launchAgentsDir(), loaded: Iterable<string> = []): LaunchdUnit[] {
  const files = existsSync(dir) ? readdirSync(dir) : [];
  const units: LaunchdUnit[] = files
    .filter((f) => f.startsWith(CREW_LAUNCHD_PREFIX) && f.endsWith('.plist'))
    .sort()
    .map((f) => {
      const plistPath = join(dir, f);
      let program: string | null = null;
      try { program = programFromPlist(readFileSync(plistPath, 'utf8')); } catch { /* unreadable: no program */ }
      return {
        label: f.slice(0, -'.plist'.length),
        plistPath,
        program,
        programExists: program !== null && existsSync(program),
      };
    });
  const seen = new Set(units.map((u) => u.label));
  for (const label of [...loaded].sort()) {
    if (!label.startsWith(CREW_LAUNCHD_PREFIX) || seen.has(label)) continue;
    units.push({ label, plistPath: join(dir, `${label}.plist`), program: null, programExists: false, orphan: true });
  }
  return units;
}

/** The `com.tablation.crew*` units this checkout does NOT own — a different checkout's, or a stale one from before a move. */
export function foreignLaunchdUnits(crewHome: string, dir?: string, loaded?: Iterable<string>): LaunchdUnit[] {
  const own = new Set((['run', 'release', 'passengers'] as const).map((job) => labelFor(crewHome, job)));
  return listLaunchdUnits(dir, loaded).filter((u) => !own.has(u.label));
}

/**
 * Unload, drop and delete one launchd unit. `remove <label>` runs even when
 * `unload <file>` succeeded or the file is already gone, because a job can be
 * loaded with no file on disk, and only `remove` reaches it then.
 */
export function removeLaunchdUnit(unit: Pick<LaunchdUnit, 'label' | 'plistPath'>, dryRun: boolean, log: InstallLog): void {
  if (dryRun) { log.emit(`would unload and remove ${unit.label}`); return; }
  if (existsSync(unit.plistPath)) spawnSync('launchctl', ['unload', unit.plistPath], { encoding: 'utf8' });
  spawnSync('launchctl', ['remove', unit.label], { encoding: 'utf8' });
  if (existsSync(unit.plistPath)) unlinkSync(unit.plistPath);
  log.emit(`removed ${unit.label} (${unit.plistPath})`);
}

/**
 * The refusal `crew install` prints when another copy of crew already has
 * scheduler units on this machine (CREW-3875): what was found, why it stopped,
 * what each remedy does, and each command exactly as it can be run. Neither
 * remedy touches crew.yaml, routes or tickets, and neither names a route.
 */
export function foreignInstallRefusal(blocking: Pick<LaunchdUnit, 'label' | 'program'>[], ownProgram: string): string {
  const found = blocking.map((u) => `${u.label} runs ${u.program ?? 'an unreadable ProgramArguments'}`).join('; ');
  const others = [...new Set(blocking.map((u) => u.program).filter((p): p is string => p !== null))];
  const uninstall = others.length > 0
    ? `Or remove only that copy's units by running ${others.map((p) => `\`${p} uninstall\``).join(' / ')} instead (the copy at ${ownProgram} is not changed).`
    : 'The unit has no readable program, so only --replace can remove it.';
  return (
    `scheduler units on this machine start a different copy of crew than this one (${ownProgram}): ${found}. ` +
    'Nothing was changed. Two sets of units would run two crews against the same board, so install stopped. ' +
    "`crew install --replace` removes the other copy's scheduler units and installs this copy's, so this ship keeps serving the same routes from this copy. " +
    `${uninstall} Neither command touches crew.yaml, routes or tickets.`
  );
}

/**
 * `crew install`'s pre-write step on macOS. Units of another checkout whose
 * program is gone are removed. A unit whose program still exists belongs to a
 * live different checkout, and a unit with no readable ProgramArguments is of
 * unknown ownership — a null program is NOT evidence the install is gone. Both
 * are refused — returns false — unless `replace`, which removes them too. Runs
 * before any unit of this checkout is written, so a refusal leaves the machine
 * as it was.
 */
export function clearForeignLaunchdUnits(crewHome: string, replace: boolean, dryRun: boolean, log: InstallLog, dir?: string, loaded?: Iterable<string>): boolean {
  const foreign = foreignLaunchdUnits(crewHome, dir, loaded);
  // An orphan has no plist, so a null program is not "unknown ownership": nothing can restart it.
  const blocking = foreign.filter((u) => !u.orphan && (u.program === null || u.programExists));
  if (blocking.length > 0 && !replace) {
    log.warn(foreignInstallRefusal(blocking, crewInvocation(crewHome).at(-1) ?? crewHome));
    return false;
  }
  for (const unit of foreign) {
    const why = unit.orphan
      ? 'removing a loaded job whose plist is gone'
      : unit.program === null
      ? 'replacing a unit with no readable ProgramArguments'
      : unit.programExists ? 'replacing a live other install' : 'removing a stale unit whose program is gone';
    // One line per unit (CREW-3284): the reason line names it, so removeLaunchdUnit's own line is dropped here.
    log.emit(`${why}: ${unit.label}${dryRun ? ' (dry run, not applied)' : ''}`);
    removeLaunchdUnit(unit, dryRun, { emit: () => undefined, warn: log.warn.bind(log) });
  }
  return true;
}

/** `crew uninstall --all`: every `com.tablation.crew*` launchd unit, whichever checkout's hash it carries. */
export function removeAllLaunchdUnits(dryRun: boolean, log: InstallLog, dir?: string, loaded?: Iterable<string>): void {
  for (const unit of listLaunchdUnits(dir, loaded)) removeLaunchdUnit(unit, dryRun, log);
}

/** One `launchctl list` row: PID, last exit status (`-` when none), label. */
export interface LaunchdJobStatus {
  pid: string;
  lastExit: string;
}

/** Parses `launchctl list` output into label → status. The header row is skipped. */
export function parseLaunchctlList(text: string): Map<string, LaunchdJobStatus> {
  const jobs = new Map<string, LaunchdJobStatus>();
  for (const line of text.split('\n')) {
    const cols = line.split('\t');
    if (cols.length !== 3 || cols[2] === 'Label') continue;
    jobs.set(cols[2]!, { pid: cols[0]!, lastExit: cols[1]! });
  }
  return jobs;
}

/**
 * `crew doctor`'s report on foreign launchd units: whether each is loaded, its
 * last exit, and the program it runs. Empty when there are none. A loaded unit
 * whose program is gone is flagged, since it fires on every interval and fails.
 */
export function describeForeignLaunchdUnits(crewHome: string, dir?: string): string[] {
  const list = spawnSync('launchctl', ['list'], { encoding: 'utf8' });
  const jobs = parseLaunchctlList(list.status === 0 ? (list.stdout ?? '') : '');
  const foreign = foreignLaunchdUnits(crewHome, dir, jobs.keys());
  return foreign.map((u) => {
    const status = jobs.get(u.label);
    const loaded = status ? `loaded, last exit ${status.lastExit}` : 'not loaded';
    if (u.orphan) return `  ${u.label}: ${loaded}; plist gone — stale: \`crew install\` removes it`;
    const program = u.program ? `${u.program} (${u.programExists ? 'present' : 'GONE'})` : 'no readable ProgramArguments';
    const stale = status && !u.programExists ? ' — stale: `crew install` removes it' : '';
    return `  ${u.label}: ${loaded}; runs ${program}${stale}`;
  });
}

function readCrontab(): string {
  const res = spawnSync('crontab', ['-l'], { encoding: 'utf8' });
  // `crontab -l` exits non-zero with "no crontab for user" on a fresh
  // account — that is an empty crontab, not a failure to report.
  return res.status === 0 ? (res.stdout ?? '') : '';
}

function writeCrontab(text: string): void {
  spawnSync('crontab', ['-'], { input: text, encoding: 'utf8' });
}

// `marker` is this checkout's own — see `labelFor`/`cronMarkerFor` — so a
// reinstall replaces only this checkout's line and never a different
// checkout's, whatever else the crontab holds.
function addCrontabLine(marker: string, line: string): void {
  const existing = readCrontab();
  const lines = existing.split('\n').filter((l) => l.trim() && !l.includes(marker));
  lines.push(marker, line);
  writeCrontab(`${lines.join('\n')}\n`);
}

function removeCrontabLine(marker: string): void {
  const existing = readCrontab();
  const lines = existing.split('\n');
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.includes(marker)) { i++; continue; } // also drops the line right after the marker
    kept.push(lines[i]!);
  }
  writeCrontab(`${kept.filter((l) => l.trim()).join('\n')}${kept.some((l) => l.trim()) ? '\n' : ''}`);
}

/** Is `systemctl --user` usable on this host? Probed once, at the call site. */
export function detectSystemd(): boolean {
  if (process.platform !== 'linux') return false;
  const res = spawnSync('systemctl', ['--user', 'status'], { encoding: 'utf8', env: withUserBusEnv() });
  // Absent binary -> ENOENT (res.error). Present but no session bus is
  // still "has systemd", just not running right now — code alone would
  // wrongly read that as absent, so only a missing binary falls back.
  return !res.error;
}
