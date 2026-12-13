// CREW-4041: a member's key sets up and runs a ship with nobody having synced first. The real CLI and the real cycle against a mock tracker.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { SECURITY_STDIN_ARGS } from './helpers/security-stub.ts';

type Row = Record<string, any>;
interface Tracker {
  /** The key's access to the Crew table. */
  crewAccess?: 'READ' | 'WRITE';
  /** `legacy`: no seat-table rule, so a key without the capability is refused. */
  legacy?: boolean;
  /** Every key request answers this status, or has its connection dropped. */
  mintFails?: number | 'dropped';
  /** Limits `mintFails` to these agents. */
  mintFailsFor?: string[];
}

const dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

async function mockTracker(o: Tracker) {
  const tables: Record<string, Row[]> = {
    // A second project's rows come first: the ship must take its own project's.
    'agents-model': ['Developer', 'Design', 'QA', 'Triage', 'Pair', 'Release agent'].flatMap((name) => [
      { id: `other-${name}`, name, project_id: 'p-other', updated_at: '2026-01-01' },
      { id: `agent-${name}`, name, project_id: 'p-issues', updated_at: '2026-01-01' },
    ]),
    'm-Crew': [{ id: 'h1', name: 'Me', email: 'me@x.test', user_id: 'me1' }],
    'm-Ships': [], 'm-Locks': [], 'm-Issues': [], 'm-Comments': [], 'm-Repos': [{ id: 'r1', name: 'app' }],
  };
  const mints: string[] = [];
  const refusedWrites: string[] = [];
  let next = 0;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const path = new URL(req.url ?? '/', 'http://x').pathname.replace(/^\/api/, '');
      const send = (status: number, json: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)); };
      const project = { id: 'p-issues', slug: 'issues', name: 'Issues' };
      const mint = /^\/workspaces\/w1\/agents\/([^/]+)\/api-keys$/.exec(path);
      if (mint) {
        const agentId = decodeURIComponent(mint[1]!);
        if (req.method === 'GET') return o.legacy ? send(403, {}) : send(200, []);
        const fails = !o.mintFailsFor || o.mintFailsFor.includes(agentId) ? o.mintFails : undefined;
        if (fails === 'dropped') return void req.socket.destroy();
        if (fails) return send(fails, { message: 'unavailable' });
        mints.push(agentId);
        if (o.legacy) return send(403, { message: 'Managing agent API keys requires the MINT_AGENT_KEYS capability.' });
        if (o.crewAccess === 'READ' || !agentId.startsWith('agent-')) return send(403, { message: "requires write access to its project's seats table" });
        return send(200, { id: `key-${++next}`, key: `sk_${next}` });
      }
      if (path === '/workspaces/ws') return send(200, { id: 'w1', slug: 'ws', name: 'WS' });
      if (path === '/auth/me') return send(200, { role: 'WORKSPACE_USER', email: 'me@x.test', id: 'me1', name: 'Me' });
      if (path === '/projects') return send(200, [project]);
      if (path === '/projects/issues' || path === '/projects/p-issues') return send(200, project);
      if (path === '/projects/p-issues/capabilities') return send(200, { MINT_AGENT_KEYS: false });
      if (path === '/data-models') return send(200, ['Issues', 'Comments', 'Crew', 'Ships', 'Locks', 'Repos'].map((n) => ({ id: `m-${n}`, name: n })));
      if (path === '/data-models/agents') return send(200, { id: 'agents-model', fields: [] });
      if (path.endsWith('/access')) return send(200, { access: path.includes('m-Crew') ? o.crewAccess ?? 'WRITE' : 'WRITE' });
      if (path === '/data-models/m-Crew') return send(200, { id: 'm-Crew', fields: [{ columnName: 'agent_id', fieldType: { kind: 'REFERENCE', targetModelId: 'agents-model', isMultiple: false } }] });
      if (/^\/data-models\/m-(Issues|Ships)$/.test(path)) return send(200, { id: path.split('/')[2], fields: [] });
      if (path === '/data-models/m-Issues/events') return send(200, []);
      if (path === '/views') return send(200, [{ id: 'v1', recordLinkOnly: true, published: true, publicSlug: 'abc', pages: [{ components: [{ dataModelId: 'm-Issues' }] }] }]);
      const records = /^\/data-models\/([^/]+)\/records(?:\/([^/]+))?$/.exec(path);
      const rows = records ? tables[records[1]!] : undefined;
      if (records && rows) {
        const [, model, id] = records;
        const row = id ? rows.find((r) => r.id === id) : undefined;
        if (req.method === 'GET') return id ? (row ? send(200, row) : send(404, {})) : send(200, rows);
        // The Agents table is an admin's; the Crew table follows `crewAccess`.
        if (model === 'agents-model' || (model === 'm-Crew' && o.crewAccess === 'READ')) { refusedWrites.push(`${req.method} ${model}`); return send(403, { message: 'No WRITE access to this model' }); }
        if (req.method === 'POST') {
          const made = { id: `${model}-${++next}`, updated_at: '2026-01-01', agent_id: null, ...JSON.parse(body) };
          rows.push(made);
          return send(200, made);
        }
        if (!row) return send(404, {});
        Object.assign(row, JSON.parse(body));
        return send(200, row);
      }
      return send(404, { path });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, tables, mints, refusedWrites,
    close: () => new Promise((r) => { server.close(() => r(undefined)); }),
  };
}

