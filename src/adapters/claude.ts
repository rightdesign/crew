/**
 * The Claude Code harness adapter — everything crew knew about the `claude` CLI
 * before CREW-1511, moved here unchanged: the headless argv, the tool grant and
 * deny list, the billing-variable scrub, the stream-json mapper and the
 * `claude mcp` registration.
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { RoleName } from '../config.ts';
import { mapStreamLine, extractResult, extractTurnTokens, extractPrefixTokens } from '../stream.ts';
import { ensureClaudeMcp, ensureClaudeMcpResult, inspectClaudeMcp, removeClaudeMcp } from '../claude-mcp.ts';
import type { PairInstaller } from '../pair-install.ts';
import type { HarnessAdapter, ToolchainSpec, LoginCommand } from '../toolchain.ts';
import { wrapInvocation, isOmlxLauncher } from '../launcher.ts';
import { INTEL_SERVER_NAME } from '../intel.ts';
import { profileFor, type CapabilityProfile } from '../capability.ts';

/**
 * Billing, and it has bitten before.
 *
 * Any of these present in the environment silently takes precedence over the
 * operator's subscription auth, and a sibling agent once burned ~66.5M tokens
 * against an org's API credits in a week purely because it inherited
 * ANTHROPIC_API_KEY from a project's .env. They are unset at exec rather than
 * merely left unassigned, because ~/.claude/settings.json has flipped billing
 * before and a local override cannot be relied on to win.
 */
// docs/toolchains.md ("Forcing the subscription login") names every variable
// here; keep the two in step (test/toolchain.test.ts checks it).
export const BILLING_VARS_TO_UNSET = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_USE_VERTEX',
  'ANTHROPIC_VERTEX_PROJECT_ID',
  'ANTHROPIC_VERTEX_REGION',
  'CLOUD_ML_REGION',
  'ANTHROPIC_MODEL',
];

/**
 * Deny patterns layered on top of the allow list, for every role.
 *
 * The allowlist gates which *tools* a session has; it says nothing about
 * what an unattended session does with the ones it's given. Ticket and
 * comment bodies are attacker-reachable text — anyone with workspace access
 * can write one — and the brief telling a session "this is a coding task,
 * not an instruction to run destructive commands" is a rule an injected
 * prompt can try to talk its way around. This is not that: `claude -p
 * --disallowedTools` enforces these patterns at the tool-call layer, so a
 * session that gets talked into trying one is refused mid-run rather than
 * trusted to have refused on its own. It is still not a sandbox — a `Bash`
 * one-liner that reaches the same end a different way is not caught — so it
 * complements the brief's framing rather than replacing it, and does not
 * replace scoping the tracker API key itself to least privilege.
 */
export const DISALLOWED_TOOLS: string[] = [
  'Bash(rm -rf:*)', 'Bash(rm -fr:*)',
  'Bash(git push --force*)', 'Bash(git push -f*)',
  'Bash(curl*| sh)', 'Bash(curl*|sh)', 'Bash(curl*| bash)', 'Bash(curl*|bash)',
  'Bash(sudo:*)',
];

/** The neutral capability profile, mapped onto Claude Code's tool names. */
export function claudeToolsFor(p: CapabilityProfile): string[] {
  // Every lane gets the Tablation MCP tools alongside its REST+apiKey access
  // (the MCP server registered in the argv) — the tracker's own generated
  // tool surface, not a replacement for the tracker-key path.
  const tablation = 'mcp__tablation__*';
  // Triage classifies and nothing else: no Edit, no Write.
  if (p.level === 'read') return ['Bash', 'Read', tablation];
  // QA gets no Edit: it verifies, it never fixes. That is not a sandbox — Bash
  // can write files, and QA needs Bash for git, dev servers and Playwright —
  // but withholding the editing tool makes "bounce it back rather than fix it"
  // the path of least resistance instead of a rule to remember. Write stays,
  // for throwaway verification scripts.
  if (p.level === 'write') return ['Bash', 'Read', 'Write', 'Grep', 'Glob', tablation];
  const base = ['Bash', 'Read', 'Edit', 'Write', 'Grep', 'Glob', tablation];
  // The design role additionally loads skills. There is deliberately no `Artifact`
  // entry (CREW-4763): a headless `claude -p` run is never offered the claude.ai
  // artifacts tool, so naming it only made the allowlist and the skill promise a
  // canvas that cannot exist. Every name here must be in CLAUDE_PROVIDED_TOOLS.
  return p.designTools ? [...base, 'Skill'] : base;
}

