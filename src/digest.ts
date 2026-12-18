/**
 * The queue digest — the agent's queue, rendered by the poll that woke it.
 *
 * Ported from lib/queue-digest.jq and lib/queue-digest-qa.jq. Two shapes,
 * because a building role's queue has three sections while QA's is one list
 * keyed on which role built the ticket and whether its worktree survives.
 *
 * The digest exists to stop the agent re-fetching the whole tracker at the
 * top of every run: that was ~691 KB of JSON per run, ~275 KB of it case
 * history for tickets the run would never touch. So it deliberately carries
 * NO prose — no description, repro_steps or resolution_note. The agent
 * fetches the full record of the one ticket it actually picks up.
 */

import { modeOf, type WorkModes } from './work-mode.ts';
import { compareRank, effectivePriority, positionRank, type Rankable } from './priority.ts';
import { crewLabel, isHold, memberByIdentity, operatorOf, type CrewMember, type Roster } from './roster.ts';
import type { StatusChange } from './tracker.ts';

export interface DigestTicket extends Rankable {
  id: string;
  issue_id: string;
  issue_tag?: string | null;
  status: string;
  assignee_id?: string | null;
  /** The Projects row, for the work-mode column (CREW-1495). */
  project_id?: string | null;
  needs_design?: boolean | null;
  blocked_by?: string[] | null;
  repo_id?: string | null;
  /** The Crew row that filed the ticket (CREW-1371's `filed_by_id`). */
  filed_by_id?: string | null;
  /** The Ships row it was filed from (CREW-1371's `ship_id`). */
  ship_id?: string | null;
  /** The Ships row holding the ticket (CREW-1386's `held_by_ship_id`). */
  held_by_ship_id?: string | null;
  /** Server-stamped identity, for tickets filed in the UI (CREW-1304). */
  created_by_id?: string | null;
  /** Free text; never read as authorship except as a marked last resort. */
  reporter_name?: string | null;
  updated_at: string;
}

export interface DigestComment {
  ticket_id: string;
  team_member_id?: string | null;
  /** Server-stamped author identity; the only authorship a UI-posted comment has (CREW-1304). */
  created_by_id?: string | null;
  /** The Ships row the comment was posted from (CREW-1371). */
  ship_id?: string | null;
  reporter_name?: string | null;
  /** True on a reply from a public intake form (CREW-1811); its `created_by_id` is the view's creator, not the writer. */
  is_public_reply?: boolean | null;
  /** The name a public reporter typed (CREW-1811). */
  author_name?: string | null;
  kind?: string | null;
  created_at: string;
}

/** A runner event row, as far as the digest reads it (a `RunnerEvent` fits). */
export interface DigestEvent {
  record_id: string;
  event_type: string;
  message?: string | null;
  occurred_at?: string | null;
  created_at?: string | null;
}

/**
 * Event types that tell a lane what to do next (CREW-1761). They live in the
 * event log, not Comments (CREW-1574), so without surfacing them a hand-back
 * reads as an `in_progress`, unassigned ticket with nothing new on it.
 * `pushed` is not one of these: it is the marker that a direction was acted on.
 */
export const DIRECTION_EVENT_TYPES = [
  'conflict_handed_back',
  'requeued',
  'bounced',
  'conflict_escalated',
  'interrupted',
  // The release gate's isolation path hands a ticket back as `build_failed`: it builds alone but not merged with the base.
  'build_failed',
] as const;

/**
 * Event types shown in the `runner direction` cell as status only: the ticket
 * is merged and waiting on a red gate, so there is nothing for a lane to do on
 * the branch. They never count as new and never outrank a real direction.
 */
export const STATUS_EVENT_TYPES = ['gate_red'] as const;

