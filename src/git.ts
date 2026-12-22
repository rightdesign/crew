/**
 * The git the crew needs, and nothing more.
 *
 * Isolated so the release phase can be tested against a scratch repository
 * rather than against anyone's real one, and so every git invocation is in
 * one place when it comes to auditing what the crew can do to a checkout.
 */

import { execFileSync, execFile } from 'node:child_process';
import {
  existsSync, mkdirSync, openSync, closeSync, writeSync, statSync, unlinkSync, readFileSync, writeFileSync,
  readdirSync, rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, basename, join } from 'node:path';
import { forgeDescriptorFor, normalizeForgeHost } from './forges.ts';
import { remoteOf, execRemoteSync } from './remote-dir.ts';
import { sleepSync } from './sleep-sync.ts';

export class GitError extends Error {}

/**
 * One git call. A directory that is a clone inside a release sandbox (CREW-2940,
 * `remote-dir.ts`) runs the same argv there; anything else is a host `git`.
 * `input` is piped to stdin.
 */
function execGit(cwd: string, args: string[], input?: string, timeout?: number): string {
  const hit = remoteOf(cwd);
  if (hit) return execRemoteSync(hit, ['git', ...args], { input });
  return execFileSync('git', args, {
    cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...(timeout ? { timeout, killSignal: 'SIGKILL' as const } : {}),
    ...(input === undefined ? { stdio: ['ignore', 'pipe', 'pipe'] as const } : { input }),
  });
}

/**
 * An `execFileSync` error stream as text. `stderr`/`stdout` are Buffers on any
 * call that omits `encoding: 'utf8'`; a bare `.trim()` on one threw a
 * TypeError that replaced git's real message (CREW-1414).
 */
export function streamText(x: unknown): string {
  return String(x ?? '').trim();
}

/**
 * The same call without the trailing `.trim()`.
 *
 * `git()` trims because almost every caller wants one clean value — a sha, a
 * branch name, a tag. `git status --porcelain` is the exception: its first two
 * characters ARE data, and for a worktree-only change the first of them is a
 * space. Trimming ate it, which shifted the whole line left and silently
 * removed the first character of the first filename — `.crew.yaml` was
 * reported as `crew.yaml`, a file that does not exist.
 */
export function gitRaw(cwd: string, args: string[]): string {
  try {
    return execGit(cwd, args);
  } catch (e) {
    const err = e as { stderr?: unknown; stdout?: unknown; message: string };
    const why = [err.stderr, err.stdout].map(streamText).filter(Boolean).join(' / ');
    throw new GitError(`git ${args.join(' ')}: ${why || err.message.trim()}`);
  }
}

/**
 * `timeoutMs` kills a git that has stopped answering (CREW-4072). The call is
 * synchronous, so a hung child freezes the whole process, and for the periscope
 * MCP server that is every in-flight request, not just the one that asked.
 */
export function git(cwd: string, args: string[], timeoutMs?: number): string {
  try {
    return execGit(cwd, args, undefined, timeoutMs).trim();
  } catch (e) {
    // stdout matters as much as stderr here: git reports several failures
    // there, "nothing to commit, working tree clean" among them. Reading only
    // stderr produced a bare "Command failed" with no cause, which is what
    // made a stalled release phase so hard to read.
    const err = e as { stderr?: unknown; stdout?: unknown; message: string };
    const why = [err.stderr, err.stdout].map(streamText).filter(Boolean).join(' / ');
    throw new GitError(`git ${args.join(' ')}: ${why || err.message.trim()}`);
  }
}

/** Non-throwing, for the many "does this ref exist" questions. */
export function gitOk(cwd: string, args: string[]): string | null {
  try { return git(cwd, args); } catch { return null; }
}

/**
 * Whether the `git` first on `env.PATH` can run at all (CREW-3332).
 *
 * `gitOk` collapses every failure to null, so a git that cannot execute (the
 * macOS `/usr/bin/git` shim with no working developer tools) looks the same as
 * "not a repository" and `crew repos add` blamed the folder. `git --version`
 * needs no repository, so a failure here is the binary's own, and `detail` is
 * the error text the user needs.
 */
export function probeGit(env: NodeJS.ProcessEnv = process.env): { ok: true; version: string } | { ok: false; detail: string } {
  try {
    const out = execFileSync('git', ['--version'], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] });
    return { ok: true, version: out.trim() };
  } catch (e) {
    const err = e as { stderr?: unknown; stdout?: unknown; message: string };
    const why = [err.stderr, err.stdout].map(streamText).filter(Boolean).join(' / ');
    return { ok: false, detail: why || err.message.trim() };
  }
}

/** The committer date (strict ISO 8601) of `sha`, or null when it can't be read (unknown sha, no checkout). */
export function commitDate(cwd: string, sha: string): string | null {
  const out = gitOk(cwd, ['show', '-s', '--format=%cI', sha]);
  if (!out) return null;
  const t = new Date(out);
  return Number.isNaN(t.getTime()) ? null : t.toISOString();
}

export const currentBranch = (cwd: string): string => git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
export const headSha = (cwd: string): string => git(cwd, ['rev-parse', 'HEAD']);

export interface WorkingTreeChange { code: string; path: string; untracked: boolean }

export function status(cwd: string): WorkingTreeChange[] {
  // Raw, not trimmed: see gitRaw. The two-character status code is positional,
  // so leading whitespace on the first line is significant.
  return gitRaw(cwd, ['status', '--porcelain'])
    .split('\n')
    .filter((l) => l.length > 3)
    .map((l) => ({
      code: l.slice(0, 2),
      path: l.slice(3),
      untracked: l.startsWith('??'),
    }));
}

/** Branches matching a prefix, e.g. `issue-`. */
export function branches(cwd: string, pattern: string): string[] {
  const out = git(cwd, ['branch', '--list', pattern, '--format=%(refname:short)']);
  return out ? out.split('\n').filter(Boolean) : [];
}

/**
 * The existing branch for a ticket.
 *
 * Takes the repo's own naming templates (docs/REPO_SPEC.md) rather than
 * assuming `issue-<number>`: an org may use `feature/{key}` or
 * `bc/issue-{number}-{slug}` and the crew has to find what it created.
 *
 * Candidates are tried in order and the FIRST existing branch wins:
 *
 *  - the rendered template, exactly;
 *  - the same with the number unpadded, since `ISSUE-045` may have produced
 *    `issue-045` or `issue-45` depending on when it was created;
 *  - a `{slug}` template rendered as a prefix glob, because the title may
 *    have been edited since the branch was cut and the slug no longer
 *    matches — the branch is still the ticket's. Only when the number, key or
 *    tag comes before `{slug}`; otherwise the exact name is all there is.
 */
export function branchForIssue(
  cwd: string,
  issueKey: string,
  templates: { name: string; push?: string } = { name: 'issue-{number}' },
  render: (t: string) => string = (t) => t.replace(/\{number\}/g, issueKey.replace(/^\D+/, '')),
): string | null {
  for (const c of branchCandidates(issueKey, templates, render)) {
    const found = branches(cwd, c);
    if (found.length) return found[0]!;
  }
  return null;
}

/**
 * The names (or prefix globs) a ticket's branch may carry, best first. Shared
 * by the local and the remote lookup so the two can never disagree about what
 * counts as "this ticket's branch" — a ship that names branches `issue-N` and
 * one that names them `<tag>-N` must resolve to the same remote branch
 * (CREW-1364).
 */
export function branchCandidates(
  issueKey: string,
  templates: { name: string; push?: string },
  render: (t: string) => string,
): string[] {
  const num = issueKey.replace(/^\D+/, '');
  const unpadded = String(Number.parseInt(num, 10));
  const candidates: string[] = [];
  for (const template of [templates.name, templates.push].filter(Boolean) as string[]) {
    const exact = render(template);
    candidates.push(exact);
    if (num !== unpadded) candidates.push(exact.replace(num, unpadded));
    // The slug may have drifted; match on everything before it, but only when
    // that names the ticket and ends it: `feature/*` is every ticket's branch,
    // and `feature/1*` is also ticket 12's (CREW-4399).
    if (template.includes('{slug}')) {
      const head = template.slice(0, template.indexOf('{slug}'));
      if (/\{(number|key|tag|issue)\}[^0-9{}]/.test(head)) candidates.push(`${render(head)}*`);
    }
  }
  // ISSUE-969: a repo's default template now depends on whether the TICKET
  // carries a project tag (`effectiveBranchTemplate`), not only on the repo
  // — so a ticket cut before the workspace adopted tags, or one with no tag
  // at all, may still be sitting on the plain `issue-{number}` branch even
  // though today's default for a *tagged* sibling ticket in the same repo
  // is `{prefix}-{number}`. Tried last, and only when not already covered
  // by the templated candidates above.
  candidates.push(`issue-${num}`);
  if (num !== unpadded) candidates.push(`issue-${unpadded}`);
  return [...new Set(candidates)];
}