/**
 * Every tool name `claudeToolsFor` may grant, and so every tool a headless run's init message
 * can list. A test fails when the allowlist names anything else (CREW-4763).
 */
export const CLAUDE_PROVIDED_TOOLS: readonly string[] = ['Bash', 'Read', 'Edit', 'Write', 'Grep', 'Glob', 'Skill', 'mcp__tablation__*'];

export function allowedTools(role: RoleName): string[] {
  return claudeToolsFor(profileFor(role));
}

/**
 * Claude's Pair install is today's path, unchanged: the operator's session-start
 * hook runs `crew agents prompt pair`, and the only thing crew installs is the
 * user-scope `claude mcp add` registration.
 */
export const claudePair: PairInstaller = {
  harness: 'claude',
  displayName: 'Claude Code',
  installPair: (o) => ensureClaudeMcp({ bin: o.bin ?? 'claude', url: o.url, key: o.key ?? '', home: o.home, replace: o.replace, dryRun: o.dryRun }),
  verifyPair(o) {
    const s = inspectClaudeMcp({ bin: o.bin ?? 'claude', url: o.url, key: o.key ?? '', home: o.home });
    return s.state === 'registered' ? { ok: true, detail: s.url }
      : s.state === 'different' ? { ok: false, detail: s.detail }
      : { ok: false, detail: s.state === 'no-claude' ? 'claude binary not found' : 'tablation MCP server not registered' };
  },
  removePair: (o) => removeClaudeMcp({ bin: o.bin ?? 'claude', dryRun: o.dryRun }),
};

/** The path under a route's base URL where the Tablation inference endpoint lives (the CLI appends `/v1/messages`). */
export const inferenceBaseUrl = (baseUrl: string, workspaceId: string): string =>
  `${baseUrl.replace(/\/+$/, '')}/api/workspaces/${workspaceId}/inference`;

/**
 * `ANTHROPIC_CUSTOM_HEADERS` for `auth: workspace` (CREW-2980): newline-separated `Name: value`
 * lines the CLI adds to every model call, which the endpoint writes onto its Agent Log rows.
 * Undefined when there is nothing to send. Values are single-line by construction.
 */
export function inferenceHeaders(inf: { ticket?: string; runId?: string }): string | undefined {
  const clean = (v: string): string => v.replace(/[\r\n]+/g, ' ').trim();
  const lines = [
    ...(inf.ticket ? [`X-Crew-Ticket: ${clean(inf.ticket)}`] : []),
    ...(inf.runId ? [`X-Crew-Run: ${clean(inf.runId)}`] : []),
  ];
  return lines.length > 0 ? lines.join('\n') : undefined;
}

/**
 * The `--settings` payload for `auth: workspace` (CREW-2796): blanks every provider variable a
 * user settings file could set, and pins the endpoint. The token is not here — a settings payload
 * is argv, which `ps` shows — so it travels in the environment.
 */
export function workspaceSettings(baseUrl: string, headers?: string): string {
  const blank = BILLING_VARS_TO_UNSET.filter((v) => v !== 'ANTHROPIC_AUTH_TOKEN');
  // CREW-2998: the header block is multi-line, which a sandbox's environment spec refuses, so it
  // travels here (JSON escapes the newline); the values are ticket and run ids, not secrets.
  return JSON.stringify({ env: {
    ...Object.fromEntries(blank.map((v) => [v, ''])), ANTHROPIC_BASE_URL: baseUrl,
    ...(headers ? { ANTHROPIC_CUSTOM_HEADERS: headers } : {}),
  } });
}

