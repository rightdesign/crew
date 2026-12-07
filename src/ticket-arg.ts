/**
 * Which ticket a command's argument names (CREW-4374).
 *
 * A board's display tag need not carry the `issue_id` number: a tag formula may
 * take it from somewhere else, such as an external tracker's id. An agent only
 * ever sees the tag, so looking for `ISSUE-<digits>` missed its ticket, or
 * found an unrelated one that happened to hold that number.
 *
 * - `TABL-12` (any prefix but `ISSUE`) is a tag, compared ignoring case.
 * - `ISSUE-12` is an `issue_id`.
 * - `12` is the number at the end of either, whatever its zero padding. Two
 *   different tickets answering to it is `ambiguous`: these commands write to
 *   the ticket they pick, so the caller refuses rather than choosing.
 */

export interface TicketNameColumns { key: string; tag: string }

type Row = { id: string; [column: string]: unknown };

export type TicketMatch<T> = { ticket: T } | { ambiguous: T[] } | { none: true };

const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const trailingNumber = (v: unknown): number | null => {
  const m = /-(\d+)$/.exec(text(v));
  return m ? Number(m[1]) : null;
};
const prefixOf = (arg: string): string | undefined => /^([A-Za-z]+)-\d+$/.exec(arg)?.[1]?.toUpperCase();

export function matchTicketArg<T extends Row>(arg: string, tickets: readonly T[], columns: TicketNameColumns): TicketMatch<T> {
  const typed = arg.trim();
  const prefix = prefixOf(typed);
  const names = (t: T): boolean => {
    if (prefix) return text(t[prefix === 'ISSUE' ? columns.key : columns.tag]).toUpperCase() === typed.toUpperCase();
    return [t[columns.tag], t[columns.key]].some((v) => trailingNumber(v) === Number(typed));
  };
  // By id: a caller may hand in two reads that overlap.
  const hits = [...new Map(tickets.filter(names).map((t) => [t.id, t])).values()];
  const [first] = hits;
  if (!first) return { none: true };
  return hits.length === 1 ? { ticket: first } : { ambiguous: hits };
}

/** The argument as typed, with what was compared against it, for a not-found message. */
export function triedSpellings(arg: string, columns: TicketNameColumns): string {
  const prefix = prefixOf(arg.trim());
  if (!prefix) return `${arg} (an ${columns.tag} or ${columns.key} ending in -${Number(arg)})`;
  return `${arg} (${prefix === 'ISSUE' ? columns.key : columns.tag} ${arg})`;
}

export function ambiguousTicketMessage(arg: string, tickets: readonly Row[], columns: TicketNameColumns): string {
  const named = tickets.map((t) => `${text(t[columns.tag]) || 'no tag'} (${text(t[columns.key])})`);
  return `${arg} names more than one ticket: ${named.join(' and ')}`;
}
