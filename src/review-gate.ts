/**
 * The automated review gate (CREW-5000): for a ticket in an `automatic` work
 * mode project that the route's `prReview` selects (the opt-in label, or every
 * ticket under `default: all`), a repo that merges, with an origin on GitHub
 * and a `reviewing` status, QA's `verified` is not the last word. The ticket
 * is pushed with a pull request and moved to `reviewing` (the CREW-4980
 * hand-off, reused), GitHub Copilot is asked to review, feedback rounds run as
 * for any `reviewing` ticket, and the crew merges only once the reviewer has
 * APPROVED the commit QA verified.
 *
 * - No approval means no merge, however long it takes: silence is never clear.
 *   A ticket still waiting once the review window has passed gets one event
 *   saying so, so the stall is visible.
 * - An approval moves the ticket `reviewing` -> `verified`, recorded as a
 *   `review_approved` event naming the sha. A `verified` ticket whose
 *   `verified_sha` has such an event is merged by the release as usual; any
 *   other `verified` gated ticket is handed off for review first.
 * - A fix made after `verified` moves the branch past `verified_sha`; the
 *   existing re-verification returns the ticket to QA, and the loop starts
 *   over for the new sha.
 * - This replaces CREW-4875's review before QA for the tickets it covers
 *   (`reviewAtHandoff` is told to stand down).
 *
 * Review text is written by an outside tool; nothing in it is acted on here
 * except the review's verdict and the commit it names.
 */

import { forgeDescriptorFor, readForgeToken, type ForgesConfig } from './forges.ts';
import type { Contract } from './contract.ts';
import type { EffectiveRepoConfig } from './repo-config.ts';
import { fetchPullFeedback, normalizeReviewerName, parsePullUrl, type RawPull } from './pr-feedback.ts';
import {
  COPILOT_REVIEWER, REVIEW_CLOSED_EVENT, REVIEW_OPENED_EVENT, REVIEW_REQUESTED_EVENT, readyCrewDraft, requestReviewers, resolveTicketLabels,
  restFor, reviewSelected, unclosedTicketIds,
  type LabelNameLookup, type PrReviewSettings, type Rest,
} from './pr-review.ts';
import type { ReviewHandoff } from './review.ts';
import { modeOf, type WorkModes } from './work-mode.ts';
import { displayKey, type RunnerEvent, type Ticket } from './tracker.ts';

export const REVIEW_APPROVED_EVENT = 'review_approved';
export const REVIEW_GATE_WAITING_EVENT = 'review_gate_waiting';

/** GitHub logins that count as Copilot's code review. */
const COPILOT_LOGINS = ['copilot', 'copilot-pull-request-reviewer'];

/** Whether the gate can run at all for a repo: it merges, is on GitHub, has a `reviewing` status and the `verified_sha` column. */
export function reviewGateApplies(
  repo: Pick<EffectiveRepoConfig, 'release'>, contract: Contract, forgeHost: string | undefined, hasVerifiedShaColumn: boolean,
): boolean {
  return repo.release.mode !== 'external' && !!contract.statuses.reviewing && hasVerifiedShaColumn
    && forgeDescriptorFor(forgeHost).kind === 'github';
}

/** The tickets the gate covers: automatic mode, selected by the route's `prReview` (label or `default: all`). */
export async function gatedTicketIds(i: {
  settings: PrReviewSettings | undefined; contract: Contract; tickets: Ticket[]; modes: WorkModes; labelNames?: LabelNameLookup;
}): Promise<Set<string>> {
  const out = new Set<string>();
  if (!i.settings) return out;
  for (const t of i.tickets) {
    if (modeOf(t, i.modes) !== 'automatic') continue;
    const { labels } = await resolveTicketLabels(t, i.contract.columns.labels, i.labelNames);
    if (reviewSelected(i.settings, labels)) out.add(t.id);
  }
  return out;
}

/**
 * Records the pull request of each gated ticket just handed off, so it is closed
 * after the release like one opened before QA. CREW-5040: one `hooks.pr` did not
 * open this time may be a person's, and is marked so its draft is left alone.
 */
