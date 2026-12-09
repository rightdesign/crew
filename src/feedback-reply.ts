/**
 * Replies on the pull request once a feedback round's changes are pushed
 * (CREW-4683, EPIC-118 Map v1 §12).
 *
 * `feedback-answer.ts` records the dev lane's per-item outcome as a
 * `feedback_round_outcome` event. For each item the lane changed code for, this
 * tells the reviewer which commit holds the change. It runs in the same place
 * as the answers (after the review hand-off's own writes), so a refused reply
 * never undoes a push and never holds the ticket:
 *
 *   - a reply is due when the outcome says the round made commits and the
 *     review hand-off has since pushed (a `review` event newer than the
 *     outcome). A first hand-off has no outcome, so nothing is due
 *   - the commit named is the one the hand-off recorded in that `review` event
 *   - one reply per item per round: a `feedback_change_reply_posted` event
 *     records it, and each reply carries a hidden per-round tag the thread is
 *     searched for before posting, so a crash between the post and the event
 *     cannot post a second one
 *   - a failure is a ship-attention item naming the pull request, retried next
 *     cycle. Threads are never resolved, no review is dismissed or requested,
 *     and no reaction is added
 */

import { readForgeToken, forgeDescriptorFor, ForgeError, normalizeForgeHost, type ForgesConfig } from './forges.ts';
import { crewSignature, parsePullUrl, type Fetcher } from './pr-feedback.ts';
import { clearShipAttention, raiseShipAttention, type RaiseOptions, type ShipAttentionItem } from './ship-attention.ts';
import { answerRequest, OUTCOME_EVENT, REPLY_ATTENTION, type ItemOutcome } from './feedback-answer.ts';
import { ROUND_EVENT, type RoundItemDetail } from './feedback-round.ts';
import type { Contract } from './contract.ts';
import type { Emitter } from './events.ts';
import { displayKey, type RunnerEvent, type Ticket } from './tracker.ts';

export const CHANGE_REPLY_POSTED_EVENT = 'feedback_change_reply_posted';
const REVIEW_EVENT = 'review';