export interface DigestInput {
  /**
   * Status moves from the event log (CREW-3144), newest first, for the `accepted
   * by` and `park to` columns. Absent or empty reads as "unknown", never an error.
   */
  statusChanges?: StatusChange[];
  /** The status value that means approved (the contract's `approved`); `accepted` when unset. */
  approvedStatus?: string;
  /** Runner events from the event log: the direction and status types above plus `pushed`. */
  events?: DigestEvent[];
  /**
   * How this repo names branches, rendered per ticket by the crew.
   *
   * The crew cannot create the worktree itself: it does not know which ticket
   * the agent will take. The agent applies Step 1/Step 2 judgment and may
   * skip every one — a design run did exactly that, judging its only
   * candidate unbuildable and creating nothing.
   *
   * So the crew renders the NAME rather than describing the pattern, and the
   * agent copies it. A template in prose is something an agent can mistype;
   * a rendered name is not.
   */
  branchFor?: (t: DigestTicket) => string;
  /**
   * Where this ticket's worktree belongs, rendered by the crew the same way
   * `branchFor` renders the branch name (ISSUE-1028).
   *
   * Without this the agent had only `branchFor` and had to derive the
   * worktree directory itself from the Environment section's own worked
   * example — which is rendered before any ticket is picked, so it cannot
   * carry this ticket's real project prefix and can quietly disagree with
   * the branch name actually handed to the agent. Rendering the name here,
   * per ticket, removes the derivation step the same way `branchFor` already
   * does for the branch itself.
   */
  worktreeFor?: (t: DigestTicket) => string;
  /**
   * Where this ticket's work happens on this machine.
   *
   * An area spans several repos, so the checkout is a property of the TICKET,
   * not of the route. A ticket whose repo this ship has no checkout for
   * is marked, because working it in the wrong directory is worse than
   * skipping it.
   */
  dirFor?: (t: DigestTicket) => string | null;
  /**
   * Why this ticket's repo is stopped on this ship (CREW-1403), or null. A
   * stopped repo's tickets are out of the building lanes' Step 2 table and
   * named under "Held repos" with the reason, rather than disappearing.
   */
  repoStop?: (t: DigestTicket) => string | null;
  /**
   * What this seat's own earlier run left for a ticket (CREW-2363): the final
   * text of a run whose hand-off never reached the board, and when. Rendered
   * under Step 1 so the next run recognises its own pushed work rather than
   * parking it as someone else's.
   */
  previousRun?: (t: DigestTicket) => { finalText: string; at: string } | null;
  /**
   * Work modes (CREW-1445, CREW-1493). The caller has already dropped the
   * tickets the mode excludes from `tickets`; this drives the note that tells
   * the lane why a project's accepted tickets are absent. It also lets ticket
   * rows be labelled with their project's mode (CREW-1495).
   */
  workModes?: WorkModes;
  tickets: DigestTicket[];
  comments: DigestComment[];
  /**
   * The workspace's names for the public-reply columns (`contract.comments`,
   * CREW-1811); the defaults apply when absent.
   */
  commentColumns?: { publicReply: string; authorName: string };
  /** The running seat's Crew row id — what "you" means in every column. */
  me: string;
  roster: Roster;
  /** The workspace's Ships rows, for naming the ship a comment came from (CREW-1371). */
  ships?: { id: string; name?: string | null }[];
  /** This ship's own Ships row id, or null when it has none; its comments carry no suffix. */
  myShipId?: string | null;
  watermark: string;
  /**
   * The branch this ticket's work is actually on, or null when none exists.
   *
   * QA's "is there still a worktree to test?" column. Per ticket rather than
   * one flat list of the route directory's branches: an area spans
   * several repos (ISSUE-331), and a branch in the second one is invisible
   * from the first. The single-repo version reported every cross-repo
   * ticket as having no branch, which QA reads as nothing to verify
   * against (ISSUE-349).
   */
  existingBranchFor?: (t: DigestTicket) => string | null;
  /** Ticket ids the poll computed as dependency-blocked (ISSUE-187). */
  blocked: Set<string>;
  /** {ticketId: {issue_id, issue_tag, status}} for every blocker named, closed ones included. */
  blockerInfo: Record<string, { issue_id?: string; issue_tag?: string | null; status?: string }>;
  /** Tickets held for a merge conflict with another active ticket (CREW-4967): id -> what it waits for. */
  overlapNotes?: Map<string, string>;
}

/**
 * What to print for a ticket when a human reads the digest (ISSUE-969) — the
 * per-project tag (`TABL-123`) where the workspace has adopted one, falling
 * back to the plain `issue_id` (`ISSUE-123`) otherwise. Display only: every
 * lookup in this file (the `me`/`assignee_id` comparisons, `blockerInfo`
 * keys) stays keyed on `id`/`issue_id`, never this.
 */
function displayKey(t: { issue_id?: string; issue_tag?: string | null }): string {
  return t.issue_tag ?? t.issue_id ?? '?';
}

