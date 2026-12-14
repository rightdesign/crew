/**
 * Automatic persona and skill sync (CREW-4859).
 *
 * A crew release that adds or changes a file under `prompts/` reaches a
 * workspace only through `crew agents sync`. This cycle step does that sync
 * when crew's own files differ from what it last looked at for the route, so
 * the check is a local hash compare and costs no request on an ordinary cycle.
 *
 * It does exactly what a plain `crew agents sync` (no `--force`) does: a row
 * with "Customize prompt" on is not written, a row a person edited is reported
 * as diverged and left alone, and the compare-and-swap on `updated_at` covers
 * two ships writing at once. It is skipped quietly for a key that is not a
 * workspace admin (the rows are used as the workspace has them).
 *
 * A ship never writes older text back: the version that last checked a route is
 * remembered per route, and a crew older than it does nothing. The tracker
 * keeps no version beside a persona or skill row, so this is the one ship's own
 * knowledge; a ship that has never synced the route cannot tell that another
 * ship, on a newer crew, already did. `autoSyncAgents: false` on the ship or the
 * route turns the step off.
 *
 * A failure is remembered against the files' signature and not retried until
 * they change or `crew connect` succeeds (`attemptRepair`).
 */

import { createHash } from 'node:crypto';
import { ROLE_NAMES, type Route } from './config.ts';
import { isAdminRole, personaDefaultPrompt } from './agents.ts';
import { runAgentsSync } from './agents-sync-run.ts';
import { listLocalSkills } from './skills.ts';
import { attemptRepair, selfRepairItem, settleCondition, type RepairContext } from './self-repair.ts';
import { raiseShipAttention } from './ship-attention.ts';
import { sentVersion } from './crew-floor.ts';
import { compareVersions } from './version-compare.ts';

const CONDITION = 'agents_sync';
const DIVERGED = 'agents_sync_diverged';

/** A hash of every persona brief and skill file crew would write for the route. */
export function promptFilesSignature(route: Route): string {
  const h = createHash('sha256');
  for (const role of ROLE_NAMES) {
    let text = '';
    try { text = personaDefaultPrompt(route.promptsDir, role); } catch { /* a role the set does not carry */ }
    h.update(`persona:${role}\0${text}\0`);
  }
  for (const s of listLocalSkills(route.promptsDir)) {
    h.update(`skill:${s.name}\0${s.description}\0${s.prompt}\0${s.trigger ?? ''}\0${s.persona ?? ''}\0`);
  }
  return h.digest('hex').slice(0, 16);
}

export function autoSyncEnabled(route: Route, ship: { autoSyncAgents?: boolean }): boolean {
  return route.autoSyncAgents ?? ship.autoSyncAgents ?? true;
}

export async function repairAgentRows(o: RepairContext): Promise<void> {
  const { route, ship, state } = o;
  const name = route.route;
  if (!route.resolved || !route.promptsDir || !autoSyncEnabled(route, ship)) return;
  let signature: string;
  try { signature = promptFilesSignature(route); } catch { return; }
  const version = sentVersion(ship);
  const ledger = state.agentSync().previous();
  const seen = ledger[name];
  if (seen?.signature === signature) return;
  // Older than the crew that last looked: its files may be the older text.
  if (seen?.version && version && (compareVersions(version, seen.version) ?? 0) < 0) return;
  const remember = () => state.agentSync().persist({ ...state.agentSync().previous(), [name]: { signature, version } });
  if (!isAdminRole(route.resolved.role)) { remember(); return; }

  const done: string[] = [];
  const diverged: string[] = [];
  let readOnly = false;
  await attemptRepair(o, {
    condition: CONDITION, signature,
    get what() { return `the workspace’s agents and skills (${done.join(', ')})`; }, cause: 'crew’s own prompt files were ahead of them',
    failure: 'the workspace’s agents and skills are behind crew’s files and could not be synced',
    quiet: () => done.length === 0,
    run: async () => {
      const r = await runAgentsSync(route, { userAgent: ship.userAgent, stateDir: ship.stateDir, say: () => {}, warn: () => {} });
      readOnly = r.readOnly;
      for (const p of r.personaResult.outcomes) {
        if (p.action === 'created' || p.action === 'updated') done.push(`${p.action} ${p.role}`);
        if (p.action === 'diverged') diverged.push(p.role);
      }
      for (const s of r.skillResult?.outcomes ?? []) {
        if (s.action === 'created' || s.action === 'updated') done.push(`${s.action} skill ${s.name}`);
        if (s.action === 'diverged') diverged.push(s.name);
      }
      remember();
    },
  });
  if (readOnly) return;
  if (diverged.length > 0) {
    await raiseShipAttention(o, selfRepairItem(name, DIVERGED,
      `these agents and skills have edits in the workspace and were not overwritten: ${diverged.join(', ')}`,
      { action: 'needs_admin', route: name, detail: 'review each row in the app; a forced sync replaces it with crew’s text' }));
  } else {
    settleCondition(state, name, DIVERGED);
  }
}
