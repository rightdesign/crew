/**
 * The dev lane's side of a pull request feedback round (CREW-4682, EPIC-118
 * Map v1 §10, §11).
 *
 * `feedback-round.ts` puts approved items on a ticket and returns it to the dev
 * queue. This module covers what happens then:
 *
 *   brief     `openRound` finds the round the ticket is carrying and
 *             `feedbackRoundBrief` lists its items for the lane
 *   report    the lane reports, in a ticket comment holding one fenced
 *             `crew-feedback-outcome` JSON block, what it did for each item:
 *             `change`, `answer` or `nothing`. `parseOutcome` reads it
 *   settle    `settleRound` runs when the lane hands off. It records the
 *             outcome as an event (which closes the round). With no commits
 *             beyond what QA verified, the ticket goes straight back to the
 *             review status; with commits, the normal hand-off to QA stands
 *   answer    `postPendingAnswers` posts each `answer` item on GitHub, signed
 *             and marked (so it never starts a round), retrying on the next
 *             cycle; a failed post is a ship-attention item, never a failed run
 *
 * The record of all of it is events on the ticket, so every ship reads the
 * same answer.
 */

import { readForgeToken, forgeDescriptorFor, normalizeForgeHost, ForgeError, type ForgesConfig } from './forges.ts';
import { crewSignature, parsePullUrl, type Fetcher } from './pr-feedback.ts';
import { clearShipAttention, raiseShipAttention, type RaiseOptions, type ShipAttentionItem } from './ship-attention.ts';
import { verifiedShaFor } from './verified-tip.ts';
import { ROUND_EVENT, type RoundItemDetail } from './feedback-round.ts';
import type { Contract } from './contract.ts';
import type { Emitter } from './events.ts';
import { displayKey, type Comment, type RunnerEvent, type Ticket } from './tracker.ts';

export const OUTCOME_EVENT = 'feedback_round_outcome';
export const ANSWER_POSTED_EVENT = 'feedback_answer_posted';
export const OUTCOME_FENCE = 'crew-feedback-outcome';

export type ItemAction = 'change' | 'answer' | 'nothing';

export interface RoundItem { id: string; detail: RoundItemDetail }
export interface OpenRound { round: string; items: RoundItem[] }

const at = (e: RunnerEvent): string => e.occurred_at ?? e.created_at ?? '';

/**
 * The round `ticketId` is carrying: its newest round event that no outcome has
 * closed, with the items that recorded a detail. Null when there is none.
 */
export function openRound(ticketId: string, rounds: RunnerEvent[], outcomes: RunnerEvent[]): OpenRound | null {
  const closed = new Set(outcomes.filter((e) => e.record_id === ticketId).map((e) => String(e.metadata?.round ?? '')));
  const mine = rounds.filter((e) => e.record_id === ticketId).sort((a, b) => Date.parse(at(b)) - Date.parse(at(a)));
  const newest = mine[0];
  if (!newest) return null;
  const round = String(newest.metadata?.round ?? '');
  if (!round || closed.has(round)) return null;
  const raw = newest.metadata?.items;
  const items = (Array.isArray(raw) ? raw : []).flatMap((x): RoundItem[] => {
    const r = x as { id?: unknown; detail?: RoundItemDetail };
    return typeof r?.id === 'string' && r.detail && typeof r.detail.url === 'string' ? [{ id: r.id, detail: r.detail }] : [];
  });
  return items.length > 0 ? { round, items } : null;
}

const quote = (text: string): string => text.trim().split('\n').map((l) => `> ${l}`).join('\n');

/** The brief's section for a run that resumes a ticket carrying an open round (Map §10). */
export function feedbackRoundBrief(ticket: Pick<Ticket, 'issue_id' | 'issue_tag'>, r: OpenRound): string {
  const tag = displayKey(ticket as Ticket);
  const lines = [
    `### Pull request feedback round on ${tag}`,
    '',
    `This ticket came back from review with approved pull request feedback. Resume its existing branch; do not start a new one. Approval makes an item your business, not an order: verify each against the code, and do not make a change you can show to be wrong. For **each** item below do exactly one of:`,
    '',
    '- **change**: make the change (a commit on the branch).',
    '- **answer**: answer a question, or give your reasoning for not making a change you judge wrong. The crew posts your answer on the pull request; never post on GitHub yourself.',
    '- **nothing**: a remark that asks for no change and no answer.',
    '',
    `Report the outcome in one ticket comment holding this block, one entry per item (\`item\` is the item's link below), then hand off as usual:`,
    '',
    '```' + OUTCOME_FENCE,
    JSON.stringify({ round: r.round, items: [{ item: '<link>', action: 'change', change: 'one line on what changed' }, { item: '<link>', action: 'answer', answer: 'the reply text' }, { item: '<link>', action: 'nothing' }] }, null, 2),
    '```',
    '',
    'If you make no commit at all, set `fixed` anyway: the crew sees the branch is unchanged and returns the ticket to review without a QA run.',
    '',
    `Round ${r.round}, ${r.items.length} item(s):`,
  ];
  r.items.forEach((it, n) => {
    const d = it.detail;
    const where = d.path ? ` on \`${d.path}${typeof d.line === 'number' ? `:${d.line}` : ''}\`` : '';
    lines.push('', `${n + 1}. ${d.kind} by ${d.author ? `@${d.author}` : 'a deleted account'}${where}, approved by ${d.approvedBy.map((a) => `@${a}`).join(', ') || 'a person assigned to the project'}`, `   Link: ${d.url}`, '', quote(d.body).replace(/^/gm, '   '));
    for (const rep of d.approvingReplies) lines.push('', `   Approving reply from @${rep.author}:`, '', quote(rep.body).replace(/^/gm, '   '));
  });
  return lines.join('\n');
}

