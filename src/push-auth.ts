/**
 * A refused `git push` as a ship attention item (CREW-5015): the doctor probe's
 * result, classified, with a remedy a client can act on. One item per
 * repository, cleared when the probe next passes.
 */

import type { PushAuthResult } from './doctor-checks.ts';
import type { ShipAttentionItem } from './ship-attention.ts';
import type { PushCause, Remedy } from './remedy.ts';

export const pushAuthKey = (repo: string): string => `push_auth:${repo}`;

/** git or a forge saying the credential was refused or never offered, not that the network failed. */
export function isPushRefusal(text: string): boolean {
  return /Permission denied|Host key verification failed|Authentication failed|could not read (?:Username|Password)|terminal prompts disabled|Permission to \S+ denied|access denied|not allowed to push|write access to repository not granted|returned error: 40[13]|Repository not found|HTTP Basic: Access denied/i.test(text);
}

const CONDITION: Record<PushCause, string> = {
  ssh_key_missing: 'no SSH key that the host accepts is loaded',
  https_credential_missing: 'git has no HTTPS credential the host accepts',
  forge_token_missing: 'there is no forge token',
  forge_token_read_only: 'the forge token is read-only',
  forge_token_refused: 'the forge token was refused',
};

function remedyFor(cause: PushCause, repo: string, host: string | undefined, hint: string): Remedy {
  const at = { repo, cause, detail: hint, ...(host ? { host } : {}) };
  const forge = (sub: 'set' | 'rotate') => (host ? { command: ['crew', 'forge', sub, host] } : {});
  switch (cause) {
    case 'ssh_key_missing': return { action: 'load_ssh_key', ...at };
    case 'https_credential_missing': return { action: 'git_sign_in', ...at };
    case 'forge_token_missing': return { action: 'set_forge_token', ...at, ...forge('set') };
    default: return { action: 'rotate_forge_token', ...at, ...forge('rotate') };
  }
}

/**
 * What a probe means for the ship: raise, clear, or null when it says nothing
 * (skipped, or a failure that is not a refusal, such as no network).
 */
export function pushAuthAttention(
  repo: string, result: PushAuthResult, nowIso = new Date().toISOString(),
): { raise: ShipAttentionItem } | { clear: string } | null {
  if (result.state === 'ok') return { clear: pushAuthKey(repo) };
  if (result.state !== 'failed' || !result.cause) return null;
  return {
    raise: {
      kind: 'push_auth', key: pushAuthKey(repo), since: nowIso,
      message: `${repo}: git push is refused because ${CONDITION[result.cause]}. Resumes automatically once a push is accepted`,
      remedy: remedyFor(result.cause, repo, result.host, result.hint),
      blocks: { scope: 'route', repo },
    },
  };
}
