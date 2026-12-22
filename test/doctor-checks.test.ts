import { test } from 'node:test';
import assert from 'node:assert/strict';
import { settleRepos, probePushAuth, toolChecks, isPrBased, isSshRemote, formatPushAuth, staleOwnLockClaim, formatStaleOwnLock } from '../src/doctor-checks.ts';

const fail = (msg: string) => () => { throw Object.assign(new Error('x'), { stderr: msg }); };

test('HTTPS remote without credentials fails with the gh hint', () => {
  const r = probePushAuth({ dir: '/x', remote: 'origin', remoteUrl: 'https://github.com/a/b.git' }, fail('fatal: could not read Username for https://github.com: terminal prompts disabled'));
  assert.equal(r.state, 'failed');
  if (r.state === 'failed') {
    assert.match(r.hint, /gh auth login.*gh auth setup-git/);
    assert.match(r.detail, /could not read Username/);
  }
});

test('SSH remote without a key fails with the ssh-add hint', () => {
  const r = probePushAuth({ dir: '/x', remote: 'origin', remoteUrl: 'git@github.com:a/b.git' }, fail('git@github.com: Permission denied (publickey).'));
  assert.equal(r.state, 'failed');
  if (r.state === 'failed') assert.match(r.hint, /ssh-add/);
});

test('success is ok, and the probe runs non-interactively', () => {
  let seen: NodeJS.ProcessEnv = {};
  let args: string[] = [];
  const r = probePushAuth({ dir: '/x', remote: 'origin', remoteUrl: 'https://h/a.git' }, (_c, a, env) => { seen = env; args = a; });
  assert.equal(r.state, 'ok');
  assert.equal(seen.GIT_TERMINAL_PROMPT, '0');
  // --no-verify: the hourly probe must not run the repository's pre-push hook (CREW-5015).
  assert.deepEqual(args.slice(0, 4), ['push', '--dry-run', '--no-verify', 'origin']);
});

test('--offline makes no git call and is labeled', () => {
  const r = probePushAuth({ dir: '/x', remote: 'origin', remoteUrl: 'https://h/a.git', offline: true }, () => { throw new Error('called'); });
  assert.equal(r.state, 'skipped');
  assert.match(formatPushAuth('r', r), /skipped \(--offline\)/);
});

test('gh is required on a PR-based repo and optional otherwise', () => {
  const none = () => undefined;
  const pr = toolChecks({ prBased: true, hostPassengers: false, hooksMentionNode: false }, none);
  const plain = toolChecks({ prBased: false, hostPassengers: false, hooksMentionNode: false }, none);
  assert.equal(pr.find((t) => t.name === 'gh')!.need, 'required');
  assert.equal(plain.find((t) => t.name === 'gh')!.need, 'optional');
  assert.equal(toolChecks({ prBased: false, hostPassengers: true, hooksMentionNode: true }, none).find((t) => t.name === 'docker')!.need, 'required');
});

test('PR-based detection and remote shape', () => {
  assert.equal(isPrBased({ pr: 'gh pr create' }), true);
  assert.equal(isPrBased({ merged: 'gh pr list | grep -q n' }), true);
  assert.equal(isPrBased({}), false);
  assert.equal(isSshRemote('git@github.com:a/b.git'), true);
  assert.equal(isSshRemote('https://github.com/a/b.git'), false);
});

test('one repo failing to resolve is reported and does not drop its siblings', async () => {
  const { settled, errors } = await settleRepos(['good', 'bad', 'also-good'], (n) => n, async (n) => {
    if (n === 'bad') throw new Error('release.mode "local" needs hooks.deploy');
    return n.toUpperCase();
  });
  assert.deepEqual(settled, ['GOOD', 'ALSO-GOOD']);
  assert.deepEqual(errors, [{ repo: 'bad', detail: 'release.mode "local" needs hooks.deploy' }]);
});