/**
 * The ticket's branch as `<remote>` has it (from the last fetch), by its
 * short name — `tabl-1359`, not `origin/tabl-1359`.
 *
 * The other half of `branchForIssue`: a branch built on another ship exists
 * here only as a remote-tracking ref until something materializes it
 * (CREW-1364). Same candidates, same order; the first hit wins.
 */
export function remoteBranchForIssue(
  cwd: string,
  remote: string,
  issueKey: string,
  templates: { name: string; push?: string } = { name: 'issue-{number}' },
  render: (t: string) => string = (t) => t.replace(/\{number\}/g, issueKey.replace(/^\D+/, '')),
): string | null {
  const prefix = `refs/remotes/${remote}/`;
  for (const c of branchCandidates(issueKey, templates, render)) {
    const out = gitOk(cwd, ['for-each-ref', '--format=%(refname)', `${prefix}${c}`]);
    const hit = out?.split('\n').filter((r) => r.startsWith(prefix) && r !== `${prefix}HEAD`)[0];
    if (hit) return hit.slice(prefix.length);
  }
  return null;
}

/**
 * Make `branch` exist locally, level with `<remote>/<branch>`.
 *
 * - No local branch: create one tracking the remote's.
 * - A local branch strictly behind the remote: fast-forward it. When a
 *   worktree holds it, `fetch <remote> b:b` is refused by git, so the
 *   worktree itself is fast-forwarded — but only when it is clean. A dirty
 *   or mid-merge worktree is not ours to move.
 * - Diverged or ahead: left alone. Diverged while a worktree holds it is
 *   reported as a `problem` (CREW-1758).
 * - Unless the local branch holds nothing but commits already on `baseRef`
 *   (CREW-2528): a ticket branch cut fresh from the base and never committed
 *   to is not ticket work, so it is reset to the remote tip (a clean holder
 *   worktree is reset in place; a dirty one is a `problem`).
 *
 * `problem` is set when the local branch is behind the remote and could not
 * be moved, or has diverged from it in a worktree. That is never silent: a release that squashes a stale local ref
 * merges something nobody verified (CREW-1636). Callers must not treat
 * `exists` as "current" when `problem` is present.
 */
export function levelRemoteBranch(
  cwd: string, remote: string, branch: string, baseRef?: string,
): { exists: boolean; problem?: string; reset?: string } {
  const local = gitOk(cwd, ['rev-parse', '-q', '--verify', `refs/heads/${branch}`]);
  if (!remoteBranchExists(cwd, remote, branch)) return { exists: local !== null };
  if (local === null) {
    return { exists: gitOk(cwd, ['branch', '--track', branch, `${remote}/${branch}`]) !== null };
  }
  const remoteTip = gitOk(cwd, ['rev-parse', '-q', '--verify', `refs/remotes/${remote}/${branch}`]);
  if (!remoteTip || remoteTip === local) return { exists: true };
  if (!isAncestor(cwd, local, remoteTip)) {
    if (baseRef && isAncestor(cwd, local, baseRef)) {
      const holder = worktrees(cwd).find((w) => w.branch === branch && !w.prunable);
      if (holder) {
        if (gitOk(holder.path, ['status', '--porcelain'])) {
          return { exists: true, problem: `${branch} holds only commits already on ${baseRef}, but the worktree ${holder.path} that holds it has uncommitted changes` };
        }
        if (gitOk(holder.path, ['reset', '--hard', '--quiet', remoteTip]) === null) {
          return { exists: true, problem: `could not reset ${branch} to ${remote}/${branch} in ${holder.path}` };
        }
      } else if (gitOk(cwd, ['branch', '-f', branch, remoteTip]) === null) {
        return { exists: true, problem: `could not reset ${branch} to ${remote}/${branch}` };
      }
      return { exists: true, reset: `${branch} held only commits already on ${baseRef}; reset ${local.slice(0, 8)} -> ${remote}/${branch} at ${remoteTip.slice(0, 8)}` };
    }
    // Diverged or ahead: not ours to move. But a worktree holding commits the
    // remote lacks, next to a remote tip QA may have verified, is the ship's
    // problem to see (CREW-1758) — never a quiet "exists".
    const diverged = !isAncestor(cwd, remoteTip, local);
    const holder = diverged ? worktrees(cwd).find((w) => w.branch === branch && !w.prunable) : undefined;
    if (holder) {
      return {
        exists: true,
        problem: `local ${branch} at ${local.slice(0, 8)} has commits not on ${remote}/${branch} at ${remoteTip.slice(0, 8)}; worktree ${holder.path}`,
      };
    }
    return { exists: true };
  }

  const holder = worktrees(cwd).find((w) => w.branch === branch && !w.prunable);
  if (holder) {
    if (gitOk(holder.path, ['status', '--porcelain'])) {
      return {
        exists: true,
        problem: `${branch} is behind ${remote}/${branch} and the worktree ${holder.path} that holds it has uncommitted or mid-merge changes`,
      };
    }
    try {
      git(holder.path, ['merge', '--ff-only', '--quiet', `${remote}/${branch}`]);
    } catch (e) {
      return { exists: true, problem: `could not fast-forward ${branch} in ${holder.path}: ${(e as Error).message}` };
    }
    return { exists: true };
  }
  try {
    git(cwd, ['fetch', '--quiet', remote, `${branch}:${branch}`]);
  } catch (e) {
    return { exists: true, problem: `could not move ${branch} to ${remote}/${branch}: ${(e as Error).message}` };
  }
  return { exists: true };
}

/** Boolean form of `levelRemoteBranch`: whether a local branch now exists. */
export function materializeRemoteBranch(cwd: string, remote: string, branch: string): boolean {
  return levelRemoteBranch(cwd, remote, branch).exists;
}

/** Deletes `<remote>/<branch>` upstream. A branch already gone is success. */
export function deleteRemoteBranch(cwd: string, remote: string, branch: string): boolean {
  if (!remoteBranchExists(cwd, remote, branch)) return true;
  return gitOk(cwd, ['push', remote, '--delete', branch]) !== null;
}

/**
 * The worktree already on disk for a ticket number, found by scanning
 * `git worktree list` rather than guessing its directory name from a prefix.
 *
 * A repo names its worktrees after whichever project a ticket happens to
 * belong to (ISSUE-969), and the naming scheme itself has changed over
 * time — `tabl-946`, `synthesis-issue-946`, `crew-issue-336` can all exist
 * side by side on the same fleet. Matching on the trailing `-<number>` finds
 * the worktree regardless of which scheme created it, but the number alone
 * does not say whose it is: where a board's tag numbers differ from its
 * `issue_id` numbers, two tickets answer to one. A caller holding a ticket
 * uses `worktreeOfTicket` (`ticket-branch.ts`), which only falls back to this
 * when no other ticket carries the number.
 */
export function worktreeForNumber(cwd: string, num: string): WorktreeInfo | null {
  const re = new RegExp(`(?:^|-)${num}$`);
  return worktrees(cwd).find((w) => re.test(basename(w.path))) ?? null;
}

export const resolve = (cwd: string, ref: string): string | null =>
  gitOk(cwd, ['rev-parse', '-q', '--verify', `${ref}^{commit}`]);

export const countCommits = (cwd: string, range: string): number =>
  Number.parseInt(gitOk(cwd, ['rev-list', '--count', range]) ?? '0', 10);

/**
 * The most recent release tag reachable from `ref`.
 *
 * Tags rather than a private ref: a private ref is local-only, so a second
 * ship has no idea what was released, and it does not survive a fresh clone.
 * A tag is durable, shareable, and already meaningful to everyone else
 * looking at the repository.
 */
export function latestReleaseTag(cwd: string, pattern = 'v*', ref = 'HEAD'): string | null {
  return gitOk(cwd, ['describe', '--tags', '--abbrev=0', '--match', pattern, ref]);
}

