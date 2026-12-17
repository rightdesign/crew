// CREW-4483: a refused (or otherwise unreadable) tracker must not cost the status document, which is
// where the local attention items that explain the refusal are.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CREW, CREW_ENV } from './helpers/crew-bin.ts';
import { State } from '../src/state.ts';
import { raiseShipAttention } from '../src/ship-attention.ts';
import { Emitter } from '../src/events.ts';
import { rememberTicketTags } from '../src/ticket-tags.ts';
import { routeSlug } from '../src/config.ts';

// `broken` leaves the route unconfigurable instead (CREW-4533): no key to read, or no resolved ids.
async function refused(args: string[], broken?: 'key' | 'ids', seed?: (stateDir: string) => void): Promise<{ stdout: string; stderr: string; code: number | null }> {
  const home = mkdtempSync(join(tmpdir(), 'crew-status-refused-'));
  mkdirSync(join(home, 'state'));
  // What the cycle leaves behind when the tracker refuses a route.
  await raiseShipAttention({ state: new State(join(home, 'state')), emit: new Emitter({ route: 'test/proj', console: () => {} }) }, {
    kind: 'route_stopped', key: 'route_stopped:test/proj', message: 'the tracker refused the key',
    since: '2026-01-01T00:00:00Z', remedy: { action: 'sign_in', route: 'test/proj' },
  });
  seed?.(join(home, 'state'));
  const server = createServer((_req, res) => {
    res.statusCode = 401;
    res.setHeader('content-type', 'application/json');
    res.end('{"message":"Unauthorized"}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: home });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: home });
  writeFileSync(join(home, '.env'), broken === 'key' ? 'OTHER=k\n' : 'KEY=k\n');
  const cfg = join(home, 'crew.yaml');
  writeFileSync(cfg, `ship:
  name: Test Ship
  agent: { bin: /bin/echo }
  stateDir: state
  logFile: ${join(home, 'crew.log')}
routes:
  - route: test/proj
    enabled: true
    dir: ${home}
    baseUrl: http://127.0.0.1:${port}
    apiKeyFile: ${join(home, '.env')}
    apiKeyVar: KEY
${broken === 'ids' ? '' : `    resolved:
      workspaceId: ws-1
      projectId: p-1
      shipsModelId: s
      models: { issues: i, comments: c, crew: w }
      seats: { dev: d, design: g, qa: q }
      operator: o
`}`);
  const env: NodeJS.ProcessEnv = { ...process.env, ...CREW_ENV, CREW_CONFIG: cfg, HOME: home };
  delete env.CREW_API_KEY; // the ambient key is the fallback for a missing one
  const child = spawn(process.execPath, [CREW, 'status', ...args], { env });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
  child.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
  const [code] = (await once(child, 'close')) as [number | null];
  server.close();
  return { stdout, stderr, code };
}

test('--json still writes the document when the tracker refuses the key, and says the read failed', async () => {
  const r = await refused(['--json']);
  assert.equal(r.code, 0, r.stderr);
  const doc = JSON.parse(r.stdout) as {
    ship: { attention: { kind: string; remedy?: { action: string } }[] };
    tracker: { read: boolean; readAt: unknown; omitted: string[]; error?: string };
  } & Record<string, unknown>;
  assert.equal(doc.tracker.read, false);
  assert.equal(doc.tracker.readAt, null);
  assert.match(doc.tracker.error ?? '', /401|Unauthorized/);
  assert.ok(doc.tracker.omitted.includes('todo') && doc.tracker.omitted.includes('ships'));
  // Left out, never empty: an empty `todo` would read as "nothing is waiting on you".
  assert.ok(!('todo' in doc) && !('ships' in doc));
  assert.equal(doc.ship.attention.find((i) => i.kind === 'route_stopped')?.remedy?.action, 'sign_in');
});

test('the text form still prints when the tracker refuses the key', async () => {
  const r = await refused([]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Test Ship · test\/proj/);
  assert.match(r.stdout, /tracker:\s+could not be read/);
});

// CREW-4533: a monitor drops the output of a failed command, and reads `ship.attention`, so a route
// that cannot be configured answers with the same document shape.
for (const [broken, why] of [['key', /KEY/], ['ids', /no resolved ids/]] as const) {
  for (const light of [[], ['--no-tracker']]) {
    test(`--json ${light.join(' ')} writes the document for a route with missing ${broken}`, async () => {
      const r = await refused(['--json', ...light], broken);
      assert.equal(r.code, 0, r.stderr);
      const doc = JSON.parse(r.stdout) as {
        version: number;
        ship: { stateDir: string; attention: { kind: string }[] };
        route: { name: string; enabled: boolean };
        tracker: { read: boolean; error?: string };
      } & Record<string, unknown>;
      assert.equal(doc.version, 1);
      assert.ok(doc.ship.stateDir.endsWith('state'));
      assert.ok(doc.ship.attention.some((i) => i.kind === 'route_stopped'), r.stdout);
      assert.deepEqual([doc.route.name, doc.route.enabled], ['test/proj', true]);
      assert.equal(doc.tracker.read, false);
      assert.match(doc.tracker.error ?? '', why);
      assert.ok(!('todo' in doc) && !('ships' in doc));
    });
  }

  test(`the text form prints for a route with missing ${broken}`, async () => {
    const r = await refused([], broken);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Test Ship · test\/proj/);
    assert.match(r.stdout, /tracker:\s+could not be read/);
    assert.match(r.stdout, /the tracker refused the key/);
  });
}

// CREW-4929: the passed-over ticket is stored by its issue_id; a person reads its tag.
for (const [tag, shown] of [['ADS-6796', 'ADS-6796'], [null, 'ISSUE-138']] as const) {
  test(`status shows a passed-over ticket as ${shown}`, async () => {
    const seed = (stateDir: string) => {
      rememberTicketTags(stateDir, routeSlug('test/proj'), [{ issue_id: 'ISSUE-138', issue_tag: tag }]);
      new State(stateDir).fairness('test/proj').record(1, 'ISSUE-138', false);
    };
    const text = await refused([], undefined, seed);
    assert.match(text.stdout, new RegExp(`waiting: ${shown} for `));
    const json = await refused(['--json'], undefined, seed);
    assert.equal((JSON.parse(json.stdout) as { route: { waiting: { ticket: string } } }).route.waiting.ticket, shown);
  });
}
