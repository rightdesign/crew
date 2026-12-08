// CREW-4040: a signed-out toolchain, per harness, and how crew says to sign it in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { planAgentRun, spawnAgent } from '../src/agent.ts';
import { settleCliSignOut } from '../src/daemon.ts';
import { Emitter } from '../src/events.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { adapterFor, type ToolchainSpec } from '../src/toolchain.ts';
import { streamShowsSignedOut, streamShowsRealTurn, signedOutItem } from '../src/signed-out.ts';
import { ticketSeatStop, loginDescription, signOutStops, raiseSignOut, recheckSignedOut, applySelftestResults } from '../src/toolchain-attention.ts';
import { selectRole, rankedCandidates, type SelectionInput } from '../src/select.ts';
import { classify, observe } from '../src/selftest.ts';
import { openShipAttention, normalizeItem } from '../src/ship-attention.ts';
import { State } from '../src/state.ts';
import type { Route, Ship } from '../src/config.ts';

const fixture = (name: string): string => new URL(`./fixtures/${name}`, import.meta.url).pathname;
const stream = (text: string): string => {
  const p = join(mkdtempSync(join(tmpdir(), 'crew-4040-')), 'run.jsonl');
  writeFileSync(p, text);
  return p;
};
const spec = (name: string, harness: string, extra: Partial<ToolchainSpec> = {}): ToolchainSpec =>
  ({ name, harness, bin: harness, model: 'm', tiers: {}, args: [], env: {}, maxThinkingTokens: 0, ...extra });

// ── detection, from recorded output ──
test('claude 2.1: the recorded signed-out stream is detected and is not a real turn', () => {
  const p = fixture('signed-out-claude.jsonl');
  assert.equal(streamShowsSignedOut(p, 'claude', 1), true);
  assert.equal(streamShowsRealTurn(p, 'claude'), false);
});

test('codex 0.162: the recorded 401 turn.failed stream is detected', () => {
  const p = fixture('signed-out-codex.jsonl');
  assert.equal(streamShowsSignedOut(p, 'codex', 1), true);
  assert.equal(streamShowsRealTurn(p, 'codex'), false);
});

