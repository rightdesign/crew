/**
 * The symbol service a repository's `intel` hook starts (EPIC-078, CREW-2872).
 *
 * Two plain functions, so the periscope path and the lane-run registration
 * (CREW-2912) share them without change:
 *  - `probeIntel` runs the hook in a worktree, takes the last stdout line as the
 *    service's URL and asks it to initialize over MCP until it answers or the
 *    startup budget runs out. It never throws: a failure is a one-line reason.
 *  - `codeToolsParagraph` is the brief's "Code tools" text for each outcome.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HookResult } from './periscope-cmd.ts';

/**
 * The built-in `hooks.intel` flavors (CREW-2914). The one table both tickets and
 * `docs/REPO_SPEC.md` read from: a bare flavor name in place of a command.
 * `prerequisites` are binaries `crew doctor` expects on PATH, with the install line.
 */
/**
 * `<stateDir>/intel/<route>/<ticket>`: everything crew keeps for one worktree's symbol service
 * (attach file, Serena project folder, per-run settings), removed with the worktree. `ticket` is
 * the `issue_id` number, or `main` for the main checkout's index. `012` and `12` are one ticket:
 * a start passes the number, other callers the zero-padded `issue_id` digits (CREW-4388, CREW-4448).
 * A route's `/` stays a directory level.
 */
export function intelDir(stateDir: string, route: string, ticket: string): string {
  const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, '_');
  return join(stateDir, 'intel', ...route.split('/').map(safe), safe(ticket.replace(/^0+(?=\d)/, '')));
}

/** Removes a worktree's intel folder; the main-checkout index is untouched. Never throws: the folder is state, not the worktree. */
export function removeIntelDir(stateDir: string, route: string, ticket: string): void {
  if (ticket === 'main') return;
  try { rmSync(intelDir(stateDir, route, ticket), { recursive: true, force: true }); } catch { /* best effort */ }
}

export const INTEL_FLAVORS = {
  serena: {
    summary: 'crew runs a Serena symbol service per worktree, seeded from the main checkout\'s index',
    prerequisites: [
      { bin: 'uv', install: 'install uv (https://docs.astral.sh/uv/)' },
      { bin: 'serena', install: 'uv tool install -p 3.13 serena-agent' },
    ],
    implemented: true,
  },
  'typescript-lsp': {
    summary: 'the Claude harness\'s own LSP tool serves the repository through a crew-generated language-server plugin (Claude only)',
    // Checked against the main checkout's node_modules/.bin, then PATH, by `lspBinaryFound`.
    prerequisites: [] as Array<{ bin: string; install: string }>,
    implemented: true,
  },
} as const;

/**
 * The language-server definitions behind the harness-specific `*-lsp` flavors
 * (CREW-2916), copied from the official Claude Code code-intelligence plugins
 * so a run never depends on user-scope plugin state or marketplace reachability.
 * A further language is one row here plus its `INTEL_FLAVORS` entry.
 */
export const LSP_SERVERS = {
  'typescript-lsp': {
    bin: 'typescript-language-server',
    args: ['--stdio'],
    install: 'npm install -D typescript-language-server typescript',
    extensionToLanguage: {
      '.ts': 'typescript', '.tsx': 'typescriptreact', '.js': 'javascript', '.jsx': 'javascriptreact',
      '.mts': 'typescript', '.cts': 'typescript', '.mjs': 'javascript', '.cjs': 'javascript',
    },
  },
} as const;

export type LspFlavor = keyof typeof LSP_SERVERS;

/** The `*-lsp` flavor a `hooks.intel` value names, or undefined. */
export function lspFlavor(script: string | undefined): LspFlavor | undefined {
  const f = intelFlavor(script);
  return f && Object.prototype.hasOwnProperty.call(LSP_SERVERS, f) ? (f as LspFlavor) : undefined;
}

const lspLocalBin = (mainCheckout: string, flavor: LspFlavor): string => join(mainCheckout, 'node_modules', '.bin', LSP_SERVERS[flavor].bin);

/** Whether the flavor's server is in the main checkout's `node_modules/.bin` or on PATH; `crew doctor` reports a repository where it is neither. */
export function lspBinaryFound(flavor: LspFlavor, mainCheckout: string, onPath: (bin: string) => boolean): boolean {
  return existsSync(lspLocalBin(mainCheckout, flavor)) || onPath(LSP_SERVERS[flavor].bin);
}

/**
 * Writes `<stateDir>/intel/plugins/<flavor>/` (a plugin directory the Claude
 * harness loads with `--plugin-dir`) and returns its path. `command` is the
 * repository's own server through `${CLAUDE_PROJECT_DIR}`, which the harness
 * resolves, when the main checkout has one, else the bare name from PATH. The
 * files are rewritten only when their content changed, so a run never touches
 * them needlessly.
 */
