/**
 * Runs the push probe for a route's repositories from the poll (CREW-5015), so
 * a refused push is raised, and cleared, with nobody running `crew doctor`.
 * A probe is a network round trip, so it is paced: hourly, or every five
 * minutes while the repository's item is open.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadRepoConfigTolerant, resolveRepoConfig } from './repo-config.ts';
import { rowSettingsFor, reposOf, type Route, type Ship } from './config.ts';
import { probePushAuth, type PushAuthResult } from './doctor-checks.ts';
import { forgeOfRemote, hasForgeToken } from './forges.ts';
import { originUrlOf } from './git.ts';
import { pushAuthAttention, pushAuthKey } from './push-auth.ts';
import { clearShipAttention, raiseShipAttention, type RaiseOptions } from './ship-attention.ts';

export const PUSH_PROBE_INTERVAL_MS = 60 * 60 * 1000;
export const PUSH_REPROBE_INTERVAL_MS = 5 * 60 * 1000;

export type RepoPushProbe = (o: { dir: string; repo: string }) => PushAuthResult;

/** The probe `crew doctor` runs, for one checkout of the route. */
function probeRepo(route: Route, ship: Ship): RepoPushProbe {
  return ({ dir, repo }) => {
    const { remote } = resolveRepoConfig(loadRepoConfigTolerant(dir), undefined, dir, rowSettingsFor(route, repo)).branch;
    const remoteUrl = originUrlOf(dir, remote);
    return probePushAuth({ dir, remote, remoteUrl, forge: forgeOfRemote(ship.forges, remoteUrl, (h) => hasForgeToken(ship.forges, h, ship.stateDir)) });
  };
}

function readTimes(file: string): Record<string, number> {
  try { return JSON.parse(readFileSync(file, 'utf8')) as Record<string, number>; } catch { return {}; }
}

/** Raises or clears `push_auth` for each repository that is due. `repo` with `force` probes that one now. */
export async function checkPushAuth(
  o: RaiseOptions & { route: Route; ship: Ship },
  opts: { repo?: string; force?: boolean; probe?: RepoPushProbe; now?: number } = {},
): Promise<void> {
  const now = opts.now ?? Date.now();
  const probe = opts.probe ?? probeRepo(o.route, o.ship);
  const file = join(o.ship.stateDir, '.push-probes.json');
  for (const target of reposOf(o.route)) {
    if (opts.repo && target.name !== opts.repo) continue;
    if (!existsSync(target.dir)) continue;
    const open = o.state.shipAttention().previous().some((i) => i.key === pushAuthKey(target.name));
    const id = `${o.route.route}:${target.name}`;
    const last = readTimes(file)[id] ?? 0;
    if (!opts.force && now - last < (open ? PUSH_REPROBE_INTERVAL_MS : PUSH_PROBE_INTERVAL_MS)) continue;
    let result: PushAuthResult;
    // An unreadable contract or checkout is reported where it is read.
    try { result = probe({ dir: target.dir, repo: target.name }); } catch { continue; }
    try { writeFileSync(file, JSON.stringify({ ...readTimes(file), [id]: now })); } catch { /* probes again next cycle */ }
    const att = pushAuthAttention(target.name, result);
    if (!att) continue;
    if ('raise' in att) await raiseShipAttention(o, att.raise);
    else clearShipAttention(o.state, att.clear);
  }
}
