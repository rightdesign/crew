/**
 * The tracker, as the crew uses it.
 *
 * Replaces every `curl` in the bash runner with @tablation/client, which
 * already carries the bearer auth, the query serialisation and the error
 * shape. What stays here is crew-shaped: which statuses are open, how a
 * blocker counts as resolved, and the two writes the runner is allowed to
 * make on its own behalf.
 */

import { hostname } from 'node:os';
import { TablationApiError, TablationClient } from '@tablation/client';
import type { Route, Ship } from './config.ts';
import { ConfigError, resolveApiKey, routeSlug } from './config.ts';
import { rememberTicketTags } from './ticket-tags.ts';
import { DEFAULT_CONTRACT, EVENT_LOG_MISSING, PERISCOPE_COLUMNS, closedStatuses, resolveContract, withReleasedToQaResolved, type Contract } from './contract.ts';
import type { EpicRow } from './epics.ts';
import type { MapRow } from './map-brief.ts';
import type { StyleGuideImageTable, StyleGuideRow, StyleGuideSource } from './style-guide.ts';
import type { ClaimAffinity } from './claim.ts';
import { linkTicketRefs, ticketRefCandidates } from './ticket-links.ts';
import { openShipAttention, type ShipAttentionItem } from './ship-attention.ts';
import { State } from './state.ts';
import { isArchivedProject, projectWorkModes, type WorkMode } from './work-mode.ts';
import { acquireOrCreateBoardLock, lockRowState, type CreatingLockResult, type BoardLockLog, type LockRowState } from './board-lock.ts';

export interface Ticket {
  id: string;
  issue_id: string;
  /**
   * The per-project ticket key (`TABL-123`), where the workspace has one
   * (ISSUE-969's Issue Tag) — `contract.columns.tag`'s value on this row.
   * Optional at the type level for the same reason `epicInProgress` is: a
   * workspace that predates the field, or has not adopted it, simply never
   * sets it, and every caller already treats "absent" as "no tag".
   */
  issue_tag?: string | null;
  /**
   * The tag's own prefix, as the workspace cases it (`CREW`, `TABL`) — sits
   * beside `issue_tag` on the same row rather than being re-derived by
   * splitting it, since a prefix could in principle contain its own dash.
   * Every use lowercases it (a branch/worktree name is lowercase by
   * convention here), so this is left in whatever case the tracker sends.
   */
  project_issue_prefix?: string | null;
  /** The `Projects` row — the area of development this ticket belongs to. */
  project_id?: string | null;
  /**
   * The `Repos` row — which repository this ticket's work happens in.
   *
   * An area spans several repositories, so this is what decides the checkout:
   * without it a release looks for a branch in whichever directory the
   * route happened to name, which is the wrong one for every repo but
   * the first.
   */
  repo_id?: string | null;
  title?: string | null;
  status: string;
  severity?: string | null;
  priority?: string | null;
  assignee_id?: string | null;
  needs_design?: boolean | null;
  /** Human-only gate: a person still owes scoping before this ticket may be picked up or resumed. Set by a lane, cleared only by the operator. */
  needs_planning?: boolean | null;
  /** Human-only gate: a person still owes a review before an in_progress ticket carrying it is anyone's unfinished work to resume. Set by a lane, cleared only by the operator. */
  needs_review?: boolean | null;
  blocked_by?: string[] | null;
  updated_at: string;
  /**
   * Whether this ticket's epic is already in progress (ISSUE-385) — computed
   * by `decideCycle` from `epicRows()`, not a column the API returns. Absent
   * on a workspace with no Epics table, which the ranker reads as "no epic".
   */
  epicInProgress?: boolean | null;
  /** Manual order within the effective-priority band (CREW-1552) — `contract.columns.position` normalised by `decideCycle`; null when unset. */
  position?: number | null;
  [k: string]: unknown;
}

/**
 * A ticket's own `{prefix, tag}` for branch/worktree naming (ISSUE-969) —
 * `{}` when the ticket carries no tag (an older ticket, or a workspace that
 * has not adopted the Issue Tag field), which `effectiveBranchTemplate`/
 * `effectiveWorktreePrefix` already read as "use the plain issue-{number}
 * convention", so callers need no separate fallback branch of their own.
 */
export function ticketBranchContext(t: Ticket): { tag?: string; prefix?: string } {
  const tag = t.issue_tag ?? undefined;
  if (!tag) return {};
  const prefix = t.project_issue_prefix ? t.project_issue_prefix.toLowerCase() : undefined;
  return { tag, prefix };
}

/**
 * What to print for a ticket when a human is reading it (ISSUE-969) — the
 * per-project `TABL-123`/`CREW-969` tag where the workspace has adopted one,
 * falling back to the plain `issue_id` (`ISSUE-123`) otherwise. Purely a
 * display convenience: never use this for a lookup or a match, both of
 * which stay keyed on `issue_id` (see `ContractColumns.tag`'s own doc for
 * why `key` and `tag` must not be conflated).
 */
export function displayKey(t: Pick<Ticket, 'issue_id' | 'issue_tag'>): string {
  return t.issue_tag ?? t.issue_id;
}

/**
 * Every name a commit might legitimately use for this ticket (ISSUE-969) —
 * its canonical `issue_id` plus its `issue_tag`, when it has one. A commit
 * or squash-merge subject can end up naming either: crew's own generated
 * subjects still say `issue_id`, but a human-authored branch/commit now
 * follows the tag convention, so anything that searches git history for a
 * ticket reference (`findKeyOnBase`, `detectClosure`, `stamp.ts`'s own
 * regex, `planMerge`'s never-built/already-merged check) needs to try both
 * or it will call landed work "never built" just because it shipped under
 * its tag instead of its key.
 */
export function referenceKeys(t: Ticket): string[] {
  return t.issue_tag && t.issue_tag !== t.issue_id ? [t.issue_id, t.issue_tag] : [t.issue_id];
}

/** A row of the Issues event log, as the live `/events` route returns it. */
export interface RunnerEvent {
  id?: string;
  /** The ticket (Issues record) the event belongs to. */
  record_id: string;
  event_type: string;
  message?: string | null;
  occurred_at?: string | null;
  created_at?: string | null;
  /** Structured extras the writer attached (`ship_id`, a hand-back's `base_sha`); absent on older rows. */
  metadata?: Record<string, unknown> | null;
}

/**
 * A row of the Issues event log that moved a ticket's status (CREW-3144), cut
 * down to what the "accepted by" resolution reads. `to` is the raw status
 * value (`metadata.to`), because `to_value` on the row is the choice's display
 * label ("Approved"), which varies by workspace.
 */
export interface StatusChange {
  record_id: string;
  to: string;
  occurred_at: string;
  /** `user`, `agent`, `workflow`, `system`: only `user` is a person's own decision. */
  actor_kind: string | null;
  /** The server-stamped identity (joins to `Crew.user_id`). */
  actor_id: string | null;
  /** The display name the log recorded for that identity. */
  actor_name: string | null;
  /** The Crew row the log resolved the actor to, when the table has an actor table. */
  actor_record_id: string | null;
  /** The API key the write was made with (`metadata.api_key_id`); absent or null for a signed-in person's write. */
  api_key_id?: string | null;
}

/** A question record as the tracker read it (CREW-4967). */
export interface QuestionRow { id: string; ticketId: string; text: string; answered: boolean; chosenLabel?: string; answeredBy?: string }

export interface Comment {
  id: string;
  ticket_id: string;
  body?: string | null;
  team_member_id?: string | null;
  /**
   * The identity the server stamped on the row (CREW-1304). A comment posted
   * from the app's own UI carries this and NOT `team_member_id` — only crew
   * seats set that column — so this is the one authorship signal a person's
   * reply reliably has. Joined to a Crew row through `Crew.user_id`.
   */
  created_by_id?: string | null;
  /** The `Ships` row the comment was posted from (CREW-1371); absent on older rows. */
  ship_id?: string | null;
  reporter_name?: string | null;
  /** Set by the server on a reply from a public intake form (CREW-1811); such a reply has no `team_member_id`. */
  is_public_reply?: boolean | null;
  /** The name a public reporter typed (CREW-1811). */
  author_name?: string | null;
  created_at: string;
}

export interface CrewRow {
  id: string;
  name?: string | null;
  email?: string | null;
  /** The `Ships` row this member runs on. */
  ship_id?: string | null;
  /** The linked Agents-table row (ISSUE-416's `agents.ts` `linkCrewSeats`), if synced. */
  agent_id?: string | null;
  /**
   * The workspace Users row this member signs in as (CREW-1304). Users row
   * ids are identity ids — the same value every record's `created_by_id`
   * carries — so this is how a UI-posted comment is traced back to a crew
   * member. Null for an agent seat (it posts with `team_member_id` set) and
   * for a person whose row was never linked.
   */
  user_id?: string | null;
  /** The person's GitHub username, read from `contract.crew.githubLogin` (CREW-4678); absent without the column. */
  github_login?: string | null;
  /** `working` or `idle`; absent on a workspace without the status columns. */
  status?: string | null;
  /** The seat's current ticket (a Tickets row id); cleared whenever the seat is idle (CREW-3689). */
  current_issue_id?: string | null;
}

/**
 * A row of the `Ships` table (ISSUE-380). The heartbeat fields
 * (`last_seen` onward) are optional at the type level because a workspace
 * may still be on the two-column Ships table `doctor` already tolerated
 * before this ticket — reading one that hasn't adopted them yet must not
 * throw.
 */
export interface ShipRow {
  id: string;
  name?: string | null;
  platform?: string | null;
  last_seen?: string | null;
  engaged?: boolean | null;
  engaged_since?: string | null;
  engaged_connection?: string | null;
  engaged_ticket_id?: string | null;
  host?: string | null;
  pid?: number | null;
  host_passengers?: boolean | null;
  ssh_public_key?: string | null;
  /** Hashed stable machine id (ISSUE-2249); the key's absence means the template has not taken the column. */
  machine_id?: string | null;
  tunnel_status?: string | null;
  /** The tunnel's public base URL (CREW-2803); the key's absence means the template has not taken the column. */
  relay_url?: string | null;
  /** Where this ship runs (EPIC-075); absent when the template has not taken the column. */
  kind?: string | null;
  /** The managed ship's instance class; absent when the template has not taken the column. */
  instance_class?: string | null;
  /**
   * This ship's open attention items (CREW-1373). The column is optional on
   * the board: a workspace that has not taken the template update returns
   * rows with no `attention` key at all, and that absence is the probe.
   */
  attention?: ShipAttentionItem[] | null;
}

/**
 * Kept as the DEFAULT workspace's sets, for callers that have no contract to
 * hand. Anything serving a real route must use that route's
 * contract instead — a ship follows each workspace's own rules.
 */
export const RESOLVED_STATUSES = new Set(DEFAULT_CONTRACT.statuses.resolved);

export type Filter = { columnName: string; operator: string; value?: unknown };
const encodeFilters = (f: Filter[]): string => JSON.stringify(f);

type Sort = { columnName: string; direction: 'asc' | 'desc' };
const encodeSort = (s: Sort[]): string => JSON.stringify(s);

