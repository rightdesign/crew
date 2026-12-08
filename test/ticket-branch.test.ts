import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveRepoConfig, parseRepoConfig } from '../src/repo-config.ts';
import { worktreeForTicket, type BranchLookupTicket } from '../src/ticket-branch.ts';

const MIN = 'version: 1\nhooks:\n  test: t\n  build: b\n  deploy: d\n';

// ISSUE-1028's own acceptance test: a digest row for a ticket carrying a
// project prefix, in a checkout with no explicit `worktrees.prefix`
// override, renders branch `tabl-1026` and worktree `synthesis-tabl-1026`;
// one with no prefix renders `issue-1026` / `synthesis-issue-1026`; one
// under an explicit `worktrees.prefix: foo-` renders `foo-1026`.

test('a ticket with a project prefix gets the checkout-basename-branch worktree', () => {
  const cfg = resolveRepoConfig(parseRepoConfig(MIN, '.crew.yaml'), undefined, '/w/synthesis');
  const t: BranchLookupTicket = { issue_id: 'ISSUE-1026', issue_tag: 'TABL-1026', project_issue_prefix: 'TABL' };
  assert.equal(worktreeForTicket('/w/synthesis', cfg, t), 'synthesis-tabl-1026');
});

test('a ticket with no project prefix falls back to plain issue-{number}', () => {
  const cfg = resolveRepoConfig(parseRepoConfig(MIN, '.crew.yaml'), undefined, '/w/synthesis');
  const t: BranchLookupTicket = { issue_id: 'ISSUE-1026' };
  assert.equal(worktreeForTicket('/w/synthesis', cfg, t), 'synthesis-issue-1026');
});

test('an explicit worktrees.prefix override still wins outright, <prefix><number> form', () => {
  const withPrefix = `${MIN}worktrees:\n  prefix: foo-\n`;
  const cfg = resolveRepoConfig(parseRepoConfig(withPrefix, '.crew.yaml'), undefined, '/w/synthesis');
  const t: BranchLookupTicket = { issue_id: 'ISSUE-1026', issue_tag: 'TABL-1026', project_issue_prefix: 'TABL' };
  assert.equal(worktreeForTicket('/w/synthesis', cfg, t), 'foo-1026');
});

// The whole point of ISSUE-1028: the branch and worktree must always agree
// about which naming convention applies to a given ticket.
test('branch and worktree never disagree about the applicable convention', () => {
  const cfg = resolveRepoConfig(parseRepoConfig(MIN, '.crew.yaml'), undefined, '/w/crew');
  const t: BranchLookupTicket = { issue_id: 'ISSUE-971', issue_tag: 'CREW-971', project_issue_prefix: 'CREW' };
  assert.equal(worktreeForTicket('/w/crew', cfg, t), 'crew-crew-971');
});

// CREW-1504: `worktrees.name`, and its precedence over the legacy prefix.

const CMAC: BranchLookupTicket = { issue_id: 'ISSUE-1501', issue_tag: 'CMAC-1501', project_issue_prefix: 'CMAC', title: 'Fix it' };

test('worktrees.name renders {dir}/{issue}/{number}/{slug}', () => {
  const cfg = (name: string) => resolveRepoConfig(
    parseRepoConfig(`${MIN}worktrees:\n  name: "${name}"\n`, 'f'), undefined, '/w/crew-macos');
  assert.equal(worktreeForTicket('/w/crew-macos', cfg('{dir}-{issue}'), CMAC), 'crew-macos-cmac-1501');
  assert.equal(worktreeForTicket('/w/crew-macos', cfg('wt-{number}'), CMAC), 'wt-1501');
  assert.equal(worktreeForTicket('/w/crew-macos', cfg('{issue}-{slug}'), CMAC), 'cmac-1501-fix-it');
});

