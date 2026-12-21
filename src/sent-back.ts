/**
 * A person sends a ticket back from review to a building seat (CREW-5009).
 *
 * In a hybrid project the assignee is how a person hands a ticket to a lane. A
 * ticket at `reviewing` is selected by no lane, so assigning it to this ship's
 * dev (or design) seat used to do nothing. This module is the rule that makes
 * it work: a `reviewing` hybrid ticket whose assignee is THIS ship's own
 * building seat moves to `building`, stamped as this ship's, with an event
 * naming the move; `needs_design` is set to match the seat chosen. That lane then resumes the existing branch (and the
 * pull request already in `pr_url` is reused by the review hand-off).
 *
 * The assignment alone is enough: a comment is not required, no quiet period
 * applies, and it wins over the ship that built the ticket. Every unresolved
 * item on the pull request that is not declined and no round has taken becomes
 * an ordinary feedback round, approved or not. When the pull request cannot be
 * read (or is closed, or the repository opted out) the ticket still moves and
 * the brief says so. The brief lists the comments posted since the ticket went
 * to review, and says so when there are none. Automatic projects are untouched (the assignee is not their
 * hand-off signal), and so is a ticket assigned to a person or to another
 * ship's seat. A ticket a feedback round already moved is no longer at
 * `reviewing`, so a round and this move never both apply.
 */

import type { Contract } from './contract.ts';
import type { Emitter } from './events.ts';
import {
  QUESTION_EVENT, ROUND_EVENT, ROUND_MOVED_EVENT, recordRound, roundHistory,
  type FeedbackCycle, type RoundHistory,
} from './feedback-round.ts';
import type { GithubCrewRow } from './github-people.ts';
import type { FeedbackItem } from './pr-feedback.ts';
import { displayKey, type Comment, type RunnerEvent, type StatusChange, type Ticket, type Tracker } from './tracker.ts';
import { modeOf, type WorkModes } from './work-mode.ts';

export const SENT_BACK_EVENT = 'sent_back_from_review';

export interface SentBackSeats { dev?: string | undefined; design?: string | undefined }

/** The hybrid tickets under review that a person assigned to one of this ship's own building seats. */
export function ticketsSentBack(
  tickets: Ticket[], contract: Contract, workModes: WorkModes, seats: SentBackSeats,
): Ticket[] {
  const reviewing = contract.statuses.reviewing;
  if (!reviewing) return [];
  const mine = new Set([seats.dev, seats.design].filter((s): s is string => !!s));
  if (mine.size === 0) return [];
  return tickets.filter((t) =>
    t.status === reviewing && modeOf(t, workModes) === 'hybrid' &&
    typeof t.assignee_id === 'string' && mine.has(t.assignee_id));
}

export interface SentBackCycle {
  tracker: Pick<Tracker, 'updateTicket' | 'postEvent' | 'authorshipProbe' | 'projectWorkModes' | 'postComment' | 'commentsForTickets' | 'events' | 'statusChanges' | 'crewRows' | 'crewHasGithubLogin'>;
  contract: Contract;
  emit: Emitter;
  seat: string;
  seats: SentBackSeats;
  tickets: Ticket[];
  repo: FeedbackCycle['repo'];
  read: (input: Parameters<FeedbackCycle['read']>[0] & { anyApprover: true }) => ReturnType<FeedbackCycle['read']>;
  report?: FeedbackCycle['report'];
  nowMs?: number;
  dryRun?: boolean;
}

/** What happened to the pull request on a send-back, recorded on the event for the brief. */
export type SentBackFeedback = 'read' | 'unreadable' | 'merged' | 'closed' | 'off' | 'no_pull';

/** Items a send-back takes: not declined, and not already taken (except as `eligibleItems` takes an approved one again). */
export function sentBackItems(items: FeedbackItem[], history: RoundHistory): FeedbackItem[] {
  return items.filter((it) => {
    if (it.standing === 'declined') return false;
    const seen = history.taken.get(it.id);
    if (!seen) return true;
    return it.standing === 'approved' && (history.automatedOnly.has(it.id) || it.approvingReplies.some((r) => !seen.has(r.url)));
  });
}

