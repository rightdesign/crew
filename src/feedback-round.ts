/**
 * Starting a feedback round on a ticket under review (CREW-4681, EPIC-118 Map
 * v1 §8, §9, §13, §14).
 *
 * `pr-feedback.ts` says which items on a ticket's pull request a qualifying
 * person approved. This acts on that: when the pull request has been quiet
 * long enough it puts the approved items on the ticket as comments, records
 * which items were taken, and moves the ticket from the review status back to
 * in progress by the project's work mode. The dev lane, or the design lane for a
 * `needs_design` ticket, then resumes the branch.
 *
 * Order, so that a failure part-way never loses or repeats an item:
 *
 *   1. one comment per approved item, each carrying a `Link:` line; a comment
 *      whose link is already on the ticket is not posted again
 *   2. a `feedback_round` event on the ticket naming the items taken
 *   3. the move out of the review status, then a `feedback_round_moved` event
 *
 * The record is an event on the ticket's own log, not ship state, so every
 * ship reads the same answer. A cycle that finds a round recorded but never
 * moved (a failure between 2 and 3) completes the move and posts nothing.
 *
 * A taken item is not taken again when it is edited on GitHub. It is taken
 * again only when a qualifying person has since replied approvingly (a reply
 * whose link the record does not hold).
 *
 * CREW-4846 (Map v2 §9, §10, §15): an item the repository's named automated
 * reviewer wrote (standing `automated`) is taken like an approved one, with a
 * ticket comment that says no person has approved it, and the round's record
 * marks it `automated`. A pull request gets at most `MAX_AUTOMATED_ROUNDS`
 * rounds that took an automated item, counted from the ticket's own events;
 * past that, automated items are as good as `waiting` and the ticket gets one
 * comment saying so. An item taken as automated and later approved by a
 * qualifying person is taken once more, as approved.
 */

import type { Contract } from './contract.ts';
import type { Emitter } from './events.ts';
import type { TicketFeedback, FeedbackItem, FeedbackInput, FeedbackResult } from './pr-feedback.ts';
import type { GithubCrewRow } from './github-people.ts';
import { DEFAULT_FEEDBACK_QUIET_MINUTES } from './repo-config.ts';
import { modeOf, type WorkMode, type WorkModes } from './work-mode.ts';
import { countStandings, type TicketFeedbackState } from './feedback-state.ts';
import { displayKey, type Comment, type RunnerEvent, type Ticket, type Tracker, type StatusChange } from './tracker.ts';

export const ROUND_EVENT = 'feedback_round';
export const ROUND_MOVED_EVENT = 'feedback_round_moved';
export const UNADDRESSED_EVENT = 'feedback_unaddressed';
export const LIMIT_EVENT = 'feedback_limit';
/** CREW-5010: a pull request's feedback waits for a person's approval, said once per pull request. */
export const WAITING_EVENT = 'feedback_waiting';
/** CREW-4847: the crew asked a person about an item (`feedback-answer.ts` posts it). */
export const QUESTION_EVENT = 'feedback_question_posted';
/** Rounds that took an automated item, at most, per pull request (Map v2 §9). */
export const MAX_AUTOMATED_ROUNDS = 3;

/** What a round recorded for one item: its id and the approving replies it already carried. */
export interface TakenItem {
  id: string;
  replies: string[];
  /** CREW-4846: the item was taken on the strength of an automated reviewer's remark alone, with no person's approval. */
  automated?: boolean;
  /** CREW-4682: what the dev lane's brief lists for the item. Absent on a round recorded before it existed. */
  detail?: RoundItemDetail;
}

/** One taken item as the dev lane's brief shows it (Map §10). */
export interface RoundItemDetail {
  kind: FeedbackItem['kind'];
  /** CREW-4846: an automated reviewer's suggestion that no person approved. */
  automated?: boolean;
  /** CREW-5009: taken because a person sent the ticket back from review; no approval on the pull request. */
  sentBack?: boolean;
  /** The link the item's ticket comment carries: the newest approving reply, else the item. */
  url: string;
  author: string | null;
  approvedBy: string[];
  path?: string;
  line?: number;
  body: string;
  approvingReplies: Array<{ author: string; body: string }>;
}

