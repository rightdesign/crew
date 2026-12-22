/**
 * Reading a pull request's feedback and working out each item's standing
 * (CREW-4680, EPIC-118 Map v1 §5 to §7).
 *
 * For a ticket at the review status whose repository is hosted on GitHub and
 * whose pull request is open, `readFeedback` returns the pull request's
 * feedback **items** and each item's **standing**. It changes no ticket and
 * posts nothing; the round that acts on the result is a later ticket's.
 *
 * Items (§5): a comment thread on a line or file with its replies, the summary
 * text of a submitted review, and a general conversation comment. Not items: a
 * review with no text, a resolved thread, anything the crew posted
 * (`isCrewPosted`), and comments still pending in an unsubmitted review.
 *
 * Standing (§6), with "qualifying person" decided by `findQualifyingPerson`
 * (`github-people.ts`):
 *
 *   approved  the author qualifies, or a qualifying person gave the item a
 *             thumbs-up or replied in agreement
 *   declined  a qualifying person gave it a thumbs-down or replied refusing
 *   held      qualifying people disagree; the objection wins until withdrawn
 *   waiting   no signal from a qualifying person
 *   automated like waiting, but the item's author is a named automated
 *             reviewer (`feedback.autoReviewers`, CREW-4845, Map v2 §5, §7):
 *             the crew judges it without an approver. A qualifying person's
 *             signal still outranks it, either way. An outside author's
 *             thumbs-up counts for nothing, so it stays automated.
 *
 * Each qualifying person has one stance: the newest of their signals on the
 * item, an objection winning a tie. An item's author who qualifies agrees from
 * the moment they posted. A thumbs-up or reply from anyone else counts for
 * nothing, the item's own author included. Reactions are read on the item's
 * first comment only (a thread's root, the review, the conversation comment);
 * replies are read on a thread. Review summaries and conversation comments have
 * no thread, so a qualifying person's own later comment is an item of its own.
 *
 * A reply is read by `readReply`: a deliberately conservative keyword reading,
 * replaceable through `classify` (a model may do it). A reading that is unsure
 * is no signal at all, never an approval. The one exception (CREW-4847, Map v2
 * §12): an item the crew asked a person about (`asked`) takes a qualifying
 * person's unsure reply posted after the question as direction.
 *
 * The crew's own voice (§7): everything the crew posts on GitHub carries
 * `crewSignature`, which holds a visible line naming the seat and the ticket
 * and a hidden marker. `isCrewPosted` recognizes the marker, and anything
 * carrying it is never feedback and never a signal, whichever account posted
 * it. The crew never adds reactions.
 *
 * Requests: one GraphQL request per ticket (threads, resolved state, reviews,
 * conversation and every reaction together), only for tickets that can have
 * feedback acted on, and a pull request read within `minIntervalMs` is not
 * asked for again. Each list is read up to `PAGE`; `truncated` says when GitHub
 * had more.
 *
 * Access: a credential that is missing, unreadable or refused raises one
 * `pr_feedback_unreadable` ship-attention item naming the repository, returns
 * no items for it, and never throws.
 */

import { forgeDescriptorFor, normalizeForgeHost, readForgeToken, ForgeError, type ForgesConfig } from './forges.ts';
import { findQualifyingPerson, normalizeGithubLogin, type GithubColumns, type GithubCrewRow } from './github-people.ts';
import { clearShipAttention, raiseShipAttention, type RaiseOptions, type ShipAttentionItem } from './ship-attention.ts';
import type { Ticket } from './tracker.ts';
import type { Contract } from './contract.ts';
import { linkIds } from './work-mode.ts';

// --- the crew's marker ------------------------------------------------------

/** The hidden half of the crew's signature. An HTML comment: GitHub keeps it in the body and does not show it. */
export const CREW_MARKER = '<!-- crew:pr-feedback v1 -->';

const MARKER_PATTERN = /<!--\s*crew:pr-feedback\b[^>]*-->/i;

