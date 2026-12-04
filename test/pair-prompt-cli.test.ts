// CREW-4232: a Pair session gets its persona alone, so `crew agents prompt pair` names the Operator.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CREW, CREW_ENV } from './helpers/crew-bin.ts';

async function promptFor(role: string, issueColumns: string[], userId: string | null): Promise<string> {
  const server = createServer((req, res) => {
    const path = new URL(req.url!, 'http://x').pathname;
    const body = path === '/api/data-models/i' ? { id: 'i', fields: issueColumns.map((columnName) => ({ columnName })) }
      : path === '/api/data-models/c' ? { id: 'c', fields: [] }
        : path === '/api/data-models/w/records/o' ? { id: 'o', user_id: userId }
          : [];
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(body));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const home = mkdtempSync(join(tmpdir(), 'crew-pp-'));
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
    worktreePrefix: proj-issue-
    baseUrl: http://127.0.0.1:${(server.address() as AddressInfo).port}
    apiKeyFile: ${join(home, '.env')}
    apiKeyVar: KEY
    resolved:
      workspaceId: ws-1
      models: { issues: i, comments: c, crew: w }
      seats: { dev: d, design: g, qa: q }
      operator: o
`);
    const child = spawn(process.execPath, [CREW, 'agents', 'prompt', role, 'test/proj'], {
      env: { ...process.env, ...CREW_ENV, CREW_CONFIG: cfg }, timeout: 60_000,
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const [status] = await once(child, 'close');
    assert.equal(status, 0, err);
    return out;
  } finally {
    server.close();
  }
}

test('the Pair prompt names the Operator column and row id when the row has a User', async () => {
  const out = await promptFor('pair', ['title', 'operator_id'], 'user-1');
  assert.match(out, /## Filing a new ticket[\s\S]*- `operator_id`: `o` /);
});

test('the Pair prompt says nothing of the Operator without the column or the User', async () => {
  assert.doesNotMatch(await promptFor('pair', ['title'], 'user-1'), /operator_id/);
  assert.doesNotMatch(await promptFor('pair', ['title', 'operator_id'], null), /operator_id/);
});
