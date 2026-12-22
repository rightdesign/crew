import { pushAuthAttention } from '../src/push-auth.ts';
import { selfRepairItem } from '../src/self-repair.ts';
import { connectIncompleteItem } from '../src/connect-attention.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { REMEDY_ACTIONS, remedyHint, withHint, splitHint, stripCommandHint } from '../src/remedy.ts';
import { prFeedbackUnreadableItem } from '../src/pr-feedback.ts';
import { replyFailedItem, questionItem } from '../src/feedback-answer.ts';
import * as sa from '../src/ship-attention.ts';
import { signedOutItem } from '../src/signed-out.ts';
import { seatMissingItem } from '../src/seat-missing.ts';
import { seatForbiddenItem, seatCannotWriteItem } from '../src/seat-read-probe.ts';
import { sandboxMissingItem, sandboxFailedItem } from '../src/sandbox-image.ts';
import { periscopeTunnelRejectedItem } from '../src/periscope-relay.ts';
import { periscopeIdleItem } from '../src/periscope-idle.ts';
import { tunnelRejectedItem, relayControlUnsupportedItem } from '../src/tunnel.ts';
import { diskFullItem, diskPressureItem, sandboxLeakItem } from '../src/sandbox-hygiene.ts';
import { startFailureItem } from '../src/daemon-start-failure.ts';
import { outdatedItem } from '../src/crew-floor.ts';
import { mismatchItem, undeclaredItem, overrideItem, blockingStop } from '../src/tracker-interface-read.ts';
import { repoUnservableItem } from '../src/repo-refresh.ts';
import { stalledItem } from '../src/stalled.ts';
import { noopRunsItem } from '../src/noop-runs.ts';
import * as ff from '../src/failure-fault.ts';

const NOW = '2026-12-07T00:00:00.000Z';

