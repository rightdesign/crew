import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reconcileBase, refreshBaseBranch } from '../src/git.ts';
import { baseAttention, recheckBaseStops, openShipAttention, baseUnsafeKey } from '../src/ship-attention.ts';
import { releaseStopVerdict } from '../src/failure-fault.ts';
import { probePushAuth } from '../src/doctor-checks.ts';
import { pushAuthAttention, pushAuthKey } from '../src/push-auth.ts';
import { checkPushAuth, PUSH_PROBE_INTERVAL_MS, PUSH_REPROBE_INTERVAL_MS } from '../src/push-auth-check.ts';
import { withHint, withTerminalHint } from '../src/remedy.ts';
import { Emitter, eventFileFor } from '../src/events.ts';
import { State } from '../src/state.ts';

const sh = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();

const commit = (dir: string, file: string, subject: string): void => {
  writeFileSync(join(dir, file), subject);
  sh(dir, 'add', file);
  sh(dir, 'commit', '-qm', subject);
};

/** A checkout whose `main` is 1 ahead of its origin and `behind` behind it. */
function diverged(behind = 19): string {
  const root = mkdtempSync(join(tmpdir(), 'crew-reconcile-'));
  const origin = join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  const other = join(root, 'other');
  const dir = join(root, 'app');
  sh(root, 'clone', '-q', origin, other);
  sh(other, 'checkout', '-qb', 'main');
  commit(other, 'a', 'first');
  sh(other, 'push', '-q', 'origin', 'main');
  sh(root, 'clone', '-q', origin, dir);
  sh(dir, 'config', 'user.email', 't@example.com');
  sh(dir, 'config', 'user.name', 't');
  for (let i = 0; i < behind; i++) commit(other, `r${i}`, `remote ${i}`);
  sh(other, 'push', '-q', 'origin', 'main');
  commit(dir, 'local', 'a hand commit');
  return dir;
}

test('a diverged base raises base_unsafe with a remedy naming the action, directory, counts and commit (CREW-5015)', () => {
  const dir = diverged();
  const out = refreshBaseBranch(dir, 'origin', 'main', true);
  const att = baseAttention('app', out, 'origin', 'main', undefined, dir);
  assert.ok(att && 'raise' in att);
  const { remedy, message } = att.raise;
  assert.equal(remedy.action, 'reconcile_base');
  assert.deepEqual([remedy.dir, remedy.repo, remedy.base, remedy.remote, remedy.ahead, remedy.behind], [dir, 'app', 'main', 'origin', 1, 19]);
  assert.deepEqual(remedy.commits, [{ sha: sh(dir, 'rev-parse', '--short', 'HEAD'), subject: 'a hand commit' }]);
  assert.deepEqual(remedy.command, ['crew', 'reconcile', dir]);
  // A client that ignores the new fields reads what it did before.
  const before = baseAttention('app', out, 'origin', 'main');
  assert.ok(before && 'raise' in before);
  assert.equal(before.raise.message, message);
  assert.equal(before.raise.remedy.detail, remedy.detail);
  assert.equal(withHint(message, remedy), withHint(before.raise.message, before.raise.remedy));
  assert.ok(withTerminalHint(message, remedy).endsWith(`\`crew reconcile ${dir}\``));
});

test('reconcileBase levels the base, keeps the local commit on a new branch, and the item clears (CREW-5015)', () => {
  const dir = diverged(2);
  const local = sh(dir, 'rev-parse', 'HEAD');
  const state = new State(mkdtempSync(join(tmpdir(), 'crew-rec-state-')));
  const att = baseAttention('app', refreshBaseBranch(dir, 'origin', 'main', true), 'origin', 'main', undefined, dir);
  assert.ok(att && 'raise' in att);
  state.shipAttention().persist([att.raise]);
  const r = reconcileBase(dir, 'origin', 'main', new Date('2026-12-21T12:00:00Z'));
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(r.keptOn, 'reconciled/main-2026-12-21');
  assert.equal(sh(dir, 'rev-parse', 'main'), sh(dir, 'rev-parse', 'origin/main'));
  assert.equal(sh(dir, 'rev-parse', r.keptOn!), local);
  recheckBaseStops(state, { route: 'w/p', dir, repos: { app: dir } } as any);
  assert.deepEqual(openShipAttention(state).filter((i) => i.key === baseUnsafeKey('app')), []);
});

