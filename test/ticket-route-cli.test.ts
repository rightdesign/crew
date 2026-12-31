// CREW-4270: `crew footprint`, `crew ask` and `crew sync` run without a route on a ship with several, through the real CLI.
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

type TicketRow = { id: string; issue_id: string; issue_tag?: string; title?: string; status?: string; assignee_id?: string };

async function ship(tickets: Array<TicketRow[]>, periscopes: Array<{ ticket: string; worktree: string }> = []) {
  const home = mkdtempSync(join(tmpdir(), 'crew-ticket-route-'));
  mkdirSync(join(home, 'state'));
  writeFileSync(join(home, '.env'), 'KEY=k\n');
  const trackers: FakeTracker[] = [];
  const routes: string[] = [];
  for (const [i, rows] of tickets.entries()) {
    const t = new FakeTracker()
      .table('i', rows.map((r) => ({ status: 'in_progress', updated_at: '2026-12-01T00:00:00Z', ...r })))
      .table('c', []).table('w', []).table('q', []).table('a', [])
      .table('s', [{ id: 'ship1', name: 'Test Ship' }])
      .table('p', i > 0 ? [] : periscopes.map((p, n) => ({ id: `per${n}`, ship_id: 'ship1', issue_id: p.ticket, state: 'live', worktree: join(home, p.worktree) })))
      .schema('i', ['issue_id', 'issue_tag']).schema('c', []).schema('s', []).schema('p', ['issue_id', 'state']);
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
      shipsModelId: s
      periscopesModelId: p
      questionsModelId: q
      answersModelId: a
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
  /** Cuts `<home>/<name>` as a worktree of one route's checkout, the first by default. */
  const worktree = (name: string, route = 0, branch = name) => {
    git(join(home, `repo${route}`), 'worktree', 'add', '-q', '-b', branch, join(home, name));
    return join(home, name);
  };
  return { home, trackers, run, worktree, stop: () => Promise.all(trackers.map((t) => t.stop())) };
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

// CREW-4374: this board takes the tag's number from somewhere other than issue_id.
const TAGGED = { id: 't0', issue_id: 'ISSUE-900', issue_tag: 'TABL-12', assignee_id: 'd' };
/** Each affected command, spelled for one ticket argument. */
const COMMANDS = (arg: string): string[][] => [
  ['footprint', arg, 'src/a.ts', '--dry-run'],
  ['ask', arg, '--question', 'Which way?', '--dry-run'],
  ['unassign', arg, '--dry-run'],
  ['worktree', arg, '--dry-run'],
];

for (const arg of ['TABL-12', '12']) {
  test(`every ticket command finds a ticket by ${arg} when its issue_id number differs`, async () => {
    const s = await ship([[TAGGED]]);
    try {
      for (const cmd of COMMANDS(arg)) {
        const r = await s.run(...cmd);
        assert.equal(r.code, 0, `${cmd.join(' ')}: ${r.out}`);
        assert.match(r.out, /would /, cmd.join(' '));
      }
    } finally { await s.stop(); }
  });
}

test('worktree finds a draft by its tag number', async () => {
  const s = await ship([[{ ...TAGGED, status: 'draft' }]]);
  try {
    for (const arg of ['TABL-12', '12']) {
      const r = await s.run('worktree', arg, '--dry-run');
      assert.equal(r.code, 0, r.out);
    }
  } finally { await s.stop(); }
});

for (const other of ['in_progress', 'draft']) {
  test(`a bare number matching one ticket by tag and another (${other}) by issue_id is refused`, async () => {
    const s = await ship([[TAGGED, { id: 't1', issue_id: 'ISSUE-12', issue_tag: 'TABL-55', assignee_id: 'd', status: other }]]);
    try {
      // Drafts are only ever looked at by `worktree`.
      const cmds = COMMANDS('12').filter((c) => other !== 'draft' || c[0] === 'worktree');
      for (const cmd of cmds) {
        const r = await s.run(...cmd.filter((a) => a !== '--dry-run'));
        assert.equal(r.code, 2, `${cmd.join(' ')}: ${r.out}`);
        assert.match(r.out, /TABL-12 \(ISSUE-900\)/, cmd.join(' '));
        assert.match(r.out, /TABL-55 \(ISSUE-12\)/, cmd.join(' '));
      }
      assert.deepEqual(s.trackers[0]!.writes, []);
      assert.deepEqual(s.trackers[0]!.events, []);
    } finally { await s.stop(); }
  });
}

test('an ambiguous bare number is refused on a ship with several routes too', async () => {
  const s = await ship([[], [TAGGED, { id: 't1', issue_id: 'ISSUE-12' }]]);
  try {
    for (const cmd of [['footprint', '12'], ['worktree', '12']]) {
      const r = await s.run(...cmd);
      assert.equal(r.code, 2, r.out);
      assert.match(r.out, /TABL-12 \(ISSUE-900\)/);
    }
    assert.deepEqual(s.trackers[1]!.events, []);
  } finally { await s.stop(); }
});

test('a ticket that is not found is reported as typed, without pointing at doctor', async () => {
  for (const routes of [[[TAGGED]], [[], [TAGGED]]]) {
    const s = await ship(routes);
    try {
      for (const cmd of COMMANDS('CREW-12')) {
        const r = await s.run(...cmd);
        assert.equal(r.code, 2, `${cmd.join(' ')}: ${r.out}`);
        assert.match(r.out, /CREW-12 \(issue_tag CREW-12\)/, cmd.join(' '));
        assert.match(r.out, /full tag/, cmd.join(' '));
        assert.doesNotMatch(r.out, /ISSUE-12|crew doctor/, cmd.join(' '));
      }
    } finally { await s.stop(); }
  }
});

// CREW-4380: `drop` removes a worktree, so on a board whose tag numbers differ it must not go by the typed digits.
for (const arg of ['TABL-12', '12']) {
  for (const own of ['repo0-tabl-12', 'repo0-issue-900']) {
    test(`drop ${arg} removes the ticket's own worktree (${own}), closed or not`, async () => {
      const s = await ship([[{ ...TAGGED, status: 'closed_deployed' }]]);
      try {
        const wt = s.worktree(own);
        const r = await s.run('drop', 'r0/issues', arg);
        assert.equal(r.code, 0, r.out);
        assert.equal(existsSync(wt), false, r.out);
      } finally { await s.stop(); }
    });
  }
}

test('drop never takes the worktree of the ticket whose issue_id holds the tag number', async () => {
  const s = await ship([[TAGGED]]);
  try {
    const other = s.worktree('repo0-issue-12');
    for (const arg of ['TABL-12', '12']) {
      const r = await s.run('drop', 'r0/issues', arg);
      assert.equal(r.code, 2, r.out);
      assert.match(r.out, /no worktree for TABL-12/);
    }
    assert.equal(existsSync(other), true);
  } finally { await s.stop(); }
});

// QA bounce: the ticket's own two numbers agreeing says nothing about another ticket's tag carrying that number.
const AGREEING = { id: 'a', issue_id: 'ISSUE-50', issue_tag: 'ZED-50' };
const BORROWED = { id: 'b', issue_id: 'ISSUE-900', issue_tag: 'ABC-50' };

test('drop by tag leaves the worktree of another ticket whose tag carries the same number', async () => {
  const s = await ship([[AGREEING, BORROWED]]);
  try {
    const other = s.worktree('repo0-abc-50');
    const alone = await s.run('drop', 'r0/issues', 'ZED-50');
    assert.equal(alone.code, 2, alone.out);
    assert.match(alone.out, /no worktree for ZED-50/);
    assert.equal(existsSync(other), true);
    const own = s.worktree('repo0-zed-50');
    const both = await s.run('drop', 'r0/issues', 'ZED-50');
    assert.equal(both.code, 0, both.out);
    assert.deepEqual([existsSync(own), existsSync(other)], [false, true], both.out);
  } finally { await s.stop(); }
});

test('drop still takes a worktree named only by a number no other ticket carries', async () => {
  const s = await ship([[AGREEING]]);
  try {
    const wt = s.worktree('repo0-old-50');
    const r = await s.run('drop', 'r0/issues', 'ZED-50');
    assert.equal(r.code, 0, r.out);
    assert.equal(existsSync(wt), false, r.out);
  } finally { await s.stop(); }
});

test('periscope down by number ignores the board of a route with no periscope', async () => {
  const s = await ship([[TAGGED], [AGREEING, { ...BORROWED, issue_tag: 'ABC-12' }, { id: 'c', issue_id: 'ISSUE-12', issue_tag: 'ZED-12' }]],
    [{ ticket: 't0', worktree: 'repo0-tabl-12' }]);
  try {
    const r = await s.run('periscope', 'down', '12', '--keep', '--dry-run');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /would end the periscope for TABL-12/);
  } finally { await s.stop(); }
});

test('drop refuses an ambiguous bare number and an unknown tag, removing nothing', async () => {
  const s = await ship([[TAGGED, { id: 't1', issue_id: 'ISSUE-12', issue_tag: 'TABL-55', status: 'closed_deployed' }]]);
  try {
    const trees = [s.worktree('repo0-issue-12'), s.worktree('repo0-tabl-12')];
    const both = await s.run('drop', 'r0/issues', '12');
    assert.equal(both.code, 2, both.out);
    assert.match(both.out, /TABL-12 \(ISSUE-900\)/);
    assert.match(both.out, /TABL-55 \(ISSUE-12\)/);
    const unknown = await s.run('drop', 'r0/issues', 'CREW-12');
    assert.equal(unknown.code, 2, unknown.out);
    assert.match(unknown.out, /CREW-12 \(issue_tag CREW-12\)/);
    assert.deepEqual(trees.map((t) => existsSync(t)), [true, true]);
  } finally { await s.stop(); }
});

test('drop refuses a draft named by its tag', async () => {
  const s = await ship([[{ ...TAGGED, status: 'draft' }]]);
  try {
    const wt = s.worktree('repo0-tabl-12');
    const r = await s.run('drop', 'r0/issues', 'TABL-12');
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /periscope down TABL-12/);
    assert.equal(existsSync(wt), true);
  } finally { await s.stop(); }
});