/** Reads a list of comments from the forge. Separate from `Fetcher`, which only posts. */
export type Reader = (
  url: string,
  init: { method: 'GET'; headers: Record<string, string>; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

const at = (e: RunnerEvent): number => Date.parse(e.occurred_at ?? e.created_at ?? '') || 0;

/** The hidden tag that says this comment is the reply for one item of one round. Still carries the crew's marker, so it is never feedback. */
export const replyTag = (round: string, item: string): string => `<!-- crew:pr-feedback-reply round=${round} item=${item} -->`;

/** The abbreviated commit a `review` hand-off event says it pushed: "Pushed `branch` (abcd1234) to ...". */
export function pushedCommitOf(body: string | null | undefined): string | null {
  return /^Pushed `[^`]+` \(([0-9a-f]{7,40})\)/.exec((body ?? '').trim())?.[1] ?? null;
}

export function changeReplyText(host: string, remote: string, commit: string, change: string): string {
  const url = `https://${normalizeForgeHost(host)}/${remote}/commit/${commit}`;
  return `Changed in [\`${commit.slice(0, 8)}\`](${url}): ${change.trim()}`;
}

export interface DueReply { ticketId: string; round: string; item: string; change: string; detail: RoundItemDetail; commit: string }

/** Every change reply that is due and not yet recorded as posted. */
export function dueReplies(ticketIds: Set<string>, outcomes: RunnerEvent[], rounds: RunnerEvent[], reviews: RunnerEvent[], posted: RunnerEvent[]): DueReply[] {
  const done = new Set(posted.map((e) => `${e.record_id}|${e.metadata?.round}|${e.metadata?.item}`));
  const out: DueReply[] = [];
  for (const ev of outcomes) {
    if (!ticketIds.has(ev.record_id) || ev.metadata?.commits !== true) continue;
    const round = String(ev.metadata?.round ?? '');
    // The first hand-off for review after the outcome is the push that carries the round's commits.
    const push = reviews.filter((r) => r.record_id === ev.record_id && at(r) > at(ev)).sort((a, b) => at(a) - at(b))[0];
    const commit = pushedCommitOf(push?.message);
    if (!round || !commit) continue;
    const detail = new Map<string, RoundItemDetail>();
    for (const r of rounds.filter((e) => e.record_id === ev.record_id && String(e.metadata?.round ?? '') === round)) {
      for (const x of Array.isArray(r.metadata?.items) ? (r.metadata!.items as Array<{ id?: string; detail?: RoundItemDetail }>) : []) if (x.id && x.detail) detail.set(x.id, x.detail);
    }
    for (const it of Array.isArray(ev.metadata?.items) ? (ev.metadata!.items as ItemOutcome[]) : []) {
      const d = detail.get(it.id);
      if (it.action !== 'change' || !it.change || !d || done.has(`${ev.record_id}|${round}|${it.id}`)) continue;
      out.push({ ticketId: ev.record_id, round, item: it.id, change: it.change, detail: d, commit });
    }
  }
  return out;
}

export interface ReplyInput {
  tracker: {
    postEvent(ticketId: string, body: string, memberId: string, type?: string, extra?: Record<string, unknown>): Promise<void>;
    events(type: string): Promise<RunnerEvent[]>;
    ticket(id: string): Promise<Ticket>;
  };
  contract: Contract;
  emit: Emitter;
  routeName: string;
  seat: string;
  /** The lane named in the signature. */
  role: string;
  /** Only tickets of this repository. */
  ticketIds: Set<string>;
  forges: ForgesConfig | undefined;
  stateDir: string;
  attention: RaiseOptions;
  fetcher?: Fetcher;
  reader?: Reader;
  env?: NodeJS.ProcessEnv;
  dryRun?: boolean;
}

const attentionKey = (route: string, remote: string, number: number): string => `${REPLY_ATTENTION}:${route}:${remote.toLowerCase()}#${number}:change`;

export function changeReplyFailedItem(route: string, remote: string, number: number, why: string, nowIso = new Date().toISOString()): ShipAttentionItem {
  return {
    kind: 'pr_feedback_reply_failed', key: attentionKey(route, remote, number), since: nowIso,
    message: `${route}: a reply on ${remote} pull request #${number} saying which commit holds a requested change could not be posted (${why}). It is retried every cycle; resumes automatically once the forge credential can comment on that pull request`,
    remedy: { action: 'none', route, repo: remote, detail: `give the forge credential write access to comment on ${remote} pull requests` },
  };
}

function apiBase(host: string): string {
  const h = normalizeForgeHost(host);
  return h === 'github.com' ? 'https://api.github.com' : `https://${h}/api/v3`;
}

/** Whether the pull request already carries a comment with `tag`. Throws when it cannot tell. */
async function tagged(read: Reader, token: string, host: string, remote: string, number: number, tag: string): Promise<boolean> {
  for (const path of [`pulls/${number}/comments`, `issues/${number}/comments`]) {
    for (let page = 1; page <= 10; page++) {
      const res = await read(`${apiBase(host)}/repos/${remote}/${path}?per_page=100&page=${page}`, {
        method: 'GET', headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'crew' }, signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) throw new Error(`${host} answered ${res.status} reading the comments`);
      const rows = (await res.json()) as Array<{ body?: string | null }>;
      if (rows.some((r) => (r.body ?? '').includes(tag))) return true;
      if (rows.length < 100) break;
    }
  }
  return false;
}

/** Posts every due change reply. Never throws. Returns the number posted. */
export async function postChangeReplies(i: ReplyInput): Promise<number> {
  let posted = 0;
  try {
    const [outcomes, rounds, reviews, done] = await Promise.all([
      i.tracker.events(OUTCOME_EVENT), i.tracker.events(ROUND_EVENT), i.tracker.events(REVIEW_EVENT), i.tracker.events(CHANGE_REPLY_POSTED_EVENT),
    ]);
    const due = dueReplies(i.ticketIds, outcomes, rounds, reviews, done);
    const failed = new Map<string, { remote: string; number: number; why: string }>();
    const ok = new Map<string, { remote: string; number: number }>();
    const read = i.reader ?? (fetch as unknown as Reader);
    for (const r of due) {
      const pr = parsePullUrl(r.detail.url);
      if (!pr || forgeDescriptorFor(pr.host).kind !== 'github') continue;
      const key = `${pr.remote}#${pr.number}`;
      if (failed.has(key)) continue;
      if (i.dryRun) { i.emit.emit(`would reply on ${key} naming ${r.commit.slice(0, 8)}`, { step: 'release' }); continue; }
      let token: string | null;
      try { token = readForgeToken(i.forges, pr.host, i.stateDir, i.env); } catch (e) {
        failed.set(key, { remote: pr.remote, number: pr.number, why: e instanceof ForgeError ? e.message : `the forge credential for ${pr.host} could not be read` }); continue;
      }
      if (!token) { failed.set(key, { remote: pr.remote, number: pr.number, why: `no forge credential is stored for ${pr.host}` }); continue; }
      const tag = replyTag(r.round, r.item);
      try {
        const already = await tagged(read, token, pr.host, pr.remote, pr.number, tag);
        if (!already) {
          const ticket = await i.tracker.ticket(r.ticketId);
          const text = `${changeReplyText(pr.host, pr.remote, r.commit, r.change)}${crewSignature({ seat: i.role, ticket: displayKey(ticket) })}\n${tag}`;
          const req = answerRequest(pr.host, pr.remote, pr.number, r.detail, text);
          const res = await (i.fetcher ?? (fetch as unknown as Fetcher))(req.url, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'crew' },
            body: JSON.stringify(req.body), signal: AbortSignal.timeout(20_000),
          });
          if (!res.ok) { failed.set(key, { remote: pr.remote, number: pr.number, why: `${pr.host} answered ${res.status}` }); continue; }
          posted++;
        }
      } catch (e) { failed.set(key, { remote: pr.remote, number: pr.number, why: (e as Error).message }); continue; }
      ok.set(key, { remote: pr.remote, number: pr.number });
      await i.tracker.postEvent(r.ticketId, `Replied to ${r.detail.url} on the pull request with the commit that holds the change.`, i.seat, CHANGE_REPLY_POSTED_EVENT, { round: r.round, item: r.item, commit: r.commit });
    }
    for (const f of failed.values()) await raiseShipAttention(i.attention, changeReplyFailedItem(i.routeName, f.remote, f.number, f.why));
    for (const [key, v] of ok) if (!failed.has(key)) clearShipAttention(i.attention.state, attentionKey(i.routeName, v.remote, v.number));
  } catch (e) {
    i.emit.warn(`replies to pull request feedback were not posted this cycle: ${(e as Error).message}`, { step: 'release' });
  }
  return posted;
}
