/**
 * Starting a feedback round on a ticket under review (CREW-4681, EPIC-118 Map
 * v1 §8, §9, §13, §14).
 *
 * `pr-feedback.ts` says which items on a ticket's pull request a qualifying
 * person approved. This acts on that: when the pull request has been quiet
 * long enough it puts the approved items on the ticket as comments, records
 * which items were taken, and moves the ticket from the review status back to
 * in progress by the project's work mode. A dev lane then resumes the branch.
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
 */

import type { Contract } from './contract.ts';
import type { Emitter } from './events.ts';
import type { TicketFeedback, FeedbackItem, FeedbackInput, FeedbackResult } from './pr-feedback.ts';
import type { GithubCrewRow } from './github-people.ts';
import { DEFAULT_FEEDBACK_QUIET_MINUTES } from './repo-config.ts';
import { modeOf, type WorkMode, type WorkModes } from './work-mode.ts';
import { displayKey, type Comment, type RunnerEvent, type Ticket, type Tracker, type StatusChange } from './tracker.ts';

export const ROUND_EVENT = 'feedback_round';
export const ROUND_MOVED_EVENT = 'feedback_round_moved';
export const UNADDRESSED_EVENT = 'feedback_unaddressed';

/** What a round recorded for one item: its id and the approving replies it already carried. */
export interface TakenItem {
  id: string;
  replies: string[];
  /** CREW-4682: what the dev lane's brief lists for the item. Absent on a round recorded before it existed. */
  detail?: RoundItemDetail;
}