export function ensureLspPlugin(stateDir: string, flavor: LspFlavor, mainCheckout: string): string {
  const def = LSP_SERVERS[flavor];
  const dir = join(stateDir, 'intel', 'plugins', flavor);
  const command = existsSync(lspLocalBin(mainCheckout, flavor)) ? `\${CLAUDE_PROJECT_DIR}/node_modules/.bin/${def.bin}` : def.bin;
  for (const [rel, text] of lspPluginFiles(flavor, command)) {
    const path = join(dir, rel);
    let old: string | undefined;
    try { old = readFileSync(path, 'utf8'); } catch { /* not written yet */ }
    if (old === text) continue;
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, text);
  }
  return dir;
}

/** The plugin directory's files, relative path to content, for a server `command`. */
export function lspPluginFiles(flavor: LspFlavor, command: string): Array<[string, string]> {
  const def = LSP_SERVERS[flavor];
  const files: Array<[string, unknown]> = [
    [join('.claude-plugin', 'plugin.json'), { name: `crew-${flavor}`, version: '1.0.0', description: `Language server for the ${flavor} intel flavor, generated by crew` }],
    ['.lsp.json', { [def.bin]: { command, args: [...def.args], extensionToLanguage: def.extensionToLanguage } }],
  ];
  return files.map(([rel, doc]) => [rel, `${JSON.stringify(doc, null, 2)}\n`]);
}

/**
 * Where a sandbox run's plugin directory lives (CREW-2922) and its files. A sandbox has no
 * state directory of crew's, so the files are written into it at create time; the server is the
 * clone's own, through `${CLAUDE_PROJECT_DIR}`, which the harness resolves to the clone. Whether the
 * clone has `node_modules` yet is a run-time fact (`setup` installs it), so there is no existence check.
 */
export const SANDBOX_INTEL_DIR = '/sandbox/.crew/intel';
export function sandboxLspPlugin(flavor: LspFlavor): { dir: string; files: Array<{ path: string; content: string }> } {
  const dir = `${SANDBOX_INTEL_DIR}/plugins/${flavor}`;
  const command = `\${CLAUDE_PROJECT_DIR}/node_modules/.bin/${LSP_SERVERS[flavor].bin}`;
  return { dir, files: lspPluginFiles(flavor, command).map(([rel, content]) => ({ path: `${dir}/${rel}`, content })) };
}

/** The brief's "Code tools" paragraph for an `*-lsp` flavor. `harness` is the one running the session; `omlx` says its launcher denies the LSP tool. */
export function lspToolsParagraph(harness: string, omlx = false): string {
  if (harness !== 'claude') return 'No symbol service is available for this harness: this repository\'s `intel` flavor serves only the Claude Code harness\'s own LSP tool.';
  if (omlx) return 'The harness\'s LSP tool is off for this launcher, so no symbol service is available for this run.';
  return 'The harness\'s `LSP` tool is active for this repository\'s TypeScript and JavaScript files (.ts .tsx .js .jsx .mts .cts .mjs .cjs). It offers definition, references, hover, file symbols, workspace symbol search, implementations and call hierarchy, read-only; diagnostics arrive after each edit.';
}

export type IntelFlavor = keyof typeof INTEL_FLAVORS;

/** The flavor a `hooks.intel` value names, or undefined when it is a command. */
export function intelFlavor(script: string | undefined): IntelFlavor | undefined {
  const w = script?.trim();
  return w && Object.prototype.hasOwnProperty.call(INTEL_FLAVORS, w) ? (w as IntelFlavor) : undefined;
}

/**
 * Whether a lane run registers the `code` stdio bridge (CREW-2912) for this `hooks.intel`
 * value: a command or the `serena` flavor yes; nothing declared or `typescript-lsp` no, since
 * that flavor is loaded by the harness at launch and needs no attach step.
 */
export function wantsCodeBridge(script: string | undefined): boolean {
  return !!script?.trim() && intelFlavor(script) !== 'typescript-lsp';
}

/** What a service must offer for the brief to promise it. */
export const INTEL_MINIMUM_TOOLS = [
  'find symbols by name',
  'references to a symbol',
  'a symbol\'s definition',
  'a file\'s symbol outline',
] as const;

/** The name the service is registered under beside the tracker. */
export const INTEL_SERVER_NAME = 'code';

export type IntelOutcome =
  | { state: 'ready'; url: string; tools: string[] }
  | { state: 'absent' }
  | { state: 'failed'; reason: string };