/** The server caps a page at 1000; 500 keeps a response small. */
const LIST_PAGE_SIZE = 500;
/** A backstop on a runaway list (a million rows), after which the list is reported as cut off. */
const LIST_MAX_PAGES = 200;
const LIST_SORT = encodeSort([{ columnName: 'id', direction: 'asc' }]);
/** CREW-4016: a delta read starts this far before the last one, so a skewed clock or a write that landed late is read twice, not missed. */
const OPEN_SET_OVERLAP_MS = 60_000;
interface OpenSetEntry { rows: Map<string, Ticket>; watermark: string; fullAt: number }
const openSetCache = new Map<string, OpenSetEntry>();
/** Drops every cached open set (a test, between cases on one process). */
export const resetOpenSetCache = (): void => openSetCache.clear();
type RecordListParams = NonNullable<Parameters<TablationClient['records']['list']>[1]>;

/**
 * What the poll asks the tracker for (CREW-3453): the work modes, the Crew rows
 * that count as agents, and whether this ship crews a triage seat.
 */
export interface TicketScope {
  modes: Map<string, WorkMode>;
  agentAssignees: Set<string>;
  triageSeat?: string;
}

/** Statuses a lane acts on; every other open status is a ticket still awaiting acceptance. */
export function actionableStatuses(c: Contract): string[] {
  const s = c.statuses;
  const named = [s.approved, s.parked, s.building, s.handoff, s.verifying, s.verified, s.needsHuman, ...(s.reviewing ? [s.reviewing] : [])];
  return [...new Set(named.filter((x) => c.statuses.open.includes(x)))];
}

/**
 * The fixed, small set of requests that covers what a lane can act on, from
 * the work modes (CREW-3453):
 *
 * - automatic projects (project set and not a manual or hybrid id, so an
 *   unknown project stays automatic as `modeOf` has it): the actionable
 *   statuses; plus the pre-acceptance ones assigned to the triage seat when
 *   this ship has one;
 * - hybrid projects: the actionable statuses assigned to a Crew row linked to an
 *   agent, and parked and verified tickets whoever holds them (a person's
 *   reply resumes a parked one, ISSUE-4155; a release treats verified ones like
 *   an automatic one);
 * - manual projects and tickets with no project: never.
 *
 * The in-memory work-mode checks in select.ts remain the second line.
 */
export function scopedTicketQueries(c: Contract, scope: TicketScope): Filter[][] {
  const status = c.columns.status;
  const project = c.columns.slice;
  const assignee = c.columns.assignee;
  const manual = [...scope.modes].filter(([, m]) => m === 'manual').map(([id]) => id);
  const hybrid = [...scope.modes].filter(([, m]) => m === 'hybrid').map(([id]) => id);
  const actionable = actionableStatuses(c);
  const pre = c.statuses.open.filter((x) => !actionable.includes(x));
  const automatic: Filter[] = [{ columnName: project, operator: 'IS_NOT_NULL' }];
  if (manual.length + hybrid.length > 0) automatic.push({ columnName: project, operator: 'NOT_IN', value: [...manual, ...hybrid] });
  const out: Filter[][] = [[...automatic, { columnName: status, operator: 'IN', value: actionable }]];
  if (scope.triageSeat && pre.length > 0) {
    out.push([...automatic, { columnName: status, operator: 'IN', value: pre }, { columnName: assignee, operator: 'EQ', value: scope.triageSeat }]);
  }
  if (hybrid.length > 0) {
    if (scope.agentAssignees.size > 0) {
      out.push([
        { columnName: project, operator: 'IN', value: hybrid },
        { columnName: status, operator: 'IN', value: actionable },
        { columnName: assignee, operator: 'IN', value: [...scope.agentAssignees] },
      ]);
    }
    out.push([{ columnName: project, operator: 'IN', value: hybrid }, { columnName: status, operator: 'IN', value: [c.statuses.needsHuman, c.statuses.verified] }]);
  }
  return out;
}

/**
 * One tracker, for one route. A ship holds several of these — one per
 * project it is connected to — which is why nothing here is ship-global.
 */
/**
 * Which of the optional authorship columns (CREW-1371) this workspace's
 * tables carry, and this ship's own `Ships` row id. A column a table does not
 * have is simply not written: the install has not taken the Issues
 * template update yet, and `crew doctor` says so rather than a write failing.
 */
/**
 * Where a ticket's attachments live (CREW-1558). The Issues `attachments`
 * column is a REFERENCE whose field type names a target table — the
 * workspace's Media Library — and an attachment value is a record id in it.
 * Read once per process so the Environment section can name that table and
 * the record-then-file download recipe.
 */
export interface AttachmentsProbe {
  /**
   * The Media Library table the Issues `attachments` reference points at;
   * null when Issues has no such column, its type names no target, or the
   * field metadata could not be read.
   */
  mediaLibraryModelId: string | null;
}

export interface Authorship {
  /** Issues has the `contract.columns.author` column (`filed_by_id`). */
  issueAuthor: boolean;
  /** Issues has the `contract.columns.operator` column (`operator_id`, CREW-4232). */
  issueOperator: boolean;
  /**
   * The Crew row to write there: this machine's operator, only when the column
   * exists and that row is a person with a User. Null otherwise.
   */
  operatorId: string | null;
  /** Issues has the `contract.columns.ship` column (`ship_id`). */
  issueShip: boolean;
  /** Issues has the `contract.columns.heldBy` column (`held_by_ship_id`). */
  issueHeld: boolean;
  /** Comments has the `contract.comments.ship` column (`ship_id`). */
  commentShip: boolean;
  /** Comments has the `contract.comments.publicReply` column (`is_public_reply`, CREW-1811). */
  commentPublicReply: boolean;
  /** This ship's `Ships` row id; null when there is no row for this ship's name. */
  shipId: string | null;
}

/** A Periscopes row as the idle pass reads it (EPIC-077). */
export interface PeriscopeRow {
  id: string;
  issue_id: string;
  ship_id?: string | null;
  state?: string | null;
  worktree: string;
  branch?: string | null;
  url?: string | null;
  host?: string | null;
  isolated?: boolean | null;
  last_activity_at?: string | null;
  expires_at?: string | null;
}

/** Epic ids per `epicTickets` request (CREW-4304): 100 ids is about 4.5 KB of URL. */
export const EPIC_BATCH = 100;

export class Tracker {
  // NB: explicit fields, not TypeScript parameter properties — node's
  // --experimental-strip-types cannot transform those, and the test runner
  // uses it. The same rule applies everywhere in src/.
  readonly route: Route;
  /** This workspace's rules. A ship holds several, one per route. */
  readonly contract: Contract;
  private readonly client: TablationClient;
  private readonly models: { issues: string; comments: string; crew: string };
  private readonly userAgent: string;
  private readonly shipName: string | undefined;
  /**
   * The once-per-process authorship probe (CREW-1371), memoised as a promise
   * so concurrent first writes share one round of field-metadata reads.
   */
  private authorship?: Promise<Authorship>;
  private crewAssistedColumn?: Promise<boolean>;
  private ticketLinks?: { table: string; keyColumn: string; columns: string[] } | null;
  private attachments?: Promise<AttachmentsProbe>;
  private readonly stateDir: string | undefined;

  /**
   * `opts.apiKey` overrides the route's ship key (CREW-1603): a lane's own
   * writes pass its seat's agent key so the event log and rule context see an
   * agent, not the ship's human principal.
   */
  /** Told once per failed best-effort read (`events`); poll.ts points it at the pass's emitter. */
  onReadFailure?: (message: string) => void;

  constructor(
    route: Route,
    ship: Pick<Ship, 'userAgent'> & Partial<Pick<Ship, 'name' | 'stateDir'>>,
    opts: { apiKey?: string } = {},
  ) {
    this.route = route;
    if (!route.resolved) {
      throw new ConfigError(
        `route "${route.route}" has no resolved ids — run \`crew connect\` to discover them from the project`,
      );
    }
    this.models = route.resolved.models;
    // Released to QA (CREW-2290) is finished for a blocker whatever resolved list the workspace declared.
    this.contract = withReleasedToQaResolved(resolveContract(route.contract));
    this.userAgent = ship.userAgent;
    this.shipName = ship.name;
    this.stateDir = ship.stateDir;
    this.client = new TablationClient({
      baseUrl: `${route.baseUrl}/api`,
      apiKey: opts.apiKey ?? resolveApiKey(route),
      // Cloudflare 403s (error 1010) default agents on this host.
      headers: { 'User-Agent': ship.userAgent },
    } as ConstructorParameters<typeof TablationClient>[0]);
  }

  /**
   * Every non-terminal ticket for this route's area, paged to the end
   * (CREW-3453: one `limit: 500` request silently dropped everything past the
   * newest 500 once a bulk import filled the board with `new` tickets).
   *
   * The area filter is what keeps two routes on one tracker out of each
   * other's queue: a ship working `synthesis` and `tablation-js` from the same
   * Issues project must not have either seat pick up the other's tickets. A
   * route with no area sees everything, which is right for a tracker
   * nobody has sliced yet.
   *
   * With a `scope` (the poll's), only what a lane can act on is asked for; see
   * `TicketScope`. Without one, every open ticket comes back, which is what the
   * operator-facing views (`status`, `inbox`, `doctor`) want.
   */
  async openTickets(scope?: TicketScope): Promise<Ticket[]> {
    const c = this.contract;
    const base: Filter[] = [];
    const areaId = this.route.resolved?.areaId;
    if (areaId) base.push({ columnName: c.columns.slice, operator: 'EQ', value: areaId });
    const queries = scope && scope.modes.size > 0 ? scopedTicketQueries(c, scope) : [[{ columnName: c.columns.status, operator: 'IN', value: c.statuses.open } as Filter]];
    const seen = new Map<string, Ticket>();
    // CREW-4016: the poll runs every few seconds, and re-reading the whole open
    // set each time was 39 percent of production database time. Only a poll
    // (`scope`) keeps a cache; a one-shot command reads once and exits.
    const delta = scope ? await this.deltaOpenSet(base, queries) : undefined;
    if (delta) return delta;
    for (const q of queries) {
      for (const t of await this.listAll<Ticket>(this.models.issues, 'open tickets', encodeFilters([...base, ...q]))) seen.set(t.id, t);
    }
    if (scope && !this.truncated.has('open tickets')) {
      openSetCache.set(this.openSetKey(base, queries), { rows: new Map(seen), watermark: new Date(Date.now() - OPEN_SET_OVERLAP_MS).toISOString(), fullAt: Date.now() });
    }
    return [...seen.values()];
  }

  private openSetKey(base: Filter[], queries: Filter[][]): string {
    return `${this.route.baseUrl}|${this.models.issues}|${encodeFilters(base)}|${JSON.stringify(queries)}`;
  }