/** One call of every builder, with inputs that carry command instructions where a real caller could. */
function allItems(): sa.ShipAttentionItem[] {
  const base = (action: 'stale' | 'diverged') => sa.baseAttention('app', action === 'stale'
    ? { action: 'stale', detail: 'tracked files are modified', behind: 2 }
    : { action: 'diverged', detail: 'main has diverged', ahead: 1, behind: 2 }, 'origin', 'main', NOW);
  const held: sa.ShipAttentionItem[] = [];
  const items = new Map<string, unknown>();
  sa.noteHeldWorktree({
    shipAttention: () => ({ previous: () => held, persist: (n: sa.ShipAttentionItem[]) => { held.splice(0, held.length, ...n); } }),
    pendingHeldWorktrees: () => ({ previous: () => Object.fromEntries(items), persist: (n: Record<string, unknown>) => { items.clear(); for (const [k, v] of Object.entries(n)) items.set(k, v); } }),
  } as never, { repo: 'app', path: '/w/app-1', ticket: 'CREW-1', status: 'closed', reason: 'uncommitted changes' }, Date.parse(NOW));
  sa.noteHeldWorktree({
    shipAttention: () => ({ previous: () => held, persist: (n: sa.ShipAttentionItem[]) => { held.splice(0, held.length, ...n); } }),
    pendingHeldWorktrees: () => ({ previous: () => Object.fromEntries(items), persist: () => {} }),
  } as never, { repo: 'app', path: '/w/app-1', ticket: 'CREW-1', status: 'closed', reason: 'uncommitted changes' }, Date.parse(NOW) + 3_600_000);
  const refused = base('diverged');
  const stale = base('stale');
  const disk = sa.diskAttention('app', 1, 2, NOW);
  return [
    ...held,
    (refused as { raise: sa.ShipAttentionItem }).raise,
    (stale as { raise: sa.ShipAttentionItem }).raise,
    (disk as { raise: sa.ShipAttentionItem }).raise,
    sa.staleRelease(0, 10 ** 9)!,
    sa.seatKeyUnreadableItem('w-p', 'dev', 'locked', NOW, 'w/p'),
    sa.repoContractRefusedItem('app', 'bad yaml', NOW),
    sa.repoContractNewerItem('app', { required: '9.9.9', running: '0.1.0', keys: ['x'] } as never, NOW),
    sa.repoPlatformUnreleasableItem('app', 'app: needs linux', NOW),
    sa.releaseLockMissingItem('w/p', 'app', 'forbidden', NOW),
    sa.releaseLockMissingItem('w/p', 'app', 'error', NOW),
    sa.agentLogRefusedItem('w/p', 'dev', 400, undefined, NOW),
    sa.listTruncatedItem('w/p', 'tickets', 100, NOW),
    sa.workspaceAllowanceItem('w/p', 'dev', NOW),
    sa.workspaceAuthItem('w/p', 'dev', 'dev: no seat key (run `crew agents sync`)', undefined, NOW),
    sa.roleParkedItem('w/p', 'dev', 3, 'cannot run claude: spawn claude ENOENT', 'claude', NOW),
    sa.trackerOutageItem('w/p', 'tracker unreachable for 5 minutes: ECONNRESET', NOW),
    sa.dockerDaemonItem(NOW),
    sa.dockerPathItem('`docker` is not on the scheduler PATH (/bin); install Docker, then run `crew install`', NOW),
    sa.hookMissingItem({ key: 'hook_missing:w/p/app/setup', message: 'm', hook: 'setup', route: 'w/p', repo: 'app', command: 'pnpm' }, NOW),
    sa.sandboxCacheItem('sandbox_cache:v:h/p', 'sandbox cache: h/p did not refresh', NOW),
    sa.releaseMergeFailedItem('w/p/app', 'app', 'w/p/app: could not merge x', NOW),
    sa.deployGuardedItem('w/p/app', 'app', 'w/p/app: the last deploy failed', NOW),
    sa.ciRunFailedItem('ci_run_failed:app:1', 'app: CI failed', { blocking: true, repo: 'app', version: '1' }, NOW),
    signedOutItem('claude', 'login', NOW),
    seatMissingItem('w-p', 'dev', NOW, 'w/p'),
    seatForbiddenItem(new Date(NOW)),
    seatCannotWriteItem('dev', 'claim refused', NOW),
    sandboxMissingItem('app', NOW),
    sandboxFailedItem('app', 't', 'repo', '/log', NOW),
    periscopeTunnelRejectedItem('CREW-1', 3, NOW),
    periscopeIdleItem('CREW-1', 'app', '1', 60_000, NOW),
    tunnelRejectedItem('ws', 3, NOW),
    relayControlUnsupportedItem('ws', NOW),
    diskFullItem('/', '97%', NOW),
    diskPressureItem('/', '90%', NOW),
    sandboxLeakItem(2, 1, NOW),
    startFailureItem({ reason: 'route has no resolved ids — run `crew connect`', count: 2, firstAt: NOW, lastAt: NOW }, { fix: 'Run `crew doctor` to see what each route needs' }),
    outdatedItem('0.1.0', '0.2.0', NOW),
    mismatchItem('w/p', blockingStop({ kind: 'declared', accepted: true, conforms: false, unmet: [] } as never, undefined)!, NOW),
    undeclaredItem('w/p', NOW),
    overrideItem('w/p', NOW),
    repoUnservableItem('w/p', 'ISSUE-1', 'app', NOW),
    stalledItem('ISSUE-1', 'CREW-1', 45, NOW),
    noopRunsItem('noop_runs:ISSUE-1', 'CREW-1: dev run ended; its last comment: run `crew sync`', NOW),
    ff.runFailedItem('w/p', 'dev', new Error('no seat key (run `crew agents sync`)'), { action: 'none' }, NOW),
    ff.releaseStoppedItem('w/p', 'app', 'a deploy failed; force it with `crew deploy`', undefined, NOW),
    ff.releaseSetupFailingItem('w/p', 'app', 2, 'setup failed — run `crew doctor`', NOW),
    ff.checkoutFailedItem('w/p', 'app', new Error('clone failed — run `crew doctor`'), NOW),
    ff.routeStoppedItem('w/p', new Error('route has no resolved ids — run `crew connect` to discover them'), undefined, NOW),
    connectIncompleteItem('w/p', { step: 'seat:qa', message: 'no Crew row', action: 'pick_seat', role: 'qa', blocks: 'seat' }, NOW),
    selfRepairItem('w/p', 'ship_key', 'the key could not be written', { action: 'reconnect', route: 'w/p' }),
    prFeedbackUnreadableItem('w/p', 'github.com', 'o/app', 'refused (401)', NOW),
    replyFailedItem('w/p', 'o/app', 'refused (403)', NOW),
    questionItem('w/p', 'o/app', 'CREW-1', 'https://github.com/o/app/pull/1#discussion_r2', false, 'item-1', NOW),
    (pushAuthAttention('app', { state: 'failed', detail: 'x', hint: 'h', cause: 'ssh_key_missing', host: 'example.com' }, NOW) as { raise: sa.ShipAttentionItem }).raise,
    ff.unplaceableItem('w/p', { noRepo: ['CREW-1'], unknownRepo: [], notServed: [] }, NOW)!,
  ];
}

const attentionKinds = (): string[] => {
  const src = readFileSync(new URL('../src/ship-attention.ts', import.meta.url), 'utf8');
  const union = /export type ShipAttentionKind = ([^;]+);/.exec(src)![1]!;
  return [...union.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!);
};

/** Every doctor problem kind written anywhere in `src/`, plus the ones named by a constant. */
const doctorKinds = (): string[] => {
  const dir = new URL('../src/', import.meta.url);
  const out = new Set<string>(['tunnel_rejected', 'relay_control_unsupported', 'operator_missing', 'operator_row_missing', 'operator_row_no_user', 'daemon_not_running', 'daemon_not_installed', 'daemon_unreadable', 'sandbox_cache_workspace_mismatch', 'sandbox_cache_unlabeled', 'preview_host', 'preview_host_unresolvable']);
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.ts'))) {
    const text = readFileSync(new URL(f, dir), 'utf8');
    for (const m of text.matchAll(/severity: '(?:blocker|attention|note)'(?: as const)?, kind(?:: '([a-z_]+)')?/g)) if (m[1]) out.add(m[1]);
  }
  return [...out];
};

