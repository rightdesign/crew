// CREW-4504: light status, event lines and run metadata name a ticket by its tag, with no tracker read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lookupTicketTag, rememberTicketTags, runTicketTag } from '../src/ticket-tags.ts';
import { Emitter, eventFileFor } from '../src/events.ts';
import { spawnAgent, type AgentPlan } from '../src/agent.ts';
import { Tracker } from '../src/tracker.ts';
import { resolveRunTags } from '../src/run-tags.ts';
import type { Route, Ship } from '../src/config.ts';
import { CREW, CREW_ENV } from './helpers/crew-bin.ts';

const tmp = () => mkdtempSync(join(tmpdir(), 'crew-ticket-tags-'));
const row = (number: number, tag: string | null) => ({ issue_id: `ISSUE-${number}`, issue_tag: tag });
const lines = (file: string) => readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);

test('remembered tags are looked up per route, by issue id or by the tag itself', () => {
  const dir = tmp();
  rememberTicketTags(dir, 'a-proj', [row(157, 'TABL-157'), row(8, null)]);
  rememberTicketTags(dir, 'b-proj', [row(157, 'FINC-157')]);
  assert.equal(lookupTicketTag(dir, 'a-proj', 'ISSUE-157'), 'TABL-157');
  assert.equal(lookupTicketTag(dir, 'b-proj', 'ISSUE-157'), 'FINC-157');
  assert.equal(lookupTicketTag(dir, 'a-proj', 'TABL-157'), 'TABL-157');
  assert.equal(lookupTicketTag(dir, 'a-proj', 'ISSUE-8'), undefined);
  assert.equal(lookupTicketTag(dir, 'a-proj', 'FINC-157'), undefined);
  assert.equal(lookupTicketTag(dir, 'c-proj', 'ISSUE-157'), undefined);
});

test('a later read replaces a changed tag and drops a removed one, keeping the others', () => {
  const dir = tmp();
  rememberTicketTags(dir, 'r', [row(1, 'TABL-1'), row(2, 'TABL-2'), row(3, 'TABL-3')]);
  rememberTicketTags(dir, 'r', [row(1, 'CREW-1'), row(2, null)]);
  assert.deepEqual(['ISSUE-1', 'ISSUE-2', 'ISSUE-3'].map((k) => lookupTicketTag(dir, 'r', k)), ['CREW-1', undefined, 'TABL-3']);
});

test('a run\'s tag follows the ticket it names, and is left out for an unknown one', () => {
  const dir = tmp();
  rememberTicketTags(dir, 'r', [row(9, 'CREW-9')]);
  const started = { ticket: 'ISSUE-7', ticketTag: 'CREW-7' };
  assert.equal(runTicketTag(dir, 'r', 'ISSUE-7', started), 'CREW-7');
  assert.equal(runTicketTag(dir, 'r', 'CREW-7', started), 'CREW-7');
  assert.equal(runTicketTag(dir, 'r', 'ISSUE-9', started), 'CREW-9');
  assert.equal(runTicketTag(dir, 'r', 'ISSUE-10', started), undefined);
  assert.equal(runTicketTag(dir, 'r', null, started), undefined);
});

test('reading tickets from the tracker records their tags for the route', async () => {
  const dir = tmp();
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const one = { id: 'r2', issue_id: 'ISSUE-2', issue_tag: 'CREW-2' };
    const body = url.pathname.endsWith('/records/r2') ? one : [{ id: 'r1', issue_id: 'ISSUE-1', issue_tag: 'TABL-1' }];
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  try {
    // Only what the constructor and these two reads use.
    const route = { route: 'ws/proj', baseUrl: 'https://example.test', resolved: { models: { issues: 'i', comments: 'c', crew: 'w' } } } as unknown as Route;
    const tracker = new Tracker(route, { userAgent: 'ua', stateDir: dir } as Ship, { apiKey: 'k' });
    await tracker.ticketsByKeys(['ISSUE-1']);
    await tracker.ticket('r2');
  } finally { globalThis.fetch = original; }
  assert.equal(lookupTicketTag(dir, 'ws-proj', 'ISSUE-1'), 'TABL-1');
  assert.equal(lookupTicketTag(dir, 'ws-proj', 'ISSUE-2'), 'CREW-2');
});

test('an event about a tagged ticket carries ticketTag beside ticket', () => {
  const dir = tmp();
  rememberTicketTags(dir, 'ws-proj', [row(1, 'TABL-1')]);
  const emit = new Emitter({ route: 'other', eventFile: eventFileFor(dir), console: () => {} }).forRoute('ws/proj');
  emit.emit('needs a person', { ticket: 'ISSUE-1' });
  emit.emit('untagged', { ticket: 'ISSUE-2' });
  emit.emit('no ticket');
  const [tagged, untagged, none] = lines(eventFileFor(dir));
  assert.deepEqual([tagged!.ticket, tagged!.ticketTag], ['ISSUE-1', 'TABL-1']);
  assert.ok(!('ticketTag' in untagged!) && !('ticketTag' in none!));
});