/** A file-backed stand-in for macOS `security`; on Linux, with no session bus, crew keeps keys in files itself. */
const SECURITY = `#!/bin/sh
${SECURITY_STDIN_ARGS}
cmd="$1"; shift
account=; service=; value=
while [ $# -gt 0 ]; do
  case "$1" in
    -a) account="$2"; shift 2 ;;
    -s) service="$2"; shift 2 ;;
    -w) if [ "$cmd" = add-generic-password ]; then value="$2"; shift 2; else shift; fi ;;
    *) shift ;;
  esac
done
mkdir -p "$HOME/kc"
file="$HOME/kc/$(printf '%s' "$service/$account" | cksum | tr ' ' '-')"
case "$cmd" in
  add-generic-password) printf '%s' "$value" > "$file" ;;
  find-generic-password) [ -f "$file" ] || exit 44; cat "$file" ;;
  delete-generic-password) [ -f "$file" ] || exit 44; : > "$file"; mv "$file" "$file.gone" ;;
esac
`;

/** The CLI with no TTY and an empty HOME, so no desktop keychain is touched. */
async function crew(dir: string, args: string[]) {
  const claude = join(dir, 'claude');
  writeFileSync(claude, '#!/bin/sh\nexit 1\n');
  chmodSync(claude, 0o755);
  const stubs = join(dir, 'stubs');
  mkdirSync(stubs, { recursive: true });
  for (const [name, script] of Object.entries({ security: SECURITY, 'secret-tool': '#!/bin/sh\nexit 1\n', docker: '#!/bin/sh\nexit 1\n' })) {
    writeFileSync(join(stubs, name), script);
    chmodSync(join(stubs, name), 0o755);
  }
  const child = spawn(process.execPath, ['--experimental-strip-types', join(import.meta.dirname, '..', 'src', 'cli.ts'), ...args.map((a) => a.replace('$CLAUDE', claude))], {
    env: { PATH: `${stubs}:${process.env.PATH ?? ''}`, HOME: dir, CREW_CONFIG: join(dir, 'crew.yaml'), NODE_NO_WARNINGS: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = ''; let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  const watchdog = setTimeout(() => child.kill('SIGKILL'), 60000);
  const code = await new Promise<number | null>((r) => child.on('close', r));
  clearTimeout(watchdog);
  return { code, stdout, stderr };
}

/** An empty ship directory. */
function shipDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'crew-member-'));
  dirs.push(dir);
  return dir;
}

const connect = (dir: string, url: string) => crew(dir, [
  'connect', 'ws/issues', '--key', 'k1', '--base-url', url, '--ship-name', 's', '--agent-bin', '$CLAUDE', '--no-mcp',
]);

type Item = { kind: string; key: string; message: string; remedy: { action: string; detail?: string } };

/** The open items, less the two this mock's bare app raises for anyone (no owner column, no declared interface). */
async function items(dir: string): Promise<Item[]> {
  const r = await crew(dir, ['status', 'ws/issues', '--json']);
  const all = (JSON.parse(r.stdout) as { ship: { attention: Item[] } }).ship.attention;
  return all.filter((i) => i.kind !== 'tracker_interface' && !i.key.endsWith(':ship_owner'));
}

const cycle = (dir: string) => crew(dir, ['poll', 'ws/issues']);

const SEATS = ['dev', 'design', 'qa', 'triage', 'release'];
const OWN_AGENTS = ['agent-Design', 'agent-Developer', 'agent-QA', 'agent-Release agent', 'agent-Triage'];

