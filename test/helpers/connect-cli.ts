/** `crew connect` as a child process against a mock tracker, with a throwaway config and file key store. */
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface CrewRow { id: string; name?: string; email?: string; agent_id?: string; ship_id?: string }

export interface MockOptions {
  /** Keys answered with 401. */
  refuse?: string[];
  /** What a device approval hands back; absent, the person denies it. */
  approve?: { key: string; workspaceId?: string; slug?: string };
  crew?: CrewRow[];
  /** The workspace's full address, when it differs from its slug. */
  path?: string;
}

export interface Mock { url: string; auths: string[]; patches: Array<{ path: string; body: any }>; crew: CrewRow[]; close(): Promise<void> }

export async function mockTracker(o: MockOptions): Promise<Mock> {
  const auths: string[] = [];
  const patches: Mock['patches'] = [];
  const crew: CrewRow[] = [{ id: 'h1', name: 'Me', email: 'me@x.test' }, ...(o.crew ?? [])];
  let made = 0;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const u = new URL(req.url ?? '/', 'http://x');
      const path = u.pathname.replace(/^\/api/, '');
      const send = (status: number, json: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(json));
      };
      if (path === '/auth/device/authorize') return send(200, { deviceCode: 'dc', userCode: 'ABCD-1234', verificationUri: 'http://v', verificationUriComplete: 'http://v?c=ABCD-1234', expiresIn: 60, interval: 0 });
      if (path === '/auth/device/token') {
        if (!o.approve) return send(400, { error: 'access_denied' });
        const slug = o.approve.slug ?? 'ws';
        return send(200, {
          apiKey: { key: o.approve.key, createdAt: '2026-12-08T00:00:00.000Z' },
          workspace: { id: o.approve.workspaceId ?? 'w1', slug, name: slug },
          identity: { id: 'me1', email: 'me@x.test' },
        });
      }
      const auth = String(req.headers.authorization ?? '');
      auths.push(auth);
      if ((o.refuse ?? []).some((k) => auth === `Bearer ${k}`)) return send(401, { message: 'Unauthorized' });
      if (path === '/workspaces/ws') return send(200, { id: 'w1', slug: 'ws', name: 'WS', ...(o.path ? { path: o.path } : {}) });
      if (path === '/auth/me') return send(200, { role: 'WORKSPACE_ADMIN', email: 'me@x.test', id: 'me1', name: 'Me' });
      const project = { id: 'p-issues', slug: 'issues', name: 'ISSUES' };
      if (path === '/projects') return send(200, [project]);
      if (/^\/projects\/(issues|p-issues)$/.test(path)) return send(200, project);
      if (path === '/data-models') return send(200, ['Issues', 'Comments', 'Crew', 'Ships'].map((n) => ({ id: `p:${n}`, name: n })));
      if (path === '/data-models/agents') return send(200, { id: 'agents-model' });
      if (path === '/data-models/agents-model/records') return send(200, ['Developer', 'Design', 'QA', 'Triage', 'Pair'].map((n) => ({ id: `agent-${n}`, name: n })));
      if (/:Issues\/events$/.test(path) || path === '/views') return send(200, []);
      if (/:(Issues|Ships|Crew)$/.test(path)) return send(200, { fields: [] });
      if (/:Ships\/records$/.test(path)) return req.method === 'POST' ? send(200, { id: 'ship1' }) : send(200, []);
      if (/:Crew\/records$/.test(path)) {
        if (req.method !== 'POST') return send(200, crew);
        const row = { ...JSON.parse(body), id: `new-${++made}` };
        crew.push(row);
        return send(200, row);
      }
      if (/\/records\//.test(path)) {
        if (req.method === 'PATCH') patches.push({ path, body: JSON.parse(body) });
        return send(200, {});
      }
      return send(404, { path });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    auths, patches, crew, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

export interface Ship { dir: string; configPath: string; stateDir: string }

/** A crew.yaml with the given `routes:` entries, a file key store, and its state under the temp directory. */
export function tempShip(_url: string, routes: string): Ship {
  const dir = mkdtempSync(join(tmpdir(), 'crew-connect-'));
  const stateDir = join(dir, 'state');
  const configPath = join(dir, 'crew.yaml');
  writeFileSync(join(dir, 'claude'), '#!/bin/sh\nexit 1\n');
  chmodSync(join(dir, 'claude'), 0o755);
  writeFileSync(configPath, `ship:\n  name: s\n  platform: macos\n  secretStore: file\n  stateDir: ${stateDir}\n  agent:\n    bin: ${join(dir, 'claude')}\nroutes:\n${routes}`);
  return { dir, configPath, stateDir };
}

export interface Run { code: number | null; events: Array<Record<string, any>>; stdout: string; stderr: string }

/** `security` replaces the body of the `security` stub, which by default refuses everything. */
export async function runConnect(args: string[], ship: Ship, security = 'exit 1'): Promise<Run> {
  const stubs = join(ship.dir, 'stubs');
  mkdirSync(stubs, { recursive: true });
  // No real keychain or Docker: see connect-json.test.ts (CREW-2524, CREW-2544).
  for (const name of ['security', 'secret-tool', 'docker']) {
    writeFileSync(join(stubs, name), `#!/bin/sh\n${name === 'security' ? security : 'exit 1'}\n`);
    chmodSync(join(stubs, name), 0o755);
  }
  const child = spawn(process.execPath, ['--experimental-strip-types', join(import.meta.dirname, '..', '..', 'src', 'cli.ts'), 'connect', ...args], {
    env: { PATH: `${stubs}:${process.env.PATH ?? ''}`, HOME: ship.dir, CREW_CONFIG: ship.configPath, NODE_NO_WARNINGS: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = ''; let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  const watchdog = setTimeout(() => { stderr += '\n[child killed after 45s]'; child.kill('SIGKILL'); }, 45000);
  const code = await new Promise<number | null>((r) => child.on('close', r));
  clearTimeout(watchdog);
  const events = stdout.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l) as Record<string, any>);
  return { code, events, stdout, stderr };
}

export const names = (r: Run) => r.events.map((e) => e.event as string);

export const connectArgs = (target: string, url: string, extra: string[] = []) =>
  [target, '--base-url', url, '--json', '--no-wizard', '--no-mcp', '--no-agents-sync', ...extra];