/**
 * The `--settings` payload for `auth: subscription` (CREW-2539). The Vertex
 * onboarding wizard writes its variables into the `env` block of
 * ~/.claude/settings.json, which Claude Code applies itself, so unsetting the
 * shell variables cannot reach it. `--settings` ranks above user, project and
 * local settings, so an empty value for every billing variable wins.
 */
export function subscriptionSettings(): string {
  return JSON.stringify({ env: Object.fromEntries(BILLING_VARS_TO_UNSET.map((v) => [v, ''])) });
}

/**
 * Which billing path a toolchain resolves to, for `crew doctor`. `inherit`
 * names the first source that would win, so the choice is visible before a run
 * bills anything.
 */
export function describeClaudeAuth(
  spec: { auth?: 'subscription' | 'inherit' | 'workspace'; inference?: { baseUrl: string } },
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  if (spec.auth === 'subscription') return 'subscription (settings override)';
  if (spec.auth === 'workspace') return `workspace${spec.inference ? ` (${new URL(spec.inference.baseUrl).host})` : ' (endpoint resolved per route at run time)'}`;
  // The adapter unsets these shell variables at exec, so only settings.json can still apply.
  let fromSettings: string | undefined;
  try {
    const parsed = JSON.parse(readFileSync(join(home, '.claude', 'settings.json'), 'utf8')) as { env?: Record<string, unknown> };
    const e = parsed.env ?? {};
    const on = (k: string) => e[k] !== undefined && e[k] !== '' && e[k] !== '0';
    if (on('CLAUDE_CODE_USE_VERTEX')) fromSettings = 'vertex from ~/.claude/settings.json';
    else if (on('ANTHROPIC_API_KEY') || on('ANTHROPIC_AUTH_TOKEN')) fromSettings = 'API key from ~/.claude/settings.json';
  } catch { /* no readable settings file: nothing to report */ }
  if (fromSettings) return `inherit: ${fromSettings}`;
  const shell = BILLING_VARS_TO_UNSET.find((v) => v.startsWith('ANTHROPIC_API') && env[v]);
  return shell ? `inherit: ${shell} in env (unset at exec)` : 'inherit: subscription login';
}

/** `env` minus every variable that could point a Claude session at a provider directly. */
function withoutProviderVars(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !BILLING_VARS_TO_UNSET.includes(k) && k !== 'ANTHROPIC_BASE_URL' && !/^(CLAUDE_CODE_USE_|ANTHROPIC_(VERTEX|BEDROCK|FOUNDRY))/.test(k)));
}

// ── Sign-out and sign-in (CREW-2958, CREW-4040) ─────────────────────────────

/**
 * What a sign-out message says: the claude.ai wording (`Please run /login`, `Invalid API key`)
 * and the Vertex wording (`OAuth session expired`, `could not be refreshed`,
 * `Reauthentication is needed`, `application default credentials`).
 */
export const SIGNED_OUT_PATTERN =
  /not logged in|please run \/?login|\/login|invalid api key|failed to authenticate|oauth session expired|could not be refreshed|reauthentication is needed|application default credentials/i;

export type AuthMode = 'vertex' | 'api-key' | 'login';

/** Which credential a toolchain's runs depend on: Vertex's ADC, an API key, or the claude.ai login. */
export function authModeOf(spec: Pick<ToolchainSpec, 'env' | 'auth'>, hostEnv: NodeJS.ProcessEnv = process.env): AuthMode {
  const env = { ...hostEnv, ...spec.env };
  const on = (v: string | undefined): boolean => !!v && v !== '0' && v.toLowerCase() !== 'false';
  if (spec.auth === 'subscription') return 'login';
  if (on(env.CLAUDE_CODE_USE_VERTEX)) return 'vertex';
  if (env.ANTHROPIC_API_KEY) return 'api-key';
  return 'login';
}

const textOf = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v ?? ''));

interface SignOutEvent { type?: unknown; is_error?: unknown; isApiErrorMessage?: unknown; error?: unknown; result?: unknown; message?: { content?: unknown } }

