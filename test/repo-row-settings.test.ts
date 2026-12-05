import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseRepoConfig, resolveRepoConfig, type EffectiveRepoConfig, type ShipRepoSettings } from '../src/repo-config.ts';
import { REPO_ROW_SETTINGS, formatRowProblem, repoRowCells, type RepoRowCells } from '../src/repo-row-settings.ts';
import { DEFAULT_CONTRACT, resolveContract } from '../src/contract.ts';
import { mirrorBaseOf, resolvedPathFor, rowSettingsFor, type Route } from '../src/config.ts';
import { refreshRepoRows, resetRepoRefreshCooldown } from '../src/repo-refresh.ts';
import { FIELD_ENTRIES } from '../src/tracker-interface.ts';
import { repoFindings } from '../src/doctor-problems.ts';

const DIR = '/work/thing';
/** A contract that speaks only where a test adds lines. */
const file = (extra = ''): ReturnType<typeof parseRepoConfig> =>
  parseRepoConfig(`version: 1\nhooks:\n  deploy: ./deploy.sh\n  released: ./released.sh\n${extra}`, `${DIR}/.crew.yaml`);

const effective = (extra: string | null, row?: RepoRowCells, ship?: ShipRepoSettings): EffectiveRepoConfig =>
  resolveRepoConfig(extra === null ? null : file(extra), ship, DIR, row);

interface Case {
  /** Provenance key. */
  key: string;
  cell: RepoRowCells;
  get: (c: EffectiveRepoConfig) => unknown;
  fromRow: unknown;
  yaml: string;
  fromFile: unknown;
}

const CASES: Case[] = [
  { key: 'platform', cell: { platform: 'macos' }, get: (c) => c.platform, fromRow: 'macos', yaml: 'platform: linux\n', fromFile: 'linux' },
  { key: 'release.mode', cell: { releaseMode: 'external' }, get: (c) => c.release.mode, fromRow: 'external', yaml: 'release:\n  mode: local\n', fromFile: 'local' },
  { key: 'release.ci.provider', cell: { ciProvider: 'github' }, get: (c) => c.release.ci.provider, fromRow: 'github', yaml: 'release:\n  ci:\n    provider: none\n', fromFile: 'none' },
  { key: 'release.versioning', cell: { versioning: 'none' }, get: (c) => c.release.versioning, fromRow: 'none', yaml: 'release:\n  versioning: auto\n', fromFile: 'auto' },
  { key: 'release.versionFiles', cell: { versionFiles: 'a.json\n\n  b.json  \n' }, get: (c) => c.release.versionFiles, fromRow: ['a.json', 'b.json'], yaml: 'release:\n  versionFiles: [package.json]\n', fromFile: ['package.json'] },
  { key: 'release.changelog', cell: { changelogPath: 'docs/CHANGES.md' }, get: (c) => c.release.changelog, fromRow: 'docs/CHANGES.md', yaml: 'release:\n  changelog: CHANGELOG.md\n', fromFile: 'CHANGELOG.md' },
  { key: 'release.verify.match', cell: { verifyMatch: 'version' }, get: (c) => c.release.verify.match, fromRow: 'version', yaml: 'release:\n  verify:\n    match: commit\n', fromFile: 'commit' },
  { key: 'release.verify.timeoutSeconds', cell: { verifyTimeoutSeconds: 900 }, get: (c) => c.release.verify.timeoutSeconds, fromRow: 900, yaml: 'release:\n  verify:\n    timeoutSeconds: 600\n', fromFile: 600 },
  { key: 'release.verify.intervalSeconds', cell: { verifyIntervalSeconds: '30' }, get: (c) => c.release.verify.intervalSeconds, fromRow: 30, yaml: 'release:\n  verify:\n    intervalSeconds: 15\n', fromFile: 15 },
  { key: 'branch.base', cell: { branchBase: 'develop' }, get: (c) => c.branch.base, fromRow: 'develop', yaml: 'branch:\n  base: main\n', fromFile: 'main' },
  { key: 'branch.name', cell: { branchName: 'work/{number}' }, get: (c) => c.branch.name, fromRow: 'work/{number}', yaml: 'branch:\n  name: issue-{number}\n', fromFile: 'issue-{number}' },
  { key: 'branch.push', cell: { branchPush: 'review/{number}' }, get: (c) => c.branch.push, fromRow: 'review/{number}', yaml: 'branch:\n  push: mine/{number}\n', fromFile: 'mine/{number}' },
  { key: 'branch.remote', cell: { branchRemote: 'upstream' }, get: (c) => c.branch.remote, fromRow: 'upstream', yaml: 'branch:\n  remote: origin\n', fromFile: 'origin' },
  { key: 'branch.lowercase', cell: { branchLowercase: true }, get: (c) => c.branch.lowercase ?? false, fromRow: true, yaml: 'branch:\n  lowercase: false\n', fromFile: false },
  { key: 'worktrees.prefix', cell: { worktreePrefix: 'wt-' }, get: (c) => c.worktrees.prefix, fromRow: 'wt-', yaml: 'worktrees:\n  prefix: mine-\n', fromFile: 'mine-' },
  { key: 'worktrees.copy', cell: { worktreeCopy: '.env\napps/api/.env' }, get: (c) => c.worktrees.copy, fromRow: ['.env', 'apps/api/.env'], yaml: 'worktrees:\n  copy: []\n', fromFile: [] },
  { key: 'docs.triagePolicy', cell: { triagePolicyPath: 'docs/TRIAGE.md' }, get: (c) => c.docs.triagePolicy, fromRow: 'docs/TRIAGE.md', yaml: 'docs:\n  triagePolicy: T.md\n', fromFile: 'T.md' },
  { key: 'docs.designGuide', cell: { designGuidePath: 'docs/DESIGN.md' }, get: (c) => c.docs.designGuide, fromRow: 'docs/DESIGN.md', yaml: 'docs:\n  designGuide: D.md\n', fromFile: 'D.md' },
  { key: 'docs.styleGuideCopy', cell: { styleGuideCopyPath: 'docs/STYLE.md' }, get: (c) => c.docs.styleGuideCopy, fromRow: 'docs/STYLE.md', yaml: 'docs:\n  styleGuideCopy: S.md\n', fromFile: 'S.md' },
];