// --- the lane's report ------------------------------------------------------

export interface ItemOutcome { id: string; url: string; action: ItemAction; answer?: string; change?: string }
export type ParsedOutcome = { ok: true; items: ItemOutcome[] } | { ok: false; problems: string[] };

const FENCE_RE = new RegExp('```' + OUTCOME_FENCE + '[^\\n]*\\n([\\s\\S]*?)```', 'g');

/** The outcome a comment carries for `round`, or the problems that stop it being read. A comment with no block is `null`. */
export function parseOutcome(body: string, round: OpenRound): ParsedOutcome | null {
  const blocks = [...body.matchAll(FENCE_RE)];
  const last = blocks[blocks.length - 1];
  if (!last) return null;
  let json: { round?: unknown; items?: unknown };
  try { json = JSON.parse(last[1]!) as typeof json; } catch { return { ok: false, problems: [`the \`${OUTCOME_FENCE}\` block is not valid JSON`] }; }
  const raw = Array.isArray(json.items) ? json.items : [];
  const problems: string[] = [];
  const out = new Map<string, ItemOutcome>();
  for (const x of raw) {
    const r = x as { item?: unknown; action?: unknown; answer?: unknown; change?: unknown };
    const ref = typeof r?.item === 'string' ? r.item.trim() : '';
    const it = round.items.find((i) => i.detail.url === ref || i.id === ref);
    if (!it) { problems.push(`"${ref}" is not one of the round's items`); continue; }
    if (r.action !== 'change' && r.action !== 'answer' && r.action !== 'nothing') { problems.push(`${it.detail.url}: action must be change, answer or nothing`); continue; }
    const answer = typeof r.answer === 'string' ? r.answer.trim() : '';
    const change = typeof r.change === 'string' ? r.change.trim() : '';
    if (r.action === 'answer' && !answer) { problems.push(`${it.detail.url}: an answer needs its text`); continue; }
    if (r.action === 'change' && !change) { problems.push(`${it.detail.url}: a change needs one line on what changed`); continue; }
    out.set(it.id, { id: it.id, url: it.detail.url, action: r.action, ...(answer && r.action === 'answer' ? { answer } : {}), ...(change && r.action === 'change' ? { change } : {}) });
  }
  for (const it of round.items) if (!out.has(it.id) && !problems.some((p) => p.startsWith(it.detail.url))) problems.push(`${it.detail.url}: no entry for this item`);
  return problems.length > 0 ? { ok: false, problems } : { ok: true, items: round.items.map((i) => out.get(i.id)!) };
}

export interface SettleWriter {
  updateTicket(id: string, patch: Record<string, unknown>): Promise<unknown>;
  postEvent(ticketId: string, body: string, memberId: string, type?: string, extra?: Record<string, unknown>): Promise<void>;
  postComment?(ticketId: string, body: string, memberId: string): Promise<void>;
  events?(type: string): Promise<RunnerEvent[]>;
  comments?(limit?: number): Promise<Comment[]>;
}

export type Settlement =
  /** No open round, or a writer that cannot read one: the hand-off is judged as before. */
  | { kind: 'none' }
  /** The round has commits; the ordinary hand-off to QA goes on. */
  | { kind: 'changed' }
  /** No commits: the ticket went back to the review status. */
  | { kind: 'answered' }
  /** The lane's report is missing or unreadable; `note` says what to fix. */
  | { kind: 'missing'; note: string };

export interface SettleInput {
  writer: SettleWriter;
  contract: Contract;
  ticket: Ticket;
  /** The branch tip the hand-off pushed. */
  tip: string;
  seatId: string;
  hold?: { column: string };
  /** ISO time the run started: only the seat's comments since then are read. */
  since?: string;
}