test('worktrees.name beats an explicit worktrees.prefix; a route override beats both', () => {
  const repo = parseRepoConfig(`${MIN}worktrees:\n  prefix: "old-"\n  name: "wt-{number}"\n`, 'f');
  const plain = resolveRepoConfig(repo, undefined, '/w/crew-macos');
  assert.equal(worktreeForTicket('/w/crew-macos', plain, CMAC), 'wt-1501');
  const overridden = resolveRepoConfig(repo, { worktrees: { nameOverride: 'route-{number}' } }, '/w/crew-macos');
  assert.equal(worktreeForTicket('/w/crew-macos', overridden, CMAC), 'route-1501');
  assert.equal(overridden.provenance['worktrees.name'], 'ship');
  assert.deepEqual(overridden.shadowed, ['worktrees.name']);
});

test('with no name set the default and the legacy prefix are unchanged', () => {
  const none = resolveRepoConfig(parseRepoConfig(MIN, 'f'), undefined, '/w/crew-macos');
  assert.equal(worktreeForTicket('/w/crew-macos', none, CMAC), 'crew-macos-cmac-1501');
  const legacy = resolveRepoConfig(parseRepoConfig(`${MIN}worktrees: { prefix: "old-" }\n`, 'f'), undefined, '/w/crew-macos');
  assert.equal(worktreeForTicket('/w/crew-macos', legacy, CMAC), 'old-1501');
});

test('worktrees.name is validated at load, naming the valid placeholders', () => {
  for (const bad of ['{bogus}-{number}', 'wt-{number', 'fixed-name', 'a/{number}']) {
    assert.throws(() => parseRepoConfig(`${MIN}worktrees:\n  name: "${bad}"\n`, 'f'), /worktrees\.name/, bad);
  }
  assert.throws(() => parseRepoConfig(`${MIN}worktrees:\n  name: "{bogus}-{number}"\n`, 'f'), /\{dir\} \{issue\}/);
});

// CREW-1807: `{issue}` in branch templates, and `branch.lowercase`.

import { pushedBranchForTicket } from '../src/ticket-branch.ts';

const RAV: BranchLookupTicket = { issue_id: 'ISSUE-204', issue_tag: 'RAV-57', project_issue_prefix: 'RAV', title: 'Add widget' };
const branchCfg = (branch: string) =>
  resolveRepoConfig(parseRepoConfig(`${MIN}branch:\n${branch}`, 'f'), undefined, '/w/raven');

test('branch.name {issue} renders the lowercased tag for branch, push and worktree', () => {
  const cfg = branchCfg('  name: "{issue}"\n');
  assert.equal(pushedBranchForTicket(cfg, RAV), 'rav-57');
  assert.equal(worktreeForTicket('/w/raven', cfg, RAV), 'raven-rav-57');
});

test('{issue} falls back to the lowercased key when the ticket has no tag', () => {
  const cfg = branchCfg('  name: "{issue}"\n');
  assert.equal(pushedBranchForTicket(cfg, { issue_id: 'ISSUE-204' }), 'issue-204');
});

test('branch.lowercase lowercases the whole rendered name; off by default', () => {
  const on = branchCfg('  name: "feature/{tag}-{slug}"\n  lowercase: true\n');
  const off = branchCfg('  name: "feature/{tag}-{slug}"\n');
  assert.equal(pushedBranchForTicket(on, RAV), 'feature/rav-57-add-widget');
  assert.equal(pushedBranchForTicket(off, RAV), 'feature/RAV-57-add-widget');
});

test('a ship-level branch.lowercase is a fallback the repo can speak over', () => {
  const repo = parseRepoConfig(`${MIN}branch:\n  name: "x/{tag}"\n`, 'f');
  const cfg = resolveRepoConfig(repo, { branch: { lowercase: true } }, '/w/raven');
  assert.equal(pushedBranchForTicket(cfg, RAV), 'x/rav-57');
});

// CREW-4159: an area-derived prefix names the branch's project, never the directory; the directory stays `<checkout>-<branch>` as the digest renders it.
const fromArea = (prefix: string) => resolveRepoConfig(parseRepoConfig(MIN, '.crew.yaml'), { worktrees: { prefix, prefixFromArea: true } }, '/w/synthesis');

