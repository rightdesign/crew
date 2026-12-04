/**
 * Telling somebody what the release did.
 *
 * A hook, and deliberately a thin one: the crew has no icons, colours, target
 * devices or services in it. It hands out a level, a headline and a detail
 * line, and whatever the operator configured decides everything else — a
 * desktop notification, a status widget, a webhook, a push, a log line.
 *
 * This lives on the CONNECTION rather than in a repository's `.crew.yaml`,
 * unlike every other hook. Where release state should be shown is a fact about
 * the machine and the person watching it, not about the code being released:
 * two ships releasing the same repo will want it in different places, and a
 * repo has no business naming someone's notification service.
 *
 * The key was accepted in `crew.yaml` and never invoked for the whole life of
 * the Node port (ISSUE-343) — a configured hook that silently does nothing is
 * worse than one that does not exist, because there is no error to notice.
 */

import type { Route, Ship } from './config.ts';
import type { Emitter } from './events.ts';
import { describeComposition, type GateComposition } from './test-evidence.ts';
import { runScript, resolveShell } from './shell.ts';
import type { MergeCandidate } from './release.ts';
import { displayKey } from './tracker.ts';

export type NotifyLevel = 'ok' | 'warn' | 'fail';

export interface Notification {
  level: NotifyLevel;
  /** One line. What happened. */
  headline: string;
  /** One line. Why, or what to do about it. May be empty. */
  detail?: string;
  /** The candidate head the failure was seen on; a recurrence on a new head repeats the full evidence. */
  head?: string;
  /** Verified branches the failing batch left out; a short recurrence comment still carries it. */
  leftOut?: string;
}

/**
 * Run the route's notify hook, if it has one.
 *
 * Never throws and never fails a release. The work is already done by the time
 * this runs; a broken notifier must not turn a good release into a bad one,
 * and a hook that hangs must not hold the lock — so its output is reported and
 * its failures are warnings.
 */
export async function notify(
  route: Route, ship: Ship, n: Notification, emit: Emitter, dryRun = false,
): Promise<boolean> {
  const script = route.hooks.notify;
  if (!script) return false;

  if (dryRun) {
    emit.emit(`would notify: [${n.level}] ${n.headline}`);
    return true;
  }

  try {
    const r = await runScript(script, {
      cwd: route.dir,
      env: {
        CREW_LEVEL: n.level,
        CREW_HEADLINE: n.headline,
        CREW_DETAIL: n.detail ?? '',
        CREW_ROUTE: route.route,
        CREW_SHIP: ship.name,
      },
      shell: resolveShell(ship.shell),
      onLine: (l) => { if (l.trim()) emit.emit(l.trim(), { data: { hook: 'notify' } }); },
    });
    if (r && r.code !== 0) emit.warn(`notify hook exited ${r.code}`);
    return true;
  } catch (e) {
    emit.warn(`notify hook failed: ${(e as Error).message}`);
    return false;
  }
}

/**
 * A failure detail with the failing hook's name and its last output lines
 * fenced underneath. The headline stays fixed (the failure alert dedupes on
 * it), so everything that can change between cycles lives here, and a
 * "Still failing" comment repeats the current tail rather than a static line.
 */
function withHookTail(detail: string, f?: { hook: string; label: string; tail: string }): string {
  if (!f || !f.tail) return detail;
  return `${detail}\n\nThe \`${f.hook}\` hook (\`${f.label}\`) printed, last lines:\n\n\`\`\`\n${f.tail}\n\`\`\``;
}

/** The headlines a failed gate files its alert under; a ticket carrying one is the scope's own failure alert. */
export const gateFailureHeadlines = (route: string): [tests: string, build: string] =>
  [`${route}: release blocked — tests failed`, `${route}: build FAILED`];

/** Which verified branches the failing batch did not carry (CREW-4215), so the cause is readable on the board. */
function leftOutLine(left: MergeCandidate[] | undefined): string | undefined {
  if (!left?.length) return undefined;
  return `Left out of this batch (still verified): ${left.map((c) => `${displayKey(c.ticket)} (${c.branch})`).join(', ')}.`;
}

/**
 * What to say about a finished release.
 *
 * Kept apart from sending it so the wording is testable without running
 * anything, and so "what counts as a warning" is one decision in one place.
 */
