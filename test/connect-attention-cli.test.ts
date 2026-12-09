// CREW-4039 end to end: the real CLI against a mock tracker that refuses provisioning steps, then allows them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { agentLogRefusedItem, type ShipAttentionItem } from '../src/ship-attention.ts';
import { releaseStoppedItem, routeStoppedItem } from '../src/failure-fault.ts';
import { State } from '../src/state.ts';

interface Refusals {
  locks?: boolean; operatorLink?: boolean; ships?: boolean;
  /** The Crew person rows; by default one that matches the key's own email. */
  people?: Array<Record<string, unknown>>;
  /** Status the event log and the views list answer with; by default both are in order. */
  events?: number; views?: number; noViews?: boolean;
  /** This machine already has its Ships row, and the table's `kind` offers only these. */
  shipExists?: boolean; kinds?: string[];
  /** Status of the app-interface lookup; 200 declares a version this crew does not accept. */
  implementers?: number;
  noIdentity?: boolean;
}

async function mockTracker(refuse: Refusals) {
  const locks: Array<Record<string, unknown>> = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const path = new URL(req.url ?? '/', 'http://x').pathname.replace(/^\/api/, '');
      const send = (status: number, json: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(json));
      };
      const project = { id: 'p-issues', slug: 'issues', name: 'Issues' };
      if (path === '/workspaces/ws') return send(200, { id: 'w1', slug: 'ws', name: 'WS' });
      if (path === '/auth/me') return refuse.noIdentity ? send(500, {}) : send(200, { role: 'WORKSPACE_ADMIN', email: 'me@x.test', id: 'me1', name: 'Me' });
      if (path === '/projects') return send(200, [project]);
      if (path === '/projects/issues' || path === '/projects/p-issues') return send(200, project);
      if (path === '/data-models') return send(200, ['Issues', 'Comments', 'Crew', 'Ships', 'Locks', 'Repos'].map((n) => ({ id: `m-${n}`, name: n })));
      if (path === '/data-models/agents') return send(200, { id: 'agents-model' });
      if (path === '/data-models/agents-model/records') return send(200, ['Developer', 'Design', 'QA', 'Triage', 'Pair'].map((n) => ({ id: `agent-${n}`, name: n })));
      if (path.endsWith('/access')) return send(200, { access: 'WRITE' });
      if (path === '/app-interfaces/implementers' && refuse.implementers) {
        return send(refuse.implementers, [{ project: { id: 'p-issues' }, interfaceName: 'work-tracker', version: { major: 99, minor: 0 }, mapping: { tables: {}, fields: {}, values: {} } }]);
      }
      if (path === '/data-models/m-Ships' && refuse.kinds) {
        return send(200, { fields: [{ columnName: 'kind', fieldType: { choiceOptions: refuse.kinds.map((value) => ({ value })) } }] });
      }
      if (/^\/data-models\/m-(Issues|Ships|Crew)$/.test(path)) return send(200, { fields: [] });
      if (path === '/data-models/m-Issues/events') return send(refuse.events ?? 200, []);
      if (path === '/data-models/m-Repos/records') return send(200, [{ id: 'r1', name: 'app' }]);
      if (path === '/data-models/m-Ships/records') {
        if (req.method === 'POST') return refuse.ships ? send(403, { message: 'No WRITE access' }) : send(200, { id: 'ship1' });
        return send(200, refuse.shipExists ? [{ id: 'ship1', name: 's' }] : []);
      }
      if (path === '/data-models/m-Crew/records') return req.method === 'POST' ? send(200, { id: 'new-row' }) : send(200, refuse.people ?? [{ id: 'h1', name: 'Me', email: 'me@x.test' }]);
      if (path === '/data-models/m-Crew/records/h1' && req.method === 'PATCH') return refuse.operatorLink ? send(403, {}) : send(200, {});
      if (path === '/data-models/m-Locks/records') {
        if (req.method !== 'POST') return send(200, locks);
        if (refuse.locks) return send(403, { message: 'No WRITE access' });
        const row = { id: `lock-${locks.length}`, updated_at: '2026-01-01', ...JSON.parse(body) };
        locks.push(row);
        return send(200, row);
      }
      if (path.includes('/records/')) return send(200, {});
      if (path === '/views') return send(refuse.views ?? 200, refuse.noViews ? [] : [{ id: 'v1', recordLinkOnly: true, published: true, publicSlug: 'abc', pages: [{ components: [{ dataModelId: 'm-Issues' }] }] }]);
      return send(404, { path });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise((r) => { server.close(() => r(undefined)); }),
  };
}