/**
 * The oldest release tag whose history contains `sha`, or null when no tag
 * does (the commit is on the base but not yet released).
 */
export function firstReleaseTagContaining(cwd: string, sha: string, pattern = 'v*'): string | null {
  const out = gitOk(cwd, ['tag', '--contains', sha, '--list', pattern, '--sort=creatordate']);
  return out?.split('\n').map((l) => l.trim()).find(Boolean) ?? null;
}

/** The commit a tag points at, following the annotation. */
export const tagCommit = (cwd: string, tag: string): string | null => resolve(cwd, tag);

export function createReleaseTag(cwd: string, tag: string, sha: string, message: string): void {
  git(cwd, ['tag', '-a', tag, sha, '-m', message]);
}

export const tagExists = (cwd: string, tag: string): boolean =>
  gitOk(cwd, ['rev-parse', '-q', '--verify', `refs/tags/${tag}`]) !== null;

export function pushTag(cwd: string, remote: string, tag: string): void {
  git(cwd, ['push', remote, tag]);
}

// ---------------------------------------------------------------------------
// Closure detection: what happened to a branch that left this machine?
// ---------------------------------------------------------------------------

/**
 * Once a branch is pushed for review, the decision is made somewhere the crew
 * cannot see — a PR merged, or closed, on a forge. This is how it finds out
 * without a forge credential.
 *
 * SHA ancestry is NOT usable: a squash merge creates a new commit, so the
 * branch head is not an ancestor of the base even though it merged. Verified
 * empirically. What survives every merge style — merge commit, rebase, squash
 * — is the TICKET KEY in the commit subject, because the squash's subject is
 * derived from the PR title, which is derived from the branch or first commit.
 *
 * Which is why, when review is required, the branch template (or the commit
 * convention) has to carry the key: it is the only durable link between a
 * ticket and whatever the forge decided to do with it.
 */
export type Closure = 'merged' | 'abandoned' | 'open' | 'unknown';

/**
 * How much weight the conclusion can bear.
 *
 * `definitive` comes from the repo's own `merged` hook, which knows the
 * forge. `heuristic` comes from the fallbacks below, which can be wrong in
 * both directions: a squash whose subject was rewritten looks unmerged, and
 * a branch deleted for unrelated reasons looks abandoned.
 *
 * Only a definitive answer should close a ticket on its own. A heuristic one
 * is a prompt for a human, because silently mis-closing a ticket is worse
 * than not closing it.
 */
export type Confidence = 'definitive' | 'heuristic';

export interface ClosureCheck {
  state: Closure;
  confidence: Confidence;
  /** The commit on the base branch that carries the key, when merged. */
  mergedAt?: string;
  detail: string;
}

/** Cheap, and the only network the crew does against a git remote. */
export function fetchRemote(cwd: string, remote = 'origin'): boolean {
  // CREW-2940: a shallow release clone keeps its depth and its narrow refspecs. No prune (it would drop the
  // ticket branches fetched by name) and no all-tags fetch (it would pull the whole history); tags that
  // point into the downloaded commits are followed by git itself, which is the release tag the hooks read.
  if (remoteOf(cwd)) {
    const depth = gitOk(cwd, ['config', '--get', 'crew.releaseDepth']);
    return gitOk(cwd, ['fetch', '--quiet', ...(depth ? ['--depth', depth] : []), remote]) !== null;
  }
  if (gitOk(cwd, ['fetch', '--prune', '--quiet', remote]) === null) return false;
  // Release tags are the marker for "what has shipped", so every ship has to
  // see the ones another ship pushed (CREW-1412). A plain fetch only follows
  // tags that point into newly downloaded objects, and `--prune --tags` would
  // delete local-only tags, so ask for them explicitly. The refspec is not
  // forced: a local tag that differs from the remote's is left alone, and a
  // refusal here is not a fetch failure.
  gitOk(cwd, ['fetch', '--quiet', remote, 'refs/tags/*:refs/tags/*']);
  return true;
}

/**
 * CREW-4667: fetch several checkouts' remotes at once, each held to `timeoutMs`, so `crew status` on a ship
 * with many repositories waits for the slowest one rather than the sum. The answer is keyed by
 * `fetchKey(cwd, remote)`; a remote that is not configured (or lives behind a remote dir) is left out, and
 * the caller's own synchronous path handles it. A timeout or failure answers false, as `fetchRemote` does.
 */
export function fetchKey(cwd: string, remote: string): string { return `${cwd}\0${remote}`; }

