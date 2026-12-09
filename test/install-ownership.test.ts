// CREW-4438: the scheduler (launchd, systemd --user, crontab) belongs to the account, not to HOME or
// CREW_CONFIG. A run under a throwaway HOME once booted out a ship's real jobs and loaded a daemon on
// the real config. Every command here runs with stub scheduler binaries on PATH.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configInUnit, detectSystemd, foreignHomeRefusal, labelFor, planInstall, unitConfigMismatch } from '../src/install.ts';
import type { Ship } from '../src/config.ts';

const route = '  - route: a/one\n    apiKey: k\n    baseUrl: https://example.test\n    dir: /tmp/a-one\n    worktreePrefix: w-\n    enabled: true\n';

/** `asAccountHome` makes the child take the throwaway HOME for the account's, to reach the config check. */
function throwaway(args: string[], o: { asAccountHome?: boolean; seed?: (dir: string) => void } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'crew-ownership-'));
  const stubs = join(dir, 'stubs');
  mkdirSync(stubs);
  const calls = join(dir, 'calls');
  for (const bin of ['launchctl', 'systemctl', 'crontab', 'loginctl']) {
    writeFileSync(join(stubs, bin), `#!/bin/sh\necho "${bin} $*" >> '${calls}'\n`);
    chmodSync(join(stubs, bin), 0o755);
  }
  writeFileSync(join(dir, 'crew.yaml'), `routes:\n${route}`);
  o.seed?.(dir);
  const preload: string[] = [];
  if (o.asAccountHome) {
    const file = join(dir, 'account-home.mjs');
    writeFileSync(file, `import os from 'node:os';\nimport { syncBuiltinESMExports } from 'node:module';\nconst real = os.userInfo;\nos.userInfo = (...a) => ({ ...real(...a), homedir: process.env.HOME });\nsyncBuiltinESMExports();\n`);
    preload.push('--import', file);
  }
  const r = spawnSync(process.execPath, ['--experimental-strip-types', ...preload, join(import.meta.dirname, '..', 'src', 'cli.ts'), ...args], {
    env: { PATH: `${stubs}:${process.env.PATH ?? ''}`, HOME: dir, CREW_CONFIG: join(dir, 'crew.yaml'), DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent-crew-test-bus', NODE_NO_WARNINGS: '1' },
    encoding: 'utf8',
    timeout: 45000,
  });
  // Reads are harmless; anything that loads, unloads, removes or writes is not.
  const made = existsSync(calls) ? readFileSync(calls, 'utf8').split('\n') : [];
  const writes = made.filter((c) => /^launchctl (load|unload|remove|bootout|bootstrap|kickstart|start|stop)|^systemctl .*(enable|disable|daemon-reload| start | stop | restart )|^crontab -$/.test(c));
  return { dir, out: `${r.stdout}${r.stderr}`, code: r.status, writes };
}

const rootUser = process.getuid?.() === 0;

