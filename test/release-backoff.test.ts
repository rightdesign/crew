// CREW-4447: a ship whose own toolchain fails steps back from the release lock, says so, and comes back by itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { standingDown, settleBackoff, STAND_DOWN_MINUTES, FAILURES_BEFORE_STAND_DOWN, type StandDown } from '../src/release-backoff.ts';
import type { ShipAttentionItem } from '../src/ship-attention.ts';
import { FakeTracker, MODELS, SEATS, OPERATOR, crewRows, ticket } from './helpers/fake-tracker.ts';
import { CREW, CREW_ENV } from './helpers/crew-bin.ts';

delete process.env.CREW_API_KEY;
const exec = promisify(execFile);
const NOW = Date.parse('2026-12-08T00:00:00Z');
const MIN = 60_000;

const setupFailed = { stopped: 'setup failed', deployed: false };
const fail = (prev: StandDown | null, composition = 'a', nowMs = NOW) =>
  settleBackoff(prev, setupFailed, composition, nowMs) as { record: StandDown };

test('one failure waits for nothing; from the second the ship stands down for a growing, bounded interval', () => {
  let rec = fail(null).record;
  assert.equal(standingDown(rec, 'a', NOW), false);
  const waits: number[] = [];
  for (let i = 0; i < STAND_DOWN_MINUTES.length + 2; i++) {
    rec = fail(rec).record;
    waits.push((Date.parse(rec.until!) - NOW) / MIN);
  }
  assert.equal(FAILURES_BEFORE_STAND_DOWN, 2);
  assert.deepEqual(waits, [...STAND_DOWN_MINUTES, STAND_DOWN_MINUTES.at(-1), STAND_DOWN_MINUTES.at(-1)]);
});

test('the wait ends when the interval does or the composition changes', () => {
  const rec = fail(fail(null).record).record;
  assert.equal(standingDown(rec, 'a', NOW + MIN), true);
  assert.equal(standingDown(rec, 'b', NOW + MIN), false);
  assert.equal(standingDown(rec, 'a', Date.parse(rec.until!)), false);
  assert.equal(standingDown(null, 'a', NOW), false);
});

test('a passing setup clears the record; a run that never reached it keeps it', () => {
  const rec = fail(fail(null).record).record;
  assert.deepEqual(settleBackoff(rec, { deployed: true, setupPassed: true }, 'a', NOW), { record: null });
  assert.deepEqual(settleBackoff(rec, { deployed: false, setupPassed: true, stopped: 'tests failed' }, 'a', NOW), { record: null });
  assert.equal(settleBackoff(rec, { deployed: false, stopped: 'release lock lost' }, 'a', NOW), 'keep');
});

test('a gate no branch changes counts toward standing down too, on its own count', () => {
  const gate = { deployed: false, setupPassed: true, stopped: 'tests failed', unfixedGate: 'test' as const };
  const first = settleBackoff(fail(fail(null).record).record, gate, 'a', NOW) as { record: StandDown };
  assert.deepEqual([first.record.hook, first.record.count], ['test', 1]);
  const second = settleBackoff(first.record, gate, 'a', NOW) as { record: StandDown };
  assert.equal(standingDown(second.record, 'a', NOW + MIN), true);
});