export async function fetchRemotesParallel(targets: { dir: string; remote: string }[], timeoutMs: number): Promise<Map<string, boolean>> {
  const out = new Map<string, boolean>();
  const jobs = new Map<string, { dir: string; remote: string }>();
  for (const t of targets) {
    if (remoteOf(t.dir) || !remoteConfigured(t.dir, t.remote)) continue;
    jobs.set(fetchKey(t.dir, t.remote), t);
  }
  await Promise.all([...jobs].map(([key, t]) => new Promise<void>((done) => {
    // Same refspec work as `fetchRemote` minus the tag pass, which only a release reads.
    execFile('git', ['fetch', '--prune', '--quiet', t.remote], { cwd: t.dir, timeout: timeoutMs, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
      (err) => { out.set(key, !err); done(); });
  })));
  return out;
}

/**
 * Whether `remote` is even configured — a repo synced some other way (a
 * Synology-shared folder, say) legitimately has none, which `refreshBase`
 * treats as "nothing to take, carry on" rather than a fault. Checking this
 * FIRST is what lets that case stay quiet: a fetch attempted anyway would
 * fail the same way a real network/auth problem does, and the two are not
 * the same thing to a person reading the log.
 */
/**
 * Every branch head on `url`, short name to sha, asked of the remote itself
 * from a directory that is always there (CREW-3033: the run's clone may be
 * gone). `null` is "could not ask".
 */
export function lsRemoteHeads(url: string): Map<string, string> | null {
  const out = gitOk(tmpdir(), ['ls-remote', '--heads', url]);
  if (out === null) return null;
  const heads = new Map<string, string>();
  for (const line of out.split('\n')) {
    const [sha, ref] = line.split('\t');
    if (sha && ref?.startsWith('refs/heads/')) heads.set(ref.slice('refs/heads/'.length), sha);
  }
  return heads;
}

export function remoteConfigured(cwd: string, remote = 'origin'): boolean {
  return gitOk(cwd, ['remote', 'get-url', remote]) !== null;
}

export function remoteBranchExists(cwd: string, remote: string, branch: string): boolean {
  return gitOk(cwd, ['rev-parse', '-q', '--verify', `refs/remotes/${remote}/${branch}`]) !== null;
}

/** Any of `key`, bounded as `keyCommitsInRange` describes. Valid both for git's `--extended-regexp` and `RegExp`. */
function keyPattern(key: string | string[]): string {
  const keys = Array.isArray(key) ? key : [key];
  const escaped = keys.map((k) => k.replace(/[.[\]{}()*+?^$|\\]/g, '\\$&'));
  return `(^|[^0-9A-Za-z_-])(${escaped.join('|')})([^0-9]|$)`;
}

/**
 * Every commit in `range` whose message names `key` — or, when given more than
 * one, any of them — newest first.
 *
 * A ticket has two names once it carries a project tag (ISSUE-969):
 * `issue_id` (`ISSUE-969`, globally unique, what the crew looks the ticket up
 * by) and `issue_tag` (`CREW-969`, what a commit or branch is actually likely
 * to say, since that is the convention branches/commits now follow). A
 * commit can reference either — the search has to try both, or a ticket
 * whose work landed under its tag reads as never having landed at all.
 *
 * Bounded on both sides, NOT a substring search: ISSUE-32 would otherwise
 * match ISSUE-320, ISSUE-321 and ISSUE-326, and report a ticket merged
 * because a different one was. The trailing guard excludes a digit only, so
 * "(ISSUE-32)" and "ISSUE-32:" still match.
 *
 * A name in a body is only a mention. Anything asking whether the ticket's
 * work is there wants `findCarryingCommit`.
 */
export function keyCommitsInRange(cwd: string, key: string | string[], range: string): string[] {
  const pattern = keyPattern(key);
  const out = gitOk(cwd, ['log', range, '--format=%H %s', '--extended-regexp', `--grep=${pattern}`]);
  if (!out) return [];
  return out.split('\n').map((l) => l.split(' ')[0]!).filter(Boolean);
}

/**
 * The newest commit in `range` that carries `key`'s work, as opposed to one
 * that merely mentions it (CREW-4472, CREW-4497): the key is in its subject, in
 * a `Changelog:` line, or on a `Closes <key>.` line of its own, which is what
 * the release squash writes. A merge commit also counts by the first line of
 * its body, where a forge puts the pull request's title under its own
 * "Merge pull request" subject. "Follow-up in TABL-12" in another ticket's body
 * is none of these.
 */
export function findCarryingCommit(cwd: string, key: string | string[], range: string): string | null {
  const named = new RegExp(keyPattern(key));
  const closes = new RegExp(`^Closes (${(Array.isArray(key) ? key : [key]).join('|')})\\.?$`);
  for (const sha of keyCommitsInRange(cwd, key, range)) {
    const [parents = '', subject = '', ...rest] = (gitOk(cwd, ['show', '-s', '--format=%P%n%s%n%b', sha]) ?? '').split('\n');
    if (named.test(subject)) return sha;
    const body = rest.map((l) => l.trim());
    if (parents.includes(' ') && named.test(body.find((l) => l) ?? '')) return sha;
    if (body.some((l) => closes.test(l) || (l.startsWith('Changelog:') && named.test(l)))) return sha;
  }
  return null;
}

/** The stable patch-id of a diff between two refs, or null when it is empty or unreadable. */
function patchIdOf(cwd: string, from: string, to: string): string | null {
  try {
    const diff = execGit(cwd, ['diff', from, to]);
    if (!diff) return null;
    const out = execGit(cwd, ['patch-id', '--stable'], diff);
    return out.split(' ')[0]?.trim() || null;
  } catch {
    return null;
  }
}

/** The trailer the release writes into a squash commit: the tip of the branch it squashed (CREW-1408). */
export const BRANCH_TIP_TRAILER = 'Branch-tip';

/**
 * The commit bodies of `base..branch` that are this ticket's to report, for
 * its `Changelog:`/`Bump:` lines (CREW-4419).
 *
 * A branch can carry another ticket's commits: the sibling-conflict hand-back
 * says to merge that branch in. They stay in `base..branch` after the sibling
 * ships, because the base holds a squash and not those commits, so everything
 * reachable from a tip another ticket's squash recorded (`Branch-tip:`) is
 * left out. A squash that closes one of `ownKeys` is not: a ticket rebuilt
 * after its own squash reads its whole branch, as before.
 *
 * The revisions go over stdin because there is one tip per released ticket,
 * and `--ignore-missing` covers a tip this clone no longer has.
 */
export function ownCommitBodies(cwd: string, base: string, branch: string, ownKeys: string[]): string {
  const own = new Set(ownKeys.map((k) => `Closes ${k}.`));
  const log = gitOk(cwd, ['log', base, `--grep=^${BRANCH_TIP_TRAILER}: `, '--format=%B%x00']) ?? '';
  const shipped = log.split('\0').flatMap((body) => {
    const lines = body.split('\n').map((l) => l.trim());
    if (lines.some((l) => own.has(l))) return [];
    return lines.flatMap((l) => {
      const tip = l.startsWith(`${BRANCH_TIP_TRAILER}: `) ? l.slice(BRANCH_TIP_TRAILER.length + 2) : '';
      return /^[0-9a-f]{40,64}$/.test(tip) ? [`^${tip}`] : [];
    });
  });
  try {
    return execGit(cwd, ['log', '--ignore-missing', '--format=%B', '--stdin'], [branch, `^${base}`, ...shipped, ''].join('\n'));
  } catch {
    return '';
  }
}

/**
 * The commit in `range` that names `key` AND records `branch`'s current tip in
 * its `Branch-tip:` trailer — an exact test that this squash is this branch,
 * conflict or not. A branch with commits after the recorded tip is a real
 * rebuild and does not match. Squashes older than the trailer return null and
 * fall through to the content tests in `findSquashOfBranch`.
 */
export function findSquashByBranchTip(
  cwd: string, key: string | string[], branch: string, range: string,
): string | null {
  const tip = gitOk(cwd, ['rev-parse', '--verify', '-q', `${branch}^{commit}`]);
  if (!tip) return null;
  const wanted = `${BRANCH_TIP_TRAILER}: ${tip}`;
  for (const sha of keyCommitsInRange(cwd, key, range)) {
    const body = gitOk(cwd, ['show', '-s', '--format=%B', sha]) ?? '';
    if (body.split('\n').some((l) => l.trim() === wanted)) return sha;
  }
  return null;
}

/**
 * The commit in `range` that already carries `branch`'s work, or null.
 *
 * A squash-merge leaves the branch alive until the release stamps the ticket,
 * and re-squashing it later is only a no-op while nothing else has touched
 * the same files — once a later commit does, the replay reports a conflict
 * for work that is live on the base. So ask the question directly instead of
 * inferring it from an empty squash: among commits naming the ticket, is
 * there one whose tree IS the branch's, or whose own change (vs its parent)
 * is the branch's change (vs where it forked from `base`)? The second test
 * is what survives unrelated commits landing in between, because the
 * patch-id ignores the surrounding context.
 */
export function findSquashOfBranch(
  cwd: string, key: string | string[], branch: string, base: string, range: string,
): string | null {
  const byTip = findSquashByBranchTip(cwd, key, branch, range);
  if (byTip) return byTip;
  const candidates = keyCommitsInRange(cwd, key, range);
  if (candidates.length === 0) return null;
  const mb = gitOk(cwd, ['merge-base', base, branch]);
  const branchPatch = mb ? patchIdOf(cwd, mb, branch) : null;
  for (const sha of candidates) {
    if (gitOk(cwd, ['diff', '--quiet', branch, sha]) !== null) return sha;
    if (branchPatch && gitOk(cwd, ['rev-parse', '--verify', '-q', `${sha}^`]) !== null
      && patchIdOf(cwd, `${sha}^`, sha) === branchPatch) return sha;
  }
  return null;
}

/**
 * Whether `ancestor` is reachable from `descendant` — i.e. already folded
 * into its history.
 *
 * Used, rather than exact-sha equality, to match a released commit reported
 * by `hooks.released` against a ticket's own merge commit: a batched CI
 * build on the base branch usually reports a commit LATER than any single
 * ticket's own merge, so equality (or the prefix match `confirm()` uses for
 * `ci_auto`/`ci_manual`, where the crew controls exactly what it pushed)
 * would false-negative on every ticket but the very last one folded into
 * that build. Any git error — an unknown sha, most likely one neither side
 * has fetched yet — reads as "not an ancestor" rather than throwing: this is
 * a confirmation check, and an unconfirmed answer is the correct response to
 * not being able to tell.
 */
export function isAncestor(cwd: string, ancestor: string, descendant: string): boolean {
  return gitOk(cwd, ['merge-base', '--is-ancestor', ancestor, descendant]) !== null;
}

/**
 * The content of `path` as of `ref`, without checking it out — for reading a
 * version file at a commit this checkout merely has fetched, not built.
 * `null` when the ref or the path can't be read locally (not fetched, wrong
 * path), same "can't tell, so don't" posture as `isAncestor`.
 */
export function fileAtRef(cwd: string, ref: string, path: string): string | null {
  return gitOk(cwd, ['show', `${ref}:${path}`]);
}

/**
 * The commit on the remote base that carries `key`'s work. `since` bounds the
 * search — usually the last commit the crew already knew about on the base, so
 * a long-lived repo is not re-scanned every cycle.
 */
export function findKeyOnBase(
  cwd: string, key: string | string[], remote: string, base: string, since?: string | null,
): string | null {
  const range = since ? `${since}..${remote}/${base}` : `${remote}/${base}`;
  return findCarryingCommit(cwd, key, range);
}

/**
 * The fallback, used only when the repo defines no `merged` hook.
 *
 * Every branch of this is a HEURISTIC and says so. The key search depends on
 * whoever merged leaving the PR title alone, which nothing enforces.
 * `findCarryingCommit` says which commits count.
 *
 * `aliases` (ISSUE-969) are other names the same commit might carry — a
 * ticket's `issue_tag` alongside its canonical `issue_id` — searched
 * alongside `key`. `name` is what the messages call the ticket (CREW-4929):
 * the tag where it has one, since a person reads these.
 */
export function detectClosureHeuristically(
  cwd: string, key: string, pushedBranch: string, remote = 'origin', base = 'main',
  since?: string | null, aliases: string[] = [], name: string = key,
): ClosureCheck {
  const merged = findKeyOnBase(cwd, [key, ...aliases], remote, base, since);
  if (merged) {
    return {
      state: 'merged', confidence: 'heuristic', mergedAt: merged,
      detail: `${name} appears on ${remote}/${base} at ${merged.slice(0, 8)}`,
    };
  }
  if (remoteBranchExists(cwd, remote, pushedBranch)) {
    return {
      state: 'open', confidence: 'heuristic',
      detail: `${remote}/${pushedBranch} still exists and ${name} is not on ${base}`,
    };
  }
  // The branch is gone and nothing on the base carries the ticket. A forge that
  // deletes on merge would usually have left the key behind — but a rewritten
  // squash subject looks exactly like this, and so does an unrelated branch
  // deletion. Reported for a human, never acted on.
  return {
    state: 'abandoned', confidence: 'heuristic',
    detail:
      `${remote}/${pushedBranch} no longer exists and ${name} never reached ${base} — ` +
      'this is also what a squash merge with a rewritten subject looks like',
  };
}

export interface ClosureOptions {
  cwd: string;
  key: string;
  pushedBranch: string;
  remote?: string;
  base?: string;
  since?: string | null;
  /**
   * Other names a commit might carry for the same ticket (ISSUE-969) —
   * typically its `issue_tag`, e.g. `CREW-969` beside the canonical
   * `issue_id` `ISSUE-969`. Only widens the git-history search; `key` alone
   * is still what is passed to the `merged` hook.
   */
  aliases?: string[];
  /** What the messages call the ticket: its tag where it has one. Defaults to `key`. */
  name?: string;
  /**
   * The pull request this ticket was handed off under (`pr_ref`), exported to
   * the `merged` hook as `CREW_PR` so it need not guess the PR from the branch
   * name — which can resolve to the wrong one when a branch is reused.
   */
  pr?: string;
  /**
   * The repo's own `merged` hook. When present its answer is authoritative
   * and the heuristics below are not consulted at all.
   */
  mergedHook?: (env: Record<string, string>) => Promise<number>;
}

/**
 * Did this ticket's work land?
 *
 * Asks the repo first, because the repo knows its forge and the crew must
 * not. Falls back to inspecting git only when it has not been told how.
 */
export async function detectClosure(o: ClosureOptions): Promise<ClosureCheck> {
  const remote = o.remote ?? 'origin';
  const base = o.base ?? 'main';
  const aliases = o.aliases ?? [];
  const name = o.name ?? o.key;
  if (o.mergedHook) {
    const code = await o.mergedHook({
      CREW_TICKET: o.key, CREW_BRANCH: o.pushedBranch, CREW_BASE: base, CREW_TICKET_TAG: name,
      ...(o.pr ? { CREW_PR: o.pr } : {}),
    });
    if (code === 0) {
      // The hook only answers WHETHER it merged, not WHERE — resolve the same
      // way the heuristic path does, so a hook-confirmed merge still carries a
      // commit sha when the base names the key. A squash whose subject was
      // rewritten leaves this undefined; the hook's answer is still definitive
      // either way, just without a sha to stamp.
      const mergedAt = findKeyOnBase(o.cwd, [o.key, ...aliases], remote, base, o.since) ?? undefined;
      return {
        state: 'merged', confidence: 'definitive', mergedAt,
        detail: `the repo's merged hook says ${name} landed`,
      };
    }
    // A hook that ran and said "no" is still definitive about not-merged; it
    // just cannot distinguish "still open" from "closed unmerged", which the
    // branch's existence can.
    return remoteBranchExists(o.cwd, remote, o.pushedBranch)
      ? { state: 'open', confidence: 'definitive', detail: `the repo's merged hook says ${name} has not landed` }
      : { state: 'abandoned', confidence: 'definitive', detail: `${name} has not landed and ${remote}/${o.pushedBranch} is gone` };
  }
  return detectClosureHeuristically(o.cwd, o.key, o.pushedBranch, remote, base, o.since, aliases, name);
}

// ---------------------------------------------------------------------------
// Worktree sync: keeping local work level with what reviewers pushed
// ---------------------------------------------------------------------------

/** The upstream ref for a branch, e.g. "origin/issue-326". */
export function upstreamOf(cwd: string, branch: string): string | null {
  return gitOk(cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', `${branch}@{upstream}`]);
}

export interface SyncState {
  branch: string;
  upstream: string | null;
  ahead: number;
  behind: number;
  dirty: boolean;
  /**
   * Safe to fast-forward: there is something to take, nothing of our own to
   * lose, and no uncommitted work to disturb.
   */
  canFastForward: boolean;
  detail: string;
}

/**
 * Is this worktree level with the branch reviewers are pushing to?
 *
 * A reviewer's own commits, or a pull from a shared branch carrying other
 * people's work, land on the remote — and until the worktree takes them, the
 * dev seat would build on stale code and the QA seat would verify something
 * nobody is reviewing.
 *
 * Fast-forward ONLY, and only from a clean tree. Diverged or dirty is
 * reported for a human: merging or rebasing on someone's behalf risks losing
 * work, and the crew has no standing to resolve a conflict nobody asked it to.
 */
export function syncState(cwd: string, branch: string): SyncState {
  const upstream = upstreamOf(cwd, branch);
  if (!upstream) {
    return {
      branch, upstream: null, ahead: 0, behind: 0,
      dirty: status(cwd).length > 0, canFastForward: false,
      detail: `${branch} tracks no remote branch`,
    };
  }
  const counts = gitOk(cwd, ['rev-list', '--left-right', '--count', `${upstream}...${branch}`]) ?? '0\t0';
  const [behindStr, aheadStr] = counts.split(/\s+/);
  const behind = Number.parseInt(behindStr ?? '0', 10);
  const ahead = Number.parseInt(aheadStr ?? '0', 10);
  const dirty = status(cwd).length > 0;

  let detail: string;
  if (behind === 0 && ahead === 0) detail = `level with ${upstream}`;
  else if (dirty) detail = `${behind} behind ${upstream}, but the worktree is dirty — not touching it`;
  else if (ahead > 0 && behind > 0) detail = `diverged from ${upstream} (${ahead} ahead, ${behind} behind) — needs a human`;
  else if (behind > 0) detail = `${behind} behind ${upstream} — fast-forwardable`;
  else detail = `${ahead} ahead of ${upstream}, nothing to take`;

  return {
    branch, upstream, ahead, behind, dirty,
    canFastForward: behind > 0 && ahead === 0 && !dirty,
    detail,
  };
}

/** Takes what the remote has. Refuses anything that is not a fast-forward. */
export function fastForward(cwd: string, branch: string): boolean {
  const s = syncState(cwd, branch);
  if (!s.canFastForward) return false;
  return gitOk(cwd, ['merge', '--ff-only', s.upstream!]) !== null;
}

// ---------------------------------------------------------------------------
// Base branch refresh: keeping the PRIMARY checkout (not a worktree) level
// with the remote, both before a release decides anything and before an
// agent cuts a new ticket's worktree from it.
// ---------------------------------------------------------------------------

/** A commit only the primary checkout has. */
export interface LocalCommit { sha: string; subject: string }

export type BaseRefreshOutcome =
  | { action: 'not-applicable'; detail: string }
  | { action: 'fetch-failed'; detail: string }
  | { action: 'level'; detail: string }
  | { action: 'would-fast-forward'; behind: number; detail: string }
  | { action: 'fast-forwarded'; behind: number; detail: string }
  | { action: 'diverged'; ahead: number; behind: number; detail: string; commits?: LocalCommit[] }
  | { action: 'ahead'; ahead: number; detail: string; commits?: LocalCommit[] }
  | { action: 'ff-failed'; behind: number; detail: string }
  /** Behind, and left that way because of what the checkout holds (CREW-4386). Reported, never a stop. */
  | { action: 'stale'; behind: number; detail: string };

/**
 * A base branch nobody should build on: local commits the remote lacks
 * (`diverged`, `ahead`) or a remote it cannot fast-forward to (`ff-failed`).
 * Cutting a ticket worktree from one hands the ticket a merge-base the real
 * `main` does not share, which only surfaces as a conflict at release (CREW-1379).
 * The release phase is stricter about `diverged`/`ff-failed` only: a bare
 * `ahead` is also what a release whose push failed leaves behind, and that
 * state must stay retryable.
 */
export function baseBranchUnsafe(r: BaseRefreshOutcome): r is Extract<BaseRefreshOutcome, { action: 'diverged' | 'ahead' | 'ff-failed' }> {
  return r.action === 'diverged' || r.action === 'ahead' || r.action === 'ff-failed';
}

/** What to tell a person about an unsafe base: the counts and the way out. */
export function describeUnsafeBase(r: Extract<BaseRefreshOutcome, { action: 'diverged' | 'ahead' | 'ff-failed' }>, remote: string, base: string): string {
  const counts = r.action === 'diverged' ? `${r.ahead} ahead, ${r.behind} behind ${remote}/${base}`
    : r.action === 'ahead' ? `${r.ahead} ahead of ${remote}/${base}`
    : `${r.behind} behind ${remote}/${base}, cannot fast-forward`;
  return `${r.detail} [${counts}] — reconcile it (\`crew sync\` afterwards), or \`git reset --hard ${remote}/${base}\` if the local commits duplicate a release`;
}

/**
 * Brings `base`'s local ref in `cwd` level with `<remote>/<base>`,
 * fast-forward only, never over anything uncommitted.
 *
 * Untracked files do not hold it back (CREW-4386): the repository contract and
 * its hooks are read from this checkout, so one stray file used to leave every
 * brief running old ones with nobody told. Changes to tracked files, an
 * untracked file where an incoming one would land, and a checkout on another
 * branch do hold it back, and are reported as `stale` when there is something
 * to take.
 *
 * `syncState`/`fastForward` above answer the same question for a WORKTREE's
 * branch, via its own `@{upstream}` — set automatically because a worktree's
 * branch was either pushed for review or cut with `-b`. A checkout's base
 * branch is different: an operator or script placed it, so it very often
 * tracks nothing, and comparing through `@{upstream}` would silently report
 * "tracks no remote branch" forever. This measures against `<remote>/<base>`
 * directly instead, the same way `release-run.ts`'s own pre-release refresh
 * always has.
 *
 * `not-applicable` covers every "nothing to take, carry on" case that isn't
 * a fault: no remote is configured, the remote has no `base` at all (three
 * repos on this ship legitimately have neither), or `cwd` is on another branch
 * that already holds everything `<remote>/<base>` does. A caller that wants to warn on `fetch-failed`
 * specifically may; the rest are quiet by design, same reasoning
 * `release-run.ts` already documented for its own copy of this check.
 */
export function refreshBaseBranch(
  cwd: string, remote: string, base: string, dryRun = false,
  /** CREW-4667: how the remote is brought up to date; `status` passes a stand-in that reads refs already fetched. */
  fetch: (cwd: string, remote: string) => boolean = fetchRemote,
): BaseRefreshOutcome {
  if (!remoteConfigured(cwd, remote)) {
    return { action: 'not-applicable', detail: `${remote} is not configured` };
  }
  if (!fetch(cwd, remote)) {
    return { action: 'fetch-failed', detail: `could not fetch ${remote}` };
  }
  if (!remoteBranchExists(cwd, remote, base)) {
    return { action: 'not-applicable', detail: `${remote}/${base} does not exist` };
  }
  const upstream = `${remote}/${base}`;
  const branch = currentBranch(cwd);
  if (branch !== base) {
    const missing = Number.parseInt(gitOk(cwd, ['rev-list', '--count', `HEAD..${upstream}`]) ?? '0', 10);
    if (missing === 0) return { action: 'not-applicable', detail: `${cwd} is not on ${base}` };
    return { action: 'stale', behind: missing, detail: `${cwd} is on ${branch}, not ${base}, and is ${missing} behind ${upstream}` };
  }
  const counts = gitOk(cwd, ['rev-list', '--left-right', '--count', `${upstream}...${base}`]) ?? '0\t0';
  const [behindStr, aheadStr] = counts.split(/\s+/);
  const behind = Number.parseInt(behindStr ?? '0', 10);
  const ahead = Number.parseInt(aheadStr ?? '0', 10);
  // The commits only this checkout has. Since a release is cut in a temporary
  // checkout (CREW-1383), these can only be someone's hand commit, so name them.
  const commits: LocalCommit[] = ahead > 0 ? localCommits(cwd, upstream, base, 5) : [];
  const named = (): string => {
    const subjects = commits.map((c) => `${c.sha} ${c.subject}`);
    return subjects.length ? `: ${subjects.join('; ')}${ahead > subjects.length ? '; …' : ''}` : '';
  };
  if (ahead > 0 && behind > 0) {
    return {
      action: 'diverged', ahead, behind, commits,
      detail: `${base} has diverged from ${upstream} (${ahead} ahead, ${behind} behind)${named()}`,
    };
  }
  if (behind === 0 && ahead > 0) {
    return { action: 'ahead', ahead, commits, detail: `${base} has ${ahead} commit(s) ${upstream} does not${named()}` };
  }
  if (behind === 0) return { action: 'level', detail: `${base} is level with ${upstream}` };
  const held = holdsBackFastForward(cwd, upstream);
  if (held) {
    return { action: 'stale', behind, detail: `${base} is ${behind} behind ${upstream} and was not fast-forwarded: ${held}` };
  }
  if (dryRun) {
    return { action: 'would-fast-forward', behind, detail: `would fast-forward ${base}: ${behind} behind ${upstream}` };
  }
  if (gitOk(cwd, ['merge', '--ff-only', upstream]) === null) {
    return { action: 'ff-failed', behind, detail: `${base} is ${behind} behind ${upstream} and would not fast-forward` };
  }
  return {
    action: 'fast-forwarded', behind,
    detail: `fast-forwarded ${base} to ${upstream} (${behind} commit(s) from elsewhere)`,
  };
}

function localCommits(cwd: string, upstream: string, base: string, max: number): LocalCommit[] {
  return (gitOk(cwd, ['log', '--format=%h %s', `-${max}`, `${upstream}..${base}`]) ?? '').split('\n').filter(Boolean)
    .map((line) => ({ sha: line.slice(0, line.indexOf(' ')), subject: line.slice(line.indexOf(' ') + 1) }));
}

export type ReconcileResult =
  | { ok: true; detail: string; keptOn?: string }
  | { ok: false; why: string };

/**
 * Makes `base` level with `<remote>/<base>` without losing anything
 * (CREW-5015): local-only commits are first kept on a new branch named for the
 * date, and `reset --keep` refuses rather than overwrite a file in the working
 * tree. Refuses, changing nothing, off the base branch or with uncommitted
 * changes to tracked files.
 */
export function reconcileBase(cwd: string, remote: string, base: string, now = new Date()): ReconcileResult {
  if (!remoteConfigured(cwd, remote)) return { ok: false, why: `${remote} is not configured` };
  if (!fetchRemote(cwd, remote)) return { ok: false, why: `could not fetch ${remote}` };
  if (!remoteBranchExists(cwd, remote, base)) return { ok: false, why: `${remote}/${base} does not exist` };
  const branch = currentBranch(cwd);
  if (branch !== base) return { ok: false, why: `${cwd} is on ${branch}, not ${base}` };
  if (status(cwd).some((c) => !c.untracked)) return { ok: false, why: `${cwd} has uncommitted changes to tracked files` };
  const upstream = `${remote}/${base}`;
  const ahead = countCommits(cwd, `${upstream}..${base}`);
  const behind = countCommits(cwd, `${base}..${upstream}`);
  if (ahead === 0 && behind === 0) return { ok: true, detail: `${base} is already level with ${upstream}` };
  let keptOn: string | undefined;
  if (ahead > 0) {
    const stem = `reconciled/${base}-${now.toISOString().slice(0, 10)}`;
    keptOn = stem;
    for (let i = 2; resolve(cwd, `refs/heads/${keptOn}`); i++) keptOn = `${stem}-${i}`;
    git(cwd, ['branch', '--no-track', keptOn, base]);
  }
  try {
    git(cwd, ahead > 0 ? ['reset', '--keep', upstream] : ['merge', '--ff-only', upstream]);
  } catch (e) {
    // The new branch still points at the unmoved base, so dropping it loses nothing.
    if (keptOn) gitOk(cwd, ['branch', '-d', keptOn]);
    return { ok: false, why: (e as Error).message.split('\n').slice(0, 5).join(' ') };
  }
  return {
    ok: true,
    ...(keptOn ? { keptOn } : {}),
    detail: `${base} is level with ${upstream}${keptOn ? `; its ${ahead} local commit(s) are kept on ${keptOn}` : ''}`,
  };
}

/**
 * What in a checkout's working tree stops it taking `upstream`, or null.
 *
 * Git is asked, with a dry run of the two-tree merge a fast-forward performs,
 * rather than comparing path names here: an untracked file also collides with
 * an incoming directory of its name (or the reverse), and with a name differing
 * only in case on a case-insensitive filesystem. A dry run that missed one
 * answered `would-fast-forward` and the real merge then failed as `ff-failed`,
 * which stops the repository. An ignored file does not hold it back, as git
 * overwrites one on merge.
 */
function holdsBackFastForward(cwd: string, upstream: string): string | null {
  if (status(cwd).some((c) => !c.untracked)) return `${cwd} has uncommitted changes to tracked files`;
  // `read-tree`, unlike `merge`, does not refresh the index itself: a changed timestamp would read as a change.
  gitOk(cwd, ['update-index', '-q', '--refresh']);
  try {
    git(cwd, ['read-tree', '-n', '-m', '-u', 'HEAD', upstream]);
    return null;
  } catch (e) {
    const why = (e as Error).message.replace(/^git read-tree [^:]*: /, '').split('\n').slice(0, 5).join(' ');
    return `files in ${cwd} are in the way: ${why}`;
  }
}

/**
 * A crash mid-release leaves its temporary checkout registered as a worktree
 * on a `crew/release-*` branch, which nothing else would ever sweep. Nothing
 * there is worth keeping (a failed release survives nowhere by design), so
 * remove every such worktree and branch. Only ever called under the release
 * lock, so none of them can be a live release. Returns the branches dropped.
 */
export function recoverStrandedReleaseCheckouts(cwd: string): string[] {
  gitOk(cwd, ['worktree', 'prune']);
  const out = gitOk(cwd, ['worktree', 'list', '--porcelain']) ?? '';
  let path = '';
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) path = line.slice('worktree '.length);
    else if (line.startsWith('branch refs/heads/crew/release-') && path) {
      gitOk(cwd, ['worktree', 'remove', '--force', path]);
      // `path` is `<tmp>/crew-release-XXXXXX/checkout`; removing the worktree
      // leaves its root behind, which is how empty roots piled up (CREW-1633).
      const root = dirname(path);
      if (basename(root).startsWith('crew-release-')) rmSync(root, { recursive: true, force: true });
    }
  }
  const stranded = (gitOk(cwd, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/crew/release-*']) ?? '')
    .split('\n').filter(Boolean);
  for (const b of stranded) gitOk(cwd, ['branch', '-q', '-D', b]);
  return stranded;
}

/**
 * Removes `crew-release-*` roots under `tmp` that hold no `checkout` (empty, or
 * left over from a release whose checkout is already gone) and are older than
 * `maxAgeMs`. A release's root is created and given its checkout within
 * moments, so the age floor keeps a sweep from racing one being opened. Only
 * called under the release lock. Returns the names removed (CREW-1633).
 */
export function sweepStaleReleaseRoots(tmp: string, now = Date.now(), maxAgeMs = 60 * 60 * 1000): string[] {
  const removed: string[] = [];
  let names: string[];
  try { names = readdirSync(tmp); } catch { return removed; }
  for (const name of names) {
    if (!name.startsWith('crew-release-')) continue;
    const root = join(tmp, name);
    try {
      const st = statSync(root);
      if (!st.isDirectory() || now - st.mtimeMs < maxAgeMs) continue;
      if (existsSync(join(root, 'checkout'))) continue;
      rmSync(root, { recursive: true, force: true });
      removed.push(name);
    } catch { /* unreadable or already gone: leave it for the next sweep */ }
  }
  return removed;
}

/**
 * Pushes `branch`'s current local commit to `remote`, as `dst` there (same
 * name when omitted). Throws on rejection. A release cut in a temporary
 * checkout pushes its own `crew/release-*` branch onto the base this way
 * (CREW-1383); a plain push is always a fast-forward, never forced.
 */
export function pushBranch(cwd: string, remote: string, branch: string, dst = branch): void {
  git(cwd, ['push', remote, `${branch}:${dst}`]);
}

/**
 * A plain `git push --set-upstream` of `branch` as `dst` (CREW-2579: the
 * runner completing a hand-off the seat did not push). Never forced; throws
 * `GitError` carrying git's own stderr on rejection or an auth failure.
 */
export function pushBranchUpstream(cwd: string, remote: string, branch: string, dst = branch): void {
  git(cwd, ['push', '--set-upstream', remote, `${branch}:${dst}`]);
}

/**
 * `prunable` is true when git itself says so (e.g. the gitdir file points to
 * a directory that no longer exists) — a worktree someone deleted by hand
 * rather than through `git worktree remove`, or that this repo's own
 * worktree-drop step already ran for. Callers must skip these rather than
 * running git commands against a path that isn't there (ISSUE-820).
 */
export interface WorktreeInfo { path: string; branch: string | null; prunable: boolean }

export function worktrees(cwd: string): WorktreeInfo[] {
  const out = gitOk(cwd, ['worktree', 'list', '--porcelain']) ?? '';
  const list: WorktreeInfo[] = [];
  let current: Partial<WorktreeInfo> = {};
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) {
      if (current.path) list.push({ path: current.path, branch: current.branch ?? null, prunable: current.prunable ?? false });
      current = { path: line.slice('worktree '.length) };
    } else if (line.startsWith('branch ')) {
      current.branch = line.slice('branch refs/heads/'.length);
    } else if (line === 'detached') {
      current.branch = null;
    } else if (line.startsWith('prunable ')) {
      current.prunable = true;
    }
  }
  if (current.path) list.push({ path: current.path, branch: current.branch ?? null, prunable: current.prunable ?? false });
  return list;
}