/**
 * Authorship comes from team_member_id, never reporter_name: a comment
 * carries the *ticket's* reporter name, so an agent's own note can read as
 * whoever filed the ticket. Getting this backwards would make the loop treat
 * its own notes as a reply from someone else.
 */
function author(c: DigestComment, i: DigestInput): string {
  const { me, roster } = i;
  // CREW-1811: a public reply's `created_by_id` is the public view's creator
  // (a public view runs as its creator), so resolving it through the roster
  // would print a stranger as the operator. Checked before anything else.
  const cols = i.commentColumns ?? { publicReply: 'is_public_reply', authorName: 'author_name' };
  const row: Record<string, unknown> = { ...c };
  if (row[cols.publicReply] === true) {
    const name = row[cols.authorName];
    return `${typeof name === 'string' && name.trim() ? name.trim() : 'anonymous'} (public reporter)`;
  }
  if (c.team_member_id === me) return 'you';
  if (c.team_member_id === null || c.team_member_id === undefined) {
    // CREW-1304: a comment posted from the app's UI never sets
    // team_member_id — only crew seats do — but the server stamps who
    // posted it. Trace that identity to a Crew row's user_id, so the
    // operator's own answer on a ticket is not printed as anonymous (it
    // was, on TABL-1289, and the dev seat rightly refused to act on it).
    const byIdentity = memberByIdentity(roster, c.created_by_id);
    if (byIdentity) return byIdentity.id === me ? 'you' : (crewLabel(byIdentity) ?? byIdentity.name);
    return `${c.reporter_name ?? 'anon'} (no identity)`;
  }
  return (crewLabel(roster.get(c.team_member_id)) ?? 'someone off this ship') + shipSuffix(c, i);
}

/**
 * CREW-1371: a seat's comment posted from another ship says which ship, so two
 * ships under one API key are not read as the same author. Our own ship and
 * a comment with no `ship_id` (written before the column existed) get nothing.
 */
function shipSuffix(c: DigestComment, i: DigestInput): string {
  if (!c.ship_id || c.ship_id === i.myShipId) return '';
  const name = i.ships?.find((s) => s.id === c.ship_id)?.name;
  return name ? ` (${name})` : '';
}

/**
 * CREW-1371 D7: who filed a ticket. The seat a crew writer stamped
 * (`filed_by_id`) comes first, then the server-stamped identity of a UI-filed
 * ticket (`created_by_id`, via Crew.user_id), and only last the ticket's own
 * free-text `reporter_name`, marked unverified: that field is whoever the
 * form said, not who filed it (ISSUE-1370 carried the operator's identity
 * with a ship's alert).
 */
function filedBy(t: DigestTicket, i: DigestInput): string {
  const member = (t.filed_by_id ? i.roster.get(t.filed_by_id) : undefined) ?? memberByIdentity(i.roster, t.created_by_id);
  if (member) {
    if (member.id === i.me) return 'you';
    const label = crewLabel(member) ?? member.name;
    const ship = t.ship_id && t.ship_id !== i.myShipId ? i.ships?.find((s) => s.id === t.ship_id)?.name : undefined;
    return ship ? `${label} (${ship})` : label;
  }
  return t.reporter_name ? `${t.reporter_name} (unverified)` : '—';
}

const labelOf = (m: CrewMember, i: DigestInput): string => (m.id === i.me ? 'you' : (crewLabel(m) ?? m.name));

/**
 * CREW-3144: the person who last moved the ticket into the approved status.
 * Only a `user` actor counts: a triage lane, workflow or the system also
 * promotes tickets, and that is not a person making the call. The Crew row the
 * log resolved wins, then the server-stamped identity through the roster;
 * `name` is the log's display name for an identity the roster does not know.
 */
export function acceptor(t: DigestTicket, i: DigestInput): { member?: CrewMember; name?: string } | undefined {
  const approved = i.approvedStatus ?? 'accepted';
  const change = (i.statusChanges ?? []).find((c) => c.record_id === t.id && c.to === approved && c.actor_kind === 'user');
  if (!change) return undefined;
  const member = (change.actor_record_id ? i.roster.get(change.actor_record_id) : undefined) ?? memberByIdentity(i.roster, change.actor_id);
  if (member) return { member };
  return change.actor_name ? { name: change.actor_name } : undefined;
}

/** The `accepted by` cell, labelled like `filed by`; an unknown identity shows the logged name, unverified. */
function acceptedBy(t: DigestTicket, i: DigestInput): string {
  const a = acceptor(t, i);
  if (!a) return '—';
  return a.member ? labelOf(a.member, i) : `${a.name} (unverified)`;
}

