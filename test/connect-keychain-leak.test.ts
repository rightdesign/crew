// CREW-4505: a refused key-store write must not print the key it was writing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { keysDir } from '../src/secret-store.ts';
import { SECURITY_STDIN_ARGS } from './helpers/security-stub.ts';
import { connectArgs, mockTracker, runConnect, tempShip, type Run, type Ship } from './helpers/connect-cli.ts';

const KEY = 'sk_secret4505';

/** A ship with no stored key whose store is the OS one, so writes go through the stubbed command. */
function osShip(url: string): Ship {
  const ship = tempShip(url, `  - route: ws/issues\n    baseUrl: "${url}"\n    repos: {}\n`);
  writeFileSync(ship.configPath, readFileSync(ship.configPath, 'utf8').replace('secretStore: file', 'secretStore: os'));
  return ship;
}

function assertNoKey(r: Run): void {
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.doesNotMatch(r.stderr + r.stdout, /sk_secret4505|apiKey"|Command failed/);
}

test('a refused --key store reports a fixed reason, not the command with the key in it', { timeout: 60000 }, async () => {
  const m = await mockTracker({});
  try {
    const r = await runConnect(connectArgs('ws/issues', m.url, ['--key', KEY]), osShip(m.url));
    assertNoKey(r);
    assert.match(r.stderr + r.stdout, /could not store the key in the OS keychain — keychain unavailable/);
  } finally { await m.close(); }
});

test('a refused device sign-in store reports a fixed reason', { timeout: 60000 }, async () => {
  const m = await mockTracker({ approve: { key: KEY } });
  try {
    const r = await runConnect(connectArgs('ws/issues', m.url, ['--sign-in']), osShip(m.url));
    assertNoKey(r);
    assert.match(r.stderr + r.stdout, /could not store the key in the OS keychain — keychain unavailable/);
  } finally { await m.close(); }
});

test('a refused second write, under another spelling of the address, reports a fixed reason', { timeout: 60000, skip: process.platform !== 'darwin' }, async () => {
  const m = await mockTracker({ approve: { key: KEY }, path: 'org:ws' });
  try {
    const ship = osShip(m.url);
    // The first write succeeds, every later one is refused.
    const mark = join(ship.dir, 'stored');
    const security = `${SECURITY_STDIN_ARGS}\n[ "$1" = add-generic-password ] || exit 44\n[ -e "${mark}" ] && exit 1\n: > "${mark}"`;
    const r = await runConnect(connectArgs('ws/issues', m.url, ['--sign-in']), ship, security);
    assertNoKey(r);
    assert.match(r.stderr + r.stdout, /could not replace the key stored for \S+\/ws — keychain unavailable/);
  } finally { await m.close(); }
});

test('a failed write to the file key store is not called a keychain failure', { timeout: 60000 }, async () => {
  const m = await mockTracker({});
  try {
    const ship = tempShip(m.url, `  - route: ws/issues\n    baseUrl: "${m.url}"\n    repos: {}\n`);
    // A directory where the entry belongs refuses the write; the key file beside it still works.
    const entry = createHash('sha256').update(`${new URL(m.url).host}\0ws`).digest('hex');
    mkdirSync(join(keysDir(ship.stateDir), `${entry}.json`, 'taken'), { recursive: true });
    const r = await runConnect(connectArgs('ws/issues', m.url, ['--key', KEY]), ship);
    assertNoKey(r);
    assert.match(r.stderr + r.stdout, /could not store the key in the key store under \S+ — could not write the key file \(E[A-Z]+\)/);
  } finally { await m.close(); }
});
