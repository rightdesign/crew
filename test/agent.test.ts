import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, utimesSync, readFileSync, existsSync, WriteStream } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { request as httpRequest } from 'node:http';
import { startControlServer } from '../src/control-api.ts';
import { runInputFor } from '../src/run-input.ts';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import {
  allowedTools, DISALLOWED_TOOLS, scrubbedEnv, BILLING_VARS_TO_UNSET, assemblePrompt,
  planAgentRun, readRunSidecar, describePlan, spawnAgent, deliverNotes, withOperatorNotes, AgentError, AgentSpawnError, DIGEST_MAX_AGE_SECONDS,
} from '../src/agent.ts';
import { CLAUDE_PROVIDED_TOOLS } from '../src/adapters/claude.ts';
import { Emitter } from '../src/events.ts';
import { State } from '../src/state.ts';
import { PROMPT_ADDITIONS_SEPARATOR } from '../src/prompt-additions.ts';
import { API_KEY_VAR } from '../src/environment.ts';

const FAKE_CLAUDE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-claude-stream.mjs');
const FAKE_CLAUDE_MULTITICKET = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-claude-stream-multiticket.mjs');
const FAKE_CLAUDE_ISSUE_KEY = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-claude-stream-issue-key.mjs');
const FAKE_CLAUDE_CLAIM = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-claude-stream-claim.mjs');
const FAKE_CLAUDE_PLAIN = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-claude-stream-plain.mjs');
const FAKE_CLAUDE_STREAMING = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-claude-streaming-input.mjs');
const FAKE_CLAUDE_LARGE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-claude-stream-large.mjs');

function rig() {
  const home = mkdtempSync(join(tmpdir(), 'crew-home-'));
  const promptsDir = join(home, 'prompts');
  const personas = join(promptsDir, 'personas');
  mkdirSync(personas, { recursive: true });
  writeFileSync(join(personas, 'common.md'), 'SHARED POLICY\n');
  for (const r of ['dev', 'design', 'qa', 'triage']) {
    writeFileSync(join(personas, `lane-${r}.md`), `BRIEF ${r}\n`);
  }
  const state = mkdtempSync(join(tmpdir(), 'crew-state-'));
  const route = { route: 'test/proj', dir: '/tmp/proj', promptsDir } as any;
  const ship = { agent: { bin: '/bin/echo', model: 'claude-sonnet-5' } } as any;
  return { home, state, route, ship };
}

test('QA gets no Edit — bouncing back is the path of least resistance', () => {
  assert.ok(!allowedTools('qa').includes('Edit'));
  assert.ok(allowedTools('qa').includes('Write'));   // throwaway verification scripts
  assert.ok(allowedTools('qa').includes('Bash'));    // git, dev servers, Playwright
  assert.ok(allowedTools('dev').includes('Edit'));
});

test('every lane gets the tablation MCP tools', () => {
  for (const r of ['dev', 'qa', 'design', 'triage'] as const) {
    assert.ok(allowedTools(r).includes('mcp__tablation__*'), `${r} should have MCP tablation access`);
  }
});

test('only the design role gets Skill, and no role names a tool a headless run cannot provide', () => {
  assert.ok(allowedTools('design').includes('Skill'));
  for (const r of ['dev', 'qa', 'triage', 'pair'] as const) {
    assert.ok(!allowedTools(r).includes('Skill'), `${r} should not load skills`);
  }
  for (const r of ['dev', 'qa', 'triage', 'design', 'pair'] as const) {
    for (const t of allowedTools(r)) {
      assert.ok(CLAUDE_PROVIDED_TOOLS.includes(t), `${r} allowlist names ${t}, which the adapter cannot provide (CREW-4763)`);
    }
  }
});

test('the deny list blocks the obvious destructive/exfiltration shapes', () => {
  assert.ok(DISALLOWED_TOOLS.some((p) => p.startsWith('Bash(rm -rf')));
  assert.ok(DISALLOWED_TOOLS.some((p) => p.includes('git push --force')));
  assert.ok(DISALLOWED_TOOLS.some((p) => p.includes('| sh')));
  assert.ok(DISALLOWED_TOOLS.some((p) => p.includes('sudo')));
});

test('every billing variable is removed, not merely unset in config', () => {
  const dirty = {
    PATH: '/usr/bin', ANTHROPIC_API_KEY: 'sk-leak', ANTHROPIC_AUTH_TOKEN: 't',
    CLAUDE_CODE_USE_VERTEX: '1', ANTHROPIC_MODEL: 'other', HOME: '/home/x',
  };
  const clean = scrubbedEnv(dirty);
  for (const v of BILLING_VARS_TO_UNSET) assert.ok(!(v in clean), `${v} survived`);
  assert.equal(clean.PATH, '/usr/bin');   // everything else is preserved
  assert.equal(clean.HOME, '/home/x');
});

test('the roster leads, then environment, then policy, then brief, then queue', () => {
  const p = assemblePrompt({
    roster: 'ROSTER', environment: 'ENVIRONMENT', common: 'POLICY\n', brief: 'BRIEF', digest: 'QUEUE',
  });
  assert.ok(p.indexOf('ROSTER') < p.indexOf('ENVIRONMENT'));
  assert.ok(p.indexOf('ENVIRONMENT') < p.indexOf('POLICY'));
  assert.ok(p.indexOf('POLICY') < p.indexOf('BRIEF'));
  assert.ok(p.indexOf('BRIEF') < p.indexOf('QUEUE'));
});

test('a plan is fully decided without running anything', () => {
  const { home, state, route, ship } = rig();
  const plan = planAgentRun({ role: 'dev', route, ship, stateDir: state, roster: 'R', environment: 'ENV', cycle: 'c1' });
  assert.equal(plan.cwd, '/tmp/proj');
  assert.equal(plan.bin, '/bin/echo');
  assert.deepEqual(plan.args, [
    '-p', '--input-format', 'stream-json', '--allowedTools', 'Bash', 'Read', 'Edit', 'Write', 'Grep', 'Glob', 'mcp__tablation__*',
    '--disallowedTools', ...DISALLOWED_TOOLS,
    '--model', 'claude-sonnet-5',
    '--output-format', 'stream-json', '--verbose',
  ]);
  assert.equal(plan.acceptsInput, true);
  assert.match(plan.prompt, /R[\s\S]*SHARED POLICY[\s\S]*BRIEF dev/);
  assert.equal(plan.digestAttached, false);
  assert.match(describePlan(plan), /prompt:\s+\d+ bytes on stdin \(never argv\)/);
});

test('an apiKey registers the tablation MCP server, keyed off the route\'s own base URL', () => {
  const { home, state, route, ship } = rig();
  const plan = planAgentRun({
    role: 'dev', route: { ...route, baseUrl: 'https://app.tablation.com' }, ship, stateDir: state,
    roster: 'R', environment: 'ENV', cycle: 'c1', apiKey: 'sk_test123',
  });
  const i = plan.args.indexOf('--mcp-config');
  assert.ok(i >= 0, '--mcp-config missing when an apiKey is present');
  const config = JSON.parse(plan.args[i + 1]!);
  assert.equal(config.mcpServers.tablation.url, 'https://app.tablation.com/api/mcp');
  // The literal `${CREW_API_KEY}` placeholder, resolved by the CLI itself
  // from the environment (set below) — the key must never appear in argv.
  assert.equal(config.mcpServers.tablation.headers.Authorization, `Bearer \${${API_KEY_VAR}}`);
  assert.ok(!plan.args.some((a) => a.includes('sk_test123')), 'the raw key must never appear in argv');
  assert.equal(plan.setEnv[API_KEY_VAR], 'sk_test123');
});