test('an area-derived prefix leaves the worktree directory at <checkout>-<branch> for every project', () => {
  const cfg = fromArea('crew-');
  assert.equal(worktreeForTicket('/w/synthesis', cfg, { issue_id: 'ISSUE-7', issue_tag: 'CREW-7', project_issue_prefix: 'CREW' }), 'synthesis-crew-7');
  assert.equal(worktreeForTicket('/w/synthesis', cfg, { issue_id: 'ISSUE-8', issue_tag: 'TABL-8', project_issue_prefix: 'TABL' }), 'synthesis-tabl-8');
});

test('an area-derived prefix and the default config name the same directory', () => {
  const t = { issue_id: 'ISSUE-9', issue_tag: 'TABL-9', project_issue_prefix: 'TABL' };
  const plain = resolveRepoConfig(parseRepoConfig(MIN, '.crew.yaml'), {}, '/w/synthesis');
  assert.equal(worktreeForTicket('/w/synthesis', fromArea('crew-'), t), worktreeForTicket('/w/synthesis', plain, t));
});

test('an explicit ship worktrees.prefix is not replaced by the ticket\'s project prefix', () => {
  const cfg = resolveRepoConfig(parseRepoConfig(MIN, '.crew.yaml'), { worktrees: { prefix: 'foo-' } }, '/w/synthesis');
  assert.equal(worktreeForTicket('/w/synthesis', cfg, { issue_id: 'ISSUE-8', issue_tag: 'TABL-8', project_issue_prefix: 'TABL' }), 'foo-8');
});

test('a repo that sets its own worktrees.prefix shadows the area prefix', () => {
  const cfg = resolveRepoConfig(parseRepoConfig(`${MIN}worktrees:\n  prefix: foo-\n`, '.crew.yaml'), { worktrees: { prefix: 'crew-', prefixFromArea: true } }, '/w/synthesis');
  assert.equal(worktreeForTicket('/w/synthesis', cfg, { issue_id: 'ISSUE-8', issue_tag: 'TABL-8', project_issue_prefix: 'TABL' }), 'foo-8');
});

// CREW-4417: a `/` in the branch name must not become a directory level.
test('a branch template with a slash still names one directory beside the checkout', () => {
  const cfg = resolveRepoConfig(parseRepoConfig(`${MIN}branch:\n  name: "feature/{slug}-{number}"\n`, '.crew.yaml'), {}, '/w/repo0');
  const t = { issue_id: 'ISSUE-12', title: 'Fix login' };
  assert.equal(worktreeForTicket('/w/repo0', cfg, t), 'repo0-feature-fix-login-12');
});

test('a slashed branch under an area-derived prefix names one directory too', () => {
  const cfg = resolveRepoConfig(parseRepoConfig(`${MIN}branch:\n  name: "team/crew/{number}"\n`, '.crew.yaml'), { worktrees: { prefix: 'crew-', prefixFromArea: true } }, '/w/repo0');
  assert.equal(worktreeForTicket('/w/repo0', cfg, { issue_id: 'ISSUE-12' }), 'repo0-team-crew-12');
});

import { branchCandidatesForTicket } from '../src/ticket-branch.ts';

const globs = (name: string) => branchCandidatesForTicket(branchCfg(`  name: "${name}"\n`), RAV).filter((c) => c.endsWith('*'));

test('a {slug} glob is only offered when the text before it names the ticket', () => {
  for (const unsafe of ['feature/{slug}-{number}', '{prefix}-{slug}-{issue}', '{slug}', 'x/{number}{slug}']) {
    assert.deepEqual(globs(unsafe), [], unsafe);
  }
  assert.deepEqual(globs('bc/issue-{number}-{slug}'), ['bc/issue-204-*']);
  assert.deepEqual(globs('{key}/{slug}'), ['ISSUE-204/*']);
  assert.deepEqual(globs('feature/{tag}_{slug}'), ['feature/RAV-57_*']);
  assert.deepEqual(globs('{issue}-{slug}'), ['rav-57-*']);
});
