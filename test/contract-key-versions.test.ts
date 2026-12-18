import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseRepoConfig, RepoConfigError, TOP_LEVEL, RELEASE_KEYS, PIPELINE_KEYS, FEEDBACK_KEYS, DOCS_KEYS, SANDBOX_KEYS, HOOK_NAMES,
} from '../src/repo-config.ts';
import { CONTRACT_KEY_INTRODUCED, introducedIn, minVersionGap, minVersionGapMessage } from '../src/contract-key-versions.ts';
import { repoContractRefusedItem } from '../src/ship-attention.ts';
import { outdatedItem } from '../src/crew-floor.ts';
import { repoFindings } from '../src/doctor-problems.ts';
import { REMEDY_ACTIONS } from '../src/remedy.ts';
import { readFileSync } from 'node:fs';

const file = '/r/.crew.yaml';

test('an unknown top-level key with no minCrewVersion names updating crew and the running version', () => {
  assert.throws(
    () => parseRepoConfig('version: 1\nfutureThing: 1\n', file, { crewVersion: '0.170.0' }),
    (e: Error) => e instanceof RepoConfigError && /unknown top-level key: futureThing/.test(e.message) && /newer crew than 0\.170\.0; updating crew may fix it/.test(e.message),
  );
});

test('the refusal item says an update may fix it and carries the structured hint; the declared-newer case carries it too', () => {
  let msg = '';
  try { parseRepoConfig('version: 1\nfutureThing: 1\n', file, { crewVersion: '0.170.0' }); } catch (e) { msg = (e as Error).message; }
  const item = repoContractRefusedItem('r', msg);
  assert.match(item.message, /updating crew may fix it/);
  assert.match(item.message, /0\.170\.0/);
  assert.match(item.remedy.detail ?? '', /update crew/);
  assert.equal(item.remedy.crewUpdate, 'possible');
  assert.ok((REMEDY_ACTIONS as readonly string[]).includes(item.remedy.action));

  let newer = '';
  try { parseRepoConfig('version: 1\nminCrewVersion: 0.200.0\ngates: {}\n', file, { crewVersion: '0.170.0' }); } catch (e) { newer = (e as Error).message; }
  assert.equal(repoContractRefusedItem('r', newer).remedy.crewUpdate, 'required');

  // An ordinary refusal (a typo'd value) is not an update question.
  const plain = repoContractRefusedItem('r', `${file}: minCrewVersion must be a version like "0.167.0" (got "soon")`);
  assert.equal(plain.remedy.crewUpdate, undefined);
  assert.equal(outdatedItem('0.1.0', '0.2.0').remedy.crewUpdate, 'required');
});

test('feedback with no minCrewVersion is reported with the value to declare; declaring it reports nothing', () => {
  const base = 'version: 1\nrelease:\n  mode: integrate\nfeedback:\n  enabled: true\n';
  const gap = parseRepoConfig(base, file, { crewVersion: '0.201.0' }).minVersionGap;
  assert.deepEqual(gap?.needed, '0.192.0');
  assert.match(minVersionGapMessage(gap!), /minCrewVersion: "0\.192\.0"/);
  assert.equal(parseRepoConfig(`minCrewVersion: "0.192.0"\n${base}`, file, { crewVersion: '0.201.0' }).minVersionGap, undefined);
  assert.equal(parseRepoConfig(`minCrewVersion: "0.200.0"\n${base}`, file, { crewVersion: '0.201.0' }).minVersionGap, undefined);
  // A declared value that is too low is reported too, and the contract still loads.
  const low = parseRepoConfig(`minCrewVersion: "0.170.0"\n${base}`, file, { crewVersion: '0.201.0' }).minVersionGap;
  assert.equal(low?.needed, '0.192.0');
  assert.equal(low?.declared, '0.170.0');
  assert.equal(parseRepoConfig('version: 1\nrelease:\n  mode: integrate\n', file, { crewVersion: '0.201.0' }).minVersionGap, undefined);
});

