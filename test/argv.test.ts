import { test } from 'node:test';
import assert from 'node:assert/strict';
import { positionalArgs, splitConnectArg, versionRequest } from '../src/argv.ts';

test('agents sync --force <route> and <route> --force resolve the same route (CREW-1539)', () => {
  assert.deepEqual(positionalArgs(['agents', 'sync', '--force', 'paradium/issues']), ['agents', 'sync', 'paradium/issues']);
  assert.deepEqual(positionalArgs(['agents', 'sync', 'paradium/issues', '--force']), ['agents', 'sync', 'paradium/issues']);
  assert.deepEqual(positionalArgs(['skills', 'sync', '--dry-run', 'a/b']), ['skills', 'sync', 'a/b']);
});

test('value-taking flags still consume their value', () => {
  assert.deepEqual(positionalArgs(['watch', '--role', 'qa', 'a/b', '--tail', '5']), ['watch', 'a/b']);
  assert.deepEqual(positionalArgs(['agents', 'prompt', 'dev', '--harness', 'codex', 'a/b']), ['agents', 'prompt', 'dev', 'a/b']);
});

import { pickTicketRoute, pickWorktreeRoute, splitWorktreeArgs, ticketCommandRoute } from '../src/argv.ts';

test('crew worktree NNN names no route; crew worktree <route> NNN does (CREW-1551)', () => {
  assert.deepEqual(splitWorktreeArgs(['worktree', '1534'], ['issues/issues']), { ticket: '1534' });
  assert.deepEqual(splitWorktreeArgs(['worktree', 'CREW-1534'], ['a/b', 'c/d']), { ticket: 'CREW-1534' });
  assert.deepEqual(splitWorktreeArgs(['worktree', 'a/b', '1534'], ['a/b', 'c/d']), { route: 'a/b', ticket: '1534' });
  assert.deepEqual(splitWorktreeArgs(['worktree', 'a/b'], ['a/b']), { route: 'a/b', ticket: undefined });
});

test('a trailing role word is not read as a route or ticket (CREW-1551)', () => {
  assert.deepEqual(splitWorktreeArgs(['worktree', '1534', 'qa'], ['a/b', 'c/d']), { ticket: '1534' });
  assert.deepEqual(splitWorktreeArgs(['worktree', 'CREW-1534', 'dev'], ['a/b', 'c/d']), { ticket: 'CREW-1534' });
  assert.deepEqual(splitWorktreeArgs(['worktree', 'a/b', '1534', 'design'], ['a/b', 'c/d']), { route: 'a/b', ticket: '1534' });
});

test('pickWorktreeRoute chooses the route that has the ticket and serves its repo (CREW-1551)', () => {
  const two = [
    { route: 'a/issues', hit: undefined, servedRepoIds: ['r1'] },
    { route: 'b/issues', hit: { repoId: 'r2' }, servedRepoIds: ['r2'] },
  ];
  assert.deepEqual(pickWorktreeRoute('7', two), { route: 'b/issues' });
  // ticket found, but no route serves its repo: names the repo and the routes
  const unserved = [
    { route: 'a/issues', hit: { repoId: 'rX' }, servedRepoIds: ['r1'] },
    { route: 'b/issues', hit: undefined, servedRepoIds: ['r2'] },
  ];
  const err = pickWorktreeRoute('7', unserved);
  assert.ok('error' in err);
  assert.match(err.error, /looked on a\/issues, b\/issues/);
  assert.match(err.error, /a\/issues \(repo rX\)/);
  // ticket on no route
  const none = pickWorktreeRoute('7', [{ route: 'a/issues', hit: undefined, servedRepoIds: [] }]);
  assert.ok('error' in none);
  assert.doesNotMatch(none.error, /found it only/);
  // single candidate takes its hit regardless of served repos
  assert.deepEqual(pickWorktreeRoute('7', [{ route: 'a/issues', hit: { repoId: null }, servedRepoIds: [] }]), { route: 'a/issues' });
});

