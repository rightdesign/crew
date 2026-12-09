// CREW-4481: a cycle that finds a toolchain signed out starts no other seat that uses it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Route, Ship } from '../src/config.ts';
import type { CycleDecision } from '../src/poll.ts';
import { State } from '../src/state.ts';
import { signedOutItem } from '../src/signed-out.ts';
import { stopPendingSeats } from '../src/toolchain-attention.ts';
import { FakeTracker, MODELS, SEATS, OPERATOR, crewRows, ticket } from './helpers/fake-tracker.ts';
import { CREW, CREW_ENV } from './helpers/crew-bin.ts';

delete process.env.CREW_API_KEY;
const exec = promisify(execFile);

test('`crew run` does not fall through to a seat on the toolchain it just found signed out', async () => {
  const t = await new FakeTracker()
    .table(MODELS.crew, crewRows())
    .table(MODELS.comments, [])
    .table(MODELS.issues, [
      ticket({ id: 'i1', issue_id: 'ISSUE-1', status: 'accepted', repo_id: 'repo-app' }),
      ticket({ id: 'i2', issue_id: 'ISSUE-2', status: 'fixed', repo_id: 'repo-app' }),
    ])
    .start();
  try {
    const home = mkdtempSync(join(tmpdir(), 'crew-4481-'));
    const repo = join(home, 'app');
    mkdirSync(repo);
    await exec('git', ['init', '-q', '-b', 'main', repo]);
    await exec('git', ['-C', repo, '-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init']);
    const fixture = new URL('./fixtures/signed-out-claude.jsonl', import.meta.url).pathname;
    const harness = join(home, 'claude.mjs');
    writeFileSync(harness, `#!${process.execPath}
import { readFileSync } from 'node:fs';
process.stdout.write(readFileSync(${JSON.stringify(fixture)}));
process.stdin.resume(); process.stdin.on('end', () => process.exit(1));
`, { mode: 0o755 });
    writeFileSync(join(home, '.env'), 'KEY=test-key\n');
    const cfg = join(home, 'crew.yaml');
    writeFileSync(cfg, `ship:
  name: Test Ship
  agent: { bin: ${harness} }
  stateDir: state
  logFile: ${join(home, 'crew.log')}
routes:
  - route: test/proj
    enabled: true
    baseUrl: ${t.baseUrl}
    apiKeyFile: ${join(home, '.env')}
    apiKeyVar: KEY
    repos:
      app: ${repo}
    resolved:
      workspaceId: ws-1
      models: { issues: ${MODELS.issues}, comments: ${MODELS.comments}, crew: ${MODELS.crew} }
      seats: { dev: ${SEATS.dev}, qa: ${SEATS.qa} }
      operator: ${OPERATOR}
      repoNames: { repo-app: app }
`);
    const env: NodeJS.ProcessEnv = { ...process.env, ...CREW_ENV, CREW_CONFIG: cfg };
    delete env.CREW_LANE_ROLE;
    delete env.CREW_API_KEY;
    const { stdout, stderr } = await exec(process.execPath, [CREW, 'run', 'test/proj', '--no-release'], { env, timeout: 60_000 });
    const out = `${stdout}${stderr}`;

    assert.match(out, /qa paused: toolchain claude is signed out/);
    assert.match(out, /dev skipped this cycle — toolchain claude is signed out/);
    assert.doesNotMatch(out, /falling through to dev/);
    const dev = t.row(MODELS.issues, 'i1')!;
    assert.equal(dev.status, 'accepted', out);
    assert.equal(dev.assignee_id ?? null, null, out);
  } finally { await t.stop(); }
});