export type RoundDecision =
  | { kind: 'none' }
  | { kind: 'wait'; until: string }
  | { kind: 'start'; items: FeedbackItem[] }
  | { kind: 'unaddressed'; items: FeedbackItem[] }
  /** Untaken automated items past the limit of rounds, and the notice has not been posted. */
  | { kind: 'limit'; items: FeedbackItem[] };

/** Item id -> the approving-reply links already taken. */
export type TakenMap = Map<string, Set<string>>;

/** Everything the events say about one ticket's rounds. */
export interface RoundHistory {
  taken: TakenMap;
  /** A round recorded whose move out of the review status is not on record, if any. */
  unmoved?: { round: string; at: string };
  unaddressedPosted: boolean;
  /** Item ids every taking of which was automated: a later approval takes them again, as approved. */
  automatedOnly: Set<string>;
  /** Rounds on record that took at least one automated item. */
  automatedRounds: number;
  limitPosted: boolean;
  /** CREW-4847: item ids the crew asked a person about. */
  asked: Set<string>;
}

const at = (e: RunnerEvent): string => e.occurred_at ?? e.created_at ?? '';

function takenFrom(e: RunnerEvent): TakenItem[] {
  const raw = e.metadata?.items;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((x): TakenItem[] => {
    const r = x as { id?: unknown; replies?: unknown };
    if (typeof r?.id !== 'string') return [];
    const automated = (x as { automated?: unknown }).automated === true;
    return [{ id: r.id, replies: Array.isArray(r.replies) ? r.replies.filter((u): u is string => typeof u === 'string') : [], ...(automated ? { automated } : {}) }];
  });
}

/**
 * What the board's events say about `ticket`'s rounds. `statusChanges` lets a
 * round whose "moved" event never posted still read as moved when the status
 * has changed since; a log that does not track status passes none.
 */
export function roundHistory(
  ticketId: string, rounds: RunnerEvent[], moved: RunnerEvent[], unaddressed: RunnerEvent[], statusChanges: StatusChange[] = [], limit: RunnerEvent[] = [], questions: RunnerEvent[] = [],
): RoundHistory {
  const mine = rounds.filter((e) => e.record_id === ticketId).sort((a, b) => Date.parse(at(a)) - Date.parse(at(b)));
  const taken: TakenMap = new Map();
  const automatedOnly = new Set<string>();
  let automatedRounds = 0;
  for (const e of mine) {
    const items = takenFrom(e);
    if (items.some((it) => it.automated)) automatedRounds++;
    for (const it of items) {
      const set = taken.get(it.id) ?? new Set<string>();
      it.replies.forEach((u) => set.add(u));
      taken.set(it.id, set);
      if (it.automated) automatedOnly.add(it.id); else automatedOnly.delete(it.id);
    }
  }
  const movedRounds = new Set(moved.filter((e) => e.record_id === ticketId).map((e) => String(e.metadata?.round ?? '')));
  const newest = mine[mine.length - 1];
  const round = newest ? String(newest.metadata?.round ?? '') : '';
  const changedSince = newest ? statusChanges.some((s) => s.record_id === ticketId && Date.parse(s.occurred_at) > Date.parse(at(newest))) : false;
  return {
    taken,
    ...(newest && round && !movedRounds.has(round) && !changedSince ? { unmoved: { round, at: at(newest) } } : {}),
    unaddressedPosted: unaddressed.some((e) => e.record_id === ticketId),
    automatedOnly, automatedRounds,
    limitPosted: limit.some((e) => e.record_id === ticketId),
    asked: new Set(questions.filter((e) => e.record_id === ticketId).map((e) => String(e.metadata?.item ?? '')).filter(Boolean)),
  };
}

/**
 * The items the ticket has not yet taken. An approved one is new, or taken with
 * a new approving reply, or was taken only as automated. An automated one is
 * new and within the limit of rounds; once taken it is never taken again.
 */