test('reconcileBase changes nothing with uncommitted tracked changes, off the base, or over an untracked file (CREW-5015)', () => {
  const dir = diverged(2);
  const head = sh(dir, 'rev-parse', 'HEAD');
  const unchanged = (why: RegExp): void => {
    const r = reconcileBase(dir, 'origin', 'main');
    assert.ok(!r.ok);
    assert.match(r.why, why);
    assert.equal(sh(dir, 'rev-parse', 'main'), head);
    assert.equal(sh(dir, 'branch', '--list', 'reconciled/*'), '');
  };
  writeFileSync(join(dir, 'a'), 'edited');
  unchanged(/uncommitted changes to tracked files/);
  sh(dir, 'checkout', '-q', 'a');
  writeFileSync(join(dir, 'r0'), 'mine');
  unchanged(/r0/);
  execFileSync('rm', [join(dir, 'r0')]);
  sh(dir, 'checkout', '-qb', 'side');
  unchanged(/is on side, not main/);
});

test('a release stopped by an unsafe base names that item (CREW-5015)', () => {
  const v = releaseStopVerdict({ shipStop: 'main has diverged', causedBy: baseUnsafeKey('app') }, { route: 'w/p', repo: 'app' });
  assert.ok(typeof v === 'object');
  assert.equal(v.raise.causedBy, 'base_unsafe:app');
  const unknown = releaseStopVerdict({ shipStop: 'something else' }, { route: 'w/p', repo: 'app' });
  assert.ok(typeof unknown === 'object' && !('causedBy' in unknown.raise));
});

const refusal = (stderr: string, readable = false) => (_: string, args: string[]) => {
  if (args[0] === 'ls-remote' && readable) return;
  throw Object.assign(new Error('git failed'), { stderr });
};

/** git's whole SSH failure: the reason comes first, under four lines that name none. */
function sshRefusal(reason: string): string {
  return `${reason}\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.\n`;
}

const causes = [
  { cause: 'ssh_key_missing', action: 'load_ssh_key', url: 'git@example.com:a/b.git', stderr: sshRefusal('git@example.com: Permission denied (publickey).') },
  { cause: 'https_credential_missing', action: 'git_sign_in', url: 'https://example.com/a/b.git', stderr: 'fatal: could not read Username: terminal prompts disabled' },
  { cause: 'forge_token_missing', action: 'set_forge_token', url: 'https://example.com/a/b.git', stderr: 'fatal: Authentication failed', forge: { host: 'example.com', hasToken: false }, command: 'set' },
  { cause: 'forge_token_read_only', action: 'rotate_forge_token', url: 'https://example.com/a/b.git', stderr: 'remote: Permission to a/b denied', forge: { host: 'example.com', hasToken: true }, readable: true, command: 'rotate' },
  { cause: 'forge_token_refused', action: 'rotate_forge_token', url: 'https://example.com/a/b.git', stderr: 'fatal: Authentication failed', forge: { host: 'example.com', hasToken: true }, command: 'rotate' },
] as const;

for (const c of causes) {
  test(`a refused push is classified ${c.cause} with its remedy (CREW-5015)`, () => {
    const result = probePushAuth({ dir: '.', remote: 'origin', remoteUrl: c.url, forge: 'forge' in c ? c.forge : undefined }, refusal(c.stderr, 'readable' in c), {});
    const att = pushAuthAttention('app', result);
    assert.ok(att && 'raise' in att);
    assert.equal(att.raise.key, pushAuthKey('app'));
    assert.equal(att.raise.remedy.action, c.action);
    assert.equal(att.raise.remedy.cause, c.cause);
    assert.equal(att.raise.remedy.host, 'example.com');
    assert.deepEqual(att.raise.remedy.command, 'command' in c ? ['crew', 'forge', c.command, 'example.com'] : undefined);
    assert.deepEqual(att.raise.blocks, { scope: 'route', repo: 'app' });
  });
}

