import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { spawnAgent, reattachRun, readRunSidecar, pidPathFor, type AgentPlan } from '../src/agent.ts';
import { Emitter } from '../src/events.ts';

// CREW-4646: the `.pid` sidecar says which ticket a run moved to, and keeps the starting one beside it.
const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-claude-stream-claim-moves.mjs');

function rig(claims: unknown[]) {
  const dir = mkdtempSync(join(tmpdir(), 'crew-claim-sidecar-'));
  mkdirSync(join(dir, 'streams'), { recursive: true });
  const plan: AgentPlan = {
    role: 'dev', route: 'proj', cwd: dir, bin: process.execPath, args: [FAKE],
    prompt: 'p', promptBytes: 1, unsetEnv: [], setEnv: { CLAIMS: JSON.stringify(claims) }, digestAttached: false,
    model: 'm', streamPath: join(dir, 'streams', 'proj-dev-c1.jsonl'), eventsPath: join(dir, 'streams', 'proj-dev-c1.events.jsonl'),
    ticket: 'ISSUE-7', ticketTag: 'TABL-7', ticketRecordId: 'row-7', promptSha: 'sha',
  };
  const emit = new Emitter({ route: 'proj', cycleId: 'c1', console: () => {} });
  emit.enter('agent', 'dev');
  return { plan, emit };
}

async function run(claims: unknown[]) {
  const r = rig(claims);
  await spawnAgent(r.plan, r.emit);
  return readRunSidecar(r.plan.streamPath)!;
}

test('a claim of another ticket lands in the pid sidecar, leaving the starting ticket as it was', async () => {
  const sc = await run([{ say: 'Claiming TABL-9.', recordId: 'row-9' }]);
  assert.deepEqual(sc.claimed, { ticket: 'TABL-9', ticketRecordId: 'row-9' });
  assert.deepEqual([sc.ticket, sc.ticketRecordId], ['ISSUE-7', 'row-7']);
});

test('a QA claim (status qa) of another ticket is followed too', async () => {
  const sc = await run([{ say: 'Verifying TABL-9.', recordId: 'row-9', status: 'qa' }]);
  assert.equal(sc.claimed?.ticketRecordId, 'row-9');
});

test('claiming the starting ticket again clears the claim', async () => {
  const sc = await run([{ say: 'Claiming TABL-9.', recordId: 'row-9' }, { say: 'Back on TABL-7.', recordId: 'row-7' }]);
  assert.equal(sc.claimed, undefined);
});

test('a status write on a table other than Issues is not a claim', async () => {
  const r = rig([{ say: 'Starting TABL-9.', recordId: 'epic-1', dataModelId: 'epics' }]);
  r.plan.agentLog = { baseUrl: 'http://127.0.0.1:1', workspaceId: 'ws', apiKey: 'k', userAgent: 'ua', tickets: { issuesModelId: 'issues' } } as AgentPlan['agentLog'];
  await spawnAgent(r.plan, r.emit);
  assert.equal(readRunSidecar(r.plan.streamPath)!.claimed, undefined);
});

test('a claim the dead daemon never recorded is written when the run is picked up again', async () => {
  const r = rig([{ say: 'Claiming TABL-9.', recordId: 'row-9' }]);
  const stream = spawnSync(process.execPath, [FAKE], { input: '', env: { ...process.env, ...r.plan.setEnv }, encoding: 'utf8' }).stdout;
  writeFileSync(r.plan.streamPath, stream);
  writeFileSync(pidPathFor(r.plan.streamPath), JSON.stringify({
    pid: 1, ownerPid: 1, spawnedAt: new Date().toISOString(), role: 'dev', route: 'proj', ticket: 'ISSUE-7', ticketTag: 'TABL-7',
    ticketRecordId: 'row-7', model: 'm', toolchain: 't', harness: 'claude', provider: 'anthropic', eventsPath: r.plan.eventsPath, promptSha: 'sha',
  }));
  await reattachRun(r.plan.streamPath, readRunSidecar(r.plan.streamPath)!, r.emit, { isAlive: () => false });
  assert.deepEqual(readRunSidecar(r.plan.streamPath)!.claimed, { ticket: 'TABL-9', ticketRecordId: 'row-9' });
});
