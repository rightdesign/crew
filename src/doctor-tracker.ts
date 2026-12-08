/**
 * Whether `crew doctor` can read a route from the tracker (CREW-4382).
 *
 * Doctor is what an operator runs when something is wrong, so a route with no
 * resolved ids, no key or a tracker that does not answer is a finding in the
 * report, and the checks that do not need the tracker still run.
 */

import type { Route } from './config.ts';
import type { DoctorProblem } from './doctor-problems.ts';

/** A failed request's message with its cause: `fetch failed` alone names nothing. */
export function describeRequestError(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const cause = e.cause as { code?: string; message?: string } | undefined;
  const why = cause?.code ?? cause?.message;
  return why ? `${e.message}: ${why}` : e.message;
}

export function trackerUnreachable(route: Route, e: unknown): DoctorProblem {
  const status = (e as { status?: unknown } | null)?.status;
  return {
    severity: 'blocker', kind: 'tracker_unreachable', route: route.route,
    message: `${route.route}: a request to the tracker at ${route.baseUrl} failed (${describeRequestError(e)}), so the checks that need it were skipped`,
    // A 401 is the tracker no longer accepting the key; anything else may be the network or the URL.
    remedy: status === 401
      ? { action: 'sign_in', route: route.route }
      : { action: 'none', route: route.route, detail: 'check baseUrl, the network and the route\'s key, then re-run `crew doctor`' },
    blocks: { scope: 'route', route: route.route },
  };
}

/**
 * The route's tracker client, or the problem that stands in for it. `probe` is
 * one cheap read; leave it out to make no request (`--json --offline`).
 */
export async function openDoctorTracker<T>(
  route: Route, make: () => T, probe?: (tracker: T) => Promise<unknown>,
): Promise<{ tracker: T; problem?: undefined } | { tracker?: undefined; problem: DoctorProblem }> {
  if (!route.resolved) {
    return {
      problem: {
        severity: 'blocker', kind: 'route_not_connected', route: route.route,
        message: `${route.route} has no resolved ids, so the checks that need the tracker were skipped`,
        remedy: { action: 'reconnect', route: route.route },
        blocks: { scope: 'route', route: route.route },
      },
    };
  }
  let tracker: T;
  try {
    tracker = make();
  } catch (e) {
    // Making the client reads the key; nothing has been asked of the tracker yet.
    return {
      problem: {
        severity: 'blocker', kind: 'route_no_api_key', route: route.route,
        message: `${describeRequestError(e)}, so the checks that need the tracker were skipped`,
        remedy: { action: 'sign_in', route: route.route },
        blocks: { scope: 'route', route: route.route },
      },
    };
  }
  try {
    await probe?.(tracker);
    return { tracker };
  } catch (e) {
    return { problem: trackerUnreachable(route, e) };
  }
}