export function eligibleItems(items: FeedbackItem[], taken: TakenMap, history?: Pick<RoundHistory, 'automatedOnly' | 'automatedRounds'>): FeedbackItem[] {
  return items.filter((it) => {
    const seen = taken.get(it.id);
    if (it.standing === 'approved') return !seen || history?.automatedOnly.has(it.id) === true || it.approvingReplies.some((r) => !seen.has(r.url));
    if (it.standing === 'automated') return !seen && (history?.automatedRounds ?? 0) < MAX_AUTOMATED_ROUNDS;
    return false;
  });
}

/** Automated items not yet taken that the limit of rounds keeps out. */
export function limitedItems(items: FeedbackItem[], history: RoundHistory): FeedbackItem[] {
  if (history.automatedRounds < MAX_AUTOMATED_ROUNDS) return [];
  return items.filter((it) => it.standing === 'automated' && !history.taken.has(it.id));
}

export function decideRound(
  fb: Pick<TicketFeedback, 'pull' | 'items' | 'lastActivityAt'>, history: RoundHistory, nowMs: number, quietMinutes: number,
): RoundDecision {
  // A pull request no longer open lists only approved items: nobody asked for an automated one (Map v2 §15).
  // A question the crew asked and nobody answered is listed too (CREW-4847, Map v2 §15).
  const items = eligibleItems(fb.items, history.taken, history);
  if (fb.pull !== 'open') {
    const left = [...items.filter((it) => it.standing === 'approved'), ...fb.items.filter((it) => it.standing === 'automated' && history.asked.has(it.id))];
    return left.length && !history.unaddressedPosted ? { kind: 'unaddressed', items: left } : { kind: 'none' };
  }
  const limited = history.limitPosted ? [] : limitedItems(fb.items, history);
  if (items.length === 0 && limited.length === 0) return { kind: 'none' };
  const last = fb.lastActivityAt ? Date.parse(fb.lastActivityAt) : 0;
  const ready = last + quietMinutes * 60_000;
  if (Number.isFinite(ready) && nowMs < ready) return { kind: 'wait', until: new Date(ready).toISOString() };
  return items.length ? { kind: 'start', items } : { kind: 'limit', items: limited };
}

/** What the ticket is told when its pull request only has items nobody has approved (CREW-5010). */
export function waitingNotice(fb: Pick<TicketFeedback, 'prUrl' | 'items' | 'anyoneCanApprove'>): string {
  const waiting = fb.items.filter((it) => it.standing === 'waiting');
  const authors = [...new Set(waiting.map((it) => (it.author ? `@${it.author}` : 'a deleted account')))];
  const head = `${waiting.length} feedback item(s) from ${authors.join(', ')} on ${fb.prUrl} wait for approval, so no feedback round starts.`;
  const list = 'add the account to `feedback.autoReviewers` in `.crew.yaml` (for an automated reviewer)';
  return fb.anyoneCanApprove === false
    ? `${head} Nobody can approve them: no Crew row has both a GitHub username and this project. To release them, give a person both on their Crew row and have them approve on the pull request, or ${list}.`
    : `${head} To release them, a person assigned to the project with a GitHub username on their Crew row approves on the pull request (a thumbs-up or an agreeing reply), or ${list}.`;
}

/** The state of one read ticket's feedback after this cycle's decision, for `crew status`. */
function stateAfter(fb: TicketFeedback, history: RoundHistory, d: RoundDecision, checkedAt: string): TicketFeedbackState {
  const base = { ticket: displayKey(fb.ticket), prUrl: fb.prUrl, checkedAt };
  if (fb.pull !== 'open') return { ...base, state: 'pull_closed' };
  if (d.kind === 'start') return { ...base, state: 'round_started' };
  if (d.kind === 'wait') return { ...base, state: 'quiet_wait', until: d.until };
  const limited = d.kind === 'limit' || limitedItems(fb.items, history).length > 0;
  return { ...base, state: limited ? 'round_limit' : 'nothing_eligible', counts: countStandings(fb.items) };
}