test('`crew run` falls through to triage on the toolchain of triage\'s own ticket (CREW-4521)', async () => {
  const t = await new FakeTracker()
    .table(MODELS.crew, crewRows())
    .table(MODELS.comments, [])
    .table(MODELS.issues, [
      ticket({ id: 'i1', issue_id: 'ISSUE-1', status: 'fixed', repo_id: 'repo-app' }),
      ticket({ id: 'i2', issue_id: 'ISSUE-2', status: 'new', repo_id: 'repo-api', assignee_id: SEATS.triage }),
    ])
    .start();
  try {
    const home = mkdtempSync(join(tmpdir(), 'crew-4521-'));
    for (const name of ['app', 'api']) {
      const repo = join(home, name);
      mkdirSync(repo);
      await exec('git', ['init', '-q', '-b', 'main', repo]);
      await exec('git', ['-C', repo, '-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init']);
    }
    const fixture = new URL('./fixtures/signed-out-claude.jsonl', import.meta.url).pathname;
    const stub = (name: string, body: string): string => {
      const path = join(home, name);
      writeFileSync(path, `#!${process.execPath}\n${body}`, { mode: 0o755 });
      return path;
    };
    const signedOut = stub('claude.mjs', `import { readFileSync } from 'node:fs';
process.stdout.write(readFileSync(${JSON.stringify(fixture)}));
process.stdin.resume(); process.stdin.on('end', () => process.exit(1));
`);
    const started = join(home, 'other-started');
    const other = stub('other.mjs', `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(started)}, '');
process.exit(0);
`);
    writeFileSync(join(home, '.env'), 'KEY=test-key\n');
    const cfg = join(home, 'crew.yaml');
    writeFileSync(cfg, `ship:
  name: Test Ship
  agent: { bin: ${signedOut} }
  toolchains:
    other: { harness: claude, bin: ${other} }
  stateDir: state
  logFile: ${join(home, 'crew.log')}
routes:
  - route: test/proj
    enabled: true
    baseUrl: ${t.baseUrl}
    apiKeyFile: ${join(home, '.env')}
    apiKeyVar: KEY
    repos:
      app: ${join(home, 'app')}
      api: { dir: ${join(home, 'api')}, toolchain: other }
    resolved:
      workspaceId: ws-1
      models: { issues: ${MODELS.issues}, comments: ${MODELS.comments}, crew: ${MODELS.crew} }
      seats: { qa: ${SEATS.qa}, triage: ${SEATS.triage} }
      operator: ${OPERATOR}
      repoNames: { repo-app: app, repo-api: api }
`);
    const env: NodeJS.ProcessEnv = { ...process.env, ...CREW_ENV, CREW_CONFIG: cfg };
    delete env.CREW_LANE_ROLE;
    delete env.CREW_API_KEY;
    const { stdout, stderr } = await exec(process.execPath, [CREW, 'run', 'test/proj', '--no-release'], { env, timeout: 60_000 });
    const out = `${stdout}${stderr}`;

    assert.match(out, /qa paused: toolchain claude is signed out/);
    assert.ok(existsSync(started), out);
    assert.doesNotMatch(out, /triage paused/);
  } finally { await t.stop(); }
});

test('a pending seat with a ticket on another toolchain stays in line', async () => {
  const state = new State(mkdtempSync(join(tmpdir(), 'crew-4481-state-')));
  state.shipAttention().persist([signedOutItem('claude', 'sign in', new Date().toISOString())]);
  const ship = {
    agent: { bin: 'claude', model: 'm', maxThinkingTokens: 0 }, extraPath: '',
    toolchains: [{ name: 'codex', harness: 'codex', bin: 'codex', model: 'm', args: [], env: {} }],
  } as unknown as Ship;
  const route = {
    route: 'w/issues', hooks: {}, dir: '/tmp/w', repos: { api: '/tmp/w-api' }, repoOverrides: { api: { toolchain: 'codex' } },
    resolved: { seats: { dev: 'd', design: 'x', qa: 'q' }, repoNames: { 'repo-api': 'api' } },
  } as unknown as Route;
  const open = (id: string, needs_design: boolean, repo_id?: string) =>
    ({ id, issue_id: id, status: 'accepted', assignee_id: null, repo_id, needs_design, updated_at: 'u', created_at: 'c' });
  const decision = {
    selection: { pending: ['qa', 'dev', 'design'], ranks: {} },
    selectionInput: {
      tickets: [open('ISSUE-1', false, 'repo-api'), open('ISSUE-2', true)], comments: [], watermark: '1970-01-01',
      blocked: new Set(), holds: new Set(), seats: route.resolved!.seats,
    },
  } as unknown as CycleDecision;

  const dropped = await stopPendingSeats(state, ship, route, decision, { toolchain: 'claude', role: 'qa' }, ['qa'], async () => undefined);

  assert.deepEqual(decision.selection.pending, ['dev']);
  assert.deepEqual(dropped.map((d) => d.role), ['design']);
  assert.match(dropped[0]!.reason, /claude is signed out/);
});