test('drop with the board unreachable goes by number, and by the whole tag for a tag', async () => {
  const s = await ship([[]]);
  try {
    const numbered = s.worktree('repo0-issue-12');
    await s.trackers[0]!.stop();
    const tag = await s.run('drop', 'r0/issues', 'TABL-12');
    assert.equal(tag.code, 2, tag.out);
    assert.equal(existsSync(numbered), true);
    const bare = await s.run('drop', 'r0/issues', '12');
    assert.equal(bare.code, 0, bare.out);
    assert.equal(existsSync(numbered), false);
  } finally { await s.stop().catch(() => {}); }
});

for (const arg of ['TABL-12', '12']) {
  test(`periscope down and --resume find the periscope by ${arg}`, async () => {
    const s = await ship([[TAGGED]], [{ ticket: 't0', worktree: 'repo0-tabl-12' }]);
    try {
      const down = await s.run('periscope', 'down', arg, '--keep', '--dry-run');
      assert.equal(down.code, 0, down.out);
      assert.match(down.out, /would end the periscope for TABL-12/);
      const resume = await s.run('periscope', 'up', '--resume', arg, '--dry-run');
      assert.equal(resume.code, 0, resume.out);
      assert.match(resume.out, /would rerun ports .*repo0-tabl-12/);
    } finally { await s.stop(); }
  });
}

