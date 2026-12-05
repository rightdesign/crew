/**
 * Ticket numbers in the crew's event messages, written as `[[table:key]]`
 * wiki-links (CREW-4296) so the app renders them as links to the record.
 *
 * Only prose is rewritten. Event messages quote branch names, paths, commands
 * and hook output, and a link written inside any of those would show as
 * literal brackets or change what was quoted.
 */

/** The event log refuses a `message` over this many characters (CREW-3307). */
export const EVENT_MESSAGE_LIMIT = 5000;

/**
 * Text no link may be written into, in one alternation so the earliest opener
 * wins: fenced blocks (an unclosed one runs to the end), inline code, HTML
 * comments, existing wiki-links, Markdown links and bare URLs.
 */
const PROTECTED = /(^[ \t]*(`{3,}|~{3,})[\s\S]*?(?:^[ \t]*\2[`~]*[ \t]*$|(?![\s\S]))|(`+)(?:(?!\3)[\s\S])+\3|<!--[\s\S]*?-->|\[\[[^\]\n]*\]\]|\[[^\]\n]*\]\([^)\n]*\)|\bhttps?:\/\/\S+)/gm;

/** `CREW-12` standing on its own: not part of a branch, a path or a file name. */
const TICKET_REF = /(?<![\w/\\.#@-])[A-Z][A-Z0-9]*-\d+(?![\w/\\-]|\.\w)/g;

/** Run `edit` over the parts of `message` a link may be written into. */
function mapProse(message: string, edit: (prose: string) => string): string {
  let out = '';
  let from = 0;
  for (const m of message.matchAll(PROTECTED)) {
    out += edit(message.slice(from, m.index)) + m[0];
    from = m.index + m[0].length;
  }
  return out + edit(message.slice(from));
}

/** The ticket-shaped tokens a message names in prose, each once. */
export function ticketRefCandidates(message: string): string[] {
  const found = new Set<string>();
  mapProse(message, (prose) => {
    for (const m of prose.matchAll(TICKET_REF)) found.add(m[0]);
    return prose;
  });
  return [...found];
}

/**
 * `message` with every token `keys` knows written as a wiki-link into `table`.
 * `keys` maps the token as written to the record's key value; where the two
 * differ the written text stays as the alias. Links stop being added once the
 * next one would take the message past `limit`.
 */
export function linkTicketRefs(
  message: string, table: string, keys: ReadonlyMap<string, string>, limit = EVENT_MESSAGE_LIMIT,
): string {
  let room = limit - message.length;
  return mapProse(message, (prose) => prose.replace(TICKET_REF, (written) => {
    const key = keys.get(written);
    if (!key || /[[\]|#\n]/.test(key)) return written;
    const link = `[[${table}:${key}${key === written ? '' : `|${written}`}]]`;
    if (link.length - written.length > room) return written;
    room -= link.length - written.length;
    return link;
  }));
}
