// CREW-4482: `crew connect --sign-in` replaces one workspace's key through a device approval.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileSessionStore, keysDir } from '../src/secret-store.ts';
import { apiKeyPathFor } from '../src/config.ts';
import { lastSessionFile, rememberSession } from '../src/connect-resume.ts';
import { connectArgs, mockTracker, names, runConnect, tempShip } from './helpers/connect-cli.ts';

const session = (apiKey: string, workspaceId = 'w1') => ({ apiKey, workspaceId, identityId: 'me1', createdAt: '2026-12-01T00:00:00.000Z' });

/** A ship with route `ws/issues` and a second workspace, both signed in through the file key store. */
async function signedInShip(url: string, wsKeyLines = '') {
  const ship = tempShip(url, `  - route: ws/issues\n    baseUrl: "${url}"\n    repos: {}\n${wsKeyLines}  - route: other/issues\n    baseUrl: "${url}"\n    repos: {}\n`);
  const store = new FileSessionStore(keysDir(ship.stateDir));
  const host = new URL(url).host;
  await store.set(host, 'ws', session('old-key'));
  await store.set(host, 'other', session('other-key', 'w2'));
  rememberSession(ship.stateDir, host, 'ws');
  rememberSession(ship.stateDir, host, 'other');
  return { ...ship, store, host };
}

test('--sign-in ignores the refused stored key, emits device_code, and the route works with the new key', { timeout: 60000 }, async () => {
  const m = await mockTracker({ refuse: ['old-key'], approve: { key: 'new-key' } });
  try {
    const ship = await signedInShip(m.url);
    const r = await runConnect(connectArgs('ws/issues', m.url, ['--sign-in']), ship);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.equal(names(r)[0], 'device_code');
    assert.equal(r.events.find((e) => e.event === 'signed_in')!.session, 'device');
    assert.equal((await ship.store.get(ship.host, 'ws'))!.apiKey, 'new-key');
    assert.equal((await ship.store.get(ship.host, 'other'))!.apiKey, 'other-key');
    assert.ok(!m.auths.some((a) => a.includes('old-key')), 'the old key is never sent');
    // A later run, without the flag, uses the new key and needs no approval.
    const later = await runConnect(connectArgs('ws/issues', m.url, ['--dry-run']), ship);
    assert.equal(later.code, 0, later.stderr);
    assert.ok(!names(later).includes('device_code'));
  } finally { await m.close(); }
});

test('an abandoned --sign-in leaves every stored session, the pointer and crew.yaml as they were', { timeout: 60000 }, async () => {
  const m = await mockTracker({ refuse: ['old-key'] });
  try {
    const ship = await signedInShip(m.url, '    apiKey: "old-key"\n');
    const before = [readFileSync(lastSessionFile(ship.stateDir), 'utf8'), readFileSync(ship.configPath, 'utf8')];
    const r = await runConnect(connectArgs('ws/issues', m.url, ['--sign-in']), ship);
    assert.equal(r.code, 2);
    assert.deepEqual(names(r), ['device_code', 'problem']);
    assert.equal((await ship.store.get(ship.host, 'ws'))!.apiKey, 'old-key');
    assert.equal((await ship.store.get(ship.host, 'other'))!.apiKey, 'other-key');
    assert.deepEqual([readFileSync(lastSessionFile(ship.stateDir), 'utf8'), readFileSync(ship.configPath, 'utf8')], before);
  } finally { await m.close(); }
});

test('approving a different workspace stores nothing and is a problem', { timeout: 60000 }, async () => {
  const m = await mockTracker({ refuse: ['old-key'], approve: { key: 'stray-key', workspaceId: 'w9', slug: 'elsewhere' } });
  try {
    const ship = await signedInShip(m.url);
    const r = await runConnect(connectArgs('ws/issues', m.url, ['--sign-in']), ship);
    assert.equal(r.code, 2, r.stderr);
    assert.deepEqual(names(r), ['device_code', 'problem']);
    assert.match(r.events[1]!.message, /elsewhere/);
    assert.equal((await ship.store.get(ship.host, 'ws'))!.apiKey, 'old-key');
    assert.equal(await ship.store.get(ship.host, 'elsewhere'), undefined);
  } finally { await m.close(); }
});

test('--sign-in replaces an inline apiKey in crew.yaml, which would otherwise win over the keychain', { timeout: 60000 }, async () => {
  const m = await mockTracker({ refuse: ['old-key'], approve: { key: 'new-key' } });
  try {
    const ship = await signedInShip(m.url, '    apiKey: "old-key" # mine\n');
    const r = await runConnect(connectArgs('ws/issues', m.url, ['--sign-in']), ship);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    const yaml = readFileSync(ship.configPath, 'utf8');
    assert.ok(!yaml.includes('old-key'), yaml);
    assert.match(yaml, /apiKey: "?new-key"? # mine/);
  } finally { await m.close(); }
});

test('--sign-in rewrites the route key file, keeping its other lines', { timeout: 60000 }, async () => {
  const m = await mockTracker({ refuse: ['old-key'], approve: { key: 'new-key' } });
  try {
    const file = join(mkdtempSync(join(tmpdir(), 'crew-key-')), 'ws.env');
    const ship = await signedInShip(m.url, `    apiKeyFile: ${file}\n    apiKeyVar: WS_KEY\n`);
    writeFileSync(file, 'UNRELATED=1\nWS_KEY=old-key\n');
    const r = await runConnect(connectArgs('ws/issues', m.url, ['--sign-in']), ship);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.equal(readFileSync(file, 'utf8'), 'UNRELATED=1\nWS_KEY=new-key\n');
  } finally { await m.close(); }
});

test('a key file another workspace also reads is left alone: the route gets its own', { timeout: 60000 }, async () => {
  const m = await mockTracker({ refuse: ['old-key'], approve: { key: 'new-key' } });
  try {
    const shared = join(mkdtempSync(join(tmpdir(), 'crew-key-')), 'shared.env');
    const lines = `    apiKeyFile: ${shared}\n    apiKeyVar: KEY\n`;
    const ship = tempShip(m.url, `  - route: ws/issues\n    baseUrl: "${m.url}"\n    repos: {}\n${lines}  - route: other/issues\n    baseUrl: "${m.url}"\n    repos: {}\n${lines}`);
    writeFileSync(shared, 'KEY=old-key\n');
    const r = await runConnect(connectArgs('ws/issues', m.url, ['--sign-in']), ship);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.equal(readFileSync(shared, 'utf8'), 'KEY=old-key\n');
    const own = apiKeyPathFor(ship.stateDir, 'ws/issues');
    assert.ok(existsSync(own));
    assert.match(readFileSync(own, 'utf8'), /=new-key/);
    const later = await runConnect(connectArgs('ws/issues', m.url, ['--dry-run']), ship);
    assert.equal(later.code, 0, later.stderr);
    assert.ok(!names(later).includes('device_code'), later.stdout);
  } finally { await m.close(); }
});

test('--sign-in needs a named workspace and takes no --key', { timeout: 60000 }, async () => {
  const m = await mockTracker({});
  try {
    const ship = await signedInShip(m.url);
    for (const args of [['--sign-in', '--json', '--no-wizard'], connectArgs('ws/issues', m.url, ['--sign-in', '--key', 'k'])]) {
      const r = await runConnect(args, ship);
      assert.equal(r.code, 2, r.stderr);
      assert.deepEqual(names(r), ['problem']);
    }
    assert.equal(m.auths.length, 0);
  } finally { await m.close(); }
});
