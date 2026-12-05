/**
 * The fallback for a release failure when nobody has wired a notify hook.
 *
 * `notify()` (notify.ts) is a thin pass-through to whatever the operator
 * configured on `route.hooks.notify` — and that key has been accepted since
 * the Node port (ISSUE-343) and invoked for exactly nobody, because nothing
 * is configured there by default. A release that stops on a failure
 * (`describeRelease`'s `level: 'fail'` outcomes — tests, deploy, or build)
 * is worth more than a log line: contrast synthesis's bash dev-loop.sh,
 * which has always auto-filed a ticket on a release/deploy failure
 * (`file_deploy_failure_ticket`). This is that same behaviour for the
 * Node runner, built in rather than left to per-route configuration, so it
 * fires with no `crew.yaml` wiring at all.
 *
 * A recurring failure updates the same ticket instead of piling up a new
 * one every cycle — matched on the exact headline, which is deterministic
 * per route and per failure kind (`"route: build FAILED"` etc).
 */

import { calloutHeader } from './callout.ts';
import { headLine } from './test-evidence.ts';
import type { Notification } from './notify.ts';
import type { Contract } from './contract.ts';
import { displayKey, type RunnerEvent, type Ticket } from './tracker.ts';

export const FAILURE_ALERT_MARKER = calloutHeader('CAUTION', 'Failure Alert');

export interface FailureAlertWriter {
  /** `memberId` is the seat filing the ticket, stamped as `filed_by_id` (CREW-1371). */
  fileTicket(fields: Record<string, unknown>, memberId: string): Promise<Ticket>;
  /** Earlier events of a type; absent means every recurrence repeats the full detail. */
  events?(type: string): Promise<RunnerEvent[]>;
  postEvent(ticketId: string, body: string, memberId: string, type?: string): Promise<void>;
}

export interface FailureAlertLog {
  emit(msg: string, extra?: Record<string, unknown>): unknown;
  warn(msg: string, extra?: Record<string, unknown>): unknown;
}

export type FailureAlertOutcome =
  | { kind: 'filed'; issueId?: string }
  | { kind: 'commented'; issueId?: string }
  | { kind: 'skipped'; why: string }
  | { kind: 'failed'; why: string };

/** An already-open ticket this same path filed for this exact failure. */
export function findOpenFailureAlert(tickets: Ticket[], headline: string): Ticket | undefined {
  return tickets.find((t) => t.title === headline);
}