async function assertEverySeatKeyed(dir: string, m: Awaited<ReturnType<typeof mockTracker>>) {
  assert.deepEqual([...m.mints].sort(), OWN_AGENTS);
  assert.deepEqual(m.tables['m-Crew']!.map((r) => r.agent_id).filter(Boolean).sort(), OWN_AGENTS);
  const doctor = await crew(dir, ['doctor', 'ws/issues', '--verbose']);
  for (const seat of SEATS) assert.match(doctor.stdout, new RegExp(`seat identity:\\s+${seat} writes as its own agent`));
  assert.doesNotMatch(doctor.stdout, /BLOCKER|workspace admin/i);
  return doctor;
}

test('connect then one cycle leaves every seat linked and keyed, with no mention of an admin', { timeout: 180000 }, async () => {
  const m = await mockTracker({});
  const dir = shipDir();
  try {
    const first = await connect(dir, m.url);
    assert.equal(first.code, 0, first.stderr);
    const polled = await cycle(dir);
    assert.equal(polled.code, 0, polled.stderr);
    await assertEverySeatKeyed(dir, m);
    assert.deepEqual(await items(dir), []);
    assert.doesNotMatch(first.stdout + first.stderr + polled.stdout + polled.stderr, /admin/i);
    assert.deepEqual(m.refusedWrites, [], 'a member writes no persona');
  } finally { await m.close(); }
});

test('the cycle alone links the seats and issues their keys when connect did not', { timeout: 180000 }, async () => {
  const m = await mockTracker({});
  const dir = shipDir();
  try {
    const first = await crew(dir, ['connect', 'ws/issues', '--key', 'k1', '--base-url', m.url, '--ship-name', 's', '--agent-bin', '$CLAUDE', '--no-mcp', '--no-agents-sync']);
    assert.equal(first.code, 0, first.stderr);
    assert.deepEqual(m.mints, []);
    const polled = await cycle(dir);
    assert.equal(polled.code, 0, polled.stderr);
    assert.match(polled.stderr, /repaired: the seats’ agent keys/);
    await assertEverySeatKeyed(dir, m);
    await cycle(dir);
    assert.equal(m.mints.length, SEATS.length, 'a second cycle issues nothing');
  } finally { await m.close(); }
});

test('no write access to the Crew table is one needs_admin item naming it, after connect and after cycles', { timeout: 180000 }, async () => {
  const tracker: Tracker = { crewAccess: 'READ' };
  const m = await mockTracker(tracker);
  const dir = shipDir();
  const only = async () => {
    const open = await items(dir);
    assert.deepEqual(open.map((i) => i.key), ['connect_incomplete:ws/issues:capability:crew-table'], JSON.stringify(open));
    assert.equal(open[0]!.remedy.action, 'needs_admin');
    assert.match(open[0]!.remedy.detail!, /Crew table/);
  };
  try {
    // A fresh ship cannot create its seat rows at all: connect stops, and reports the same one item.
    const stopped = await crew(shipDir(), ['connect', 'ws/issues', '--key', 'k1', '--base-url', m.url, '--ship-name', 's', '--agent-bin', '$CLAUDE', '--no-mcp', '--json']);
    assert.notEqual(stopped.code, 0);
    const raised = stopped.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Item & { event: string })
      .filter((e) => e.event === 'attention' && e.remedy.action === 'needs_admin' && !e.key.endsWith(':ship_owner'));
    assert.deepEqual(raised.map((e) => e.key), ['connect_incomplete:ws/issues:capability:crew-table']);
    // A ship with its seats already there, and the access since taken away.
    tracker.crewAccess = 'WRITE';
    assert.equal((await connect(dir, m.url)).code, 0);
    assert.deepEqual(await items(dir), []);
    tracker.crewAccess = 'READ';
    for (const row of m.tables['m-Crew']!) if (row.ship_id) row.agent_id = null;
    const again = await connect(dir, m.url);
    assert.equal(again.code, 0, again.stderr);
    await only();
    await cycle(dir);
    await cycle(dir);
    await only();
    // Access given back: the next cycle links the seats and the item goes.
    tracker.crewAccess = 'WRITE';
    await cycle(dir);
    await cycle(dir);
    assert.deepEqual(await items(dir), []);
    assert.deepEqual(m.tables['m-Crew']!.map((r) => r.agent_id).filter(Boolean).sort(), OWN_AGENTS);
  } finally { await m.close(); }
});

