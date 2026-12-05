import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  COPY_TICKET_MARKER, copyImageDir, fileStyleGuideCopyTickets, writeStyleGuideCopy, type CopyTracker,
} from '../src/style-guide-copy.ts';
import { DEFAULT_CONTRACT } from '../src/contract.ts';
import type { Route } from '../src/config.ts';
import { Tracker } from '../src/tracker.ts';
import { FakeTracker, MODELS, SEATS, OPERATOR, crewRows, type Row } from './helpers/fake-tracker.ts';
import { CREW, CREW_ENV } from './helpers/crew-bin.ts';

const run = promisify(execFile);
const PROJECTS = 'projects-model';
const REPOS = 'repos-model';
const GUIDES = 'sg-model';
const TOKENS = 'sgt-model';
const ENTRIES = 'sge-model';
const EXAMPLES = 'sgx-model';
const LOCKS = 'locks-model';
const COPY = 'docs/STYLE.md';
const T1 = '2026-12-01T10:00:00.000Z';
const T2 = '2026-12-02T10:00:00.000Z';
const T3 = '2026-12-03T10:00:00.000Z';

const git = (cwd: string, ...a: string[]): string =>
  execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function identity(dir: string): void {
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'user.name', 'T');
}

/** A bare origin, the primary checkout cloned from it, and a second clone standing in for the release. */
function repository(yaml: string) {
  const home = mkdtempSync(join(tmpdir(), 'crew-copy-'));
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
  /** Land a file on the origin's main, as a release does; the primary checkout has not fetched it. */
  const release = (path: string, content: string): void => {
    git(other, 'pull', '-q', 'origin', 'main');
    mkdirSync(dirname(join(other, path)), { recursive: true });
    writeFileSync(join(other, path), content);
    git(other, 'add', path);
    git(other, 'commit', '-qm', path);
    git(other, 'push', '-q', 'origin', 'main');
  };
  return { home, dir, release };
}

const BARE = 'version: 1\nrelease:\n  mode: integrate\n';
const YAML = `${BARE}docs:\n  styleGuideCopy: ${COPY}\n`;
const copyAt = (stamp: string): string => `# Acme\n\nVersion: 1\nContent changed at: ${stamp}\n`;

async function tracker(t: TestContext, o: { enabled?: boolean; archived?: boolean } = {}): Promise<FakeTracker> {
  const fake = await new FakeTracker()
    .table(MODELS.crew, crewRows()).table(MODELS.comments, []).table(MODELS.issues, [])
    .table(PROJECTS, [{ id: 'p1', name: 'Widgets', ...(o.archived ? { archived: true } : {}) }])
    .table(REPOS, [{ id: 'r1', name: 'widgets', project_id: 'p1', style_guide_id: 'g1', ...(o.enabled === false ? { enabled: false } : {}) }])
    .table(GUIDES, [{ id: 'g1', name: 'Acme', version: '1', content_changed_at: T1 }])
    .table(TOKENS, []).table(ENTRIES, []).table(EXAMPLES, []).table(LOCKS, [])
    .start();
  t.after(() => fake.stop());
  return fake;
}

const resolvedIds = {
  workspaceId: 'ws-1', areaModelId: PROJECTS, reposModelId: REPOS,
  styleGuidesModelId: GUIDES, styleGuideTokensModelId: TOKENS, styleGuideEntriesModelId: ENTRIES, styleGuideExamplesModelId: EXAMPLES,
};

function routeFor(fake: FakeTracker, dir: string, extra: Record<string, unknown> = {}): Route {
  // A partial Route: only what filing and the tracker client read.
  return {
    route: 'test/proj', dir, baseUrl: fake.baseUrl, apiKey: 'k', repos: { widgets: dir }, repoOverrides: {}, hooks: {}, labels: {},
    resolved: { ...resolvedIds, models: MODELS, seats: SEATS, repoNames: { r1: 'widgets' }, repoStyleGuides: { r1: 'g1' }, ...extra },
  } as unknown as Route;
}