test('periscope down and --resume refuse an ambiguous bare number', async () => {
  const s = await ship(
    [[TAGGED, { id: 't1', issue_id: 'ISSUE-12', issue_tag: 'TABL-55' }]],
    [{ ticket: 't1', worktree: 'repo0-tabl-55' }],
  );
  try {
    for (const cmd of [['down', '12', '--keep'], ['up', '--resume', '12']]) {
      const r = await s.run('periscope', ...cmd, '--dry-run');
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, /TABL-12 \(ISSUE-900\)/);
      assert.match(r.out, /TABL-55 \(ISSUE-12\)/);
    }
    // The other ticket's periscope is not reached by this ticket's tag.
    const mine = await s.run('periscope', 'down', 'TABL-12', '--keep', '--dry-run');
    assert.equal(mine.code, 1, mine.out);
    assert.match(mine.out, /no periscope for ticket TABL-12/);
  } finally { await s.stop(); }
});

test('periscope up --issue takes the ticket the tag names', async () => {
  const s = await ship([[TAGGED, { id: 't1', issue_id: 'ISSUE-12', issue_tag: 'TABL-55', status: 'closed_deployed' }]]);
  try {
    writeFileSync(join(s.home, 'repo0', '.crew.yaml'), 'version: 1\nhooks:\n  deploy: "true"\n  preview: echo http://localhost:1\n');
    const r = await s.run('periscope', 'up', 'repo0', '--issue', 'TABL-12', '--assignee', 'd', '--dry-run');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /would hold TABL-12 /);
    const both = await s.run('periscope', 'up', 'repo0', '--issue', '12', '--assignee', 'd', '--dry-run');
    assert.equal(both.code, 1, both.out);
    assert.match(both.out, /TABL-55 \(ISSUE-12\)/);
  } finally { await s.stop(); }
});