test('a tracker that refuses the key request raises the capability item once and is not asked again', { timeout: 180000 }, async () => {
  const m = await mockTracker({ legacy: true });
  const dir = shipDir();
  try {
    assert.equal((await connect(dir, m.url)).code, 0);
    const after = async () => {
      const open = await items(dir);
      assert.equal(open.length, 1, JSON.stringify(open));
      assert.equal(open[0]!.remedy.action, 'needs_admin');
      assert.match(open[0]!.remedy.detail!, /"Mint agent keys" capability/);
    };
    await after();
    await cycle(dir);
    await after();
    const asked = m.mints.length;
    await cycle(dir);
    await cycle(dir);
    assert.equal(m.mints.length, asked);
    await after();
  } finally { await m.close(); }
});

for (const mintFails of [429, 502, 503, 504, 'dropped'] as const) {
  test(`a temporary failure (${mintFails}) while the cycle issues keys is tried again next cycle`, { timeout: 180000 }, async () => {
    const tracker: Tracker = {};
    const m = await mockTracker(tracker);
    const dir = shipDir();
    try {
      const first = await crew(dir, ['connect', 'ws/issues', '--key', 'k1', '--base-url', m.url, '--ship-name', 's', '--agent-bin', '$CLAUDE', '--no-mcp', '--no-agents-sync']);
      assert.equal(first.code, 0, first.stderr);
      tracker.mintFails = mintFails;
      await cycle(dir);
      assert.deepEqual(await items(dir), []);
      tracker.mintFails = undefined;
      await cycle(dir);
      await assertEverySeatKeyed(dir, m);
      assert.deepEqual(await items(dir), []);
    } finally { await m.close(); }
  });
}

test('a refused key is asked for again once the tracker would allow it, with no reconnect', { timeout: 180000 }, async () => {
  const tracker: Tracker = { legacy: true };
  const m = await mockTracker(tracker);
  const dir = shipDir();
  try {
    assert.equal((await connect(dir, m.url)).code, 0);
    await cycle(dir);
    assert.equal((await items(dir)).length, 1);
    tracker.legacy = false;
    m.mints.length = 0;
    await cycle(dir);
    await assertEverySeatKeyed(dir, m);
    assert.deepEqual(await items(dir), []);
  } finally { await m.close(); }
});

const seatKeyItems = (...roles: string[]) => roles.map((r) => `connect_incomplete:ws/issues:seat_key:${r}`).sort();
const openKeys = async (dir: string) => (await items(dir)).map((i) => i.key).sort();

for (const mintFails of [429, 500, 502, 'dropped'] as const) {
  test(`keys connect could not issue (${mintFails}) leave no item once the cycle has issued them`, { timeout: 180000 }, async () => {
    const tracker: Tracker = { mintFails };
    const m = await mockTracker(tracker);
    const dir = shipDir();
    try {
      assert.equal((await connect(dir, m.url)).code, 0);
      assert.deepEqual(await openKeys(dir), seatKeyItems(...SEATS));
      tracker.mintFails = undefined;
      m.mints.length = 0;
      await cycle(dir);
      await assertEverySeatKeyed(dir, m);
      assert.deepEqual(await items(dir), []);
    } finally { await m.close(); }
  });
}

test('only the seats that got their keys lose their item', { timeout: 180000 }, async () => {
  const tracker: Tracker = { mintFails: 502 };
  const m = await mockTracker(tracker);
  const dir = shipDir();
  try {
    assert.equal((await connect(dir, m.url)).code, 0);
    tracker.mintFailsFor = ['agent-QA'];
    await cycle(dir);
    assert.deepEqual(await openKeys(dir), seatKeyItems('qa'));
  } finally { await m.close(); }
});

test('a failure that lasts into the cycle is one item, not one beside each seat’s', { timeout: 180000 }, async () => {
  const tracker: Tracker = { mintFails: 500 };
  const m = await mockTracker(tracker);
  const dir = shipDir();
  try {
    assert.equal((await connect(dir, m.url)).code, 0);
    await cycle(dir);
    assert.deepEqual(await openKeys(dir), ['self_repair_failed:ws/issues:seat_keys']);
    await cycle(dir);
    assert.deepEqual(await openKeys(dir), ['self_repair_failed:ws/issues:seat_keys']);
  } finally { await m.close(); }
});