function filer(fake: FakeTracker, route: Route) {
  const said: string[] = [];
  const log = { emit: (m: string) => said.push(m), warn: (m: string) => said.push(`WARN ${m}`) };
  const client: CopyTracker = new Tracker(route, { userAgent: 'crew-test' });
  const pass = (dryRun = false) => fileStyleGuideCopyTickets({ route, shipName: 'Test Ship', tracker: client, memberId: SEATS.qa, log, dryRun });
  return { pass, said };
}

const tickets = (fake: FakeTracker): Row[] => fake.tables.get(MODELS.issues)!;
const changeGuide = (fake: FakeTracker, stamp: string): void => { fake.row(GUIDES, 'g1')!['content_changed_at'] = stamp; };
const close = (row: Row, status = DEFAULT_CONTRACT.statuses.deployed): void => { row['status'] = status; };
/** The fake leaves a new row's status unset; the real tracker defaults it. */
const asNew = (fake: FakeTracker): void => { for (const row of tickets(fake)) row['status'] ??= 'new'; };

test('a configured path with no committed copy gets exactly one ticket on the home project (CREW-4266)', async (t) => {
  const fake = await tracker(t);
  const repo = repository(YAML);
  const { pass, said } = filer(fake, routeFor(fake, repo.dir));
  await pass();
  asNew(fake);
  await pass();
  assert.equal(tickets(fake).length, 1, said.join('\n'));
  const [ticket] = tickets(fake);
  assert.equal(ticket!['repo_id'], 'r1');
  assert.equal(ticket!['project_id'], 'p1');
  assert.equal(ticket!['status'], 'new');
  assert.ok(String(ticket!['description']).startsWith(COPY_TICKET_MARKER));
  assert.match(String(ticket!['description']), /docs\/STYLE\.md/);
  assert.match(String(ticket!['description']), /crew style-guide widgets --write/);
});

test('after the release lands the copy, nothing more is filed until the guide changes (CREW-4266)', async (t) => {
  const fake = await tracker(t);
  const repo = repository(YAML);
  const { pass } = filer(fake, routeFor(fake, repo.dir));
  await pass();
  repo.release(COPY, copyAt(T1));
  close(tickets(fake)[0]!);
  // The primary checkout has not fetched the release; the pass does before judging.
  await pass();
  await pass();
  assert.equal(tickets(fake).length, 1);
  changeGuide(fake, T2);
  await pass();
  assert.equal(tickets(fake).length, 2);
});

test('no second ticket while one is open, at any unreleased status, whatever its title (CREW-4266)', async (t) => {
  const fake = await tracker(t);
  const repo = repository(YAML);
  const { pass } = filer(fake, routeFor(fake, repo.dir));
  await pass();
  const [ticket] = tickets(fake);
  ticket!['title'] = 'Renamed by a person';
  for (const [status, stamp] of [['new', T2], ['in_progress', T3], ['fixed', T3], ['verified', T3], ['needs_info', T3]] as const) {
    ticket!['status'] = status;
    changeGuide(fake, stamp);
    await pass();
    assert.equal(tickets(fake).length, 1, status);
  }
});

test('a ship that looks first but finds the lock taken files nothing (CREW-4266)', async (t) => {
  const fake = await tracker(t);
  const now = new Date().toISOString();
  fake.table(LOCKS, [{ id: 'l1', scope: 'test/proj/widgets', holder: 'Other Ship:1', created_at: now, updated_at: now }]);
  const repo = repository(YAML);
  const { pass, said } = filer(fake, routeFor(fake, repo.dir, { locksModelId: LOCKS }));
  await pass();
  assert.equal(tickets(fake).length, 0);
  assert.match(said.join('\n'), /not free/);
  fake.row(LOCKS, 'l1')!['holder'] = null;
  await pass();
  assert.equal(tickets(fake).length, 1, said.join('\n'));
  assert.equal(fake.row(LOCKS, 'l1')!['holder'] ?? '', '', 'the lock is released');
});

for (const [name, tracked, yaml, extra] of [
  ['no copy path', {}, BARE, {}],
  ['a repository that is not enabled', { enabled: false }, YAML, {}],
  ['an archived project', { archived: true }, YAML, {}],
  ['a repository with no style guide', {}, YAML, { repoStyleGuides: undefined }],
] as const) {
  test(`nothing is filed for ${name} (CREW-4266)`, async (t) => {
    const fake = await tracker(t, tracked);
    const repo = repository(yaml);
    const { pass, said } = filer(fake, routeFor(fake, repo.dir, extra));
    assert.deepEqual(await pass(), []);
    assert.equal(tickets(fake).length, 0, said.join('\n'));
  });
}