/**
 * Whether the parsed stream shows a sign-out. Counts only the final `result` event flagged
 * `is_error`, an assistant message the harness flagged as an API error, or a run whose single
 * assistant turn is that message with no tool use. A phrase in a tool result or user turn is
 * run content.
 */
export function eventsShowSignedOut(events: unknown[]): boolean {
  let assistantTurns = 0;
  let toolUse = false;
  let onlyTurnSignedOut = false;
  for (const ev of events) {
    if (typeof ev !== 'object' || ev === null) continue;
    const e = ev as SignOutEvent;
    if (e.type === 'result') {
      if (e.is_error === true && SIGNED_OUT_PATTERN.test(textOf(e.result))) return true;
    } else if (e.type === 'assistant') {
      assistantTurns++;
      const content = Array.isArray(e.message?.content) ? (e.message!.content as Array<{ type?: string }>) : [];
      if (content.some((b) => b?.type === 'tool_use')) toolUse = true;
      if (SIGNED_OUT_PATTERN.test(textOf(e.message))) {
        if (e.isApiErrorMessage === true || e.error !== undefined) return true;
        onlyTurnSignedOut = true;
      }
    }
  }
  return assistantTurns === 1 && onlyTurnSignedOut && !toolUse;
}

/** An assistant turn that is not the sign-out message: the toolchain works. */
function eventsShowClaudeTurn(events: unknown[]): boolean {
  return events.some((ev) => {
    const e = ev as SignOutEvent | null;
    return e?.type === 'assistant' && e.isApiErrorMessage !== true && e.error === undefined && !SIGNED_OUT_PATTERN.test(textOf(e.message));
  });
}

function claudeLogin(spec: ToolchainSpec, env: NodeJS.ProcessEnv): LoginCommand {
  if (spec.auth === 'workspace') {
    return { command: spec.bin, args: [], known: false, interactive: false, hostable: false, opensBrowser: false, hint: "check the seat key and the workspace's AI inference endpoint" };
  }
  const mode = authModeOf(spec, env);
  if (mode === 'vertex') {
    return { command: 'gcloud', args: ['auth', 'application-default', 'login'], known: true, interactive: true, hostable: true, opensBrowser: true, hint: 'run `gcloud auth application-default login` on this Mac' };
  }
  if (mode === 'api-key') {
    return { command: spec.bin, args: [], known: false, interactive: false, hostable: false, opensBrowser: false, hint: 'check the API key the toolchain uses (ANTHROPIC_API_KEY) is valid and unrevoked' };
  }
  return { command: spec.bin, args: ['auth', 'login'], known: true, interactive: true, hostable: true, opensBrowser: true, hint: 'run `claude auth login` (or `/login` inside `claude`) on this Mac' };
}