/** Takes the pull request's items into a round, or finds the unmoved one; `round` is what the move completes. */
async function takeItems(c: SentBackCycle, t: Ticket): Promise<{ feedback: SentBackFeedback; round?: string }> {
  const [rounds, moved, questions, statusChanges] = await Promise.all([
    c.tracker.events(ROUND_EVENT), c.tracker.events(ROUND_MOVED_EVENT), c.tracker.events(QUESTION_EVENT), c.tracker.statusChanges(),
  ]);
  const history = roundHistory(t.id, rounds, moved, [], statusChanges);
  const unmoved = history.unmoved ? { round: history.unmoved.round } : {};
  if (c.repo.feedback?.enabled === false) return { feedback: 'off', ...unmoved };
  const asked = new Map<string, string>();
  for (const e of questions) {
    const item = String(e.metadata?.item ?? '');
    if (e.record_id === t.id && item && !asked.has(item)) asked.set(item, String(e.metadata?.askedAt ?? when(e)));
  }
  const result = await c.read({
    tickets: [t], asked, anyApprover: true, autoReviewers: c.repo.feedback?.autoReviewers ?? [],
    crewRows: async () => ((await c.tracker.crewHasGithubLogin()) ? ((await c.tracker.crewRows()) as GithubCrewRow[]) : null),
  });
  await c.report?.(result);
  const fb = result.read[0];
  if (!fb) return { feedback: result.attention.length ? 'unreadable' : 'no_pull', ...unmoved };
  if (fb.pull !== 'open') return { feedback: fb.pull, ...unmoved };
  const items = sentBackItems(fb.items, history);
  if (items.length === 0) return { feedback: 'read', ...unmoved };
  const round = await recordRound({ tracker: c.tracker, seat: c.seat, nowMs: c.nowMs ?? Date.now() }, t, items, history, true);
  return { feedback: 'read', round };
}

/**
 * The building lanes split on `needs_design` and take only their own seat, so the move must leave the two
 * agreeing or neither lane selects the ticket. The seat the person chose wins: `needs_design` follows it.
 * A board without that column has no design lane, so the dev seat takes it. Edits `patch`; true for design.
 */
function laneOf(c: SentBackCycle, t: Ticket, patch: Record<string, unknown>): boolean {
  const design = !!c.seats.design && t.assignee_id === c.seats.design && t.assignee_id !== c.seats.dev;
  const column = c.contract.columns.needsDesign;
  if (design === (t[column] === true)) return design;
  if (column in t) patch[column] = design;
  else patch[c.contract.columns.assignee] = c.seats.dev ?? null;
  return design && column in t;
}

/** Moves each sent-back ticket to the building status; returns the ids moved. Non-fatal per ticket. */
export async function runSentBack(c: SentBackCycle): Promise<Set<string>> {
  const moved = new Set<string>();
  const reviewing = c.contract.statuses.reviewing;
  if (!reviewing) return moved;
  const workModes: WorkModes = { modes: await c.tracker.projectWorkModes(), agentAssignees: new Set<string>() };
  const due = ticketsSentBack(c.tickets, c.contract, workModes, c.seats);
  if (due.length === 0) return moved;
  const auth = await c.tracker.authorshipProbe();
  for (const t of due) {
    const tag = displayKey(t);
    if (c.dryRun) { c.emit.emit(`would move ${tag} from review to ${c.contract.statuses.building}: a person assigned it to a building seat`, { ticket: t.issue_id }); continue; }
    try {
      const since = (await c.tracker.statusChanges())
        .filter((s) => s.record_id === t.id && s.to === reviewing)
        .map((s) => s.occurred_at).sort((a, b) => Date.parse(a) - Date.parse(b)).pop();
      const { feedback, round } = await takeItems(c, t);
      const patch: Record<string, unknown> = { [c.contract.columns.status]: c.contract.statuses.building };
      if (auth.issueHeld && auth.shipId) patch[c.contract.columns.heldBy] = auth.shipId;
      const design = laneOf(c, t, patch);
      await c.tracker.updateTicket(t.id, patch, t.updated_at);
      if (round) await c.tracker.postEvent(t.id, `Pull request feedback round ${round} moved ${tag} back to ${c.contract.statuses.building} for the ${design ? 'design' : 'dev'} lane.`, c.seat, ROUND_MOVED_EVENT, { round });
      await c.tracker.postEvent(t.id, `A person assigned ${tag} to a building seat while it was under review; moved it back to ${c.contract.statuses.building}.`, c.seat, SENT_BACK_EVENT, { from: reviewing, feedback, ...(since ? { since } : {}) });
      moved.add(t.id);
      c.emit.emit(`sent back from review: moved ${tag} to ${c.contract.statuses.building}`, { ticket: t.issue_id });
    } catch (e) {
      c.emit.warn(`could not send ${tag} back from review: ${(e as Error).message}; the next cycle retries`, { ticket: t.issue_id });
    }
  }
  return moved;
}