/** The text to append to anything the crew posts on a pull request: a visible signature naming the seat and the ticket, then the hidden marker. */
export function crewSignature(o: { seat: string; ticket: string }): string {
  return `\n\n<sub>Posted by the ${o.seat} seat of the crew for ${o.ticket}.</sub>\n${CREW_MARKER}`;
}

/** True when `body` carries the crew's marker. Whoever posted it, it is not feedback and not a signal. */
export function isCrewPosted(body: string | null | undefined): boolean {
  return MARKER_PATTERN.test(body ?? '');
}

// --- reading a reply --------------------------------------------------------

export type ReplyReading = 'agree' | 'refuse' | 'unsure';

const REFUSE = [
  /^(no|nope|nah)\b/, /\b(do not|don'?t|doesn'?t|won'?t|shouldn'?t|never mind|nevermind)\b/, /\bnot (needed|necessary|required|wanted|now|worth|a good idea)\b/,
  /\b(disagree|decline|declined|reject|rejected|wontfix|won'?t fix|leave (it|this) (as is|alone)|skip (it|this)|ignore (it|this)|no need|please don'?t|hold off|stop)\b/,
  /👎/, /^-1\b/,
];
const AGREE = [
  /^(yes|yep|yeah|yup|sure|agreed|agree|ok|okay|approved|lgtm)\b/, /\b(please do|go ahead|go for it|do it|sounds good|makes sense|good (idea|call|catch)|i agree|agreed|approve|approved|please fix|please change|please make)\b/,
  /👍/, /^\+1\b/,
];

/**
 * A conservative reading of a qualifying person's reply: agreeing, refusing, or
 * unsure. A reply that reads both ways, or neither, is unsure, and an unsure
 * reply is no signal. Swap in a model through `FeedbackInput.classify`.
 */
export function readReply(text: string): ReplyReading {
  const t = text.replace(CREW_MARKER, '').trim().toLowerCase();
  if (!t) return 'unsure';
  const refuse = REFUSE.some((r) => r.test(t));
  const agree = AGREE.some((r) => r.test(t));
  if (refuse === agree) return 'unsure';
  return refuse ? 'refuse' : 'agree';
}

// --- what GitHub says -------------------------------------------------------

export interface RawReaction { content: string; login: string | null; createdAt: string }

export interface RawComment {
  id: string;
  url: string;
  body: string;
  login: string | null;
  createdAt: string;
  path?: string | null;
  line?: number | null;
  reactions: RawReaction[];
  /** CREW-5000: on a submitted review only, its verdict (`APPROVED`, `COMMENTED`, ...) and the commit it reviewed. */
  reviewState?: string;
  commitOid?: string;
}

export interface RawPull {
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  threads: Array<{ resolved: boolean; comments: RawComment[] }>;
  /** Submitted reviews only; `body` may be empty. */
  reviews: RawComment[];
  conversation: RawComment[];
  /** True when any list had more entries than were read. */
  truncated: boolean;
}

export type Fetcher = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** Entries read per list. */
export const PAGE = 100;

/**
 * Reactions read per comment. Smaller than `PAGE` because GitHub refuses a whole
 * query that could return more than 500,000 nodes, and reactions sit under
 * threads x comments: `PAGE` there asks for 1,000,000 and every read fails
 * (CREW-5044).
 */
export const REACTION_PAGE = 30;

const REACTIONS = `reactions(first: ${REACTION_PAGE}) { totalCount nodes { content createdAt user { login } } }`;
const COMMENT = `id url body createdAt author { login } ${REACTIONS}`;

export const FEEDBACK_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      state
      reviewThreads(first: ${PAGE}) { totalCount nodes { isResolved comments(first: ${PAGE}) { totalCount nodes { ${COMMENT} state path line } } } }
      reviews(first: ${PAGE}, states: [COMMENTED, APPROVED, CHANGES_REQUESTED, DISMISSED]) { totalCount nodes { id url body createdAt submittedAt state commit { oid } author { login } ${REACTIONS} } }
      comments(first: ${PAGE}) { totalCount nodes { ${COMMENT} } }
    }
  }
}`;

export class FeedbackAccessError extends Error {}

export function githubGraphqlUrl(host: string): string {
  const h = normalizeForgeHost(host);
  return h === 'github.com' ? 'https://api.github.com/graphql' : `https://${h}/api/graphql`;
}