test('clearing the path stops filing and leaves the committed file alone (CREW-4266)', async (t) => {
  const fake = await tracker(t);
  const repo = repository(BARE);
  repo.release(COPY, copyAt(T1));
  git(repo.dir, 'pull', '-q');
  changeGuide(fake, T2);
  // The path came from the Repos row and has since been cleared there.
  const route = routeFor(fake, repo.dir, { repoSettings: { r1: { styleGuideCopyPath: COPY } } });
  const { pass } = filer(fake, route);
  assert.equal((await pass(true)).length, 0);
  delete route.resolved!.repoSettings;
  await pass();
  assert.equal(tickets(fake).length, 0);
  assert.equal(readFileSync(join(repo.dir, COPY), 'utf8'), copyAt(T1));
});

test('a dry run says what it would file and writes nothing (CREW-4266)', async (t) => {
  const fake = await tracker(t);
  const repo = repository(YAML);
  const { pass, said } = filer(fake, routeFor(fake, repo.dir));
  await pass(true);
  assert.equal(fake.writes.length, 0);
  assert.equal(tickets(fake).length, 0);
  assert.match(said.join('\n'), /would file a ticket/);
});

// ---- writing the copy ------------------------------------------------------

function built(images: Record<string, string>, body = ''): string {
  const dir = mkdtempSync(join(tmpdir(), 'crew-built-'));
  mkdirSync(join(dir, 'images'));
  for (const [name, bytes] of Object.entries(images)) writeFileSync(join(dir, 'images', name), bytes);
  const links = Object.keys(images).map((n) => `![shot](images/${n})`).join('\n');
  writeFileSync(join(dir, 'guide.md'), `${copyAt(T1)}\n${links}\n${body}`);
  return dir;
}

test('the image folder is named after the file', () => {
  assert.equal(copyImageDir('docs/STYLE.md'), 'docs/STYLE');
  assert.equal(copyImageDir('STYLE.md'), 'STYLE');
  assert.equal(copyImageDir('docs/STYLE'), 'docs/STYLE-images');
});

test('writing links images relatively, replaces the copy and removes only what is no longer referenced (CREW-4266)', () => {
  const root = mkdtempSync(join(tmpdir(), 'crew-write-'));
  writeStyleGuideCopy({ builtDir: built({ 'a.png': 'A', 'b.png': 'B' }), root, copyPath: COPY });
  writeFileSync(join(root, 'docs/STYLE/hand.png'), 'mine');
  const second = writeStyleGuideCopy({ builtDir: built({ 'b.png': 'B2', 'c.png': 'C' }, '`](images/other.png)`'), root, copyPath: COPY });
  assert.deepEqual(second.removed, ['docs/STYLE/a.png']);
  assert.deepEqual(readdirSync(join(root, 'docs/STYLE')).sort(), ['b.png', 'c.png', 'hand.png']);
  const doc = readFileSync(join(root, COPY), 'utf8');
  assert.match(doc, /!\[shot\]\(STYLE\/b\.png\)/);
  assert.match(doc, /`\]\(images\/other\.png\)`/, 'text that names no image of the guide is left alone');
  writeStyleGuideCopy({ builtDir: built({}), root, copyPath: 'docs/NEW.md' });
  assert.equal(existsSync(join(root, 'docs/NEW')), false, 'no empty folder');
});

test('writing refuses a path that goes through a symbolic link (CREW-4266)', () => {
  const root = mkdtempSync(join(tmpdir(), 'crew-write-'));
  const outside = mkdtempSync(join(tmpdir(), 'crew-outside-'));
  symlinkSync(outside, join(root, 'docs'));
  assert.throws(() => writeStyleGuideCopy({ builtDir: built({ 'a.png': 'A' }), root, copyPath: COPY }), /symbolic link/);
  assert.deepEqual(readdirSync(outside), []);
});

// ---- the command ------------------------------------------------------------

