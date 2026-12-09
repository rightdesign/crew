import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { intelFlavor } from '../src/intel.ts';
import { intelPortFor, ticketForPort, DEFAULT_PORTS } from '../src/ports.ts';
import { ensureMainIndex, missingPrerequisites, realSerenaDeps, serenaPaths, serenaProjectYaml, serenaServeArgs, startSerena, type SerenaDeps } from '../src/intel-serena.ts';
import { removeIntelDir } from '../src/intel.ts';
import { attachFilePath, writeAttachFile } from '../src/intel-bridge.ts';
import { repoFindings } from '../src/doctor-problems.ts';

const fakeDeps = (over: Partial<SerenaDeps> = {}) => {
  const files = new Map<string, string>();
  const dirs = new Set<string>();
  const log: string[] = [];
  const deps: SerenaDeps = {
    onPath: () => true,
    exists: (p) => files.has(p) || dirs.has(p),
    mkdir: (p) => { dirs.add(p); },
    read: (p) => files.get(p),
    write: (p, t) => { files.set(p, t); },
    copyDir: (a, b) => { log.push(`copy ${a} -> ${b}`); dirs.add(b); },
    headOf: () => 'abc123',
    spawnDetached: (bin, args) => { log.push(`spawn ${bin} ${args.join(' ')}`); return 111; },
    spawnIndex: (args) => { log.push(`index ${args.join(' ')}`); return 222; },
    remove: (p) => { files.delete(p); },
    // Serena writes project.yml into the folder its config names, with the languages it found.
    createProject: (checkout, env) => {
      log.push(`create ${checkout}`);
      const folder = JSON.parse(files.get(`${env.SERENA_HOME}/serena_config.yml`)!.match(/^project_serena_folder_location: (.*)$/m)![1]!) as string;
      assert.ok(!files.has(`${folder}/project.yml`), 'serena refuses to create over an existing project.yml');
      files.set(`${folder}/project.yml`, 'language_servers:\n- typescript\nread_only: false\n');
    },
    alive: () => false,
    ...over,
  };
  return { deps, files, dirs, log };
};
/** The real filesystem side effects, without running a real serena. */
const realFsDeps = (): SerenaDeps => ({
  ...realSerenaDeps(() => true),
  createProject: (_checkout, env) => writeFileSync(join(dirname(env.SERENA_HOME!), 'project.yml'), 'language_servers: []\n'),
  spawnDetached: () => 111,
});
const start = { stateDir: '/s', route: 'r', ticket: 2914, worktree: '/w/crew-2914', mainCheckout: '/w/crew' };

test('a flavor name is recognized, anything else is a command', () => {
  assert.equal(intelFlavor('serena'), 'serena');
  assert.equal(intelFlavor(' typescript-lsp\n'), 'typescript-lsp');
  assert.equal(intelFlavor('scripts/dev-intel.sh'), undefined);
  assert.equal(intelFlavor('toString'), undefined);
  assert.equal(intelFlavor(undefined), undefined);
});

test('the intel port band keys on the ticket and is recognized by ticketForPort', () => {
  assert.equal(intelPortFor(2914), 12914);
  assert.deepEqual(ticketForPort(12914, DEFAULT_PORTS), { n: 2914, role: 'intel' });
});

test('start prints the URL, writes nothing in the worktree, and seeds the cache from main', () => {
  const { deps, files, dirs, log } = fakeDeps();
  const p = serenaPaths('/s', 'r', '2914');
  dirs.add(`${p.mainProject}/cache`);
  const r = startSerena(deps, start);
  assert.equal(r.code, 0);
  assert.match(r.output.trim(), /^http:\/\/127\.0\.0\.1:12914\/mcp$/);
  assert.ok(log.includes(`copy ${p.mainProject}/cache -> ${p.project}/cache`));
  assert.ok(log.some((l) => l.startsWith('spawn serena start-mcp-server') && l.includes('--context ide') && l.includes('--project /w/crew-2914')));
  assert.match(files.get(`${p.home}/serena_config.yml`)!, /web_dashboard: False/);
  // CREW-4520: Serena refuses a config with no `projects` key.
  assert.match(files.get(`${p.home}/serena_config.yml`)!, /^projects: \[\]$/m);
  assert.match(files.get(`${p.project}/project.yml`)!, /read_only: true/);
  for (const path of [...files.keys(), ...dirs]) assert.ok(!path.startsWith('/w/crew-2914'), path);
});

