import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Emitter, render, renderPlain, eventFileFor } from '../src/events.ts';

function rig() {
  const dir = mkdtempSync(join(tmpdir(), 'crew-ev-'));
  const lines: string[] = [];
  let t = Date.parse('2026-08-23T12:00:00.000Z');
  const e = new Emitter({
    route: 'synthesis',
    eventFile: eventFileFor(dir),
    logFile: join(dir, 'crew.log'),
    console: (l) => lines.push(l),
    now: () => new Date((t += 1000)),
    cycleId: 'C1',
  });
  return { dir, lines, e };
}

test('an event carries structure, and the log line is rendered from it', () => {
  const { e, lines } = rig();
  e.enter('select', 'dev');
  const ev = e.emit("'dev' wins this cycle", { data: { rank: 2020000299 } });
  assert.equal(ev.cycle, 'C1');
  assert.equal(ev.route, 'synthesis');
  assert.equal(ev.step, 'select');
  assert.equal(ev.role, 'dev');
  assert.deepEqual(ev.data, { rank: 2020000299 });
  assert.equal(lines[0], render(ev));
  assert.match(lines[0]!, /select\[dev\]:.*wins this cycle/);
});

test('events round-trip as JSONL — what a view tails', () => {
  const { dir, e } = rig();
  e.enter('sweep');
  e.emit('parked ISSUE-293', { ticket: 'ISSUE-293' });
  e.emit('swept 1 ticket(s)');
  const lines = readFileSync(eventFileFor(dir), 'utf8').trim().split(String.fromCharCode(10)).map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].ticket, 'ISSUE-293');
  assert.equal(lines[1].ticket, undefined);
});

test('the current step and role stick until changed', () => {
  const { e } = rig();
  e.enter('agent', 'qa');
  assert.equal(e.emit('a').role, 'qa');
  assert.equal(e.emit('b').step, 'agent');
  e.enter('release');
  const r = e.emit('c');
  assert.equal(r.step, 'release');
  assert.equal(r.role, undefined);   // a step with no role clears it
});

test('levels are carried and shown', () => {
  const { e, lines } = rig();
  e.warn('target not responding');
  e.error('deploy failed');
  assert.match(lines[0]!, /WARN: target not responding/);
  assert.match(lines[1]!, /ERROR: deploy failed/);
});

test('timed steps record duration and outcome', async () => {
  const { e, lines } = rig();
  const v = await e.timed('merge', 'merged 2 branch(es)', async () => 42);
  assert.equal(v, 42);
  assert.match(lines[0]!, /merge: merged 2 branch\(es\)/);
});

test('a failing step is emitted as an error and still throws', async () => {
  const { e, lines } = rig();
  await assert.rejects(() => e.timed('release', 'deploy', async () => { throw new Error('boom'); }));
  assert.match(lines[0]!, /ERROR: deploy — boom/);
});

test('an unwritable sink never takes the cycle down with it', () => {
  // The unwritable path is a regular file used as if it were a directory, so
  // both the mkdir and the append fail with ENOTDIR on every platform. It used
  // to be a path under /proc, which on Linux makes a recursive mkdirSync hang
  // forever rather than throw — the whole CI suite stalled on this one test.
  const dir = mkdtempSync(join(tmpdir(), 'crew-ev-'));
  const blocker = join(dir, 'not-a-directory');
  writeFileSync(blocker, '');
  const lines: string[] = [];
  const e = new Emitter({
    route: 'x',
    eventFile: join(blocker, 'definitely', 'not', 'writable', 'events.jsonl'),
    console: (l) => lines.push(l),
    cycleId: 'C1',
  });
  assert.doesNotThrow(() => e.emit('still running'));
  assert.equal(lines.length, 1);   // observability degraded, the run continues
});


