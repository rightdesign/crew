// CREW-4448: a lane run's worktree takes its symbol service folder with it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Route, Ship } from '../src/config.ts';
import { DEFAULT_CONTRACT } from '../src/contract.ts';
import { guardRunHandoff } from '../src/handoff-guard.ts';
import { attachFilePath, writeAttachFile } from '../src/intel-bridge.ts';
import type { Ticket, Tracker } from '../src/tracker.ts';

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });

/** A checkout with a worktree for ticket 90009 holding nothing beyond origin/main, and its attach file. */
async function endRun(role: 'dev' | 'qa', handoffHook?: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'intel-handoff-')));
  const dir = join(root, 'repo');
  const bare = join(root, 'origin.git');
  sh(root, 'init', '-q', '-b', 'main', dir);
  sh(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base', '--allow-empty');
  sh(root, 'init', '-q', '--bare', bare);
  sh(dir, 'remote', 'add', 'origin', bare);
  sh(dir, 'push', '-q', 'origin', 'main');
  const wt = join(root, 'repo-crew-90009');
  sh(dir, 'worktree', 'add', '-q', '--no-track', '-b', 'crew-90009', wt, 'origin/main');

  const stateDir = join(root, 'state');
  const file = attachFilePath(stateDir, 'ws/proj', '90009');
  writeAttachFile(file, 'http://127.0.0.1:9/mcp');

  const t = {
    id: 'row', issue_id: 'ISSUE-90009', issue_tag: 'CREW-90009', project_issue_prefix: 'CREW',
    status: 'in_progress', assignee_id: 'seat', updated_at: '2026-01-01T00:00:00Z',
  } as Ticket;
  const tracker = {
    contract: DEFAULT_CONTRACT,
    ticket: async () => t,
    claimAffinity: async () => undefined,
    linkColumns: async () => ({ branchUrl: false, prUrl: false, prRef: false }),
    postEvent: async () => {},
  } as Partial<Tracker> as Tracker;
  const route = {
    route: 'ws/proj', dir, repos: {}, repoOverrides: {}, labels: {}, branch: {},
    hooks: handoffHook ? { handoff: handoffHook } : {},
    resolved: { seats: { dev: 'seat', qa: 'seat' } },
  } as Partial<Route> as Route;
  const warnings: string[] = [];
  await guardRunHandoff(route, { name: 'ship', stateDir } as Ship, tracker, role, 'row', { emit: () => {}, warn: (m) => warnings.push(m) });
  return { worktree: existsSync(wt), attach: existsSync(file), warnings };
}

test('a QA run that retires its worktree removes the symbol service folder', async () => {
  const r = await endRun('qa');
  assert.deepEqual([r.worktree, r.attach], [false, false], r.warnings.join('\n'));
});

test('a worktree kept for a handoff hook keeps its symbol service folder', async () => {
  const r = await endRun('qa', 'echo url');
  assert.deepEqual([r.worktree, r.attach], [true, true], r.warnings.join('\n'));
});

test('a run that committed nothing drops the folder with its empty branch', async () => {
  const r = await endRun('dev');
  assert.deepEqual([r.worktree, r.attach], [false, false], r.warnings.join('\n'));
});
