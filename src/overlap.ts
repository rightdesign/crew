/**
 * Overlap between tickets in flight (CREW-4967): the decision, as pure functions.
 *
 * Two tickets of one repository OVERLAP only when a trial merge of their
 * branches conflicts. Sharing a file is not an overlap (CREW-3387's rule held a
 * start for that, which cost a ticket that did not start to avoid a rebase that
 * usually was not needed). The trial merge is run by the pushing ship
 * (`footprint-run.ts`, `git merge-tree --write-tree`, no worktree) and written
 * on the `pushed` event, so this module decides from the board and the event
 * log alone and every ship reaches the same answer.
 *
 * ## Which ticket is held
 *
 * Of two overlapping tickets the one further along is ahead (status, then the
 * earlier push, then the lower ticket number). The other is behind. Only a
 * behind ticket at `fixed` is HELD: it is kept from QA (its id joins the
 * poll's `blocked` set, its status stays `fixed`) until the one ahead of it is
 * merged. A behind ticket still `in_progress` is being built and is not
 * stopped; one already in QA or verified is moving and is not stopped.
 *
 * Which push decides: for a pair, the NEWER of the two latest pushes. It
 * trial-merged against the other branch as that stood, and the other cannot
 * have pushed since (or it would be the newer). A push with no `trial` (an
 * older crew, a git without `merge-tree --write-tree`, a repository not opted
 * in) decides nothing: an overlap is never invented from a missing result.
 *
 * ## The operator decides
 *
 * A held ticket's operator is asked once per overlap: Hold until the ticket
 * ahead is merged, or Continue. The question is a record with two answers where
 * the app maps the questions part, else a comment whose reply is read. Continue
 * lifts the hold for the overlaps the question named; Hold, and no answer,
 * keep it (never a timeout into Continue). A later overlap with another ticket
 * is not covered and asks again. The hold also ends on its own when the
 * conflict disappears (a later push) or the ticket ahead leaves the active set.
 *
 * With `release.footprintHolds` off for a repository nothing here applies to
 * it: nothing is held, asked or advised.
 */

import type { Comment, Ticket } from './tracker.ts';
import { displayKey } from './tracker.ts';
import { isActive, type PushInfo } from './footprint.ts';

/** The line of a question that names the tickets it covers; crew reads it back. */
export const OVERLAP_MARKER = 'Overlap with:';

/** The event types the crew writes about an overlap. */
export const OVERLAP_ASKED_EVENT = 'overlap_asked';
export const OVERLAP_ANSWERED_EVENT = 'overlap_answered';

export const HOLD_LABEL_PREFIX = 'Hold until';
export const CONTINUE_LABEL = 'Continue';

export interface OverlapAhead { ticket: Ticket; files: string[]; branch?: string }
/** A ticket behind another it conflicts with. */
export interface Overlap { ticket: Ticket; ahead: OverlapAhead[] }

export interface OverlapInput {
  tickets: Ticket[];
  pushed: Map<string, PushInfo>;
  /** repo_ids with `release.footprintHolds` on. Undefined: every repo (tests only; the crew always passes it). */
  holdRepos?: ReadonlySet<string>;
}

const RANK: Record<string, number> = { in_progress: 0, fixed: 1, qa: 2, verified: 3 };
const rankOf = (t: Ticket): number => RANK[String(t.status)] ?? -1;
const numberOf = (t: Ticket): number => Number(String(t.issue_id).replace(/\D/g, '')) || 0;
const repoOf = (t: Ticket): string => t.repo_id ?? '';

/** Whether `a` is further along than `b`. A total order, so exactly one of a pair is ahead. */
function isAhead(a: Ticket, b: Ticket, pushed: Map<string, PushInfo>): boolean {
  if (rankOf(a) !== rankOf(b)) return rankOf(a) > rankOf(b);
  const x = pushed.get(a.id)?.at ?? '', y = pushed.get(b.id)?.at ?? '';
  if (x !== y) return x < y;
  return numberOf(a) < numberOf(b);
}

/** The files a pair conflicts in, from whichever of the two pushed later; null when the trial found no conflict or did not run. */
function conflictBetween(a: Ticket, b: Ticket, pushed: Map<string, PushInfo>): { files: string[] } | null {
  const pa = pushed.get(a.id), pb = pushed.get(b.id);
  if (!pa?.branch || !pb?.branch) return null;
  const [newer, other] = pa.at >= pb.at ? [pa, pb] : [pb, pa];
  if (!newer.trial) return null;
  const hit = newer.trial.find((c) => c.branch === other.branch);
  return hit ? { files: [...hit.files].sort() } : null;
}

