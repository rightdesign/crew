import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recordOverriddenSettings } from '../src/repo-settings-overridden.ts';
import { DEFAULT_CONTRACT } from '../src/contract.ts';
import type { Route } from '../src/config.ts';
import { Tracker } from '../src/tracker.ts';
import { FakeTracker, MODELS, SEATS, OPERATOR, crewRows } from './helpers/fake-tracker.ts';
import { CREW, CREW_ENV } from './helpers/crew-bin.ts';

const run = promisify(execFile);
const REPOS = 'repos-model';
const CELL = 'settings_overridden';

const git = (cwd: string, ...a: string[]): string =>
  execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function identity(dir: string): void {
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'user.name', 'T');
}

const BARE = 'version: 1\nrelease:\n  mode: integrate\n';
/** States two settings the row below holds differently. */
const TWO = 'version: 1\nrelease:\n  mode: integrate\nbranch:\n  base: main\n  name: t-{number}\n';
const ROW = { release_mode: 'local', branch_name: 'issue-{number}' };
const BOTH = 'branch_name\nrelease_mode';

/** A bare origin, the primary checkout cloned from it, and a second clone standing in for the release. */
function repository(yaml: string) {
  const home = mkdtempSync(join(tmpdir(), 'crew-overridden-'));
  const origin = join(home, 'origin.git');
  git(home, 'init', '-q', '--bare', '-b', 'main', origin);
  const other = join(home, 'other');
  git(home, 'clone', '-q', origin, other);
  identity(other);
  git(other, 'checkout', '-q', '-b', 'main');
  writeFileSync(join(other, '.crew.yaml'), yaml);
  git(other, 'add', '.');
  git(other, 'commit', '-qm', 'base');
  git(other, 'push', '-q', 'origin', 'main');
  const dir = join(home, 'widgets');
  git(home, 'clone', '-q', origin, dir);
  identity(dir);
  /** Land a new `.crew.yaml` on the origin's main; the primary checkout has not fetched it. */
  const release = (content: string): void => {
    writeFileSync(join(other, '.crew.yaml'), content);
    git(other, 'commit', '-qam', 'settings');
    git(other, 'push', '-q', 'origin', 'main');
  };
  return { home, dir, release };
}

async function tracker(t: TestContext, row: Record<string, unknown> = { ...ROW, [CELL]: null }): Promise<FakeTracker> {
  const fake = await new FakeTracker()
    .table(MODELS.crew, crewRows()).table(MODELS.comments, []).table(MODELS.issues, [])
    .table(REPOS, [{ id: 'r1', name: 'widgets', ...row }])
    .start();
  t.after(() => fake.stop());
  return fake;
}

function routeFor(fake: FakeTracker, dir: string): Route {
  // A partial Route: only what this step and the tracker client read.
  return {
    route: 'test/proj', dir, baseUrl: fake.baseUrl, apiKey: 'k', repos: { widgets: dir }, repoOverrides: {}, hooks: {}, labels: {},
    resolved: { workspaceId: 'ws-1', reposModelId: REPOS, models: MODELS, seats: SEATS, repoNames: { r1: 'widgets' } },
  } as unknown as Route;
}

function recorder(fake: FakeTracker, dir: string) {
  const said: string[] = [];
  const log = { emit: (m: string) => said.push(m), warn: (m: string) => said.push(`WARN ${m}`) };
  const route = routeFor(fake, dir);
  const client = new Tracker(route, { userAgent: 'crew-test' });
  /** One cycle: the rows are read, then the step runs on them. */
  const cycle = async (dryRun = false) => recordOverriddenSettings({ route, tracker: client, rows: await client.repoRowsForMap(), log, dryRun });
  return { cycle, said, route, client };
}

const cell = (fake: FakeTracker): unknown => fake.row(REPOS, 'r1')![CELL];

test('two overridden settings end up as their column names, sorted, in that one column (CREW-4265)', async (t) => {
  const fake = await tracker(t);
  const { cycle, said } = recorder(fake, repository(TWO).dir);
  await cycle();
  assert.equal(cell(fake), BOTH, said.join('\n'));
  assert.deepEqual(fake.writes.map((w) => [w.model, w.id, w.body]), [[REPOS, 'r1', { [CELL]: BOTH }]]);
});

test('a cycle with an unchanged set writes nothing, whatever order the cell lists it in (CREW-4265)', async (t) => {
  const fake = await tracker(t, { ...ROW, [CELL]: 'release_mode\n\n branch_name \n' });
  const { cycle } = recorder(fake, repository(TWO).dir);
  await cycle();
  await cycle();
  assert.equal(fake.writes.length, 0);
});

test('removing an override on the main branch clears its line on the next cycle, and the last one clears the cell (CREW-4265)', async (t) => {
  const fake = await tracker(t);
  const repo = repository(TWO);
  const { cycle, said } = recorder(fake, repo.dir);
  await cycle();
  repo.release('version: 1\nrelease:\n  mode: integrate\n');
  await cycle();
  assert.equal(cell(fake), 'release_mode', said.join('\n'));
  repo.release('version: 1\nhooks:\n  deploy: "true"\n');
  await cycle();
  assert.equal(cell(fake), null);
  await cycle();
  assert.equal(fake.writes.length, 3);
});

