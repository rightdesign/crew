import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { canonicalRouteName, splitWorktreeArgs, ticketCommandRoute } from '../src/argv.ts';
import { findRoute, loadConfig, resolvedPathFor, ConfigError, type CrewConfig } from '../src/config.ts';
import { planEnable } from '../src/doctor-fix.ts';
import { parseAddArgs, parseCloneArgs, routeNamesOf } from '../src/repos-cmd.ts';
import { parseHooksArgs } from '../src/repos-hooks.ts';

const NAMES = ['paradium/issues', 'paradium:pauldb/issues', 'acme/support', 'team-2/issues'];
const cfg = { routes: NAMES.map((route) => ({ route, enabled: true })) } as CrewConfig;

test('a workspace alone means <workspace>/issues (CREW-4930)', () => {
  assert.equal(findRoute(cfg, 'paradium').route, 'paradium/issues');
  assert.equal(findRoute(cfg, 'paradium:pauldb').route, 'paradium:pauldb/issues');
});

test('a full reference behaves as before, custom project slug included', () => {
  for (const name of NAMES) assert.equal(findRoute(cfg, name).route, name);
});

test('an exact match wins over the issues default', () => {
  assert.equal(canonicalRouteName('a', ['a/issues', 'a']), 'a');
});

test('a workspace with no /issues route fails, listing what is configured', () => {
  for (const ref of ['nope', 'acme', 'paradium/other']) {
    assert.throws(() => findRoute(cfg, ref), (e: Error) =>
      e instanceof ConfigError && e.message.includes(`no route "${ref}"`) && NAMES.every((n) => e.message.includes(n)));
  }
});

test('ticket commands read a short route as a route, even one shaped like a ticket tag', () => {
  assert.equal(ticketCommandRoute(['drop', 'team-2', '5'], NAMES), 'team-2');
  assert.equal(ticketCommandRoute(['drop', 'CREW-5'], NAMES), undefined);
  assert.deepEqual(splitWorktreeArgs(['worktree', 'team-2'], NAMES), { route: 'team-2', ticket: undefined });
});

test('repos add, clone and hooks take the short form', () => {
  const none = () => false;
  assert.deepEqual(parseAddArgs(['paradium'], NAMES, none), { route: 'paradium/issues', path: '.' });
  assert.deepEqual(parseAddArgs(['paradium', 'api', './x'], NAMES, none), { route: 'paradium/issues', name: 'api', path: './x' });
  assert.deepEqual(parseCloneArgs(['paradium', 'api'], NAMES), { route: 'paradium/issues', name: 'api' });
  assert.deepEqual(parseHooksArgs(['paradium', 'api'], NAMES), { route: 'paradium/issues', name: 'api' });
});

test('repos add reads a lone directory named like a workspace as the path', () => {
  assert.deepEqual(parseAddArgs(['paradium'], ['paradium/issues'], () => true), { route: 'paradium/issues', path: 'paradium' });
});

const loadRoutes = (...routes: string[]) => {
  const text = `ship: { name: t, stateDir: state }
routes:
${routes.map((r) => `  - { route: "${r}", dir: ., baseUrl: "http://localhost:1", apiKey: k }\n`).join('')}`;
  const home = mkdtempSync(join(tmpdir(), 'crew-short-yaml-'));
  return { home, cfg: loadConfig(home, join(home, 'crew.yaml'), { text }) };
};

test('route: in crew.yaml may name only the workspace, and loads in full', () => {
  const { home, cfg: loaded } = loadRoutes('paradium', 'paradium:pauldb', 'acme/support');
  assert.deepEqual(loaded.routes.map((r) => r.route), ['paradium/issues', 'paradium:pauldb/issues', 'acme/support']);
  // Same state files as written in full: what `crew connect` stored for `paradium/issues` is read back.
  const resolved = resolvedPathFor(join(home, 'state'), 'paradium/issues');
  mkdirSync(dirname(resolved), { recursive: true });
  writeFileSync(resolved, JSON.stringify({ workspaceId: 'ws-1', models: { issues: 'i', comments: 'c', crew: 'w' }, seats: {}, operator: 'o' }));
  const again = loadConfig(home, join(home, 'crew.yaml'), { text: 'ship: { name: t, stateDir: state }\nroutes:\n  - { route: paradium, dir: ., baseUrl: "http://localhost:1", apiKey: k }\n' });
  assert.equal(again.routes[0]!.resolved?.workspaceId, 'ws-1');
});

test('two crew.yaml entries that come to the same route are a duplicate', () => {
  assert.throws(() => loadRoutes('paradium', 'paradium/issues'), /duplicate route "paradium\/issues"/);
});

test('the only route in a workspace under another slug is not used for the workspace alone', () => {
  const { cfg: loaded } = loadRoutes('paradium/tracker');
  assert.throws(() => findRoute(loaded, 'paradium'), /no route "paradium" \(have: paradium\/tracker/);
});

test('commands that edit crew.yaml find an entry written as the workspace alone', () => {
  const text = 'routes:\n  - route: paradium\n    dir: .\n';
  assert.deepEqual(routeNamesOf(text), ['paradium/issues']);
  assert.match(planEnable(text, 'paradium/issues'), /enabled: true/);
});
