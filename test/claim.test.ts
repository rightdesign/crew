import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StaleWriteError } from '@tablation/client';
import { resolveTopCandidate, type ClaimableTracker } from '../src/claim.ts';
import type { Ticket } from '../src/tracker.ts';

const T = (o: Partial<Ticket> & { id: string; issue_id: string; status: string }): Ticket =>
  ({ updated_at: '2026-08-25T00:00:00.000Z', ...o }) as Ticket;

/**
 * A tiny in-memory ticket store, CAS-checked the way the real API does.
 *
 * `rows` is cloned from the fixtures passed in, deliberately NOT the same
 * objects a test hands to `resolveTopCandidate` — a candidate list is a
 * point-in-time read, and a test simulating "another ship wrote first" needs
 * to move the store out from under it without also mutating the read the
 * candidate list already made.
 */
function fakeTracker(fixtures: Ticket[]) {
  const calls: Array<{ id: string; patch: Record<string, unknown>; expectedUpdatedAt?: string }> = [];
  const rows = fixtures.map((t) => ({ ...t }));
  let writeCounter = 0;
  const tracker: ClaimableTracker = {
    async updateTicket(id, patch, expectedUpdatedAt) {
      calls.push({ id, patch, expectedUpdatedAt });
      const row = rows.find((r) => r.id === id);
      if (!row) throw new Error('no such ticket');
      if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== row.updated_at) {
        throw new StaleWriteError({ conflict: true });
      }
      Object.assign(row, patch);
      row.updated_at = new Date(Date.parse(row.updated_at) + (++writeCounter)).toISOString();
      return { ...row };
    },
  };
  return { tracker, calls, rows };
}

test('the top accepted candidate is claimed with a conditional write', async () => {
  const a = T({ id: 'a', issue_id: 'ISSUE-1', status: 'accepted' });
  const { tracker, calls } = fakeTracker([a]);
  const result = await resolveTopCandidate(tracker, [a], 'dev-1', 'accepted', 'in_progress');
  assert.equal(result.claimed, true);
  assert.deepEqual(result.contended, []);
  assert.equal(result.ticket?.status, 'in_progress');
  assert.equal(result.ticket?.assignee_id, 'dev-1');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.expectedUpdatedAt, a.updated_at);
});

test('a resumption ticket (already in_progress) is handed back with no write attempted', async () => {
  const a = T({ id: 'a', issue_id: 'ISSUE-1', status: 'in_progress', assignee_id: 'dev-1' });
  const { tracker, calls } = fakeTracker([a]);
  const result = await resolveTopCandidate(tracker, [a], 'dev-1', 'accepted', 'in_progress');
  assert.equal(result.claimed, false);
  assert.equal(result.ticket?.id, 'a');
  assert.equal(calls.length, 0);
});

test('a contended top candidate is skipped in favour of the next one', async () => {
  const a = T({ id: 'a', issue_id: 'ISSUE-1', status: 'accepted' });
  const b = T({ id: 'b', issue_id: 'ISSUE-2', status: 'accepted' });
  const { tracker } = fakeTracker([a, b]);
  // Another ship claims `a` between this ship reading it and writing it —
  // simulated by writing to the store's row directly, out from under the
  // stale `a` this test still holds.
  await tracker.updateTicket('a', { status: 'in_progress', assignee_id: 'someone-else' });
  const result = await resolveTopCandidate(tracker, [a, b], 'dev-1', 'accepted', 'in_progress');
  assert.deepEqual(result.contended, ['ISSUE-1']);
  assert.equal(result.claimed, true);
  assert.equal(result.ticket?.id, 'b');
});

test('every accepted candidate contended — this role has nothing this cycle', async () => {
  const a = T({ id: 'a', issue_id: 'ISSUE-1', status: 'accepted' });
  const { tracker } = fakeTracker([a]);
  await tracker.updateTicket('a', { status: 'in_progress', assignee_id: 'someone-else' });
  const result = await resolveTopCandidate(tracker, [a], 'dev-1', 'accepted', 'in_progress');
  assert.equal(result.ticket, null);
  assert.equal(result.claimed, false);
  assert.deepEqual(result.contended, ['ISSUE-1']);
});

test('an unservable candidate is skipped without a write, in favour of the next one', async () => {
  const a = T({ id: 'a', issue_id: 'ISSUE-1', status: 'accepted', repo_id: 'no-checkout-repo' } as never);
  const b = T({ id: 'b', issue_id: 'ISSUE-2', status: 'accepted' });
  const { tracker, calls } = fakeTracker([a, b]);
  const result = await resolveTopCandidate(
    tracker, [a, b], 'dev-1', 'accepted', 'in_progress',
    (t) => (t as unknown as { repo_id?: string }).repo_id !== 'no-checkout-repo',
  );
  assert.deepEqual(result.unservable, ['ISSUE-1']);
  assert.deepEqual(result.contended, []);
  assert.equal(result.claimed, true);
  assert.equal(result.ticket?.id, 'b');
  assert.equal(calls.length, 1);
});

test('an unservable resumption ticket is walked past, not handed back for the session to discover', async () => {
  const a = T({
    id: 'a', issue_id: 'ISSUE-1', status: 'in_progress', assignee_id: 'dev-1',
    repo_id: 'no-checkout-repo',
  } as never);
  const { tracker, calls } = fakeTracker([a]);
  const result = await resolveTopCandidate(
    tracker, [a], 'dev-1', 'accepted', 'in_progress',
    (t) => (t as unknown as { repo_id?: string }).repo_id !== 'no-checkout-repo',
  );
  assert.deepEqual(result.unservable, ['ISSUE-1']);
  assert.equal(result.ticket, null);
  assert.equal(result.claimed, false);
  assert.equal(calls.length, 0);
});

