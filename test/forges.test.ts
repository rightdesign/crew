import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, statSync, writeFileSync, chmodSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseForges, crewCommandLine, parseCredentialInput, answerCredential, gitCredentialEnv, forgeRunEnv, readForgeToken,
  storeForgeToken, readForgeMisses, hostOfRemote, forgeOfRemote, forgeDescriptorFor, ForgeError, defaultTokenFilePath, type ForgesConfig,
} from '../src/forges.ts';
import { runCredential, runForge } from '../src/forge-cmd.ts';
import { probePushAuth, probeCredentialHelper } from '../src/doctor-checks.ts';
import { cloneUrlFor, setForgeTokenHosts } from '../src/git.ts';

const dir = () => mkdtempSync(join(tmpdir(), 'crew-forge-'));
const envForges = (): ForgesConfig => parseForges({ 'github.com': { token: { source: 'env', var: 'T' } } })!;

test('parseForges: defaults, validation and host normalisation', () => {
  const f = parseForges({ 'GitHub.com': { token: { source: 'file' } } })!;
  assert.equal(f['github.com']!.username, 'x-access-token');
  assert.throws(() => parseForges({ 'https://github.com': { token: { source: 'file' } } }), ForgeError);
  assert.throws(() => parseForges({ 'github.com': { token: { source: 'env' } } }), /token\.var/);
  assert.throws(() => parseForges({ 'github.com': { token: { source: 'vault' } } }), /source must be one of/);
  assert.throws(() => parseForges({ 'github.com': { token: { source: 'file' }, extra: 1 } }), /unknown key/);
  assert.equal(parseForges(undefined), undefined);
});

test('credential get: matches host (port ignored), answers username and password', () => {
  const input = parseCredentialInput('protocol=https\nhost=GitHub.com:443\n\nignored=1\n');
  assert.deepEqual(input, { protocol: 'https', host: 'GitHub.com:443' });
  assert.equal(answerCredential('get', input, envForges(), '/x', { T: 'tok' }), 'username=x-access-token\npassword=tok\n');
});

test('credential: no match, other protocol, no token and store/erase all answer nothing', () => {
  const f = envForges();
  const get = (i: Record<string, string>, env = { T: 'tok' }) => answerCredential('get', i, f, '/x', env);
  assert.equal(get({ protocol: 'https', host: 'gitlab.com' }), '');
  assert.equal(get({ protocol: 'http', host: 'github.com' }), '');
  assert.equal(get({ protocol: 'https', host: 'github.com' }, {} as { T: string }), '');
  assert.equal(answerCredential('store', { protocol: 'https', host: 'github.com', password: 'x' }, f, '/x', { T: 'tok' }), '');
  assert.equal(answerCredential('erase', { protocol: 'https', host: 'github.com' }, f, '/x', { T: 'tok' }), '');
  assert.equal(runCredential('get', 'protocol=https\nhost=github.com\n\n', f, '/x', { T: 'tok' }).out, 'username=x-access-token\npassword=tok\n');
});

test('file source: created 0600, refused when group/world readable, never touches anything else', () => {
  const state = dir();
  const f = parseForges({ 'github.com': { token: { source: 'file' } } })!;
  storeForgeToken(f, 'github.com', 'secret', state);
  const p = defaultTokenFilePath(state, 'github.com');
  assert.equal(statSync(p).mode & 0o777, 0o600);
  assert.equal(readForgeToken(f, 'github.com', state), 'secret');
  chmodSync(p, 0o640);
  assert.throws(() => readForgeToken(f, 'github.com', state), /owner-only/);
  assert.equal(runCredential('get', 'protocol=https\nhost=github.com\n\n', f, state).out, '');
  chmodSync(p, 0o600);
  storeForgeToken(f, 'github.com', 'rotated', state);
  assert.equal(readForgeToken(f, 'github.com', state), 'rotated');
  assert.deepEqual(readdirSync(join(state, 'forges')), ['github.com.token']);
});

test('env source cannot be written', () => {
  assert.throws(() => storeForgeToken(envForges(), 'github.com', 'x', '/x'), /cannot write/);
});

