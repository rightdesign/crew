import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderEnvironment, pairFilingNote, type EnvironmentRepo } from '../src/environment.ts';
import { resolveRepoConfig, parseRepoConfig } from '../src/repo-config.ts';
import { DEFAULT_CONTRACT } from '../src/contract.ts';
import type { Route } from '../src/config.ts';

const route = {
  name: 'synthesis', enabled: true, workspace: 'issues', dir: '/w/synthesis',
  repos: {}, worktreePrefix: 'synthesis-issue-', platform: 'unix',
  baseUrl: 'https://board.example', hooks: {}, labels: {},
  release: {}, contract: undefined,
} as unknown as Route;

const repo = (name: string, dir: string, yaml: string): EnvironmentRepo => ({
  name, dir,
  config: resolveRepoConfig(parseRepoConfig(yaml, '.crew.yaml'), undefined, dir),
});

const SYN = 'version: 1\nhooks:\n  test: pnpm test\n  build: pnpm build\n  deploy: ./ship.sh\n';
const CREW = 'version: 1\nrelease:\n  mode: integrate\nhooks:\n  test: node --test\n  build: tsc --noEmit\n';

const render = (repos: EnvironmentRepo[]) =>
  renderEnvironment({ route, userAgent: 'crew/1', repos, contract: DEFAULT_CONTRACT });