export type CloneScheme = 'ssh' | 'https';

/**
 * What `cloneUrlFor` and everything that clones through it takes. `host` is
 * the Repos row's `forge_host` (CREW-2798); absent means `github.com`, so a
 * row with no forge host builds exactly the URL it always did.
 */
export interface CloneOpts { originUrl?: string | null; scheme?: CloneScheme; host?: string | null }

/**
 * Hosts this ship holds a readable forge token for (CREW-2783). For these the
 * clone URL is always HTTPS, since the token only answers HTTPS; the origin /
 * `cloneScheme` logic below applies only to a host with no token. Set once at
 * startup by the CLI, like `setCloneRecorder`.
 */
let tokenHosts: ReadonlySet<string> = new Set();
export function setForgeTokenHosts(hosts: Iterable<string>): void {
  tokenHosts = new Set([...hosts].map((h) => h.toLowerCase()));
}

/**
 * `owner/repo` (the tracker's `Repos.remote` shape) -> a real clone URL.
 *
 * The scheme follows how this ship already talks to GitHub: `originUrl` (the
 * primary checkout's own `origin`) wins when it is recognisably HTTPS or SSH,
 * since a ship that pushes over HTTPS has HTTPS credentials and may have no
 * SSH key at all (CREW-1414). Without one, `scheme` (`ship.cloneScheme`)
 * applies, defaulting to SSH. A host with a forge token is always HTTPS.
 * The URL shape for `opts.host` comes from `forges.ts`'s descriptors.
 */