/** The link that identifies what a comment is about: the newest reply not yet taken, else the item itself. */
export function itemLinkKey(it: FeedbackItem, taken: TakenMap): string {
  const seen = taken.get(it.id);
  const fresh = it.approvingReplies.filter((r) => !seen || !seen.has(r.url));
  return (fresh[fresh.length - 1] ?? { url: it.url }).url;
}

const KIND_LABEL: Record<FeedbackItem['kind'], string> = { thread: 'a comment thread', review: 'a review summary', conversation: 'a comment in the conversation' };
const AUTOMATED_PHRASE = `an automated reviewer's suggestion that no person has approved`;
const quote = (text: string): string => text.trim().split('\n').map((l) => `> ${l}`).join('\n');

/** The ticket comment for one approved item (Map §9). Carries a `Link:` line the next cycle checks. */
export function itemComment(ticket: Ticket, it: FeedbackItem, taken: TakenMap, sentBack = false): string {
  const unapproved = sentBack && it.standing !== 'approved';
  const automated = !unapproved && it.standing === 'automated';
  const where = it.path ? ` on \`${it.path}${typeof it.line === 'number' ? `:${it.line}` : ''}\`` : '';
  const seen = taken.get(it.id);
  const fresh = it.approvingReplies.filter((r) => !seen || !seen.has(r.url));
  const author = it.author ? `@${it.author}` : 'a deleted account';
  const approver = unapproved
    ? 'taken because a person sent the ticket back from review'
    : automated
    ? AUTOMATED_PHRASE
    : it.approvedBy.some((a) => a.toLowerCase() === (it.author ?? '').toLowerCase())
    ? `${author} is a person assigned to the project, so this is approved as written`
    : `approved by ${it.approvedBy.map((a) => `@${a}`).join(', ')}`;
  const lines = [
    `Pull request feedback on ${displayKey(ticket)}: ${KIND_LABEL[it.kind]}${where} by ${author}, ${approver}.`,
    '',
    quote(it.body),
  ];
  for (const r of fresh) lines.push('', `Approving reply from @${r.author}:`, '', quote(r.body));
  lines.push('', `Link: ${itemLinkKey(it, taken)}`);
  return lines.join('\n');
}

const hasLink = (comments: Comment[], url: string, approvedAfterAutomated = false): boolean => comments.some((c) => {
  const body = c.body ?? '';
  // The comment an item got as automated carries the same link as its approved one; only an approved comment counts.
  if (approvedAfterAutomated && body.includes(AUTOMATED_PHRASE)) return false;
  return body.split('\n').some((l) => l.trim() === `Link: ${url}`);
});

export interface RoundContext {
  tracker: Pick<Tracker, 'postComment' | 'postEvent' | 'updateTicket' | 'commentsForTickets'>;
  contract: Contract;
  emit: Emitter;
  seat: string;
  /** The building seats' Crew row ids, for a hybrid project. */
  devSeat?: string;
  designSeat?: string;
  workModes: WorkModes;
  dryRun?: boolean;
  nowMs: number;
  quietMinutes: number;
  rounds: RunnerEvent[];
  moved: RunnerEvent[];
  unaddressed: RunnerEvent[];
  statusChanges: StatusChange[];
  /** CREW-4846: `feedback_limit` events. */
  limit?: RunnerEvent[];
  /** CREW-4847: `feedback_question_posted` events. */
  questions?: RunnerEvent[];
  /** CREW-5010: `feedback_waiting` events. */
  waitingPosted?: RunnerEvent[];
}

export interface RoundSummary { started: string[]; completed: string[]; unaddressed: string[]; waiting: string[]; states: TicketFeedbackState[] }