/** The CLI with no TTY, an empty HOME, and stub `security`/`secret-tool`/`docker` that refuse. */
async function crew(dir: string, args: string[]) {
  const stubs = join(dir, 'stubs');
  mkdirSync(stubs, { recursive: true });
  for (const [name, script] of Object.entries({
    security: '#!/bin/sh\nexit 44\n',
    'secret-tool': '#!/bin/sh\n[ "$1" = store ] && cat >/dev/null\nexit 1\n',
    docker: '#!/bin/sh\nexit 1\n',
  })) {
    writeFileSync(join(stubs, name), script);
    chmodSync(join(stubs, name), 0o755);
  }
  const claude = join(dir, 'claude');
  writeFileSync(claude, '#!/bin/sh\nexit 1\n');
  chmodSync(claude, 0o755);
  const child = spawn(process.execPath, ['--experimental-strip-types', join(import.meta.dirname, '..', 'src', 'cli.ts'), ...args.map((a) => a.replace('$CLAUDE', claude))], {
    env: { PATH: `${stubs}:${process.env.PATH ?? ''}`, HOME: dir, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent', CREW_CONFIG: join(dir, 'crew.yaml'), NODE_NO_WARNINGS: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = ''; let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  const watchdog = setTimeout(() => child.kill('SIGKILL'), 45000);
  const code = await new Promise<number | null>((r) => child.on('close', r));
  clearTimeout(watchdog);
  return { code, stdout, stderr };
}

type Item = { kind: string; key: string; message: string; remedy: { action: string }; blocks?: unknown };

const events = (stdout: string) => stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>);

const connect = (dir: string, url: string, ...extra: string[]) => crew(dir, [
  'connect', 'ws/issues', '--key', 'k1', '--base-url', url, '--json', '--ship-name', 's', '--agent-bin', '$CLAUDE',
  '--no-mcp', '--no-agents-sync', ...extra,
]);

async function statusItems(dir: string): Promise<Item[]> {
  const r = await crew(dir, ['status', 'ws/issues', '--json']);
  const out = JSON.parse(r.stdout) as { ship?: { attention?: Item[] }; attention?: Item[] };
  return (out.ship?.attention ?? out.attention ?? []).filter((i) => i.kind === 'connect_incomplete' || i.kind === 'release_lock_missing');
}

test('refused steps leave one item each in status, with a matching event; a rerun that succeeds clears them', { timeout: 120000 }, async () => {
  const refuse: Refusals = { locks: true, operatorLink: true };
  const m = await mockTracker(refuse);
  const dir = mkdtempSync(join(tmpdir(), 'crew-attn-'));
  try {
    const first = await connect(dir, m.url);
    assert.equal(first.code, 0, first.stderr);
    const items = await statusItems(dir);
    assert.deepEqual(items.map((i) => i.key).sort(), [
      'connect_incomplete:ws/issues:key_store',
      'connect_incomplete:ws/issues:operator_link',
      'connect_incomplete:ws/issues:ship_owner',
      'release_lock_missing:ws/issues/app',
    ]);
    const emitted = events(first.stdout).filter((e) => e.event === 'attention');
    assert.equal(emitted.length, items.length);
    for (const item of items) {
      const event = emitted.find((e) => e.key === item.key)!;
      assert.equal(event.kind, item.kind);
      assert.deepEqual(event.remedy, item.remedy);
      assert.deepEqual(event.blocks, item.blocks);
      assert.doesNotMatch(item.message, /run `?crew/);
    }
    // A keychain error quotes the command it ran, key included.
    assert.doesNotMatch(JSON.stringify([items, emitted]), /apiKey|k1/);
    const lock = items.find((i) => i.kind === 'release_lock_missing')!;
    assert.equal(lock.remedy.action, 'needs_admin');
    assert.deepEqual(lock.blocks, { scope: 'release', route: 'ws/issues', repo: 'app' });
    // The text output is what it was.
    assert.match(first.stderr, /could not provision release lock rows/);

    refuse.locks = false;
    refuse.operatorLink = false;
    const second = await connect(dir, m.url);
    assert.equal(second.code, 0, second.stderr);
    // The key store still refuses, and the mock Ships table still has no owner column.
    assert.deepEqual((await statusItems(dir)).map((i) => i.key).sort(), [
      'connect_incomplete:ws/issues:key_store',
      'connect_incomplete:ws/issues:ship_owner',
    ]);
  } finally { await m.close(); }
});

test('a write connect cannot carry on without exits as before and still leaves its item', { timeout: 120000 }, async () => {
  const refuse: Refusals = {};
  const m = await mockTracker(refuse);
  const dir = mkdtempSync(join(tmpdir(), 'crew-attn-'));
  try {
    assert.equal((await connect(dir, m.url)).code, 0);
    refuse.ships = true;
    const r = await connect(dir, m.url);
    assert.equal(r.code, 2, r.stderr);
    const row = (await statusItems(dir)).find((i) => i.key === 'connect_incomplete:ws/issues:ships_row')!;
    assert.equal(row.remedy.action, 'needs_admin');
    assert.ok(events(r.stdout).some((e) => e.event === 'attention' && e.key === row.key));
    refuse.ships = false;
    assert.equal((await connect(dir, m.url)).code, 0);
    assert.ok(!(await statusItems(dir)).some((i) => i.key === row.key));
  } finally { await m.close(); }
});

const stepKeys = async (dir: string) => (await statusItems(dir)).map((i) => i.key.replace('connect_incomplete:ws/issues:', ''));

test('a rerun that does not retry the operator link keeps its item until the row has a User', { timeout: 120000 }, async () => {
  const people = [{ id: 'h1', name: 'Alpha' }, { id: 'h2', name: 'Beta' }];
  const refuse: Refusals = { operatorLink: true, people };
  const m = await mockTracker(refuse);
  const dir = mkdtempSync(join(tmpdir(), 'crew-attn-'));
  try {
    assert.equal((await connect(dir, m.url)).code, 3);
    assert.equal((await connect(dir, m.url, '--choose', 'operator=h1')).code, 0);
    assert.ok((await stepKeys(dir)).includes('operator_link'));
    for (const extra of [['--choose', 'operator=h1'], []]) {
      const again = await connect(dir, m.url, ...extra);
      assert.equal(again.code, 0, again.stderr);
      assert.ok((await stepKeys(dir)).includes('operator_link'), `cleared by a rerun with ${extra.join(' ') || 'no choice'}`);
    }
    refuse.people = [{ id: 'h1', name: 'Alpha', user_id: 'me1' }, people[1]!];
    assert.equal((await connect(dir, m.url)).code, 0);
    assert.ok(!(await stepKeys(dir)).includes('operator_link'));
  } finally { await m.close(); }
});

test('a check that cannot be read on a rerun keeps the item it raised before', { timeout: 120000 }, async () => {
  const refuse: Refusals = { events: 404, noViews: true, implementers: 200, shipExists: true, kinds: ['other'] };
  const m = await mockTracker(refuse);
  const dir = mkdtempSync(join(tmpdir(), 'crew-attn-'));
  const watched = ['event_log', 'record_link', 'ship_choice:kind', 'ship_owner', 'tracker_interface'];
  const open = async () => (await stepKeys(dir)).filter((k) => watched.includes(k)).sort();
  try {
    // The kind option is only checked when a row is written, so the first connect creates it.
    refuse.shipExists = false;
    const first = await connect(dir, m.url);
    assert.equal(first.code, 0, first.stderr);
    assert.deepEqual(await open(), watched);

    Object.assign(refuse, { shipExists: true, events: 500, noViews: false, views: 500, implementers: 500, noIdentity: true });
    const second = await connect(dir, m.url);
    assert.equal(second.code, 0, second.stderr);
    assert.deepEqual(await open(), watched);

    Object.assign(refuse, { events: 200, views: 200, implementers: 0, noIdentity: false, kinds: ['developer_machine'] });
    const third = await connect(dir, m.url);
    assert.equal(third.code, 0, third.stderr);
    // The mock Ships table still has no owner column.
    assert.deepEqual(await open(), ['ship_owner']);
  } finally { await m.close(); }
});

test('a connect that gets through clears the refused-key items; one that does not keeps them', { timeout: 120000 }, async () => {
  const refuse: Refusals = {};
  const m = await mockTracker(refuse);
  const dir = mkdtempSync(join(tmpdir(), 'crew-attn-'));
  try {
    const first = await connect(dir, m.url);
    assert.equal(first.code, 0, first.stderr);
    const done = events(first.stdout).find((e) => e.event === 'done')!;
    const stateDir = /^(.*)\/resolved\//.exec(done.resolvedPath)![1]!;
    const store = new State(stateDir).shipAttention();
    const refused: ShipAttentionItem[] = [
      agentLogRefusedItem('ws/issues', 'qa', 401),
      routeStoppedItem('ws/issues', 'refused', { action: 'sign_in', route: 'ws/issues' }),
      releaseStoppedItem('ws/issues', 'app', 'refused', { action: 'sign_in', route: 'ws/issues', repo: 'app' }),
    ];
    store.persist([...store.previous(), ...refused]);
    const open = () => (JSON.parse(readFileSync(join(stateDir, '.ship-attention.json'), 'utf8')) as ShipAttentionItem[])
      .filter((i) => i.kind !== 'connect_incomplete').map((i) => i.key);

    refuse.ships = true;
    assert.equal((await connect(dir, m.url)).code, 2);
    assert.deepEqual(open(), refused.map((i) => i.key));

    refuse.ships = false;
    const again = await connect(dir, m.url);
    assert.equal(again.code, 0, again.stderr);
    assert.deepEqual(open(), []);
  } finally { await m.close(); }
});