test('forRoute labels events with a different route, sharing sinks and cycle', () => {
  // CREW-979: a fleet-wide run's top-level Emitter is stamped with just
  // routes[0]; a phase that knows which route it's actually about (release,
  // per-route poll) needs a view of it that carries the right label without
  // losing the shared event/log files or the cycle id events are grouped by.
  const { dir, e } = rig();
  const scoped = e.forRoute('other-route');
  const base = e.emit('base event');
  const other = scoped.emit('scoped event');
  assert.equal(base.route, 'synthesis');
  assert.equal(other.route, 'other-route');
  assert.equal(other.cycle, base.cycle, 'both emitters group into the same cycle');
  const lines = readFileSync(eventFileFor(dir), 'utf8').trim().split(String.fromCharCode(10)).map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].route, 'synthesis');
  assert.equal(lines[1].route, 'other-route');
});

test('a dry run writes to the terminal and not to the ship history', () => {
  // A dry run used to append to the shared event file with nothing marking it
  // hypothetical, so `crew watch` showed a dry run's release among the real
  // ones and the ship's own history recorded things that never happened.
  const dir = mkdtempSync(join(tmpdir(), 'crew-ev-'));
  const file = join(dir, 'events.jsonl');
  const seen: string[] = [];

  // How cli.ts constructs it under --dry-run: no eventFile, no logFile.
  const dry = new Emitter({ route: 'c', console: (l) => seen.push(l), cycleId: 'C' });
  dry.emit('would release 1.2.3');
  assert.equal(existsSync(file), false, 'a dry run must leave no trace in the record');
  assert.equal(seen.length, 1, 'but the person who ran it still sees it');

  // ...and a real run does write it, so the absence above is the dry run's
  // doing rather than the emitter simply not working.
  const real = new Emitter({ route: 'c', eventFile: file, console: () => {}, cycleId: 'C' });
  real.emit('released 1.2.3');
  assert.match(readFileSync(file, 'utf8'), /released 1\.2\.3/);
});

// CREW-3266: routine progress is logged but only echoed under --verbose; a terminal gets plain lines.
import { Emitter as Emitter3266, renderPlain as renderPlain3266 } from '../src/events.ts';
import { test as test3266 } from 'node:test';
import assert3266 from 'node:assert/strict';

test3266('routine events reach the console only under verbose', () => {
  for (const verbose of [false, true]) {
    const shown: string[] = [];
    const e = new Emitter3266({ route: 'r', verbose, plain: true, console: (l) => shown.push(l) });
    e.note('fast-forwarded a');
    e.emit('fast-forwarded 1 of 1 worktree(s)');
    e.warn('could not fast-forward b');
    assert3266.deepEqual(shown, verbose
      ? ['fast-forwarded a', 'fast-forwarded 1 of 1 worktree(s)', 'warning: could not fast-forward b']
      : ['fast-forwarded 1 of 1 worktree(s)', 'warning: could not fast-forward b']);
  }
});

test3266('routine events are still written to the event file', async () => {
  const { mkdtempSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'ev3266-'));
  const eventFile = join(dir, 'events.jsonl');
  new Emitter3266({ route: 'r', eventFile, console: () => {} }).note('quiet');
  assert3266.equal(JSON.parse(readFileSync(eventFile, 'utf8')).routine, true);
});

test3266('renderPlain drops the timestamp and step', () => {
  const line = renderPlain3266({ at: 'x', cycle: 'c', route: 'r', step: 'worktree', level: 'error', message: 'boom', ticket: 'ISSUE-1' });
  assert3266.equal(line, 'error: ISSUE-1: boom');
});

test('the text forms name a ticket by its tag and the event keeps the issue_id (CREW-4929)', () => {
  const { dir, e, lines } = rig();
  const ev = e.emit('not yet carried', { ticket: 'ISSUE-138', ticketTag: 'ADS-6796' });
  assert.match(lines[0]!, /poll: ADS-6796 not yet carried$/);
  assert.doesNotMatch(lines[0]!, /ISSUE-138/);
  assert.equal(renderPlain(ev), 'ADS-6796: not yet carried');
  const stored = JSON.parse(readFileSync(eventFileFor(dir), 'utf8').trim());
  assert.equal(stored.ticket, 'ISSUE-138');
  assert.equal(stored.ticketTag, 'ADS-6796');

  const untagged = e.emit('not yet carried', { ticket: 'ISSUE-7' });
  assert.match(lines[1]!, /poll: ISSUE-7 not yet carried$/);
  assert.equal(renderPlain(untagged), 'ISSUE-7: not yet carried');
});