export function cloneUrlFor(remote: string, opts: CloneOpts = {}): string {
  const origin = opts.originUrl?.trim() ?? '';
  const host = normalizeForgeHost(opts.host);
  const scheme: CloneScheme = tokenHosts.has(host) ? 'https' : /^https?:\/\//i.test(origin) ? 'https'
    : /^(git@|ssh:\/\/)/i.test(origin) ? 'ssh'
    : opts.scheme ?? 'ssh';
  const forge = forgeDescriptorFor(host);
  return scheme === 'https' ? forge.httpsUrl(host, remote) : forge.sshUrl(host, remote);
}

/** The URL a checkout's remote points at, or null when it has none / is not a checkout. */
export function originUrlOf(dir: string, remoteName: string): string | null {
  try {
    return git(dir, ['remote', 'get-url', remoteName]) || null;
  } catch {
    return null;
  }
}

/**
 * Clones `remote` into `dir` if `dir` isn't a real checkout yet — the lazy
 * half of the base-path convention (`config.ts`'s `defaultRepoDir`): a
 * route can name every repo its area covers without every ship needing a
 * pre-existing clone of each one, at the cost of doing the clone on first
 * need instead of up front. `crew connect` deliberately does NOT call this
 * for every repo it discovers — that would fetch repos this ship may never
 * actually be asked to work, for no benefit over doing it when a ticket
 * first needs it.
 *
 * A no-op, not an error, when `dir` already has a `.git` — an operator-
 * placed checkout (explicit `repos:` entry) or one this function already
 * cloned on an earlier run.
 */
