// CREW-4037: a failed run or release is the ship's fault (a blocking item) or the ticket's (stays on the ticket).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyFailure, conditionText } from '../src/failure-fault.ts';
import { AgentError } from '../src/agent.ts';
import { ConfigError } from '../src/config.ts';
import { RepoConfigError } from '../src/repo-config.ts';

const http = (status: number): Error => Object.assign(new Error(`GET x -> ${status}`), { status });
const at = { route: 'acme/app', role: 'dev' };

test('credentials, tools, disk, tracker access and configuration are the ship\'s', () => {
  const ship: Array<[unknown, string]> = [
    [new Error('ENOSPC: no space left on device, write'), 'disk'],
    [new Error('fatal: write error: No space left on device'), 'disk'],
    [new Error('spawnSync git ENOENT'), 'tools'],
    [new Error('sh: line 1: pnpm: command not found'), 'tools'],
    [new Error('git@github.com: Permission denied (publickey).'), 'credentials'],
    [new Error("fatal: could not read Username for 'https://github.com': terminal prompts disabled"), 'credentials'],
    [http(401), 'tracker_access'],
    [http(403), 'tracker_access'],
    [new ConfigError('bad crew.yaml'), 'configuration'],
    [new RepoConfigError('bad .crew.yaml'), 'configuration'],
    [new AgentError('no brief at /x — refusing to run an unscoped session'), 'configuration'],
  ];
  for (const [error, cause] of ship) {
    const f = classifyFailure('run', error, at);
    assert.equal(f.fault, 'ship', String(error));
    assert.equal(f.fault === 'ship' && f.cause, cause, String(error));
  }
});

test('the remedy says who can act, and never changes by guesswork', () => {
  const act = (e: unknown) => { const f = classifyFailure('run', e, at); return f.fault === 'ship' ? f.remedy.action : null; };
  assert.equal(act(http(401)), 'sign_in');
  assert.equal(act(http(403)), 'needs_admin');
  assert.equal(act(new Error('spawnSync git ENOENT')), 'locate_tool');
  assert.equal(act(new Error('ENOSPC')), 'none');
});

test('a run failure with no ship cause stays on the ticket', () => {
  assert.equal(classifyFailure('run', new Error('expected 3 to equal 4'), at).fault, 'ticket');
  assert.equal(classifyFailure('run', http(422), at).fault, 'ticket');
  assert.equal(classifyFailure('run', http(409), at).fault, 'ticket');
});

test('an outage is neither: the tracker_unreachable item covers it', () => {
  assert.equal(classifyFailure('run', new Error('fetch failed'), at).fault, 'transient');
  assert.equal(classifyFailure('release', new Error('GET x -> HTTP 503'), at).fault, 'transient');
});

test('a hook\'s output is the ticket\'s unless it names a fault of the machine', () => {
  const hook = (out: string) => classifyFailure('hook', out, { route: 'acme/app', repo: 'app' }).fault;
  assert.equal(hook('not ok 3 - returns 401 Unauthorized\n# fail 1'), 'ticket');
  assert.equal(hook("Error: ENOENT: no such file or directory, open 'fixtures/a.json'"), 'ticket');
  assert.equal(hook('connect ECONNREFUSED 127.0.0.1:5432'), 'ticket');
  assert.equal(hook('error TS2322: Type string is not assignable'), 'ticket');
  assert.equal(hook('sh: line 3: pnpm: command not found'), 'ship');
  assert.equal(hook('zsh: command not found: swift'), 'ship');
  assert.equal(hook('ERR_PNPM_ENOSPC  ENOSPC: no space left on device'), 'ship');
  assert.equal(hook('git@github.com: Permission denied (publickey).'), 'ship');
});

test('anything else that escapes the release phase or a route pass is the ship\'s: no ticket owns it', () => {
  assert.equal(classifyFailure('release', new Error('cannot read properties of undefined'), at).fault, 'ship');
  assert.equal(classifyFailure('pass', new Error('boom'), at).fault, 'ship');
});

test('a hook\'s output that only quotes a machine fault is still the ticket\'s', () => {
  const hook = (out: string) => classifyFailure('hook', out, { route: 'acme/app', repo: 'app' }).fault;
  assert.equal(hook('not ok 4 - reports ENOSPC as disk full\n# fail 1'), 'ticket');
  assert.equal(hook("AssertionError: expected 'remote: Permission to x denied' to be undefined"), 'ticket');
  assert.equal(hook('    actual: ENOSPC: no space left on device'), 'ticket');
  assert.equal(hook('✖ push says remote: Permission to x denied (3ms)'), 'ticket');
  assert.equal(hook(' ERR_PNPM_ENOSPC  ENOSPC: no space left on device'), 'ship');
  assert.equal(hook('remote: Permission to o/r.git denied to someone.'), 'ship');
});

test('a condition drops the git invocation and git\'s advice, keeping what went wrong', () => {
  const text = conditionText(new Error(
    'could not push main to origin: git push origin main:main: ! [rejected] main -> main (non-fast-forward)\nhint: use \'git pull\' before pushing again',
  ));
  assert.equal(text, 'could not push main to origin: ! [rejected] main -> main (non-fast-forward)');
});
