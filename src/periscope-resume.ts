/**
 * `crew periscope up --resume NNN` (EPIC-077, CREW-2856): bring back the
 * server of a periscope the idle pass stopped. The worktree, ticket and row
 * already exist, so this reruns `ports` (and `isolate` for an isolated
 * periscope, to get the same overrides back) and `preview`, then refreshes the
 * row and closes the `periscope_idle` item.
 */
import { PeriscopeError, parseEnvLines, previewUrlFrom, type HookResult } from './periscope-cmd.ts';
import type { PeriscopeRow } from './tracker.ts';
import { pointedAtEnv } from './periscope-pointed.ts';
import type { PreviewRelay } from './periscope-relay.ts';
import type { PeriscopeSidecar } from './periscope-state.ts';

export interface ResumeDeps {
  /** The live row for the named ticket on this ship, with its tag and `issue_id` number; undefined when there is none. */
  find(ticket: string): Promise<{ row: PeriscopeRow; tag: string; number: string } | undefined>;
  worktreeExists(path: string): boolean;
  /** Creates the drop file in a worktree opened before CREW-2874 (CREW-2874). */
  prepareDropFile?(worktree: string): void;
  /** Starts the periscope proxy in front of the preview URL and returns the viewer's URL (CREW-2880). */
  startProxy?(worktree: string, previewUrl: string, number: string): Promise<string>;
  /**
   * Relayed previews (CREW-3059). `slugFor` is the slug the periscope was opened under (from its
   * local record); when there is one, the tunnel is restarted under it so the same link works
   * again. `record` merges tunnel state into the local record.
   */
  relay?: PreviewRelay & {
    slugFor(ticketRecordId: string): string | undefined;
    record(ticketRecordId: string, patch: Partial<PeriscopeSidecar>): void;
  };
  caps: { idleMinutes: number };
  runHook(name: 'ports' | 'isolate' | 'preview', cwd: string, env: Record<string, string>): Promise<HookResult | null>;
  update(rowId: string, fields: Record<string, unknown>): Promise<void>;
  clearItem(ticketTag: string): void;
  now(): Date;
  say(event: string, message: string, data?: Record<string, unknown>): void;
}

export interface ResumeResult { ticket: string; worktree: string; url: string; periscopeRecordId: string }

const tail = (s: string, n = 20) => s.trimEnd().split('\n').slice(-n).join('\n');

export async function runPeriscopeResume(d: ResumeDeps, ticket: string): Promise<ResumeResult> {
  const found = await d.find(ticket);
  if (!found) throw new PeriscopeError(`no live periscope for ${ticket} on this ship — open one with \`crew periscope up\``);
  const { row, tag, number } = found;
  if (!d.worktreeExists(row.worktree)) {
    throw new PeriscopeError(`the worktree of ${tag} is gone (${row.worktree}); there is nothing to resume`);
  }
  const env: Record<string, string> = { CREW_TICKET: tag };
  const relaySlug = d.relay && d.startProxy ? d.relay.slugFor(row.issue_id) : undefined;
  if (relaySlug) env.CREW_PREVIEW_URL = d.relay!.publicUrl(relaySlug);
  if (row.branch) env.CREW_BRANCH = row.branch;
  const ports = await d.runHook('ports', row.worktree, env);
  if (ports) Object.assign(env, parseEnvLines(ports.output));
  if (row.isolated) {
    const iso = await d.runHook('isolate', row.worktree, env);
    if (iso && iso.code !== 0) throw new PeriscopeError(`isolate failed (exit ${iso.code})\n${tail(iso.output)}`);
    if (iso) Object.assign(env, parseEnvLines(iso.output));
  }
  d.prepareDropFile?.(row.worktree); // a worktree from before CREW-2874 has no drop file yet
  const preview = await d.runHook('preview', row.worktree, { ...env, CREW_PREVIEW_HOST: row.host || 'localhost', ...pointedAtEnv(row.worktree) });
  if (!preview || preview.code !== 0) {
    throw new PeriscopeError(`preview exited ${preview?.code ?? 'without running'}\n${tail(preview?.output ?? '')}`);
  }
  let url = previewUrlFrom(preview.output);
  if (!url) throw new PeriscopeError(`preview printed no URL as its last line\n${tail(preview.output)}`);

  if (d.startProxy) {
    try {
      url = await d.startProxy(row.worktree, url, /(\d+)$/.exec(tag)?.[1] ?? '0');
    } catch (e) {
      throw new PeriscopeError(`starting the periscope proxy failed: ${(e as Error).message}`);
    }
  }

  let localUrl: string | undefined;
  if (relaySlug) {
    const outcome = await d.relay!.open(relaySlug, url);
    if (outcome.ok) {
      localUrl = url;
      url = d.relay!.publicUrl(relaySlug);
      d.relay!.record(row.issue_id, {
        url, localUrl, slug: relaySlug, tunnelPid: outcome.pid, tunnelStartedAt: d.now().toISOString(),
        tunnelSettled: true, tunnelQuickExits: 0, tunnelStopped: undefined,
      });
    } else {
      // The slug is kept so the next `--resume` can try again; the respawn step leaves it alone meanwhile.
      d.relay!.record(row.issue_id, { url, localUrl: undefined, tunnelPid: undefined, tunnelStopped: true });
      d.say('warning', `the preview is not relayed: ${outcome.reason}; it is reachable at ${url} on the ship's network only`, { url });
    }
  }

  const now = d.now();
  await d.update(row.id, {
    url,
    last_activity_at: now.toISOString(),
    expires_at: new Date(now.getTime() + d.caps.idleMinutes * 60_000).toISOString(),
  });
  d.clearItem(tag);
  d.say('resumed', `preview at ${url}`, { url });
  return { ticket: tag, worktree: row.worktree, url, periscopeRecordId: row.id };
}