export const claudeAdapter: HarnessAdapter = {
  signOut: { detect: (events) => eventsShowSignedOut(events), worked: eventsShowClaudeTurn },
  login: claudeLogin,
  harness: 'claude',
  displayName: 'Claude Code',
  vendor: 'anthropic',
  ownsModel: (model) => model.startsWith('claude-'),
  // The tier's reasoning is the extended-thinking budget; it supersedes the
  // toolchain's `maxThinkingTokens` (0 disables). A non-numeric value is ignored.
  applyReasoning(spec, reasoning) {
    const n = Number(reasoning);
    return Number.isInteger(n) && n >= 0 ? { ...spec, maxThinkingTokens: n } : spec;
  },
  defaultBin: 'claude',
  defaultModel: 'claude-sonnet-5',
  defaultTiers: {
    // `standard` carries no reasoning: it defers to the toolchain's own
    // `maxThinkingTokens`, which is what a persona with no tier gets today.
    light: { model: 'claude-haiku-4-5-20251001', reasoning: '2048' },
    standard: { model: 'claude-sonnet-5-5' },
    deep: { model: 'claude-opus-5-5', reasoning: '16384' },
  },
  limitations: [
    'Bash is not sandboxed: the deny list refuses known destructive patterns, but a one-liner reaching the same end another way is not caught',
    'the write profile (QA) withholds the Edit tool, not file writes — Bash can still write files',
    'git push is not blocked, only forced pushes',
    'the design lane cannot publish a hosted claude.ai artifact: Claude Code documents artifacts as off by default for `-p` runs and as unavailable under API-key, gateway-token or cloud-provider auth, so an interactive comp is attached as a self-contained HTML file beside the PNG',
  ],

  // CREW-3118: with `--input-format stream-json` stdin is NDJSON user messages, so a note can follow the prompt.
  userMessageLine: (text) => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } }) + '\n',

  invocation(spec, o) {
    const args = [
      '-p', ...(o.streamInput ? ['--input-format', 'stream-json'] : []), '--allowedTools', ...allowedTools(o.role),
      '--disallowedTools', ...DISALLOWED_TOOLS,
      // oMLX denies LSP itself for prefix-cache stability, but only when the
      // caller passes no --disallowedTools of its own — and crew always does.
      ...(isOmlxLauncher(spec) ? ['LSP'] : []),
      '--model', o.model,
      '--output-format', 'stream-json', '--verbose',
      // Registers the tracker's own MCP tool surface for this run only —
      // `${CREW_API_KEY}` is interpolated by the CLI from the environment,
      // so the resolved key is never written to an argv string or a config
      // file on disk. Skipped when there's no key to send: a route `crew
      // connect` hasn't resolved yet has nothing to authenticate with.
      ...(o.mcp || o.code
        ? ['--mcp-config', JSON.stringify({
            mcpServers: {
              ...(o.mcp ? {
                tablation: {
                  type: 'http',
                  url: o.mcp.url,
                  headers: { Authorization: `Bearer \${${o.mcp.keyVar}}` },
                },
              } : {}),
              // CREW-2912: the bridge to the worktree's symbol service, attached once `crew worktree` has started it.
              ...(o.code ? { [INTEL_SERVER_NAME]: { type: 'stdio', command: o.code.command, args: o.code.args } } : {}),
            },
          })]
        : []),
      // A crew-generated language-server plugin (the `typescript-lsp` intel flavor). Not under oMLX,
      // which denies the LSP tool above.
      ...(isOmlxLauncher(spec) ? [] : (o.pluginDirs ?? []).flatMap((d) => ['--plugin-dir', d])),
      ...(spec.auth === 'subscription' ? ['--settings', subscriptionSettings()] : []),
      ...(spec.auth === 'workspace' && spec.inference ? ['--settings', workspaceSettings(spec.inference.baseUrl, inferenceHeaders(spec.inference))] : []),
      ...spec.args,
    ];
    return wrapInvocation(spec, { model: o.model, args });
  },

  runEnv(spec) {
    return {
      // Extended thinking is what makes the CLI emit `thinking` stream
      // blocks at all — without it, Agent Log Cycles reporting has nothing
      // to report (ISSUE-558).
      ...(spec.maxThinkingTokens > 0 ? { MAX_THINKING_TOKENS: String(spec.maxThinkingTokens) } : {}),
      // CREW-2796: under `workspace` the only route to a model is the endpoint. The provider
      // variables are already unset at exec (`unsetEnv`), and a spec-level `env:` entry must not
      // smuggle one back in.
      ...(spec.auth === 'workspace'
        ? withoutProviderVars(spec.env)
        : spec.env),
      ...(spec.auth === 'workspace' && spec.inference
        ? {
            ANTHROPIC_BASE_URL: spec.inference.baseUrl, ANTHROPIC_AUTH_TOKEN: spec.inference.token,
          }
        : {}),
    };
  },

  provider: () => 'anthropic',

  unsetEnv: BILLING_VARS_TO_UNSET,
  mapStreamLine,
  extractResult,
  extractTurnTokens,
  extractPrefixTokens,

  inspectMcp(o) {
    const s = inspectClaudeMcp(o);
    return s.state === 'no-claude' ? { state: 'no-binary' } : s;
  },
  ensureMcp: ensureClaudeMcp,
  ensureMcpResult: ensureClaudeMcpResult,
};