test('every row setting has a precedence case here', () => {
  assert.deepEqual(CASES.map((c) => c.key).sort(), REPO_ROW_SETTINGS.map((s) => s.setting).sort());
});

for (const c of CASES) {
  test(`${c.key}: the row's value applies when the file says nothing, and provenance names the tracker`, () => {
    for (const cfg of [effective('', c.cell), effective(null, c.cell)]) {
      assert.deepEqual(c.get(cfg), c.fromRow);
      assert.equal(cfg.provenance[c.key], 'tracker');
    }
  });

  test(`${c.key}: the file wins over the row, even when it states the default`, () => {
    const cfg = effective(c.yaml, c.cell);
    assert.deepEqual(c.get(cfg), c.fromFile);
    assert.notEqual(cfg.provenance[c.key], 'tracker');
  });

  test(`${c.key}: an empty cell changes nothing`, () => {
    const empty = Object.fromEntries(Object.keys(c.cell).map((k) => [k, '']));
    for (const yaml of [null, '', c.yaml]) {
      assert.deepEqual(effective(yaml, empty), effective(yaml));
      assert.deepEqual(effective(yaml, { [Object.keys(c.cell)[0]!]: null }), effective(yaml));
    }
  });
}

test('the ship\'s own settings win over the row where the ship has one', () => {
  const ship: ShipRepoSettings = {
    branch: { base: 'trunk' },
    worktrees: { prefix: 'ship-' },
    release: { mode: 'integrate', versionFiles: ['ship.json'], changelog: 'SHIP.md', verify: { timeoutSeconds: 700 } },
  };
  const row: RepoRowCells = {
    branchBase: 'develop', worktreePrefix: 'row-', releaseMode: 'external', versionFiles: 'row.json',
    changelogPath: 'ROW.md', verifyTimeoutSeconds: 900,
  };
  for (const yaml of [null, '']) {
    const cfg = effective(yaml, row, ship);
    assert.equal(cfg.branch.base, 'trunk');
    assert.equal(cfg.worktrees.prefix, 'ship-');
    assert.equal(cfg.release.mode, 'integrate');
    assert.deepEqual(cfg.release.versionFiles, ['ship.json']);
    assert.equal(cfg.release.changelog, 'SHIP.md');
    assert.equal(cfg.release.verify.timeoutSeconds, 700);
    for (const k of ['branch.base', 'worktrees.prefix', 'release.mode', 'release.versionFiles', 'release.changelog', 'release.verify.timeoutSeconds']) {
      assert.equal(cfg.provenance[k], 'ship', k);
    }
  }
});