/** Every held-candidate: a `fixed` ticket that conflicts with an active ticket ahead of it. */
export function planOverlaps(input: OverlapInput): Overlap[] {
  const out: Overlap[] = [];
  const active = input.tickets.filter(isActive).filter((t) => input.pushed.get(t.id)?.branch);
  for (const t of active) {
    if (t.status !== 'fixed') continue;
    if (input.holdRepos && !input.holdRepos.has(repoOf(t))) continue;
    const ahead: OverlapAhead[] = [];
    for (const o of active) {
      if (o.id === t.id || repoOf(o) !== repoOf(t) || !isAhead(o, t, input.pushed)) continue;
      const c = conflictBetween(t, o, input.pushed);
      if (c) ahead.push({ ticket: o, files: c.files, branch: input.pushed.get(o.id)?.branch });
    }
    if (ahead.length) out.push({ ticket: t, ahead: ahead.sort((p, q) => numberOf(p.ticket) - numberOf(q.ticket)) });
  }
  return out;
}

// ---------------------------------------------------------------------------
// The question
// ---------------------------------------------------------------------------

const keysOf = (o: Overlap): string[] => o.ahead.map((a) => displayKey(a.ticket));

/** "a.ts, b.ts and 4 more", shown as code. */
function files(list: string[], shown = 4): string {
  const head = list.slice(0, shown).map((f) => `\`${f}\``).join(', ');
  return list.length > shown ? `${head} and ${list.length - shown} more` : head;
}

const holder = (t: Ticket): string => {
  const who = (t as Record<string, unknown>).assignee_name;
  return typeof who === 'string' && who ? ` with ${who}` : '';
};

/** The question text for a set of keys of an overlap (a subset when some are already answered). */
export function overlapQuestionText(o: Overlap, keys: string[]): string {
  const parts = o.ahead.filter((a) => keys.includes(displayKey(a.ticket)))
    .map((a) => `${displayKey(a.ticket)} (${a.ticket.status}${holder(a.ticket)}) in ${files(a.files)}`);
  return `${displayKey(o.ticket)} conflicts with ${parts.join('; ')}. Hold it until ${keys.join(', ')} ${keys.length === 1 ? 'is' : 'are'} merged, or continue and take the rebase when the other one lands first?\n\n${OVERLAP_MARKER} ${keys.join(', ')}`;
}

export function overlapAnswers(keys: string[]): { label: string; detail: string }[] {
  const list = keys.join(', ');
  return [
    { label: `${HOLD_LABEL_PREFIX} ${list} ${keys.length === 1 ? 'is' : 'are'} merged`, detail: `Keep this ticket from QA until ${list} ${keys.length === 1 ? 'is' : 'are'} merged. It is then rebased and goes to QA. The hold also ends if the other ticket is closed or the conflict goes away.` },
    { label: CONTINUE_LABEL, detail: `Release this ticket to QA now. Whichever of the two merges second takes the rebase, through the usual conflict hand-back.` },
  ];
}

/** The keys named on a question's marker line, in order. */
export function keysFromQuestion(text: string | null | undefined): string[] {
  const line = String(text ?? '').split('\n').find((l) => l.trim().startsWith(OVERLAP_MARKER));
  return line ? line.trim().slice(OVERLAP_MARKER.length).split(',').map((k) => k.trim()).filter(Boolean) : [];
}

export const isOverlapQuestion = (text: string | null | undefined): boolean => keysFromQuestion(text).length > 0;

/** What a person chose, read from the chosen answer's label (record mode) or the reply's first word (comment mode). */
export function choiceFromText(text: string | null | undefined): 'continue' | 'hold' | undefined {
  const t = String(text ?? '').trim().toLowerCase();
  if (t.startsWith(CONTINUE_LABEL.toLowerCase())) return 'continue';
  if (t.startsWith('hold')) return 'hold';
  return undefined;
}

export interface OverlapQuestionRow {
  /** A question record id, or the comment id in comment mode. */
  id: string;
  ticketId: string;
  status: 'open' | 'answered' | 'withdrawn';
  keys: string[];
  /** Absent while open. An answered question with no readable choice is a Hold. */
  choice?: 'continue' | 'hold';
  answeredBy?: string;
  /** Comment mode: the question cannot be withdrawn, only left behind. */
  comment?: boolean;
}

/**
 * Comment mode (an app without the questions part): the crew's question is a
 * comment carrying the marker line; the first later comment from a person (not
 * a seat) that starts with "continue" or "hold" is the answer. A lane agent
 * never answers; seat comments are skipped.
 */