test('a worktree with its own cache keeps it', () => {
  const { deps, dirs, log } = fakeDeps();
  const p = serenaPaths('/s', 'r', '2914');
  dirs.add(`${p.mainProject}/cache`); dirs.add(`${p.project}/cache`);
  startSerena(deps, start);
  assert.ok(!log.some((l) => l.startsWith('copy')));
});

test('a missing prerequisite is a one-line failure naming the install line', () => {
  const { deps, log } = fakeDeps({ onPath: (b) => b === 'uv' });
  const r = startSerena(deps, start);
  assert.equal(r.code, 1);
  assert.match(r.output, /serena \(uv tool install -p 3\.13 serena-agent\)/);
  assert.equal(log.length, 0);
});

test('the main checkout is indexed once per commit, never twice at once', () => {
  const a = fakeDeps();
  assert.equal(ensureMainIndex(a.deps, start), 'started');
  assert.ok(a.log.includes('index project index /w/crew'));
  const p = serenaPaths('/s', 'r', '2914');
  a.files.set(`${p.mainProject}/indexed-commit`, 'abc123');
  assert.equal(ensureMainIndex(a.deps, start), 'fresh');
  a.files.set(`${p.mainProject}/indexed-commit`, 'old');
  const b = fakeDeps({ alive: () => true });
  b.files.set(`${p.mainProject}/indexed-commit`, 'old');
  b.files.set(`${p.mainProject}/indexing.pid`, '222');
  assert.equal(ensureMainIndex(b.deps, start), 'running');
});

test('a committed project.yml is kept and forced read-only', () => {
  assert.equal(serenaProjectYaml('languages:\n- swift\nread_only: false\n'), 'languages:\n- swift\nread_only: true\n');
  assert.equal(serenaProjectYaml('languages:\n- swift'), 'languages:\n- swift\nread_only: true\n');
  assert.deepEqual(serenaServeArgs(60914, '/w').slice(0, 5), ['start-mcp-server', '--transport', 'streamable-http', '--host', '127.0.0.1']);
});

test('doctor names the missing prerequisite of a flavor', () => {
  const base = { route: 'r', repo: 'crew', dir: '/x', notes: [], base: { message: '', failed: false, skipRest: false }, hooks: {}, onPath: () => true };
  const f = repoFindings({ ...base, intelFlavor: { name: 'serena', missing: missingPrerequisites('serena', (b) => b === 'uv') } });
  assert.equal(f.problems[0]!.kind, 'intel_prerequisite_missing');
  assert.match(f.problems[0]!.message, /uv tool install/);
  assert.equal(repoFindings({ ...base, intelFlavor: { name: 'serena', missing: [] } }).problems.length, 0);
});

test('shared language servers are linked into the service home once, when they exist', () => {
  const links: string[] = [];
  const { deps, dirs } = fakeDeps({ link: (t, p) => { links.push(`${t} -> ${p}`); dirs.add(p); } });
  dirs.add('/opt/crew/serena/language_servers');
  const p = serenaPaths('/s', 'r', '2914');
  startSerena(deps, { ...start, languageServers: '/opt/crew/serena/language_servers' });
  assert.deepEqual(links, [`/opt/crew/serena/language_servers -> ${p.home}/language_servers`]);
  startSerena(deps, { ...start, languageServers: '/opt/crew/serena/language_servers' });
  assert.equal(links.length, 1);
  const none = fakeDeps({ link: (t) => { links.push(t); } });
  startSerena(none.deps, { ...start, languageServers: '/missing' });
  assert.equal(links.length, 1);
});