test('no apiKey means no MCP server registration — nothing to authenticate the connection with', () => {
  const { home, state, route, ship } = rig();
  const plan = planAgentRun({ role: 'dev', route, ship, stateDir: state, roster: 'R', environment: 'ENV', cycle: 'c1' });
  assert.ok(!plan.args.includes('--mcp-config'));
});

test('a diverged prompt replaces common+brief wholesale, rather than being appended alongside them', () => {
  const { home, state, route, ship } = rig();
  const plan = planAgentRun({
    role: 'dev', route, ship, stateDir: state, roster: 'R', environment: 'ENV', cycle: 'c1',
    divergedPrompt: 'CUSTOM ADMIN PROMPT',
  });
  assert.match(plan.prompt, /R[\s\S]*ENV[\s\S]*CUSTOM ADMIN PROMPT/);
  assert.ok(!plan.prompt.includes('SHARED POLICY'), 'the local common.md must not survive alongside a diverged prompt');
  assert.ok(!plan.prompt.includes('BRIEF dev'), 'the local lane brief must not survive alongside a diverged prompt');
});

test('triage gets its brief alone — common.md is the building lanes\' policy, not triage\'s (CREW-1533)', () => {
  const { home, state, route, ship } = rig();
  const plan = planAgentRun({ role: 'triage', route, ship, stateDir: state, roster: 'R', environment: 'ENV', cycle: 'c1' });
  assert.match(plan.prompt, /R[\s\S]*ENV[\s\S]*BRIEF triage/);
  assert.ok(!plan.prompt.includes('SHARED POLICY'), 'triage must not be prefixed with common.md');
  const dev = planAgentRun({ role: 'dev', route, ship, stateDir: state, roster: 'R', environment: 'ENV', cycle: 'c2' });
  assert.ok(dev.prompt.includes('SHARED POLICY'), 'the building lanes still get common.md');
});

test('agentModel overrides the ship\'s own default model, in both the args and the plan (ISSUE-611)', () => {
  const { home, state, route, ship } = rig();
  const plan = planAgentRun({
    role: 'dev', route, ship, stateDir: state, roster: 'R', environment: 'ENV', cycle: 'c1',
    agentModel: 'claude-opus-5',
  });
  assert.ok(plan.args.includes('claude-opus-5'));
  assert.ok(!plan.args.includes('claude-sonnet-5'));
  assert.equal(plan.model, 'claude-opus-5');
});

test('no agentModel leaves the ship\'s own default model untouched', () => {
  const { home, state, route, ship } = rig();
  const plan = planAgentRun({ role: 'dev', route, ship, stateDir: state, roster: 'R', environment: 'ENV', cycle: 'c1' });
  assert.equal(plan.model, 'claude-sonnet-5');
});

test('the stream path is derived from route, role and cycle, and shown by --dry-run', () => {
  const { home, state, route, ship } = rig();
  const plan = planAgentRun({
    role: 'dev', route, ship, stateDir: state, roster: 'R', environment: 'ENV',
    cycle: '20260825120000', ticket: 'ISSUE-401',
  });
  assert.equal(plan.streamPath, join(state, 'streams', 'test-proj-dev-20260825120000.jsonl'));
  assert.equal(plan.eventsPath, join(state, 'streams', 'test-proj-dev-20260825120000.events.jsonl'));
  assert.equal(plan.route, 'test-proj');
  assert.equal(plan.ticket, 'ISSUE-401');
  assert.equal(plan.model, 'claude-sonnet-5');
  assert.match(describePlan(plan), /stream:\s+.*test-proj-dev-20260825120000\.jsonl/);
});

