// CREW-3064: a route the daemon can name but cannot run a pass for (its key file is missing) is a startup failure, through the real CLI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CREW, CREW_ENV } from './helpers/crew-bin.ts';

function config(withKey: boolean): { cfg: string; home: string } {
  const home = mkdtempSync(join(tmpdir(), 'crew-startfail-cli-'));
  mkdirSync(join(home, 'state'));
  if (withKey) writeFileSync(join(home, '.env'), 'KEY=k\n');
  const cfg = join(home, 'crew.yaml');
  writeFileSync(cfg, `ship:
  name: Test Ship
  agent: { bin: /bin/echo }
  stateDir: state
  logFile: ${join(home, 'crew.log')}
routes:
  - route: one/issues
    enabled: true
    dir: ${home}
    baseUrl: http://127.0.0.1:1
    apiKeyFile: ${join(home, '.env')}
    apiKeyVar: KEY
    resolved:
      workspaceId: ws-one
      models: { issues: i, comments: c, crew: w }
      seats: { dev: d, design: g, qa: q }
      operator: o
`);
  return { cfg, home };
}

function daemon(cfg: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, ...CREW_ENV };
  delete env.CREW_API_KEY; // the ambient key is the fallback for a missing key file
  return spawnSync(process.execPath, [CREW, 'daemon'], {
    env: { ...env, CREW_CONFIG: cfg, HOME: mkdtempSync(join(tmpdir(), 'crew-startfail-home-')) },
    encoding: 'utf8', timeout: 30_000,
  });
}

test('a route with a missing key file exits the daemon with a daemon_start_failed attention item', () => {
  const { cfg, home } = config(false);
  const r = daemon(cfg);
  assert.equal(r.status, 1, r.stderr);
  const attention = readFileSync(join(home, 'state', '.ship-attention.json'), 'utf8');
  assert.match(attention, /daemon_start_failed/);
  assert.match(attention, /no route can run a pass/);
  assert.ok(existsSync(join(home, 'state', '.daemon-start-failure.json')));

  // `crew status --json` reads the item even though the route's key is the thing that failed.
  const env: NodeJS.ProcessEnv = { ...process.env, ...CREW_ENV, CREW_CONFIG: cfg, HOME: mkdtempSync(join(tmpdir(), 'crew-startfail-home-')) };
  delete env.CREW_API_KEY;
  const status = spawnSync(process.execPath, [CREW, 'status', '--json'], { env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(status.status, 0, status.stderr);
  const parsed = JSON.parse(status.stdout) as { ship: { attention: Array<{ kind: string }> } };
  assert.ok(parsed.ship.attention.some((i) => i.kind === 'daemon_start_failed'), status.stdout);
});

// CREW-4565: the item names the action that fixes the route, so a client can offer it.
function remedyAfterDaemon(edit: (yaml: string) => string, withKey: boolean): unknown {
  const { cfg, home } = config(withKey);
  writeFileSync(cfg, edit(readFileSync(cfg, 'utf8')));
  const r = daemon(cfg);
  assert.equal(r.status, 1, r.stderr);
  const items = JSON.parse(readFileSync(join(home, 'state', '.ship-attention.json'), 'utf8')) as Array<{ kind: string; remedy?: { action: string; route?: string } }>;
  const remedy = items.find((i) => i.kind === 'daemon_start_failed')?.remedy;
  return remedy && { action: remedy.action, route: remedy.route };
}

const withoutIds = (yaml: string): string => yaml.slice(0, yaml.indexOf('    resolved:'));

test('a start failure for a missing key carries sign_in for the route', () => {
  assert.deepEqual(remedyAfterDaemon((y) => y, false), { action: 'sign_in', route: 'one/issues' });
});

test('a start failure for missing ids carries reconnect for the route', () => {
  assert.deepEqual(remedyAfterDaemon(withoutIds, true), { action: 'reconnect', route: 'one/issues' });
});

test('a route with neither key nor ids needs a sign-in', () => {
  assert.deepEqual(remedyAfterDaemon(withoutIds, false), { action: 'sign_in', route: 'one/issues' });
});

test('with one route lacking a key and another only ids, the fix that needs no person is offered', () => {
  const two = (yaml: string): string => {
    const block = withoutIds(yaml.slice(yaml.indexOf('  - route:')));
    return `${yaml.replace('apiKeyVar: KEY', 'apiKeyVar: ABSENT')}${block.replace('one/issues', 'two/issues')}`;
  };
  assert.deepEqual(remedyAfterDaemon(two, true), { action: 'reconnect', route: 'two/issues' });
});

// CREW-3475: a `ci_run_failed` item's structured `ci` fields reach `crew status --json` intact, and stay absent on other kinds.
test('crew status --json carries ci on a ci_run_failed attention item and leaves other kinds unchanged', () => {
  const { cfg, home } = config(false); // no key: `status` takes its local-attention path
  writeFileSync(join(home, 'state', '.ship-attention.json'), JSON.stringify([
    { kind: 'ci_run_failed', key: 'ci_run_failed:release/1.3.0', message: 'CI failed (https://ci/1)', since: '2026-11-16T10:00:00.000Z',
      ci: { url: 'https://ci/1', blocking: false, repo: 'release', version: '1.3.0' } },
    { kind: 'ci_run_failed', key: 'ci_run_failed:other/2.0.0', message: 'CI failed', since: '2026-11-16T10:00:00.000Z',
      ci: { blocking: true, repo: 'other', version: '2.0.0' } },
    { kind: 'daemon_start_failed', key: 'daemon_start_failed', message: 'x', since: '2026-11-16T10:00:00.000Z' },
  ]));
  const env: NodeJS.ProcessEnv = { ...process.env, ...CREW_ENV, CREW_CONFIG: cfg, HOME: mkdtempSync(join(tmpdir(), 'crew-ci-home-')) };
  delete env.CREW_API_KEY;
  const status = spawnSync(process.execPath, [CREW, 'status', '--json'], { env, encoding: 'utf8', timeout: 30_000 });
  const parsed = JSON.parse(status.stdout) as { ship: { attention: Array<{ kind: string; key: string; ci?: Record<string, unknown> }> } };
  const byKey = new Map(parsed.ship.attention.map((i) => [i.key, i]));
  assert.deepEqual(byKey.get('ci_run_failed:release/1.3.0')?.ci, { url: 'https://ci/1', blocking: false, repo: 'release', version: '1.3.0' }, status.stdout);
  const noUrl = byKey.get('ci_run_failed:other/2.0.0')?.ci;
  assert.deepEqual(noUrl, { blocking: true, repo: 'other', version: '2.0.0' });
  assert.ok(!('url' in (noUrl ?? {})));
  assert.ok(!('ci' in (byKey.get('daemon_start_failure') ?? byKey.get('daemon_start_failed') ?? {})));
});