/** The open round on `ticket`, or null; a writer that cannot read events has none. */
export async function openRoundFor(w: Pick<SettleWriter, 'events'>, ticket: Ticket): Promise<OpenRound | null> {
  if (!w.events) return null;
  const [rounds, outcomes] = await Promise.all([w.events(ROUND_EVENT), w.events(OUTCOME_EVENT)]);
  return openRound(ticket.id, rounds, outcomes);
}

/** The newest outcome the seat reported for the round since the run began. */
async function reportedOutcome(i: SettleInput, round: OpenRound): Promise<ParsedOutcome | null> {
  if (!i.writer.comments) return null;
  const cc = i.contract.comments;
  const from = i.since ? Date.parse(i.since) : NaN;
  const mine = (await i.writer.comments())
    .map((c) => c as unknown as Record<string, unknown>)
    .filter((r) => r[cc.parent] === i.ticket.id && r[cc.author] === i.seatId && (Number.isNaN(from) || Date.parse(String(r[cc.createdAt] ?? '')) >= from))
    .sort((a, b) => String(b[cc.createdAt] ?? '').localeCompare(String(a[cc.createdAt] ?? '')));
  let problem: ParsedOutcome | null = null;
  for (const c of mine) {
    const p = parseOutcome(String(c[cc.body] ?? ''), round);
    if (p?.ok) return p;
    if (p && !problem) problem = p;
  }
  return problem;
}

const MISSING_MARKER = '**Hand-off bounced: the pull request feedback round has no readable outcome.**';

/**
 * Called when the dev lane hands off (the ticket is at the hand-off status and
 * its branch is pushed at `tip`). Records the lane's per-item outcome and, when
 * the branch is still what QA verified, returns the ticket to the review status.
 */
export async function settleRound(i: SettleInput): Promise<Settlement> {
  const round = await openRoundFor(i.writer, i.ticket);
  if (!round) return { kind: 'none' };
  const parsed = await reportedOutcome(i, round);
  if (!parsed || !parsed.ok) {
    const why = parsed ? parsed.problems.map((p) => `- ${p}`).join('\n') : `No comment from this seat since the run began holds a \`${OUTCOME_FENCE}\` block.`;
    return {
      kind: 'missing',
      note: `${MISSING_MARKER}\n\n${why}\n\nSet back to \`in_progress\`. Post one comment with the \`${OUTCOME_FENCE}\` block (the brief shows its shape): an entry for every item of round ${round.round}, \`change\`, \`answer\` or \`nothing\`, then set \`fixed\` again.`,
    };
  }
  const pushes = await i.writer.events!('pushed');
  const verified = verifiedShaFor(i.ticket, i.contract.columns.verifiedSha, pushes);
  const unchanged = !!verified && (i.tip.startsWith(verified) || verified.startsWith(i.tip));
  const summary = parsed.items.map((o) => `- ${o.action} — ${o.url}${o.change ? `: ${o.change}` : ''}`).join('\n');
  await i.writer.postEvent(i.ticket.id,
    `Pull request feedback round ${round.round} answered by the dev lane:\n\n${summary}`, i.seatId, OUTCOME_EVENT,
    { round: round.round, commits: !unchanged, items: parsed.items });
  if (!unchanged) return { kind: 'changed' };
  const reviewing = i.contract.statuses.reviewing;
  if (!reviewing) return { kind: 'changed' };
  await i.writer.updateTicket(i.ticket.id, {
    status: reviewing, [i.contract.columns.assignee]: null, ...(i.hold ? { [i.hold.column]: null } : {}),
  });
  const note = `Pull request feedback round ${round.round} was answered without a change: ${parsed.items.length} item(s), the branch is still at the commit QA verified (\`${verified!.slice(0, 12)}\`), so it went back to \`${reviewing}\` without a QA run.`;
  if (i.writer.postComment) await i.writer.postComment(i.ticket.id, note, i.seatId).catch(() => undefined);
  return { kind: 'answered' };
}

// --- posting the answers ----------------------------------------------------

export const REPLY_ATTENTION = 'pr_feedback_reply_failed';

export function replyFailedItem(route: string, remote: string, why: string, nowIso = new Date().toISOString()): ShipAttentionItem {
  return {
    kind: 'pr_feedback_reply_failed', key: `${REPLY_ATTENTION}:${route}:${remote.toLowerCase()}`, since: nowIso,
    message: `${route}: an answer to pull request feedback could not be posted on ${remote} (${why}). It is retried every cycle; resumes automatically once the forge credential can comment on its pull requests`,
    remedy: { action: 'none', route, repo: remote, detail: `give the forge credential write access to comment on ${remote} pull requests` },
  };
}