export async function recordGatedHandoffs(
  handoffs: ReviewHandoff[], tracker: Pick<GateTracker, 'events' | 'postEvent'>, seat: string,
): Promise<void> {
  const unclosed = new Set(unclosedTicketIds(await tracker.events(REVIEW_OPENED_EVENT), await tracker.events(REVIEW_CLOSED_EVENT)));
  for (const h of handoffs.filter((x) => !unclosed.has(x.ticket.id))) {
    await tracker.postEvent(
      h.ticket.id, `Review pull request ${h.prUrl} is held open until the release merges the ticket.`, seat, REVIEW_OPENED_EVENT,
      { pr: h.prUrl, ...(h.openedByHook ? {} : { not_opened_by_crew: true }) },
    );
  }
}

const shaMatches = (a: string, b: string): boolean => {
  const x = a.trim().toLowerCase(); const y = b.trim().toLowerCase();
  return x.length >= 7 && y.length >= 7 && (x.startsWith(y.slice(0, 7)) || y.startsWith(x.slice(0, 7)));
};

const verifiedShaOf = (t: Ticket, contract: Contract): string => {
  const v = (t as Record<string, unknown>)[contract.columns.verifiedSha];
  return typeof v === 'string' ? v.trim() : '';
};

/**
 * Ids of `verified` tickets whose `verified_sha` carries a recorded approval:
 * these go to the release; every other gated `verified` ticket is handed off.
 * `events` is the `review_approved` log, newest first.
 */
export function approvedVerifiedIds(tickets: Ticket[], contract: Contract, events: RunnerEvent[]): Set<string> {
  const out = new Set<string>();
  for (const t of tickets) {
    if (t.status !== contract.statuses.verified) continue;
    const sha = verifiedShaOf(t, contract);
    if (!sha) continue;
    const e = events.find((x) => x.record_id === t.id);
    if (e && shaMatches(String(e.metadata?.sha ?? ''), sha)) out.add(t.id);
  }
  return out;
}

/**
 * The accepted reviewer's standing verdict on `sha`: each reviewer's latest
 * APPROVED / CHANGES_REQUESTED / DISMISSED review decides (a later plain
 * comment does not withdraw an approval, as on GitHub). Approved only when that
 * review was made on `sha` itself.
 */