test('a seed cache replaces the main checkout cache for a first start, and is copied rather than used in place', () => {
  const { deps, dirs, log } = fakeDeps();
  const p = serenaPaths('/s', 'r', '2914');
  dirs.add(`${p.mainProject}/cache`);
  dirs.add('/cache/intel/forge.test/acme/widgets/cache');
  startSerena(deps, { ...start, noMainIndex: true, seedCache: '/cache/intel/forge.test/acme/widgets/cache' });
  assert.deepEqual(log.filter((l) => l.startsWith('copy')), [`copy /cache/intel/forge.test/acme/widgets/cache -> ${p.project}/cache`]);
});

test('a seed cache that is absent leaves the cold start as it was', () => {
  const { deps, log } = fakeDeps();
  startSerena(deps, { ...start, noMainIndex: true, seedCache: '/cache/intel/none/cache' });
  assert.deepEqual(log.filter((l) => l.startsWith('copy')), []);
});

// CREW-4520: Serena requires a language list, so with no committed file it detects one itself.
test('without a committed project.yml serena generates one, forced read-only, over any earlier stub', () => {
  const { deps, files, log } = fakeDeps();
  const p = serenaPaths('/s', 'r', '2914');
  files.set(`${p.project}/project.yml`, 'read_only: true\n');
  assert.equal(startSerena(deps, { ...start, noMainIndex: true }).code, 0);
  assert.equal(files.get(`${p.project}/project.yml`), 'language_servers:\n- typescript\nread_only: true\n');
  assert.deepEqual(log.map((l) => l.split(' ')[0]), ['create', 'spawn']);
});

test('a committed project.yml is used as it is, with no detection', () => {
  const { deps, files, log } = fakeDeps();
  files.set('/w/crew-2914/.serena/project.yml', 'language_servers:\n- swift\n');
  startSerena(deps, { ...start, noMainIndex: true });
  assert.equal(files.get(`${serenaPaths('/s', 'r', '2914').project}/project.yml`), 'language_servers:\n- swift\nread_only: true\n');
  assert.ok(!log.some((l) => l.startsWith('create')));
});

test('a failed detection is a failed start that says why, and no service is spawned', () => {
  const { deps, log } = fakeDeps({ createProject: () => { throw new Error('serena project create failed: boom'); } });
  const r = startSerena(deps, { ...start, noMainIndex: true });
  assert.equal(r.code, 1);
  assert.match(r.output, /serena project create failed: boom/);
  assert.ok(!log.some((l) => l.startsWith('spawn')));
});

// CREW-4388: `issue_id` numbers below 100 are zero-padded (`ISSUE-012`); `up` starts with the number, `down` drops by the string.
test('a padded issue number removes the folder the start created', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'serena-pad-'));
  const deps = realFsDeps();
  assert.equal(startSerena(deps, { ...start, stateDir, ticket: Number('012'), noMainIndex: true }).code, 0);
  assert.ok(existsSync(join(stateDir, 'intel', 'r', '12')));
  removeIntelDir(stateDir, 'r', '012');
  assert.deepEqual(readdirSync(join(stateDir, 'intel', 'r')), []);
});

// CREW-4448: the attach file and the service state are one folder, however the number and route are spelled.
test('the attach file and the service state share one folder, and removal leaves nothing', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'serena-one-'));
  const deps = realFsDeps();
  assert.equal(startSerena(deps, { ...start, stateDir, route: 'ws/proj', ticket: 12, noMainIndex: true }).code, 0);
  const file = attachFilePath(stateDir, 'ws/proj', '012');
  writeAttachFile(file, 'http://127.0.0.1:9/mcp');
  assert.equal(dirname(file), serenaPaths(stateDir, 'ws/proj', '12').project);
  removeIntelDir(stateDir, 'ws/proj', '012');
  assert.deepEqual(readdirSync(join(stateDir, 'intel', 'ws', 'proj')), []);
  assert.deepEqual(readdirSync(join(stateDir, 'intel')), ['ws']);
});

test('removing never touches the main-checkout index', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'serena-main-'));
  mkdirSync(serenaPaths(stateDir, 'r', '1').mainProject, { recursive: true });
  removeIntelDir(stateDir, 'r', 'main');
  assert.ok(existsSync(serenaPaths(stateDir, 'r', '1').mainProject));
});