/** `https://github.com/owner/name/pull/12` -> its parts; null for anything else. */
export function parsePullUrl(url: string | null | undefined): { host: string; remote: string; number: number } | null {
  const m = /^https?:\/\/([^/]+)\/([^/]+\/[^/]+)\/pull\/(\d+)\b/i.exec((url ?? '').trim());
  return m ? { host: normalizeForgeHost(m[1]), remote: m[2]!, number: Number(m[3]) } : null;
}

interface GqlReactions { totalCount?: number; nodes?: Array<{ content?: string; createdAt?: string; user?: { login?: string } | null } | null> | null }
interface GqlComment {
  id?: string; url?: string; body?: string; createdAt?: string; submittedAt?: string | null; state?: string;
  path?: string | null; line?: number | null; author?: { login?: string } | null; reactions?: GqlReactions | null;
  commit?: { oid?: string } | null;
}
interface GqlList<T> { totalCount?: number; nodes?: Array<T | null> | null }

function describeHttp(host: string, status: number): string {
  if (status === 401) return `${host} refused the forge credential (401)`;
  if (status === 403) return `${host} refused the forge credential or its rate limit is spent (403)`;
  if (status === 404) return `${host} does not show the repository to this credential (404)`;
  return `${host} answered ${status}`;
}

/** The pull request's feedback as GitHub has it. Throws FeedbackAccessError on any refusal or failure. */
export async function fetchPullFeedback(
  host: string, remote: string, number: number, token: string, fetcher: Fetcher = fetch as unknown as Fetcher,
): Promise<RawPull> {
  const h = normalizeForgeHost(host);
  const [owner, name] = remote.split('/');
  let res: Awaited<ReturnType<Fetcher>>;
  try {
    res = await fetcher(githubGraphqlUrl(h), {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'crew' },
      body: JSON.stringify({ query: FEEDBACK_QUERY, variables: { owner, name, number } }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (e) {
    throw new FeedbackAccessError(`${h} could not be reached: ${(e as Error).message}`);
  }
  if (!res.ok) throw new FeedbackAccessError(describeHttp(h, res.status));
  let body: { data?: { repository?: { pullRequest?: Record<string, unknown> | null } | null } | null; errors?: Array<{ message?: string }> };
  try { body = await res.json() as typeof body; } catch { throw new FeedbackAccessError(`${h} sent a reply that is not JSON`); }
  const pr = body.data?.repository?.pullRequest;
  if (!pr) {
    const why = body.errors?.[0]?.message;
    throw new FeedbackAccessError(why ? `${h} refused the request: ${why}` : `${h} does not show this pull request to the credential`);
  }

  let truncated = false;
  const list = <T>(v: unknown): T[] => {
    const l = v as GqlList<T> | null | undefined;
    if ((l?.totalCount ?? 0) > (l?.nodes?.length ?? 0)) truncated = true;
    return (l?.nodes ?? []).filter((n): n is T => !!n);
  };
  const reactions = (r: GqlReactions | null | undefined): RawReaction[] => {
    if ((r?.totalCount ?? 0) > (r?.nodes?.length ?? 0)) truncated = true;
    return (r?.nodes ?? []).filter((n) => !!n && !!n.content).map((n) => ({ content: n!.content!, login: n!.user?.login ?? null, createdAt: n!.createdAt ?? '' }));
  };
  const comment = (c: GqlComment): RawComment => ({
    id: c.id ?? c.url ?? '', url: c.url ?? '', body: c.body ?? '', login: c.author?.login ?? null,
    createdAt: c.submittedAt ?? c.createdAt ?? '', path: c.path ?? null, line: c.line ?? null, reactions: reactions(c.reactions),
  });

  const threads = list<{ isResolved?: boolean; comments?: unknown }>(pr.reviewThreads).map((t) => ({
    resolved: t.isResolved === true,
    // A comment still pending in an unsubmitted review is visible to nobody else.
    comments: list<GqlComment>(t.comments).filter((c) => c.state !== 'PENDING').map(comment),
  })).filter((t) => t.comments.length > 0);
  return {
    state: (pr.state as RawPull['state']) ?? 'OPEN',
    threads,
    reviews: list<GqlComment>(pr.reviews).map((c) => ({
      ...comment(c), ...(c.state ? { reviewState: c.state } : {}), ...(c.commit?.oid ? { commitOid: c.commit.oid } : {}),
    })),
    conversation: list<GqlComment>(pr.comments).map(comment),
    truncated,
  };
}

// --- standing ---------------------------------------------------------------

export type Standing = 'approved' | 'declined' | 'held' | 'waiting' | 'automated';

export interface ApprovingReply { author: string; body: string; url: string }

export interface FeedbackItem {
  /** The first comment's GitHub node id, stable across cycles. */
  id: string;
  kind: 'thread' | 'review' | 'conversation';
  url: string;
  /** The author's GitHub username; null when the account is gone. */
  author: string | null;
  body: string;
  /** Where in the change a thread sits. */
  path?: string;
  line?: number;
  createdAt: string;
  standing: Standing;
  /** Qualifying people whose stance is agreement, when the standing is approved; the author alone when they qualify and nobody else signaled. */
  approvedBy: string[];
  /** The text of each approving person's newest agreeing reply: it is part of the direction. */
  approvingReplies: ApprovingReply[];
}

export type Classify = (text: string) => ReplyReading | Promise<ReplyReading>;

interface Signal { login: string; at: number; stance: 'agree' | 'refuse'; reply?: ApprovingReply }

const ms = (iso: string | null | undefined): number => {
  const n = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(n) ? n : 0;
};
/** A GitHub account name for comparison: no `@`, no `[bot]`, no spaces, any letter case. */
export function normalizeReviewerName(v: unknown): string {
  return typeof v === 'string' ? v.trim().replace(/^@/, '').trim().replace(/\[bot\]$/i, '').trim().toLowerCase() : '';
}

/** True when `login` is one of the named automated reviewers. An empty name matches nothing. */
export function isAutomatedReviewer(login: string | null | undefined, names: readonly string[] | undefined): boolean {
  const who = normalizeReviewerName(login);
  return !!who && (names ?? []).some((n) => normalizeReviewerName(n) === who);
}

const lower = (v: string | null | undefined): string => (v ?? '').toLowerCase();

async function standingOf(
  root: RawComment, replies: RawComment[], qualifies: (login: string) => boolean, classify: Classify, automated = false, askedAt = 0,
): Promise<Pick<FeedbackItem, 'standing' | 'approvedBy' | 'approvingReplies'>> {
  const signals: Signal[] = [];
  if (root.login && qualifies(root.login)) signals.push({ login: root.login, at: ms(root.createdAt), stance: 'agree' });
  for (const r of root.reactions) {
    if (!r.login || !qualifies(r.login)) continue;
    if (r.content === 'THUMBS_UP') signals.push({ login: r.login, at: ms(r.createdAt), stance: 'agree' });
    else if (r.content === 'THUMBS_DOWN') signals.push({ login: r.login, at: ms(r.createdAt), stance: 'refuse' });
  }
  for (const reply of replies) {
    if (!reply.login || !qualifies(reply.login) || isCrewPosted(reply.body)) continue;
    const reading = await classify(reply.body);
    // CREW-4847 (Map v2 §12): on an item the crew asked about, a qualifying person's reply posted after
    // the question that reads as neither yes nor no is still the answer: it is direction, taken with its text.
    const direction = reading === 'unsure' && askedAt > 0 && ms(reply.createdAt) > askedAt;
    if (reading === 'unsure' && !direction) continue;
    const stance: 'agree' | 'refuse' = direction ? 'agree' : (reading as 'agree' | 'refuse');
    signals.push({
      login: reply.login, at: ms(reply.createdAt), stance,
      ...(stance === 'agree' ? { reply: { author: reply.login, body: reply.body, url: reply.url } } : {}),
    });
  }

  // One stance per person: their newest signal, an objection winning a tie.
  const latest = new Map<string, Signal>();
  for (const s of signals) {
    const key = lower(s.login);
    const cur = latest.get(key);
    if (!cur || s.at > cur.at || (s.at === cur.at && s.stance === 'refuse')) latest.set(key, s);
  }
  const stances = [...latest.values()].sort((a, b) => a.at - b.at);
  const agree = stances.filter((s) => s.stance === 'agree');
  const refuse = stances.filter((s) => s.stance === 'refuse');
  const standing: Standing = refuse.length > 0 ? (agree.length > 0 ? 'held' : 'declined') : agree.length > 0 ? 'approved' : automated ? 'automated' : 'waiting';
  const approved = standing === 'approved';
  return {
    standing,
    approvedBy: approved ? agree.map((s) => s.login) : [],
    approvingReplies: approved ? agree.flatMap((s) => (s.reply ? [s.reply] : [])) : [],
  };
}

export interface Assessment {
  pull: 'open' | 'closed' | 'merged';
  items: FeedbackItem[];
  /** The newest comment, reply, review or reaction on the pull request, crew-marked comments excluded; null when there is none. */
  lastActivityAt: string | null;
  truncated: boolean;
}

/** Pure: the items and standings in what GitHub said. */
export async function assessFeedback(
  raw: RawPull, qualifies: (login: string) => boolean, classify: Classify = readReply, autoReviewers: readonly string[] = [],
  /** CREW-4847: item id -> ISO time the crew posted its question about it. */
  asked: ReadonlyMap<string, string> = new Map(),
): Promise<Assessment> {
  const pull = raw.state === 'MERGED' ? 'merged' : raw.state === 'CLOSED' ? 'closed' : 'open';
  let last = 0;
  const seen = (iso: string | null | undefined) => { last = Math.max(last, ms(iso)); };
  const noteComment = (c: RawComment) => {
    for (const r of c.reactions) seen(r.createdAt);
    if (!isCrewPosted(c.body)) seen(c.createdAt);
  };

  const items: FeedbackItem[] = [];
  const add = async (kind: FeedbackItem['kind'], root: RawComment, replies: RawComment[]) => {
    items.push({
      id: root.id, kind, url: root.url, author: root.login, body: root.body,
      ...(root.path ? { path: root.path } : {}), ...(typeof root.line === 'number' ? { line: root.line } : {}),
      createdAt: root.createdAt,
      ...(await standingOf(root, replies, qualifies, classify, isAutomatedReviewer(root.login, autoReviewers), ms(asked.get(root.id)))),
    });
  };

  for (const t of raw.threads) {
    t.comments.forEach(noteComment);
    const [root, ...replies] = t.comments;
    if (!root || t.resolved || isCrewPosted(root.body)) continue;
    await add('thread', root, replies);
  }
  for (const r of raw.reviews) {
    noteComment(r);
    if (!r.body.trim() || isCrewPosted(r.body)) continue;
    await add('review', r, []);
  }
  for (const c of raw.conversation) {
    noteComment(c);
    if (isCrewPosted(c.body)) continue;
    await add('conversation', c, []);
  }
  return { pull, items, lastActivityAt: last > 0 ? new Date(last).toISOString() : null, truncated: raw.truncated };
}

// --- the per-cycle read -----------------------------------------------------

export interface TicketFeedback extends Assessment {
  ticket: Ticket;
  prUrl: string;
  /** CREW-5010: false when no Crew row could ever approve on the ticket's project. Absent reads as true. */
  anyoneCanApprove?: boolean;
}

export interface FeedbackResult {
  /** One entry per ticket that was read. A ticket whose pull request could not be read is absent. */
  read: TicketFeedback[];
  /** `pr_feedback_unreadable` items to raise, one per repository. */
  attention: ShipAttentionItem[];
  /** Keys of repositories read successfully this cycle, whose earlier item should close. */
  clear: string[];
  /** GitHub requests made. */
  requests: number;
  /** CREW-5010: tickets with a GitHub pull request that were not read, and why. */
  skipped?: SkippedFeedback[];
}

export interface SkippedFeedback {
  ticket: Ticket;
  prUrl: string;
  state: 'unreadable' | 'not_read';
  why: string;
}

export interface FeedbackInput {
  tickets: Ticket[];
  contract: Contract;
  routeName: string;
  /** The Crew rows with `contract.crew.githubLogin` among their cells, or null when the workspace's Crew table has no such column (nothing is then read). Called at most once, and only when a ticket could have feedback. */
  crewRows: () => Promise<GithubCrewRow[] | null>;
  forges: ForgesConfig | undefined;
  stateDir: string;
  fetcher?: Fetcher;
  classify?: Classify;
  /** The repository's `feedback.autoReviewers`: their items have the `automated` standing, and the pull request is read even when nobody qualifies for the ticket. */
  autoReviewers?: readonly string[];
  /** CREW-4847: items the crew asked a person about (item id -> when it asked); a free-form reply after the question is direction on them alone. */
  asked?: ReadonlyMap<string, string>;
  /** CREW-5009: read the pull request even when nobody could approve anything on it (a person sent the ticket back from review). */
  anyApprover?: boolean;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** A pull request read less than this long ago is not asked for again. Default one minute. */
  minIntervalMs?: number;
  cache?: Map<string, { at: number; raw: RawPull }>;
  log?: (line: string) => void;
}

const processCache = new Map<string, { at: number; raw: RawPull }>();

export const prFeedbackKey = (route: string, remote: string): string => `pr_feedback_unreadable:${route}:${remote.toLowerCase()}`;

export function prFeedbackUnreadableItem(route: string, host: string, remote: string, why: string, nowIso = new Date().toISOString()): ShipAttentionItem {
  return {
    kind: 'pr_feedback_unreadable', key: prFeedbackKey(route, remote), since: nowIso,
    message: `${route}: pull request feedback for ${remote} on ${host} cannot be read (${why}). Reviewers' comments on its pull requests are not seen until the forge credential can read them; resumes automatically once it can`,
    remedy: { action: 'none', route, repo: remote, detail: `give the ${host} forge credential read access to ${remote} pull requests` },
  };
}

/** Which Crew rows could ever approve something on this project. */
export function anyoneQualifies(rows: GithubCrewRow[], columns: GithubColumns, projectId: string): boolean {
  return rows.some((r) => !!r.user_id && typeof r[columns.githubLogin] === 'string' && (r[columns.githubLogin] as string).trim() !== '' && linkIds(r[columns.projects]).includes(projectId));
}

/**
 * One cycle's read. A ticket is read only when it is at the review status, has
 * a pull request address on GitHub, and the workspace's Crew table has the
 * GitHub username column with at least one person who qualifies for the
 * ticket's project, or the repository names an automated reviewer
 * (`autoReviewers`), whose items need no approver; otherwise no request is made for it. Never throws.
 */
export async function readFeedback(i: FeedbackInput): Promise<FeedbackResult> {
  const out: FeedbackResult = { read: [], attention: [], clear: [], requests: 0, skipped: [] };
  const reviewing = i.contract.statuses.reviewing;
  if (!reviewing) return out;
  const prCol = i.contract.columns.prUrl;
  const candidates = i.tickets.flatMap((t) => {
    if (t.status !== reviewing) return [];
    const pr = parsePullUrl(t[prCol] as string | null | undefined);
    if (!pr || forgeDescriptorFor(pr.host).kind !== 'github') return [];
    return [{ ticket: t, pr }];
  });
  if (candidates.length === 0) return out;
  const skip = (t: Ticket, state: SkippedFeedback['state'], why: string) =>
    out.skipped!.push({ ticket: t, prUrl: t[prCol] as string, state, why });
  const skipAll = (why: string) => { for (const { ticket } of candidates) skip(ticket, 'not_read', why); return out; };

  let rows: GithubCrewRow[] | null;
  try { rows = await i.crewRows() ?? (i.anyApprover ? [] : null); } catch (e) {
    i.log?.(`pull request feedback skipped: Crew rows unreadable: ${(e as Error).message}`);
    return skipAll('the Crew table could not be read');
  }
  if (!rows) return skipAll('the Crew table has no GitHub username column');

  const columns: GithubColumns = { githubLogin: i.contract.crew.githubLogin, projects: i.contract.crew.projects };
  const now = i.now ?? Date.now;
  const cache = i.cache ?? processCache;
  const interval = i.minIntervalMs ?? 60_000;
  const failed = new Map<string, string>();
  const ok = new Set<string>();

  for (const { ticket, pr } of candidates) {
    const projectId = ticket.project_id;
    const autoNamed = (i.autoReviewers ?? []).some((n) => normalizeReviewerName(n) !== '');
    // CREW-5010: once anyone has a GitHub username, a project where nobody qualifies is still read,
    // so the ticket can be told its feedback cannot be approved by anyone.
    const adopted = rows.some((r) => normalizeGithubLogin(r[columns.githubLogin]) !== '');
    if (!i.anyApprover && !autoNamed && !adopted) { skip(ticket, 'not_read', 'no Crew row has a GitHub username and no automated reviewer is named'); continue; }
    if (!i.anyApprover && !autoNamed && !projectId) { skip(ticket, 'not_read', 'the ticket has no project, so nobody can approve its feedback'); continue; }
    const key = prFeedbackKey(i.routeName, pr.remote);
    if (failed.has(key)) { skip(ticket, 'unreadable', failed.get(key)!); continue; }
    const cacheKey = `${pr.host}/${pr.remote}#${pr.number}`;
    let raw: RawPull | undefined;
    const hit = cache.get(cacheKey);
    if (hit && now() - hit.at < interval) raw = hit.raw;
    else {
      let token: string | null = null;
      try { token = readForgeToken(i.forges, pr.host, i.stateDir, i.env); } catch (e) {
        failed.set(key, e instanceof ForgeError ? e.message : `the forge credential for ${pr.host} could not be read`);
        out.attention.push(prFeedbackUnreadableItem(i.routeName, pr.host, pr.remote, failed.get(key)!));
        skip(ticket, 'unreadable', failed.get(key)!);
        continue;
      }
      if (!token) {
        failed.set(key, `no forge credential is stored for ${pr.host}`);
        out.attention.push(prFeedbackUnreadableItem(i.routeName, pr.host, pr.remote, failed.get(key)!));
        skip(ticket, 'unreadable', failed.get(key)!);
        continue;
      }
      try {
        out.requests++;
        raw = await fetchPullFeedback(pr.host, pr.remote, pr.number, token, i.fetcher);
        cache.set(cacheKey, { at: now(), raw });
      } catch (e) {
        failed.set(key, (e as Error).message);
        out.attention.push(prFeedbackUnreadableItem(i.routeName, pr.host, pr.remote, (e as Error).message));
        skip(ticket, 'unreadable', (e as Error).message);
        continue;
      }
    }
    const qualifies = (login: string): boolean => findQualifyingPerson(rows!, columns, login, projectId, i.log) !== null;
    const assessment = await assessFeedback(raw, qualifies, i.classify ?? readReply, i.autoReviewers ?? [], i.asked);
    out.read.push({ ...assessment, ticket, prUrl: ticket[prCol] as string, anyoneCanApprove: !!projectId && anyoneQualifies(rows, columns, projectId) });
    ok.add(key);
  }
  out.clear = [...ok].filter((k) => !failed.has(k));
  return out;
}

/** Raises this cycle's access problems and closes those that have cleared. */
export async function reportFeedbackAttention(o: RaiseOptions, result: FeedbackResult): Promise<void> {
  for (const item of result.attention) await raiseShipAttention(o, item);
  for (const key of result.clear) clearShipAttention(o.state, key);
}