export function ensureRepoCheckout(
  dir: string, remote: string | undefined, opts: CloneOpts = {},
): boolean {
  if (existsSync(`${dir}/.git`)) return false;
  if (!remote) {
    throw new GitError(
      `${dir} does not exist and this repo has no discovered remote to clone from — ` +
      `re-run \`crew connect\`, or check out the repository yourself and point \`repos:\` at it`,
    );
  }
  mkdirSync(dirname(dir), { recursive: true });
  const url = cloneUrlFor(remote, opts);
  try {
    execFileSync('git', ['clone', url, dir], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    const err = e as { stderr?: unknown; stdout?: unknown; message: string };
    const why = [err.stderr, err.stdout].map(streamText).filter(Boolean).join(' / ');
    throw new GitError(`git clone ${url} ${dir}: ${why || err.message.trim()}`);
  }
  cloneRecorder?.(dir);
  return true;
}

let cloneRecorder: ((dir: string) => void) | undefined;

/**
 * CREW-2243: `crew disconnect --reset --remove-checkouts` may only delete a
 * checkout crew itself cloned, never one an operator attached. The CLI
 * registers a recorder at startup; `ensureRepoCheckout` calls it only when it
 * actually clones, so an existing `.git` is never recorded.
 */
export function setCloneRecorder(fn: ((dir: string) => void) | undefined): void {
  cloneRecorder = fn;
}

// ---------------------------------------------------------------------------
// Host Passengers' dedicated checkout (ISSUE-554, decisions 7-8 in the Map,
// b9f59bd9-8ed5-4479-b85d-f0a64d00726c): a `crewd`-maintained clone that is
// always a coherent snapshot of `branch.base`, never a role's ephemeral
// build worktree and never even the primary checkout a builder can leave
// dirty or mid-branch.
// ---------------------------------------------------------------------------

export type PassengerCheckoutOutcome =
  | { action: 'cloned'; detail: string }
  /** `repeat` is true when this exact clone URL already failed on an earlier cycle and was not retried. */
  | { action: 'clone-failed'; detail: string; repeat: boolean }
  | BaseRefreshOutcome;

/** A sync that legitimately runs a `git fetch`/`clone` never takes anywhere near this long — past it, the holder is presumed crashed mid-sync rather than still working. */
const CHECKOUT_LOCK_STALE_MS = 5 * 60 * 1000;

export function checkoutLockPath(dir: string): string {
  return `${dir}.sync.lock`;
}


/**
 * Cross-process advisory lock keyed on the checkout directory, so the
 * poll-cadence sync (`syncAllPassengerCheckouts`, in-process inside `crew
 * run`/`poll`) and the per-container sync daemon's `/sync` handler (a
 * separate detached process, `passenger-sync-daemon.ts`) can never both run
 * `git fetch`/`merge --ff-only` against the same checkout at once and race
 * on `.git/index.lock`/refs. `openSync(path, 'wx')` is what makes acquiring
 * it atomic across processes — the OS refuses a second exclusive-create
 * against the same path. A lock older than `CHECKOUT_LOCK_STALE_MS` is
 * treated as abandoned (its holder crashed) rather than honored forever.
 */
export function acquireCheckoutLock(dir: string, timeoutMs = 30_000): () => void {
  const lockPath = checkoutLockPath(dir);
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fd = openSync(lockPath, 'wx');
      writeSync(fd, `${process.pid}\n`);
      closeSync(fd);
      return () => { try { unlinkSync(lockPath); } catch { /* already released */ } };
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      if (err.code !== 'EEXIST') throw err;
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > CHECKOUT_LOCK_STALE_MS) {
          try { unlinkSync(lockPath); } catch { /* another waiter already cleared it */ }
          continue;
        }
      } catch { /* lock vanished between the failed create and this stat - just retry */ }
      if (Date.now() > deadline) {
        throw new GitError(`timed out waiting for the sync lock on ${dir} (held by another sync)`);
      }
      sleepSync(50);
    }
  }
}