test('the highest introducing release wins, and a child shares its parent\'s entry', () => {
  const g = minVersionGap({ feedback: { autoReviewers: ['x'] }, docs: { styleGuideCopy: 'a' } }, undefined)!;
  assert.equal(g.needed, '0.194.0');
  assert.deepEqual(g.keys.sort(), ['docs.styleGuideCopy', 'feedback', 'feedback.autoReviewers']);
  assert.equal(introducedIn('release.pipeline.qa'), '0.172.0');
  assert.equal(introducedIn('release.mode'), undefined);
});

test('doctor reports the gap as a warning problem and nothing when there is none', () => {
  const o = { route: 'r', repo: 'x', dir: '/x', notes: [], base: { message: '', failed: false, skipRest: false }, hooks: {}, onPath: () => true };
  const gap = minVersionGap({ feedback: {} }, undefined)!;
  const f = repoFindings({ ...o, minVersionGap: gap });
  const p = f.problems.find((x) => x.kind === 'repo_contract_min_version');
  assert.equal(p?.severity, 'attention');
  assert.match(p!.message, /minCrewVersion: "0\.192\.0"/);
  assert.equal(repoFindings(o).problems.some((x) => x.kind === 'repo_contract_min_version'), false);
});

/**
 * Every key the loader accepts, as a dotted path. The baseline is the set that
 * predates `minCrewVersion` (0.168.0); anything else needs a row in
 * CONTRACT_KEY_INTRODUCED naming the release that added it.
 */
const BASELINE = new Set([
  ...['version', 'minCrewVersion', 'platform', 'shell', 'branch', 'worktrees', 'docs', 'hooks', 'labels', 'release', 'sandbox', 'periscope'],
  ...HOOK_NAMES.flatMap((h) => [`hooks.${h}`, `labels.${h}`]),
  ...['base', 'name', 'push', 'remote', 'lowercase'].map((k) => `branch.${k}`),
  ...['copy', 'prefix', 'name'].map((k) => `worktrees.${k}`),
  'periscope.inspector', 'docs.triagePolicy', 'docs.designGuide',
  ...['image', 'packages', 'setup', 'warm', 'hosts', 'toolchains'].map((k) => `sandbox.${k}`),
  ...['mode', 'ship', 'ci', 'verify', 'isolateFailures', 'rightOfWayMinutes', 'parallelGates', 'rebuildPrimary', 'versioning', 'versionFiles', 'changelog', 'tag', 'tagPattern'].map((k) => `release.${k}`),
]);

test('every key the loader accepts has an introduced-version row or is in the pre-minCrewVersion baseline', () => {
  const accepted = [
    ...[...TOP_LEVEL],
    ...[...RELEASE_KEYS].map((k) => `release.${k}`),
    ...[...PIPELINE_KEYS].map((k) => `release.pipeline.${k}`),
    ...[...FEEDBACK_KEYS].map((k) => `feedback.${k}`),
    ...[...DOCS_KEYS].map((k) => `docs.${k}`),
    ...[...SANDBOX_KEYS].map((k) => `sandbox.${k}`),
    ...HOOK_NAMES.flatMap((h) => [`hooks.${h}`, `labels.${h}`]),
  ];
  const missing = accepted.filter((k) => !BASELINE.has(k) && !introducedIn(k));
  assert.deepEqual(missing, [], `add these to CONTRACT_KEY_INTRODUCED in src/contract-key-versions.ts with the crew release that adds them: ${missing.join(', ')}`);
  for (const [k, v] of Object.entries(CONTRACT_KEY_INTRODUCED)) assert.match(v, /^\d+\.\d+\.\d+$/, k);
});

test('docs/remedies.md lists the structured hint', () => {
  assert.match(readFileSync(new URL('../docs/remedies.md', import.meta.url), 'utf8'), /crewUpdate/);
});

test('release.footprintHolds (CREW-4966) is off unless set, must be a boolean, and needs 0.203.0', () => {
  const resolved = (extra: string) => parseRepoConfig(`version: 1\nrelease:\n  mode: integrate\n${extra}`, file, { crewVersion: '0.203.0' });
  assert.equal(resolved('').release.footprintHolds, undefined);
  assert.equal(resolved('  footprintHolds: true\n').release.footprintHolds, true);
  assert.throws(() => resolved('  footprintHolds: yes please\n'), /release\.footprintHolds must be true or false/);
  assert.equal(resolved('  footprintHolds: true\n').minVersionGap?.needed, '0.203.0');
});
