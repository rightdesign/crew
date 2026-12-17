// CREW-4930: a workspace alone behaves as `<workspace>/issues`, through the real CLI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CREW, CREW_ENV } from './helpers/crew-bin.ts';
import { FakeTracker } from './helpers/fake-tracker.ts';

const ROUTES = ['paradium/issues', 'paradium:pauldb/issues', 'acme/support'];

async function ship() {
  const home = mkdtempSync(join(tmpdir(), 'crew-short-route-'));
  mkdirSync(join(home, 'state'));
  writeFileSync(join(home, '.env'), 'KEY=k\n');
  writeFileSync(join(home, 'crew.log'), 'a log line\n');
  const tracker = new FakeTracker()
    .table('i', []).table('c', []).table('w', []).table('s', [{ id: 'ship1', name: 'Test Ship' }])
    .schema('i', ['issue_id']).schema('c', []).schema('s', []);
  await tracker.start();
  const dir = join(home, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  const cfg = join(home, 'crew.yaml');
  writeFileSync(cfg, `ship:
  name: Test Ship
  agent: { bin: /bin/echo }
  stateDir: state
  logFile: ${join(home, 'crew.log')}
routes:
${ROUTES.map((route) => `  - route: ${route}
    enabled: true
    dir: ${dir}
    baseUrl: ${tracker.baseUrl}
    apiKeyFile: ${join(home, '.env')}
    apiKeyVar: KEY
    resolved:
      workspaceId: ws-1
      models: { issues: i, comments: c, crew: w }
      seats: { dev: d, design: g, qa: q }
      operator: o
      shipsModelId: s
`).join('')}`);
  const run = async (...args: string[]) => {
    const env: NodeJS.ProcessEnv = { ...process.env, ...CREW_ENV, CREW_CONFIG: cfg, HOME: home };
    delete env.CREW_LANE_ROLE;
    const child = spawn(process.execPath, [CREW, ...args], { env, cwd: home });
    let out = '';
    child.stdout.on('data', (d: Buffer) => { out += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { out += d.toString(); });
    const [code] = (await once(child, 'close')) as [number | null];
    // Times and ages differ between two runs of one command.
    return { code, out: out.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'TIME').replace(/\b\d+(\.\d+)?(ms|s)\b/g, 'AGE') };
  };
  return { run, stop: () => tracker.stop() };
}

test('log, status, poll, doctor and repos list treat a workspace alone as its issues route', async () => {
  const s = await ship();
  try {
    const commands = [['log'], ['status'], ['poll'], ['doctor', '--offline'], ['repos', 'list']];
    for (const short of ['paradium', 'paradium:pauldb']) {
      for (const command of commands) {
        // The first run of a command may say something once (a throttled warning).
        await s.run(...command, `${short}/issues`);
        const full = await s.run(...command, `${short}/issues`);
        const bare = await s.run(...command, short);
        assert.equal(bare.code, full.code, `${command.join(' ')} ${short}: ${bare.out}`);
        assert.equal(bare.out, full.out, `${command.join(' ')} ${short}`);
        assert.doesNotMatch(bare.out, /no route/);
      }
    }
    const missing = await s.run('status', 'acme');
    assert.equal(missing.code, 2, missing.out);
    assert.match(missing.out, /no route "acme" \(have: paradium\/issues, paradium:pauldb\/issues, acme\/support/);
    const byFlag = await s.run('projects', '--route', 'paradium');
    assert.doesNotMatch(byFlag.out, /no route/);
  } finally {
    await s.stop();
  }
});