export function describeRelease(o: {
  deployed?: boolean; confirmed?: boolean; alreadyLive?: boolean; integrated?: boolean;
  version?: string; tag?: string; merged: unknown[]; stopped?: string;
  blockedCycles?: number; blockKind?: 'branch' | 'dirty';
  hookFailure?: { hook: string; label: string; tail: string };
  composition?: GateComposition;
  isolation?: string;
  batchDeferral?: { left: MergeCandidate[] };
}, route: string, where?: { ship?: string; runner?: string }): Notification | null {
  // CREW-3006: a failure on one ship's host path is not a repository-wide block; say which ship.
  const shipNote = where?.ship
    ? `\n\nFailed on ship ${where.ship}${where.runner === 'sandbox' ? ' (sandbox runner, released on the host rather than from a release sandbox)' : ''}; other ships' releases of this repository are unaffected.`
    : '';
  if (o.integrated) {
    // Worth saying: something shipped, in the only sense this repo ships.
    return {
      level: 'ok',
      headline: `${route}: integrated ${o.version ?? o.merged.length + ' ticket(s)'}`,
      detail: 'merged to the base branch — this repo has no deploy step',
    };
  }
  if (o.deployed) {
    return {
      level: o.confirmed === false ? 'warn' : 'ok',
      headline: `${route}: released ${o.version ?? 'a new version'}`,
      detail: o.confirmed === false
        // Shipped, but the target never reported the new commit. Not a
        // failure — it may simply be slow — but not a clean success either.
        ? 'deploy ran, but the target did not confirm the new commit in time'
        : `${o.merged.length} ticket(s) shipped`,
    };
  }
  if (o.alreadyLive) return null;   // nothing shipped because nothing needed to
  const leftOut = leftOutLine(o.batchDeferral?.left);
  const aside = (o.isolation ? `\n\n${o.isolation}` : '') + (leftOut ? `\n\n${leftOut}` : '');
  if (o.stopped === 'tests failed') {
    return {
      level: 'fail',
      headline: gateFailureHeadlines(route)[0],
      detail: withHookTail(
        (o.composition
          ? `the target stays on the previous release\n\n${describeComposition(o.composition)}`
          : 'the target stays on the previous release') + aside,
        o.hookFailure,
      ),
      ...(o.composition ? { head: o.composition.head } : {}),
      ...(leftOut ? { leftOut } : {}),
    };
  }
  if (o.stopped === 'setup failed') {
    return {
      level: 'fail',
      headline: `${route}: release blocked — setup failed`,
      detail: withHookTail(
        `the setup hook failed in the release checkout; the target stays on the previous release${shipNote}`,
        o.hookFailure,
      ),
    };
  }
  if (o.stopped === 'deploy failed') {
    return {
      level: 'fail',
      headline: `${route}: deploy FAILED`,
      detail: withHookTail(
        'the version is merged to the base branch but not live — if the deploy target was the problem, run `crew deploy` to retry (do not re-release); if the merged code itself failed to build, fix forward on a ticket branch, and merging it clears the not-retrying guard',
        o.hookFailure,
      ),
    };
  }
  if (o.stopped === 'build failed') {
    return {
      level: 'fail',
      headline: gateFailureHeadlines(route)[1],
      detail: withHookTail(`the target stays on the previous release — nothing was deployed${aside}`, o.hookFailure),
      ...(leftOut ? { leftOut } : {}),
    };
  }
  // A dirty tree or a non-main checkout is normal for one cycle — someone is
  // mid-edit — and not worth interrupting anyone for. But it used to stay
  // silent no matter how long it persisted, and eight commits once sat
  // unreleased behind a single untracked file with nothing saying so
  // (ISSUE-174 made this loud in the log; a log line nobody was tailing
  // wasn't enough — this is what routes it through the same alert path as a
  // build/test/deploy failure once it has had more than one cycle to clear).
  if (o.blockedCycles && o.blockedCycles >= 2) {
    return {
      level: 'fail',
      headline: `${route}: release blocked — ${
        o.blockKind === 'branch' ? 'checkout is not on the base branch' : 'working tree is not clean'
      }`,
      detail: `${o.stopped ?? 'blocked'} (blocked ${o.blockedCycles} cycles running) — a person has to clear it`,
    };
  }

  // Everything else — nothing to release, merge-only, external mode, a dirty
  // tree that just started — is the normal state of most cycles and is not
  // worth interrupting anyone for.
  return null;
}

/**
 * Which failure headlines a release outcome proves are over (CREW-2211).
 *
 * The release is a pipeline — setup, tests, build, deploy — and each stage a
 * release got past is evidence that stage's failure alert is stale, even when
 * a later stage then failed: a tests-failed alert is recovered by a release
 * that went on to fail its build, but the build-failed alert is not. Only a
 * release that shipped (`deployed`/`integrated`) also clears the blocked-
 * checkout alerts. These are exactly the headlines `describeRelease` emits at
 * `level: 'fail'`, so the failure alert's exact-headline match finds them.
 */
export function recoveredFailureHeadlines(o: {
  deployed?: boolean; integrated?: boolean; stopped?: string;
  merged?: readonly unknown[]; version?: string; tag?: string;
}, route: string): string[] {
  const setup = `${route}: release blocked — setup failed`;
  const tests = `${route}: release blocked — tests failed`;
  const build = `${route}: build FAILED`;
  const deploy = `${route}: deploy FAILED`;
  if (o.deployed || o.integrated) {
    return [
      setup, tests, build, deploy,
      `${route}: release blocked — checkout is not on the base branch`,
      `${route}: release blocked — working tree is not clean`,
    ];
  }
  // CI-mode releases (`ci_auto`, `ci_manual`, `external`) set neither flag:
  // the base is pushed and tagged and CI deploys later. Merging and tagging
  // still prove every stage up to the deploy passed, so recover those — but
  // not the deploy headline, since a CI merge is no evidence a deploy worked
  // (CREW-3175).
  if (!o.stopped && o.merged?.length && o.version && o.tag) {
    return [
      setup, tests, build,
      `${route}: release blocked — checkout is not on the base branch`,
      `${route}: release blocked — working tree is not clean`,
    ];
  }
  switch (o.stopped) {
    case 'build failed':
    case 'deploy failed':
    case 'tag push failed':
      return o.stopped === 'deploy failed' ? [setup, tests, build] : [setup, tests];
    default:
      return [];
  }
}