export function questionsFromComments(comments: Comment[], seatIds: ReadonlySet<string>): OverlapQuestionRow[] {
  const byTicket = new Map<string, Comment[]>();
  for (const c of comments) byTicket.set(c.ticket_id, [...(byTicket.get(c.ticket_id) ?? []), c]);
  const at = (c: Comment): string => String((c as { created_at?: string }).created_at ?? '');
  const out: OverlapQuestionRow[] = [];
  for (const [ticketId, list] of byTicket) {
    const sorted = [...list].sort((a, b) => at(a).localeCompare(at(b)));
    sorted.forEach((q, i) => {
      const keys = keysFromQuestion(q.body);
      if (!keys.length || !q.team_member_id || !seatIds.has(q.team_member_id)) return;
      const reply = sorted.slice(i + 1).find((c) => (!c.team_member_id || !seatIds.has(c.team_member_id)) && choiceFromText(c.body));
      out.push({
        id: q.id, ticketId, keys, comment: true,
        status: reply ? 'answered' : 'open',
        ...(reply ? { choice: choiceFromText(reply.body), answeredBy: reply.created_by_id ?? reply.reporter_name ?? undefined } : {}),
      });
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------

export interface HeldTicket {
  ticket: Ticket;
  /** Keys of the tickets it waits for, sorted by ticket number. */
  waitingFor: string[];
  /** The conflicting files, sorted. */
  files: string[];
  /** A question to the operator is open. */
  asked: boolean;
}

export interface OverlapAsk { overlap: Overlap; keys: string[] }
export interface OverlapWithdraw { ticketId: string; row: OverlapQuestionRow }
/** An answer seen for the first time; the caller writes the audit event. */
export interface OverlapAnswerSeen { ticket: Ticket; row: OverlapQuestionRow }

export interface OverlapDecision {
  /** Held tickets by ticket id: they join the poll's `blocked` set. */
  held: Map<string, HeldTicket>;
  asks: OverlapAsk[];
  withdraws: OverlapWithdraw[];
  answers: OverlapAnswerSeen[];
}

export const emptyOverlapDecision = (): OverlapDecision => ({ held: new Map(), asks: [], withdraws: [], answers: [] });

/**
 * Turn the overlaps and the questions on record into holds and writes.
 *
 * Per held-candidate: the keys an answered Continue named are no longer
 * waited for. What remains holds the ticket. A question is asked for the
 * remaining keys unless an open question already names them, or a Hold answer
 * already covered them (asked once per overlap, not on every poll). An open
 * question that names something other than what remains is withdrawn first. A
 * ticket that is no longer a candidate has its open overlap questions
 * withdrawn.
 */
export function decideOverlaps(
  overlaps: Overlap[], questions: OverlapQuestionRow[], opts: { askable: boolean } = { askable: true },
): OverlapDecision {
  const d = emptyOverlapDecision();
  const byTicket = new Map<string, OverlapQuestionRow[]>();
  for (const q of questions) if (q.status !== 'withdrawn') byTicket.set(q.ticketId, [...(byTicket.get(q.ticketId) ?? []), q]);
  const candidates = new Set(overlaps.map((o) => o.ticket.id));

  for (const o of overlaps) {
    const rows = byTicket.get(o.ticket.id) ?? [];
    const keys = keysOf(o);
    const continued = new Set(rows.filter((r) => r.status === 'answered' && r.choice === 'continue').flatMap((r) => r.keys));
    const remaining = keys.filter((k) => !continued.has(k));
    const openRows = rows.filter((r) => r.status === 'open');
    const answeredHold = new Set(rows.filter((r) => r.status === 'answered' && r.choice !== 'continue').flatMap((r) => r.keys));
    for (const r of rows.filter((x) => x.status === 'answered')) d.answers.push({ ticket: o.ticket, row: r });
    if (remaining.length === 0) {
      for (const r of openRows) if (!r.comment) d.withdraws.push({ ticketId: o.ticket.id, row: r });
      continue;
    }
    const covered = new Set([...answeredHold, ...openRows.flatMap((r) => r.keys)]);
    const needsAsk = opts.askable && remaining.some((k) => !covered.has(k));
    const stale = openRows.filter((r) => r.keys.some((k) => !remaining.includes(k)) || (needsAsk && !r.comment));
    for (const r of stale) if (!r.comment) d.withdraws.push({ ticketId: o.ticket.id, row: r });
    const stillOpen = openRows.length > stale.filter((r) => !r.comment).length;
    const toAsk = remaining.filter((k) => !answeredHold.has(k));
    if (needsAsk) d.asks.push({ overlap: o, keys: toAsk });
    d.held.set(o.ticket.id, {
      ticket: o.ticket, waitingFor: remaining,
      files: [...new Set(o.ahead.filter((a) => remaining.includes(displayKey(a.ticket))).flatMap((a) => a.files))].sort(),
      asked: needsAsk || stillOpen,
    });
  }
  // The conflict is gone, or the ticket moved on: an unanswered question is withdrawn.
  for (const [ticketId, rows] of byTicket) {
    if (candidates.has(ticketId)) continue;
    for (const r of rows) if (r.status === 'open' && !r.comment) d.withdraws.push({ ticketId, row: r });
  }
  return d;
}

/** What `crew status` says about a held ticket. */
export function heldLine(h: HeldTicket): string {
  return `${displayKey(h.ticket)} waits for ${h.waitingFor.join(', ')} to merge: conflicts in ${files(h.files)}${h.asked ? ' (question to the operator open)' : ''}`;
}