/**
 * CREW-3144: who a seat addresses and assigns when it parks this ticket on a
 * question. A hybrid ticket held by this ship goes to this ship's operator
 * first (CREW-3241). Otherwise the first that resolves wins: the acceptor, the filer (only a hold or
 * linked person, never a seat or a typed name), the ship operator, nobody.
 * `unverified` carries the name of an acceptor the roster cannot assign, so
 * the comment can still name them while the assignment falls through.
 */
export function parkTarget(t: DigestTicket, i: DigestInput): { step: 'acceptor' | 'filer' | 'operator' | 'none'; member?: CrewMember; unverified?: string } {
  const person = (m: CrewMember | undefined) => (m && (m.kind === 'hold' || m.kind === 'person') ? m : undefined);
  // CREW-3241: a hybrid ticket held by this ship is being driven by this ship's operator, so a park or
  // end-of-line hand-off returns to them, not to the acceptor or filer. CREW-4098: a ticket no ship holds
  // counts too: QA clears the hold when it hands on, so the end-of-line write (`verified`) saw no hold and
  // fell through to the filer. Only a ticket held by another ship is that ship's operator's.
  const heldHere = (!t.held_by_ship_id || t.held_by_ship_id === i.myShipId) && !!i.workModes && modeOf(t, i.workModes) === 'hybrid';
  const heldOp = heldHere ? operatorOf(i.roster) : undefined;
  if (heldOp) return { step: 'operator', member: heldOp };
  const a = acceptor(t, i);
  const unverified = a && !a.member ? a.name : undefined;
  const byAcceptor = person(a?.member);
  if (byAcceptor) return { step: 'acceptor', member: byAcceptor };
  const filer = person((t.filed_by_id ? i.roster.get(t.filed_by_id) : undefined) ?? memberByIdentity(i.roster, t.created_by_id));
  if (filer) return { step: 'filer', member: filer, ...(unverified ? { unverified } : {}) };
  const op = operatorOf(i.roster);
  if (op) return { step: 'operator', member: op, ...(unverified ? { unverified } : {}) };
  return { step: 'none', ...(unverified ? { unverified } : {}) };
}

/** The `park to` cell: the Crew row to write, or an instruction to leave the ticket unassigned. */
function parkTo(t: DigestTicket, i: DigestInput): string {
  const p = parkTarget(t, i);
  const note = p.unverified ? `; ${p.unverified} accepted it (unverified, no Crew row)` : '';
  if (!p.member) return `nobody by name — leave unassigned, no personal address${note}`;
  return `${p.member.name} \`${p.member.id}\` (${p.step})${note}`;
}

/**
 * The newest comment on the ticket. Audit rows no longer live in Comments
 * (CREW-1574): the runner's own events and the app's "Status changed to …"
 * rows go to the Issues table's event log, so every row here is something a
 * person or seat wrote. That is what closes CREW-1560, where a status-change
 * row under the zero system identity read "(no identity)" for a go-ahead the
 * operator had just posted from the UI.
 */
function lastComment(i: DigestInput, ticketId: string): string {
  const forTicket = i.comments
    .filter((c) => c.ticket_id === ticketId)
    .sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0));
  const last = forTicket[forTicket.length - 1];
  if (!last) return '—';
  return `${last.created_at.slice(0, 16)}Z ${author(last, i)}`;
}

const eventAt = (e: DigestEvent): string => e.occurred_at ?? e.created_at ?? '';

/**
 * The newest runner direction on a ticket that nothing has acted on since: a
 * `pushed` event newer than it means a lane already answered it. Not limited
 * to the watermark, because a run that read the hand-back and did nothing
 * must not make the next run blind to it (CREW-1761).
 */
function pendingDirection(i: DigestInput, ticketId: string): DigestEvent | undefined {
  const mine = (i.events ?? []).filter((e) => e.record_id === ticketId);
  const pushed = mine.filter((e) => e.event_type === 'pushed').map(eventAt).sort().pop() ?? '';
  return mine
    .filter((e) => (DIRECTION_EVENT_TYPES as readonly string[]).includes(e.event_type) && eventAt(e) > pushed)
    .sort((a, b) => (eventAt(a) < eventAt(b) ? 1 : -1))[0];
}

