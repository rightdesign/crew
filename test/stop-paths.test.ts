// CREW-4037: every audited stop raises an attention item and clears it once the condition ends.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { State } from '../src/state.ts';
import { Emitter, eventFileFor } from '../src/events.ts';
import type { Route, Ship } from '../src/config.ts';
import type { CycleDecision } from '../src/poll.ts';
import { openShipAttention, type ShipAttentionItem } from '../src/ship-attention.ts';
import { runFleetPass, checkoutForRun, clearRestoredCheckouts, type RunFleetPassOptions } from '../src/daemon.ts';
import { releaseStopVerdict } from '../src/failure-fault.ts';
import { runRelease } from '../src/release-run.ts';
import { parseRepoConfig, resolveRepoConfig } from '../src/repo-config.ts';
import { DEFAULT_CONTRACT } from '../src/contract.ts';
import type { Ticket } from '../src/tracker.ts';
import { FakeTracker, MODELS, SEATS, OPERATOR, crewRows, ticket } from './helpers/fake-tracker.ts';
import { CREW, CREW_ENV } from './helpers/crew-bin.ts';

delete process.env.CREW_API_KEY;
const exec = promisify(execFile);

const noCommand = (items: ShipAttentionItem[]): void => {
  for (const i of items) {
    assert.doesNotMatch(i.message, /`crew\b|\brun crew\b|\(crew\b|\bgit (?:push|pull|reset|fetch|checkout|clone|merge|rebase|tag|worktree|rev-parse|log|status)\b/, `${i.kind} names a command`);
  }
};

function fakeRoute(name: string): Route {
  return {
    route: name, enabled: true, dir: '/tmp/does-not-matter', repos: {}, baseUrl: 'http://127.0.0.1:1', apiKey: 'sk',
    hooks: {}, labels: {}, release: {}, repoOverrides: {}, branch: {},
    resolved: { workspaceId: 'ws', models: { issues: 'i', comments: 'c', crew: 'w' }, seats: {}, operator: 'o', holds: [] },
  } as unknown as Route;
}

function decision(pending: CycleDecision['selection']['pending']): CycleDecision {
  return {
    tickets: [], comments: [], roster: {}, ships: [], blocked: new Set(), info: {}, sweep: [], epicSync: [], stranded: [],
    selection: { pending, selected: pending[0] ?? null, ranks: {}, reasons: {} }, actionable: {},
    watermark: '2026-08-01T00:00:00Z', selectionInput: {}, attention: {}, unroutable: [],
  } as unknown as CycleDecision;
}

function daemonRig(routes: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'crew-stop-'));
  const state = new State(dir);
  const ship = { name: 's', platform: 'darwin', agent: { bin: 'claude' }, stateDir: dir, logFile: join(dir, 'crew.log'), userAgent: 'u' } as unknown as Ship;
  const base = {
    routes: routes.map(fakeRoute), ship, state, maxConcurrentAgents: 5, inFlight: new Set<Promise<void>>(),
    newEmitter: (r: Route) => new Emitter({ route: r.route, eventFile: eventFileFor(dir), logFile: ship.logFile, console: () => {} }),
  };
  const pass = async (o: Partial<RunFleetPassOptions>) => {
    await runFleetPass({ ...base, decide: async () => decision(['dev']), spawnRoleAgent: async () => {}, ...o });
    await Promise.all([...base.inFlight]);
  };
  return { dir, state, ship, base, pass, open: () => openShipAttention(state) };
}

test('a ship-fault run failure raises a blocking item, and the next good run clears it', async () => {
  const r = daemonRig(['a/issues']);
  await r.pass({ spawnRoleAgent: async () => { throw new Error('ENOSPC: no space left on device'); } });
  const [item] = r.open();
  assert.equal(item?.kind, 'run_failed');
  assert.deepEqual(item?.blocks, { scope: 'seat', route: 'a/issues', role: 'dev' });
  noCommand(r.open());
  await r.pass({});
  assert.deepEqual(r.open(), []);
});

test('a ticket-fault run failure raises nothing', async () => {
  const r = daemonRig(['a/issues']);
  await r.pass({ spawnRoleAgent: async () => { throw new Error('expected 3 to equal 4'); } });
  assert.deepEqual(r.open(), []);
});

test('a route whose cycle cannot be decided is raised, and cleared once it is; the other route carries on', async () => {
  const r = daemonRig(['a/issues', 'b/issues']);
  const refused = Object.assign(new Error('GET /tickets -> 401'), { status: 401 });
  await r.pass({ decide: async (ctx) => { if (ctx.route.route === 'a/issues') throw refused; return decision([]); } });
  const [item] = r.open();
  assert.equal(item?.key, 'route_stopped:a/issues');
  assert.equal(item?.remedy.action, 'sign_in');
  assert.deepEqual(item?.blocks, { scope: 'route', route: 'a/issues' });
  noCommand(r.open());
  await r.pass({ decide: async () => decision([]) });
  assert.deepEqual(r.open(), []);
});

test('a single-route ship raises the same item when its cycle fails', async () => {
  const r = daemonRig(['a/issues']);
  await assert.rejects(r.pass({ decide: async () => { throw new Error('bad mapping'); } }), /bad mapping/);
  assert.equal(r.open()[0]?.key, 'route_stopped:a/issues');
  await r.pass({ decide: async () => decision([]) });
  assert.deepEqual(r.open(), []);
});

test('a checkout that cannot be cloned is raised, and cleared once the checkout is there', async () => {
  const r = daemonRig(['a/issues']);
  const route = r.base.routes[0]!;
  const dir = join(r.dir, 'checkout');
  const target = { name: 'app', dir, remote: 'o/app' };
  const emit = r.base.newEmitter(route);
  const ok = await checkoutForRun({ state: r.state, emit, route, ship: r.ship }, target, () => { throw new Error('git@github.com: Permission denied (publickey).'); });
  assert.equal(ok, false);
  assert.equal(r.open()[0]?.key, 'checkout_failed:a/issues/app');
  noCommand(r.open());
  const withRepo = { ...route, repos: { app: dir } } as Route;
  clearRestoredCheckouts(r.state, withRepo);
  assert.equal(r.open().length, 1, 'still missing');
  mkdirSync(join(dir, '.git'), { recursive: true });
  clearRestoredCheckouts(r.state, withRepo);
  assert.deepEqual(r.open(), []);
});

function releaseProject(hooks = '') {
  const dir = mkdtempSync(join(tmpdir(), 'crew-stoprel-'));
  const g = (...a: string[]) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t'); g('config', 'user.name', 'T');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'p', version: '1.2.3' }, null, 2));
  const yaml = `version: 1\nhooks:\n  deploy: "true"\n${hooks}`;
  writeFileSync(join(dir, '.crew.yaml'), yaml);
  g('add', '.'); g('commit', '-qm', 'base'); g('tag', '-a', 'v1.2.3', '-m', 'Release v1.2.3');
  g('checkout', '-qb', 'issue-7');
  writeFileSync(join(dir, 'feature.txt'), 'x'); g('add', '.');
  g('commit', '-qm', 'built it\n\nChangelog: Starred records\nBump: minor');
  g('checkout', '-q', 'main');
  return { dir, g, repo: resolveRepoConfig(parseRepoConfig(yaml, '.crew.yaml'), undefined, dir) };
}

test('a refused base push is the ship\'s stop', async () => {
  const { dir, g, repo } = releaseProject();
  const bare = mkdtempSync(join(tmpdir(), 'crew-stopbare-'));
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  g('remote', 'add', 'origin', bare);
  g('push', '-q', 'origin', 'main');
  writeFileSync(join(bare, 'hooks', 'pre-receive'), '#!/bin/sh\necho refused >&2\nexit 1\n', { mode: 0o755 });
  const out = await runRelease({
    cwd: dir, repo, contract: DEFAULT_CONTRACT, dryRun: false,
    tickets: [{ id: '7', issue_id: 'ISSUE-7', status: 'verified' } as unknown as Ticket],
    emit: new Emitter({ route: 'c', console: () => {}, cycleId: 'C' }),
  });
  const verdict = releaseStopVerdict(out, { route: 'a/issues', repo: 'app' });
  assert.ok(typeof verdict === 'object', `expected an item for ${out.stopped}`);
  assert.equal(verdict.raise.key, 'release_stopped:a/issues/app');
  assert.deepEqual(verdict.raise.blocks, { scope: 'release', route: 'a/issues', repo: 'app' });
  noCommand([verdict.raise]);
});

test('the verdict clears on a release that got through and keeps an item it cannot judge', () => {
  const where = { route: 'a/issues', repo: 'app' };
  assert.equal(releaseStopVerdict({}, where), 'clear');
  assert.equal(releaseStopVerdict({ stopped: 'tests failed', hookFailure: { hook: 'test', tail: 'not ok 1' } }, where), 'clear');
  assert.equal(releaseStopVerdict({ stopped: 'previous deploy failed on this commit' }, where), 'keep');
});

/** A whole ship against the fake tracker, run through the real CLI. */
async function shipWith(tracker: FakeTracker, repos: Record<string, string>, routeExtra = '') {
  const home = mkdtempSync(join(tmpdir(), 'crew-stopcli-'));
  writeFileSync(join(home, '.env'), 'KEY=test-key\n');
  const cfg = join(home, 'crew.yaml');
  writeFileSync(cfg, `ship:
  name: Test Ship
  agent: { bin: /bin/echo }
  stateDir: state
  logFile: ${join(home, 'crew.log')}
routes:
  - route: test/proj
    enabled: true
    baseUrl: ${tracker.baseUrl}
    apiKeyFile: ${join(home, '.env')}
    apiKeyVar: KEY
    repos:
${Object.entries(repos).map(([n, d]) => `      ${n}: ${d}`).join('\n')}
${routeExtra}    resolved:
      workspaceId: ws-1
      models: { issues: ${MODELS.issues}, comments: ${MODELS.comments}, crew: ${MODELS.crew} }
      seats: { dev: ${SEATS.dev}, design: ${SEATS.design}, qa: ${SEATS.qa} }
      operator: ${OPERATOR}
      repoNames: { ${Object.keys(repos).map((n) => `repo-${n}: ${n}`).join(', ')} }
`);
  // The lane guard refuses `release` from an agent session; this config, state and tracker are all throwaway.
  const env: NodeJS.ProcessEnv = { ...process.env, ...CREW_ENV, CREW_CONFIG: cfg };
  delete env.CREW_LANE_ROLE;
  delete env.CREW_API_KEY;
  const crew = async (...args: string[]): Promise<string> => {
    const { stdout, stderr } = await exec(process.execPath, [CREW, ...args], { env, timeout: 60_000 })
      .catch((e: { stdout: string; stderr: string }) => e);
    return `${stdout}${stderr}`;
  };
  const items = async (): Promise<ShipAttentionItem[]> => {
    const { stdout } = await exec(process.execPath, [CREW, 'status', 'test/proj', '--json'], { env, timeout: 60_000 });
    return (JSON.parse(stdout) as { ship: { attention: ShipAttentionItem[] } }).ship.attention;
  };
  return { home, crew, items };
}

const table = (issues: ReturnType<typeof ticket>[]) =>
  new FakeTracker().table(MODELS.crew, crewRows()).table(MODELS.comments, []).table(MODELS.issues, issues);

test('verified tickets with no repository on a multi-repository route make one item naming them', async () => {
  const t = await table([
    ticket({ id: 'i1', issue_id: 'ISSUE-1', status: 'verified' }),
    ticket({ id: 'i2', issue_id: 'ISSUE-2', status: 'verified' }),
  ]).start();
  try {
    const s = await shipWith(t, { a: releaseProject().dir, b: releaseProject().dir });
    const out = await s.crew('release', 'test/proj');
    const items = (await s.items()).filter((i) => i.kind === 'tickets_unplaceable');
    assert.equal(items.length, 1, out);
    assert.match(items[0]!.message, /ISSUE-1/);
    assert.match(items[0]!.message, /ISSUE-2/);
    assert.equal(items[0]!.blocks, undefined);
    assert.equal(items[0]!.remedy.action, 'none');
    assert.match(items[0]!.remedy.detail!, /Repo field/);
    noCommand(items);
    for (const id of ['i1', 'i2']) t.row(MODELS.issues, id)!.status = 'closed_deployed';
    await s.crew('release', 'test/proj');
    assert.deepEqual((await s.items()).filter((i) => i.kind === 'tickets_unplaceable'), []);
  } finally { await t.stop(); }
});

test('a release hook this ship has no tool for raises a blocking item, cleared once the hook runs', async () => {
  const t = await table([ticket({ id: 'i7', issue_id: 'ISSUE-7', status: 'verified', repo_id: 'repo-app' })]).start();
  try {
    const p = releaseProject('  test: "crew-no-such-tool-4037"\n');
    const s = await shipWith(t, { app: p.dir });
    const out = await s.crew('release', 'test/proj');
    // One fault, one item: `hook_missing` already says it, so no `release_stopped` beside it.
    const stopped = (await s.items()).filter((i) => i.blocks?.scope === 'release');
    assert.deepEqual(stopped.map((i) => i.kind), ['hook_missing'], out);
    assert.equal(stopped[0]!.remedy.action, 'locate_tool');
    assert.equal(stopped[0]!.blocks?.scope, 'release');
    noCommand(stopped);
    writeFileSync(join(p.dir, '.crew.yaml'), readFileSync(join(p.dir, '.crew.yaml'), 'utf8').replace('crew-no-such-tool-4037', 'true'));
    p.g('commit', '-qam', 'fix the hook');
    const again = await s.crew('release', 'test/proj');
    assert.deepEqual((await s.items()).filter((i) => i.blocks?.scope === 'release'), [], again);
  } finally { await t.stop(); }
});

test('a release phase that cannot run for a reason no ticket owns is raised', async () => {
  const t = await table([ticket({ id: 'i7', issue_id: 'ISSUE-7', status: 'verified', repo_id: 'repo-app' })]).start();
  try {
    const p = releaseProject();
    const s = await shipWith(t, { app: p.dir });
    rmSync(join(p.dir, '.git'), { recursive: true });
    const out = await s.crew('release', 'test/proj');
    const stopped = (await s.items()).filter((i) => i.kind === 'release_stopped');
    assert.equal(stopped.length, 1, out);
    noCommand(stopped);
  } finally { await t.stop(); }
});

test('a primary checkout that blocks the release is raised from the second cycle, and cleared once it is clean', async () => {
  const t = await table([ticket({ id: 'i7', issue_id: 'ISSUE-7', status: 'verified', repo_id: 'repo-app' })]).start();
  try {
    const p = releaseProject();
    const s = await shipWith(t, { app: p.dir });
    writeFileSync(join(p.dir, 'half-done.txt'), 'x');
    await s.crew('release', 'test/proj');
    assert.deepEqual((await s.items()).filter((i) => i.kind === 'release_stopped'), [], 'one cycle is someone mid-edit');
    const out = await s.crew('release', 'test/proj');
    const stopped = (await s.items()).filter((i) => i.kind === 'release_stopped');
    assert.equal(stopped.length, 1, out);
    noCommand(stopped);
    rmSync(join(p.dir, 'half-done.txt'));
    await s.crew('release', 'test/proj');
    assert.deepEqual((await s.items()).filter((i) => i.kind === 'release_stopped'), []);
  } finally { await t.stop(); }
});

test('a pipeline release with no pipeline to read is raised', async () => {
  const t = await table([ticket({ id: 'i7', issue_id: 'ISSUE-7', status: 'verified', repo_id: 'repo-app' })]).start();
  try {
    const p = releaseProject();
    writeFileSync(join(p.dir, '.crew.yaml'), 'version: 1\nrelease:\n  mode: pipeline\n  ci:\n    provider: buildkite\n  pipeline:\n    org: o\n    pipeline: p\n');
    p.g('commit', '-qam', 'pipeline');
    const s = await shipWith(t, { app: p.dir });
    const out = await s.crew('release', 'test/proj');
    const stopped = (await s.items()).filter((i) => i.kind === 'release_stopped');
    assert.equal(stopped.length, 1, out);
    assert.equal(stopped[0]!.blocks?.scope, 'release');
    assert.match(stopped[0]!.message, /pipeline|buildkite/i);
    noCommand(stopped);
  } finally { await t.stop(); }
});

test('a route this platform cannot serve is raised by `crew run`, and cleared once it can', async () => {
  const t = await table([]).start();
  try {
    const p = releaseProject();
    const other = process.platform === 'darwin' ? 'linux' : 'darwin';
    writeFileSync(join(p.dir, '.crew.yaml'), `version: 1\nplatform: ${other}\nhooks:\n  deploy: "true"\n`);
    const s = await shipWith(t, { app: p.dir });
    const out = await s.crew('run', 'test/proj');
    const stopped = (await s.items()).filter((i) => i.kind === 'route_stopped');
    assert.equal(stopped.length, 1, out);
    noCommand(stopped);
    writeFileSync(join(p.dir, '.crew.yaml'), 'version: 1\nhooks:\n  deploy: "true"\n');
    const again = await s.crew('run', 'test/proj', '--no-release');
    assert.deepEqual((await s.items()).filter((i) => i.kind === 'route_stopped'), [], again);
  } finally { await t.stop(); }
});

/** A project with an `origin` holding its `main`. */
function remoteProject(hooks = '') {
  const p = releaseProject(hooks);
  const bare = mkdtempSync(join(tmpdir(), 'crew-stopbare-'));
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  p.g('remote', 'add', 'origin', bare);
  p.g('push', '-q', 'origin', 'main');
  return { ...p, bare };
}

test('a diverged base is raised without the way out in its message, and cleared once it is level', async () => {
  const t = await table([ticket({ id: 'i7', issue_id: 'ISSUE-7', status: 'verified', repo_id: 'repo-app' })]).start();
  try {
    const p = remoteProject();
    const s = await shipWith(t, { app: p.dir });
    p.g('commit', '-q', '--allow-empty', '-m', 'on origin only');
    p.g('push', '-q', 'origin', 'main');
    p.g('reset', '-q', '--hard', 'HEAD~1');
    p.g('commit', '-q', '--allow-empty', '-m', 'local only');
    const out = await s.crew('release', 'test/proj');
    const stopped = (await s.items()).filter((i) => i.kind === 'release_stopped');
    assert.equal(stopped.length, 1, out);
    assert.match(stopped[0]!.message, /diverged/);
    assert.match(stopped[0]!.remedy.detail!, /reconcile/);
    // CREW-5015: the stop names the item behind it, which is open too.
    assert.equal(stopped[0]!.causedBy, 'base_unsafe:app', out);
    const cause = (await s.items()).find((i) => i.key === 'base_unsafe:app');
    assert.equal(cause?.remedy.action, 'reconcile_base', out);
    noCommand(stopped);
    p.g('reset', '-q', '--hard', 'origin/main');
    const again = await s.crew('release', 'test/proj');
    assert.deepEqual((await s.items()).filter((i) => i.kind === 'release_stopped'), [], again);
  } finally { await t.stop(); }
});

test('a `crew run` seat that cannot start raises run_failed, and the next good run clears it', async () => {
  const t = await table([ticket({ id: 'i7', issue_id: 'ISSUE-7', status: 'accepted', repo_id: 'repo-app' })]).start();
  try {
    const p = releaseProject();
    const s = await shipWith(t, { app: p.dir });
    const cfg = join(s.home, 'crew.yaml');
    const good = readFileSync(cfg, 'utf8');
    writeFileSync(cfg, good.replace('bin: /bin/echo', 'bin: /nope/crew-no-such-agent'));
    const out = await s.crew('run', 'test/proj', '--no-release');
    const failed = (await s.items()).filter((i) => i.kind === 'run_failed');
    assert.equal(failed.length, 1, out);
    assert.equal(failed[0]!.remedy.action, 'locate_tool');
    assert.deepEqual(failed[0]!.blocks, { scope: 'seat', route: 'test/proj', role: 'dev' });
    noCommand(failed);
    writeFileSync(cfg, good);
    const again = await s.crew('run', 'test/proj', '--no-release');
    assert.deepEqual((await s.items()).filter((i) => i.kind === 'run_failed'), [], again);
  } finally { await t.stop(); }
});

test('a refused tag push that CI is waiting on is the ship\'s stop', async () => {
  const p = remoteProject();
  writeFileSync(join(p.bare, 'hooks', 'pre-receive'), '#!/bin/sh\nwhile read a b ref; do case "$ref" in refs/tags/*) echo refused >&2; exit 1;; esac; done\n', { mode: 0o755 });
  const out = await runRelease({
    cwd: p.dir, repo: { ...p.repo, release: { ...p.repo.release, mode: 'ci_auto' } }, contract: DEFAULT_CONTRACT, dryRun: false,
    tickets: [{ id: '7', issue_id: 'ISSUE-7', status: 'verified' } as unknown as Ticket],
    emit: new Emitter({ route: 'c', console: () => {}, cycleId: 'C' }),
  });
  assert.equal(out.stopped, 'tag push failed');
  const verdict = releaseStopVerdict(out, { route: 'a/issues', repo: 'app' });
  assert.ok(typeof verdict === 'object');
  assert.deepEqual(verdict.raise.blocks, { scope: 'release', route: 'a/issues', repo: 'app' });
  noCommand([verdict.raise]);
});

/** A tracker that answers every request with `status`. */
async function answering(status: number) {
  const server = createServer((_req, res) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end('{"message":"no"}'); });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, stop: () => new Promise<void>((ok) => { server.closeAllConnections(); server.close(() => ok()); }) };
}

for (const [how, args] of [['the one route named', ['test/proj']], ['the only route there is', []]] as const) {
  test(`a \`crew run\` of ${how} raises route_stopped when its cycle fails, and clears it only once one gets through`, async () => {
    const t = await table([]).start();
    const refused = await answering(401);
    const down = await answering(503);
    try {
      const s = await shipWith(t, { app: releaseProject().dir });
      const cfg = join(s.home, 'crew.yaml');
      const good = readFileSync(cfg, 'utf8');
      // `status` is read against the working tracker: it has its own trouble with a refused key (CREW-4483).
      const runAgainst = async (url: string) => {
        writeFileSync(cfg, good.replace(t.baseUrl, url));
        const out = await s.crew('run', ...args, '--no-release');
        writeFileSync(cfg, good);
        return { out, stopped: (await s.items()).filter((i) => i.kind === 'route_stopped') };
      };
      const first = await runAgainst(refused.url);
      assert.equal(first.stopped.length, 1, first.out);
      assert.equal(first.stopped[0]!.remedy.action, 'sign_in');
      assert.deepEqual(first.stopped[0]!.blocks, { scope: 'route', route: 'test/proj' });
      noCommand(first.stopped);
      const outage = await runAgainst(down.url);
      assert.equal(outage.stopped.length, 1, `an outage is not a cycle getting through: ${outage.out}`);
      const again = await s.crew('run', ...args, '--no-release');
      assert.deepEqual((await s.items()).filter((i) => i.kind === 'route_stopped'), [], again);
    } finally { await t.stop(); await refused.stop(); await down.stop(); }
  });
}

test('a `crew run` seat whose brief cannot be assembled raises run_failed', async () => {
  const t = await table([ticket({ id: 'i7', issue_id: 'ISSUE-7', status: 'accepted', repo_id: 'repo-app' })]).start();
  try {
    const s = await shipWith(t, { app: releaseProject().dir }, '    promptSet: ./no-such-prompts\n');
    const out = await s.crew('run', 'test/proj', '--no-release');
    const failed = (await s.items()).filter((i) => i.kind === 'run_failed');
    assert.equal(failed.length, 1, out);
    assert.deepEqual(failed[0]!.blocks, { scope: 'seat', route: 'test/proj', role: 'dev' });
    noCommand(failed);
  } finally { await t.stop(); }
});