  /**
   * CREW-4016: the open set from the cache plus what changed since the last
   * read, or `undefined` when a full read is due (nothing cached, or the cache
   * is older than `Tracker.openSetReconcileMs`, which also repairs anything a
   * delta could miss: a clock skew past the overlap, a deleted row) or the
   * delta read failed.
   *
   * Two reads of rows with `updated_at` at or after the watermark: every row of
   * the area (to drop the ones that stopped matching), and the ones that match
   * each query. A row in the first and not the second left the open set.
   */
  private async deltaOpenSet(base: Filter[], queries: Filter[][]): Promise<Ticket[] | undefined> {
    const key = this.openSetKey(base, queries);
    const entry = openSetCache.get(key);
    if (!entry || Date.now() - entry.fullAt >= Tracker.openSetReconcileMs) return undefined;
    const since: Filter = { columnName: 'updated_at', operator: 'GTE', value: entry.watermark };
    try {
      const changed = await this.listAll<Ticket>(this.models.issues, 'changed tickets', encodeFilters([...base, since]));
      if (this.truncated.has('changed tickets')) { this.truncated.delete('changed tickets'); return undefined; }
      const matching = new Map<string, Ticket>();
      for (const q of queries) {
        for (const t of await this.listAll<Ticket>(this.models.issues, 'open tickets', encodeFilters([...base, ...q, since]))) matching.set(t.id, t);
      }
      for (const t of changed) entry.rows.delete(t.id);
      for (const [id, t] of matching) entry.rows.set(id, t);
      let newest = Date.parse(entry.watermark);
      for (const t of changed) newest = Math.max(newest, Date.parse(t.updated_at) || 0);
      entry.watermark = new Date(newest).toISOString();
      return [...entry.rows.values()].map((t) => ({ ...t }));
    } catch {
      openSetCache.delete(key);
      return undefined;
    }
  }

  /**
   * Every ticket of this route's area at `status`, which need not be an open
   * one (CREW-2290: the pipeline mode reads tickets released to QA, a status no
   * lane polls). `extra` narrows it, e.g. to a recent `released_at`.
   */
  async ticketsAtStatus(status: string, extra: Filter[] = []): Promise<Ticket[]> {
    const conds: Filter[] = [{ columnName: this.contract.columns.status, operator: 'EQ', value: status }, ...extra];
    const areaId = this.route.resolved?.areaId;
    if (areaId) conds.push({ columnName: this.contract.columns.slice, operator: 'EQ', value: areaId });
    return this.listAll<Ticket>(this.models.issues, `tickets at ${status}`, encodeFilters(conds));
  }

