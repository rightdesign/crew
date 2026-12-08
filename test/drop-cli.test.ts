// CREW-4401: `crew drop` deletes the pushed branch once the ticket is on the base, under either of its names.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CREW, CREW_ENV } from './helpers/crew-bin.ts';
import { FakeTracker } from './helpers/fake-tracker.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'pipe' }).toString();

const BRANCH = 'tabl-12';
const TICKET = { id: 't0', issue_id: 'ISSUE-900', issue_tag: 'TABL-12', status: 'closed_deployed' };

/**
 * A ship whose ticket has a worktree and a pushed branch with work of its own, and whose base carries one
 * commit saying `message`. `after` then changes the origin, as a forge or another ship would.
 */
async function drop(message: string, arg = 'TABL-12', { offline = false, after = (_origin: string) => {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'crew-drop-'));
  mkdirSync(join(home, 'state'));
  writeFileSync(join(home, '.env'), 'KEY=k\n');
  const origin = join(home, 'origin');
  mkdirSync(origin);
  git(origin, 'init', '-q', '-b', 'main');
  git(origin, 'commit', '-q', '--allow-empty', '-m', 'init');
  git(origin, 'commit', '-q', '--allow-empty', '-m', message);
  const repo = join(home, 'repo');
  git(home, 'clone', '-q', origin, repo);
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, join(home, `repo-${BRANCH}`));
  git(join(home, `repo-${BRANCH}`), 'commit', '-q', '--allow-empty', '-m', 'wip');
  git(repo, 'push', '-q', 'origin', BRANCH);
  after(origin);
  // CREW-4448: the symbol service folder of the ticket (keyed by its `issue_id` number) and of ticket 12.
  const intel = (n: string) => join(home, 'state', 'intel', 'r0', 'issues', n);
  for (const n of ['900', '12']) mkdirSync(intel(n), { recursive: true });

  const tracker = new FakeTracker()
    .table('i', [{ updated_at: '2026-12-01T00:00:00Z', ...TICKET }])
    .table('c', []).table('w', [])
    .schema('i', ['issue_id', 'issue_tag']).schema('c', []);
  await tracker.start();
  const cfg = join(home, 'crew.yaml');
  writeFileSync(cfg, `ship:
  name: Test Ship
  agent: { bin: /bin/echo }
  stateDir: state
  logFile: ${join(home, 'crew.log')}
routes:
  - route: r0/issues
    enabled: true
    dir: ${repo}
    baseUrl: ${tracker.baseUrl}
    apiKeyFile: ${join(home, '.env')}
    apiKeyVar: KEY
    resolved:
      workspaceId: ws
      models: { issues: i, comments: c, crew: w }
      seats: { dev: d, design: g, qa: q }
      operator: o
`);
  if (offline) await tracker.stop();
  try {
    const child = spawn(process.execPath, [CREW, 'drop', 'r0/issues', arg], {
      env: { ...process.env, ...CREW_ENV, CREW_CONFIG: cfg, HOME: home }, cwd: home,
    });
    let out = '';
    child.stdout.on('data', (d: Buffer) => { out += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { out += d.toString(); });
    const [code] = (await once(child, 'close')) as [number | null];
    assert.equal(code, 0, out);
    return { out, kept: git(origin, 'branch', '--list', BRANCH).trim() !== '', intel: ['900', '12'].filter((n) => existsSync(intel(n))) };
  } finally {
    if (!offline) await tracker.stop();
  }
}

for (const name of ['TABL-12', 'ISSUE-900']) {
  test(`drop deletes the pushed branch when the base names only ${name}`, async () => {
    const r = await drop(`${name} Fix the thing`);
    assert.equal(r.kept, false, r.out);
  });
}

test('drop keeps the pushed branch when the base names neither, however close', async () => {
  const r = await drop('TABL-120 and ISSUE-12 are other tickets');
  assert.equal(r.kept, true, r.out);
  assert.match(r.out, /no commit on origin\/main carries TABL-12 yet/);
});

// CREW-4472: a commit that only mentions the ticket does not carry its work.
for (const mention of ['follow-up in TABL-12', 'Noticed while verifying ISSUE-900.', 'This closes TABL-12 off from nothing']) {
  test(`drop keeps the pushed branch when a commit body only says "${mention}"`, async () => {
    const r = await drop(`Other work\n\n${mention}`);
    assert.equal(r.kept, true, r.out);
  });
}

for (const line of ['Closes TABL-12.', 'Closes ISSUE-900', 'Changelog: The thing is fixed (TABL-12).']) {
  test(`drop deletes the pushed branch when a commit body has the line "${line}"`, async () => {
    const r = await drop(`The thing is fixed\n\n${line}`);
    assert.equal(r.kept, false, r.out);
  });
}

// A forge's merge commit may name the ticket nowhere crew reads, but the branch's own commits are on the base.
const forgeMerge = (origin: string) => git(origin, 'merge', '-q', '--no-ff', BRANCH, '-m', 'Merge pull request #1');

test('drop deletes the pushed branch once the base contains it', async () => {
  const r = await drop('Other work', 'TABL-12', { after: forgeMerge });
  assert.equal(r.kept, false, r.out);
});

test('drop keeps a pushed branch that gained commits elsewhere after it was merged', async () => {
  const r = await drop('Other work', 'TABL-12', {
    after: (origin) => {
      forgeMerge(origin);
      git(origin, 'checkout', '-q', BRANCH);
      git(origin, 'commit', '-q', '--allow-empty', '-m', 'more work from another ship');
      git(origin, 'checkout', '-q', 'main');
    },
  });
  assert.equal(r.kept, true, r.out);
});

// With no board, a typed tag is the only name known: its number may be another ticket's `issue_id`.
test('drop by tag with the board unreachable goes by the tag, not ISSUE- plus its number', async () => {
  const other = await drop('ISSUE-12 Someone else', 'tabl-12', { offline: true });
  assert.equal(other.kept, true, other.out);
  const own = await drop('TABL-12 Fix the thing', 'tabl-12', { offline: true });
  assert.equal(own.kept, false, own.out);
});

// CREW-4448: offline, a tag's number may be another ticket's `issue_id`, so nothing is removed by it.
test('drop removes the ticket\'s symbol service folder, and no other ticket\'s', async () => {
  assert.deepEqual((await drop('TABL-12 Fix the thing')).intel, ['12']);
  assert.deepEqual((await drop('TABL-12 Fix the thing', 'tabl-12', { offline: true })).intel, ['900', '12']);
});