const when = (x: { occurred_at?: string | null; created_at?: string | null }): string => x.occurred_at ?? x.created_at ?? '';

const PULL_NOTE: Partial<Record<SentBackFeedback, string>> = {
  unreadable: 'The pull request could not be read by this ship, so its review comments are not in this brief.',
  merged: 'The pull request is already merged, so none of its review comments were taken.',
  closed: 'The pull request is closed, so none of its review comments were taken.',
  off: 'This repository has pull request feedback turned off, so the pull request was not read.',
  no_pull: 'No pull request could be read for this ticket.',
};

/**
 * The brief for a building seat resuming a ticket a person sent back from review: null unless the newest
 * sent-back event still applies (the ticket has not left the building status since). Lists the comments from
 * authors other than this ship's seats since the move to review, or the newest ten when that is not on record.
 */
export function sentBackBrief(
  ticket: Pick<Ticket, 'id' | 'issue_id' | 'issue_tag'>, events: RunnerEvent[], comments: Comment[], seatIds: string[],
  opts: { building: string; statusChanges: StatusChange[] } | null = null,
): string | null {
  const sent = events.filter((e) => e.record_id === ticket.id && e.event_type === SENT_BACK_EVENT)
    .sort((a, b) => Date.parse(when(a)) - Date.parse(when(b))).pop();
  if (!sent) return null;
  if (opts?.statusChanges.some((s) => s.record_id === ticket.id && s.to !== opts.building && Date.parse(s.occurred_at) > Date.parse(when(sent)))) return null;
  const since = typeof sent.metadata?.since === 'string' ? Date.parse(sent.metadata.since) : NaN;
  const posted = comments
    .filter((c) => c.ticket_id === ticket.id && when(c) > '' && !(c.team_member_id && seatIds.includes(c.team_member_id))
      // A round's own item comments are listed by the round's brief.
      && !(c.body ?? '').startsWith('Pull request feedback on ')
      && !(Date.parse(when(c)) < since))
    .sort((a, b) => Date.parse(when(a)) - Date.parse(when(b)));
  const tag = displayKey(ticket as Ticket);
  const note = PULL_NOTE[sent.metadata?.feedback as SentBackFeedback];
  const lines = [
    `### ${tag} came back from review at a person's request`,
    '',
    `A person assigned this ticket to your seat while it was under review, so the crew moved it back to you. Resume its existing branch and worktree; do not start a new one, and do not open a second pull request (the review hand-off reuses the one already in \`pr_url\`).${note ? ` ${note}` : ''}`,
    '',
  ];
  if (posted.length === 0) lines.push('No ticket comments were found since it went to review: work from the pull request\'s review comments, and if it is unclear what is wanted, park the ticket with a question.');
  else {
    const shown = Number.isNaN(since) ? posted.slice(-10) : posted;
    lines.push(`${Number.isNaN(since) ? 'The newest comments' : 'Comments since it went to review'}, oldest first (the newest from a person is the instruction):`, '');
    for (const c of shown) lines.push(`- ${when(c)}: ${(c.body ?? '').replace(/\s+/g, ' ').trim().slice(0, 600)}`);
  }
  return lines.join('\n');
}