function ship(fake: FakeTracker, dir: string, home: string) {
  writeFileSync(join(home, '.env'), 'KEY=test-key\n');
  const cfgPath = join(home, 'crew.yaml');
  writeFileSync(cfgPath, `ship:
  name: Test Ship
  agent: { bin: /bin/echo }
  stateDir: state
  logFile: ${join(home, 'crew.log')}
routes:
  - route: test/proj
    enabled: true
    baseUrl: ${fake.baseUrl}
    apiKeyFile: ${join(home, '.env')}
    apiKeyVar: KEY
    repos: { widgets: ${dir} }
    resolved:
      workspaceId: ws-1
      areaModelId: ${PROJECTS}
      reposModelId: ${REPOS}
      styleGuidesModelId: ${GUIDES}
      styleGuideTokensModelId: ${TOKENS}
      styleGuideEntriesModelId: ${ENTRIES}
      styleGuideExamplesModelId: ${EXAMPLES}
      repoNames: { r1: widgets }
      models: { issues: ${MODELS.issues}, comments: ${MODELS.comments}, crew: ${MODELS.crew} }
      seats: { dev: ${SEATS.dev}, design: ${SEATS.design}, qa: ${SEATS.qa} }
      operator: ${OPERATOR}
`);
  return async (cwd: string, ...args: string[]) => {
    try {
      const r = await run(process.execPath, [CREW, ...args], { cwd, env: { ...process.env, ...CREW_ENV, CREW_CONFIG: cfgPath }, timeout: 30_000 });
      return { code: 0, out: r.stdout, err: r.stderr };
    } catch (e) {
      const x = e as { code?: number; stdout?: string; stderr?: string };
      return { code: x.code ?? 1, out: x.stdout ?? '', err: x.stderr ?? '' };
    }
  };
}

test('CLI: crew style-guide prints a repository\'s document and --write leaves only the copy to commit (CREW-4266)', async (t) => {
  const fake = await tracker(t);
  const repo = repository(YAML);
  const crew = ship(fake, repo.dir, repo.home);

  const printed = await crew(repo.home, 'style-guide', 'widgets');
  assert.equal(printed.code, 0, printed.err);
  assert.match(printed.out, /^# Acme/);
  assert.match(printed.out, new RegExp(`Content changed at: ${T1}`));

  const primary = await crew(repo.dir, 'style-guide', 'widgets', '--write');
  assert.notEqual(primary.code, 0);
  assert.match(primary.err, /ticket branch/);

  const worktree = join(repo.home, 'widgets-crew-1');
  git(repo.dir, 'worktree', 'add', '-q', worktree, '-b', 'crew-1');
  // The guide changed after the ticket was filed: the branch gets the latest.
  changeGuide(fake, T2);
  const written = await crew(worktree, 'style-guide', 'widgets', '--write');
  assert.equal(written.code, 0, written.err);
  assert.match(written.out, /wrote docs\/STYLE\.md/);
  assert.match(readFileSync(join(worktree, COPY), 'utf8'), new RegExp(`Content changed at: ${T2}`));
  assert.equal(git(worktree, 'status', '--porcelain', '--untracked-files=all'), `?? ${COPY}`);
  assert.equal(git(repo.dir, 'status', '--porcelain'), '', 'the primary checkout is untouched');

  const elsewhere = await crew(repo.home, 'style-guide', 'widgets', '--write', '--dir', repo.home);
  assert.match(elsewhere.err, /not a checkout/);
  const unknown = await crew(repo.home, 'style-guide', 'nope');
  assert.notEqual(unknown.code, 0);
  assert.match(unknown.err, /serves a repository named "nope"/);
});

test('CLI: the cycle runs the check; crew poll says what it would file and writes no ticket (CREW-4266)', async (t) => {
  const fake = await tracker(t);
  const repo = repository(YAML);
  const crew = ship(fake, repo.dir, repo.home);
  const polled = await crew(repo.home, 'poll');
  assert.match(`${polled.out}${polled.err}`, /would file a ticket: widgets's committed style guide copy \(docs\/STYLE\.md\) is behind/, polled.err);
  assert.equal(tickets(fake).length, 0);
});