test('a worktree prefix that is only the home project\'s ranks below the row', () => {
  const cfg = effective('', { worktreePrefix: 'row-' }, { worktrees: { prefix: 'tabl', prefixFromArea: true } });
  assert.equal(cfg.worktrees.prefix, 'row-');
  assert.equal(cfg.provenance['worktrees.prefix'], 'tracker');
  assert.equal(cfg.worktrees.prefixFromArea, undefined);
});

test('a branch name from the row also names the pushed branch', () => {
  const cfg = effective('', { branchName: 'work/{number}' });
  assert.equal(cfg.branch.push, 'work/{number}');
});

test('a row turning versioning off also turns the default tag off', () => {
  const cfg = effective('', { versioning: 'none' });
  assert.equal(cfg.release.tag, null);
});

const INVALID: Array<[keyof RepoRowCells, unknown]> = [
  ['platform', 'amiga'], ['releaseMode', 'yolo'], ['ciProvider', 'jenkins'], ['versioning', 'manual'], ['verifyMatch', 'vibes'],
  ['verifyTimeoutSeconds', 0], ['verifyTimeoutSeconds', -5], ['verifyIntervalSeconds', 'soon'],
  ['versionFiles', '../outside.json'], ['changelogPath', '/etc/passwd'], ['worktreeCopy', '.env\n../../secret'],
  ['triagePolicyPath', 'a/../../b'], ['designGuidePath', '~/design.md'], ['styleGuideCopyPath', 'C:\\style.md'],
  ['branchName', 'always-the-same'], ['branchPush', 'same'], ['branchBase', '-x'], ['branchRemote', 'a b'], ['worktreePrefix', 'a/b'],
];

for (const [key, value] of INVALID) {
  test(`an unacceptable ${key} (${JSON.stringify(value)}) is ignored and reported`, () => {
    const cfg = effective('', { [key]: value });
    const without = effective('');
    assert.deepEqual({ ...cfg, rowProblems: undefined }, { ...without, rowProblems: undefined });
    assert.equal(cfg.rowProblems?.length, 1);
    assert.equal(cfg.rowProblems![0]!.setting, REPO_ROW_SETTINGS.find((s) => s.key === key)!.setting);
    assert.equal(cfg.rowProblems![0]!.value, String(value));
  });
}

test('an interval longer than the timeout drops the row\'s verify limits and says so', () => {
  const cfg = effective('', { verifyIntervalSeconds: 5000 });
  assert.equal(cfg.release.verify.intervalSeconds, 15);
  assert.equal(cfg.rowProblems?.[0]?.setting, 'release.verify.intervalSeconds');
});

test('only the listed columns are read from a row: hooks, shell and sandbox never are', () => {
  const row = {
    id: 'r1', platform: 'macos', hooks: 'rm -rf .', test: './evil', shell: '/bin/evil', sandbox: '{}',
    sandbox_hosts: 'evil.example', hosts: 'evil.example', setup: './evil', deploy: './evil',
  };
  const cells = repoRowCells(row, DEFAULT_CONTRACT.repos);
  assert.deepEqual(cells, { platform: 'macos' });
  const smuggled = { ...cells, hooks: { test: './evil' }, shell: '/bin/evil', sandbox: {}, sandboxNetwork: {} } as RepoRowCells;
  const cfg = effective('', smuggled);
  const base = effective('');
  assert.deepEqual(cfg.hooks, base.hooks);
  assert.equal(cfg.shell, base.shell);
  assert.equal(cfg.sandbox, undefined);
  assert.equal(cfg.sandboxNetwork, undefined);
});

test('a row without the new columns yields no settings and no problems', () => {
  assert.equal(repoRowCells({ id: 'r1', name: 'thing', remote: 'o/thing' }, DEFAULT_CONTRACT.repos), undefined);
  assert.equal(repoRowCells({ id: 'r1', versioning: null, version_files: '  \n ' }, DEFAULT_CONTRACT.repos), undefined);
  assert.equal(effective('', undefined).rowProblems, undefined);
});