// CREW-4381: `unassign` and `drop` run without a route, as their usage hints print them.
test('unassign with no route finds the ticket on whichever route has it', async () => {
  const s = await ship([[], [TAGGED]]);
  try {
    const r = await s.run('unassign', '12');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /cleared assignee on TABL-12/);
    assert.deepEqual([s.trackers[0]!.writes.length, s.trackers[1]!.writes.length], [0, 1]);
  } finally { await s.stop(); }
});

test('drop with no route finds a closed ticket on whichever route has it', async () => {
  const s = await ship([[], [{ ...TAGGED, status: 'closed_deployed' }]]);
  try {
    const wt = s.worktree('repo1-tabl-12', 1);
    const r = await s.run('drop', 'TABL-12');
    assert.equal(r.code, 0, r.out);
    assert.equal(existsSync(wt), false, r.out);
  } finally { await s.stop(); }
});

test('drop with no route works on a one-route ship', async () => {
  const s = await ship([[TAGGED]]);
  try {
    const wt = s.worktree('repo0-tabl-12');
    const r = await s.run('drop', '12');
    assert.equal(r.code, 0, r.out);
    assert.equal(existsSync(wt), false, r.out);
  } finally { await s.stop(); }
});

test('unassign and drop refuse a number two routes carry, changing nothing', async () => {
  const s = await ship([[TAGGED], [TAGGED]]);
  try {
    const trees = [s.worktree('repo0-tabl-12'), s.worktree('repo1-tabl-12', 1)];
    for (const command of ['unassign', 'drop']) {
      const r = await s.run(command, '12');
      assert.equal(r.code, 2, r.out);
      assert.match(r.out, /12 is (open )?on more than one route \(r0\/issues, r1\/issues\)/);
      assert.match(r.out, new RegExp(`crew ${command} ROUTE 12`));
    }
    assert.deepEqual(trees.map((t) => existsSync(t)), [true, true]);
    assert.deepEqual(s.trackers.flatMap((t) => t.writes), []);
  } finally { await s.stop(); }
});

test('drop with no route asks for one when no board has the ticket, removing nothing', async () => {
  const s = await ship([[], []]);
  try {
    const wt = s.worktree('repo0-issue-12');
    const r = await s.run('drop', '12');
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /no ticket matching .* on any enabled route/);
    assert.match(r.out, /crew drop ROUTE 12/);
    assert.equal(existsSync(wt), true);
  } finally { await s.stop(); }
});