/** The lines of a failing hook's output worth matching on: long enough to be specific, with colour and spacing removed. */
function significantLines(tail: string): string[] {
  const plain = (x: string): string => x.replace(/\u001b\[[0-9;]*m/g, '').replace(/\s+/g, ' ').trim();
  return [...new Set(tail.split('\n').map(plain).filter((l) => l.length >= 24))];
}

/**
 * An open ticket already working on the failure an alert is about (CREW-3774):
 * one between acceptance and `verified` whose text quotes the failing hook's
 * output (at least two of its distinctive lines, or the only one it has). An
 * earlier alert is not such a ticket. A second ticket for the same failure is a
 * second fix for it, and the two branches then conflict.
 */
export function ticketQuotingFailure(tickets: Ticket[], tail: string, c: Contract): Ticket | undefined {
  const lines = significantLines(tail);
  if (!lines.length) return undefined;
  const need = Math.min(2, lines.length);
  const s = c.statuses;
  const working = new Set([s.approved, s.building, s.handoff, s.verifying, s.verified]);
  return tickets.find((t) => {
    if (!working.has(t.status)) return false;
    const text = String(t[c.columns.description] ?? '').replace(/\u001b\[[0-9;]*m/g, '').replace(/\s+/g, ' ');
    if (!text || text.includes(FAILURE_ALERT_MARKER)) return false;
    return lines.filter((l) => text.includes(l)).length >= need;
  });
}

function ticketBody(n: Notification, route: string, related?: Ticket): string {
  const link = related
    ? `\n\n${displayKey(related)} already quotes this failure and is being worked, so this alert is not for a lane to pick up: it waits on ${displayKey(related)} and closes when a release passes.`
    : '';
  return `${FAILURE_ALERT_MARKER}\n\n${n.detail ?? n.headline}${link}\n\nFiled automatically — no ` +
    `\`notify\` hook is configured for route \`${route}\`, so this is the crew's built-in ` +
    'fallback rather than a silent log line. Configure `hooks.notify` on this route to replace it.';
}

/**
 * File a new ticket for this failure, or comment on one already open for the
 * same headline. Never throws — the same reasoning as `notify()` itself and
 * `stranded-verified.ts`'s apply: this runs after the release has already
 * done everything it can, and a tracker blip here must not turn a good
 * outcome into a failed one.
 */
export async function applyFailureAlert(
  writer: FailureAlertWriter,
  n: Notification,
  route: string,
  openTickets: Ticket[],
  memberId: string,
  log: FailureAlertLog,
  dryRun: boolean,
  /**
   * The failing repo's Repos row id and that row's project, so the ticket is
   * filed where a project's lanes can see it (CREW-1632). Without them it has
   * no project prefix and no lane takes it. Omitted when either lookup failed.
   */
  placement: { repo_id?: string; project_id?: string; archived?: boolean } = {},
  /** The failing hook's output and the contract, to find a ticket already fixing it (CREW-3774). */
  failure?: { tail: string; contract: Contract },
): Promise<FailureAlertOutcome> {
  // CREW-4262: crew files nothing against an archived project; the notify hook (if any) already ran.
  if (placement.archived) {
    log.emit(`not filing an alert: the failing repository's project is archived — ${n.headline}`, { step: 'release' });
    return { kind: 'skipped', why: 'project archived' };
  }
  const existing = findOpenFailureAlert(openTickets, n.headline);

  if (existing) {
    const label = displayKey(existing);
    if (dryRun) {
      log.emit(`would comment on ${label} — same failure recurring`, { step: 'release' });
      return { kind: 'commented', issueId: label };
    }
    try {
      // Evidence is tied to the head it was seen on: a recurrence on a head
      // already shown says so briefly; a new head repeats the full block.
      let body = n.detail ?? n.headline;
      if (n.head && writer.events) {
        const line = headLine(n.head);
        const shown = (await writer.events('failure_alert')).some((e) =>
          e.record_id === existing.id && (e.message ?? '').includes(line));
        if (shown) body = `${n.headline} — ${line}${n.leftOut ? `\n\n${n.leftOut}` : ''}`;
      }
      await writer.postEvent(existing.id, `${FAILURE_ALERT_MARKER}\n\nStill failing: ${body}`, memberId, 'failure_alert');
      log.warn(`release failure recurring — commented on ${label}`, { step: 'release' });
      return { kind: 'commented', issueId: label };
    } catch (e) {
      return { kind: 'failed', why: (e as Error).message };
    }
  }

  if (dryRun) {
    log.emit(`would file a ticket: ${n.headline}`, { step: 'release' });
    return { kind: 'filed' };
  }
  try {
    const related = failure ? ticketQuotingFailure(openTickets, failure.tail, failure.contract) : undefined;
    const created = await writer.fileTicket({
      title: n.headline,
      description: ticketBody(n, route, related),
      ...(related && failure ? { [failure.contract.columns.blockedBy]: [related.id] } : {}),
      report_type: 'bug',
      severity: 's2',
      reporter_name: 'Crew release',
      ...(placement.repo_id ? { repo_id: placement.repo_id } : {}),
      ...(placement.project_id ? { project_id: placement.project_id } : {}),
    }, memberId);
    const label = created.issue_id ? displayKey(created) : created.id;
    // The description is not readable back from the ticket list, so leave a
    // short event naming the head it carries; a recurrence matches on it.
    if (n.head) {
      await writer.postEvent(created.id, `${FAILURE_ALERT_MARKER}\n\nFiled with the evidence above. ${headLine(n.head)}`, memberId, 'failure_alert')
        .catch(() => {});
    }
    log.warn(`release failure — filed ${label}`, { step: 'release' });
    return { kind: 'filed', issueId: label };
  } catch (e) {
    return { kind: 'failed', why: (e as Error).message };
  }
}

export interface FailureRecoveryWriter {
  updateTicket(id: string, patch: Record<string, unknown>): Promise<unknown>;
  postEvent(ticketId: string, body: string, memberId: string, type?: string): Promise<void>;
}

/** What a later passing cycle did to the alerts it found. */
export type FailureRecoveryOutcome = { closed: string[]; noted: string[]; failed: string[] };

/**
 * The status a resolved alert closes to: `closed_completed` where the
 * contract has it. `wontFix` would misstate it and `deployed` implies a
 * change shipped from the ticket. A contract without a fitting terminal
 * leaves the alert open (it still gets the event) rather than guessing.
 */
export function alertResolvedStatus(c: Contract): string | undefined {
  return c.statuses.resolved.find((s) => s === 'closed_completed');
}

/**
 * The route's release now passes the stage an open alert reported on: close
 * the alert and say so, so the trail reads failed, failed, passed, closed.
 *
 * Only an alert nobody has picked up (`new`, `accepted`, `needs_info`) is
 * closed. One in `in_progress` or later may be a person's working ticket to
 * fix forward from (TABL-1631, TABL-1537), so it only gets the passed event.
 * Matched on the exact headline, so a failure of another kind on the same
 * route keeps its own ticket. Never throws, like `applyFailureAlert`.
 */
export async function applyFailureRecovery(
  writer: FailureRecoveryWriter,
  headlines: string[],
  openTickets: Ticket[],
  contract: Contract,
  memberId: string,
  passed: string,
  log: FailureAlertLog,
  dryRun: boolean,
): Promise<FailureRecoveryOutcome> {
  const out: FailureRecoveryOutcome = { closed: [], noted: [], failed: [] };
  const closedStatus = alertResolvedStatus(contract);
  const closable = new Set(['new', contract.statuses.approved, contract.statuses.needsHuman]);
  for (const headline of headlines) {
    const alert = findOpenFailureAlert(openTickets, headline);
    if (!alert) continue;
    const label = displayKey(alert);
    const willClose = closedStatus !== undefined && closable.has(alert.status);
    if (dryRun) {
      log.emit(`would ${willClose ? 'close' : 'note on'} ${label} — ${passed}`, { step: 'release' });
      continue;
    }
    try {
      await writer.postEvent(
        alert.id, `${FAILURE_ALERT_MARKER}\n\nPassed: ${passed}.${willClose ? ' Closing this alert.' : ''}`,
        memberId, 'failure_alert',
      );
      if (willClose) {
        const col = contract.columns;
        await writer.updateTicket(alert.id, {
          [contract.columns.status]: closedStatus,
          [col.resolutionNote]: `Resolved automatically: ${passed}.`,
          [col.assignee]: null,
          [col.heldBy]: null,
        });
        out.closed.push(label);
        log.emit(`${label} closed — ${passed}`, { step: 'release' });
      } else {
        out.noted.push(label);
        log.emit(`${label} left open — ${passed}`, { step: 'release' });
      }
    } catch (e) {
      out.failed.push(label);
      log.warn(`could not resolve failure alert ${label}: ${(e as Error).message}`, { step: 'release' });
    }
  }
  return out;
}