test('cells are read through the mapped column names, and a choice object or case is accepted', () => {
  const contract = resolveContract({ repos: { ...DEFAULT_CONTRACT.repos, versioning: 'ver_scheme' } });
  assert.deepEqual(repoRowCells({ ver_scheme: 'None' }, contract.repos), { versioning: 'None' });
  assert.equal(effective('', { versioning: 'None' }).release.versioning, 'none');
});

test('each row setting is an optional tracker interface role with the Map\'s column name', () => {
  const columns: Record<string, string> = {
    platform: 'platform', releaseMode: 'release_mode', ciProvider: 'ci_provider', versioning: 'versioning', versionFiles: 'version_files',
    changelogPath: 'changelog_path', verifyMatch: 'verify_match', verifyTimeoutSeconds: 'verify_timeout_seconds',
    verifyIntervalSeconds: 'verify_interval_seconds', branchBase: 'branch_base', branchName: 'branch_name', branchPush: 'branch_push',
    branchRemote: 'branch_remote', branchLowercase: 'branch_lowercase', worktreePrefix: 'worktree_prefix', worktreeCopy: 'worktree_copy',
    triagePolicyPath: 'triage_policy_path', designGuidePath: 'design_guide_path', styleGuideCopyPath: 'style_guide_copy_path',
  };
  assert.deepEqual(REPO_ROW_SETTINGS.map((s) => s.key).sort(), Object.keys(columns).sort());
  for (const s of REPO_ROW_SETTINGS) {
    const entry = FIELD_ENTRIES.find((e) => e.contractPath === `repos.${s.key}`);
    assert.ok(entry, s.key);
    assert.equal(entry!.optional, true, s.key);
    assert.equal(entry!.defaultColumn, columns[s.key], s.key);
  }
});

function routeFixture() {
  const stateDir = mkdtempSync(join(tmpdir(), 'crew-row-'));
  const resolved = { workspaceId: 'w', reposModelId: 'repos', repoNames: { a: 'alpha' }, models: {}, seats: {} };
  const route = {
    route: 'ws/proj', repos: {}, dirIsCloneBase: true, dir: stateDir, reposBasePath: join(stateDir, 'repos'), resolved,
  } as unknown as Route; // a partial Route: only the fields the row lookup reads
  const path = resolvedPathFor(stateDir, route.route);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify({ ...resolved, keep: 'me' }));
  return { stateDir, route, path };
}

test('a refresh puts the row in the route\'s resolved data, and clearing the cell removes it', async () => {
  resetRepoRefreshCooldown();
  const { stateDir, route, path } = routeFixture();
  const refresh = (branch_base: string | null) => refreshRepoRows({
    route, stateDir, columns: DEFAULT_CONTRACT.repos, fetchRows: async () => [{ id: 'a', name: 'alpha', branch_base }],
  });
  await refresh('develop');
  assert.deepEqual(rowSettingsFor(route, 'alpha'), { branchBase: 'develop' });
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).repoSettings.a.branchBase, 'develop');
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).keep, 'me');
  await refresh(null);
  assert.equal(rowSettingsFor(route, 'alpha'), undefined);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).repoSettings, undefined);
});

test('an unchanged refresh does not rewrite the resolved file, and a failed read keeps what was known', async () => {
  const { stateDir, route, path } = routeFixture();
  const before = readFileSync(path, 'utf8');
  const rows = async () => [{ id: 'a', name: 'alpha' }];
  await refreshRepoRows({ route, stateDir, columns: DEFAULT_CONTRACT.repos, fetchRows: rows });
  assert.equal(readFileSync(path, 'utf8'), before);
  route.resolved!.repoSettings = { a: { branchBase: 'develop' } };
  await refreshRepoRows({ route, stateDir, columns: DEFAULT_CONTRACT.repos, fetchRows: async () => { throw new Error('offline'); } });
  assert.deepEqual(rowSettingsFor(route, 'alpha'), { branchBase: 'develop' });
});

