// CREW-4859: the cycle syncs personas and skills only when crew's files changed, and never writes older text back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { State } from '../src/state.ts';
import { Emitter, eventFileFor } from '../src/events.ts';
import type { Route, Ship } from '../src/config.ts';
import { autoSyncEnabled, promptFilesSignature, repairAgentRows } from '../src/agents-auto-sync.ts';

function rig(role: string | undefined, version: string) {
  const dir = mkdtempSync(join(tmpdir(), 'crew-autosync-'));
  const prompts = join(dir, 'prompts');
  mkdirSync(join(prompts, 'personas'), { recursive: true });
  mkdirSync(join(prompts, 'skills'), { recursive: true });
  writeFileSync(join(prompts, 'skills', 'a.md'), '---\nname: A Skill\ndescription: d\n---\nbody one\n');
  const route = {
    route: 'ws/proj', promptsDir: prompts,
    // An unreachable tracker: any request this makes would fail the test by raising an item.
    baseUrl: 'http://127.0.0.1:9', apiKey: 'k', resolved: { workspaceId: 'w', role },
  } as unknown as Route;
  const ship = { stateDir: dir, userAgent: `Mozilla/5.0 CrewAgent/${version}`, name: 's' } as unknown as Ship;
  const state = new State(dir);
  const emit = new Emitter({ file: eventFileFor(dir), route: route.route } as never);
  return { dir, route, ship, state, emit, prompts, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('the signature follows the skill files', () => {
  const r = rig('WORKSPACE_ADMIN', '1.0.0');
  const a = promptFilesSignature(r.route);
  assert.equal(promptFilesSignature(r.route), a);
  writeFileSync(join(r.prompts, 'skills', 'a.md'), '---\nname: A Skill\ndescription: d\n---\nbody two\n');
  assert.notEqual(promptFilesSignature(r.route), a);
  r.cleanup();
});

test('the route setting beats the ship setting; both default on', () => {
  const r = rig('WORKSPACE_ADMIN', '1.0.0');
  assert.equal(autoSyncEnabled(r.route, {}), true);
  assert.equal(autoSyncEnabled(r.route, { autoSyncAgents: false }), false);
  assert.equal(autoSyncEnabled({ ...r.route, autoSyncAgents: true }, { autoSyncAgents: false }), true);
  r.cleanup();
});

test('a member key is skipped quietly and remembered', async () => {
  const r = rig('MEMBER', '1.0.0');
  await repairAgentRows(r);
  assert.equal(r.state.agentSync().previous()['ws/proj']?.version, '1.0.0');
  assert.deepEqual(r.state.repairFailures().previous(), {});
  r.cleanup();
});

test('files already seen cost nothing, and an older crew never writes', async () => {
  const r = rig('WORKSPACE_ADMIN', '1.0.0');
  r.state.agentSync().persist({ 'ws/proj': { signature: promptFilesSignature(r.route), version: '1.0.0' } });
  await repairAgentRows(r);
  assert.deepEqual(r.state.repairFailures().previous(), {});
  // Files changed, but a newer crew already checked this route: nothing is attempted.
  r.state.agentSync().persist({ 'ws/proj': { signature: 'other', version: '2.0.0' } });
  await repairAgentRows(r);
  assert.deepEqual(r.state.repairFailures().previous(), {});
  assert.equal(r.state.agentSync().previous()['ws/proj']?.signature, 'other');
  r.cleanup();
});

test('a disabled route does nothing', async () => {
  const r = rig('WORKSPACE_ADMIN', '1.0.0');
  await repairAgentRows({ ...r, route: { ...r.route, autoSyncAgents: false } });
  assert.deepEqual(r.state.agentSync().previous(), {});
  r.cleanup();
});