/** An origin whose setup hook fails wherever `$SETUP_BROKEN` names a file that exists, with a verified branch issue-7. */
function origin() {
  const seed = mkdtempSync(join(tmpdir(), 'crew-backoff-seed-'));
  const g = (...a: string[]) => execFileSync('git', a, { cwd: seed, stdio: 'pipe' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t'); g('config', 'user.name', 'T');
  writeFileSync(join(seed, 'package.json'), JSON.stringify({ name: 'p', version: '1.2.3' }, null, 2));
  writeFileSync(join(seed, '.crew.yaml'), `version: 1
hooks:
  setup: 'if [ -f "$SETUP_BROKEN" ]; then echo "dyld: Library not loaded: libicu"; exit 1; fi'
  test: "true"
  deploy: "true"
`);
  g('add', '.'); g('commit', '-qm', 'base'); g('tag', '-a', 'v1.2.3', '-m', 'Release v1.2.3');
  g('checkout', '-qb', 'issue-7');
  writeFileSync(join(seed, 'feature.txt'), 'x'); g('add', '.');
  g('commit', '-qm', 'built it\n\nChangelog: Starred records\nBump: minor');
  g('checkout', '-q', 'main');
  const bare = mkdtempSync(join(tmpdir(), 'crew-backoff-origin-'));
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  g('remote', 'add', 'origin', bare);
  g('push', '-q', 'origin', '--all', '--follow-tags');
  return bare;
}

async function ship(tracker: FakeTracker, bare: string, name: string) {
  const home = mkdtempSync(join(tmpdir(), 'crew-backoff-ship-'));
  const dir = join(home, 'app');
  execFileSync('git', ['clone', '-q', bare, dir], { stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 't@t'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'T'], { cwd: dir });
  writeFileSync(join(home, '.env'), 'KEY=test-key\n');
  const cfg = join(home, 'crew.yaml');
  writeFileSync(cfg, `ship:
  name: ${name}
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
      app: ${dir}
    resolved:
      workspaceId: ws-1
      models: { issues: ${MODELS.issues}, comments: ${MODELS.comments}, crew: ${MODELS.crew} }
      seats: { dev: ${SEATS.dev}, design: ${SEATS.design}, qa: ${SEATS.qa} }
      operator: ${OPERATOR}
      repoNames: { repo-app: app }
`);
  const broken = join(home, 'broken');
  const env: NodeJS.ProcessEnv = { ...process.env, ...CREW_ENV, CREW_CONFIG: cfg, SETUP_BROKEN: broken };
  delete env.CREW_LANE_ROLE;
  delete env.CREW_API_KEY;
  const crew = async (...args: string[]): Promise<string> => {
    const { stdout, stderr } = await exec(process.execPath, [CREW, ...args], { env, timeout: 60_000 })
      .catch((e: { stdout: string; stderr: string }) => e);
    return `${stdout}${stderr}`;
  };
  const items = async (): Promise<ShipAttentionItem[]> => {
    const { stdout } = await exec(process.execPath, [CREW, 'status', 'test/proj', '--json'], { env, timeout: 60_000 });
    return (JSON.parse(stdout) as { ship: { attention: ShipAttentionItem[] } }).ship.attention
      .filter((i) => i.kind === 'release_setup_failing');
  };
  const events = (): string => readFileSync(join(home, 'crew.log'), 'utf8');
  /** Move the recorded wait into the past, as the clock would. */
  const elapse = (): void => {
    const file = join(home, 'state', '.release-standdown-test_proj_app');
    assert.ok(existsSync(file), 'a stand-down is recorded');
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), until: new Date(0).toISOString() }));
  };
  return { crew, items, events, elapse, break: () => writeFileSync(broken, 'x'), mend: () => rmSync(broken) };
}

const verified = (id: string, n: number) => ticket({ id, issue_id: `ISSUE-${n}`, status: 'verified', repo_id: 'repo-app' });
const board = () => new FakeTracker().table(MODELS.crew, crewRows()).table(MODELS.comments, []).table(MODELS.issues, [verified('i7', 7)]);

test('a ship whose setup always fails stands down and raises an item, and the healthy ship releases', async () => {
  const t = await board().start();
  try {
    const bare = origin();
    const sick = await ship(t, bare, 'Sick');
    const well = await ship(t, bare, 'Well');
    sick.break();
    await sick.crew('release', 'test/proj');
    assert.deepEqual(await sick.items(), [], 'one failure is not news');
    await sick.crew('release', 'test/proj');
    const [item] = await sick.items();
    assert.match(item!.message, /app/);
    assert.match(item!.message, /2 times/);
    assert.match(item!.message, /Library not loaded/);
    assert.deepEqual(item!.blocks, { scope: 'release', route: 'test/proj', repo: 'app' });

    const third = await sick.crew('release', 'test/proj');
    assert.match(third, /standing down/);
    assert.doesNotMatch(third, /setup FAILED/);
    assert.doesNotMatch(third, /board lock|cross-ship exclusion/, 'the lock is not even asked for');

    const out = await well.crew('release', 'test/proj');
    assert.equal(t.row(MODELS.issues, 'i7')!.status, 'closed_deployed', out);
    assert.match(sick.events(), /standing down/);
  } finally { await t.stop(); }
});

test('once setup passes again the ship releases by itself and the item clears', async () => {
  const t = await board().start();
  try {
    const sick = await ship(t, origin(), 'Sick');
    sick.break();
    await sick.crew('release', 'test/proj');
    await sick.crew('release', 'test/proj');
    assert.equal((await sick.items()).length, 1);
    sick.mend();
    assert.match(await sick.crew('release', 'test/proj'), /standing down/, 'still inside the interval');
    sick.elapse();
    const out = await sick.crew('release', 'test/proj');
    assert.equal(t.row(MODELS.issues, 'i7')!.status, 'closed_deployed', out);
    assert.deepEqual(await sick.items(), []);
  } finally { await t.stop(); }
});

test('a change in what is waiting ends the wait at once', async () => {
  const t = await board().start();
  try {
    const sick = await ship(t, origin(), 'Sick');
    sick.break();
    await sick.crew('release', 'test/proj');
    await sick.crew('release', 'test/proj');
    t.tables.get(MODELS.issues)!.push(verified('i8', 8));
    assert.match(await sick.crew('release', 'test/proj'), /setup FAILED/);
    assert.match(await sick.crew('release', 'test/proj'), /standing down/);
  } finally { await t.stop(); }
});