test('every attention kind has a builder here, and every builder gives a remedy from the list', () => {
  const items = allItems();
  assert.deepEqual([...new Set(items.map((i) => i.kind))].sort(), attentionKinds().sort());
  for (const i of items) {
    assert.ok(i.remedy, `${i.kind} has no remedy`);
    assert.ok((REMEDY_ACTIONS as readonly string[]).includes(i.remedy.action), `${i.kind}: ${i.remedy.action}`);
  }
});

test('no builder puts a command instruction in its message', () => {
  for (const i of allItems()) {
    assert.doesNotMatch(i.message, /run `crew|npm install/i, i.kind);
    // `noop_runs` quotes the agent's own comment, which may name a command; nothing else does.
    if (i.kind !== 'noop_runs') assert.doesNotMatch(i.message, /`crew [^`]*`/, i.kind);
  }
});

test('a refused key is signed in again, a missing permission goes to an admin, other refusals offer nothing', () => {
  const refused = (status: number) => sa.agentLogRefusedItem('w/p', 'dev', status, undefined, NOW);
  assert.deepEqual(refused(401).remedy, { action: 'sign_in', route: 'w/p', role: 'dev' });
  assert.match(withHint(refused(401).message, refused(401).remedy), /`crew connect w\/p --sign-in`$/);
  assert.equal(refused(403).remedy.action, 'needs_admin');
  assert.ok(refused(403).remedy.detail);
  assert.equal(refused(400).remedy.action, 'none');
});

test('a release lock row crew could not create is repaired by reconnecting, unless the write is forbidden', () => {
  const item = sa.releaseLockMissingItem('w/p', 'app', 'error', NOW);
  assert.deepEqual(item.remedy, { action: 'reconnect', route: 'w/p', repo: 'app' });
  assert.match(withHint(item.message, item.remedy), /run `crew connect w\/p`$/);
  assert.equal(sa.releaseLockMissingItem('w/p', 'app', 'forbidden', NOW).remedy.action, 'needs_admin');
});

test('items that stop work say what they stop', () => {
  const stops = new Map(allItems().filter((i) => i.blocks).map((i) => [i.kind, i.blocks!.scope]));
  assert.equal(stops.get('seat_missing'), 'seat');
  assert.equal(stops.get('crew_outdated'), 'ship');
  assert.equal(stops.get('disk_full'), 'ship');
  assert.equal(stops.get('base_unsafe'), 'route');
  assert.equal(stops.get('release_lock_missing'), 'release');
  assert.equal(stops.has('base_stale'), false);
  assert.equal(stops.has('disk_pressure'), false);
});

test('the reference table lists every attention kind and doctor problem kind', () => {
  const doc = readFileSync(new URL('../docs/remedies.md', import.meta.url), 'utf8');
  for (const kind of [...attentionKinds(), ...doctorKinds()]) assert.match(doc, new RegExp(`^\\| \`${kind}\``, 'm'), kind);
});

test('the terminal hint comes from the remedy', () => {
  assert.match(remedyHint({ action: 'pick_seat', route: 'w/p', role: 'dev' }), /`crew connect w\/p`/);
  assert.match(remedyHint({ action: 'reconnect' }), /`crew connect`/);
  assert.match(remedyHint({ action: 'sign_in', route: 'w/p' }), /`crew connect w\/p --sign-in`/);
  assert.match(remedyHint({ action: 'install_scheduler' }), /`crew install`/);
  assert.match(remedyHint({ action: 'locate_tool', tool: 'pnpm' }), /`pnpm`.*ship\.extraPath/);
  assert.equal(remedyHint({ action: 'none' }), '');
  assert.equal(remedyHint({ action: 'none', detail: 'run `crew sync`' }), 'run `crew sync`');
  assert.equal(withHint('x is wrong', { action: 'none' }), 'x is wrong');
  assert.equal(withHint('x is wrong.', { action: 'install_scheduler' }), 'x is wrong — run `crew install`');
});

test('command instructions are split off foreign text', () => {
  assert.deepEqual(splitHint('no ids — run `crew connect` first'), { message: 'no ids', hint: 'run `crew connect` first' });
  assert.deepEqual(splitHint('lingering is off; run `sudo loginctl enable-linger x`'), { message: 'lingering is off', hint: 'run `sudo loginctl enable-linger x`' });
  assert.deepEqual(splitHint('no key (run `crew agents sync`)'), { message: 'no key', hint: 'run `crew agents sync`' });
  assert.deepEqual(splitHint('all good'), { message: 'all good' });
  assert.doesNotMatch(stripCommandHint('it said run `crew sync` and stopped'), /run `crew/);
});

test('an item stored before this version still reports a remedy', () => {
  const old = { kind: 'noop_runs', key: 'k', since: NOW, message: 'x — run `crew sync`' } as unknown as sa.ShipAttentionItem;
  const n = sa.normalizeItem(old);
  assert.equal(n.remedy.action, 'none');
  assert.equal(n.message, 'x');
});