test('drop with no route asks for one when a board cannot be read, removing nothing', async () => {
  const s = await ship([[TAGGED], []]);
  try {
    const wt = s.worktree('repo0-tabl-12');
    await s.trackers[1]!.stop();
    const r = await s.run('drop', '12');
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /could not ask the board of r1\/issues/);
    assert.match(r.out, /crew drop ROUTE 12/);
    assert.equal(existsSync(wt), true);
  } finally { await s.stop().catch(() => {}); }
});

// CREW-4399: `worktree` asks the board before it takes a directory by its number alone.
test("worktree leaves the directory of another ticket that shares the number", async () => {
  const s = await ship([[AGREEING, BORROWED]]);
  try {
    s.worktree('repo0-abc-50');
    const r = await s.run('worktree', 'ZED-50', '--dry-run');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /would cut \S*repo0-issue-50 /);
    assert.doesNotMatch(r.out, /abc-50/);
  } finally { await s.stop(); }
});

test('worktree reuses a directory named only by a number no other ticket carries', async () => {
  const s = await ship([[AGREEING]]);
  try {
    s.worktree('repo0-old-50');
    const r = await s.run('worktree', 'ZED-50', '--dry-run');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /repo0-old-50/);
  } finally { await s.stop(); }
});

test("drop leaves a directory ending in the tag when that is another ticket's issue number", async () => {
  const s = await ship([[{ id: 'x', issue_id: 'ISSUE-900', issue_tag: 'ZED-50' }, { id: 'y', issue_id: 'ISSUE-77', issue_tag: 'ZED-900' }]]);
  try {
    const other = s.worktree('repo0-zed-900');
    const r = await s.run('drop', 'r0/issues', 'ISSUE-77');
    assert.equal(r.code, 2, r.out);
    assert.equal(existsSync(other), true);
  } finally { await s.stop(); }
});

// QA bounce: with `{slug}` ahead of the number, the text before it names no ticket.
test("drop leaves another ticket's branch when {slug} comes before the number", async () => {
  const s = await ship([[
    { id: 'a', issue_id: 'ISSUE-11', title: 'Add widget' }, { id: 'b', issue_id: 'ISSUE-12', title: 'Fix login' },
  ]]);
  try {
    writeFileSync(join(s.home, 'repo0', '.crew.yaml'),
      'version: 1\nhooks:\n  test: t\n  build: b\n  deploy: d\nbranch:\n  name: "feature/{slug}-{number}"\n');
    const other = s.worktree('repo0-feature-add-widget-11', 0, 'feature/add-widget-11');
    const r = await s.run('drop', 'r0/issues', 'ISSUE-12');
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /no worktree for ISSUE-12/);
    assert.equal(existsSync(other), true);
  } finally { await s.stop(); }
});

// CREW-4382: a board that does not answer is a message, not a stack trace.
test('a ticket command with no route names the board it could not ask', async () => {
  const s = await ship([[], [{ id: 't1', issue_id: 'ISSUE-12' }]]);
  try {
    await s.trackers[0]!.stop();
    for (const cmd of [['footprint', '12', '--dry-run'], ['unassign', '12', '--dry-run'], ['ask', '12', '--question', 'Which way?', '--dry-run']]) {
      const r = await s.run(...cmd);
      assert.equal(r.code, 2, `${cmd.join(' ')}: ${r.out}`);
      assert.match(r.out, /could not ask the board of r0\/issues/, cmd.join(' '));
      assert.match(r.out, /ROUTE 12/, cmd.join(' '));
      assert.doesNotMatch(r.out, /^\s+at /m, cmd.join(' '));
    }
  } finally { await s.trackers[1]!.stop(); }
});

// CREW-4437: the same for a named or only route, and for `worktree` looking across routes.
const UNREACHABLE: string[][] = [
  ['footprint', '12', '--dry-run'],
  ['ask', '12', '--question', 'Which way?', '--dry-run'],
  ['unassign', '12', '--dry-run'],
  ['worktree', '12', '--dry-run'],
];