export interface IntelProbeDeps {
  /** Runs the repository's `intel` hook in the worktree; null when it declares none. */
  runHook(env: Record<string, string>): Promise<HookResult | null>;
  /** `fetch`, injectable for tests. */
  fetch?: typeof fetch;
  sleep?(ms: number): Promise<void>;
  now?(): number;
}

const lastUrl = (output: string): string | undefined => {
  const last = output.split('\n').map((l) => l.trim()).filter(Boolean).pop();
  return last && /^https?:\/\/\S+$/i.test(last) ? last : undefined;
};

const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim().slice(0, 200);

/** A JSON-RPC reply from a Streamable HTTP endpoint: plain JSON, or the first `data:` event of an SSE stream. */
async function rpcResult(res: Response): Promise<unknown> {
  const text = await res.text();
  const body = (res.headers.get('content-type') ?? '').includes('text/event-stream')
    ? text.split('\n').find((l) => l.startsWith('data:'))?.slice(5).trim() ?? ''
    : text;
  const msg = JSON.parse(body) as { result?: unknown; error?: { message?: string } };
  if (msg.error) throw new Error(msg.error.message ?? 'MCP error');
  return msg.result;
}

/** `signal` bounds the whole attempt, body reads included, so a service that accepts and never replies cannot outlive the startup budget. */
async function initializeAndList(url: string, f: typeof fetch, signal: AbortSignal): Promise<string[]> {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  const init = await f(url, {
    method: 'POST', headers, signal,
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'crew', version: '0' } },
    }),
  });
  if (!init.ok) throw new Error(`initialize answered ${init.status}`);
  await rpcResult(init);
  const session = init.headers.get('mcp-session-id');
  const sessionHeaders = session ? { ...headers, 'mcp-session-id': session } : headers;
  await f(url, { method: 'POST', headers: sessionHeaders, signal, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })
    .then((r) => r.body?.cancel()).catch(() => {});
  const list = await f(url, { method: 'POST', headers: sessionHeaders, signal, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) });
  if (!list.ok) throw new Error(`tools/list answered ${list.status}`);
  const result = (await rpcResult(list)) as { tools?: Array<{ name?: unknown }> } | undefined;
  return (result?.tools ?? []).map((t) => String(t.name)).filter(Boolean);
}

/**
 * Starts the service and waits for it. `env` is what the hook should see
 * (`ports` output, `CREW_TICKET`, `CREW_BRANCH`). A repository with no hook is
 * `absent`; every other problem is `failed` with a one-line reason.
 */
export async function probeIntel(deps: IntelProbeDeps, env: Record<string, string>, startupSeconds: number): Promise<IntelOutcome> {
  let ran: HookResult | null;
  try {
    ran = await deps.runHook(env);
  } catch (e) {
    return { state: 'failed', reason: `the intel hook could not run: ${oneLine((e as Error).message)}` };
  }
  if (!ran) return { state: 'absent' };
  if (ran.code !== 0) return { state: 'failed', reason: `the intel hook exited ${ran.code}${ran.output.trim() ? `: ${oneLine(ran.output.trim().split('\n').pop() ?? '')}` : ''}` };
  const url = lastUrl(ran.output);
  if (!url) return { state: 'failed', reason: 'the intel hook printed no URL as its last line' };

  const f = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const deadline = now() + startupSeconds * 1000;
  let last = 'no answer';
  for (;;) {
    try {
      const tools = await initializeAndList(url, f, AbortSignal.timeout(Math.max(1, deadline - now())));
      return { state: 'ready', url, tools };
    } catch (e) {
      last = oneLine((e as Error).message);
    }
    if (now() >= deadline) break;
    await sleep(500);
  }
  return { state: 'failed', reason: `${url} did not answer an MCP initialize within ${startupSeconds}s (${last})` };
}

/** The brief's "Code tools" paragraph for an outcome. `server` is the name it was registered under. */
export function codeToolsParagraph(outcome: IntelOutcome, server: string = INTEL_SERVER_NAME): string {
  if (outcome.state === 'absent') return 'No symbol service is available for this repository.';
  if (outcome.state === 'failed') return `The symbol service did not start (${outcome.reason}), so none is available for this run.`;
  return [
    `The \`${server}\` MCP server serves this repository's symbols from its language server. It offers at least: ${INTEL_MINIMUM_TOOLS.join('; ')}.`,
    `Tools it advertised: ${outcome.tools.length ? outcome.tools.map((t) => `\`${t}\``).join(', ') : '(none listed)'}.`,
  ].join(' ');
}