  /**
   * Whether the Issues status field offers `value`. `undefined` when the field
   * metadata cannot be read, which callers treat as "unknown", not "missing".
   */
  async statusOptionExists(value: string): Promise<boolean | undefined> {
    try {
      const model = await this.client.dataModels.get(this.models.issues);
      const field = model.fields.find((f) => f.columnName === this.contract.columns.status);
      const opts = (field as { fieldType?: { choiceOptions?: Array<{ value: string }> } } | undefined)?.fieldType?.choiceOptions;
      return Array.isArray(opts) ? opts.some((o) => o.value === value) : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * How many open tickets match `extra` (a `crew status` number or the sweep
   * summary's skipped-by-mode count), from the count endpoint rather than
   * downloaded rows. `undefined` when the count cannot be read.
   */
  async countOpenTickets(extra: Filter[]): Promise<number | undefined> {
    const c = this.contract;
    const conds: Filter[] = [{ columnName: c.columns.status, operator: 'IN', value: c.statuses.open }, ...extra];
    const areaId = this.route.resolved?.areaId;
    if (areaId) conds.push({ columnName: c.columns.slice, operator: 'EQ', value: areaId });
    try {
      const res = await this.eventsFetch('GET', `/records/count?filters=${encodeURIComponent(encodeFilters(conds))}`);
      if (!res.ok) return undefined;
      const body = (await res.json()) as { count?: unknown };
      return typeof body.count === 'number' ? body.count : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Lists the tracker has handed back full and this process had no way to
   * read past, by what they were (CREW-3453). A decision made from a cut-off
   * list is wrong without saying so, so every reader that can be cut off calls
   * `noteTruncated`, and the poll turns what is here into an attention item.
   */
  readonly truncated = new Map<string, number>();

  /** The page backstop `listAll` stops at; a variable only so a test can reach it without a hundred thousand rows. */
  static maxPages = LIST_MAX_PAGES;

  /** How long a poll trusts its cached open set before reading all of it again (CREW-4016). */
  static openSetReconcileMs = 60_000;

  /** Records that the list `what` hit `limit` rows and may be missing more. */
  noteTruncated(what: string, limit: number): void {
    this.truncated.set(what, limit);
  }

  /**
   * Every row of `model` matching `filters`, paged until a short page. Sorted by
   * `id` so the offset windows neither skip nor repeat a row while the table
   * changes under the read.
   */
  async listAll<T>(model: string, what: string, filters?: string): Promise<T[]> {
    const out: T[] = [];
    for (let page = 0; page < Tracker.maxPages; page++) {
      const rows = await this.client.records.list<T>(model, {
        ...(filters ? { filters } : {}), limit: LIST_PAGE_SIZE, offset: page * LIST_PAGE_SIZE, sort: LIST_SORT,
      } as RecordListParams);
      out.push(...rows);
      if (model === this.models.issues) this.rememberTags(rows as unknown as Ticket[]); // an Issues row is a Ticket; `T` cannot say so
      if (rows.length < LIST_PAGE_SIZE) return out;
    }
    this.noteTruncated(what, LIST_PAGE_SIZE * Tracker.maxPages);
    return out;
  }

  /**
   * Tickets at the hand-off status whose row changed at or after `since`,
   * other than `exceptId` (CREW-1759: a run's stray hand-offs).
   */
  async handedOffSince(since: string, exceptId: string): Promise<Ticket[]> {
    const c = this.contract;
    const rows = await this.listAll<Ticket>(
      this.models.issues, 'handed-off tickets',
      encodeFilters([{ columnName: c.columns.status, operator: 'EQ', value: c.statuses.handoff }]),
    );
    const from = Date.parse(since);
    return rows.filter((t) => t.id !== exceptId && Date.parse(t.updated_at) >= from);
  }

  /**
   * The tickets behind a set of ticket numbers — the cleanup sweeps' input
   * (CREW-1593).
   *
   * The sweeps used to fetch "every closed ticket, newest `updated_at` first,
   * capped at 500" and hope the tickets they cared about were in the page. They
   * were not once the board held more than 500 closed tickets, and a bulk
   * write gave 1457 of them one identical `updated_at`, so which ones made the
   * page was arbitrary and a deployed ticket's worktree/branch was silently
   * never swept. The caller now names the numbers it actually has a worktree
   * or remote branch for, so the request is bounded by those and not by how
   * many tickets are closed.
   *
   * Matched on `issue_id`, in the raw, unpadded and 3-digit-padded spellings a
   * number has been stored under. `onTruncated` is told when a page came back
   * full, since anything past it would be missing without a trace.
   */
  async ticketsByNumbers(nums: string[], onTruncated?: (limit: number) => void): Promise<Ticket[]> {
    const c = this.contract;
    const keys = new Set<string>();
    for (const raw of nums) {
      const unpadded = String(Number.parseInt(raw, 10));
      for (const n of [raw, unpadded, unpadded.padStart(3, '0')]) keys.add(`ISSUE-${n}`);
    }
    const all = [...keys];
    const out: Ticket[] = [];
    const limit = 500;
    // IN lists go in the URL, so keep each request's well under any length cap.
    for (let i = 0; i < all.length; i += 100) {
      const page = await this.client.records.list<Ticket>(this.models.issues, {
        filters: encodeFilters([{ columnName: c.columns.key, operator: 'IN', value: all.slice(i, i + 100) }]),
        limit,
      });
      if (page.length >= limit) onTruncated?.(limit);
      this.rememberTags(page);
      out.push(...page);
    }
    return out;
  }

  /** Every draft ticket: what `openTickets` leaves out and `crew worktree` also accepts (CREW-4374). */
  /**
   * CREW-4380: every ticket, in any status, whose `issue_id` or `issue_tag`
   * ends in this number, for `matchTicketArg` to choose from. The commands
   * that reach a closed ticket (`drop`, the periscope ones) cannot look in the
   * open set.
   */
  async ticketsNamed(num: string): Promise<Ticket[]> {
    const n = String(Number.parseInt(num, 10));
    const byKey = await this.ticketsByNumbers([num]);
    const tagged = {
      combinator: 'OR',
      conditions: [...new Set([n, n.padStart(3, '0')])].map((v) => ({ columnName: this.contract.columns.tag, operator: 'LIKE', value: `%-${v}` })),
    };
    let byTag: Ticket[] = [];
    try {
      byTag = await this.listAll<Ticket>(this.models.issues, 'tickets by tag', JSON.stringify(tagged));
    } catch (e) {
      // A board with no tag column refuses the filter. Any other failure is
      // thrown: matching on `issue_id` alone could pick an unrelated ticket.
      if (!(e instanceof TablationApiError && e.status === 400)) throw e;
    }
    return [...new Map([...byKey, ...byTag].map((t) => [t.id, t])).values()];
  }

  /**
   * CREW-4399: whether any ticket other than this one carries either of its
   * numbers (`issue_id`'s or `issue_tag`'s) in either column.
   */
  async numberShared(t: Ticket): Promise<boolean> {
    const nums = [t.issue_id, t.issue_tag].flatMap((v) => /(\d+)$/.exec(v ?? '')?.[1] ?? []);
    for (const n of new Set(nums)) {
      if ((await this.ticketsNamed(n)).some((r) => r.id !== t.id)) return true;
    }
    return false;
  }

  async draftTickets(): Promise<Ticket[]> {
    return this.ticketsByIn(this.contract.columns.status, [this.contract.statuses.draft]);
  }

  /**
   * Tickets by id, for blockers that have already closed and so are absent
   * from the open set. Bounded to the ids actually referenced.
   */
  async ticketsByIds(ids: string[]): Promise<Ticket[]> {
    return this.ticketsByIn('id', ids);
  }

  /** Tickets by `issue_id` (CREW-3323: resolving a run's key to its display tag). */
  async ticketsByKeys(keys: string[]): Promise<Ticket[]> {
    return this.ticketsByIn(this.contract.columns.key, keys);
  }

  /** IN lists go in the URL, so each request carries at most 100 values; every request is paged. */
  private async ticketsByIn(column: string, values: string[]): Promise<Ticket[]> {
    const out: Ticket[] = [];
    for (let i = 0; i < values.length; i += 100) {
      out.push(...await this.listAll<Ticket>(
        this.models.issues, 'tickets by lookup',
        encodeFilters([{ columnName: column, operator: 'IN', value: values.slice(i, i + 100) }]),
      ));
    }
    return out;
  }

  async ticket(id: string): Promise<Ticket> {
    const row = await this.client.records.get<Ticket>(this.models.issues, id);
    this.rememberTags([row]);
    return row;
  }

  /** Records tags locally for the readers that cannot ask the board (CREW-4504). */
  private rememberTags(rows: Ticket[]): void {
    if (this.stateDir) rememberTicketTags(this.stateDir, routeSlug(this.route.route), rows);
  }

  /**
   * Every comment on the given tickets, paged (CREW-3453). The poll feeds hold
   * answers, the new-comment signal and the digest from this, so a fixed window
   * of the newest rows would drop an older ticket's answer once the board's
   * comments outgrow it. IN lists carry at most 100 ids per request.
   */
  async commentsForTickets(ticketIds: string[]): Promise<Comment[]> {
    const out: Comment[] = [];
    for (let i = 0; i < ticketIds.length; i += 100) {
      out.push(...await this.listAll<Comment>(
        this.models.comments, 'comments',
        encodeFilters([{ columnName: this.contract.comments.parent, operator: 'IN', value: ticketIds.slice(i, i + 100) }]),
      ));
    }
    return out;
  }

  async comments(limit = 500): Promise<Comment[]> {
    return this.client.records.list<Comment>(this.models.comments, { limit });
  }

  /** One Crew row, or null when the tracker answers 404 (CREW-3449). Any other failure throws. */
  async crewRow(id: string): Promise<CrewRow | null> {
    try {
      return await this.client.records.get<CrewRow>(this.models.crew, id);
    } catch (e) {
      if (e instanceof TablationApiError && e.status === 404) return null;
      throw e;
    }
  }

  async crewRows(): Promise<CrewRow[]> {
    return this.listAll<CrewRow>(this.models.crew, 'Crew rows');
  }

  /** Whether the Crew table has the GitHub username column (CREW-4681); without it no feedback is read. */
  async crewHasGithubLogin(): Promise<boolean> {
    return (await this.columnNames(this.models.crew)).has(this.contract.crew.githubLogin);
  }

  /**
   * One row of the `Repos` table, for whatever it can tell the crew that
   * isn't in `.crew.yaml` — which `Projects` (area) row it belongs to, in
   * particular. `undefined` on a workspace with no Repos table, or if the
   * row is gone; neither is fatal to the caller.
   */
  async repoRow(id: string): Promise<{ id: string; project_id?: string | null } | undefined> {
    const model = this.route.resolved?.reposModelId;
    if (!model) return undefined;
    try {
      return await this.client.records.get<{ id: string; project_id?: string | null }>(model, id);
    } catch {
      return undefined;
    }
  }

  /**
   * One row of the `Projects` (area) table. `undefined` on a workspace
   * with no such table, or if the row is gone.
   */
  async projectRow(id: string): Promise<{ id: string; issue_prefix?: string | null } | undefined> {
    const model = this.route.resolved?.areaModelId;
    if (!model) return undefined;
    try {
      return await this.client.records.get<{ id: string; issue_prefix?: string | null }>(model, id);
    } catch {
      return undefined;
    }
  }

  /**
   * Every Projects (area) row's work mode (CREW-1445, CREW-1493). One extra
   * read per cycle. A workspace with no Projects table, no `work_mode` column
   * or an unreadable table yields the empty map, which the selection reads as
   * "no filtering"; a null value is `automatic`.
   */
  async projectWorkModes(): Promise<Map<string, WorkMode>> {
    const model = this.route.resolved?.areaModelId;
    if (!model) return new Map();
    try {
      const rows = await this.listAll<Record<string, unknown> & { id: string }>(model, 'Projects');
      return projectWorkModes(rows, this.contract);
    } catch {
      return new Map();
    }
  }

  /** Every `Projects` (area) row — what `crew repos add` offers when a new Repos row needs one. */
  async projectRows(): Promise<Array<{ id: string; name?: string; issue_prefix?: string | null }>> {
    const model = this.route.resolved?.areaModelId;
    if (!model) return [];
    return this.listAll<{ id: string; name?: string; issue_prefix?: string | null }>(model, 'Projects');
  }

  /** Create a `Projects` (area) row (CREW-3359). Throws when the workspace has no Projects table. */
  async createProjectRow(fields: Record<string, unknown>): Promise<{ id: string }> {
    const model = this.route.resolved?.areaModelId;
    if (!model) throw new Error('this workspace has no Projects table');
    return this.client.records.create<{ id: string }>(model, fields);
  }

  /** Whether the Projects table has the contract's work mode column; true when its columns cannot be read. */
  async projectHasWorkMode(): Promise<boolean> {
    const model = this.route.resolved?.areaModelId;
    if (!model) return false;
    const cols = await this.columnNames(model);
    return cols.size === 0 || cols.has(this.contract.columns.workMode);
  }

  /**
   * Every Projects row with its work mode, for `crew status` and `crew projects`.
   * An archived project (CREW-4262) reads as `manual` and is marked `archived`.
   */
  async projectRowsWithModes(): Promise<Array<{ id: string; name?: string; issue_prefix?: string | null; mode: WorkMode; archived?: true }>> {
    const rows = await this.projectRows();
    const modes = await this.projectWorkModes();
    return rows.map((r) => ({
      ...r,
      mode: modes.get(r.id) ?? 'automatic',
      ...(isArchivedProject(r as Record<string, unknown>, this.contract) ? { archived: true as const } : {}),
    }));
  }

  /** Whether a Projects row is archived (CREW-4262). False when the project or the table cannot be read. */
  async projectIsArchived(projectId: string): Promise<boolean> {
    const rows = await this.projectRowsWithModes().catch(() => []);
    return rows.some((r) => r.id === projectId && r.archived === true);
  }

  /** Create a `Repos` row. Throws when the workspace has no Repos table. */
  async createRepoRow(fields: Record<string, unknown>): Promise<{ id: string }> {
    const model = this.route.resolved?.reposModelId;
    if (!model) throw new Error('this workspace has no Repos table');
    return this.client.records.create<{ id: string }>(model, fields);
  }

  /** Every `Repos` row as `{ id, name }`, for finding one by name. */
  async repoRows(): Promise<Array<{ id: string; name?: string }>> {
    const model = this.route.resolved?.reposModelId;
    if (!model) return [];
    return this.listAll<{ id: string; name?: string }>(model, 'Repos');
  }

  /** Every `Repos` row with the columns the resolved file mirrors (CREW-2885). */
  async repoRowsForMap(): Promise<Array<{ id: string; name?: string | null; remote?: string | null; forge_host?: string | null }>> {
    const model = this.route.resolved?.reposModelId;
    if (!model) return [];
    return this.listAll<{ id: string; name?: string | null; remote?: string | null; forge_host?: string | null }>(model, 'Repos');
  }

  /**
   * The reads behind a style guide document (CREW-4263), or undefined when the
   * workspace lacks any of the four tables.
   */
  styleGuideSource(): StyleGuideSource | undefined {
    const r = this.route.resolved;
    const guides = r?.styleGuidesModelId;
    const tokensModel = r?.styleGuideTokensModelId;
    const entriesModel = r?.styleGuideEntriesModelId;
    const examplesModel = r?.styleGuideExamplesModelId;
    if (!r || !guides || !tokensModel || !entriesModel || !examplesModel) return undefined;
    const imageTables: Record<StyleGuideImageTable, string> = { styleGuides: guides, styleGuideExamples: examplesModel };
    const c = this.contract;
    const where = (model: string, what: string, filter: Filter) => this.listAll<StyleGuideRow>(model, what, encodeFilters([filter]));
    // An image cell holds record ids in the Media Library its own column references.
    const libraries = new Map<string, Promise<string>>();
    const libraryOf = (table: StyleGuideImageTable, column: string): Promise<string> => {
      const key = `${table}.${column}`;
      let found = libraries.get(key);
      if (!found) {
        found = this.client.dataModels.get(imageTables[table]).then(async (model) => {
          const fieldType = model.fields.find((f) => f.columnName === column)?.fieldType as { targetModelId?: string | null } | undefined;
          const target = fieldType?.targetModelId ?? (await this.attachmentsProbe()).mediaLibraryModelId;
          if (!target) throw new Error(`no Media Library behind ${key}`);
          return target;
        });
        libraries.set(key, found);
      }
      return found;
    };
    return {
      guide: async (id) => {
        try {
          return await this.client.records.get<StyleGuideRow>(guides, id);
        } catch (e) {
          if (e instanceof TablationApiError && e.status === 404) return null;
          throw e;
        }
      },
      tokens: (guideId) => where(tokensModel, 'style guide tokens', { columnName: c.styleGuideTokens.guide, operator: 'EQ', value: guideId }),
      entries: (guideId) => where(entriesModel, 'style guide entries', { columnName: c.styleGuideEntries.guide, operator: 'EQ', value: guideId }),
      examples: async (entryIds) => {
        const out: StyleGuideRow[] = [];
        // Chunked so the filter stays within a URL.
        for (let i = 0; i < entryIds.length; i += 50) {
          out.push(...await where(examplesModel, 'style guide examples', { columnName: c.styleGuideExamples.entry, operator: 'IN', value: entryIds.slice(i, i + 50) }));
        }
        return out;
      },
      image: async (table, column, recordId) => {
        const record = await this.client.records.get<{ id: string; storage_key?: string | null }>(await libraryOf(table, column), recordId);
        const key = record.storage_key;
        if (!key) throw new Error(`image ${recordId} has no stored file`);
        const url = `${this.route.baseUrl.replace(/\/+$/, '')}/api/workspaces/${r.workspaceId}/files/${key.split('/').map(encodeURIComponent).join('/')}`;
        const res = await fetch(url, { headers: { Authorization: `Bearer ${resolveApiKey(this.route)}`, 'User-Agent': this.userAgent }, signal: AbortSignal.timeout(60_000) });
        if (!res.ok) throw new Error(`image ${recordId}: HTTP ${res.status}`);
        return { name: key.slice(key.lastIndexOf('/') + 1), bytes: new Uint8Array(await res.arrayBuffer()) };
      },
    };
  }

  /** Delete a `Repos` row (`crew sample-ticket --remove`). */
  async deleteRepoRow(id: string): Promise<void> {
    const model = this.route.resolved?.reposModelId;
    if (!model) throw new Error('this workspace has no Repos table');
    await this.client.records.remove(model, id);
  }

  /** Every ticket filed against one `Repos` row, any status. */
  async ticketsForRepo(repoId: string): Promise<Ticket[]> {
    return this.listAll<Ticket>(
      this.models.issues, 'tickets of a repo',
      encodeFilters([{ columnName: this.contract.columns.repo, operator: 'EQ', value: repoId }]),
    );
  }

  /** The tickets filed against one `Repos` row whose status is none of `closed` (CREW-4266). */
  async unclosedTicketsForRepo(repoId: string, closed: string[]): Promise<Ticket[]> {
    return this.listAll<Ticket>(
      this.models.issues, 'unclosed tickets of a repo',
      encodeFilters([
        { columnName: this.contract.columns.repo, operator: 'EQ', value: repoId },
        { columnName: this.contract.columns.status, operator: 'NOT_IN', value: closed },
      ]),
    );
  }

  /**
   * The Ships rows of this workspace, if it has a Ships table.
   *
   * Optional by design: a workspace that has not adopted ships still works,
   * and the crew must not require a table it did not create.
   */
  async shipRows(): Promise<ShipRow[]> {
    const model = this.route.resolved?.shipsModelId;
    if (!model) return [];
    try {
      return await this.listAll<ShipRow>(model, 'Ships');
    } catch {
      return [];   // the table may be absent or unreadable; neither is fatal
    }
  }

  /** Renames a Ships row (CREW-2495). Throws on a refused write (a member key may not edit the table). */
  async renameShipRow(rowId: string, name: string): Promise<void> {
    const model = this.route.resolved?.shipsModelId;
    if (!model) throw new Error('this workspace has no Ships table');
    await this.client.records.update(model, rowId, { name });
  }

  /**
   * This ship's own row on the `Ships` table, matched by name — the same
   * exact-string match `doctor` has always used (see the callsign comment
   * on ISSUE-380: name is what an operator recognises on the board).
   * `undefined` when the workspace has no Ships table, no row named for
   * this ship, or more than one — ambiguous is not a row to write to.
   */
  private async myShipRow(shipName: string): Promise<ShipRow | undefined> {
    const rows = await this.shipRows();
    const mine = rows.filter((r) => (r.name ?? '').trim() === shipName.trim());
    return mine.length === 1 ? mine[0] : undefined;
  }

  /**
   * The `attention` field of a Ships-row patch (CREW-1373): this ship's open
   * items, so every heartbeat carries the current set and a cleared item
   * disappears from the board on the next one. Empty when there is nothing
   * to write: no state directory to read, or a Ships table without the
   * column (probed by the key's absence from the row, the way `owner_id` is
   * skipped on an install that has not taken the template update).
   */
  private attentionPatch(row: ShipRow): { attention: ShipAttentionItem[] | null } | Record<string, never> {
    if (!this.stateDir || !('attention' in row)) return {};
    const items = openShipAttention(new State(this.stateDir));
    return { attention: items.length ? items : null };
  }

  /**
   * Writes this ship's attention items on their own, without touching
   * `last_seen` — for the daemon, which raises one between heartbeats and
   * should not wait for the next engaged/idle beat to show it. Skips the
   * write when the row already holds the same set.
   */
  async publishShipAttention(shipName: string): Promise<void> {
    const row = await this.myShipRow(shipName);
    if (!row) return;
    const patch = this.attentionPatch(row);
    if (!('attention' in patch)) return;
    if (JSON.stringify(patch.attention) === JSON.stringify(row.attention ?? null)) return;
    await this.client.records.update(this.route.resolved!.shipsModelId!, row.id, patch);
  }

  /**
   * Ship-level heartbeat (ISSUE-380): "is this ship online" — independent
   * of any one seat's Working/Idle status (`setCrewStatus`), which only
   * exists for the duration of an actual agent run. This one fires once
   * per `crew run`/`poll` cycle **regardless of outcome**, including a
   * cycle that finds nothing to do, so a ship that stops firing (powered
   * off, asleep, closed for the weekend) simply stops updating `last_seen`
   * — silence then means exactly one thing, rather than being ambiguous
   * with "idle".
   *
   * Does not touch the `engaged*` columns — those are set only by
   * `beatEngaged`/`beatIdle`, paired around the part of the cycle that
   * actually spawns an agent, so a plain heartbeat mid-engagement can't
   * blow away `engaged_since`.
   *
   * A no-op, like `shipRows()`, on a workspace with no Ships table or no
   * row for this ship's name.
   */
  async beatShip(shipName: string): Promise<void> {
    const row = await this.myShipRow(shipName);
    if (!row) return;
    await this.client.records.update(this.route.resolved!.shipsModelId!, row.id, {
      last_seen: new Date().toISOString(),
      host: hostname(),
      pid: process.pid,
      ...this.attentionPatch(row),
    });
  }

  /**
   * Marks this ship's row engaged, naming what it's working and since when
   * (ISSUE-380's "an engaged ship names what it is working and since
   * when"). Call once, right before `spawnAgent`, paired with
   * `beatIdle` in a `finally` — the same shape as `setCrewStatus`'s
   * working/idle pair, one level up (ship, not seat).
   */
  async beatEngaged(shipName: string, connectionName: string, ticketRecordId: string | null, since?: string): Promise<void> {
    const row = await this.myShipRow(shipName);
    if (!row) return;
    await this.client.records.update(this.route.resolved!.shipsModelId!, row.id, {
      last_seen: new Date().toISOString(),
      host: hostname(),
      pid: process.pid,
      engaged: true,
      engaged_since: since ?? new Date().toISOString(),
      engaged_connection: connectionName,
      engaged_ticket_id: ticketRecordId,
      ...this.attentionPatch(row),
    });
  }

  /**
   * Writes this ship's own tunnel state for Host Passengers (ISSUE-553):
   * `tunnel_status` (disconnected/connecting/connected), as
   * the tunnel client (`tunnel.ts`) brings a workspace's container's tunnel
   * up or down. A no-op, like every other `myShipRow`-backed write here, on
   * a workspace with no Ships table or no row for this ship's name — the
   * tunnel client itself still runs the tunnel either way, it just has
   * nowhere on the board to report the state.
   */
  async updateTunnelState(
    shipName: string, patch: { tunnel_status: string },
  ): Promise<void> {
    const row = await this.myShipRow(shipName);
    if (!row) return;
    await this.client.records.update(this.route.resolved!.shipsModelId!, row.id, patch);
  }

  /**
   * Writes (or, with `null`, clears) this ship's `relay_url` (CREW-2803). A
   * no-op when there is no row for this ship or the Ships table has not taken
   * the column (probed by the key's absence from the row), so the tunnel
   * still runs on an install that predates it.
   */
  async updateRelayUrl(shipName: string, url: string | null): Promise<void> {
    const row = await this.myShipRow(shipName);
    if (!row || !('relay_url' in row)) return;
    if ((row.relay_url ?? null) === url) return;
    await this.client.records.update(this.route.resolved!.shipsModelId!, row.id, { relay_url: url });
  }

  /**
   * `crew deprovision` (CREW-2882): this ship stops advertising anything. Clears
   * `engaged*`, `tunnel_status` and `relay_url` on its row; a column the Ships
   * table has not taken is skipped. Returns false when there is no row.
   */
  async clearForRelease(shipName: string): Promise<boolean> {
    const row = await this.myShipRow(shipName);
    if (!row) return false;
    const patch: Record<string, unknown> = {
      engaged: false, engaged_since: null, engaged_connection: null, engaged_ticket_id: null, tunnel_status: 'disconnected',
    };
    if ('relay_url' in row) patch.relay_url = null;
    await this.client.records.update(this.route.resolved!.shipsModelId!, row.id, patch);
    return true;
  }

  /**
   * `crew deprovision` on a retired `managed_instance` ship (CREW-3041): a replacement
   * gets a new member id and name, so the ship's Crew seats and then its Ships row are
   * trashed (recoverable; the event log and Agent Log keep the history) instead of
   * lingering in every list and assignment picker. Any other kind, and a Ships table
   * with no `kind` column, only clears the live fields as `clearForRelease` does, because an
   * operator may re-connect under the same name. Returns what was done, for the summary.
   */
  async retireShip(shipName: string): Promise<{ found: boolean; removed: boolean; seats: number }> {
    const row = await this.myShipRow(shipName);
    if (!row) return { found: false, removed: false, seats: 0 };
    if (row.kind !== 'managed_instance') {
      await this.clearForRelease(shipName);
      return { found: true, removed: false, seats: 0 };
    }
    // Seats first, then the ship they point at, so a failure part-way never leaves seats pointing at a missing row.
    const seats = (await this.crewRows()).filter((c) => c.ship_id === row.id);
    for (const seat of seats) await this.client.records.remove(this.models.crew, seat.id);
    await this.client.records.remove(this.route.resolved!.shipsModelId!, row.id);
    return { found: true, removed: true, seats: seats.length };
  }

  /** The other half of `beatEngaged` — clears engagement back to idle. */
  async beatIdle(shipName: string): Promise<void> {
    const row = await this.myShipRow(shipName);
    if (!row) return;
    await this.client.records.update(this.route.resolved!.shipsModelId!, row.id, {
      last_seen: new Date().toISOString(),
      host: hostname(),
      pid: process.pid,
      engaged: false,
      engaged_since: null,
      engaged_connection: null,
      engaged_ticket_id: null,
      ...this.attentionPatch(row),
    });
  }

  /**
   * The Epics rows of this workspace, if it has an Epics table (ISSUE-384).
   *
   * Optional by design, the same way `shipRows()` is: a workspace that has
   * not adopted epics still works, and the crew must not require a table it
   * did not create.
   */
  async epicRows(): Promise<EpicRow[]> {
    const model = this.route.resolved?.epicsModelId;
    if (!model) return [];
    try {
      return await this.listAll<EpicRow>(model, 'Epics');
    } catch {
      return [];   // the table may be absent or unreadable; neither is fatal
    }
  }

  /** One Epics row like `epicRow`, but a refusal or failed read **throws**, so the pattern brief can tell it from "no row" (CREW-4855). */
  async epicRowStrict(id: string): Promise<EpicRow | undefined> {
    const model = this.route.resolved?.epicsModelId;
    if (!model) return undefined;
    return this.client.records.get<EpicRow>(model, id);
  }

  /** One Epics row, or `undefined` when the workspace has no Epics table or the row is gone (CREW-3444). */
  async epicRow(id: string): Promise<EpicRow | undefined> {
    const model = this.route.resolved?.epicsModelId;
    if (!model) return undefined;
    try {
      return await this.client.records.get<EpicRow>(model, id);
    } catch {
      return undefined;
    }
  }

  /**
   * Every Maps row of one epic, whatever its status (CREW-3444). **Throws**,
   * unlike `epicRows()`: a brief must tell "this seat may not read Maps" from
   * "the epic has none", and swallowing the 403 would turn the first into
   * the second. Callers classify the error.
   */
  async mapRows(epicId: string): Promise<MapRow[]> {
    const model = this.route.resolved?.mapsModelId;
    if (!model) return [];
    return this.client.records.list<MapRow>(model, {
      filters: encodeFilters([{ columnName: this.contract.maps.epicColumn, operator: 'EQ', value: epicId }]),
      limit: 100,
    });
  }

  /** One Maps row in full, for the document's text. Throws like `mapRows`. */
  async mapRow(id: string): Promise<MapRow> {
    const model = this.route.resolved?.mapsModelId;
    if (!model) throw new ConfigError(`route "${this.route.route}" has no Maps table`);
    return this.client.records.get<MapRow>(model, id);
  }

  /**
   * The tickets of these epics that are closed (`closed: true`) or not
   * (`closed: false`), for the epic sync (CREW-1255).
   *
   * **Not area-filtered, unlike `openTickets()`**: an epic spans areas, so
   * whether it is finished can only be judged across all of them. Also not
   * limited to `statuses.open` — a status this contract has never heard of
   * (a pre-triage `draft`, say) is still a ticket that is not closed.
   *
   * Paged, because an epic's history is unbounded and a truncated page
   * would silently read as "nothing else outstanding".
   */
  async epicTickets(epicIds: string[], o: { closed: boolean }): Promise<Ticket[]> {
    if (epicIds.length === 0) return [];
    const c = this.contract;
    const statuses = closedStatuses(c);
    if (!statuses.length) return [];
    const pageSize = 500;
    const out: Ticket[] = [];
    // CREW-4304: the ids ride on the request URL (about 45 characters each),
    // and the web server in front of the API refuses one past ~8 KB, which a
    // workspace of 173 epics reached. A fixed batch keeps every request
    // bounded however many epics there are.
    for (let i = 0; i < epicIds.length; i += EPIC_BATCH) {
      const filters = encodeFilters([
        { columnName: c.columns.epic, operator: 'IN', value: epicIds.slice(i, i + EPIC_BATCH) },
        { columnName: c.columns.status, operator: o.closed ? 'IN' : 'NOT_IN', value: statuses },
      ]);
      for (let page = 0; page < 20; page++) {
        const rows = await this.client.records.list<Ticket>(this.models.issues, {
          filters, limit: pageSize, offset: page * pageSize,
        });
        this.rememberTags(rows);
        out.push(...rows);
        if (rows.length < pageSize) break;
      }
    }
    return out;
  }

  /** Conditional on `expectedUpdatedAt`, exactly as `updateTicket` is. */
  async updateEpic(id: string, patch: Record<string, unknown>, expectedUpdatedAt?: string): Promise<unknown> {
    const model = this.route.resolved?.epicsModelId;
    if (!model) throw new ConfigError(`route "${this.route.route}" has no Epics table`);
    return this.client.records.update(model, id, patch, expectedUpdatedAt);
  }

  /**
   * `expectedUpdatedAt` makes this a conditional write (ISSUE-395, the same
   * `RecordsResource.update` primitive board-lock.ts uses): pass the
   * `updated_at` this caller last read, and the write throws
   * `StaleWriteError` instead of applying if the row has moved since —
   * exactly what claim.ts needs to let a contended ticket claim fail loudly
   * rather than silently overwrite a winning ship's write.
   */
  async updateTicket(id: string, patch: Record<string, unknown>, expectedUpdatedAt?: string): Promise<Ticket> {
    return this.client.records.update<Ticket>(this.models.issues, id, patch, expectedUpdatedAt);
  }

  /**
   * Claim a board-visible lock for `scope` (ISSUE-394) — see board-lock.ts
   * for the CAS mechanics. Resolves to `{ ok: true }` immediately, with a
   * no-op release, only when this workspace has no Locks table at all. A
   * Locks table with no row for `scope` gets one created here (CREW-4026); a refused create is
   * `{ ok: false, reason: 'create_refused' }`.
   */
  acquireBoardLock(scope: string, holderLabel: string, ttlMs: number, log?: BoardLockLog, renewEveryMs?: number): Promise<CreatingLockResult> {
    return acquireOrCreateBoardLock(this.client.records, this.route.resolved?.locksModelId, scope, holderLabel, ttlMs, log, renewEveryMs);
  }

  /** The Locks row for `scope` — present? held by whom? Undefined when this workspace has no Locks table. */
  async lockState(scope: string): Promise<LockRowState | undefined> {
    const model = this.route.resolved?.locksModelId;
    return model ? lockRowState(this.client.records, model, scope) : undefined;
  }

  /**
   * Reports one crew member's live status (ISSUE-325) — "Working" for the
   * duration of an agent run, "Idle" once it ends.
   *
   * `ticketRecordId` is the ticket's own row id (`Ticket.id`), not its
   * `issue_id` label — the field it fills is a Reference, not text.
   * An idle seat has no current issue (CREW-3689): the idle write clears
   * the column in the same patch, so a stale pointer never reads as a stuck
   * seat. The last ticket a seat worked stays in the agent log. A working
   * write with no id leaves the column alone.
   */
  async setCrewStatus(
    memberId: string,
    status: 'working' | 'idle',
    ticketRecordId?: string | null,
  ): Promise<void> {
    const patch: Record<string, unknown> = { status, status_updated_at: new Date().toISOString() };
    if (status === 'idle') patch.current_issue_id = null;
    else if (ticketRecordId !== undefined) patch.current_issue_id = ticketRecordId;
    await this.client.records.update(this.models.crew, memberId, patch);
  }

  /**
   * One entry in the runner's audit trail, written to the Issues table's
   * event log (CREW-1574) rather than to Comments, so it can never be mistaken
   * for something a seat or person said. `type` is a short snake_case name
   * (`pushed`, `claimed`, `bounced`, …); `body` is the human message and keeps
   * whatever wording the caller already used. Attributed to the seat's Crew
   * row, with the posting ship in `metadata`. Ticket numbers in the message's
   * prose are written as wiki-links (`linkedMessage`).
   */
  async postEvent(
    ticketId: string, body: string, memberId: string, type = 'note', extra?: Record<string, unknown>,
  ): Promise<void> {
    const auth = await this.authorshipProbe();
    const message = await this.linkedMessage(body);
    const res = await this.eventsFetch('POST', `/records/${ticketId}/events`, {
      type, message, actorRecordId: memberId,
      ...(auth.shipId || extra ? { metadata: { ...(auth.shipId ? { ship_id: auth.shipId } : {}), ...extra } } : {}),
    });
    if (res.status === 404) throw new ConfigError(EVENT_LOG_MISSING);
    if (!res.ok) throw new Error(`posting a ${type} event failed: HTTP ${res.status}${await refusalReason(res)}`);
  }

  /**
   * `body` with each ticket number that names a real ticket written as
   * `[[<table>:<key>]]` (CREW-4296), the key being whatever field the Issues
   * table has set as its key. A table with no key field, and a lookup that
   * fails, leave the text as it was: the note matters more than its links.
   */
  private async linkedMessage(body: string): Promise<string> {
    const written = ticketRefCandidates(body);
    if (written.length === 0) return body;
    try {
      if (this.ticketLinks === undefined) {
        // `keyColumnName` is on the wire; the client's `DataModel` need not declare it.
        const model: { tableName?: string; keyColumnName?: string | null; fields: Array<{ columnName: string }> } =
          await this.client.dataModels.get(this.models.issues);
        const columns = [this.contract.columns.tag, this.contract.columns.key]
          .filter((c) => model.fields.some((f) => f.columnName === c));
        this.ticketLinks = model.tableName && model.keyColumnName
          ? { table: model.tableName, keyColumn: model.keyColumnName, columns } : null;
      }
      if (!this.ticketLinks) return body;
      const { table, keyColumn, columns } = this.ticketLinks;
      const keys = new Map<string, string>();
      for (const column of columns) {
        const wanted = written.filter((w) => !keys.has(w));
        for (const row of await this.ticketsByIn(column, wanted)) {
          const cells: Record<string, unknown> = { ...row };
          const name = cells[column];
          const key = cells[keyColumn];
          if (typeof name === 'string' && typeof key === 'string') keys.set(name, key);
        }
      }
      return linkTicketRefs(body, table, keys);
    } catch {
      return body;
    }
  }

  /**
   * The questions part's tables when this route's app maps it (interface 1.1,
   * CREW-3588), else null: an app at 1.0, an undeclared app, or a mapping that
   * leaves a table out. Nothing is written for a null.
   */
  questionsPart(): { questionsModelId: string; answersModelId: string } | null {
    const r = this.route.resolved;
    return r?.questionsModelId && r.answersModelId ? { questionsModelId: r.questionsModelId, answersModelId: r.answersModelId } : null;
  }

  /** The seat's own open questions on a ticket (its askedBy, never a person's). */
  async listOpenQuestions(part: { questionsModelId: string }, ticketId: string, askedBy: string): Promise<{ id: string }[]> {
    const q = this.contract.questions;
    return this.client.records.list<{ id: string }>(part.questionsModelId, {
      filters: encodeFilters([
        { columnName: q.parent, operator: 'EQ', value: ticketId },
        { columnName: q.status, operator: 'EQ', value: this.contract.questionStatuses.open },
        { columnName: q.askedBy, operator: 'EQ', value: askedBy },
      ]),
      limit: 100,
    });
  }

  /**
   * Every non-withdrawn question asked as `askedBy` (CREW-4967), with the
   * chosen answer's label read back so the choice is the same on every ship.
   * The overlap rule reads these (`overlap-run.ts`); this only gathers.
   */
  async listQuestionRows(part: { questionsModelId: string; answersModelId: string }, askedBy: string): Promise<QuestionRow[]> {
    const q = this.contract.questions;
    const st = this.contract.questionStatuses;
    const rows = await this.client.records.list<Record<string, unknown>>(part.questionsModelId, {
      filters: encodeFilters([{ columnName: q.askedBy, operator: 'EQ', value: askedBy }]),
      limit: 500,
    });
    const idOf = (v: unknown): string => (typeof v === 'string' ? v : v && typeof v === 'object' ? String((v as { id?: unknown }).id ?? '') : '');
    const out: QuestionRow[] = [];
    const labels = new Map<string, string>();
    for (const r of rows) {
      const status = String(r[q.status] ?? '');
      if (![st.open, st.answered].includes(status)) continue;
      const row: QuestionRow = { id: String(r.id), ticketId: idOf(r[q.parent]), text: String(r[q.text] ?? ''), answered: status === st.answered };
      if (row.answered) {
        const chosen = q.chosenAnswer ? idOf(r[q.chosenAnswer]) : '';
        if (chosen && !labels.has(chosen)) {
          try { labels.set(chosen, String((await this.client.records.get<Record<string, unknown>>(part.answersModelId, chosen))[this.contract.answers.label] ?? '')); } catch { labels.set(chosen, ''); }
        }
        if (chosen) row.chosenLabel = labels.get(chosen) ?? '';
        const by = q.answeredBy ? idOf(r[q.answeredBy]) : '';
        if (by) row.answeredBy = by;
      }
      out.push(row);
    }
    return out;
  }

  async updateRecord(modelId: string, id: string, fields: Record<string, unknown>): Promise<void> {
    await this.client.records.update(modelId, id, fields);
  }

  async createRecord(modelId: string, fields: Record<string, unknown>): Promise<{ id: string }> {
    return this.client.records.create<{ id: string }>(modelId, fields);
  }

  /** A ticket comment under a seat's identity (CREW-2363: the replayed hand-off comment). */
  async postComment(ticketId: string, body: string, memberId: string): Promise<void> {
    const auth = await this.authorshipProbe();
    await this.client.records.create(this.models.comments, {
      [this.contract.comments.parent]: ticketId, [this.contract.comments.author]: memberId, [this.contract.comments.body]: body,
      ...(auth.commentShip && auth.shipId ? { [this.contract.comments.ship]: auth.shipId } : {}),
    });
  }

  /**
   * Whether the Issues table has an event log: `GET /data-models/<issues>/events`
   * answers 200 when it does and 404 when the setting is off. Crew requires it
   * (CREW-1574); `connect` and doctor report `false` by name.
   */
  async hasEventLog(): Promise<boolean> {
    const res = await this.eventsFetch('GET', '/events?limit=1');
    if (res.status === 404) return false;
    if (!res.ok) throw new Error(`reading the event log failed: HTTP ${res.status}`);
    return true;
  }

  /**
   * Events of `type` across the Issues table, newest first. The runner's own
   * dedupe/escalation markers (`stalled`, `gate_red`, `conflict_handed_back`,
   * `stranded_flagged`) live here now, so the readers that used to scan
   * Comments for them read this instead. A tracker without the log answers 404
   * and reads as no events: the writes fail by name (`postEvent`), and a
   * poll must not die on a read.
   */
  async events(type: string, limit = 500): Promise<RunnerEvent[]> {
    const filters = encodeURIComponent(JSON.stringify([{ columnName: 'event_type', operator: 'EQ', value: type }]));
    let rows: RunnerEvent[];
    try {
      const res = await this.eventsFetch('GET', `/events?limit=${limit}&filters=${filters}`);
      if (res.status === 404) return [];
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      rows = (await res.json()) as RunnerEvent[];
    } catch (err) {
      // CREW-1774: a transient 5xx, an HTML error page or a dropped connection
      // degrades this pass (the sweep or direction that wanted these events
      // skips a cycle); it must not reject the poll and end the daemon.
      this.onReadFailure?.(`reading ${type} events failed: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
    return rows.filter((e) => e.event_type === type)
      .sort((a, b) => Date.parse(b.occurred_at ?? b.created_at ?? '') - Date.parse(a.occurred_at ?? a.created_at ?? ''));
  }

  /**
   * Every status change in the log, newest first (CREW-3144): who moved which
   * ticket to which status. One table-wide read per poll rather than one per
   * ticket; a change older than the window reads as unknown. Degrades like
   * `events()`: a missing log, a 5xx or a non-JSON reply is an empty list.
   */
  async statusChanges(limit = 1000): Promise<StatusChange[]> {
    const filters = encodeURIComponent(JSON.stringify([
      { columnName: 'event_type', operator: 'EQ', value: 'field_changed' },
      { columnName: 'field', operator: 'EQ', value: this.contract.columns.status },
    ]));
    let rows: Array<Record<string, unknown>>;
    try {
      const res = await this.eventsFetch('GET', `/events?limit=${limit}&filters=${filters}`);
      if (res.status === 404) return [];
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      rows = (await res.json()) as Array<Record<string, unknown>>;
      if (!Array.isArray(rows)) throw new Error('not a list');
    } catch (err) {
      this.onReadFailure?.(`reading status changes failed: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
    const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
    const out: StatusChange[] = [];
    for (const r of rows) {
      if (r.event_type !== 'field_changed' || r.field !== this.contract.columns.status) continue;
      const meta = (r.metadata && typeof r.metadata === 'object' ? r.metadata : {}) as Record<string, unknown>;
      const to = str(meta.to) ?? str(r.to_value);
      const at = str(r.occurred_at) ?? str(r.created_at);
      const record = str(r.record_id);
      if (!to || !at || !record) continue;
      out.push({
        record_id: record, to, occurred_at: at, actor_kind: str(r.actor_kind), actor_id: str(r.actor_id),
        actor_name: str(r.actor_name), actor_record_id: str(r.actor_record_id), api_key_id: str(meta.api_key_id),
      });
    }
    return out.sort((a, b) => Date.parse(b.occurred_at) - Date.parse(a.occurred_at));
  }

  /**
   * Whether the event log tracks the status column (CREW-3144). Without it the
   * acceptor of a ticket is unknowable. `null` when the answer cannot be read
   * (no log, the table unreachable, a table that does not say): not a finding.
   */
  async eventLogTracksStatus(): Promise<boolean | null> {
    try {
      const res = await fetch(`${this.route.baseUrl}/api/data-models/${this.models.issues}`, {
        headers: { Authorization: `Bearer ${resolveApiKey(this.route)}`, 'User-Agent': this.userAgent },
      });
      if (!res.ok) return null;
      const model = (await res.json()) as { eventLogEnabled?: boolean; eventLogConfig?: { trackedFields?: unknown } | null };
      if (model.eventLogEnabled !== true) return null;
      const tracked = model.eventLogConfig?.trackedFields;
      return Array.isArray(tracked) ? tracked.includes(this.contract.columns.status) : null;
    } catch {
      return null;
    }
  }

  /** The newest event of `type` on a ticket, or undefined — e.g. the `pushed` tip QA verifies against. */
  async latestEvent(ticketId: string, type: string): Promise<RunnerEvent | undefined> {
    return (await this.events(type)).find((e) => e.record_id === ticketId);
  }

  /**
   * One ticket's `types` events, read from the record's own log so an old
   * ticket is not lost past the table-wide window `events()` reads. Unlike
   * `events()` a failed read THROWS: the caller decides ownership on it
   * (CREW-5005). No event log reads as none.
   */
  async ticketEvents(ticketId: string, types: string[]): Promise<RunnerEvent[]> {
    const filters = encodeURIComponent(JSON.stringify([{ columnName: 'event_type', operator: 'IN', value: types }]));
    const res = await this.eventsFetch('GET', `/records/${ticketId}/events?limit=500&filters=${filters}`);
    if (res.status === 404) return [];
    if (!res.ok) throw new Error(`reading a ticket's events failed: HTTP ${res.status}`);
    return ((await res.json()) as RunnerEvent[]).filter((e) => types.includes(e.event_type ?? ''));
  }

  /** The event-log routes hang off the Issues data model; @tablation/client has no resource for them yet. */
  private eventsFetch(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Response> {
    return fetch(`${this.route.baseUrl}/api/data-models/${this.models.issues}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${resolveApiKey(this.route)}`,
        'User-Agent': this.userAgent,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  /**
   * Ship affinity for a claim (CREW-1386): stamp this ship's Ships row on the
   * ticket in the claim's own write, in the `held_by_ship_id` column (not
   * `ship_id`, which means "filed from"). `undefined` — claim exactly as
   * before — when the Issues table has no hold column or this ship has no row.
   */
  async claimAffinity(): Promise<ClaimAffinity | undefined> {
    const auth = await this.authorshipProbe();
    if (!auth.issueHeld || !auth.shipId) return undefined;
    return {
      column: this.contract.columns.heldBy,
      shipId: auth.shipId,
    };
  }

  /** Whether Issues carries the optional `crew_assisted` column (CREW-3258). */
  async hasCrewAssistedColumn(): Promise<boolean> {
    this.crewAssistedColumn ??= this.columnNames(this.models.issues).then((f) => f.has(this.contract.columns.crewAssisted));
    return this.crewAssistedColumn;
  }

  /**
   * Which of the optional review columns (`verified_sha`, `pr_ref`) the Issues
   * table carries. A table without them has not adopted the review hand-off:
   * the crew then pushes and moves the ticket without recording either.
   */
  async reviewColumns(): Promise<{ verifiedSha: boolean; prRef: boolean; prUrl: boolean }> {
    const fields = await this.columnNames(this.models.issues);
    return {
      verifiedSha: fields.has(this.contract.columns.verifiedSha),
      prRef: fields.has(this.contract.columns.prRef),
      prUrl: fields.has(this.contract.columns.prUrl),
    };
  }

  /**
   * Which of the optional link columns (`branch_url`, `pr_url`; CREW-3255) the
   * Issues table carries. A table without them has not adopted the links and
   * crew writes around them, with no extra forge calls.
   */
  async linkColumns(): Promise<{ branchUrl: boolean; prUrl: boolean; prRef: boolean; labels?: boolean }> {
    const fields = await this.columnNames(this.models.issues);
    return {
      branchUrl: fields.has(this.contract.columns.branchUrl),
      prUrl: fields.has(this.contract.columns.prUrl),
      prRef: fields.has(this.contract.columns.prRef),
      labels: fields.has(this.contract.columns.labels),
    };
  }

  /**
   * The authorship probe (CREW-1371), read once per process: which optional
   * `filed_by_id`/`ship_id` columns exist on Issues and Comments, and this
   * ship's own Ships row id. Memoised as a promise so concurrent first writes
   * share one round of metadata reads. A table whose metadata cannot be read
   * reads as "column absent", the same way `connect.ts`'s `owner_id` probe does.
   */
  authorshipProbe(): Promise<Authorship> {
    this.authorship ??= this.probeAuthorship();
    return this.authorship;
  }

  private async probeAuthorship(): Promise<Authorship> {
    const [issueFields, commentFields, shipRow] = await Promise.all([
      this.columnNames(this.models.issues),
      this.columnNames(this.models.comments),
      // No name (a caller that only beats or patches, never stamps) means no row to find.
      this.shipName ? this.myShipRow(this.shipName) : Promise.resolve(undefined),
    ]);
    const issueOperator = issueFields.has(this.contract.columns.operator);
    return {
      issueAuthor: issueFields.has(this.contract.columns.author),
      issueOperator,
      operatorId: issueOperator ? await this.stampableOperator() : null,
      issueShip: issueFields.has(this.contract.columns.ship),
      issueHeld: issueFields.has(this.contract.columns.heldBy),
      commentShip: commentFields.has(this.contract.comments.ship),
      commentPublicReply: commentFields.has(this.contract.comments.publicReply),
      shipId: shipRow?.id ?? null,
    };
  }

  /**
   * This machine's operator row, if it may go in the Operator column
   * (CREW-4232): a person's row with its User set, never a seat's or an
   * agent's. A row that cannot be read is not stamped.
   */
  private async stampableOperator(): Promise<string | null> {
    const resolved = this.route.resolved;
    const id = resolved?.operator;
    if (!id || Object.values(resolved.seats).includes(id)) return null;
    const row = await this.crewRow(id);
    if (!row || row.agent_id) return null;
    return (row as CrewRow & Record<string, unknown>)[this.contract.crew.userId] ? id : null;
  }

  /**
   * The attachments probe (CREW-1558): which table the Issues `attachments`
   * column references, read once per process like the authorship probe. On
   * TABL-1557 two runs reported a ticket's screenshot as a 404 because, with
   * no table id in hand, they guessed `files/<attachment id>` paths; naming
   * the table in the Environment section is what makes the lookup mechanical.
   */
  attachmentsProbe(): Promise<AttachmentsProbe> {
    this.attachments ??= this.probeAttachments();
    return this.attachments;
  }

  private async probeAttachments(): Promise<AttachmentsProbe> {
    try {
      const model = await this.client.dataModels.get(this.models.issues);
      const field = model.fields.find((f) => f.columnName === this.contract.columns.attachments);
      // `targetModelId` is what a REFERENCE field type carries; the client's
      // `FieldType` does not declare it yet, so it is read loosely.
      const fieldType = field?.fieldType as { kind?: string; targetModelId?: string | null } | undefined;
      const target = fieldType?.targetModelId;
      return { mediaLibraryModelId: typeof target === 'string' && target ? target : null };
    } catch {
      return { mediaLibraryModelId: null };
    }
  }

  /**
   * Where the Issues `labels` column's values live (CREW-4928). A multi-choice or
   * text column holds names (`kind: 'plain'`); a link column holds ids of records
   * in another table, whose name column is read to match the pull request review
   * labels. `problem` says why a link column cannot be read; null when it can.
   */
  async labelsProbe(): Promise<{ kind: 'plain' | 'link'; targetModelId?: string; nameColumn?: string; problem: string | null }> {
    const col = this.contract.columns.labels;
    let model;
    try { model = await this.client.dataModels.get(this.models.issues); } catch (e) { return { kind: 'plain', problem: `the Issues table could not be read: ${(e as Error).message}` }; }
    const field = model.fields.find((f) => f.columnName === col);
    // `targetModelId` is what a REFERENCE field type carries; the client's `FieldType` does not declare it, so it is read loosely.
    const ft = field?.fieldType as { kind?: string; targetModelId?: string | null } | undefined;
    const target = ft?.targetModelId;
    if (typeof target !== 'string' || !target) return { kind: 'plain', problem: null };
    try {
      const t = await this.client.dataModels.get(target);
      const names = new Set(t.fields.map((f) => f.columnName));
      const nameColumn = ['name', 'title', 'label'].find((c) => names.has(c));
      if (!nameColumn) return { kind: 'link', targetModelId: target, problem: `it links to table ${target}, which has no name, title or label column` };
      return { kind: 'link', targetModelId: target, nameColumn, problem: null };
    } catch (e) {
      return { kind: 'link', targetModelId: target, problem: `it links to table ${target}, which could not be read: ${(e as Error).message}` };
    }
  }

  /** The names of the Labels records `ids` point at (lower-cased id → name); ids that cannot be read are left out. */
  async labelNames(ids: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const probe = await this.labelsProbe();
    if (!probe.targetModelId || !probe.nameColumn) return out;
    const { targetModelId, nameColumn } = probe;
    await Promise.all(ids.map(async (id) => {
      try {
        const r = await this.client.records.get<Record<string, unknown>>(targetModelId, id);
        const n = r[nameColumn];
        if (typeof n === 'string' && n.trim()) out.set(id.toLowerCase(), n.trim());
      } catch { /* an unreadable record reads as unresolved */ }
    }));
    return out;
  }

  private async columnNames(modelId: string): Promise<Set<string>> {
    try {
      const model = await this.client.dataModels.get(modelId);
      return new Set(model.fields.map((f) => f.columnName));
    } catch {
      return new Set();
    }
  }

  /**
   * Whether Comments carries the public-reply flag (CREW-1811). Its absence is
   * not a fault: the tracker then has no public form and the guard is moot.
   */
  async hasPublicReplyColumn(): Promise<boolean> {
    return (await this.authorshipProbe()).commentPublicReply;
  }

  /**
   * Whether this workspace has the optional Periscopes table (EPIC-077), and
   * which of the columns the crew writes (`PERISCOPE_COLUMNS`) it lacks.
   * `present: false` is a legitimate shape, never a fault. A table whose
   * metadata cannot be read reports every column missing, as the authorship
   * probe reads an unreadable table as "column absent".
   */
  async periscopesStatus(): Promise<{ present: boolean; modelId?: string; missing: string[] }> {
    const modelId = this.route.resolved?.periscopesModelId;
    if (!modelId) return { present: false, missing: [] };
    const have = await this.columnNames(modelId);
    return { present: true, modelId, missing: PERISCOPE_COLUMNS.filter((c) => !have.has(c)) };
  }

  /**
   * How many `live` Periscopes rows this ship holds (EPIC-077). Zero when the
   * workspace has no Periscopes table or this ship has no Ships row yet (the
   * row's `ship_id` could not name it), so the cap only ever counts rows it
   * can attribute.
   */
  async livePeriscopeCount(): Promise<number> {
    const modelId = this.route.resolved?.periscopesModelId;
    const { shipId } = await this.authorshipProbe();
    if (!modelId || !shipId) return 0;
    const rows = await this.client.records.list<{ id: string }>(modelId, {
      filters: encodeFilters([
        { columnName: 'ship_id', operator: 'EQ', value: shipId },
        { columnName: 'state', operator: 'EQ', value: 'live' },
      ]),
      limit: 200,
    });
    return rows.length;
  }

  /** This ship's `live` Periscopes rows (EPIC-077); empty without the table or a Ships row. */
  async liveShipPeriscopes(): Promise<PeriscopeRow[]> {
    const modelId = this.route.resolved?.periscopesModelId;
    const { shipId } = await this.authorshipProbe();
    if (!modelId || !shipId) return [];
    return this.client.records.list<PeriscopeRow>(modelId, {
      filters: encodeFilters([
        { columnName: 'ship_id', operator: 'EQ', value: shipId },
        { columnName: 'state', operator: 'EQ', value: 'live' },
      ]),
      limit: 200,
    });
  }

  /**
   * Every `live` Periscopes row on any ship (CREW-2871), for the one-per-issue
   * guard and doctor. Empty without the table.
   */
  async livePeriscopesAllShips(): Promise<PeriscopeRow[]> {
    const modelId = this.route.resolved?.periscopesModelId;
    if (!modelId) return [];
    return this.client.records.list<PeriscopeRow>(modelId, {
      filters: encodeFilters([{ columnName: 'state', operator: 'EQ', value: 'live' }]),
      limit: 500,
    });
  }

  /** The `live` Periscopes rows of one ticket, on any ship (CREW-2871). */
  async livePeriscopesForTicket(ticketRecordId: string): Promise<PeriscopeRow[]> {
    const modelId = this.route.resolved?.periscopesModelId;
    if (!modelId) return [];
    return this.client.records.list<PeriscopeRow>(modelId, {
      filters: encodeFilters([
        { columnName: 'issue_id', operator: 'EQ', value: ticketRecordId },
        { columnName: 'state', operator: 'EQ', value: 'live' },
      ]),
      limit: 50,
    });
  }

  /** Patches one Periscopes row (EPIC-077). */
  async updatePeriscope(rowId: string, fields: Record<string, unknown>): Promise<void> {
    const modelId = this.route.resolved?.periscopesModelId;
    if (!modelId) throw new Error('this workspace has no Periscopes table');
    await this.client.records.update(modelId, rowId, fields);
  }

  /** Records a Periscopes row for this ship (EPIC-077); `ship_id` is stamped here, never by the caller. */
  async createPeriscope(fields: Record<string, unknown>): Promise<{ id: string }> {
    const modelId = this.route.resolved?.periscopesModelId;
    if (!modelId) throw new Error('this workspace has no Periscopes table');
    const { shipId } = await this.authorshipProbe();
    return this.client.records.create<{ id: string }>(modelId, { ...fields, ...(shipId ? { ship_id: shipId } : {}) });
  }

  /**
   * This ship's Periscopes rows (EPIC-077), newest first, with the ticket each
   * belongs to. Empty when there is no Periscopes table or no Ships row yet.
   */
  async periscopeRows(states?: string[]): Promise<Array<{ row: Record<string, unknown> & { id: string }; ticket: Ticket }>> {
    const modelId = this.route.resolved?.periscopesModelId;
    const { shipId } = await this.authorshipProbe();
    if (!modelId || !shipId) return [];
    const conds: Filter[] = [{ columnName: 'ship_id', operator: 'EQ', value: shipId }];
    if (states?.length) conds.push({ columnName: 'state', operator: 'IN', value: states });
    const rows = await this.client.records.list<Record<string, unknown> & { id: string }>(modelId, { filters: encodeFilters(conds), limit: 200 });
    const refId = (v: unknown): string | undefined =>
      typeof v === 'string' ? v : v && typeof v === 'object' && typeof (v as { id?: unknown }).id === 'string' ? (v as { id: string }).id : undefined;
    const ids = [...new Set(rows.map((r) => refId(r.issue_id)).filter((x): x is string => !!x))];
    const tickets = new Map((await this.ticketsByIds(ids)).map((t) => [t.id, t]));
    const out: Array<{ row: Record<string, unknown> & { id: string }; ticket: Ticket }> = [];
    for (const row of rows) {
      const t = tickets.get(refId(row.issue_id) ?? '');
      if (t) out.push({ row, ticket: t });
    }
    return out.sort((a, b) => String(b.row.started_at ?? '').localeCompare(String(a.row.started_at ?? '')));
  }

  /**
   * The authorship columns this workspace is missing, as `table.column` names
   * for `crew doctor` to report (CREW-1371). Empty on a fully updated install.
   */
  async missingAuthorshipColumns(): Promise<string[]> {
    const auth = await this.authorshipProbe();
    const missing: string[] = [];
    if (!auth.issueAuthor) missing.push(`Issues.${this.contract.columns.author}`);
    if (!auth.issueOperator) missing.push(`Issues.${this.contract.columns.operator}`);
    if (!auth.issueShip) missing.push(`Issues.${this.contract.columns.ship}`);
    if (!auth.issueHeld) missing.push(`Issues.${this.contract.columns.heldBy}`);
    if (!auth.commentShip) missing.push(`Comments.${this.contract.comments.ship}`);
    return missing;
  }

  /**
   * The runtime-map columns (ISSUE-2791) this workspace's template has not
   * taken yet, as `table.column` names for `crew doctor`. Each is read as its
   * default when absent, so this is informational: `Repos.forge_host`
   * (default `github.com`), `Ships.kind` (`developer_machine`),
   * `Ships.instance_class` and `Ships.relay_url` (blank). A table the route
   * does not have is skipped, not reported.
   */
  async missingRuntimeColumns(): Promise<string[]> {
    const wanted: Array<[string | undefined, string, string[]]> = [
      [this.route.resolved?.reposModelId, 'Repos', ['forge_host']],
      [this.route.resolved?.shipsModelId, 'Ships', ['kind', 'instance_class', 'relay_url']],
    ];
    const missing: string[] = [];
    for (const [modelId, label, columns] of wanted) {
      if (!modelId) continue;
      const have = await this.columnNames(modelId);
      // An unreadable model reads as an empty set; say nothing rather than
      // report every column missing.
      if (have.size === 0) continue;
      for (const c of columns) if (!have.has(c)) missing.push(`${label}.${c}`);
    }
    return missing;
  }

  /**
   * The public `/v/<slug>/r/<token>` link for one ticket (ISSUE-928) —
   * fetch-or-create via `POST /views/:viewId/record-links`, so a repeated
   * call for the same (view, model, record) returns the same URL and even
   * un-retires a retired one — right for a ticket that just went back to
   * `needs_info` after having been resolved once before.
   *
   * `undefined` when this route has no `recordLinkViewId` resolved, or the
   * mint call fails for any reason (network, 404, an unexpected response
   * shape) — the caller (poll.ts's attention sweep) still emits its
   * notification event without a link rather than losing the whole event.
   */
  async recordLinkUrl(recordId: string): Promise<string | undefined> {
    const viewId = this.route.resolved?.recordLinkViewId;
    if (!viewId) return undefined;
    try {
      const res = await fetch(`${this.route.baseUrl}/api/views/${viewId}/record-links`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resolveApiKey(this.route)}`,
          'User-Agent': this.userAgent,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ dataModelId: this.models.issues, recordId }),
      });
      if (!res.ok) return undefined;
      const body = (await res.json()) as { url?: unknown };
      return typeof body.url === 'string' ? body.url : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * File a brand new ticket. Unlike every other write on this class, the
   * field names are the fixed Bug Reports schema (`title`, `description`,
   * `report_type`, `severity`, `reporter_name`) rather than anything in
   * `Contract.columns` — that contract only names the lifecycle fields a
   * workspace can rename, and creation-only fields like `description` are
   * not among them (`postEvent` above hardcodes its own fields the same
   * way).
   */
  async fileTicket(fields: Record<string, unknown>, memberId: string): Promise<Ticket> {
    const auth = await this.authorshipProbe();
    // Stamped after the caller's own fields, so the filer is never whatever a
    // caller happened to put in `fields` (CREW-1371: authorship is the seat
    // and ship this process runs as, not something a field list asserts).
    const operator = this.contract.columns.operator;
    return this.client.records.create<Ticket>(this.models.issues, {
      ...fields,
      // CREW-4232: an Operator the caller already set is kept.
      ...(auth.operatorId && !fields[operator] ? { [operator]: auth.operatorId } : {}),
      ...(auth.issueAuthor && memberId ? { [this.contract.columns.author]: memberId } : {}),
      ...(auth.issueShip && auth.shipId ? { [this.contract.columns.ship]: auth.shipId } : {}),
    });
  }
}

/** The tracker's own reason for refusing a write (CREW-3307), as `: <text>`; empty when the body says nothing usable. */
async function refusalReason(res: Response): Promise<string> {
  try {
    const text = (await res.text()).trim();
    if (!text) return '';
    let msg = text;
    try {
      const j = JSON.parse(text) as { message?: unknown };
      if (typeof j.message === 'string') msg = j.message;
      else if (Array.isArray(j.message)) msg = j.message.join('; ');
    } catch { /* not JSON: an HTML or plain-text error page, quoted as is */ }
    return `: ${msg.replace(/\s+/g, ' ').slice(0, 300)}`;
  } catch {
    return '';
  }
}