/** The `last comment` cell's companion: what the runner last told this lane to do. */
function directionCell(i: DigestInput, ticketId: string): string {
  const d = pendingDirection(i, ticketId);
  if (!d) return statusCell(i, ticketId);
  const msg = (d.message ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
  return `${d.event_type} ${eventAt(d).slice(0, 16)}Z${msg ? ` — ${msg}` : ''}`.replace(/\|/g, '/');
}

/** A status-only event (`gate_red`) newer than the last push, labelled so it reads as information, not work. */
function statusCell(i: DigestInput, ticketId: string): string {
  const mine = (i.events ?? []).filter((e) => e.record_id === ticketId);
  const pushed = mine.filter((e) => e.event_type === 'pushed').map(eventAt).sort().pop() ?? '';
  const s = mine
    .filter((e) => (STATUS_EVENT_TYPES as readonly string[]).includes(e.event_type) && eventAt(e) > pushed)
    .sort((a, b) => (eventAt(a) < eventAt(b) ? 1 : -1))[0];
  if (!s) return '—';
  const msg = (s.message ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
  return `${s.event_type} ${eventAt(s).slice(0, 16)}Z (status only, nothing to build)${msg ? ` — ${msg}` : ''}`.replace(/\|/g, '/');
}

/**
 * Comments from someone other than the running seat since the poll
 * watermark, plus a runner direction landing since then (CREW-1761).
 */
function newFromOthers(i: DigestInput, ticketId: string): number {
  const comments = i.comments.filter(
    (c) =>
      c.ticket_id === ticketId &&
      c.team_member_id !== i.me &&
      c.created_at > i.watermark,
  ).length;
  const d = pendingDirection(i, ticketId);
  return comments + (d && eventAt(d) > i.watermark ? 1 : 0);
}

/**
 * A hold is marked rather than merely named: a person is driving that ticket
 * right now, and the label is what stops the agent acting on one that is
 * still listed below.
 */
function who(t: DigestTicket, i: DigestInput): string {
  return whoAssigned(t, i) + heldBySuffix(t, i);
}

/**
 * CREW-1389: name the ship holding a ticket, by its Ships row name and never
 * the bare uuid. Nothing for a ticket this ship holds itself, or one nobody
 * holds. An id matching no Ships row says so rather than printing the id.
 */
function heldBySuffix(t: DigestTicket, i: DigestInput): string {
  if (!t.held_by_ship_id || t.held_by_ship_id === i.myShipId) return '';
  const name = i.ships?.find((s) => s.id === t.held_by_ship_id)?.name?.trim();
  return ` (held by ${name || 'an unknown ship'})`;
}

function whoAssigned(t: DigestTicket, i: DigestInput): string {
  if (!t.assignee_id) return 'unassigned';
  if (t.assignee_id === i.me) return 'you';
  const label = crewLabel(i.roster.get(t.assignee_id));
  if (label === null) return 'someone off this ship';
  return isHold(i.roster, t.assignee_id) ? `**${label} — HOLD**` : label;
}

/** Every blocker this ticket names, with the status that decides whether it counts. */
function blockers(t: DigestTicket, i: DigestInput): string {
  const held = i.overlapNotes?.get(t.id);
  if (held) return held;
  const list = (t.blocked_by ?? []).map((id) => {
    const info = i.blockerInfo[id];
    return `${info ? displayKey(info) : '?'} (${info?.status ?? 'unknown'})`;
  });
  return list.length === 0 ? '—' : list.join(', ');
}

/** The ticket's project work mode (CREW-1495), or `—` when the digest was built without modes. */
function modeCell(t: DigestTicket, i: DigestInput): string {
  return i.workModes && i.workModes.modes.size > 0 ? modeOf(t, i.workModes) : '—';
}

/**
 * The `eff` cell: effective priority, plus the ticket's manual position when
 * it has one (CREW-1552), so a seat can see why a lower-numbered ticket came
 * second. Unpositioned tickets render exactly as before.
 */
const effCell = (t: DigestTicket): string =>
  `p${effectivePriority(t)}${positionRank(t) === Number.POSITIVE_INFINITY ? '' : ` #${positionRank(t)}`}`;

const sorted = (ts: DigestTicket[]) => [...ts].sort(compareRank);

/**
 * The jq programs emit a comma-separated stream, and `jq -r` puts each value
 * on its own line. Joining the segments with a newline (and terminating the
 * last) is what reproduces that spacing exactly — without it every section
 * heading loses a blank line.
 */
const stream = (segments: string[]) => `${segments.join('\n')}\n`;

function table(ts: DigestTicket[], i: DigestInput, header: string, row: (t: DigestTicket) => string): string {
  if (ts.length === 0) return '\n_None._\n';
  return `\n${header}\n${sorted(ts).map(row).join('\n')}\n`;
}

/** The digest for a building role — dev or design. */
export function buildingDigest(i: DigestInput): string {
  const header =
    '| ticket | repo | branch | worktree | mode | status | assignee | filed by | accepted by | park to | sev | pri | eff | updated | last comment | runner direction | new since last poll |\n' +
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|';
  const row = (t: DigestTicket) => {
    const n = newFromOthers(i, t.id);
    const branch = i.branchFor ? i.branchFor(t) : '';
    const worktree = i.worktreeFor ? i.worktreeFor(t) : '';
    const dir = i.dirFor ? i.dirFor(t) : null;
    const repo = i.dirFor ? (dir ?? '**NO CHECKOUT**') : '';
    return `| ${displayKey(t)} | ${repo} | ${branch} | ${worktree} | ${modeCell(t, i)} | ${t.status} | ${who(t, i)} | ${filedBy(t, i)} | ${acceptedBy(t, i)} | ${parkTo(t, i)} | ${t.severity ?? '—'} | ${t.priority ?? '—'} | ${effCell(t)} | ${t.updated_at.slice(0, 16)}Z | ${lastComment(i, t.id)} | ${directionCell(i, t.id)} | ${n > 0 ? `**${n} new**` : '—'} |`;
  };
  const blockedRow = (t: DigestTicket) =>
    `| ${displayKey(t)} | ${t.status} | ${who(t, i)} | p${effectivePriority(t)} | ${blockers(t, i)} |`;
  const blockedTable = (ts: DigestTicket[]) =>
    ts.length === 0
      ? '\n_None._\n'
      : `\n| ticket | status | assignee | eff | blocked by |\n|---|---|---|---|---|\n${sorted(ts).map(blockedRow).join('\n')}\n`;

  const isBlocked = (t: DigestTicket) => i.blocked.has(t.id);
  const step1 = i.tickets.filter(
    (t) =>
      (t.status === 'in_progress' && (t.assignee_id === i.me || !t.assignee_id)) ||
      t.status === 'needs_info',
  );
  const stopOf = (t: DigestTicket) => (i.repoStop ? i.repoStop(t) : null);
  const step2 = i.tickets.filter(
    (t) => (t.status === 'accepted' || t.status === 'blocked') && !isBlocked(t) && stopOf(t) === null,
  );
  const held = i.tickets.filter((t) => (t.status === 'accepted' || t.status === 'blocked') && !isBlocked(t) && stopOf(t) !== null);
  const heldTable = held.length === 0 ? '' : `\n### Held repos — this ship cannot start these right now\n\nNot yours to start this run: the ship's checkout of their repo is stopped. It\nresumes by itself once the checkout is level; no one needs to change the ticket.\n\n| ticket | why |\n|---|---|\n${sorted(held).map((t) => `| ${displayKey(t)} | ${stopOf(t)} |`).join('\n')}\n`;

  const prev = step1
    .map((t) => ({ t, p: t.assignee_id === i.me && i.previousRun ? i.previousRun(t) : null }))
    .filter((x): x is { t: DigestTicket; p: { finalText: string; at: string } } => !!x.p);
  const prevSection = prev.length === 0 ? '' : `\n### Your previous run — hand-off not yet on the board\n\nEach ticket below is held by this seat and a run of this seat ended with its hand-off write\nfailing against an unreachable tracker. The branch commits are **your own earlier work**: adopt them and\ncontinue (merge the base in if behind, run the hooks, hand off); never park them as someone else's.\nThe crew replays the hand-off itself when the tracker answers, so check the ticket before writing it again.\n\n${prev.map(({ t, p }) => `**${displayKey(t)}** (run ended ${p.at.slice(0, 16)}Z) final text:\n\n${p.finalText.split('\n').map((l) => `> ${l}`).join('\n')}\n`).join('\n')}`;

  return stream([
    '## Current queue — built for you by the poll\n',
    '\nAlready filtered to your lane, and already ordered by the Step 2 rule.\nTicket bodies are deliberately omitted: fetch the full record of only the\nticket you actually pick up. **Do not re-fetch the whole tracker.** This\ndigest comes from the same API call the poll just made, moments ago.\n',
    '\n"new since last poll" counts comments from someone other than you since\nthe poll watermark — the same signal that woke this run.\n',
    '\n"accepted by" is the person who last moved the ticket into accepted, read from the event log (a lane, workflow or the system promoting it does not count); an identity with no Crew row shows the logged name marked unverified. "park to" is where YOU send a question on that ticket: the Crew row to write to `assignee_id` and address by name, or "nobody by name" to leave it unassigned at `needs_info` with no personal address.\n',
    '\n"runner direction" is the newest instruction the crew itself posted to the\nevent log (not Comments) that no push has answered yet: `conflict_handed_back`\n(merge the base into the branch and resolve), `requeued`, `bounced`,\n`conflict_escalated`, `interrupted` (an earlier run on this seat was cut short; its\nuncommitted worktree is yours, resume it), `build_failed` (the release gate found the branch builds alone but\nnot merged with the current base: merge the base in, fix, push, hand back to QA; the output is quoted). It is\ndirection, same as a comment from a hold: act on it. `gate_red` is status only: the ticket is merged and the\ngate is red, so there is nothing to build on the branch.\n',
    '\n**`repo` is the checkout a ticket\'s work happens in** — an area spans\nseveral repositories, so cut the worktree beside THAT directory, not beside\nwhichever one you started in. A ticket marked **NO CHECKOUT** is not yours:\nthis ship has no clone of its repository, and another ship may serve it.\n\n**Use the `branch` and `worktree` columns verbatim.** They are that\nrepository\'s own naming convention, rendered for THIS ticket — cut the\nworktree at `<repo>/../<worktree>`, on branch `<branch>`. Do not derive\neither yourself, and prefer these over the Environment section\'s own worked\nexample if the two ever disagree — that example is illustrative only,\nrendered before any ticket is picked.\n',
    ...(i.workModes && [...i.workModes.modes.values()].some((m) => m !== 'automatic')
      ? ['\n**Manual / hybrid projects.** Some projects on this board are not fully automatic. In a `manual` project no lane touches any ticket, and a ticket with no project is treated the same way, so none appear below. In a `hybrid` project a ticket appears below only when it is assigned to an agent. An `accepted` ticket that is absent for either reason is not yours to claim — do not go looking for it.\n']
      : []),
    '\n### Step 1 — open tickets that may be yours to act on\n',
    '\n`fixed` tickets are deliberately absent: they belong to the QA lane.\n',
    table(step1, i, header, row),
    ...(prevSection ? [prevSection] : []),
    '\n### Step 2 — accepted tickets, in pick order\n',
    '\nWork the first one you are not required to skip. Tickets waiting on an\nunresolved dependency are already out of this table — see Blocked below.\n',
    table(step2, i, header, row),
    '\n### Blocked — waiting on a dependency, not yours to start\n',
    '\nListed rather than hidden so "nothing to do" stays distinguishable from\n"everything is parked". The loop parks and restores these itself, on every\npoll: an approved ticket whose `Blocked by` entries are unresolved moves to\n`blocked`, and back to `accepted` once the last one resolves. **Do not pick\none up, do not set or clear `blocked` by hand, and do not "unblock" one by\nediting its `Blocked by` field** — if a blocker looks wrong, say so in your\nrun summary. A blocker counts as resolved at `closed_deployed`,\n`closed_wont_fix`, `closed_duplicate` or `closed_obsolete`, or at `verified` when it is in another\nrepository or already merged; `fixed` is still an unmerged branch awaiting QA,\nand a `verified` blocker in the same repository as the blocked ticket is unmerged until the\nrelease merges it, so neither counts.\n',
    blockedTable(i.tickets.filter(isBlocked)),
    ...(heldTable ? [heldTable] : []),
  ]);
}

/** The digest for the QA role. */
export function qaDigest(i: DigestInput): string {
  const header =
    '| ticket | repo | mode | status | built by | assignee | filed by | sev | pri | eff | branch | worktree | updated | last comment | new since last poll |\n' +
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|';
  /**
   * The branch to verify, or a mark that there is none.
   *
   * Looked up in the ticket's OWN repository — see `existingBranchFor`. A
   * ticket this ship has no checkout for gets neither: there is nowhere to
   * look, and reporting `MISSING` there would say the branch is gone when
   * the truth is that nobody here can see it.
   */
  const branchCell = (t: DigestTicket) => {
    if (i.dirFor && i.dirFor(t) === null) return '—';
    if (!i.existingBranchFor) return '';
    return i.existingBranchFor(t) ?? '**MISSING**';
  };
  /**
   * Where that branch's worktree should be, rendered the same way as the
   * dev/design digest (ISSUE-1028) — not existence-checked the way
   * `branchCell` is, since crew finds a worktree by scanning for its branch
   * rather than by this constructed name; this is a sanity check for the
   * agent, not the lookup itself.
   */
  const worktreeCell = (t: DigestTicket) => {
    if (i.dirFor && i.dirFor(t) === null) return '—';
    return i.worktreeFor ? i.worktreeFor(t) : '';
  };
  const builtBy = (t: DigestTicket) => (t.needs_design === true ? 'design' : 'dev');
  const row = (t: DigestTicket) => {
    const n = newFromOthers(i, t.id);
    const dir = i.dirFor ? i.dirFor(t) : null;
    const repo = i.dirFor ? (dir ?? '**NO CHECKOUT**') : '';
    return `| ${displayKey(t)} | ${repo} | ${modeCell(t, i)} | ${t.status} | ${builtBy(t)} | ${who(t, i)} | ${filedBy(t, i)} | ${t.severity ?? '—'} | ${t.priority ?? '—'} | ${effCell(t)} | ${branchCell(t)} | ${worktreeCell(t)} | ${t.updated_at.slice(0, 16)}Z | ${lastComment(i, t.id)} | ${n > 0 ? `**${n} new**` : '—'} |`;
  };
  const waiting = i.tickets.filter((t) => (t.status === 'qa' || t.status === 'fixed') && i.blocked.has(t.id));
  const takeable = (status: string) => i.tickets.filter((t) => t.status === status && !i.blocked.has(t.id));
  const waitingTable = waiting.length === 0
    ? ''
    : `\n### Waiting on blockers — not yours to verify yet\n\nA \`fixed\` or \`qa\` ticket whose \`Blocked by\` names something not yet resolved\n(\`closed_deployed\`, \`closed_wont_fix\`, \`closed_duplicate\` or \`closed_obsolete\` (where the app maps it), or \`verified\` once merged or in another repository) is held out of\nverification: its change needs the blocker released first. It becomes yours on\nthe first poll after the last blocker resolves. No one needs to change the ticket.\n\n| ticket | status | blocked by |\n|---|---|---|\n${waiting.map((t) => `| ${displayKey(t)} | ${t.status} | ${blockers(t, i)} |`).join('\n')}\n`;
  return stream([
    '## Current queue — built for you by the poll\n',
    '\nAlready filtered to your lane: every ticket at `qa` ("Verification" —\nyours, unfinished) or `fixed` (nobody has checked it yet), from both\nbuilding lanes. Ticket bodies are deliberately omitted: fetch the full\nrecord and the comments of the one ticket you actually pick up. **Do not\nre-fetch the whole tracker.** This digest comes from the same API call the\npoll just made, moments ago.\n',
    '\n"new since last poll" counts comments from someone other than you since\nthe poll watermark — the same signal that woke this run.\n',
    '\n**`repo` is the checkout the ticket\'s work happens in** — an area spans\nseveral repositories, so the worktree you verify in sits beside THAT\ndirectory, not beside whichever one this session started in. A ticket\nmarked **NO CHECKOUT** is not yours: this ship has no clone of its\nrepository, and another ship may serve it.\n\n**`branch` is that repository\'s own branch for the ticket**, found there\nrather than derived. **`<name> (on origin only)`** means another ship built it\nand pushed it: it is testable — cut a worktree from the remote branch\n(`git worktree add <worktree> <name>`). **MISSING** means the branch is gone\nlocally AND on the remote, so there is nothing left to verify — say so on the ticket. A `—` means the branch\ncould not be looked for at all, because the repo has no checkout here.\n\n**`worktree` is where that branch should be checked out**, `<repo>/../<worktree>`\n— rendered the same way the dev/design digest computes it, so you land in\nthe same directory the building lane used.\n',
    '\n### Still in verification — yours, unfinished (take these first)\n',
    table(takeable('qa'), i, header, row),
    '\n### Awaiting verification, in pick order\n',
    table(takeable('fixed'), i, header, row),
    ...(waitingTable ? [waitingTable] : []),
  ]);
}