for (const args of [['install'], ['install', '--replace'], ['uninstall'], ['uninstall', '--all']]) {
  test(`crew ${args.join(' ')} under a throwaway HOME refuses and touches no scheduler job`, { timeout: 60000, skip: rootUser }, () => {
    const r = throwaway(args);
    assert.deepEqual(r.writes, []);
    assert.notEqual(r.code, 0);
    assert.match(r.out, /not this account's home/);
    assert.equal(existsSync(join(r.dir, 'Library')), false);
    assert.equal(existsSync(join(r.dir, '.config', 'systemd')), false);
  });
}

test('crew install --dry-run under a throwaway HOME says a real run would refuse', { timeout: 60000, skip: rootUser }, () => {
  const r = throwaway(['install', '--dry-run']);
  assert.match(r.out, /not this account's home/);
  assert.doesNotMatch(r.out, /removing a loaded job/);
  assert.deepEqual(r.writes, []);
});

test('crew disconnect --reset under a throwaway HOME leaves the scheduler jobs alone', { timeout: 60000, skip: rootUser }, () => {
  const r = throwaway(['disconnect', '--reset', '--json']);
  assert.deepEqual(r.writes, []);
  assert.match(r.out, /not this account's home/);
});

// CREW-4516: the commands that start, stop or bounce the installed daemon.
const crewHome = join(import.meta.dirname, '..');
const noService = process.platform === 'linux' && !detectSystemd();
const controls = [['daemon', 'start'], ['daemon', 'stop'], ['daemon', 'restart'], ['reload'], ['reload', '--now']];

/** Installs, under `dir`, a `run` unit of this checkout that reads the account's usual config. */
function seedUsualUnit(dir: string) {
  const label = labelFor(crewHome, 'run');
  const [units, file] = process.platform === 'darwin'
    ? [join(dir, 'Library', 'LaunchAgents'), `${label}.plist`]
    : [join(dir, '.config', 'systemd', 'user'), `${label}.service`];
  mkdirSync(units, { recursive: true });
  writeFileSync(join(units, file), '');
}

for (const args of controls) {
  const name = `crew ${args.join(' ')}`;
  test(`${name} under a throwaway HOME refuses and leaves the daemon alone`, { timeout: 60000, skip: rootUser || noService }, () => {
    const r = throwaway(args);
    assert.deepEqual(r.writes, []);
    assert.notEqual(r.code, 0);
    assert.match(r.out, /not this account's home/);
  });

  test(`${name} under another config than the installed unit's refuses`, { timeout: 60000, skip: rootUser || noService }, () => {
    const r = throwaway(args, { asAccountHome: true, seed: seedUsualUnit });
    assert.deepEqual(r.writes, []);
    assert.notEqual(r.code, 0);
    assert.match(r.out, /installed scheduler units run .*but this command is using/);
  });
}

for (const args of [['daemon', 'stop'], ['reload']]) {
  test(`crew ${args.join(' ')} --dry-run says a real run would refuse`, { timeout: 60000, skip: rootUser || noService }, () => {
    const r = throwaway([...args, '--dry-run']);
    assert.match(r.out, /would refuse: .*not this account's home/);
    assert.deepEqual(r.writes, []);
  });
}

test('crew daemon status only reads, so it is not refused', { timeout: 60000, skip: rootUser || noService }, () => {
  const r = throwaway(['daemon', 'status']);
  assert.doesNotMatch(r.out, /not this account's home/);
});

test('foreignHomeRefusal is silent for the account\'s own home and for root', () => {
  assert.equal(foreignHomeRefusal({ home: '/Users/a', accountHome: '/Users/a', root: false }), null);
  assert.equal(foreignHomeRefusal({ home: '/Users/a', accountHome: '/var/root', root: true }), null);
  assert.match(foreignHomeRefusal({ home: '/tmp/x', accountHome: '/Users/a', root: false })!, /\/tmp\/x.*\/Users\/a/);
});

function machine() {
  const root = mkdtempSync(join(tmpdir(), 'crew-unit-config-'));
  const home = join(root, 'home');
  const crewHome = join(root, 'checkout');
  const usual = join(home, '.config', 'crew', 'crew.yaml');
  const other = join(root, 'other dir', 'crew.yaml');
  for (const f of [usual, other]) {
    mkdirSync(join(f, '..'), { recursive: true });
    writeFileSync(f, '');
  }
  mkdirSync(crewHome);
  return { home, crewHome, usual, other };
}

const ship = { logFile: '/tmp/crew.log', stateDir: '/tmp/state' } as Ship;

/** The text of the `run` job as each mechanism writes it. */
const unitText = (host: 'macos' | 'linux', systemd: boolean, crewHome: string, config: string) => {
  const plan = planInstall(ship, crewHome, host, systemd, 'run', undefined, config);
  return plan.crontabLine ?? Object.values(plan.unitContent)[0]!;
};

for (const [name, host, systemd] of [['launchd', 'macos', false], ['systemd', 'linux', true], ['cron', 'linux', false]] as const) {
  test(`a ${name} unit carries a config that is not the default one, and it reads back`, () => {
    const m = machine();
    const text = unitText(host, systemd, m.crewHome, m.other);
    assert.equal(configInUnit(text), m.other);
  });
}

test('a unit for the default config names none, so existing installs are unchanged', () => {
  const m = machine();
  const plan = planInstall(ship, m.crewHome, 'macos', false, 'run', undefined, null);
  assert.equal(configInUnit(Object.values(plan.unitContent)[0]!), null);
});

test('unitConfigMismatch: only a unit running another config is a mismatch', () => {
  const m = machine();
  const at = (installed: string | null, current: string) =>
    unitConfigMismatch(installed === null ? [] : [installed], { crewHome: m.crewHome, home: m.home, current });
  const usualUnit = unitText('macos', false, m.crewHome, '').replace(/\s*<key>CREW_CONFIG<\/key>\s*<string>.*<\/string>/, '');
  const otherUnit = unitText('macos', false, m.crewHome, m.other);
  assert.equal(at(null, m.other), null, 'nothing installed');
  assert.equal(at(usualUnit, m.usual), null, 'default unit, default config (also CREW_CONFIG naming it)');
  assert.equal(at(otherUnit, m.other), null, 'same custom config');
  assert.deepEqual(at(usualUnit, m.other), { installed: m.usual, current: m.other });
  assert.deepEqual(at(otherUnit, m.usual), { installed: m.other, current: m.usual });
});