test('an SSH refusal is read from the whole of stderr, and the detail stays its last two lines (CREW-5015)', () => {
  for (const reason of ['Host key verification failed.', 'git@example.com: Permission denied (publickey).']) {
    const result = probePushAuth({ dir: '.', remote: 'origin', remoteUrl: 'git@example.com:a/b.git', forge: { host: 'example.com', hasToken: true } }, refusal(sshRefusal(reason)), {});
    assert.ok(result.state === 'failed');
    assert.equal(result.cause, 'ssh_key_missing');
    assert.equal(result.detail, 'example.com: Please make sure you have the correct access rights / and the repository exists.');
  }
  const offline = probePushAuth({ dir: '.', remote: 'origin', remoteUrl: 'git@example.com:a/b.git' }, refusal(sshRefusal('ssh: Could not resolve hostname example.com: nodename nor servname provided')), {});
  assert.equal(pushAuthAttention('app', offline), null);
});

test("the probe connects with the SSH command git itself would use (CREW-5015)", () => {
  const dir = mkdtempSync(join(tmpdir(), 'crew-ssh-'));
  execFileSync('git', ['init', '-q', dir]);
  const base = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const sshOf = (extra: NodeJS.ProcessEnv): string | undefined => {
    let seen: string | undefined;
    probePushAuth({ dir, remote: 'origin', remoteUrl: 'git@example.com:a/b.git' }, (_c, _a, env) => { seen = env.GIT_SSH_COMMAND; }, { ...base, ...extra });
    return seen;
  };
  assert.equal(sshOf({}), 'ssh -o BatchMode=yes');
  assert.equal(sshOf({ GIT_SSH: "/opt/my tools/it's-ssh" }), `'/opt/my tools/it'\\''s-ssh' -o BatchMode=yes`);
  execFileSync('git', ['-C', dir, 'config', 'core.sshCommand', 'ssh -i ~/.ssh/deploy_key']);
  assert.equal(sshOf({ GIT_SSH: '/usr/bin/other' }), 'ssh -i ~/.ssh/deploy_key -o BatchMode=yes');
  assert.equal(sshOf({ GIT_SSH_COMMAND: 'ssh -F x' }), 'ssh -F x -o BatchMode=yes');
});

test('a network failure neither raises nor clears a push item (CREW-5015)', () => {
  const result = probePushAuth({ dir: '.', remote: 'origin', remoteUrl: 'https://example.com/a/b.git' }, refusal('fatal: Could not resolve host: example.com'), {});
  assert.equal(result.state, 'failed');
  assert.equal(pushAuthAttention('app', result), null);
});

test('the poll probe keeps one item per repository, paces itself and clears on a pass (CREW-5015)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'crew-push-'));
  mkdirSync(join(dir, 'app'));
  const state = new State(dir);
  const emit = new Emitter({ route: 'w/p', eventFile: eventFileFor(dir), console: () => {} });
  const o = { state, emit, route: { route: 'w/p', hooks: {}, dir: join(dir, 'app'), repos: { app: join(dir, 'app') } } as any, ship: { stateDir: dir } as any };
  let probes = 0;
  let pass = false;
  const probe = () => { probes++; return pass ? { state: 'ok' as const } : { state: 'failed' as const, detail: 'x', hint: 'h', cause: 'ssh_key_missing' as const }; };
  const at = 10 * PUSH_PROBE_INTERVAL_MS;
  await checkPushAuth(o, { probe, now: at });
  await checkPushAuth(o, { probe, now: at + 1000 });
  assert.equal(probes, 1);
  assert.equal(openShipAttention(state).filter((i) => i.kind === 'push_auth').length, 1);
  pass = true;
  await checkPushAuth(o, { probe, now: at + PUSH_REPROBE_INTERVAL_MS });
  assert.equal(probes, 2);
  assert.deepEqual(openShipAttention(state).filter((i) => i.kind === 'push_auth'), []);
});