/** Where an answer goes: a reply in the thread (numeric comment id from the item's link), else a conversation comment quoting the item. */
export function answerRequest(host: string, remote: string, number: number, item: { kind: RoundItemDetail['kind']; url: string }, body: string):
  { url: string; body: Record<string, unknown> } {
  const h = normalizeForgeHost(host);
  const api = h === 'github.com' ? 'https://api.github.com' : `https://${h}/api/v3`;
  const threadComment = item.kind === 'thread' ? /#discussion_r(\d+)/.exec(item.url)?.[1] : undefined;
  if (threadComment) return { url: `${api}/repos/${remote}/pulls/${number}/comments`, body: { body, in_reply_to: Number(threadComment) } };
  return { url: `${api}/repos/${remote}/issues/${number}/comments`, body: { body: `Replying to ${item.url}\n\n${body}` } };
}

export interface AnswerInput {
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
  /** Only outcomes on these tickets are posted: the repository's own. */
  ticketIds: Set<string>;
  forges: ForgesConfig | undefined;
  stateDir: string;
  attention: RaiseOptions;
  fetcher?: Fetcher;
  env?: NodeJS.ProcessEnv;
  dryRun?: boolean;
}

interface PostFetch { ok: boolean; status: number }

/** Posts every `answer` item an outcome recorded that GitHub has not yet received. Never throws. Returns the number posted. */
export async function postPendingAnswers(i: AnswerInput): Promise<number> {
  let posted = 0;
  try {
    const [outcomes, done, rounds] = await Promise.all([i.tracker.events(OUTCOME_EVENT), i.tracker.events(ANSWER_POSTED_EVENT), i.tracker.events(ROUND_EVENT)]);
    const postedKeys = new Set(done.map((e) => `${e.record_id}|${e.metadata?.round}|${e.metadata?.item}`));
    const failed = new Map<string, string>();
    const ok = new Set<string>();
    for (const ev of outcomes) {
      if (!i.ticketIds.has(ev.record_id)) continue;
      const round = String(ev.metadata?.round ?? '');
      const items = Array.isArray(ev.metadata?.items) ? (ev.metadata!.items as ItemOutcome[]) : [];
      const detail = new Map<string, RoundItemDetail>();
      for (const r of rounds.filter((e) => e.record_id === ev.record_id && String(e.metadata?.round ?? '') === round)) {
        for (const x of Array.isArray(r.metadata?.items) ? (r.metadata!.items as Array<{ id?: string; detail?: RoundItemDetail }>) : []) if (x.id && x.detail) detail.set(x.id, x.detail);
      }
      for (const it of items) {
        if (it.action !== 'answer' || !it.answer || postedKeys.has(`${ev.record_id}|${round}|${it.id}`)) continue;
        const d = detail.get(it.id);
        const pr = parsePullUrl(d?.url ?? it.url);
        if (!d || !pr || forgeDescriptorFor(pr.host).kind !== 'github') continue;
        const key = pr.remote;
        if (failed.has(key)) continue;
        if (i.dryRun) { i.emit.emit(`would post an answer on ${pr.remote}#${pr.number}`, { step: 'release' }); continue; }
        let token: string | null;
        try { token = readForgeToken(i.forges, pr.host, i.stateDir, i.env); } catch (e) {
          failed.set(key, e instanceof ForgeError ? e.message : `the forge credential for ${pr.host} could not be read`); continue;
        }
        if (!token) { failed.set(key, `no forge credential is stored for ${pr.host}`); continue; }
        const ticket = await i.tracker.ticket(ev.record_id);
        const req = answerRequest(pr.host, pr.remote, pr.number, d, `${it.answer}${crewSignature({ seat: i.role, ticket: displayKey(ticket) })}`);
        let res: PostFetch;
        try {
          res = await (i.fetcher ?? (fetch as unknown as Fetcher))(req.url, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'crew' },
            body: JSON.stringify(req.body), signal: AbortSignal.timeout(20_000),
          });
        } catch (e) { failed.set(key, `${pr.host} could not be reached: ${(e as Error).message}`); continue; }
        if (!res.ok) { failed.set(key, `${pr.host} answered ${res.status}`); continue; }
        ok.add(key);
        posted++;
        await i.tracker.postEvent(ev.record_id, `Posted the answer to ${d.url} on the pull request.`, i.seat, ANSWER_POSTED_EVENT, { round, item: it.id });
      }
    }
    for (const [remote, why] of failed) await raiseShipAttention(i.attention, replyFailedItem(i.routeName, remote, why));
    for (const remote of ok) if (!failed.has(remote)) clearShipAttention(i.attention.state, `${REPLY_ATTENTION}:${i.routeName}:${remote.toLowerCase()}`);
  } catch (e) {
    i.emit.warn(`answers to pull request feedback were not posted this cycle: ${(e as Error).message}`, { step: 'release' });
  }
  return posted;
}
