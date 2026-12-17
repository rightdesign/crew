/**
 * `crew connect <workspace>[/<project>] --sign-in` (CREW-4482): after a fresh
 * device approval, make every configured route of that workspace use the new key.
 *
 * Writing the keychain session is not enough on its own: `resolveApiKey` takes
 * a route's `apiKey` first, then its `apiKeyFile`, then `CREW_API_KEY`, and the
 * keychain only when none of those answers (`hydrateApiKeys`). So a route that
 * names its key somewhere has that place updated, without touching what a route
 * of another workspace or host reads:
 *
 *   keychain, stored      nothing to do
 *   apiKey (own or ship)  the route's own `apiKey` in crew.yaml
 *   apiKeyFile            the `apiKeyVar` line of that file, when only this workspace reads it
 *   anything else         a key file of the route's own (a shared file, `CREW_API_KEY`,
 *                         or a new key the keychain would not take)
 */

import { fullRouteName } from './argv.ts';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isMap, isScalar, isSeq, parseDocument } from 'yaml';
import { apiKeyPathFor, credentialSource, loadConfig, type Route } from './config.ts';
import { replaceFileKeepingMode } from './connect-append.ts';

export interface SignInKeysResult {
  /** One line per file changed. */
  changed: string[];
  /** Routes that still name the old key, with why. */
  failed: Array<{ route: string; reason: string }>;
}

const OWN_VAR = 'CREW_API_KEY';

/** `text` with the given keys set on the route's own entry under `routes:`; comments are kept. */
function setRouteKeys(text: string, route: string, values: Record<string, string>): string {
  const doc = parseDocument(text);
  const routes = isMap(doc.contents) ? doc.contents.get('routes', true) : undefined;
  const entry = isSeq(routes) ? routes.items.find((i) => isMap(i) && fullRouteName(String(i.get('route'))) === route) : undefined;
  if (!isMap(entry)) throw new Error(`no routes: entry for ${route}`);
  for (const [key, value] of Object.entries(values)) {
    const node = entry.get(key, true);
    // Assigning to the existing scalar keeps its trailing comment.
    if (isScalar(node)) node.value = value;
    else entry.set(key, value);
  }
  return doc.toString({ lineWidth: 0 });
}

export function applySignInKey(o: {
  /** The routes of the workspace that was signed in. */
  targets: Route[];
  /** Every configured route, to tell whether a key file is shared. */
  routes: Route[];
  apiKey: string;
  keychainStored: boolean;
  crewHome: string;
  configFile: string;
  stateDir: string;
}): SignInKeysResult {
  const out: SignInKeysResult = { changed: [], failed: [] };
  const editConfig = (route: string, values: Record<string, string>) => {
    const text = setRouteKeys(readFileSync(o.configFile, 'utf8'), route, values);
    loadConfig(o.crewHome, o.configFile, { text, allowNoRoutes: true });
    replaceFileKeepingMode(o.configFile, text);
    out.changed.push(`updated the key of ${route} in ${o.configFile}`);
  };
  const ownKeyFile = (route: string) => {
    const file = apiKeyPathFor(o.stateDir, route);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${OWN_VAR}=${o.apiKey}\n`, { mode: 0o600 });
    editConfig(route, { apiKeyFile: file, apiKeyVar: OWN_VAR });
  };
  for (const r of o.targets) {
    try {
      const source = credentialSource(r);
      if (source === 'inline') editConfig(r.route, { apiKey: o.apiKey });
      else if (source === 'apiKeyFile') {
        const shared = o.routes.some((x) => !o.targets.includes(x) && x.apiKeyFile === r.apiKeyFile && x.apiKeyVar === r.apiKeyVar);
        if (shared) ownKeyFile(r.route);
        else if (existsSync(r.apiKeyFile!)) {
          const line = new RegExp(`^${r.apiKeyVar}=.*$`, 'gm');
          const text = readFileSync(r.apiKeyFile!, 'utf8').replace(line, () => `${r.apiKeyVar}=${o.apiKey}`);
          replaceFileKeepingMode(r.apiKeyFile!, text);
          out.changed.push(`updated the key in ${r.apiKeyFile}`);
        }
      } else if (source === 'CREW_API_KEY' || !o.keychainStored) ownKeyFile(r.route);
    } catch (e) {
      out.failed.push({ route: r.route, reason: (e as Error).message.split('\n')[0]! });
    }
  }
  return out;
}