for (const [name, boards, route] of [['the only route', 1, []], ['a named route', 2, ['r0/issues']]] as const) {
  test(`a ticket command on ${name} says which board it could not ask`, async () => {
    const s = await ship(Array.from({ length: boards }, () => []));
    try {
      await s.trackers[0]!.stop();
      for (const [command, ...rest] of UNREACHABLE) {
        const r = await s.run(command!, ...route, ...rest);
        assert.equal(r.code, 2, `${command}: ${r.out}`);
        assert.match(r.out, new RegExp(`crew ${command}: could not ask the board of r0/issues`));
        assert.match(r.out, /crew doctor r0\/issues/, command);
        assert.doesNotMatch(r.out, /^\s+at /m, command);
      }
    } finally { await Promise.all(s.trackers.slice(1).map((t) => t.stop())); }
  });
}

test('worktree with no route names the board it could not ask', async () => {
  const s = await ship([[], [{ id: 't1', issue_id: 'ISSUE-12' }]]);
  try {
    await s.trackers[0]!.stop();
    const r = await s.run('worktree', '12', '--dry-run');
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /could not ask the board of r0\/issues/);
    assert.match(r.out, /crew worktree ROUTE 12/);
    assert.doesNotMatch(r.out, /^\s+at /m);
  } finally { await s.trackers[1]!.stop(); }
});

test('a write the board refuses is a message too', async () => {
  const s = await ship([[TAGGED]]);
  try {
    s.trackers[0]!.refuse('i', 'PATCH').refuse('q', 'POST');
    for (const cmd of [['unassign', '12'], ['ask', '12', '--question', 'Which way?']]) {
      const r = await s.run(...cmd);
      assert.equal(r.code, 2, `${cmd.join(' ')}: ${r.out}`);
      assert.match(r.out, /could not write to the board of r0\/issues/, cmd.join(' '));
      assert.doesNotMatch(r.out, /^\s+at /m, cmd.join(' '));
    }
  } finally { await s.stop(); }
});

test('periscope up on a route with no Pair seat raises a reconnect item and names connect', async () => {
  const s = await ship([[]]);
  try {
    const r = await s.run('periscope', 'up', 'r0/issues', 'repo0', '--topic', 'x', '--no-open');
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /has no Pair seat — pass --assignee CREW_ROW_ID — try: `crew connect r0\/issues`/);
    assert.doesNotMatch(r.out, /crew periscope list/);
    const status = await s.run('status', '--json', '--no-tracker');
    const doc = JSON.parse(status.out.slice(status.out.indexOf('{'))) as { ship: { attention: Array<{ key: string; remedy: { action: string; route?: string }; blocks?: { scope: string } }> } };
    const item = doc.ship.attention.find((i) => i.key === 'connect_incomplete:r0/issues:seat:pair');
    assert.deepEqual([item?.remedy.action, item?.remedy.route, item?.blocks?.scope], ['reconnect', 'r0/issues', 'seat'], status.out);
  } finally { await s.stop(); }
});

for (const [name, pairRows, action] of [
  ['no Pair row asks a person for one', 0, 'pick_seat'],
  ['one Pair row of this ship offers reconnect', 1, 'reconnect'],
  ['two Pair rows of this ship ask a person to choose', 2, 'pick_seat'],
] as const) {
  test(`periscope up with no stored Pair seat: ${name}`, async () => {
    const s = await ship([[]]);
    try {
      s.trackers[0]!
        .table('agents', [{ id: 'ag-pair', name: 'Pair' }]).schema('agents', [])
        .table('w', Array.from({ length: pairRows }, (_, n) => ({ id: `pair${n}`, ship_id: 'ship1', agent_id: 'ag-pair' })));
      await s.run('periscope', 'up', 'r0/issues', 'repo0', '--topic', 'x', '--no-open');
      const status = await s.run('status', '--json', '--no-tracker');
      const doc = JSON.parse(status.out.slice(status.out.indexOf('{'))) as { ship: { attention: Array<{ key: string; remedy: { action: string } }> } };
      assert.equal(doc.ship.attention.find((i) => i.key === 'connect_incomplete:r0/issues:seat:pair')?.remedy.action, action, status.out);
    } finally { await s.stop(); }
  });
}
