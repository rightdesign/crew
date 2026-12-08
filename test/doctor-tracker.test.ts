// CREW-4382: `crew doctor` reports a route it cannot read from the tracker, through the real CLI.
import { REMEDY_ACTIONS } from '../src/remedy.ts';
import type { DoctorProblem } from '../src/doctor-problems.ts';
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

const RESOLVED = `    resolved:
      workspaceId: ws-1
      models: { issues: i, comments: c, crew: w }
      seats: { dev: d, design: g, qa: q }
      operator: o
`;

async function doctor(args: string[], o: { baseUrl?: string; resolved?: boolean; key?: boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'crew-doctor-tracker-'));
  const checkout = join(home, 'project');
  mkdirSync(checkout);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: checkout });
  writeFileSync(join(home, '.env'), 'KEY=k\n');
  const cfg = join(home, 'crew.yaml');
  writeFileSync(cfg, `ship:
  name: Test Ship
  agent: { bin: /bin/echo }
  stateDir: state
  logFile: ${join(home, 'crew.log')}
routes:
  - route: test/proj
    enabled: true
    dir: ${checkout}
    baseUrl: ${o.baseUrl ?? 'http://127.0.0.1:1'}
${o.key === false ? '' : `    apiKeyFile: ${join(home, '.env')}\n    apiKeyVar: KEY\n`}${o.resolved === false ? '' : RESOLVED}`);
  const child = spawn(process.execPath, [CREW, 'doctor', ...args], {
    // A lane run exports its own key, which would stand in for the one a case leaves out.
    env: { ...process.env, ...CREW_ENV, CREW_CONFIG: cfg, HOME: home, CREW_API_KEY: '' }, cwd: home, timeout: 60_000,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
  child.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
  const [code] = (await once(child, 'close')) as [number | null];
  return { code, stdout, out: stdout + stderr };
}

const STACK = /^\s+at /m;
type Report = { problems: Array<{ kind: string; severity: string; message: string; remedy?: string }> };

test('a route with no resolved ids is a blocker in the report, and the other checks still run', async () => {
  const r = await doctor(['--verbose'], { resolved: false });
  assert.doesNotMatch(r.out, STACK, r.out);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /tracker: +BLOCKER .*has no resolved ids.*crew connect/);
  assert.match(r.out, /git: +OK/);
  assert.match(r.out, /contract: +consistent/);
  assert.match(r.out, /verdict: needs action/);
});

test('a tracker that does not answer is a blocker in the report, and the other checks still run', async () => {
  const r = await doctor(['--verbose']);
  assert.doesNotMatch(r.out, STACK, r.out);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /tracker: +BLOCKER .*http:\/\/127\.0\.0\.1:1 failed \(fetch failed: /);
  assert.match(r.out, /git: +OK/);
  assert.match(r.out, /verdict: needs action/);
  // Nothing may read as passed when it was never checked.
  assert.doesNotMatch(r.out, /seat vendor: +OK|authorship: /);
});

test('a tracker that stops answering part-way is reported rather than thrown', async () => {
  let requests = 0;
  const server = createServer((_req, res) => {
    if (requests++ === 0) { res.setHeader('content-type', 'application/json'); res.end('[]'); return; }
    res.statusCode = 500;
    res.end('boom');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const r = await doctor(['--verbose'], { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
    assert.doesNotMatch(r.out, STACK, r.out);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /tracker: +BLOCKER /);
    assert.match(r.out, /git: +OK/);
  } finally { server.close(); }
});

for (const args of [['--verbose'], ['--json']]) {
  test(`a route with no API key is named as that (${args[0]})`, async () => {
    const r = await doctor(args, { key: false });
    assert.doesNotMatch(r.out, STACK, r.out);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /no API key/);
    assert.doesNotMatch(r.out, /a request to the tracker/);
  });
}

for (const c of [
  { name: 'no resolved ids', args: ['--json'], resolved: false, kind: 'route_not_connected' },
  { name: 'no resolved ids, offline', args: ['--json', '--offline'], resolved: false, kind: 'route_not_connected' },
  { name: 'unreachable tracker', args: ['--json'], resolved: true, kind: 'tracker_unreachable' },
]) {
  test(`--json lists a problem for ${c.name}`, async () => {
    const r = await doctor(c.args, { resolved: c.resolved });
    assert.doesNotMatch(r.out, STACK, r.out);
    assert.equal(r.code, 1, r.out);
    const hit = (JSON.parse(r.stdout) as Report).problems.find((p) => p.kind === c.kind);
    assert.equal(hit?.severity, 'blocker', r.stdout);
    assert.ok(hit?.remedy);
  });
}

test('--json --offline does not ask the tracker', async () => {
  const r = await doctor(['--json', '--offline']);
  assert.doesNotMatch(r.stdout, /tracker_unreachable/);
});

test('--json gives every problem a remedy action and no command in its message; the text report names the command (CREW-4035)', async () => {
  const json = await doctor(['--json'], { resolved: false });
  const problems = (JSON.parse(json.stdout) as { problems: DoctorProblem[] }).problems;
  assert.ok(problems.length > 0);
  for (const p of problems) {
    assert.ok((REMEDY_ACTIONS as readonly string[]).includes(p.remedy.action), JSON.stringify(p));
    assert.doesNotMatch(p.message, /run `crew/i);
  }
  const hit = problems.find((p) => p.kind === 'route_not_connected')!;
  assert.deepEqual(hit.blocks, { scope: 'route', route: 'test/proj' });
  assert.equal(hit.remedyText, 'run `crew connect test/proj`');
  const text = await doctor([], { resolved: false });
  assert.match(text.out, /run `crew connect test\/proj`/);
});