test('gitCredentialEnv: GIT_CONFIG_COUNT entries after existing ones, no token, idempotent', () => {
  const e = gitCredentialEnv({ crewCommand: "'/n' '/c'", configFile: '/etc/crew.yaml' }, { GIT_CONFIG_COUNT: '1' });
  assert.equal(e.GIT_CONFIG_COUNT, '3');
  assert.equal(e.GIT_CONFIG_KEY_1, 'credential.helper');
  assert.equal(e.GIT_CONFIG_VALUE_1, '');
  assert.equal(e.GIT_CONFIG_VALUE_2, "!'/n' '/c' credential");
  assert.equal(e.CREW_CONFIG, '/etc/crew.yaml');
  const again = gitCredentialEnv({ crewCommand: "'/n' '/c'" }, { ...e });
  assert.equal(again.GIT_CONFIG_COUNT, undefined);
});

test('forgeRunEnv: helper config plus the token; empty without forges; token not in the helper config', () => {
  assert.deepEqual(forgeRunEnv(undefined, { crewCommand: 'c', stateDir: '/x' }, {}), {});
  const env = forgeRunEnv(envForges(), { crewCommand: 'c', stateDir: '/x' }, { T: 'tok' });
  assert.equal(env.GH_TOKEN, 'tok');
  assert.equal(env.GITHUB_TOKEN, 'tok');
  assert.equal(env.CREW_FORGE_TOKEN, 'tok');
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  for (const [k, v] of Object.entries(env)) if (k.startsWith('GIT_CONFIG_')) assert.ok(!v.includes('tok'), k);
});

test('clone URL is HTTPS for a host with a token, whatever the origin says', () => {
  const ssh = { originUrl: 'git@github.com:a/b.git' };
  setForgeTokenHosts([]);
  assert.equal(cloneUrlFor('a/b', ssh), 'git@github.com:a/b.git');
  setForgeTokenHosts(['github.com']);
  assert.equal(cloneUrlFor('a/b', ssh), 'https://github.com/a/b.git');
  setForgeTokenHosts([]);
});

test('hostOfRemote and forgeOfRemote', () => {
  assert.equal(hostOfRemote('https://x@GitHub.com/a/b.git'), 'github.com');
  assert.equal(hostOfRemote('git@github.com:a/b.git'), 'github.com');
  assert.equal(hostOfRemote(null), null);
  assert.deepEqual(forgeOfRemote(envForges(), 'https://github.com/a/b.git', () => false), { host: 'github.com', hasToken: false });
  assert.equal(forgeOfRemote(envForges(), 'https://gitlab.com/a/b.git', () => true), undefined);
});

const fail = (msg: string) => () => { throw Object.assign(new Error('x'), { stderr: msg }); };
const base = { dir: '/x', remote: 'origin', remoteUrl: 'https://github.com/a/b.git' };

test('doctor: missing token names the forge host', () => {
  const r = probePushAuth({ ...base, forge: { host: 'github.com', hasToken: false } }, fail('could not read Username'));
  assert.equal(r.state, 'failed');
  if (r.state === 'failed') {
    assert.match(r.detail, /no token for forge github\.com/);
    assert.match(r.hint, /crew forge set github\.com/);
  }
});

test('doctor: a token that can fetch but not push is reported as read-only', () => {
  const run = (_c: string, args: string[]) => { if (args[0] === 'push') throw Object.assign(new Error('x'), { stderr: 'remote: Permission denied' }); };
  const r = probePushAuth({ ...base, forge: { host: 'github.com', hasToken: true } }, run);
  assert.equal(r.state, 'failed');
  if (r.state === 'failed') assert.match(r.detail, /github\.com is read-only \(fetch works, push refused\)/);
});

test('doctor: a refused token is its own finding; a working one is ok', () => {
  const r = probePushAuth({ ...base, forge: { host: 'github.com', hasToken: true } }, fail('Authentication failed'));
  if (r.state === 'failed') assert.match(r.detail, /was refused/); else assert.fail('expected failure');
  assert.equal(probePushAuth({ ...base, forge: { host: 'github.com', hasToken: true } }, () => {}).state, 'ok');
});