export function approvalOn(pull: RawPull, sha: string, reviewers: string[]): { login: string; url: string } | null {
  const named = reviewers.map(normalizeReviewerName).filter((n) => n && n !== COPILOT_REVIEWER);
  const accepted = new Set([...COPILOT_LOGINS, ...named]);
  const latest = new Map<string, RawPull['reviews'][number]>();
  for (const r of pull.reviews) {
    const who = normalizeReviewerName(r.login);
    if (!accepted.has(who) || !['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.reviewState ?? '')) continue;
    const prev = latest.get(who);
    if (!prev || Date.parse(r.createdAt) >= Date.parse(prev.createdAt)) latest.set(who, r);
  }
  for (const [who, r] of latest) {
    if (r.reviewState === 'APPROVED' && r.commitOid && shaMatches(r.commitOid, sha)) return { login: who, url: r.url };
  }
  return null;
}

export interface GateTracker {
  updateTicket(id: string, patch: Record<string, unknown>, expectedUpdatedAt?: string): Promise<unknown>;
  postEvent(ticketId: string, body: string, memberId: string, type?: string, extra?: Record<string, unknown>): Promise<void>;
  events(type: string): Promise<RunnerEvent[]>;
}

export interface GateSweep {
  settings: PrReviewSettings;
  contract: Contract;
  tracker: GateTracker;
  /** The gated tickets currently at `reviewing`. */
  tickets: Ticket[];
  seat: string;
  forges: ForgesConfig | undefined;
  stateDir: string;
  dryRun?: boolean;
  now?: number;
  fetch?: typeof fetchPullFeedback;
  rest?: (token: string) => Rest;
  env?: NodeJS.ProcessEnv;
  warn(msg: string): void;
  emit(msg: string, ticket: Ticket): void;
}

/**
 * One cycle for gated tickets at `reviewing`: request the review of the
 * verified sha once, move an approved ticket back to `verified` for the
 * release, and note once when the window has passed with no approval.
 * Per ticket and non-fatal. Returns how many tickets were approved.
 */
export async function sweepReviewGate(i: GateSweep): Promise<number> {
  if (i.tickets.length === 0) return 0;
  let requested: RunnerEvent[] = []; let waiting: RunnerEvent[] = [];
  try {
    [requested, waiting] = await Promise.all([i.tracker.events(REVIEW_REQUESTED_EVENT), i.tracker.events(REVIEW_GATE_WAITING_EVENT)]);
  } catch (e) {
    i.warn(`review gate: events unreadable, skipped this cycle: ${(e as Error).message}`);
    return 0;
  }
  const now = i.now ?? Date.now();
  let approved = 0;
  for (const t of i.tickets) {
    const tag = displayKey(t);
    try {
      const sha = verifiedShaOf(t, i.contract);
      const ref = parsePullUrl(String((t as Record<string, unknown>)[i.contract.columns.prUrl] ?? ''));
      if (!sha || !ref) continue;
      const token = readForgeToken(i.forges, ref.host, i.stateDir, i.env);
      if (!token) { i.warn(`${tag}: review gate: no forge token for ${ref.host}`); continue; }
      const rest = (i.rest ?? restFor)(token);
      const prUrl = `https://${ref.host}/${ref.remote}/pull/${ref.number}`;

      let request = requested.find((e) => e.record_id === t.id && shaMatches(String(e.metadata?.sha ?? ''), sha));
      if (!request && !i.dryRun) {
        const notes = i.settings.draft ? [] : await readyCrewDraft({
          rest, host: ref.host, remote: ref.remote, number: ref.number, ticketId: t.id,
          openedEvents: () => i.tracker.events(REVIEW_OPENED_EVENT),
        });
        notes.push(...await requestReviewers(rest, ref.host, ref.remote, ref.number, i.settings.reviewers.length ? i.settings.reviewers : [COPILOT_REVIEWER]));
        const at = new Date(now).toISOString();
        await i.tracker.postEvent(
          t.id, `Review requested on ${prUrl} for ${sha.slice(0, 8)}; the crew merges once it is approved.${notes.length ? `\n\n${notes.map((n) => `- ${n}`).join('\n')}` : ''}`,
          i.seat, REVIEW_REQUESTED_EVENT, { pr: prUrl, number: ref.number, sha, requested_at: at },
        );
        request = { record_id: t.id, metadata: { sha, requested_at: at } } as unknown as RunnerEvent;
        i.emit(`review requested for ${sha.slice(0, 8)}`, t);
      }

      const pull = await (i.fetch ?? fetchPullFeedback)(ref.host, ref.remote, ref.number, token);
      if (pull.state !== 'OPEN') continue;
      const ok = approvalOn(pull, sha, i.settings.reviewers);
      if (ok) {
        if (i.dryRun) { i.emit(`would move to ${i.contract.statuses.verified}: approved by ${ok.login}`, t); continue; }
        await i.tracker.updateTicket(t.id, { [i.contract.columns.status]: i.contract.statuses.verified }, t.updated_at);
        await i.tracker.postEvent(
          t.id, `${ok.login} approved ${sha.slice(0, 8)} (${ok.url || prUrl}); back to ${i.contract.statuses.verified} for the release to merge.`,
          i.seat, REVIEW_APPROVED_EVENT, { pr: prUrl, sha, reviewer: ok.login },
        );
        i.emit(`review approved by ${ok.login}; back to ${i.contract.statuses.verified}`, t);
        approved++;
        continue;
      }
      const at = Date.parse(String(request?.metadata?.requested_at ?? '')) || 0;
      const told = waiting.some((e) => e.record_id === t.id && shaMatches(String(e.metadata?.sha ?? ''), sha));
      if (!i.dryRun && !told && at && now >= at + i.settings.waitMinutes * 60_000) {
        await i.tracker.postEvent(
          t.id, `No approval of ${sha.slice(0, 8)} on ${prUrl} ${i.settings.waitMinutes} minutes after the review was requested. The ticket stays at ${i.contract.statuses.reviewing} until a reviewer approves; the crew does not merge without it.`,
          i.seat, REVIEW_GATE_WAITING_EVENT, { pr: prUrl, sha },
        );
      }
    } catch (e) {
      i.warn(`${tag}: review gate step failed: ${(e as Error).message.split('\n')[0]}`);
    }
  }
  return approved;
}
