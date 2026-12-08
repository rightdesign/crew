/**
 * Doctor's attribution check (CREW-4240, EPIC-111 Map §3). A ticket is
 * attributed to a person through the Operator column on Issues, which crew
 * fills from this machine's operator Crew row, and only when that row is a
 * person's (its User set; see `Tracker.stampableOperator`). `crew connect`
 * can leave the machine without one of those quietly, and from then on every
 * ticket filed here has no Operator. This reports it.
 *
 * Three cases, each its own finding with its remedy. None blocks a cycle:
 * seats keep working and tickets are filed without an Operator. Nothing is
 * stored, so a finding clears on the next run once the row is in order.
 * Skipped silently when the route's Issues table has no Operator column.
 *
 * Only a definite 404 means the row is gone; any other failed read is
 * `unknown`, raises nothing and counts as neither passed nor skipped.
 */

import type { Route } from './config.ts';
import type { DoctorProblem } from './doctor-problems.ts';
import type { CrewRowReader } from './seat-missing.ts';

export type OperatorAttribution =
  | { state: 'skipped' | 'passed' | 'unknown' }
  | { state: 'raised'; problem: DoctorProblem };

export const OPERATOR_NONE_KEY = 'operator_missing';
export const OPERATOR_ROW_GONE_KEY = 'operator_row_missing';
export const OPERATOR_NO_USER_KEY = 'operator_row_no_user';

/**
 * `read` returns the row, or null on a 404, and throws on any other failure
 * (the same contract as `Tracker.crewRow`). `userColumn` is the Crew column
 * that links a row to a person (`contract.crew.userId`).
 */
export async function operatorAttribution(o: {
  route: Route;
  /** Issues has the Operator column (`Authorship.issueOperator`). */
  columnPresent: boolean;
  userColumn: string;
  read: CrewRowReader;
}): Promise<OperatorAttribution> {
  if (!o.columnPresent) return { state: 'skipped' };
  const name = o.route.route;
  const id = o.route.resolved?.operator;
  const raise = (kind: string, message: string, action: 'sign_in' | 'reconnect', detail: string): OperatorAttribution =>
    ({ state: 'raised', problem: { severity: 'attention', kind, route: name, message, remedy: { action, route: name, detail } } });
  if (!id) {
    return raise(
      OPERATOR_NONE_KEY,
      `route ${name}: this machine has no operator, so tickets filed from it carry no Operator`,
      'sign_in',
      'run `crew connect` signed in as the person who owns the machine',
    );
  }
  let row: unknown | null;
  try {
    row = await o.read(id);
  } catch {
    return { state: 'unknown' };
  }
  if (row === null) {
    return raise(
      OPERATOR_ROW_GONE_KEY,
      `route ${name}: the operator's Crew row ${id} no longer exists, so tickets filed from this machine carry no Operator`,
      'reconnect',
      'run `crew connect` to create it again',
    );
  }
  const r = row as Record<string, unknown>;
  if (!r[o.userColumn] || r.agent_id) {
    const label = typeof r.name === 'string' && r.name ? `${r.name} (${id})` : id;
    return raise(
      OPERATOR_NO_USER_KEY,
      `route ${name}: the operator's Crew row ${label} has no User, so tickets filed from this machine carry no Operator`,
      'reconnect',
      `run \`crew connect\`; if it reports it cannot link the row, ask a workspace admin to set User on the Crew row ${label}`,
    );
  }
  return { state: 'passed' };
}