test('a fresh digest is attached; a stale one is ignored', () => {
  const { home, state, route, ship } = rig();
  const digest = join(state, 'digest-test-proj-dev.md');
  writeFileSync(digest, '## Current queue\n');

  const fresh = planAgentRun({ role: 'dev', route, ship, stateDir: state, roster: 'R', environment: 'ENV', cycle: 'c1' });
  assert.equal(fresh.digestAttached, true);
  assert.match(fresh.prompt, /## Current queue/);

  // age it past the cutoff — acting on a stale queue is worse than rebuilding
  const old = (Date.now() - (DIGEST_MAX_AGE_SECONDS + 60) * 1000) / 1000;
  utimesSync(digest, old, old);
  const stale = planAgentRun({ role: 'dev', route, ship, stateDir: state, roster: 'R', environment: 'ENV', cycle: 'c1' });
  assert.equal(stale.digestAttached, false);
  assert.doesNotMatch(stale.prompt, /## Current queue/);
  assert.ok(stale.digestAgeSeconds! > DIGEST_MAX_AGE_SECONDS);
});

test('digests are per route AND per role — one ship, several projects', () => {
  const { home, state, route, ship } = rig();
  writeFileSync(join(state, 'digest-test-proj-qa.md'), 'QA QUEUE\n');
  const qa = planAgentRun({ role: 'qa', route, ship, stateDir: state, roster: 'R', environment: 'ENV', cycle: 'c1' });
  const dev = planAgentRun({ role: 'dev', route, ship, stateDir: state, roster: 'R', environment: 'ENV', cycle: 'c1' });
  assert.equal(qa.digestAttached, true);
  assert.equal(dev.digestAttached, false);   // not the other role's queue
});

test('a plan carries no agentLog target when the route has never been connected', () => {
  const { home, state, route, ship } = rig();
  const plan = planAgentRun({
    role: 'dev', route, ship, stateDir: state, roster: 'R', environment: 'ENV',
    apiKey: 'k', cycle: 'c1',
  });
  assert.equal(plan.agentLog, undefined);
});

test('a resolved route with a resolvedAgentId carries a full agentLog target', () => {
  const { home, state, ship } = rig();
  const route = {
    route: 'test/proj', dir: '/tmp/proj', baseUrl: 'https://example.test', promptsDir: join(home, 'prompts'),
    resolved: { workspaceId: 'ws-1' },
  } as any;
  const plan = planAgentRun({
    role: 'dev', route, ship: { ...ship, userAgent: 'crew-test' }, stateDir: state,
    roster: 'R', environment: 'ENV', apiKey: 'k', cycle: 'c1', resolvedAgentId: 'agent-9',
  });
  assert.deepEqual(plan.agentLog, {
    baseUrl: 'https://example.test', workspaceId: 'ws-1', apiKey: 'k', userAgent: 'crew-test', agentId: 'agent-9',
  });
});

test('a route with a resolved Issues table lets the Agent Log target accumulate ticket spend (CREW-2580)', () => {
  const { home, state, ship } = rig();
  const route = {
    route: 'test/proj', dir: '/tmp/proj', baseUrl: 'https://example.test', promptsDir: join(home, 'prompts'),
    resolved: { workspaceId: 'ws-1', models: { issues: 'iss-1', comments: 'c', crew: 'cr' } },
  } as any;
  const plan = planAgentRun({
    role: 'dev', route, ship: { ...ship, userAgent: 'crew-test' }, stateDir: state,
    roster: 'R', environment: 'ENV', apiKey: 'k', cycle: 'c1',
  });
  assert.equal(plan.agentLog?.tickets?.issuesModelId, 'iss-1');
  assert.equal(plan.agentLog?.tickets?.counters.costUsd, 'cost_usd');
});

// ISSUE-670: `resolvedAgentId` is the caller's job to fetch (agents.ts's
// resolveAgentId, cache-then-seat-fallback) — planAgentRun itself no longer
// reads `route.resolved.agentPersonas` directly, so a route with neither a
// synced persona nor a `resolvedAgentId` passed in must still report, just
// with no Agent reference, rather than silently reading a stale field.
test('a resolved route with no resolvedAgentId still reports, with no agentId', () => {
  const { home, state, ship } = rig();
  const route = {
    route: 'test/proj', dir: '/tmp/proj', baseUrl: 'https://example.test', promptsDir: join(home, 'prompts'),
    resolved: { workspaceId: 'ws-1' },
  } as any;
  const plan = planAgentRun({
    role: 'dev', route, ship: { ...ship, userAgent: 'crew-test' }, stateDir: state,
    roster: 'R', environment: 'ENV', apiKey: 'k', cycle: 'c1',
  });
  assert.equal(plan.agentLog?.agentId, undefined);
  assert.equal(plan.agentLog?.workspaceId, 'ws-1');
});

test('a positive maxThinkingTokens is passed through as MAX_THINKING_TOKENS — otherwise the CLI never emits thinking blocks and cycles reporting has nothing to report', () => {
  const { state, route, ship } = rig();
  const plan = planAgentRun({
    role: 'dev', route, ship: { ...ship, agent: { ...ship.agent, maxThinkingTokens: 4096 } },
    stateDir: state, roster: 'R', environment: 'ENV', cycle: 'c1',
  });
  assert.equal(plan.setEnv.MAX_THINKING_TOKENS, '4096');
});

test('maxThinkingTokens of 0 leaves MAX_THINKING_TOKENS unset — the operator opted out', () => {
  const { state, route, ship } = rig();
  const plan = planAgentRun({
    role: 'dev', route, ship: { ...ship, agent: { ...ship.agent, maxThinkingTokens: 0 } },
    stateDir: state, roster: 'R', environment: 'ENV', cycle: 'c1',
  });
  assert.equal(plan.setEnv.MAX_THINKING_TOKENS, undefined);
});

test('every plan sets CREW_LANE_ROLE, so the operator\'s SessionStart hook can tell a headless lane run apart from a person\'s own terminal (ISSUE-591)', () => {
  const { state, route, ship } = rig();
  const dev = planAgentRun({ role: 'dev', route, ship, stateDir: state, roster: 'R', environment: 'ENV', cycle: 'c1' });
  assert.equal(dev.setEnv.CREW_LANE_ROLE, 'dev');
  const qa = planAgentRun({ role: 'qa', route, ship, stateDir: state, roster: 'R', environment: 'ENV', cycle: 'c1' });
  assert.equal(qa.setEnv.CREW_LANE_ROLE, 'qa');
});

test('a missing brief refuses the run rather than running unscoped', () => {
  const { home, state, route, ship } = rig();
  assert.throws(
    () => planAgentRun({ role: 'pair', route, ship, stateDir: state, roster: 'R', environment: 'ENV', cycle: 'c1' }),
    (e: Error) => {
      assert.ok(e instanceof AgentError);
      assert.match(e.message, /refusing to run an unscoped session/);
      return true;
    },
  );
});

test('spawnAgent saves the raw stream verbatim, maps blocks onto their own sink, and folds the result into the finish event', async () => {
  const { home, state, route, ship } = rig();
  const plan = planAgentRun({
    role: 'dev', route, ship: { agent: { bin: 'node', model: 'claude-sonnet-5' } } as any,
    stateDir: state, roster: 'R', environment: 'ENV', cycle: 'c1', ticket: 'ISSUE-401',
  });
  plan.bin = process.execPath;
  plan.args = [FAKE_CLAUDE];
  plan.cwd = state;   // real directory — /tmp/proj (from rig()) does not exist

  const lines: string[] = [];
  const emit = new Emitter({ route: 'proj', cycleId: 'c1', console: (l) => lines.push(l) });
  emit.enter('agent', 'dev');

  const result = await spawnAgent(plan, emit);
  assert.equal(result.code, 0);

  // The raw NDJSON is saved unmodified, malformed line included — it is
  // the post-mortem artifact, not a filtered view.
  const raw = readFileSync(plan.streamPath, 'utf8').trim().split('\n');
  assert.equal(raw.length, 6);
  assert.ok(raw.includes('not valid json — must not kill the run'));

  // Thought/tool/text blocks landed on their OWN sink, not the shared one —
  // a long session is thousands of these and events.jsonl is not the place.
  // A `thought` block AND a `text` block each get a paired `cycle` event
  // (ISSUE-481, widened by ISSUE-594) — the same text, correlated with its
  // Agent Log Cycle index, for a live consumer (crew-macos) that wants
  // "which numbered cycle" alongside the raw text the source event already
  // carries.
  const mapped = readFileSync(plan.eventsPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(mapped.map((e) => e.data.kind), ['thought', 'cycle', 'tool', 'text', 'cycle']);
  // The thought/text blocks must carry their actual content verbatim, not
  // just a bare kind marker — a client tailing eventsPath live otherwise
  // has to fall back to parsing the whole raw transcript.
  assert.equal(mapped[0].data.text, 'let me look');
  assert.equal(mapped[1].data.text, 'let me look');
  assert.equal(mapped[1].data.cycleIndex, 0);
  assert.equal(mapped[2].data.tool, 'Bash');
  assert.equal(mapped[2].data.target, 'ls');
  assert.equal(mapped[3].data.text, 'All done.');
  assert.equal(mapped[4].data.text, 'All done.');
  assert.equal(mapped[4].data.cycleIndex, 1);
  for (const e of mapped) {
    assert.equal(e.step, 'agent');
    assert.equal(e.role, 'dev');
    assert.equal(e.ticket, 'ISSUE-401');
  }
  assert.ok(!lines.some((l) => l.includes('let me look')), 'a thought must not reach the shared console/log sink');

  // The sidecar is cheap to read without parsing the whole transcript.
  const meta = JSON.parse(readFileSync(`${plan.streamPath}.meta.json`, 'utf8'));
  assert.equal(meta.route, 'test-proj');
  assert.equal(meta.role, 'dev');
  assert.equal(meta.ticket, 'ISSUE-401');
  assert.equal(meta.exitCode, 0);
  assert.equal(meta.sessionId, 'sess-1');
  assert.equal(meta.numTurns, 2);
  // Run identity (CREW-1516): the crew.yaml entry, the harness and who served the model.
  assert.equal(meta.toolchain, 'claude');
  assert.equal(meta.harness, 'claude');
  assert.equal(meta.provider, 'anthropic');

  // The one shared, low-volume event this run does write carries the result.
  const finish = lines.find((l) => l.includes('agent run finished'));
  assert.ok(finish);
});

test('a run with no reasoning text and no reported cost yields visible-text cycles, token counts and a null cost (CREW-1516)', async (t) => {
  const { home, state } = rig();
  const route = {
    route: 'test/proj', dir: '/tmp/proj', baseUrl: 'https://example.test', promptsDir: join(home, 'prompts'),
    resolved: { workspaceId: 'ws-1' },
  } as any;
  const plan = planAgentRun({
    role: 'dev', route, ship: { agent: { bin: 'node', model: 'claude-sonnet-5' }, userAgent: 'crew-test' } as any,
    stateDir: state, roster: 'R', environment: 'ENV', apiKey: 'k', cycle: 'c1', ticket: 'ISSUE-7',
  });
  plan.bin = process.execPath;
  plan.args = [FAKE_CLAUDE_PLAIN];
  plan.cwd = state;
  const { restore, calls } = mockFetch({
    'POST /api/workspaces/ws-1/agents/log': { id: 'log-1' },
    'POST /api/workspaces/ws-1/agents/log/log-1/cycles': { id: 'cycle-1' },
  });
  t.after(restore);

  const emit = new Emitter({ route: 'proj', cycleId: 'c1', console: () => {} });
  emit.enter('agent', 'dev');
  assert.equal((await spawnAgent(plan, emit)).code, 0);

  const body = calls[0]!.body as Record<string, unknown>;
  assert.equal(body.tokensIn, 22);
  assert.equal(body.tokensOut, 8);
  assert.equal(body.costUsd, undefined);
  assert.equal(body.harness, 'claude');
  assert.equal(body.provider, 'anthropic');
  assert.deepEqual(calls.slice(1).map((c) => (c.body as { thinking: string }).thinking), ['Looking at ISSUE-7.', 'Done.']);
  const meta = JSON.parse(readFileSync(`${plan.streamPath}.meta.json`, 'utf8'));
  assert.equal(meta.totalCostUsd, null);
});

test('spawnAgent waits for both sinks to actually flush before resolving (CREW-985)', async () => {
  const { home, state, route, ship } = rig();
  const plan = planAgentRun({
    role: 'dev', route, ship: { agent: { bin: 'node', model: 'claude-sonnet-5' } } as any,
    stateDir: state, roster: 'R', environment: 'ENV', cycle: 'c1', ticket: 'ISSUE-401',
  });
  plan.bin = process.execPath;
  plan.args = [FAKE_CLAUDE_LARGE];
  plan.cwd = state;

  const emit = new Emitter({ route: 'proj', cycleId: 'c1', console: () => {} });
  emit.enter('agent', 'dev');

  // Wall-clock contention alone doesn't reliably win this race (QA found the
  // original version of this test passed 11/11 tries, fixed or not — a
  // single WriteStream's internal buffer usually drains faster than the
  // child's `close` event fires, even under full-suite load). Force it
  // instead: delay every underlying `_write` so the sink is *guaranteed*
  // to still have buffered, unflushed data when `close` fires, whatever the
  // machine's load looks like. This patches every WriteStream for the
  // duration of the test (including the Emitter's own sinks above), which
  // only costs this one test some wall-clock time.
  const originalWrite = (WriteStream.prototype as any)._write;
  (WriteStream.prototype as any)._write = function (this: WriteStream, chunk: unknown, encoding: BufferEncoding, callback: (err?: Error | null) => void) {
    setTimeout(() => originalWrite.call(this, chunk, encoding, callback), 100);
  };

  let result;
  try {
    result = await spawnAgent(plan, emit);
  } finally {
    (WriteStream.prototype as any)._write = originalWrite;
  }
  assert.equal(result.code, 0);

  // Reading the files the instant the promise resolves must see everything
  // the fixture wrote — a caller (this test, a post-mortem, crew-macos
  // tailing) has no other signal that the run is "really" done.
  const raw = readFileSync(plan.streamPath, 'utf8').trim().split('\n');
  assert.equal(raw.length, 51);   // 50 big text lines + the closing result line
  assert.ok(raw[49]?.includes('-49'), 'the last written line must be present, not truncated mid-flush');

  const mapped = readFileSync(plan.eventsPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  // Each text block produces its raw event plus its paired `cycle` event.
  assert.equal(mapped.length, 100);
  assert.ok(mapped[mapped.length - 1].data.text.endsWith('-49'));
});

/** Same mockFetch shape as connect.test.ts / agent-log.test.ts, keyed by method+pathname. */
function mockFetch(routes: Record<string, unknown>) {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ key: string; body: unknown }> = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const key = `${init?.method ?? 'GET'} ${url.pathname}`;
    // The optional before-first-edit column lookup (CREW-2879) is not part of what these tests assert on.
    if (!key.startsWith('GET /api/data-models/')) calls.push({ key, body: init?.body ? JSON.parse(init.body as string) : undefined });
    if (!(key in routes)) return new Response(JSON.stringify({ message: 'not found' }), { status: 404 });
    return new Response(JSON.stringify(routes[key]), { status: 200 });
  }) as typeof fetch;
  return { restore: () => { globalThis.fetch = originalFetch; }, calls };
}

test('spawnAgent reports the run as one Agent Log row, its thinking block and its final text turn each as a cycle', async (t) => {
  const { home, state, ship } = rig();
  const route = {
    route: 'test/proj', dir: '/tmp/proj', baseUrl: 'https://example.test', promptsDir: join(home, 'prompts'),
    resolved: { workspaceId: 'ws-1' },
  } as any;
  const plan = planAgentRun({
    role: 'dev', route, ship: { agent: { bin: 'node', model: 'claude-sonnet-5' }, userAgent: 'crew-test' } as any,
    stateDir: state, roster: 'R', environment: 'ENV', apiKey: 'k', cycle: 'c1', ticket: 'ISSUE-401',
    resolvedAgentId: 'agent-9',
  });
  plan.bin = process.execPath;
  plan.args = [FAKE_CLAUDE];
  plan.cwd = state;

  const { restore, calls } = mockFetch({
    'POST /api/workspaces/ws-1/agents/log': { id: 'log-1' },
    'POST /api/workspaces/ws-1/agents/log/log-1/cycles': { id: 'cycle-1' },
  });
  t.after(restore);

  const emit = new Emitter({ route: 'proj', cycleId: 'c1', console: () => {} });
  emit.enter('agent', 'dev');
  const result = await spawnAgent(plan, emit);
  assert.equal(result.code, 0);

  assert.equal(calls.length, 3);
  const logCall = calls[0]!;
  assert.equal(logCall.key, 'POST /api/workspaces/ws-1/agents/log');
  assert.deepEqual(logCall.body, {
    agentId: 'agent-9', ticketReference: 'ISSUE-401', outcome: 'success',
    startedAt: (logCall.body as any).startedAt, finishedAt: (logCall.body as any).finishedAt,
    source: 'client', client: 'crew', model: 'claude-sonnet-5', costUsd: 0.0042, numTurns: 2,
    harness: 'claude', provider: 'anthropic',
    // No `agentPersonas.dev.historyId` in this fixture's route (crew agents
    // sync hasn't run), so promptVersion is undefined and dropped by
    // JSON.stringify — only promptSha (always computable from the local
    // prompt files) survives onto the wire.
    promptSha: (logCall.body as any).promptSha,
  });
  const thoughtCycleCall = calls[1]!;
  assert.equal(thoughtCycleCall.key, 'POST /api/workspaces/ws-1/agents/log/log-1/cycles');
  assert.deepEqual(thoughtCycleCall.body, {
    cycleIndex: 0, occurredAt: (thoughtCycleCall.body as any).occurredAt, thinking: 'let me look',
  });
  // The final assistant text block (ISSUE-594) becomes its own cycle,
  // tagged role: 'assistant' — the thinking cycle above carries no role,
  // matching crew's pre-existing behavior.
  const textCycleCall = calls[2]!;
  assert.equal(textCycleCall.key, 'POST /api/workspaces/ws-1/agents/log/log-1/cycles');
  assert.deepEqual(textCycleCall.body, {
    cycleIndex: 1, occurredAt: (textCycleCall.body as any).occurredAt, thinking: 'All done.', role: 'assistant',
  });
});

test('a run with a resolved seat starts its row live with the actor, then finishes that same row (CREW-3116)', async (t) => {
  const { home, state } = rig();
  const route = {
    route: 'test/proj', dir: '/tmp/proj', baseUrl: 'https://example.test', promptsDir: join(home, 'prompts'),
    resolved: { workspaceId: 'ws-1', models: { crew: 'crew-model' }, seats: { dev: 'seat-1' } },
  } as any;
  const plan = planAgentRun({
    role: 'dev', route, ship: { agent: { bin: 'node', model: 'claude-sonnet-5' }, userAgent: 'crew-test' } as any,
    stateDir: state, roster: 'R', environment: 'ENV', apiKey: 'k', cycle: 'c1', ticket: 'ISSUE-401',
  });
  plan.bin = process.execPath;
  plan.args = [FAKE_CLAUDE];
  plan.cwd = state;
  const { restore, calls } = mockFetch({
    'GET /api/data-models/crew-model/records/seat-1': { name: 'Developer agent (Studio)' },
    'POST /api/workspaces/ws-1/agents/log': { id: 'log-1' },
    'GET /api/data-models/agent_log': { id: 'al-1' },
    'GET /api/data-models/al-1': { fields: ['outcome', 'finished_at', 'num_turns'].map((columnName) => ({ columnName })) },
    'PATCH /api/workspaces/ws-1/agents/log/log-1': {},
    'POST /api/workspaces/ws-1/agents/log/log-1/cycles': { id: 'cycle-1' },
  });
  t.after(restore);

  const emit = new Emitter({ route: 'proj', cycleId: 'c1', console: () => {} });
  emit.enter('agent', 'dev');
  assert.equal((await spawnAgent(plan, emit)).code, 0);

  const posts = calls.filter((c) => c.key === 'POST /api/workspaces/ws-1/agents/log');
  assert.equal(posts.length, 1, 'one row for the run, never a second at the end');
  const start = posts[0]!.body as Record<string, unknown>;
  assert.equal('outcome' in start, false);
  assert.equal(start.actorTable, 'crew-model');
  assert.equal(start.actorRecordId, 'seat-1');
  assert.equal(start.actorLabel, 'Developer agent (Studio)');
  const finish = calls.find((c) => c.key === 'PATCH /api/workspaces/ws-1/agents/log/log-1');
  assert.equal((finish!.body as Record<string, unknown>).outcome, 'success');
  assert.equal(calls.filter((c) => c.key.endsWith('/cycles')).length, 2);
});

test('spawnAgent cites the ticket the transcript actually spent the most tokens on, not the pre-run poll hint (ISSUE-621-under-ISSUE-430)', async (t) => {
  const { home, state, ship } = rig();
  const route = {
    route: 'test/proj', dir: '/tmp/proj', baseUrl: 'https://example.test', promptsDir: join(home, 'prompts'),
    resolved: { workspaceId: 'ws-1' },
  } as any;
  // Planned against ISSUE-430 (the poll's top candidate), but the fixture's
  // transcript picks up ISSUE-621 instead and spends nearly all its tokens
  // there — exactly the mismatch reported.
  const plan = planAgentRun({
    role: 'qa', route, ship: { agent: { bin: 'node', model: 'claude-sonnet-5' }, userAgent: 'crew-test' } as any,
    stateDir: state, roster: 'R', environment: 'ENV', apiKey: 'k', cycle: 'c1', ticket: 'ISSUE-430',
  });
  plan.bin = process.execPath;
  plan.args = [FAKE_CLAUDE_MULTITICKET];
  plan.cwd = state;

  const { restore, calls } = mockFetch({
    'POST /api/workspaces/ws-1/agents/log': { id: 'log-1' },
    'POST /api/workspaces/ws-1/agents/log/log-1/cycles': { id: 'cycle-1' },
  });
  t.after(restore);

  const emit = new Emitter({ route: 'proj', cycleId: 'c1', console: () => {} });
  emit.enter('agent', 'qa');
  const result = await spawnAgent(plan, emit);
  assert.equal(result.code, 0);

  const logCall = calls[0]!;
  assert.equal((logCall.body as any).ticketReference, 'ISSUE-621');

  // The sidecar records both, so a post-mortem can see the poll hint AND
  // what actually won, not just the final answer.
  const meta = JSON.parse(readFileSync(`${plan.streamPath}.meta.json`, 'utf8'));
  assert.equal(meta.ticket, 'ISSUE-430');
  assert.equal(meta.attributedTicket, 'ISSUE-621');
});

test('spawnAgent falls back to the poll hint when the transcript never names a ticket', async (t) => {
  const { home, state, ship } = rig();
  const route = {
    route: 'test/proj', dir: '/tmp/proj', baseUrl: 'https://example.test', promptsDir: join(home, 'prompts'),
    resolved: { workspaceId: 'ws-1' },
  } as any;
  const plan = planAgentRun({
    role: 'dev', route, ship: { agent: { bin: 'node', model: 'claude-sonnet-5' }, userAgent: 'crew-test' } as any,
    stateDir: state, roster: 'R', environment: 'ENV', apiKey: 'k', cycle: 'c1', ticket: 'ISSUE-401',
  });
  plan.bin = process.execPath;
  plan.args = [FAKE_CLAUDE];   // no ticket mentions, no usage blocks in this fixture
  plan.cwd = state;

  const { restore, calls } = mockFetch({
    'POST /api/workspaces/ws-1/agents/log': { id: 'log-1' },
    'POST /api/workspaces/ws-1/agents/log/log-1/cycles': { id: 'cycle-1' },
  });
  t.after(restore);

  const emit = new Emitter({ route: 'proj', cycleId: 'c1', console: () => {} });
  emit.enter('agent', 'dev');
  await spawnAgent(plan, emit);

  assert.equal((calls[0]!.body as any).ticketReference, 'ISSUE-401');
});

test('spawnAgent warns but still resolves when reporting the agent log fails', async (t) => {
  const { home, state, ship } = rig();
  const route = {
    route: 'test/proj', dir: '/tmp/proj', baseUrl: 'https://example.test', promptsDir: join(home, 'prompts'),
    resolved: { workspaceId: 'ws-1' },
  } as any;
  const plan = planAgentRun({
    role: 'dev', route, ship: { agent: { bin: 'node', model: 'claude-sonnet-5' }, userAgent: 'crew-test' } as any,
    stateDir: state, roster: 'R', environment: 'ENV', apiKey: 'k', cycle: 'c2',
  });
  plan.bin = process.execPath;
  plan.args = [FAKE_CLAUDE];
  plan.cwd = state;

  const { restore } = mockFetch({});   // every call 404s
  t.after(restore);

  const lines: string[] = [];
  const emit = new Emitter({ route: 'proj', cycleId: 'c2', console: (l) => lines.push(l) });
  emit.enter('agent', 'dev');
  const result = await spawnAgent(plan, emit);
  assert.equal(result.code, 0);
  assert.ok(lines.some((l) => l.includes('could not report agent log')));
});

test('spawnAgent never dies on a malformed line, and closes cleanly', async () => {
  const { home, state, route, ship } = rig();
  const plan = planAgentRun({
    role: 'dev', route, ship, stateDir: state, roster: 'R', environment: 'ENV', cycle: 'c2',
  });
  plan.bin = process.execPath;
  plan.args = [FAKE_CLAUDE];
  plan.cwd = state;   // real directory — /tmp/proj (from rig()) does not exist
  const emit = new Emitter({ route: 'proj', cycleId: 'c2', console: () => {} });
  emit.enter('agent', 'dev');
  const result = await spawnAgent(plan, emit);
  assert.equal(result.code, 0);
  assert.ok(existsSync(plan.streamPath));
});

test('spawnAgent survives an agent that exits without reading its prompt — EPIPE on stdin is not a crash (CREW-983)', async () => {
  const { state, route, ship } = rig();
  const plan = planAgentRun({
    role: 'dev', route, ship, stateDir: state, roster: 'R', environment: 'ENV', cycle: 'c3',
  });
  plan.bin = process.execPath;
  // Closes its end of the pipe and leaves at once, the way an agent binary
  // that dies during startup does.
  plan.args = ['-e', 'process.stdin.destroy(); process.exit(3)'];
  plan.cwd = state;
  // Far past the OS pipe buffer, so the write is still in flight when the
  // reader goes away — a small prompt fits in the buffer and never errors.
  plan.prompt = 'x'.repeat(8 * 1024 * 1024);
  const emit = new Emitter({ route: 'proj', cycleId: 'c3', console: () => {} });
  emit.enter('agent', 'dev');
  const result = await spawnAgent(plan, emit);
  assert.equal(result.code, 3);
});

test('spawnAgent on a binary that is not installed rejects as a spawn failure and reports no run', async () => {
  const { state, route } = rig();
  const plan = planAgentRun({
    role: 'dev', route, ship: { agent: { bin: 'claude', model: 'claude-sonnet-5' } } as any,
    stateDir: state, roster: 'R', environment: 'ENV', cycle: 'c1',
  });
  plan.bin = join(state, 'no-such-agent-binary');
  plan.args = [];
  plan.cwd = state;

  const lines: string[] = [];
  const emit = new Emitter({ route: 'proj', cycleId: 'c1', console: (l) => lines.push(l) });
  emit.enter('agent', 'dev');

  await assert.rejects(spawnAgent(plan, emit), (e: unknown) => e instanceof AgentSpawnError);
  // Give the `close` event Node emits after `error` a chance to run: it must
  // not report a run that never happened.
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(!lines.some((l) => l.includes('agent run finished')), lines.join('\n'));
});

// ---- TABL-1716 / CREW-1718: Additional instructions ----

test('personaAdditions follow the local brief after the separator; no additions leaves the prompt and promptSha unchanged', () => {
  const { state, route, ship } = rig();
  const base = { role: 'dev', route, ship, stateDir: state, roster: 'R', environment: 'ENV', cycle: 'c1' } as const;
  const plain = planAgentRun(base);
  const blank = planAgentRun({ ...base, personaAdditions: undefined });
  assert.equal(blank.prompt, plain.prompt);
  assert.equal(blank.promptSha, plain.promptSha);
  const withAdd = planAgentRun({ ...base, personaAdditions: 'HOUSE RULES' });
  assert.ok(withAdd.prompt.includes(`BRIEF dev\n\n\n${PROMPT_ADDITIONS_SEPARATOR}\n\nHOUSE RULES`));
  assert.notEqual(withAdd.promptSha, plain.promptSha);
});

test('personaAdditions follow a diverged prompt, and may include a {{skill:}} marker that expands', () => {
  const { state, route, ship } = rig();
  mkdirSync(join(route.promptsDir, 'skills'), { recursive: true });
  writeFileSync(join(route.promptsDir, 'skills', 'filing.md'), '---\nname: Filing a Ticket\ndescription: d\n---\nFILING BODY\n');
  const plan = planAgentRun({
    role: 'dev', route, ship, stateDir: state, roster: 'R', environment: 'ENV', cycle: 'c1',
    divergedPrompt: 'CUSTOM', personaAdditions: 'see {{skill: Filing a Ticket}}',
  });
  assert.match(plan.prompt, /CUSTOM[\s\S]*Additional instructions from this workspace[\s\S]*FILING BODY/);
  assert.ok(!plan.prompt.includes('{{skill:'));
});

test('spawnAgent relabels stream events with the ticket the run claims, marks the switch, and keeps the hint in the sidecar (CREW-1776)', async () => {
  const { state, route, ship } = rig();
  const plan = planAgentRun({
    role: 'dev', route, ship: { agent: { bin: 'node', model: 'claude-sonnet-5' } } as any,
    stateDir: state, roster: 'R', environment: 'ENV', cycle: 'c1', ticket: 'ISSUE-1764',
  });
  plan.bin = process.execPath;
  plan.args = [FAKE_CLAUDE_CLAIM];
  plan.cwd = state;

  const emit = new Emitter({ route: 'proj', cycleId: 'c1', console: () => {} });
  emit.enter('agent', 'dev');
  const pending = spawnAgent(plan, emit);
  // The sidecar exists before the child exits, with no exit code yet.
  const early = JSON.parse(readFileSync(`${plan.streamPath}.meta.json`, 'utf8'));
  assert.equal(early.exitCode, null);
  assert.equal(early.hint, 'ISSUE-1764');
  assert.equal(early.ticket, 'ISSUE-1764');
  await pending;

  const events = readFileSync(plan.eventsPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const markers = events.filter((e) => e.data.kind === 'ticket');
  assert.equal(markers.length, 1);
  assert.deepEqual([markers[0].data.from, markers[0].data.to], ['ISSUE-1764', 'TABL-1763']);
  const at = events.indexOf(markers[0]);
  for (const e of events.slice(0, at)) assert.equal(e.ticket, 'ISSUE-1764');
  for (const e of events.slice(at)) assert.equal(e.ticket, 'TABL-1763');
  assert.ok(events.slice(at + 1).some((e) => e.data.tool === 'Bash'), 'events after the claim carry the claimed ticket');

  const meta = JSON.parse(readFileSync(`${plan.streamPath}.meta.json`, 'utf8'));
  assert.equal(meta.hint, 'ISSUE-1764');
  assert.equal(meta.ticket, 'TABL-1763');
  assert.equal(meta.exitCode, 0);
  assert.equal(meta.sessionId, 'sess-claim');
});

test('a claim naming only the ISSUE- form of a tagged ticket writes the tag to the sidecar and events (CREW-4021)', async () => {
  const { state, route } = rig();
  const plan = planAgentRun({
    role: 'dev', route, ship: { agent: { bin: 'node', model: 'claude-sonnet-5' } } as any,
    stateDir: state, roster: 'R', environment: 'ENV', cycle: 'c1', ticket: 'TABL-4009',
  });
  plan.bin = process.execPath;
  plan.args = [FAKE_CLAUDE_ISSUE_KEY];
  plan.cwd = state;
  const emit = new Emitter({ route: 'proj', cycleId: 'c1', console: () => {} });
  emit.enter('agent', 'dev');
  await spawnAgent(plan, emit);
  const meta = JSON.parse(readFileSync(`${plan.streamPath}.meta.json`, 'utf8'));
  assert.equal(meta.hint, 'TABL-4009');
  assert.equal(meta.ticket, 'TABL-4009');
  assert.equal(meta.attributedTicket, 'TABL-4009');
  const events = readFileSync(plan.eventsPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(events.filter((e) => e.data.kind === 'ticket').length, 0);
  for (const e of events.filter((x) => x.ticket)) assert.equal(e.ticket, 'TABL-4009');
});

/** A fetch whose Agent Log row post answers `status` (or each queued status in turn) and otherwise succeeds. */
function agentLogStatus(statuses: number[]) {
  const originalFetch = globalThis.fetch;
  let i = 0;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (`${init?.method ?? 'GET'} ${url.pathname}` === 'POST /api/workspaces/ws-1/agents/log') {
      const status = statuses[Math.min(i++, statuses.length - 1)]!;
      return new Response(JSON.stringify(status === 200 ? { id: 'log-1' } : { message: 'no' }), { status });
    }
    return new Response(JSON.stringify({ id: 'x' }), { status: 200 });
  }) as typeof fetch;
  return () => { globalThis.fetch = originalFetch; };
}

async function runWithAgentLog(stateDir: string, home: string, cycle: string) {
  const route = {
    route: 'test/proj', dir: '/tmp/proj', baseUrl: 'https://example.test', promptsDir: join(home, 'prompts'),
    resolved: { workspaceId: 'ws-1' },
  } as any;
  const plan = planAgentRun({
    role: 'dev', route, ship: { agent: { bin: 'node', model: 'claude-sonnet-5' }, userAgent: 'crew-test' } as any,
    stateDir, roster: 'R', environment: 'ENV', apiKey: 'k', cycle,
  });
  plan.bin = process.execPath;
  plan.args = [FAKE_CLAUDE];
  plan.cwd = stateDir;
  const emit = new Emitter({ route: 'proj', cycleId: cycle, console: () => {} });
  emit.enter('agent', 'dev');
  await spawnAgent(plan, emit);
  return new State(stateDir).shipAttention().previous();
}

test('a 4xx Agent Log refusal raises one agent_log_refused item per route, updates its status, and clears on the next accepted report (CREW-2832)', async (t) => {
  const { home, state } = rig();
  const restore = agentLogStatus([403, 403, 401, 200]);
  t.after(restore);

  const first = await runWithAgentLog(state, home, 'c1');
  assert.equal(first.length, 1);
  assert.equal(first[0]!.kind, 'agent_log_refused');
  assert.equal(first[0]!.key, 'agent_log_refused:test-proj');
  assert.match(first[0]!.message, /test-proj: the tracker refused POST \/agents\/log \(403\) for the dev seat/);

  const second = await runWithAgentLog(state, home, 'c2');
  assert.equal(second.length, 1, 'a second refused run does not add another');
  assert.equal(second[0]!.since, first[0]!.since);

  const third = await runWithAgentLog(state, home, 'c3');
  assert.equal(third.length, 1);
  assert.match(third[0]!.message, /\(401\)/, 'a changed status updates the message');

  assert.deepEqual(await runWithAgentLog(state, home, 'c4'), [], 'an accepted report clears it');
});

test('a 502 on the Agent Log post is queued and raises no attention item (CREW-2832)', async (t) => {
  const { home, state } = rig();
  t.after(agentLogStatus([502]));
  assert.deepEqual(await runWithAgentLog(state, home, 'c1'), []);
});

test('a note returned on a cycle batch is written to a streaming harness, framed with its author, and marked delivered (CREW-3118)', async (t) => {
  const { home, state } = rig();
  const route = {
    route: 'test/proj', dir: '/tmp/proj', baseUrl: 'https://example.test', promptsDir: join(home, 'prompts'),
    resolved: { workspaceId: 'ws-1', models: { crew: 'crew-model' }, seats: { dev: 'seat-1' } },
  } as any;
  const plan = planAgentRun({
    role: 'dev', route, ship: { agent: { bin: 'node', model: 'claude-sonnet-5' }, userAgent: 'crew-test' } as any,
    stateDir: state, roster: 'R', environment: 'ENV', apiKey: 'k', cycle: 'c1', ticket: 'CREW-3118',
  });
  assert.equal(plan.acceptsInput, true);
  plan.bin = process.execPath;
  plan.args = [FAKE_CLAUDE_STREAMING, '--input-format', 'stream-json'];
  plan.cwd = state;
  const { restore, calls } = mockFetch({
    'GET /api/data-models/crew-model/records/seat-1': { name: 'Developer agent (Studio)' },
    'POST /api/workspaces/ws-1/agents/log': { id: 'log-1' },
    'GET /api/workspaces/ws-1/members': [{ id: 'u-1', name: 'Brad', email: 'b@example.test' }],
    'POST /api/workspaces/ws-1/agents/log/log-1/cycles': {
      pendingMessages: [{ id: 'm-1', authorId: 'u-1', text: 'use the other branch', occurredAt: '2026-11-08T01:00:00.000Z', deliveryState: 'queued' }],
    },
    'PATCH /api/workspaces/ws-1/agents/log/log-1/messages/m-1': {},
    'GET /api/data-models/agent_log': { id: 'al-1' },
    'GET /api/data-models/al-1': { fields: [] },
    'PATCH /api/workspaces/ws-1/agents/log/log-1': {},
  });
  t.after(restore);

  const emit = new Emitter({ route: 'proj', cycleId: 'c1', console: () => {} });
  emit.enter('agent', 'dev');
  const result = await spawnAgent(plan, emit);
  assert.equal(result.code, 0);

  const stream = readFileSync(plan.streamPath, 'utf8');
  assert.match(stream, /got: Note from Brad \(operator\): use the other branch/);
  assert.doesNotMatch(stream, /no note arrived/);
  const marks = calls.filter((c) => c.key.includes('/messages/'));
  assert.equal(marks.length, 1, 'a note is marked once, however many responses repeat it');
  assert.deepEqual(marks[0]!.body, { deliveryState: 'delivered' });
});

test('notes a run cannot take are carried forward, and every note is marked exactly once (CREW-3118)', async (t) => {
  const { restore, calls } = mockFetch({
    'GET /api/workspaces/ws-1/members': [{ id: 'u-1', name: 'Brad' }],
    'PATCH /api/workspaces/ws-1/agents/log/log-1/messages/m-1': {},
    'PATCH /api/workspaces/ws-1/agents/log/log-1/messages/m-2': {},
  });
  t.after(restore);
  const target = { baseUrl: 'https://example.test', workspaceId: 'ws-1', apiKey: 'k', userAgent: 'crew-test' };
  const written: string[] = [];
  await deliverNotes(target, 'log-1', [
    { id: 'm-1', authorId: 'u-1', text: 'a', occurredAt: null },
    { id: 'm-2', authorId: null, text: 'b', occurredAt: null },
  ], async (text) => { written.push(text); return false; });
  assert.deepEqual(written, ['Note from Brad (operator): a', 'Note from the operator (operator): b']);
  assert.deepEqual(calls.filter((c) => c.key.startsWith('PATCH')).map((c) => c.body), [{ deliveryState: 'carried_forward' }, { deliveryState: 'carried_forward' }]);
});

test('a sandbox run keeps the one-shot stdin, since its prompt may travel by upload (CREW-3118)', () => {
  const { state, route } = rig();
  const sandboxed = planAgentRun({ role: 'dev', route: { ...route, repos: {} }, ship: { agent: { bin: '/bin/echo', model: 'claude-sonnet-5' }, runner: 'sandbox' } as any, stateDir: state, roster: 'R', environment: 'ENV', cycle: 'c1' });
  assert.equal(sandboxed.acceptsInput, undefined);
  assert.ok(!sandboxed.args.includes('--input-format'));
});

test('a ticket with notes waiting gets an "Operator notes since the last run" section and the notes are marked delivered (CREW-3118)', async (t) => {
  const { restore, calls } = mockFetch({
    'GET /api/workspaces/ws-1/agents/log/pending-messages': { messages: [
      { id: 'm-1', agentLogId: 'old-1', authorId: 'u-1', text: 'check the migration', occurredAt: '2026-11-07T23:00:00.000Z', deliveryState: 'carried_forward' },
    ] },
    'GET /api/workspaces/ws-1/members': [{ id: 'u-1', name: 'Brad' }],
    'PATCH /api/workspaces/ws-1/agents/log/old-1/messages/m-1': {},
  });
  t.after(restore);
  const plan = { prompt: 'BRIEF', promptBytes: 5, ticketRecordId: 'rec-1', agentLog: {
    baseUrl: 'https://example.test', workspaceId: 'ws-1', apiKey: 'k', userAgent: 'crew-test',
    tickets: { issuesModelId: 'issues-1' },
  } } as any;
  const out = await withOperatorNotes(plan);
  assert.match(out.prompt, /^BRIEF\n\n## Operator notes since the last run/);
  assert.match(out.prompt, /2026-11-07T23:00:00.000Z — Brad: check the migration/);
  assert.equal(out.promptBytes, Buffer.byteLength(out.prompt));
  assert.deepEqual(calls.find((c) => c.key.startsWith('PATCH'))!.body, { deliveryState: 'delivered' });
  assert.ok(calls.some((c) => c.key === 'GET /api/workspaces/ws-1/agents/log/pending-messages'));
  // No notes: the plan comes back untouched.
  const { restore: r2 } = mockFetch({ 'GET /api/workspaces/ws-1/agents/log/pending-messages': { messages: [] } });
  t.after(r2);
  assert.equal(await withOperatorNotes(plan), plan);
});

test('a note posted over the control socket reaches a live Claude run and is marked delivered; a finished run answers 404 (CREW-3119)', async (t) => {
  const { home, state } = rig();
  const route = {
    route: 'test/proj', dir: '/tmp/proj', baseUrl: 'https://example.test', promptsDir: join(home, 'prompts'),
    resolved: { workspaceId: 'ws-1', models: { crew: 'crew-model' }, seats: { dev: 'seat-1' } },
  } as any;
  const plan = planAgentRun({
    role: 'dev', route, ship: { agent: { bin: 'node', model: 'claude-sonnet-5' }, userAgent: 'crew-test' } as any,
    stateDir: state, roster: 'R', environment: 'ENV', apiKey: 'k', cycle: 'c1', ticket: 'CREW-3119',
  });
  plan.bin = process.execPath;
  plan.args = [FAKE_CLAUDE_STREAMING, '--input-format', 'stream-json'];
  plan.cwd = state;
  const { restore, calls } = mockFetch({
    'GET /api/data-models/crew-model/records/seat-1': { name: 'Developer agent (Studio)' },
    'POST /api/workspaces/ws-1/agents/log': { id: 'log-1' },
    'POST /api/workspaces/ws-1/agents/log/log-1/messages': { id: 'm-9', authorId: null, text: 'switch branches', occurredAt: null, deliveryState: 'queued' },
    'PATCH /api/workspaces/ws-1/agents/log/log-1/messages/m-9': {},
    'GET /api/workspaces/ws-1/members': [],
    'POST /api/workspaces/ws-1/agents/log/log-1/cycles': {},
    'GET /api/data-models/agent_log': { id: 'al-1' },
    'GET /api/data-models/al-1': { fields: [] },
    'PATCH /api/workspaces/ws-1/agents/log/log-1': {},
  });
  t.after(restore);

  const srv = (await startControlServer({
    stateDir: state, state: new State(state), auth: { verify: async () => 'ok' },
    status: async () => ({ ok: true, doc: {} }), doctor: async () => ({ ok: true, doc: {} }), scheduler: () => ({ accepted: false, detail: 'none' }),
  }))!;
  t.after(() => srv.close());
  const postNote = (run: string, body: unknown) => new Promise<{ status: number; json: any }>((resolve, reject) => {
    const req = httpRequest({ socketPath: srv.path, method: 'POST', path: `/streams/${run}/messages`, headers: { Authorization: 'Bearer x', 'Content-Type': 'application/json' } }, (res) => {
      let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ status: res.statusCode!, json: JSON.parse(b) }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });

  const emit = new Emitter({ route: 'proj', cycleId: 'c1', console: () => {} });
  emit.enter('agent', 'dev');
  const running = spawnAgent(plan, emit);
  const run = basename(plan.streamPath, '.jsonl');
  for (let i = 0; i < 200 && !runInputFor(run)?.agentLogRowId(); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(runInputFor(run)?.agentLogRowId(), 'the run registered for input and has its row');
  assert.equal(readRunSidecar(plan.streamPath)?.acceptsInput, true);

  const ok = await postNote(run, { text: 'switch branches', author: 'Brad' });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json, { cycleId: 'm-9', state: 'delivered', acceptsInput: true });
  assert.equal((await running).code, 0);
  assert.match(readFileSync(plan.streamPath, 'utf8'), /got: Note from Brad \(operator\): switch branches/);
  assert.deepEqual(calls.filter((c) => c.key.includes('/messages/')).map((c) => c.body), [{ deliveryState: 'delivered' }]);
  assert.equal(readRunSidecar(plan.streamPath)?.acceptsInput, false, 'closed with the final result');

  const late = await postNote(run, { text: 'too late' });
  assert.equal(late.status, 404);
  assert.match(late.json.error, /carried forward/);
  assert.equal((await postNote('nope', { text: 'x' })).status, 404);
});