test('every candidate unservable — this role has nothing this cycle, and nothing is claimed', async () => {
  const a = T({ id: 'a', issue_id: 'ISSUE-1', status: 'accepted', repo_id: 'x' } as never);
  const { tracker, calls } = fakeTracker([a]);
  const result = await resolveTopCandidate(tracker, [a], 'dev-1', 'accepted', 'in_progress', () => false);
  assert.equal(result.ticket, null);
  assert.deepEqual(result.unservable, ['ISSUE-1']);
  assert.equal(calls.length, 0);
});

test('an unrelated error is not swallowed as a contended claim', async () => {
  const a = T({ id: 'a', issue_id: 'ISSUE-1', status: 'accepted' });
  const tracker: ClaimableTracker = {
    updateTicket: async () => { throw new Error('network blip'); },
  };
  await assert.rejects(
    resolveTopCandidate(tracker, [a], 'dev-1', 'accepted', 'in_progress'),
    /network blip/,
  );
});

test('a resumption candidate whose ticket lock is held is walked past and counted as contended (CREW-2821)', async () => {
  const a = T({ id: 'a', issue_id: 'ISSUE-1', status: 'in_progress' });
  const b = T({ id: 'b', issue_id: 'ISSUE-2', status: 'in_progress' });
  const { tracker, calls } = fakeTracker([a, b]);
  const taken: string[] = [];
  const r = await resolveTopCandidate(tracker, [a, b], 'seat', 'accepted', 'in_progress', undefined, undefined, (t) => {
    if (t.id === 'a') return null;
    taken.push(t.id);
    return () => { taken.pop(); };
  });
  assert.equal(r.ticket?.id, 'b');
  assert.deepEqual(r.contended, ['ISSUE-1']);
  assert.equal(calls.length, 0, 'a resumption still writes nothing');
  assert.deepEqual(taken, ['b']);
  r.releaseTicket?.();
  assert.deepEqual(taken, []);
});

test('a claim lost to another run releases that candidate\'s ticket lock and moves on (CREW-2821)', async () => {
  const a = T({ id: 'a', issue_id: 'ISSUE-1', status: 'accepted' });
  const b = T({ id: 'b', issue_id: 'ISSUE-2', status: 'accepted' });
  const { tracker, rows } = fakeTracker([a, b]);
  // Another run of the same role claimed `a` first: the store has moved on.
  rows.find((r) => r.id === 'a')!.updated_at = '2026-08-26T00:00:00.000Z';
  const held = new Set<string>();
  const r = await resolveTopCandidate(tracker, [a, b], 'seat', 'accepted', 'in_progress', undefined, undefined, (t) => {
    held.add(t.id);
    return () => { held.delete(t.id); };
  });
  assert.equal(r.ticket?.id, 'b');
  assert.equal(r.claimed, true);
  assert.deepEqual(r.contended, ['ISSUE-1']);
  assert.deepEqual([...held], ['b'], 'only the winner stays locked');
});

test('ISSUE-4155: claimStillHeld lets an answered park start, while it is still parked', async () => {
  const { claimStillHeld } = await import('../src/claim.ts');
  const affinity = { column: 'held_by_ship_id', shipId: 'me' } as unknown as Parameters<typeof claimStillHeld>[3];
  const t = T({ id: 'a', issue_id: 'ISSUE-1', status: 'needs_info', held_by_ship_id: 'me' });
  const reread = (now: typeof t) => ({ ticket: async () => now }) as unknown as Parameters<typeof claimStillHeld>[0];
  assert.equal(await claimStillHeld(reread(t), t, 'in_progress', affinity, 'needs_info'), null);
  assert.match((await claimStillHeld(reread(T({ ...t, status: 'verified' })), t, 'in_progress', affinity, 'needs_info'))!, /verified/);
});

test('CREW-3037: claimStillHeld refuses a ticket another ship now holds, and one that left the building status', async () => {
  const { claimStillHeld } = await import('../src/claim.ts');
  const affinity = { column: 'held_by_ship_id', shipId: 'me' };
  const t = T({ id: 'a', issue_id: 'ISSUE-1', status: 'in_progress' });
  const reread = (row: Ticket): ClaimableTracker => ({ updateTicket: async () => row, ticket: async () => row });
  assert.equal(await claimStillHeld(reread(T({ id: 'a', issue_id: 'ISSUE-1', status: 'in_progress', held_by_ship_id: 'me' })), t, 'in_progress', affinity), null);
  assert.match((await claimStillHeld(reread(T({ id: 'a', issue_id: 'ISSUE-1', status: 'in_progress', held_by_ship_id: 'other' })), t, 'in_progress', affinity))!, /held by another ship/);
  assert.match((await claimStillHeld(reread(T({ id: 'a', issue_id: 'ISSUE-1', status: 'verified', held_by_ship_id: 'me' })), t, 'in_progress', affinity))!, /verified/);
});

test('CREW-4216: a claim write that throws releases the ticket lock it took', async () => {
  const a = T({ id: 'a', issue_id: 'ISSUE-1', status: 'accepted' });
  const tracker: ClaimableTracker = { async updateTicket() { throw new Error('PATCH -> 502'); } };
  let released = 0;
  await assert.rejects(
    resolveTopCandidate(tracker, [a], 'dev-1', 'accepted', 'in_progress', undefined, undefined, () => () => { released++; }),
    /502/,
  );
  assert.equal(released, 1);
});