async function moveToBuilding(c: RoundContext, ticket: Ticket, mode: WorkMode, round: string): Promise<void> {
  const patch: Record<string, unknown> = { [c.contract.columns.status]: c.contract.statuses.building };
  // CREW-5011: the lanes split on `needs_design` and take only their own seat or nobody,
  // so another lane's seat would leave the ticket selected by neither.
  const lane = ticket.needs_design === true ? 'design' : 'dev';
  patch[c.contract.columns.assignee] = mode === 'hybrid' ? ((lane === 'design' ? c.designSeat : c.devSeat) ?? null) : null;
  await c.tracker.updateTicket(ticket.id, patch, ticket.updated_at);
  await c.tracker.postEvent(ticket.id, `Pull request feedback round ${round} moved ${displayKey(ticket)} back to ${c.contract.statuses.building} for the ${lane} lane.`, c.seat, ROUND_MOVED_EVENT, { round });
}

/** The once-per-ticket comment saying automated remarks now need a person's approval (Map v2 §9). */
async function postLimitNotice(c: RoundContext, ticket: Ticket, tag: string): Promise<void> {
  await c.tracker.postComment(ticket.id,
    `The limit of ${MAX_AUTOMATED_ROUNDS} feedback rounds taken from an automated reviewer's remarks was reached on the pull request for ${tag}. The remarks still waiting need a qualifying person's approval on the pull request (a thumbs-up or an agreeing reply) before a round takes them.`, c.seat);
  await c.tracker.postEvent(ticket.id, `Posted the automated feedback round limit on ${tag}.`, c.seat, LIMIT_EVENT, { limit: MAX_AUTOMATED_ROUNDS });
}

/**
 * Puts the items on the ticket as comments (skipping a link already there) and records the round.
 * The caller moves the ticket. `sentBack` (CREW-5009) marks items a person's assignment took without an approval.
 */
export async function recordRound(
  c: Pick<RoundContext, 'tracker' | 'seat' | 'nowMs'>, t: Ticket, items: FeedbackItem[], history: RoundHistory, sentBack = false,
): Promise<string> {
  const round = String(c.nowMs);
  const existing = await c.tracker.commentsForTickets([t.id]);
  for (const it of items) {
    if (hasLink(existing, itemLinkKey(it, history.taken), history.automatedOnly.has(it.id) && it.standing === 'approved')) continue;
    await c.tracker.postComment(t.id, itemComment(t, it, history.taken, sentBack), c.seat);
  }
  await c.tracker.postEvent(t.id, `Pull request feedback round ${round} took ${items.length} item(s).`, c.seat, ROUND_EVENT, {
    round,
    items: items.map((it): TakenItem => {
      const unapproved = sentBack && it.standing !== 'approved';
      const automated = !unapproved && it.standing === 'automated';
      return {
        id: it.id, replies: it.approvingReplies.map((r) => r.url), ...(automated ? { automated: true } : {}),
        detail: {
          kind: it.kind, ...(automated ? { automated: true } : {}), ...(unapproved ? { sentBack: true } : {}), url: it.url, author: it.author, approvedBy: it.approvedBy,
          ...(it.path ? { path: it.path } : {}), ...(typeof it.line === 'number' ? { line: it.line } : {}),
          body: it.body, approvingReplies: it.approvingReplies.map((r) => ({ author: r.author, body: r.body })),
        },
      };
    }),
  });
  return round;
}

/**
 * One cycle's decisions for the tickets whose feedback was read. Non-fatal per
 * ticket: a failure leaves a state the next cycle completes.
 */