/** A run whose agent names `claimed` and then claims it. */
async function claimingRun(claimed: string) {
  const dir = tmp();
  mkdirSync(join(dir, 'streams'));
  rememberTicketTags(dir, 'proj', [row(9, 'CREW-9')]);
  const agent = join(dir, 'agent.mjs');
  const turns = [
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Looking.' }] } },
    { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'text', text: `Claiming ${claimed}.` },
      { type: 'tool_use', id: 't1', name: 'mcp__tablation__records_controller_update', input: { recordId: 'x', body: { status: 'in_progress' } } },
    ] } },
    { type: 'result', subtype: 'success', session_id: 's', num_turns: 2 },
  ];
  writeFileSync(agent, `process.stdin.resume(); process.stdin.on('end', () => process.stdout.write(${JSON.stringify(`${turns.map((t) => JSON.stringify(t)).join('\n')}\n`)}));\n`);
  const plan: AgentPlan = {
    role: 'dev', route: 'proj', cwd: dir, bin: process.execPath, args: [agent],
    prompt: 'p', promptBytes: 1, unsetEnv: [], setEnv: {}, digestAttached: false, model: 'm',
    streamPath: join(dir, 'streams', 'proj-dev-c1.jsonl'), eventsPath: join(dir, 'streams', 'proj-dev-c1.events.jsonl'),
    ticket: 'ISSUE-7', ticketTag: 'CREW-7', ticketRecordId: 'row-7', promptSha: 'sha',
  };
  const emit = new Emitter({ route: 'proj', cycleId: 'c1', eventFile: eventFileFor(dir), console: () => {} });
  assert.equal((await spawnAgent(plan, emit)).code, 0);
  return {
    events: lines(plan.eventsPath),
    meta: JSON.parse(readFileSync(`${plan.streamPath}.meta.json`, 'utf8')) as Record<string, unknown>,
  };
}

test('run events and metadata carry the tag, following a claim of another ticket', async () => {
  const { events, meta } = await claimingRun('ISSUE-9');
  assert.deepEqual([events[0]!.ticket, events[0]!.ticketTag], ['ISSUE-7', 'CREW-7']);
  const last = events.at(-1)!;
  assert.deepEqual([last.ticket, last.ticketTag], ['ISSUE-9', 'CREW-9']);
  assert.deepEqual([meta.ticket, meta.ticketTag], ['ISSUE-9', 'CREW-9']);
});

test('after a claim of a ticket with no known tag, the old tag is not carried over', async () => {
  const { events, meta } = await claimingRun('ISSUE-10');
  const last = events.at(-1)!;
  assert.equal(last.ticket, 'ISSUE-10');
  assert.ok(!('ticketTag' in last));
  assert.equal(meta.ticket, 'ISSUE-10');
  assert.ok(!('ticketTag' in meta));
});

test('run tags fall back to what is recorded locally when no tracker is read', async () => {
  const tagOf = await resolveRunTags(
    [{ route: 'r', ticket: 'ISSUE-1', ticketTag: 'TABL-1' }],
    () => undefined,
    (_route, key) => (key === 'ISSUE-2' ? 'TABL-2' : undefined),
  );
  assert.deepEqual(['ISSUE-1', 'ISSUE-2', 'ISSUE-3'].map((k) => tagOf('r', k)), ['TABL-1', 'TABL-2', 'ISSUE-3']);
});

test('crew status --json --no-tracker names live and finished runs by tag', async (t) => {
  const home = tmp();
  const state = join(home, 'state');
  const streams = join(state, 'streams');
  mkdirSync(streams, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: home });
  writeFileSync(join(home, '.env'), 'KEY=k\n');
  const cfg = join(home, 'crew.yaml');
  writeFileSync(cfg, `ship:
  name: Test Ship
  agent: { bin: /bin/echo }
  stateDir: state
  logFile: ${join(home, 'crew.log')}
routes:
  - route: test/proj
    enabled: true
    dir: ${home}
    baseUrl: http://127.0.0.1:1
    apiKeyFile: ${join(home, '.env')}
    apiKeyVar: KEY
    resolved:
      workspaceId: ws-1
      projectId: p-1
      models: { issues: i, comments: c, crew: w }
      seats: { dev: d, design: g, qa: q }
      operator: o
`);
  const agent = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  t.after(() => { agent.kill(); });
  const live = join(streams, 'test-proj-dev-c1.jsonl');
  writeFileSync(live, '');
  writeFileSync(`${live}.pid`, JSON.stringify({
    pid: agent.pid, ownerPid: process.pid, spawnedAt: new Date().toISOString(), role: 'dev', route: 'test-proj',
    ticket: 'ISSUE-7', ticketTag: 'CREW-7', ticketRecordId: 'row-7', model: 'm', toolchain: 'claude', harness: 'claude',
    provider: 'anthropic', eventsPath: `${live}.events`, promptSha: 'x',
  }));
  const finished = (role: string, extra: Record<string, unknown>) => {
    const stream = join(streams, `test-proj-${role}-c0.jsonl`);
    writeFileSync(stream, '');
    writeFileSync(`${stream}.meta.json`, JSON.stringify({ route: 'test-proj', role, exitCode: 0, ...extra }));
  };
  finished('qa', { ticket: 'ISSUE-8', ticketTag: 'CMAC-8' });
  // Metadata written before `ticketTag` existed: the tag recorded from an earlier tracker read still names it.
  finished('design', { ticket: 'ISSUE-9' });
  rememberTicketTags(state, 'test-proj', [row(9, 'TABL-9')]);

  const child = spawn(process.execPath, [CREW, 'status', '--json', '--no-tracker'], {
    env: { ...process.env, ...CREW_ENV, CREW_CONFIG: cfg, HOME: home },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
  child.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
  const [code] = (await once(child, 'close')) as [number | null];
  assert.equal(code, 0, stderr);
  const doc = JSON.parse(stdout) as { runs: Array<{ ticket: string }>; crew: { seats: Array<{ role: string; lastRun: { ticket: string } | null }> } };
  assert.deepEqual(doc.runs.map((r) => r.ticket), ['CREW-7']);
  const seats = doc.crew.seats;
  assert.equal(seats.find((s) => s.role === 'qa')!.lastRun!.ticket, 'CMAC-8');
  assert.equal(seats.find((s) => s.role === 'design')!.lastRun!.ticket, 'TABL-9');
});