/** One taken item as the dev lane's brief shows it (Map §10). */
export interface RoundItemDetail {
  kind: FeedbackItem['kind'];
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
  | { kind: 'unaddressed'; items: FeedbackItem[] };

/** Item id -> the approving-reply links already taken. */
export type TakenMap = Map<string, Set<string>>;

/** Everything the events say about one ticket's rounds. */
export interface RoundHistory {
  taken: TakenMap;
  /** A round recorded whose move out of the review status is not on record, if any. */
  unmoved?: { round: string; at: string };
  unaddressedPosted: boolean;
}

const at = (e: RunnerEvent): string => e.occurred_at ?? e.created_at ?? '';

function takenFrom(e: RunnerEvent): TakenItem[] {
  const raw = e.metadata?.items;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((x): TakenItem[] => {
    const r = x as { id?: unknown; replies?: unknown };
    if (typeof r?.id !== 'string') return [];
    return [{ id: r.id, replies: Array.isArray(r.replies) ? r.replies.filter((u): u is string => typeof u === 'string') : [] }];
  });
}

/**
 * What the board's events say about `ticket`'s rounds. `statusChanges` lets a
 * round whose "moved" event never posted still read as moved when the status
 * has changed since; a log that does not track status passes none.
 */
export function roundHistory(
  ticketId: string, rounds: RunnerEvent[], moved: RunnerEvent[], unaddressed: RunnerEvent[], statusChanges: StatusChange[] = [],
): RoundHistory {
  const mine = rounds.filter((e) => e.record_id === ticketId).sort((a, b) => Date.parse(at(a)) - Date.parse(at(b)));
  const taken: TakenMap = new Map();
  for (const e of mine) {
    for (const it of takenFrom(e)) {
      const set = taken.get(it.id) ?? new Set<string>();
      it.replies.forEach((u) => set.add(u));
      taken.set(it.id, set);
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
  };
}

/** The approved items the ticket has not yet taken: new ones, and taken ones with a new approving reply. */
export function eligibleItems(items: FeedbackItem[], taken: TakenMap): FeedbackItem[] {
  return items.filter((it) => {
    if (it.standing !== 'approved') return false;
    const seen = taken.get(it.id);
    return !seen || it.approvingReplies.some((r) => !seen.has(r.url));
  });
}

export function decideRound(
  fb: Pick<TicketFeedback, 'pull' | 'items' | 'lastActivityAt'>, history: RoundHistory, nowMs: number, quietMinutes: number,
): RoundDecision {
  const items = eligibleItems(fb.items, history.taken);
  if (fb.pull !== 'open') return items.length && !history.unaddressedPosted ? { kind: 'unaddressed', items } : { kind: 'none' };
  if (items.length === 0) return { kind: 'none' };
  const last = fb.lastActivityAt ? Date.parse(fb.lastActivityAt) : 0;
  const ready = last + quietMinutes * 60_000;
  if (Number.isFinite(ready) && nowMs < ready) return { kind: 'wait', until: new Date(ready).toISOString() };
  return { kind: 'start', items };
}

/** The link that identifies what a comment is about: the newest reply not yet taken, else the item itself. */
export function itemLinkKey(it: FeedbackItem, taken: TakenMap): string {
  const seen = taken.get(it.id);
  const fresh = it.approvingReplies.filter((r) => !seen || !seen.has(r.url));
  return (fresh[fresh.length - 1] ?? { url: it.url }).url;
}

const KIND_LABEL: Record<FeedbackItem['kind'], string> = { thread: 'a comment thread', review: 'a review summary', conversation: 'a comment in the conversation' };
const quote = (text: string): string => text.trim().split('\n').map((l) => `> ${l}`).join('\n');

/** The ticket comment for one approved item (Map §9). Carries a `Link:` line the next cycle checks. */
export function itemComment(ticket: Ticket, it: FeedbackItem, taken: TakenMap): string {
  const where = it.path ? ` on \`${it.path}${typeof it.line === 'number' ? `:${it.line}` : ''}\`` : '';
  const seen = taken.get(it.id);
  const fresh = it.approvingReplies.filter((r) => !seen || !seen.has(r.url));
  const author = it.author ? `@${it.author}` : 'a deleted account';
  const approver = it.approvedBy.some((a) => a.toLowerCase() === (it.author ?? '').toLowerCase())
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

const hasLink = (comments: Comment[], url: string): boolean => comments.some((c) => (c.body ?? '').split('\n').some((l) => l.trim() === `Link: ${url}`));

export interface RoundContext {
  tracker: Pick<Tracker, 'postComment' | 'postEvent' | 'updateTicket' | 'commentsForTickets'>;
  contract: Contract;
  emit: Emitter;
  seat: string;
  /** The dev seat's Crew row id, for a hybrid project. */
  devSeat?: string;
  workModes: WorkModes;
  dryRun?: boolean;
  nowMs: number;
  quietMinutes: number;
  rounds: RunnerEvent[];
  moved: RunnerEvent[];
  unaddressed: RunnerEvent[];
  statusChanges: StatusChange[];
}

export interface RoundSummary { started: string[]; completed: string[]; unaddressed: string[]; waiting: string[] }

async function moveToBuilding(c: RoundContext, ticket: Ticket, mode: WorkMode, round: string): Promise<void> {
  const patch: Record<string, unknown> = { [c.contract.columns.status]: c.contract.statuses.building };
  patch[c.contract.columns.assignee] = mode === 'hybrid' ? (c.devSeat ?? null) : null;
  await c.tracker.updateTicket(ticket.id, patch, ticket.updated_at);
  await c.tracker.postEvent(ticket.id, `Pull request feedback round ${round} moved ${displayKey(ticket)} back to ${c.contract.statuses.building} for the dev lane.`, c.seat, ROUND_MOVED_EVENT, { round });
}

/**
 * One cycle's decisions for the tickets whose feedback was read. Non-fatal per
 * ticket: a failure leaves a state the next cycle completes.
 */
export async function runRounds(c: RoundContext, feedback: TicketFeedback[]): Promise<RoundSummary> {
  const out: RoundSummary = { started: [], completed: [], unaddressed: [], waiting: [] };
  for (const fb of feedback) {
    const t = fb.ticket;
    const mode = modeOf(t, c.workModes);
    if (mode === 'manual') continue;
    const tag = displayKey(t);
    try {
      const history = roundHistory(t.id, c.rounds, c.moved, c.unaddressed, c.statusChanges);
      // A round recorded but never moved: finish it, post nothing.
      if (history.unmoved && fb.pull === 'open') {
        if (c.dryRun) { c.emit.emit(`would finish moving ${tag} for feedback round ${history.unmoved.round}`, { ticket: t.issue_id }); continue; }
        await moveToBuilding(c, t, mode, history.unmoved.round);
        out.completed.push(tag);
        c.emit.emit(`moved to ${c.contract.statuses.building} for pull request feedback (completing round ${history.unmoved.round})`, { ticket: t.issue_id });
        continue;
      }
      const d = decideRound(fb, history, c.nowMs, c.quietMinutes);
      if (d.kind === 'none') continue;
      if (d.kind === 'wait') { out.waiting.push(tag); continue; }
      if (c.dryRun) { c.emit.emit(`would ${d.kind === 'start' ? 'start a feedback round' : 'list unaddressed feedback'} on ${tag} (${d.items.length} item(s))`, { ticket: t.issue_id }); continue; }

      if (d.kind === 'unaddressed') {
        const lines = d.items.map((it) => `- ${it.author ? `@${it.author}` : 'a deleted account'}${it.path ? ` on \`${it.path}\`` : ''}: ${it.url}`);
        const word = fb.pull === 'merged' ? 'merged' : 'closed';
        await c.tracker.postComment(t.id,
          `The pull request was ${word} with approved feedback that nobody acted on:\n\n${lines.join('\n')}`, c.seat);
        await c.tracker.postEvent(t.id, `Listed ${d.items.length} unaddressed feedback item(s) on ${tag}.`, c.seat, UNADDRESSED_EVENT, { items: d.items.map((i) => i.id) });
        out.unaddressed.push(tag);
        continue;
      }

      const round = String(c.nowMs);
      const existing = await c.tracker.commentsForTickets([t.id]);
      for (const it of d.items) {
        if (hasLink(existing, itemLinkKey(it, history.taken))) continue;
        await c.tracker.postComment(t.id, itemComment(t, it, history.taken), c.seat);
      }
      await c.tracker.postEvent(t.id, `Pull request feedback round ${round} took ${d.items.length} item(s).`, c.seat, ROUND_EVENT, {
        round,
        items: d.items.map((it): TakenItem => ({
          id: it.id, replies: it.approvingReplies.map((r) => r.url),
          detail: {
            kind: it.kind, url: it.url, author: it.author, approvedBy: it.approvedBy,
            ...(it.path ? { path: it.path } : {}), ...(typeof it.line === 'number' ? { line: it.line } : {}),
            body: it.body, approvingReplies: it.approvingReplies.map((r) => ({ author: r.author, body: r.body })),
          },
        })),
      });
      await moveToBuilding(c, t, mode, round);
      out.started.push(tag);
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
  /** The repository's open tickets. */
  tickets: Ticket[];
  repo: { feedback?: { enabled?: boolean; quietMinutes?: number; autoReviewers?: string[] } };
  read: (input: Pick<FeedbackInput, 'tickets' | 'crewRows' | 'autoReviewers'>) => Promise<FeedbackResult>;
  report: (result: FeedbackResult) => Promise<void>;
  dryRun?: boolean;
  now?: () => number;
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
  if (tickets.length === 0) return undefined;
  const result = await i.read({
    tickets,
    autoReviewers: i.repo.feedback?.autoReviewers ?? [],
    crewRows: async () => ((await i.tracker.crewHasGithubLogin()) ? ((await i.tracker.crewRows()) as GithubCrewRow[]) : null),
  });
  await i.report(result);
  if (result.read.length === 0) return undefined;
  const [rounds, moved, unaddressed, statusChanges] = await Promise.all([
    i.tracker.events(ROUND_EVENT), i.tracker.events(ROUND_MOVED_EVENT), i.tracker.events(UNADDRESSED_EVENT), i.tracker.statusChanges(),
  ]);
  return runRounds({
    tracker: i.tracker, contract: i.contract, emit: i.emit, seat: i.seat, ...(i.devSeat ? { devSeat: i.devSeat } : {}),
    workModes, ...(i.dryRun ? { dryRun: true } : {}), nowMs: (i.now ?? Date.now)(),
    quietMinutes: i.repo.feedback?.quietMinutes ?? DEFAULT_FEEDBACK_QUIET_MINUTES,
    rounds, moved, unaddressed, statusChanges,
  }, result.read);
}