test('the single checkout of a one-repository route reads its row whatever the directory is called', () => {
  const route = {
    route: 'ws/proj', repos: {}, dir: '/work/renamed', dirIsCloneBase: false,
    resolved: { repoNames: { a: 'alpha' }, repoSettings: { a: { platform: 'unix' } } },
  } as unknown as Route; // a partial Route: only the fields the row lookup reads
  assert.deepEqual(rowSettingsFor(route, 'renamed'), { platform: 'unix' });
});

test('doctor reports a refused cell with the repository, the setting and the value, without blocking', () => {
  const problem = effective('', { releaseMode: 'yolo' }).rowProblems![0]!;
  const message = formatRowProblem('thing', problem);
  for (const part of ['thing', 'release.mode', 'yolo']) assert.match(message, new RegExp(part.replace('.', '\\.')));
  const found = repoFindings({
    route: 'ws/proj', repo: 'thing', dir: DIR, notes: [], base: { message: '', failed: false, skipRest: false },
    hooks: {}, onPath: () => true, rowProblems: [problem],
  });
  assert.deepEqual(found.problems.map((p) => [p.severity, p.kind, p.message]), [['note', 'repo_row_setting', message]]);
});

test('a repository read from a mirror looks on the row\'s base branch when the ship names none', () => {
  const route = {
    route: 'ws/proj', repos: {}, dir: '/work/alpha', dirIsCloneBase: false,
    resolved: { repoNames: { a: 'alpha' }, repoSettings: { a: { branchBase: 'develop' } } },
  } as unknown as Route; // a partial Route: only the fields the lookup reads
  assert.equal(mirrorBaseOf(route, 'alpha'), 'develop');
  assert.equal(mirrorBaseOf({ ...route, branch: { base: 'trunk' } } as Route, 'alpha'), 'trunk');
  assert.equal(mirrorBaseOf({} as Route, 'alpha'), 'main');
});

test('a file that disagrees with the row on a choice, a list and a number gives one notice each, with both values', () => {
  const cfg = effective(
    'release:\n  mode: local\n  versionFiles: [package.json]\n  verify:\n    timeoutSeconds: 600\n',
    { releaseMode: 'external', versionFiles: 'a.json\nb.json', verifyTimeoutSeconds: 900 },
  );
  assert.deepEqual(cfg.rowDifferences, [
    { setting: 'release.mode', appValue: 'external', fileValue: 'local' },
    { setting: 'release.versionFiles', appValue: 'a.json, b.json', fileValue: 'package.json' },
    { setting: 'release.verify.timeoutSeconds', appValue: '900', fileValue: '600' },
  ]);
  assert.equal(cfg.release.mode, 'local');
});

test('equivalent spellings, agreement and an empty app value report nothing', () => {
  const same = effective(
    'release:\n  mode: local\n  versionFiles: [b.json, a.json]\n  verify:\n    timeoutSeconds: 600\n',
    { releaseMode: ' LOCAL ', versionFiles: 'a.json\n\n b.json ', verifyTimeoutSeconds: '600' },
  );
  assert.equal(same.rowDifferences, undefined);
  assert.equal(effective('release:\n  mode: local\n', {}).rowDifferences, undefined);
  assert.equal(effective('release:\n  mode: local\n', undefined).rowDifferences, undefined);
  // A file that says nothing is not a difference: the row simply supplies the value.
  assert.equal(effective('', { releaseMode: 'external' }).rowDifferences, undefined);
});

test('a refused cell is a problem, not a difference', () => {
  assert.equal(effective('release:\n  mode: local\n', { releaseMode: 'yolo' }).rowDifferences, undefined);
});

test('doctor carries a difference as a notice with the setting and both values, and it never blocks', () => {
  const d = effective('release:\n  mode: local\n', { releaseMode: 'external' }).rowDifferences![0]!;
  const found = repoFindings({
    route: 'ws/proj', repo: 'thing', dir: DIR, notes: [], base: { message: '', failed: false, skipRest: false },
    hooks: {}, onPath: () => true, rowDifferences: [d],
  });
  assert.deepEqual(found.problems.map((p) => [p.severity, p.kind, p.repo, p.setting, p.appValue, p.fileValue]), [
    ['note', 'repo_row_overridden', 'thing', 'release.mode', 'external', 'local'],
  ]);
  assert.match(found.problems[0]!.message, /thing: release\.mode is external in the Issues app but local in its \.crew\.yaml; the file's value is in effect/);
});