test('a ship whose checkout is behind does not write the old value back (CREW-4265)', async (t) => {
  const fake = await tracker(t);
  const repo = repository(TWO);
  const stale = recorder(fake, repo.dir);
  repo.release(BARE);
  // Another ship, already level with the origin, recorded the new set.
  fake.row(REPOS, 'r1')![CELL] = 'release_mode';
  await stale.cycle();
  assert.equal(fake.writes.length, 0, stale.said.join('\n'));
  assert.equal(cell(fake), 'release_mode');
});

test('edits in a ticket worktree or the working directory do not change the cell (CREW-4265)', async (t) => {
  const fake = await tracker(t);
  const repo = repository(TWO);
  const { cycle } = recorder(fake, repo.dir);
  await cycle();
  const worktree = join(repo.home, 'widgets-issue-1');
  git(repo.dir, 'worktree', 'add', '-q', '-b', 'issue-1', worktree, 'origin/main');
  writeFileSync(join(worktree, '.crew.yaml'), BARE);
  git(worktree, 'commit', '-qam', 'unmerged change');
  writeFileSync(join(repo.dir, '.crew.yaml'), 'version: 1\n');
  await cycle();
  assert.equal(cell(fake), BOTH);
  assert.equal(fake.writes.length, 1);
});

test('a Repos table without the column is skipped without a word (CREW-4265)', async (t) => {
  const fake = await tracker(t, ROW);
  const { cycle, said } = recorder(fake, repository(TWO).dir);
  await cycle();
  assert.equal(fake.writes.length, 0);
  assert.deepEqual(said, []);
});

test('the lines name the columns the app maps, and the write goes to the mapped column (CREW-4265)', async (t) => {
  const fake = await tracker(t, { 'Mode': 'local', 'Overrides': null });
  const r = recorder(fake, repository(TWO).dir);
  r.route.contract = { repos: { releaseMode: 'Mode', settingsOverridden: 'Overrides' } } as never;
  const client = new Tracker(r.route, { userAgent: 'crew-test' });
  await recordOverriddenSettings({ route: r.route, tracker: client, rows: await client.repoRowsForMap(), log: { emit: () => {}, warn: () => {} } });
  assert.equal(fake.row(REPOS, 'r1')!['Overrides'], 'Mode');
});

test('a failed write is logged, never thrown, and tried again on a later cycle (CREW-4265)', async (t) => {
  const fake = await tracker(t);
  const { cycle, said } = recorder(fake, repository(TWO).dir);
  fake.refuse(REPOS, 'PATCH');
  await cycle();
  assert.equal(cell(fake), null);
  assert.match(said.join('\n'), /WARN widgets: could not record/);
  fake.allow(REPOS, 'PATCH');
  await cycle();
  assert.equal(cell(fake), BOTH);
});

test('an unreadable file on the main branch, or an unreachable remote, leaves the cell as it is (CREW-4265)', async (t) => {
  const fake = await tracker(t, { ...ROW, [CELL]: 'release_mode' });
  const repo = repository(TWO);
  const { cycle, said } = recorder(fake, repo.dir);
  repo.release('version: 1\nnot_a_setting: true\n');
  await cycle();
  assert.equal(fake.writes.length, 0, said.join('\n'));
  git(repo.dir, 'remote', 'set-url', 'origin', join(repo.home, 'gone.git'));
  await cycle();
  assert.equal(fake.writes.length, 0, said.join('\n'));
  assert.match(said.join('\n'), /WARN widgets: could not fetch origin/);
});

test('a dry run says what it would record and writes nothing (CREW-4265)', async (t) => {
  const fake = await tracker(t);
  const { cycle, said } = recorder(fake, repository(TWO).dir);
  await cycle(true);
  assert.equal(fake.writes.length, 0);
  assert.match(said.join('\n'), /would record .*branch_name, release_mode/);
});

test('the column is an optional part of the interface (CREW-4265)', () => {
  assert.equal(DEFAULT_CONTRACT.repos.settingsOverridden, CELL);
});

test('CLI: a poll cycle reaches the step and only says what it would record (CREW-4265)', async (t) => {
  const fake = await tracker(t);
  const repo = repository(TWO);
  writeFileSync(join(repo.home, '.env'), 'KEY=k\n');
  const cfgPath = join(repo.home, 'crew.yaml');
  writeFileSync(cfgPath, `
ship:
  name: Test Ship
  stateDir: ${join(repo.home, 'state')}
  logFile: ${join(repo.home, 'crew.log')}
routes:
  - route: test/proj
    enabled: true
    baseUrl: ${fake.baseUrl}
    apiKeyFile: ${join(repo.home, '.env')}
    apiKeyVar: KEY
    repos: { widgets: ${repo.dir} }
    resolved:
      workspaceId: ws-1
      reposModelId: ${REPOS}
      repoNames: { r1: widgets }
      models: { issues: ${MODELS.issues}, comments: ${MODELS.comments}, crew: ${MODELS.crew} }
      seats: { dev: ${SEATS.dev}, design: ${SEATS.design}, qa: ${SEATS.qa} }
      operator: ${OPERATOR}
`);
  const r = await run(process.execPath, [CREW, 'poll', 'test/proj'], { cwd: repo.home, env: { ...process.env, ...CREW_ENV, CREW_CONFIG: cfgPath }, timeout: 30_000 });
  assert.match(r.stdout + r.stderr, /would record .*branch_name, release_mode/);
  assert.equal(fake.writes.filter((w) => w.model === REPOS).length, 0);
});
