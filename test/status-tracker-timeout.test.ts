// CREW-4538: a tracker that accepts requests and never answers must not cost the status document.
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

/** Runs `status` against a server that answers `[]` unless `stalls` matches the request path. */
async function status(args: string[], stalls: RegExp): Promise<{ stdout: string; stderr: string; code: number | null }> {
  const home = mkdtempSync(join(tmpdir(), 'crew-status-stalled-'));
  mkdirSync(join(home, 'state'));
  const server = createServer((req, res) => {
    if (stalls.test(req.url ?? '')) return;
    res.setHeader('content-type', 'application/json');
    res.end('[]');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: home });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: home });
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
    dir: ${home}
    baseUrl: http://127.0.0.1:${port}
    apiKeyFile: ${join(home, '.env')}
    apiKeyVar: KEY
    resolved:
      workspaceId: ws-1
      projectId: p-1
      shipsModelId: ships-model
      models: { issues: i, comments: c, crew: w }
      seats: { dev: d, design: g, qa: q }
      operator: o
`);
  const env: NodeJS.ProcessEnv = { ...process.env, ...CREW_ENV, CREW_CONFIG: cfg, HOME: home, CREW_STATUS_TRACKER_TIMEOUT_MS: '1500' };
  const child = spawn(process.execPath, [CREW, 'status', ...args], { env });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
  child.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
  // The bug is a command that never ends; fail the test rather than hang with it.
  const killer = setTimeout(() => child.kill('SIGKILL'), 20_000);
  const [code] = (await once(child, 'close')) as [number | null];
  clearTimeout(killer);
  server.closeAllConnections();
  server.close();
  return { stdout, stderr, code };
}

// Every request, then only a later one whose failure `status` swallows into an empty list.
for (const [what, stalls] of [['every request', /./], ['only the Ships table', /ships-model/]] as const) {
  test(`--json writes the document when the tracker never answers ${what}`, async () => {
    const r = await status(['--json'], stalls);
    assert.equal(r.code, 0, r.stderr);
    const doc = JSON.parse(r.stdout) as {
      tracker: { read: boolean; readAt: unknown; omitted: string[]; error?: string };
    } & Record<string, unknown>;
    assert.equal(doc.tracker.read, false);
    assert.equal(doc.tracker.readAt, null);
    assert.match(doc.tracker.error ?? '', /did not answer within 1\.5s/);
    assert.ok(doc.tracker.omitted.includes('todo') && doc.tracker.omitted.includes('ships'));
    // Left out, never empty.
    assert.ok(!('todo' in doc) && !('ships' in doc));
  });

  test(`the text form prints when the tracker never answers ${what}`, async () => {
    const r = await status([], stalls);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Test Ship · test\/proj/);
    assert.match(r.stdout, /tracker:\s+could not be read: .*did not answer within 1\.5s/);
  });
}