test('crew forge set/rotate: writes the entry comment-safe, stores 0600, no home or checkout files', () => {
  const state = dir();
  const cfgFile = join(state, 'crew.yaml');
  writeFileSync(cfgFile, '# mine\nship:\n  name: s\n');
  const io = {
    forges: undefined as ForgesConfig | undefined, stateDir: state, configFile: cfgFile,
    readFile: (p: string) => readFileSync(p, 'utf8'), writeFile: (p: string, t: string) => writeFileSync(p, t),
    stdin: () => 'from-stdin\n', env: {} as NodeJS.ProcessEnv,
  };
  const noTok = runForge({ sub: 'set', host: 'github.com', tokenStdin: false }, io);
  assert.equal(noTok.code, 2);
  const set = runForge({ sub: 'set', host: 'github.com', tokenStdin: true }, io);
  assert.equal(set.code, 0, set.err);
  assert.match(readFileSync(cfgFile, 'utf8'), /# mine/);
  const p = defaultTokenFilePath(state, 'github.com');
  assert.equal(readFileSync(p, 'utf8'), 'from-stdin\n');
  assert.equal(statSync(p).mode & 0o777, 0o600);
  const rot = runForge({ sub: 'rotate', host: 'github.com', tokenStdin: false, token: 'new' }, io);
  assert.equal(rot.code, 0, rot.err);
  assert.equal(readFileSync(p, 'utf8'), 'new\n');
  assert.equal(runForge({ sub: 'rotate', host: 'gitlab.com', tokenStdin: false, token: 'x' }, io).code, 2);
  assert.match(runForge({ sub: 'list', tokenStdin: false }, io).out, /github\.com\s+token present/);
  assert.ok(!existsSync(join(state, '.git-credentials')));
});

test('cloneUrlFor builds GitHub and GitLab shapes for both schemes, defaulting to github.com (CREW-2798)', () => {
  setForgeTokenHosts([]);
  assert.equal(cloneUrlFor('g/p', { host: 'gitlab.com', scheme: 'ssh' }), 'git@gitlab.com:g/p.git');
  assert.equal(cloneUrlFor('g/p', { host: 'gitlab.com', scheme: 'https' }), 'https://gitlab.com/g/p.git');
  assert.equal(cloneUrlFor('g/sub/p', { host: 'git.example.org', scheme: 'https' }), 'https://git.example.org/g/sub/p.git');
  assert.equal(cloneUrlFor('a/b', { host: null, scheme: 'https' }), 'https://github.com/a/b.git');
  assert.equal(cloneUrlFor('a/b', { host: '  ', scheme: 'ssh' }), 'git@github.com:a/b.git');
  assert.equal(cloneUrlFor('a/b'), 'git@github.com:a/b.git');
});

test('a token for the row\'s host forces HTTPS for that host only (CREW-2798)', () => {
  setForgeTokenHosts(['gitlab.example.com']);
  assert.equal(cloneUrlFor('g/p', { host: 'GitLab.Example.com', scheme: 'ssh' }), 'https://gitlab.example.com/g/p.git');
  assert.equal(cloneUrlFor('a/b', { scheme: 'ssh' }), 'git@github.com:a/b.git');
  setForgeTokenHosts([]);
});

test('forge descriptors: GitLab hosts present oauth2, GitHub keeps x-access-token (CREW-2798)', () => {
  assert.equal(forgeDescriptorFor('gitlab.com').credentialUsername, 'oauth2');
  assert.equal(forgeDescriptorFor('my.gitlab.corp').kind, 'gitlab');
  assert.equal(forgeDescriptorFor(undefined).credentialUsername, 'x-access-token');
  const f = parseForges({ 'gitlab.com': { token: { source: 'env', var: 'T' } }, 'github.com': { token: { source: 'env', var: 'T' } } })!;
  assert.equal(f['gitlab.com']!.username, 'oauth2');
  assert.equal(f['github.com']!.username, 'x-access-token');
});

// --- missing forge hosts (CREW-2903) ----------------------------------------

test('credential get records an unanswered https host (host only) and clears it once answered', () => {
  const d = dir();
  const forges = envForges();
  const ask = (host: string, env: NodeJS.ProcessEnv) => runCredential('get', `protocol=https\nhost=${host}\npath=org/secret-repo\n\n`, forges, d, env);
  ask('gitlab.example.com:8443', {});
  const misses = readForgeMisses(d);
  assert.deepEqual(misses.map((m) => m.host), ['gitlab.example.com']);
  assert.ok(Date.now() - Date.parse(misses[0]!.lastMissAt) < 5000);
  assert.equal(readFileSync(join(d, 'forge-misses.json'), 'utf8').includes('secret-repo'), false);
  // a configured host with no readable token is a miss too; the same host again keeps one entry
  ask('github.com', {});
  ask('github.com', {});
  assert.deepEqual(readForgeMisses(d).map((m) => m.host), ['github.com', 'gitlab.example.com']);
  ask('github.com', { T: 'tok' });
  assert.deepEqual(readForgeMisses(d).map((m) => m.host), ['gitlab.example.com']);
});

test('CREW-2991: a probe with recordMisses off leaves no miss, and storing a token clears a recorded one', () => {
  const d = dir();
  const forges = parseForges({ 'github.com': { token: { source: 'file', path: join(d, 'gh-token') } } })!;
  const input = 'protocol=https\nhost=github.com\n\n';
  runCredential('get', input, forges, d, {}, false);
  assert.deepEqual(readForgeMisses(d), []);
  // git asking and getting nothing still records a miss
  runCredential('get', input, forges, d, {});
  assert.deepEqual(readForgeMisses(d).map((m) => m.host), ['github.com']);
  // set/rotate store the token, which clears it
  const io = { forges, stateDir: d, configFile: join(d, 'crew.yaml'), readFile: () => '', writeFile: () => {}, stdin: () => '', env: {} };
  assert.equal(runForge({ sub: 'set', host: 'github.com', token: 'tok', tokenStdin: false }, io).code, 0);
  assert.deepEqual(readForgeMisses(d), []);
  runCredential('get', 'protocol=https\nhost=github.com\n\n', parseForges({ 'github.com': { token: { source: 'file', path: join(d, 'none') } } }), d, {});
  assert.deepEqual(readForgeMisses(d).map((m) => m.host), ['github.com']);
  assert.equal(runForge({ sub: 'rotate', host: 'github.com', token: 'tok2', tokenStdin: false }, io).code, 0);
  assert.deepEqual(readForgeMisses(d), []);
});

test('credential get ignores other protocols, store and erase when recording misses', () => {
  const d = dir();
  runCredential('get', 'protocol=ssh\nhost=x.example.com\n\n', undefined, d);
  runCredential('store', 'protocol=https\nhost=x.example.com\n\n', undefined, d);
  runCredential('erase', 'protocol=https\nhost=x.example.com\n\n', undefined, d);
  assert.deepEqual(readForgeMisses(d), []);
});

test('crewCommandLine: node form from source, the binary alone when compiled (CREW-3005)', () => {
  assert.equal(
    crewCommandLine({ execPath: '/usr/bin/node', execArgv: ['--experimental-strip-types'], argv: ['/usr/bin/node', '/src/cli.ts'] }),
    "'/usr/bin/node' '--experimental-strip-types' '/src/cli.ts'",
  );
  assert.equal(crewCommandLine({ execPath: '/opt/crew/crew', execArgv: [], argv: ['/opt/crew/crew', '/$bunfs/root/crew'] }), "'/opt/crew/crew'");
  assert.equal(crewCommandLine({ execPath: '/opt/crew/crew', execArgv: [], argv: ['/opt/crew/crew', '/opt/crew/crew'] }), "'/opt/crew/crew'");
  assert.equal(crewCommandLine({ execPath: 'C:/crew.exe', execArgv: [], argv: ['C:/crew.exe', 'B:/~BUN/root/crew.exe'] }), "'C:/crew.exe'");
});

test('probeCredentialHelper: a miss is ok, a rejected command is reported (CREW-3005)', () => {
  assert.equal(probeCredentialHelper('x', () => ({ status: 0, stderr: '' })).state, 'ok');
  const bad = probeCredentialHelper('x', () => ({ status: 0, stderr: 'crew: unknown command "/$bunfs/root/crew"\n' }));
  assert.equal(bad.state, 'failed');
  assert.equal(probeCredentialHelper('x', () => ({ status: 127, stderr: '' })).state, 'failed');
});

// --- CREW-5004: source: gh ---------------------------------------------------

import { mkdirSync } from 'node:fs';
import { forgeTokenProblem } from '../src/forges.ts';

/** A fake `gh` first on PATH. It logs its argv to `<dir>/calls` and runs `body`. */
function fakeGh(body: string): { env: NodeJS.ProcessEnv; calls: () => string } {
  const d = dir();
  mkdirSync(join(d, 'bin'));
  writeFileSync(join(d, 'bin', 'gh'), `#!/bin/sh\necho "$@" >> "${d}/calls"\n${body}\n`, { mode: 0o755 });
  return { env: { PATH: `${join(d, 'bin')}:/usr/bin:/bin` }, calls: () => (existsSync(join(d, 'calls')) ? readFileSync(join(d, 'calls'), 'utf8') : '') };
}
const ghForges = (): ForgesConfig => parseForges({ 'github.com': { token: { source: 'gh' } }, 'gitlab.com': { token: { source: 'env', var: 'GL' } } })!;
const SECRET = 'gho_supersecret123';

test('gh source: parses, and reads the token for the configured host', () => {
  const g = fakeGh(`echo ${SECRET}`);
  assert.deepEqual(ghForges()['github.com']!.token, { source: 'gh' });
  assert.equal(readForgeToken(ghForges(), 'github.com', dir(), g.env), SECRET);
  assert.equal(g.calls().trim(), 'auth token --hostname github.com');
});

test('gh source: every failure reads as no token, and the credential helper records a miss', () => {
  const cases: Array<[string, NodeJS.ProcessEnv, RegExp]> = [
    ['not signed in', fakeGh('echo "not logged in" >&2; exit 1').env, /not signed in to github\.com/],
    ['empty output', fakeGh('exit 0').env, /printed no token/],
    ['gh missing', { PATH: '/nonexistent' }, /not found/],
  ];
  for (const [name, env, why] of cases) {
    const state = dir();
    assert.equal(readForgeToken(ghForges(), 'github.com', state, env), null, name);
    assert.match(forgeTokenProblem(ghForges(), 'github.com', state, env)!, why, name);
    const r = runCredential('get', 'protocol=https\nhost=github.com\n\n', ghForges(), state, env);
    assert.equal(r.out, '', name);
    assert.equal(readForgeMisses(state).map((m) => m.host).join(), 'github.com', name);
  }
});

test('gh source: a host with another source never runs gh', () => {
  const g = fakeGh(`echo ${SECRET}`);
  assert.equal(readForgeToken(ghForges(), 'gitlab.com', dir(), { ...g.env, GL: 'gl-token' }), 'gl-token');
  assert.equal(readForgeToken(ghForges(), 'gitlab.com', dir(), g.env), null);
  assert.equal(readForgeToken(ghForges(), 'example.org', dir(), g.env), null);
  assert.equal(g.calls(), '');
});

test('gh source: a changed gh token is picked up on the next read', () => {
  const d = dir();
  const g = fakeGh(`cat "${d}/tok"`);
  writeFileSync(join(d, 'tok'), 'one\n');
  assert.equal(readForgeToken(ghForges(), 'github.com', d, g.env), 'one');
  writeFileSync(join(d, 'tok'), 'two\n');
  assert.equal(readForgeToken(ghForges(), 'github.com', d, g.env), 'two');
});

test('gh source: the token is absent from problems, descriptions and thrown messages', () => {
  const g = fakeGh(`echo ${SECRET} >&2; exit 1`);
  const state = dir();
  const text = [
    forgeTokenProblem(ghForges(), 'github.com', state, g.env),
    runForge({ sub: 'set', host: 'github.com', tokenStdin: false }, forgeIo(state, g.env)).out,
  ].join('\n');
  assert.doesNotMatch(text, new RegExp(SECRET));
  assert.match(text, /GitHub CLI/);
  const ok = fakeGh(`echo ${SECRET}`);
  const listed = runForge({ sub: 'list', tokenStdin: false }, forgeIo(state, ok.env));
  assert.doesNotMatch(listed.out + listed.err, new RegExp(SECRET));
  assert.match(listed.out, /token present\s+the GitHub CLI/);
  const w = runForge({ sub: 'set', host: 'github.com', token: SECRET, tokenStdin: false }, forgeIo(state, ok.env));
  assert.equal(w.code, 1);
  assert.match(w.err, /crew cannot write/);
  assert.doesNotMatch(w.err, new RegExp(SECRET));
});

function forgeIo(stateDir: string, env: NodeJS.ProcessEnv, forges: ForgesConfig | undefined = ghForges()) {
  return { forges, stateDir, configFile: '/unused', readFile: () => '', writeFile: () => {}, stdin: () => '', env };
}

test('crew forge set --source gh writes the entry and stores nothing', () => {
  const g = fakeGh(`echo ${SECRET}`);
  let written = '';
  const io = { ...forgeIo(dir(), g.env, {}), readFile: () => 'ship:\n  stateDir: /x\n', writeFile: (_p: string, t: string) => { written = t; } };
  const r = runForge({ sub: 'set', host: 'github.com', source: 'gh', tokenStdin: false }, io);
  assert.equal(r.code, 0, r.err);
  assert.match(written, /source: gh/);
  assert.match(r.out, /the GitHub CLI/);
  assert.doesNotMatch(r.out + written, new RegExp(SECRET));
});
