/**
 * A ship that keeps failing a release for reasons of its own steps back from the
 * board's release lock, so another ship on the route can release (CREW-4447).
 *
 * Two things count: the `setup` hook failing, and a `test`/`build` gate that
 * fails on the base with no branch found that fixes it. From the second such failure running the ship waits, longer
 * each time. The wait is only for what it failed on: a change to what is
 * waiting to be released (or to the base) is tried at once, and a release that
 * gets past the failure forgets the record. Nothing here needs a person.
 */

/** Failures running before the first wait. */
export const FAILURES_BEFORE_STAND_DOWN = 2;
/** The wait after the 2nd, 3rd, ... failure; the last one repeats. */
export const STAND_DOWN_MINUTES = [10, 20, 40, 60];

export interface StandDown {
  hook: 'setup' | 'test' | 'build';
  /** Failures running of this hook. */
  count: number;
  /** What was being released: the base and the verified tickets with their branch tips. */
  composition: string;
  /** ISO time the wait ends; absent while the count is below the threshold. */
  until?: string;
}

/** The parts of a release outcome that move the record. */
export interface BackoffOutcome {
  stopped?: string;
  deployed: boolean;
  integrated?: boolean;
  setupPassed?: boolean;
  unfixedGate?: 'test' | 'build';
}

export function standingDown(rec: StandDown | null, composition: string, nowMs: number): boolean {
  return !!rec?.until && rec.composition === composition && nowMs < Date.parse(rec.until);
}

/** What a finished release means for the record; `keep` when it never got far enough to say. */
export function settleBackoff(
  prev: StandDown | null, out: BackoffOutcome, composition: string, nowMs: number,
): { record: StandDown | null } | 'keep' {
  const hook = out.stopped === 'setup failed' ? 'setup' : out.unfixedGate;
  if (!hook) {
    const gotThrough = out.setupPassed || out.deployed || out.integrated
      || out.stopped === 'tests failed' || out.stopped === 'build failed';
    return gotThrough ? { record: null } : 'keep';
  }
  const count = (prev?.hook === hook ? prev.count : 0) + 1;
  const step = count - FAILURES_BEFORE_STAND_DOWN;
  const minutes = step < 0 ? undefined : STAND_DOWN_MINUTES[Math.min(step, STAND_DOWN_MINUTES.length - 1)];
  return {
    record: { hook, count, composition, ...(minutes ? { until: new Date(nowMs + minutes * 60_000).toISOString() } : {}) },
  };
}