/**
 * Brings a passenger checkout at `dir` level with `base`, cloning it first
 * if this is the first cycle to need it.
 *
 * `githubRemote` (`owner/repo`) is what a first-time clone needs —
 * `ensureRepoCheckout`'s own parameter, the same shape `defaultRepoDir`'s
 * lazy-clone convention already uses elsewhere. `gitRemoteName` (typically
 * `origin`, from the repo's own resolved `branch.remote`) is the LOCAL name
 * `refreshBaseBranch` compares against once the clone exists — a different
 * string with a similar name, so both are required rather than one being
 * derived from the other.
 *
 * A fresh clone lands on whatever the remote's own HEAD default branch is,
 * which is not guaranteed to be `base` (a repo could default to `master`
 * while the ship's contract calls its base `main`) — so a clone that didn't
 * land there switches to it explicitly before reporting `cloned`.
 *
 * Locked for the duration (see `acquireCheckoutLock`) since this is called
 * from two independent processes against the same `dir`.
 */
export function syncPassengerCheckout(
  dir: string, githubRemote: string | undefined, gitRemoteName: string, base: string,
  clone: CloneOpts = {},
): PassengerCheckoutOutcome {
  const release = acquireCheckoutLock(dir);
  try {
    if (!existsSync(`${dir}/.git`) && githubRemote) {
      // A clone that failed is not retried every cycle: the marker records the
      // URL that failed, so a changed origin/scheme (the "something changed")
      // retries and anything else stays quiet after the first warning.
      const url = cloneUrlFor(githubRemote, clone);
      const marker = cloneFailureMarker(dir);
      if (existsSync(marker) && readFileSync(marker, 'utf8').split('\n')[0] === url) {
        return { action: 'clone-failed', detail: readFileSync(marker, 'utf8').split('\n').slice(1).join('\n'), repeat: true };
      }
      try {
        ensureRepoCheckout(dir, githubRemote, clone);
      } catch (e) {
        if (!(e instanceof GitError)) throw e;
        writeFileSync(marker, `${url}\n${e.message}`);
        return { action: 'clone-failed', detail: e.message, repeat: false };
      }
      try { unlinkSync(marker); } catch { /* none to clear */ }
      if (currentBranch(dir) !== base) git(dir, ['checkout', base]);
      return { action: 'cloned', detail: `cloned ${githubRemote} into ${dir}` };
    }
    if (ensureRepoCheckout(dir, githubRemote, clone)) {
      if (currentBranch(dir) !== base) git(dir, ['checkout', base]);
      return { action: 'cloned', detail: `cloned ${githubRemote} into ${dir}` };
    }
    return refreshBaseBranch(dir, gitRemoteName, base);
  } finally {
    release();
  }
}

/** Sits beside the checkout directory (like its `.sync.lock`), so a failed clone leaves nothing inside `dir`. */
export function cloneFailureMarker(dir: string): string {
  return `${dir}.clone-failed`;
}

/**
 * A trial merge of `other` into `sha` with no worktree (CREW-4967):
 * `git merge-tree --write-tree --name-only`, which exits 0 for a clean merge
 * and 1 for a conflict, listing the conflicted paths after the tree id up to
 * the first blank line. Null when it could not run (a git older than 2.38, an
 * unknown ref), so the caller records nothing and fails open.
 */
export function trialMergeConflicts(cwd: string, sha: string, other: string): string[] | null {
  try {
    execGit(cwd, ['merge-tree', '--write-tree', '--name-only', '--no-messages', sha, other]);
    return [];
  } catch (e) {
    const err = e as { status?: number; stdout?: unknown };
    if (err.status !== 1) return null;
    // An unknown ref also exits 1, with no tree id on the first line: that is "could not run", not a conflict.
    const all = String(err.stdout ?? '').split('\n');
    if (!/^[0-9a-f]{40,64}$/.test((all[0] ?? '').trim())) return null;
    const lines = all.slice(1);
    const end = lines.findIndex((l) => l.trim() === '');
    return [...new Set((end < 0 ? lines : lines.slice(0, end)).map((l) => l.trim()).filter(Boolean))];
  }
}