test('one repo reads exactly as it always did', () => {
  const out = render([repo('synthesis', '/w/synthesis', SYN)]);
  assert.match(out, /## Your worktree/);
  assert.match(out, /## Hooks — the only commands you should run/);
  assert.doesNotMatch(out, /## The repositories this board covers/);
});

// CREW-2850. A `preview` hook is listed in the brief's table only when the
// repo declares it.
test('the hooks table lists preview only for a repo that declares it', () => {
  const withPreview = render([repo('synthesis', '/w/synthesis', SYN + '  preview: ./preview.sh\n')]);
  assert.match(withPreview, /\| `preview` \| start this worktree's dev server[^|]*\| `?\.\/preview\.sh`? \|/);
  assert.doesNotMatch(render([repo('synthesis', '/w/synthesis', SYN)]), /\| `preview` \|/);
});

// ISSUE-350. The environment is built before the session picks its ticket, so
// it cannot know which repo applies — it has to describe them all. Rendering
// only the route's first told a crew ticket to cut
// `../synthesis-issue-350` and to run Synthesis's test command.
test('several repos each get their own worktree name, branch and hooks', () => {
  const out = render([
    repo('synthesis', '/w/synthesis', SYN),
    repo('crew', '/w/crew', CREW),
  ]);
  assert.match(out, /## The repositories this board covers/);
  assert.match(out, /### synthesis — `\/w\/synthesis`/);
  assert.match(out, /### crew — `\/w\/crew`/);
  // Each repo's worktrees are named after that repo, not after the route —
  // and, per ISSUE-969's default (checkout dir name + branch name), after
  // this ticket's own branch too, not a bare number.
  assert.match(out, /`\.\.\/synthesis-<branch>`.*`\.\.\/synthesis-issue-000`/);
  assert.match(out, /`\.\.\/crew-<branch>`.*`\.\.\/crew-issue-000`/);
  assert.doesNotMatch(out, /`\.\.\/synthesis-issue-000`[\s\S]*### crew[\s\S]*`\.\.\/synthesis-issue-000`/);
  // And so are its commands: one hooks table for the board would name one
  // repo's test command as though it ran everywhere.
  assert.match(out, /Hooks for synthesis/);
  assert.match(out, /Hooks for crew/);
  assert.match(out, /`node --test`/);
  assert.match(out, /`pnpm test`/);
  // The queue is what says which section applies.
  assert.match(out, /`repo` column of your queue/);
});

// ISSUE-384. A workspace with no Epics table renders exactly as it does
// today — no mention of epics, no error — since `resolved.epicsModelId` is
// simply absent for it.
test('a workspace with no Epics table says nothing about epics', () => {
  const out = render([repo('synthesis', '/w/synthesis', SYN)]);
  assert.doesNotMatch(out, /epic/i);
});

test('a workspace with an Epics table lists it by id and names the column', () => {
  const withEpics = {
    ...route,
    resolved: {
      models: { issues: 'i', comments: 'c', crew: 'w' },
      epicsModelId: 'epics-model-id',
      seats: {}, operator: 'op', holds: [],
    },
  } as unknown as Route;
  const out = renderEnvironment({
    route: withEpics, userAgent: 'crew/1',
    repos: [repo('synthesis', '/w/synthesis', SYN)], contract: DEFAULT_CONTRACT,
  });
  assert.match(out, /- Epics: `epics-model-id`/);
  assert.match(out, /\| epic \| `epic_id` \|/);
  assert.match(out, /An epic is a body of work a ticket belongs to/);
});

// CREW-1322. The Environment section carries the workspace id and the
// Media Library upload recipe, so a session never has to reverse-engineer it.
test('names the workspace id and the attachment upload recipe', () => {
  const r = {
    ...route,
    resolved: {
      models: { issues: 'i', comments: 'c', crew: 'w' },
      workspaceId: 'ws-123', seats: {}, operator: 'op', holds: [],
    },
  } as unknown as Route;
  const out = renderEnvironment({
    route: r, userAgent: 'crew/1',
    repos: [repo('synthesis', '/w/synthesis', SYN)], contract: DEFAULT_CONTRACT,
  });
  assert.match(out, /- Workspace id: `ws-123`/);
  assert.match(out, /## Attaching a file to a comment/);
  assert.match(out, /\/api\/workspaces\/ws-123\/files/);
  assert.match(out, /targetMediaLibrary=true/);
  assert.match(out, /\$CREW_API_KEY/);
});

// CREW-1558. On TABL-1557 two runs guessed `files/<attachment id>` paths and
// reported the screenshot as a 404. With the Media Library table id in hand the
// brief names it and the record-then-file recipe; without it, it says nothing.
test('names the Media Library table and the attachment download recipe when the probe resolved it', () => {
  const r = {
    ...route,
    resolved: {
      models: { issues: 'i', comments: 'c', crew: 'w' },
      workspaceId: 'ws-123', seats: {}, operator: 'op', holds: [],
    },
  } as unknown as Route;
  const base = { route: r, userAgent: 'crew/1', repos: [repo('synthesis', '/w/synthesis', SYN)], contract: DEFAULT_CONTRACT };
  const out = renderEnvironment({ ...base, attachments: { mediaLibraryModelId: 'ml-77' } });
  assert.match(out, /- Media Library: `ml-77`/);
  assert.match(out, /## Opening a ticket's attachments/);
  assert.match(out, /\/api\/data-models\/ml-77\/records\/<attachment id>/);
  assert.match(out, /\/api\/workspaces\/ws-123\/files\/<storage_key>/);
  assert.match(out, /files_controller_download/);

  for (const absent of [renderEnvironment(base), renderEnvironment({ ...base, attachments: { mediaLibraryModelId: null } })]) {
    assert.doesNotMatch(absent, /Media Library: /);
    assert.doesNotMatch(absent, /Opening a ticket's attachments/);
  }
});

test('authorship bullets name only the columns the workspace has, and this ship\'s row (CREW-1371)', () => {
  const withRepo = [{ ...repo('synthesis', '/w/synthesis', SYN), id: 'repo-1' }];
  const present = renderEnvironment({
    route, userAgent: 'crew/1', repos: withRepo, contract: DEFAULT_CONTRACT,
    authorship: { issueAuthor: true, issueOperator: false, operatorId: null, issueShip: true, issueHeld: true, commentShip: true, commentPublicReply: true, shipId: 'ship-9' },
  });
  assert.match(present, /`filed_by_id`: your own Crew row id/);
  assert.match(present, /`ship_id`: `ship-9`/);
  assert.match(present, /`ship_id` on every comment you post: `ship-9`/);

  // The Issues table has no authorship columns yet: naming them would have
  // an agent write a column the workspace rejects, so nothing is named at all.
  const absent = renderEnvironment({
    route, userAgent: 'crew/1', repos: withRepo, contract: DEFAULT_CONTRACT,
    authorship: { issueAuthor: false, issueOperator: false, operatorId: null, issueShip: false, issueHeld: false, commentShip: false, commentPublicReply: false, shipId: 'ship-9' },
  });
  assert.doesNotMatch(absent, /filed_by_id/);
  assert.doesNotMatch(absent, /ship-9/);

  // No probe at all (a caller that did not read the workspace) says nothing either.
  const unprobed = renderEnvironment({ route, userAgent: 'crew/1', repos: withRepo, contract: DEFAULT_CONTRACT });
  assert.doesNotMatch(unprobed, /filed_by_id/);
});

const authorshipWith = (operatorId: string | null) => ({
  issueAuthor: true, issueOperator: true, operatorId, issueShip: false, issueHeld: false,
  commentShip: false, commentPublicReply: false, shipId: null,
});

test('the filing block lists the operator column and row id, mapped name included (CREW-4232)', () => {
  const repos = [{ ...repo('synthesis', '/w/synthesis', SYN), id: 'repo-1' }];
  const base = { route, userAgent: 'crew/1', repos };
  const out = renderEnvironment({ ...base, contract: DEFAULT_CONTRACT, authorship: authorshipWith('person-1') });
  assert.match(out, /- `operator_id`: `person-1` /);
  const mapped = { ...DEFAULT_CONTRACT, columns: { ...DEFAULT_CONTRACT.columns, operator: 'owner_person' } };
  const renamed = renderEnvironment({ ...base, contract: mapped, authorship: authorshipWith('person-1') });
  assert.match(renamed, /- `owner_person`: `person-1` /);
  assert.doesNotMatch(renamed, /operator_id/);
  assert.doesNotMatch(renderEnvironment({ ...base, contract: DEFAULT_CONTRACT, authorship: authorshipWith(null) }), /operator_id/);
});

test('the Pair prompt gets a filing note only when there is an operator to stamp (CREW-4232)', () => {
  const note = pairFilingNote(authorshipWith('person-1'), DEFAULT_CONTRACT);
  assert.match(note, /## Filing a new ticket/);
  assert.match(note, /- `operator_id`: `person-1` /);
  assert.equal(pairFilingNote(authorshipWith(null), DEFAULT_CONTRACT), '');
  assert.equal(pairFilingNote(null, DEFAULT_CONTRACT), '');
});

test('the brief names this ship so comments can say "Brads-Mac-mini", not a uuid (CREW-1389)', () => {
  const out = renderEnvironment({ route, userAgent: 'crew/1', repos: [repo('synthesis', '/w/synthesis', SYN)], contract: DEFAULT_CONTRACT, shipName: 'Brads-Mac-mini' });
  assert.match(out, /## Ships/);
  assert.match(out, /\*\*Brads-Mac-mini\*\*/);
  assert.doesNotMatch(render([repo('synthesis', '/w/synthesis', SYN)]), /## Ships/);
});

// CREW-1495. A hybrid hand-off assigns the next lane's seat verbatim, so the
// Environment section lists this ship's seat ids by role.
test('lists this ship\'s seat ids by role for hybrid hand-offs', () => {
  const r = {
    ...route,
    resolved: {
      models: { issues: 'i', comments: 'c', crew: 'w' },
      seats: { dev: 'dev-row', qa: 'qa-row' }, operator: 'op', holds: [],
    },
  } as unknown as Route;
  const out = renderEnvironment({ route: r, userAgent: 'crew/1', repos: [repo('synthesis', '/w/synthesis', SYN)], contract: DEFAULT_CONTRACT });
  assert.match(out, /## Seats on this ship/);
  assert.match(out, /- dev: `dev-row`/);
  assert.match(out, /- qa: `qa-row`/);
});

// CREW-2872. An `intel` hook is listed in the brief's table only when the repo declares it.
test('the hooks table lists intel only for a repo that declares it', () => {
  const withIntel = render([repo('synthesis', '/w/synthesis', SYN + '  intel: ./intel.sh\n')]);
  assert.match(withIntel, /\| `intel` \| start this worktree's symbol service[^|]*\| `?\.\/intel\.sh`? \|/);
  assert.doesNotMatch(render([repo('synthesis', '/w/synthesis', SYN)]), /\| `intel` \|/);
});

// CREW-2873. A declared `map` hook's budgeted output is placed after the hooks
// table under "Repository map"; a repo without one is unchanged.
test('a repo map is placed after the hooks table, and absent when not supplied', () => {
  const base = repo('synthesis', '/w/synthesis', SYN + '  map: cat docs/MAP.md\n');
  const withMap = render([{ ...base, map: 'src/ — the app\ndocs/ — prose' }]);
  assert.match(withMap, /## Hooks[\s\S]*## Repository map\n\nsrc\/ — the app\ndocs\/ — prose/);
  assert.match(withMap, /\| `map` \|/);
  assert.doesNotMatch(render([repo('synthesis', '/w/synthesis', SYN)]), /Repository map/);
});

test('a skipped map hook leaves no section, only a one-line note', () => {
  const base = repo('synthesis', '/w/synthesis', SYN + "  map: \"false\"\n");
  const out = render([{ ...base, mapSkipped: 'the `map` hook for synthesis exited 1, so the brief has no repository map' }]);
  assert.doesNotMatch(out, /## Repository map/);
  assert.match(out, /exited 1, so the brief has no repository map\. Say so in one line/);
});

// CREW-4159: an area-derived prefix names the branch, not the directory, so the brief must not print `<prefix><number>`.
test('an area-derived worktree prefix still prints the <checkout>-<branch> pattern', () => {
  const dir = '/w/synthesis';
  const area: EnvironmentRepo = {
    name: 'synthesis', dir,
    config: resolveRepoConfig(parseRepoConfig(SYN, '.crew.yaml'), { worktrees: { prefix: 'tabl-', prefixFromArea: true } }, dir),
  };
  const out = render([area]);
  assert.match(out, /`\.\.\/synthesis-<branch>`/);
  assert.doesNotMatch(out, /tabl-<number>/);
  const explicit: EnvironmentRepo = {
    name: 'synthesis', dir,
    config: resolveRepoConfig(parseRepoConfig(SYN, '.crew.yaml'), { worktrees: { prefix: 'tabl-' } }, dir),
  };
  assert.match(render([explicit]), /`\.\.\/tabl-<number>`/);
});

test('the filing block names the source ticket as a wiki-link on its tag (CREW-4676)', () => {
  const out = renderEnvironment({
    route, userAgent: 'crew/1', repos: [{ ...repo('synthesis', '/w/synthesis', SYN), id: 'repo-1' }], contract: DEFAULT_CONTRACT,
    sourceTicket: 'CREW-4663',
  });
  assert.match(out, /Name \[\[CREW-4663\]\] — the ticket you were working/);
});
