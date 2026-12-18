/**
 * The impure half of overlap handling (CREW-4967): reading the questions on
 * record and writing what `decideOverlaps` decided. `overlap.ts` decides; this
 * only gathers and applies.
 *
 * Record mode (the app maps the questions part): the question is a record with
 * the two answers as buttons, addressed to the ticket's operator, and the
 * chosen answer is read back by its label. Comment mode (an app without the
 * part): the same question is posted as a comment and a person's reply that
 * starts with "continue" or "hold" is the answer. Either way a lane agent never
 * answers: seat comments are not replies, and the prompts say so.
 *
 * Who is asked: the ticket's own `operator_id`, else the route's operator, else
 * nobody by name (the question is left unaddressed for any hold to pick up).
 */

import type { Route, Ship } from './config.ts';
import { askQuestion } from './questions.ts';
import { displayKey, type Comment, type Ticket, type Tracker } from './tracker.ts';
import {
  OVERLAP_ANSWERED_EVENT, OVERLAP_ASKED_EVENT, choiceFromText, keysFromQuestion, overlapAnswers, overlapQuestionText,
  questionsFromComments, type OverlapDecision, type OverlapQuestionRow,
} from './overlap.ts';

type Log = { emit(msg: string, extra?: Record<string, unknown>): unknown; warn(msg: string, extra?: Record<string, unknown>): unknown };

const seatsOf = (route: Route): string[] => Object.values(route.resolved?.seats ?? {}).filter((s): s is string => typeof s === 'string' && !!s);
/** The Crew row the questions are asked as. */
export const askerOf = (route: Route): string => route.resolved?.seats.dev ?? route.resolved?.operator ?? '';

/** Every overlap question and answer on record, from the questions part or from the comments. */
export async function readOverlapQuestions(
  tracker: Pick<Tracker, 'questionsPart' | 'listQuestionRows'>, route: Route, comments: Comment[],
): Promise<OverlapQuestionRow[]> {
  const part = tracker.questionsPart();
  if (!part) return questionsFromComments(comments, new Set(seatsOf(route)))
    .filter((r) => r.keys.length > 0);
  const asker = askerOf(route);
  if (!asker) return [];
  return (await tracker.listQuestionRows(part, asker)).flatMap((r) => {
    const keys = keysFromQuestion(r.text);
    if (!keys.length) return [];
    const choice = r.answered ? choiceFromText(r.chosenLabel) : undefined;
    return [{ id: r.id, ticketId: r.ticketId, keys, status: r.answered ? 'answered' as const : 'open' as const, ...(choice ? { choice } : {}), ...(r.answeredBy ? { answeredBy: r.answeredBy } : {}) }];
  });
}

const operatorOf = (t: Ticket, route: Route): string | undefined => {
  const own = (t as Record<string, unknown>).operator_id;
  return (typeof own === 'string' && own) || route.resolved?.operator || undefined;
};

/**
 * Ask the new questions, withdraw the stale ones and log the answers seen for
 * the first time. Best effort per item: a failed write is reported and retried
 * on the next poll (the decision is recomputed from the board each time).
 */
export async function applyOverlaps(
  tracker: Tracker, decision: OverlapDecision, route: Route, _ship: Ship, log: Log, events?: { answered: Set<string> },
): Promise<{ asked: number; withdrawn: number }> {
  const part = tracker.questionsPart();
  const asker = askerOf(route);
  let asked = 0;
  let withdrawn = 0;
  for (const w of decision.withdraws) {
    if (!part) continue;
    try {
      await tracker.updateRecord(part.questionsModelId, w.row.id, { [tracker.contract.questions.status]: tracker.contract.questionStatuses.withdrawn });
      withdrawn++;
    } catch (e) { log.warn(`could not withdraw an overlap question: ${(e as Error).message}`); }
  }
  for (const a of decision.asks) {
    const t = a.overlap.ticket;
    const text = overlapQuestionText(a.overlap, a.keys);
    try {
      if (part && asker) {
        // `askQuestion` withdraws only the seat's own open questions, which the decision already withdrew where stale.
        await askQuestion(tracker, part, tracker.contract, { ticketId: t.id, question: text, answers: overlapAnswers(a.keys), askedBy: asker, addressedTo: operatorOf(t, route) });
      } else if (asker) {
        await tracker.postComment(t.id, `${text}\n\nReply \`${'Continue'}\` or \`Hold\` in a comment on this ticket. No answer keeps it held.`, asker);
      } else continue;
      await tracker.postEvent(t.id, `overlap with ${a.keys.join(', ')}: asked the operator whether to hold or continue`, asker, OVERLAP_ASKED_EVENT, { keys: a.keys });
      asked++;
      log.emit(`${displayKey(t)} conflicts with ${a.keys.join(', ')}: held from QA, asked the operator`, { ticket: t.issue_id, step: 'sweep' });
    } catch (e) {
      log.warn(`could not ask about the overlap on ${displayKey(t)}: ${(e as Error).message}`, { ticket: t.issue_id, step: 'sweep' });
    }
  }
  for (const s of decision.answers) {
    if (!asker || events?.answered.has(s.row.id)) continue;
    try {
      await tracker.postEvent(s.ticket.id, `overlap with ${s.row.keys.join(', ')}: ${s.row.choice === 'continue' ? 'Continue' : 'Hold'}${s.row.answeredBy ? ` (answered by ${s.row.answeredBy})` : ''}`, asker, OVERLAP_ANSWERED_EVENT, { question: s.row.id, choice: s.row.choice ?? 'hold', keys: s.row.keys, ...(s.row.answeredBy ? { answeredBy: s.row.answeredBy } : {}) });
      events?.answered.add(s.row.id);
    } catch (e) { log.warn(`could not record the answer to an overlap question: ${(e as Error).message}`); }
  }
  return { asked, withdrawn };
}

/** The ids of questions whose answer is already in the event log. */
export async function answeredQuestionIds(tracker: Pick<Tracker, 'events'>): Promise<Set<string>> {
  try {
    return new Set((await tracker.events(OVERLAP_ANSWERED_EVENT)).map((e) => String(e.metadata?.question ?? '')).filter(Boolean));
  } catch { return new Set(); }
}

/** The poll's overlap writes for one route, behind one try: nothing here may stop a cycle. */
export async function applyOverlapDecision(route: Route, ship: Ship, decision: OverlapDecision | undefined, log: Log, dryRun = false): Promise<void> {
  if (!decision || (!decision.asks.length && !decision.withdraws.length && !decision.answers.length)) return;
  if (dryRun) {
    for (const a of decision.asks) log.emit(`would ask the operator about ${displayKey(a.overlap.ticket)} conflicting with ${a.keys.join(', ')}`, { step: 'sweep' });
    return;
  }
  try {
    const { Tracker } = await import('./tracker.ts');
    const tracker = new Tracker(route, ship);
    await applyOverlaps(tracker, decision, route, ship, log, { answered: await answeredQuestionIds(tracker) });
  } catch (e) {
    log.warn(`could not apply overlap questions: ${(e as Error).message}`, { step: 'sweep' });
  }
}