test('codex: a 401 inside a tool result, then a completed turn, is not a sign-out', () => {
  const p = stream([
    { type: 'item.completed', item: { type: 'command_execution', command: 'curl', aggregated_output: '401 Unauthorized' } },
    { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
  ].map((e) => JSON.stringify(e)).join('\n'));
  assert.equal(streamShowsSignedOut(p, 'codex', 0), false);
  assert.equal(streamShowsRealTurn(p, 'codex'), true);
});

test('gemini 0.63: signed out is exit 41 with nothing on stdout', () => {
  assert.match(readFileSync(fixture('signed-out-gemini.stderr.txt'), 'utf8'), /Auth method/);
  assert.equal(streamShowsSignedOut(stream(''), 'gemini', 41), true);
  assert.equal(streamShowsSignedOut(stream(''), 'gemini', 1), false);
  assert.equal(streamShowsRealTurn(stream(JSON.stringify({ type: 'message', role: 'assistant', content: 'hi' })), 'gemini'), true);
});

test('selftest calls each recorded sign-out login-missing, with the hint from the remedy', () => {
  for (const [harness, stdout, code, hint] of [
    ['claude', readFileSync(fixture('signed-out-claude.jsonl'), 'utf8'), 1, /claude auth login/],
    ['codex', readFileSync(fixture('signed-out-codex.jsonl'), 'utf8'), 1, /codex login/],
    ['gemini', '', 41, /`gemini`/],
  ] as const) {
    const s = spec(harness, harness);
    const c = classify(s, { code, stdout, stderr: '', timedOut: false }, observe(s, stdout));
    assert.equal(c.failure, 'login-missing', harness);
    assert.equal(c.signedOut, true, harness);
    assert.match(c.detail, hint, harness);
  }
});

// ── how to sign in ──
test('every built-in adapter describes a login crew knows', () => {
  const ship = { extraPath: '' } as unknown as Ship;
  for (const [harness, args] of [['claude', ['auth', 'login']], ['codex', ['login']], ['gemini', []]] as const) {
    const d = loginDescription(ship, spec(harness, harness), {});
    assert.equal(d.known, true, harness);
    assert.equal(d.interactive, true, harness);
    assert.match(d.command, new RegExp(`${harness}$`));
    assert.deepEqual(d.args, args);
    assert.ok(d.env.PATH, harness);
    assert.deepEqual(d.unsetEnv, adapterFor(harness).unsetEnv);
  }
});

test('a launcher-wrapped toolchain is best effort, and Vertex signs in with gcloud', () => {
  const ship = { extraPath: '' } as unknown as Ship;
  const wrapped = loginDescription(ship, spec('o', 'claude', { launcher: 'ori' }), {});
  assert.equal(wrapped.known, false);
  assert.match(wrapped.command, /ori$/);
  assert.deepEqual(wrapped.args, ['claude', 'auth', 'login']);
  const vertex = loginDescription(ship, spec('v', 'claude', { env: { CLAUDE_CODE_USE_VERTEX: '1' } }), {});
  assert.match(vertex.command, /gcloud$/);
  assert.deepEqual(vertex.args, ['auth', 'application-default', 'login']);
});

test('the description never echoes a secret from the toolchain env', () => {
  const d = loginDescription({ extraPath: '' } as unknown as Ship,
    spec('k', 'claude', { env: { ANTHROPIC_API_KEY: 'sk-secret', HTTPS_PROXY: 'http://p' } }), {});
  assert.equal(d.known, false);
  assert.equal(JSON.stringify(d).includes('sk-secret'), false);
  assert.equal(d.env.HTTPS_PROXY, 'http://p');
});

test('every adapter and auth mode says whether a client can host it and who opens the browser', () => {
  const ship = { extraPath: '' } as unknown as Ship;
  const cases: Array<[string, string, Partial<ToolchainSpec>, boolean, boolean]> = [
    // name, harness, spec, hostable, opensBrowser
    ['claude subscription', 'claude', { auth: 'subscription' }, true, true],
    ['claude default login', 'claude', {}, true, true],
    ['claude vertex', 'claude', { env: { CLAUDE_CODE_USE_VERTEX: '1' } }, true, true],
    ['claude api key', 'claude', { env: { ANTHROPIC_API_KEY: 'k' } }, false, false],
    ['claude workspace', 'claude', { auth: 'workspace' }, false, false],
    ['codex login', 'codex', {}, true, true],
    ['codex api key', 'codex', { env: { OPENAI_API_KEY: 'k' } }, false, false],
    ['gemini login', 'gemini', {}, false, true],
    ['gemini api key', 'gemini', { env: { GEMINI_API_KEY: 'k' } }, false, false],
  ];
  for (const [name, harness, over, hostable, opensBrowser] of cases) {
    const d = loginDescription(ship, spec(harness, harness, over), {});
    assert.equal(d.hostable, hostable, `${name}: hostable`);
    assert.equal(d.opensBrowser, opensBrowser, `${name}: opensBrowser`);
  }
});

// ── the item, the seats, and skipping them ──
const ship = (): Ship => ({
  agent: { bin: 'claude', model: 'm', maxThinkingTokens: 0 }, extraPath: '', toolchains: [spec('codex', 'codex')],
} as unknown as Ship);
const route = {
  route: 'w/issues', hooks: {}, dir: '/tmp/w', repos: { api: '/tmp/w-api' }, repoOverrides: { api: { toolchain: 'codex' } },
  resolved: { seats: { dev: 'd', design: 'x', qa: 'q' }, repoNames: { 'repo-api': 'api' } },
} as unknown as Route;
const freshState = (): State => new State(mkdtempSync(join(tmpdir(), 'crew-4040-state-')));
const emit = { warn: () => {}, emit: () => {} } as never;
const noPersona = async () => undefined;

test('the item names every seat on the toolchain, and no seat on another one', async () => {
  const state = freshState();
  await raiseSignOut({ state, emit, ship: ship(), route }, 'claude', 'sign in', 'dev', { personaOf: noPersona });
  const [item] = openShipAttention(state);
  assert.equal(item!.kind, 'toolchain_signed_out');
  assert.equal(item!.key, 'toolchain_signed_out:claude');
  assert.equal(item!.remedy.action, 'vendor_login');
  assert.equal(item!.remedy.toolchain, 'claude');
  assert.deepEqual(item!.blocks, { scope: 'seat', seats: [
    { route: 'w/issues', role: 'dev' }, { route: 'w/issues', role: 'design' }, { route: 'w/issues', role: 'qa' },
  ] });
  assert.match(item!.message, /dev, design, qa/);
});

const ticket = (id: string, repo_id?: string) => ({
  id, issue_id: id, status: 'accepted', assignee_id: null, repo_id, needs_design: false, updated_at: 'u', created_at: 'c',
});
const input = (extra: Partial<SelectionInput>): SelectionInput => ({
  tickets: [ticket('ISSUE-1')], comments: [], watermark: '1970-01-01', blocked: new Set(), holds: new Set(),
  seats: { dev: 'd' }, ...extra,
} as unknown as SelectionInput);

test('seats on the signed-out toolchain are skipped with the item as the reason; others keep working', async () => {
  const state = freshState();
  assert.equal(await signOutStops(state, ship(), route, noPersona), undefined);
  await raiseSignOut({ state, emit, ship: ship(), route }, 'claude', 'sign in', 'dev', { personaOf: noPersona });
  const seatStop = ticketSeatStop(route, (await signOutStops(state, ship(), route, noPersona))!);

  const stopped = selectRole(input({ seatStop }));
  assert.equal(stopped.pending.includes('dev'), false);
  assert.match(stopped.reasons.dev!, /claude is signed out/);

  // The repository overridden to codex is still served.
  const mixed = input({ tickets: [ticket('ISSUE-1'), ticket('ISSUE-2', 'repo-api')] as never, seatStop });
  assert.deepEqual(selectRole(mixed).pending.includes('dev'), true);
  assert.deepEqual(rankedCandidates('dev', mixed).map((t) => t.id), ['ISSUE-2']);
});

// ── clearing ──
test('a passing selftest clears the item; a signed-out one raises it', async () => {
  const state = freshState();
  const base = { harness: 'claude', model: 'm', detail: '', ms: 0, ranAt: new Date().toISOString() };
  applySelftestResults(state, ship(), [{ ...base, toolchain: 'claude', ok: false, failure: 'login-missing', signedOut: true }]);
  assert.deepEqual(openShipAttention(state).map((i) => i.key), ['toolchain_signed_out:claude']);
  applySelftestResults(state, ship(), [{ ...base, toolchain: 'claude', ok: false, failure: 'timeout' }]);
  assert.equal(openShipAttention(state).length, 1);
  applySelftestResults(state, ship(), [{ ...base, toolchain: 'claude', ok: true }]);
  assert.equal(openShipAttention(state).length, 0);
});

test('the cycle rechecks an open item after the pause, and clears it once signed in', async () => {
  const state = freshState();
  const t0 = Date.parse('2026-01-01T00:00:00Z');
  state.shipAttention().persist([signedOutItem('claude', 'sign in', new Date(t0).toISOString())]);
  let calls = 0;
  let ok = false;
  const run = (now: number) => recheckSignedOut({ state, emit, ship: ship(), route }, {
    now: () => now, selftest: async () => { calls++; return ok; },
  });
  await run(t0 + 60_000);
  assert.equal(calls, 0);
  await run(t0 + 16 * 60_000);
  assert.equal(calls, 1);
  await run(t0 + 17 * 60_000);
  assert.equal(calls, 1, 'a failed recheck waits again');
  ok = true;
  await run(t0 + 32 * 60_000);
  assert.equal(openShipAttention(state).length, 0);
});

test('an item stored by an older crew is read under the new kind', () => {
  const old = { kind: 'signed_out', key: 'signed_out:claude', since: 's', message: 'toolchain claude is signed out', remedy: { action: 'vendor_login' as const, toolchain: 'claude' } };
  const read = normalizeItem(old as never);
  assert.equal(read.kind, 'toolchain_signed_out');
  assert.equal(read.key, 'toolchain_signed_out:claude');
});

// ── a whole run ──
test('a run of each harness that ends signed out is reported failed and raises the item', async () => {
  for (const [harness, recorded, code] of [
    ['claude', 'signed-out-claude.jsonl', 1], ['claude', 'signed-out-claude.jsonl', 0],
    ['codex', 'signed-out-codex.jsonl', 1], ['gemini', undefined, 41],
  ] as const) {
    const state = freshState();
    const dir = mkdtempSync(join(tmpdir(), 'crew-4040-run-'));
    mkdirSync(join(dir, 'personas'), { recursive: true });
    writeFileSync(join(dir, 'personas', 'common.md'), 'P\n');
    writeFileSync(join(dir, 'personas', 'lane-dev.md'), 'B\n');
    const fake = join(dir, 'fake.mjs');
    writeFileSync(fake, `import { readFileSync } from 'node:fs';
${recorded ? `process.stdout.write(readFileSync(${JSON.stringify(fixture(recorded))}));` : ''}
process.stdin.resume(); process.stdin.on('end', () => process.exit(${code}));
`);
    const s = { ...ship(), toolchain: 'tc', toolchains: [spec('tc', harness)] } as Ship;
    const r = { ...route, dir, promptsDir: dir, repoOverrides: {} } as Route;
    const plan = planAgentRun({ role: 'dev', route: r, ship: s, stateDir: state.dir, roster: 'R', environment: 'E', cycle: 'c1' });
    plan.bin = process.execPath;
    plan.args = [fake];
    plan.cwd = dir;
    const lines: string[] = [];
    const out = new Emitter({ route: 'w', cycleId: 'c1', console: (l) => lines.push(l) });
    out.enter('agent', 'dev');
    const run = await spawnAgent(plan, out);
    assert.ok(lines.some((l) => l.includes('failed: toolchain signed out')), `${harness} ${code}: ${lines.join('')}`);
    const signedOut = await settleCliSignOut({ state, emit: out, route: r, ship: s }, plan, {} as never, 'dev', null, run.code);
    assert.equal(signedOut, true, harness);
    assert.deepEqual(openShipAttention(state).map((i) => i.key), ['toolchain_signed_out:tc']);
    assert.match(openShipAttention(state)[0]!.message, /dev/);
  }
});
