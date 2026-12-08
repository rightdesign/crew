// CREW-4486: a connect that stops for a choice keeps the release row it created for the next run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { resolvedPathFor } from '../src/config.ts';
import { connectArgs, mockTracker, runConnect, tempShip, type CrewRow, type Mock, type Ship } from './helpers/connect-cli.ts';

const linked = (id: string): CrewRow => ({ id, name: id, agent_id: 'agent-Developer', ship_id: 'ship1' });
const ship = (url: string): Ship => tempShip(url, `  - route: ws/issues\n    baseUrl: "${url}"\n    apiKey: k1\n    repos: {}\n`);
const path = (s: Ship) => resolvedPathFor(s.stateDir, 'ws/issues');
const args = (url: string, extra: string[] = []) => connectArgs('ws/issues', url, ['--key', 'k1', ...extra]);
const releaseRows = (m: Mock) => m.crew.filter((r) => r.name === 'Release agent');

async function stopTwiceThenAnswer(m: Mock, s: Ship): Promise<void> {
  for (let i = 0; i < 2; i++) {
    const r = await runConnect(args(m.url), s);
    assert.equal(r.code, 3, r.stderr + r.stdout);
  }
  const done = await runConnect(args(m.url, ['--choose', 'seat.dev=d2']), s);
  assert.equal(done.code, 0, done.stderr + done.stdout);
}

test('re-running a first connect that stopped for a choice creates one release row', { timeout: 120000 }, async () => {
  const m = await mockTracker({ crew: [linked('d1'), linked('d2')] });
  try {
    const s = ship(m.url);
    await stopTwiceThenAnswer(m, s);
    assert.equal(releaseRows(m).length, 1);
    assert.equal(JSON.parse(readFileSync(path(s), 'utf8')).releaseSeat, releaseRows(m)[0]!.id);
    assert.ok(!existsSync(`${path(s)}.release-seat`), 'the pending id is dropped once the resolved file holds it');
  } finally { await m.close(); }
});

test('a stored release row that is gone is replaced once, however often connect stops', { timeout: 120000 }, async () => {
  const m = await mockTracker({ crew: [linked('d1'), linked('d2')] });
  try {
    const s = ship(m.url);
    mkdirSync(dirname(path(s)), { recursive: true });
    writeFileSync(path(s), JSON.stringify({ workspaceId: 'w1', projectId: 'p-issues', models: { issues: 'p:Issues', comments: 'p:Comments', crew: 'p:Crew' }, seats: {}, releaseSeat: 'gone', operator: 'h1' }));
    await stopTwiceThenAnswer(m, s);
    assert.equal(releaseRows(m).length, 1);
    assert.equal(JSON.parse(readFileSync(path(s), 'utf8')).releaseSeat, releaseRows(m)[0]!.id);
  } finally { await m.close(); }
});