test('splitConnectArg keeps a colon in the workspace part and splits only on the first slash', () => {
  assert.deepEqual(splitConnectArg('a:b'), ['a:b', undefined]);
  assert.deepEqual(splitConnectArg('a:b/c'), ['a:b', 'c']);
  assert.deepEqual(splitConnectArg('a/c'), ['a', 'c']);
  assert.deepEqual(splitConnectArg(undefined), [undefined, undefined]);
});

test('--recipes takes a value, so its id is never a positional (CREW-2317)', () => {
  assert.deepEqual(positionalArgs(['repos', 'hooks', 'p', '--write', 'repo', '--recipes', 'github-actions-release']), ['repos', 'hooks', 'p']);
});

test('--version and version are version requests; nothing else is (CREW-2404)', () => {
  assert.deepEqual(versionRequest(['--version']), { json: false });
  assert.deepEqual(versionRequest(['version']), { json: false });
  assert.deepEqual(versionRequest(['--version', '--json']), { json: true });
  assert.equal(versionRequest(['--bogus']), null);
  assert.equal(versionRequest(['poll', '--version']), null);
  assert.equal(versionRequest(['--version', '--bogus']), null);
  assert.equal(versionRequest([]), null);
});

import { readFileSync } from 'node:fs';
import { VALUE_FLAGS } from '../src/argv.ts';

test('every value(\'name\') read in cli.ts is a VALUE_FLAGS member (CREW-2521)', () => {
  const src = readFileSync(new URL('../src/cli.ts', import.meta.url), 'utf8');
  const names = new Set([...src.matchAll(/\bvalue\('([a-z-]+)'\)/g)].map((m) => m[1] as string));
  assert.ok(names.size > 10, 'the audit found the value() reads');
  const missing = [...names].filter((n) => !VALUE_FLAGS.has(n));
  assert.deepEqual(missing, [], 'valued options the positional parser would read as positionals');
});

test('--toolchain and --machine-id values are not positionals (CREW-2521)', () => {
  assert.deepEqual(positionalArgs(['selftest', '--toolchain', 'claude', '--json']), ['selftest']);
  assert.deepEqual(positionalArgs(['connect', '--machine-id', 'abc', '--dry-run', '--json']), ['connect']);
});

test('ticketCommandRoute never reads a ticket number as a route (CREW-4270)', () => {
  const routes = ['a/b', 'c/d'];
  assert.equal(ticketCommandRoute(['footprint', '4270', 'src/a.ts'], routes), undefined);
  assert.equal(ticketCommandRoute(['ask', 'CREW-4270'], routes), undefined);
  assert.equal(ticketCommandRoute(['footprint', 'a/b', '4270'], routes), 'a/b');
  assert.equal(ticketCommandRoute(['footprint', 'typo/route', '4270'], routes), 'typo/route');
  assert.equal(ticketCommandRoute(['ask'], routes), undefined);
});

test('pickTicketRoute takes the one route that has the ticket and refuses to guess between two (CREW-4270)', () => {
  const a = { route: 'a/issues', hit: { repoId: 'r1' }, servedRepoIds: ['r1'] };
  const b = { route: 'b/issues', hit: { repoId: 'r2' }, servedRepoIds: ['r2'] };
  const miss = { route: 'c/issues', hit: undefined, servedRepoIds: [] };
  assert.deepEqual(pickTicketRoute('7', [miss, a]), { route: 'a/issues' });
  // a ticket with no repo is still found: neither command needs a checkout
  assert.deepEqual(pickTicketRoute('7', [miss, { ...a, hit: { repoId: null } }]), { route: 'a/issues' });
  // two hits: the one that serves the ticket's repo wins
  assert.deepEqual(pickTicketRoute('7', [{ ...a, servedRepoIds: [] }, b]), { route: 'b/issues' });
  const both = pickTicketRoute('7', [a, b]);
  assert.ok('error' in both);
  assert.match(both.error, /more than one route \(a\/issues, b\/issues\)/);
  const none = pickTicketRoute('7', [miss]);
  assert.ok('error' in none);
  assert.match(none.error, /no open ticket matching 7.*c\/issues/);
});
