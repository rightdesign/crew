/**
 * The ticket tags this ship has seen, kept locally (CREW-4504).
 *
 * Crew keys everything on `issue_id` (`ISSUE-157`), but a person reads the tag
 * (`TABL-157`). `status --no-tracker`, event lines and run metadata cannot ask
 * the board, so every tracker read of tickets records their tags here, one file
 * per route: two routes' boards can use the same issue number under different
 * prefixes.
 *
 * Best effort throughout. A missing or unreadable file means no tag, never a
 * failed read or a lost event. Two processes writing at once can drop an entry;
 * the next read of that ticket restores it.
 */
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

interface Tags {
  byKey: Map<string, string>;
  tags: Set<string>;
}

const cache = new Map<string, { stamp: string; tags: Tags }>();

const fileFor = (stateDir: string, routeSlug: string): string => join(stateDir, 'ticket-tags', `${routeSlug}.json`);

function load(file: string): Tags {
  try {
    const s = statSync(file);
    const stamp = `${s.ino}:${s.mtimeMs}:${s.size}`;
    const have = cache.get(file);
    if (have?.stamp === stamp) return have.tags;
    const byKey = new Map(Object.entries(JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>));
    const tags = { byKey, tags: new Set(byKey.values()) };
    cache.set(file, { stamp, tags });
    return tags;
  } catch {
    return { byKey: new Map(), tags: new Set() };
  }
}

/** Records the tags of rows just read from a route's board. A row with no tag clears any older one. */
export function rememberTicketTags(
  stateDir: string, routeSlug: string, rows: ReadonlyArray<{ issue_id?: string; issue_tag?: string | null }>,
): void {
  try {
    const file = fileFor(stateDir, routeSlug);
    const next = new Map(load(file).byKey);
    let changed = false;
    for (const { issue_id: key, issue_tag: tag } of rows) {
      if (!key || next.get(key) === (tag || undefined)) continue;
      if (tag) next.set(key, tag);
      else next.delete(key);
      changed = true;
    }
    if (!changed) return;
    mkdirSync(join(stateDir, 'ticket-tags'), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(next)));
    renameSync(tmp, file);
  } catch { /* a tag is a display convenience */ }
}

/** The tag for `key`, which may be an `issue_id` or already the tag; undefined when this ship has not seen one. */
export function lookupTicketTag(stateDir: string, routeSlug: string, key: string): string | undefined {
  const { byKey, tags } = load(fileFor(stateDir, routeSlug));
  return byKey.get(key) ?? (tags.has(key) ? key : undefined);
}

/**
 * The tag of the ticket a run currently names. The run's own starting tag
 * applies only while it is still on that ticket: after a claim of another one
 * the tag follows, or is left out.
 */
export function runTicketTag(
  stateDir: string, routeSlug: string, ticket: string | null | undefined,
  started: { ticket: string | null; ticketTag?: string | null },
): string | undefined {
  if (!ticket) return undefined;
  if (started.ticketTag && (ticket === started.ticket || ticket === started.ticketTag)) return started.ticketTag;
  return lookupTicketTag(stateDir, routeSlug, ticket);
}