test('a lock held by this ship with a dead pid is reported; live, foreign and free are not', () => {
  const dead = () => false, live = () => true;
  assert.equal(staleOwnLockClaim('mini:4242', 'mini', dead), true);
  assert.equal(staleOwnLockClaim('mini:4242', 'mini', live), false);
  assert.equal(staleOwnLockClaim('studio:4242', 'mini', dead), false);
  assert.equal(staleOwnLockClaim('mini', 'mini', dead), false);
  assert.equal(staleOwnLockClaim('mini:abc', 'mini', dead), false);
  assert.equal(staleOwnLockClaim(undefined, 'mini', dead), false);
  assert.equal(staleOwnLockClaim('', 'mini', dead), false);
  assert.equal(staleOwnLockClaim(`mini:${process.pid}`, 'mini'), false);
  assert.match(formatStaleOwnLock('r/crew', 'mini:4242'), /lock r\/crew is held by mini:4242/);
});

test('roleCapWarnings flags an explicit ship cap below a role cap, never a derived one (CREW-2821)', async () => {
  const { roleCapWarnings } = await import('../src/doctor-checks.ts');
  assert.deepEqual(roleCapWarnings({ maxConcurrentAgents: 4, maxConcurrentAgentsSet: true, roleConcurrency: { dev: 2, qa: 4 } }), []);
  const w = roleCapWarnings({ maxConcurrentAgents: 2, maxConcurrentAgentsSet: true, roleConcurrency: { dev: 3 } });
  assert.equal(w.length, 1);
  assert.match(w[0]!, /roleConcurrency\.dev is 3.*maxConcurrentAgents \(2\)/);
  // A derived cap (maxConcurrentAgents not written in crew.yaml) never warns.
  assert.deepEqual(roleCapWarnings({ maxConcurrentAgents: 6, maxConcurrentAgentsSet: false, roleConcurrency: { dev: 3 } }), []);
});

test('managedRuntimeWarnings names a managed ship left on the host runner or non-workspace auth (CREW-2910)', async () => {
  const { managedRuntimeWarnings } = await import('../src/doctor-checks.ts');
  const good = { runner: 'sandbox', toolchains: [{ name: 'claude', harness: 'claude', auth: 'workspace' }, { name: 'a', harness: 'claude', auth: 'workspace' }] };
  assert.deepEqual(managedRuntimeWarnings('pooled_instance', good), []);
  assert.deepEqual(managedRuntimeWarnings('managed_instance', good), []);
  assert.deepEqual(managedRuntimeWarnings('developer_machine', { toolchains: [{ name: 'a', harness: 'claude' }] }), []);
  assert.deepEqual(managedRuntimeWarnings(null, {}), []);
  const bad = managedRuntimeWarnings('managed_instance', { toolchains: [{ name: 'claude', harness: 'claude', auth: 'workspace' }, { name: 'a', harness: 'claude', auth: 'inherit' }, { name: 'b', harness: 'codex' }] });
  assert.equal(bad.length, 2);
  assert.match(bad[0]!, /ship\.runner is "host"/);
  assert.match(bad[1]!, /ship\.toolchains\.a\.auth is "inherit"/);
  // No explicit map: the implicit legacy claude toolchain is on inherit.
  const implicit = managedRuntimeWarnings('pooled_instance', { runner: 'sandbox' });
  assert.equal(implicit.length, 1);
  assert.match(implicit[0]!, /ship\.toolchains\.claude\.auth is "inherit"/);
});

test('managedGitIdentityWarnings names a missing identity on a managed ship and says nothing on a developer machine (CREW-2955)', async () => {
  const { managedGitIdentityWarnings } = await import('../src/doctor-checks.ts');
  const none = { name: null, email: null };
  assert.deepEqual(managedGitIdentityWarnings('managed_instance', { name: 'ship', email: 'crew@tablation.dev' }), []);
  assert.deepEqual(managedGitIdentityWarnings('developer_machine', none), []);
  assert.deepEqual(managedGitIdentityWarnings(null, none), []);
  const both = managedGitIdentityWarnings('pooled_instance', none);
  assert.equal(both.length, 1);
  assert.match(both[0]!, /user\.name and user\.email/);
  assert.match(managedGitIdentityWarnings('managed_instance', { name: 'ship', email: null })[0]!, /user\.email not set/);
});
