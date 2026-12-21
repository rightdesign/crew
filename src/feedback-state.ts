/**
 * What the last release cycle on this ship found when it looked at each
 * `reviewing` ticket's pull request feedback (CREW-5010), so `crew status` can
 * say why no round has started. Local ship state only: one file per route and
 * repository, replaced by every cycle that gets as far as the feedback step.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parsePullUrl, type FeedbackItem } from './pr-feedback.ts';

export type StandingCounts = Partial<Record<FeedbackItem['standing'], number>>;

export type FeedbackStateKind =
  | 'unreadable'
  | 'not_read'
  | 'built_elsewhere'
  | 'nothing_eligible'
  | 'quiet_wait'
  | 'round_limit'
  | 'round_started'
  | 'pull_closed';

export interface TicketFeedbackState {
  ticket: string;
  prUrl: string;
  state: FeedbackStateKind;
  checkedAt: string;
  /** Why, for `unreadable` and `not_read`. */
  detail?: string;
  /** Items on the pull request by standing, for `nothing_eligible` and `round_limit`. */
  counts?: StandingCounts;
  /** When the quiet period ends, for `quiet_wait`. */
  until?: string;
}

export function countStandings(items: Pick<FeedbackItem, 'standing'>[]): StandingCounts {
  const out: StandingCounts = {};
  for (const it of items) out[it.standing] = (out[it.standing] ?? 0) + 1;
  return out;
}

const fileFor = (stateDir: string, route: string, repo: string): string =>
  join(stateDir, 'feedback-state', `${encodeURIComponent(route)}__${encodeURIComponent(repo)}.json`);

export function saveFeedbackStates(stateDir: string, route: string, repo: string, states: TicketFeedbackState[]): void {
  mkdirSync(join(stateDir, 'feedback-state'), { recursive: true });
  writeFileSync(fileFor(stateDir, route, repo), `${JSON.stringify(states)}\n`);
}

export function readFeedbackStates(stateDir: string, route: string, repo: string): TicketFeedbackState[] {
  try {
    const raw: unknown = JSON.parse(readFileSync(fileFor(stateDir, route, repo), 'utf8'));
    return Array.isArray(raw) ? (raw as TicketFeedbackState[]) : [];
  } catch {
    return [];
  }
}

const COUNT_ORDER: FeedbackItem['standing'][] = ['waiting', 'automated', 'approved', 'declined', 'held'];

const countText = (counts: StandingCounts | undefined): string => {
  const parts = COUNT_ORDER.flatMap((s) => (counts?.[s] ? [`${counts[s]} ${s}`] : []));
  return parts.length ? parts.join(', ') : 'no items';
};

/** One state in words, without the ticket. */
export function describeFeedbackState(s: TicketFeedbackState): string {
  switch (s.state) {
    case 'unreadable': return `pull request unreadable: ${s.detail ?? 'unknown reason'}`;
    case 'not_read': return `not read: ${s.detail ?? 'unknown reason'}`;
    case 'built_elsewhere': return 'left to the ship that built it';
    case 'nothing_eligible': return `nothing eligible (${countText(s.counts)})`;
    case 'quiet_wait': return `waiting for the quiet period, until ${s.until}`;
    case 'round_limit': return `automated feedback round limit reached (${countText(s.counts)})`;
    case 'round_started': return 'feedback round started';
    case 'pull_closed': return 'pull request is closed or merged';
  }
}

export interface StatusFeedback {
  repo: string;
  ticket: string;
  prUrl: string;
  state: FeedbackStateKind | 'not_checked';
  checkedAt?: string;
  detail?: string;
  counts?: StandingCounts;
  until?: string;
  /** The state in words. */
  summary: string;
}

/**
 * `crew status`'s view of one repository: one entry per `reviewing` ticket with
 * a pull request, from what the last cycle recorded. With no ticket list (the
 * tracker was not read) the recorded entries are all there is.
 */
export function statusFeedback(i: {
  repo: string;
  recorded: TicketFeedbackState[];
  /** The repository's non-manual tickets at the review status, or undefined when the tracker was not read. */
  reviewing?: Array<{ key: string; prUrl: string }>;
  /** Why this ship does not check the repository, when it does not. */
  notHere?: string;
}): StatusFeedback[] {
  const entry = (s: TicketFeedbackState): StatusFeedback => ({ repo: i.repo, ...s, summary: describeFeedbackState(s) });
  if (!i.reviewing) return i.recorded.map(entry);
  return i.reviewing.filter((t) => parsePullUrl(t.prUrl)).map((t) => {
    const found = i.notHere ? undefined : i.recorded.find((s) => s.ticket === t.key && s.prUrl === t.prUrl);
    if (found) return entry(found);
    const detail = i.notHere ?? 'no release cycle on this ship has checked it yet';
    return { repo: i.repo, ticket: t.key, prUrl: t.prUrl, state: 'not_checked', detail, summary: `not checked: ${detail}` };
  });
}
