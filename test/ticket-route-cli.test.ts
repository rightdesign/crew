// CREW-4270: `crew footprint`, `crew ask` and `crew sync` run without a route on a ship with several, through the real CLI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CREW, CREW_ENV } from './helpers/crew-bin.ts';
import { FakeTracker } from './helpers/fake-tracker.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'pipe' });

/** A repository with a remote, so `crew sync` has something to compare. */
function checkout(home: string, name: string): string {
  const origin = join(home, `${name}-origin`);
  mkdirSync(origin);
  git(origin, 'init', '-q', '-b', 'main');
  git(origin, 'commit', '-q', '--allow-empty', '-m', 'init');
  const dir = join(home, name);
  git(home, 'clone', '-q', origin, dir);
  return dir;
}

async function ship(tickets: Array<Array<{ id: string; issue_id: string }>>) {
  const home = mkdtempSync(join(tmpdir(), 'crew-ticket-route-'));
  mkdirSync(join(home, 'state'));
  writeFileSync(join(home, '.env'), 'KEY=k\n');
  const trackers: FakeTracker[] = [];
  const routes: string[] = [];
  for (const [i, rows] of tickets.entries()) {
    const t = new FakeTracker()
      .table('i', rows.map((r) => ({ ...r, status: 'in_progress', updated_at: '2026-12-01T00:00:00Z' })))
      .table('c', []).table('w', []);
    await t.start();
    trackers.push(t);
    routes.push(`  - route: r${i}/issues
    enabled: true
    dir: ${checkout(home, `repo${i}`)}
    baseUrl: ${t.baseUrl}
    apiKeyFile: ${join(home, '.env')}
    apiKeyVar: KEY
    resolved:
      workspaceId: ws-${i}
      models: { issues: i, comments: c, crew: w }
      seats: { dev: d, design: g, qa: q }
      operator: o
`);
  }
  const cfg = join(home, 'crew.yaml');
  writeFileSync(cfg, `ship:
  name: Test Ship
  agent: { bin: /bin/echo }
  stateDir: state
  logFile: ${join(home, 'crew.log')}
routes:
${routes.join('')}`);
  const run = async (...args: string[]) => {
    const env: NodeJS.ProcessEnv = { ...process.env, ...CREW_ENV, CREW_CONFIG: cfg, HOME: home };
    delete env.CREW_LANE_ROLE;
    const child = spawn(process.execPath, [CREW, ...args], { env, cwd: home });
    let out = '';
    child.stdout.on('data', (d: Buffer) => { out += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { out += d.toString(); });
    const [code] = (await once(child, 'close')) as [number | null];
    return { code, out };
  };
  return { trackers, run, stop: () => Promise.all(trackers.map((t) => t.stop())) };
}

test('footprint with no route finds the ticket on whichever route has it', async () => {
  const s = await ship([[], [{ id: 't1', issue_id: 'ISSUE-12' }]]);
  try {
    const r = await s.run('footprint', '12', 'src/a.ts', '--dry-run');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /would record a footprint of 1 file\(s\)/);
  } finally { await s.stop(); }
});

test('ask with no route gets past routing on a multi-route ship', async () => {
  const s = await ship([[], [{ id: 't1', issue_id: 'ISSUE-12' }]]);
  try {
    const r = await s.run('ask', '12', '--question', 'Which way?', '--dry-run');
    assert.equal(r.code, 0, r.out);
    assert.doesNotMatch(r.out, /no route|name one/);
  } finally { await s.stop(); }
});

test('a ticket number open on two routes is refused, not guessed', async () => {
  const s = await ship([[{ id: 't0', issue_id: 'ISSUE-12' }], [{ id: 't1', issue_id: 'ISSUE-12' }]]);
  try {
    const r = await s.run('footprint', '12', 'src/a.ts', '--dry-run');
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /more than one route \(r0\/issues, r1\/issues\)/);
    const named = await s.run('footprint', 'r1/issues', '12', 'src/a.ts', '--dry-run');
    assert.equal(named.code, 0, named.out);
  } finally { await s.stop(); }
});

test('footprint with no route also works on a one-route ship', async () => {
  const s = await ship([[{ id: 't0', issue_id: 'ISSUE-12' }]]);
  try {
    const r = await s.run('footprint', '12', '--dry-run');
    assert.equal(r.code, 0, r.out);
  } finally { await s.stop(); }
});

test('sync with no route syncs every route\'s checkout', async () => {
  const s = await ship([[], []]);
  try {
    const r = await s.run('sync', '--dry-run');
    assert.equal(r.code, 0, r.out);
    assert.doesNotMatch(r.out, /name one/);
    assert.match(r.out, /2 base branch\(es\) checked/);
  } finally { await s.stop(); }
});