export async function runRounds(c: RoundContext, feedback: TicketFeedback[]): Promise<RoundSummary> {
  const out: RoundSummary = { started: [], completed: [], unaddressed: [], waiting: [], states: [] };
  for (const fb of feedback) {
    const t = fb.ticket;
    const mode = modeOf(t, c.workModes);
    if (mode === 'manual') continue;
    const tag = displayKey(t);
    try {
      const history = roundHistory(t.id, c.rounds, c.moved, c.unaddressed, c.statusChanges, c.limit ?? [], c.questions ?? []);
      // A round recorded but never moved: finish it, post nothing.
      if (history.unmoved && fb.pull === 'open') {
        if (c.dryRun) { c.emit.emit(`would finish moving ${tag} for feedback round ${history.unmoved.round}`, { ticket: t.issue_id }); continue; }
        await moveToBuilding(c, t, mode, history.unmoved.round);
        out.completed.push(tag);
        c.emit.emit(`moved to ${c.contract.statuses.building} for pull request feedback (completing round ${history.unmoved.round})`, { ticket: t.issue_id });
        continue;
      }
      const d = decideRound(fb, history, c.nowMs, c.quietMinutes);
      out.states.push(stateAfter(fb, history, d, new Date(c.nowMs).toISOString()));
      // CREW-5010: only waiting items and nothing to take — tell the ticket, once per pull request, after the same quiet period.
      if ((d.kind === 'none' || d.kind === 'limit') && fb.pull === 'open' && fb.items.some((it) => it.standing === 'waiting')
        && !(c.waitingPosted ?? []).some((e) => e.record_id === t.id && e.metadata?.pr === fb.prUrl)
        && !(c.nowMs < Date.parse(fb.lastActivityAt ?? '') + c.quietMinutes * 60_000)) {
        if (c.dryRun) c.emit.emit(`would say on ${tag} that its pull request feedback waits for approval`, { ticket: t.issue_id });
        else await c.tracker.postEvent(t.id, waitingNotice(fb), c.seat, WAITING_EVENT, { pr: fb.prUrl });
      }
      if (d.kind === 'none') continue;
      if (d.kind === 'wait') { out.waiting.push(tag); continue; }
      if (c.dryRun) { c.emit.emit(`would ${d.kind === 'start' ? 'start a feedback round' : d.kind === 'limit' ? 'post the automated feedback limit' : 'list unaddressed feedback'} on ${tag} (${d.items.length} item(s))`, { ticket: t.issue_id }); continue; }

      if (d.kind === 'unaddressed') {
        const line = (it: FeedbackItem) => `- ${it.author ? `@${it.author}` : 'a deleted account'}${it.path ? ` on \`${it.path}\`` : ''}: ${it.url}`;
        const questions = d.items.filter((it) => history.asked.has(it.id) && it.standing === 'automated');
        const approved = d.items.filter((it) => !questions.includes(it));
        const word = fb.pull === 'merged' ? 'merged' : 'closed';
        await c.tracker.postComment(t.id, [
          ...(approved.length ? [`The pull request was ${word} with approved feedback that nobody acted on:\n\n${approved.map(line).join('\n')}`] : []),
          ...(questions.length ? [`The pull request was ${word} with ${approved.length ? 'a ' : 'the '}question${questions.length > 1 ? 's' : ''} the crew asked that nobody answered:\n\n${questions.map(line).join('\n')}`] : []),
        ].join('\n\n'), c.seat);
        await c.tracker.postEvent(t.id, `Listed ${d.items.length} unaddressed feedback item(s) on ${tag}.`, c.seat, UNADDRESSED_EVENT, { items: d.items.map((i) => i.id) });
        out.unaddressed.push(tag);
        continue;
      }
      if (d.kind === 'limit') { await postLimitNotice(c, t, tag); continue; }

      const round = await recordRound(c, t, d.items, history);
      await moveToBuilding(c, t, mode, round);
      out.started.push(tag);
      // The limit may have kept some automated items out of this same round.
      if (!history.limitPosted && limitedItems(fb.items, history).length > 0) await postLimitNotice(c, t, tag);
      c.emit.emit(`started a pull request feedback round (${d.items.length} item(s)); moved to ${c.contract.statuses.building}`, { ticket: t.issue_id });
    } catch (e) {
      c.emit.warn(`pull request feedback round for ${tag} did not finish: ${(e as Error).message}; the next cycle completes it`, { ticket: t.issue_id });
    }
  }
  return out;
}

export interface FeedbackCycle {
  tracker: Pick<Tracker, 'postComment' | 'postEvent' | 'updateTicket' | 'commentsForTickets' | 'events' | 'statusChanges' | 'crewRows' | 'crewHasGithubLogin' | 'projectWorkModes'>;
  contract: Contract;
  emit: Emitter;
  seat: string;
  devSeat?: string;
  designSeat?: string | undefined;
  /** The repository's open tickets. */
  tickets: Ticket[];
  repo: { feedback?: { enabled?: boolean; quietMinutes?: number; autoReviewers?: string[] } };
  read: (input: Pick<FeedbackInput, 'tickets' | 'crewRows' | 'autoReviewers' | 'asked'>) => Promise<FeedbackResult>;
  report: (result: FeedbackResult) => Promise<void>;
  /** CREW-4847: called with what was read and every question event, to close the attention item of one that is settled. */
  settleQuestions?: (read: TicketFeedback[], questions: RunnerEvent[]) => void;
  dryRun?: boolean;
  now?: () => number;
  /** CREW-5010: called once with the state of every `reviewing` ticket looked at, an empty list included. */
  record?: (states: TicketFeedbackState[]) => void;
}

/**
 * The per-cycle entry (Map §14): nothing is asked of GitHub for a repository
 * that opted out, a project with no tickets at the review status, or a
 * workspace without the GitHub username column; those cycles log nothing.
 */
export async function runFeedbackCycle(i: FeedbackCycle): Promise<RoundSummary | undefined> {
  if (i.repo.feedback?.enabled === false) return undefined;
  const reviewing = i.contract.statuses.reviewing;
  if (!reviewing) return undefined;
  const workModes: WorkModes = { modes: await i.tracker.projectWorkModes(), agentAssignees: new Set<string>() };
  const tickets = i.tickets.filter((t) => t.status === reviewing && modeOf(t, workModes) !== 'manual');
  if (tickets.length === 0) { i.record?.([]); return undefined; }
  const questions = await i.tracker.events(QUESTION_EVENT);
  const ticketIds = new Set(tickets.map((t) => t.id));
  const asked = new Map<string, string>();
  for (const e of questions) {
    const item = String(e.metadata?.item ?? '');
    const when = String(e.metadata?.askedAt ?? at(e));
    if (ticketIds.has(e.record_id) && item && !asked.has(item)) asked.set(item, when);
  }
  const result = await i.read({
    tickets, asked,
    autoReviewers: i.repo.feedback?.autoReviewers ?? [],
    crewRows: async () => ((await i.tracker.crewHasGithubLogin()) ? ((await i.tracker.crewRows()) as GithubCrewRow[]) : null),
  });
  await i.report(result);
  if (!i.dryRun) i.settleQuestions?.(result.read, questions);
  const checkedAt = new Date((i.now ?? Date.now)()).toISOString();
  const skipped: TicketFeedbackState[] = (result.skipped ?? []).map((s) => ({ ticket: displayKey(s.ticket), prUrl: s.prUrl, state: s.state, detail: s.why, checkedAt }));
  if (result.read.length === 0) { i.record?.(skipped); return undefined; }
  const [rounds, moved, unaddressed, statusChanges, limit, waitingPosted] = await Promise.all([
    i.tracker.events(ROUND_EVENT), i.tracker.events(ROUND_MOVED_EVENT), i.tracker.events(UNADDRESSED_EVENT), i.tracker.statusChanges(), i.tracker.events(LIMIT_EVENT),
    i.tracker.events(WAITING_EVENT),
  ]);
  const summary = await runRounds({
    tracker: i.tracker, contract: i.contract, emit: i.emit, seat: i.seat, ...(i.devSeat ? { devSeat: i.devSeat } : {}), ...(i.designSeat ? { designSeat: i.designSeat } : {}),
    workModes, ...(i.dryRun ? { dryRun: true } : {}), nowMs: (i.now ?? Date.now)(),
    quietMinutes: i.repo.feedback?.quietMinutes ?? DEFAULT_FEEDBACK_QUIET_MINUTES,
    rounds, moved, unaddressed, statusChanges, limit, questions, waitingPosted,
  }, result.read);
  i.record?.([...skipped, ...summary.states]);
  return summary;
}
