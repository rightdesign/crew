/**
 * What would resolve an attention item or a doctor problem, and what is stopped
 * while it is open (CREW-4035, EPIC-107 Map §2). The structured form is the
 * contract with clients; a message describes the condition only, and the
 * command line prints its own hint derived from the remedy. The assignment per
 * kind is listed in `docs/remedies.md`.
 */

/** A closed list. A client that meets an action it does not know shows the message and offers nothing. */
export const REMEDY_ACTIONS = [
  'sign_in', 'reconnect', 'pick_seat', 'locate_tool', 'vendor_login', 'install_scheduler', 'needs_admin', 'none',
] as const;

export type RemedyAction = (typeof REMEDY_ACTIONS)[number];

export interface Remedy {
  action: RemedyAction;
  route?: string;
  repo?: string;
  role?: string;
  tool?: string;
  toolchain?: string;
  /**
   * On `needs_admin`, what has to be done, in words that can be passed on. On
   * any other action, the hint a terminal user is given instead of the default.
   */
  detail?: string;
  /**
   * CREW-4963: updating crew may resolve this, for a client that can offer an
   * update without reading message text. `required`: the condition is known to
   * need a newer crew (a contract or the workspace floor says so). `possible`:
   * it is a refusal a newer crew would not make, but the file may also simply
   * be wrong. Beside `action` rather than a new action, because an older client
   * ignores a field it does not know and would ignore a new action just the same.
   */
  crewUpdate?: 'required' | 'possible';
}

export interface BlockedSeat { route: string; role: string }

export interface Blocks {
  scope: 'ship' | 'route' | 'seat' | 'release';
  route?: string;
  role?: string;
  repo?: string;
  /** CREW-4040: every seat stopped, when one condition stops several. */
  seats?: BlockedSeat[];
}

/** The hint the command line prints after a message; empty when there is nothing to say. */
export function remedyHint(r: Remedy | undefined): string {
  if (!r) return '';
  if (r.detail) return r.detail;
  const connect = `run \`crew connect${r.route ? ` ${r.route}` : ''}\``;
  switch (r.action) {
    // CREW-4482: a plain connect reuses the stored key, so only `--sign-in` replaces a refused one.
    case 'sign_in': return r.route ? `${connect.slice(0, -1)} --sign-in\`` : `${connect} and sign in`;
    case 'reconnect': return connect;
    case 'pick_seat': return `${connect} to pick a seat`;
    case 'locate_tool': return `add the directory holding ${r.tool ? `\`${r.tool}\`` : 'it'} to ship.extraPath in crew.yaml`;
    case 'vendor_login': return `sign ${r.toolchain ?? 'the toolchain'} in again on this machine`;
    case 'install_scheduler': return 'run `crew install`';
    case 'needs_admin': return 'ask a workspace admin';
    default: return '';
  }
}

/** `message — hint`, or the message alone. */
export function withHint(message: string, r: Remedy | undefined): string {
  const hint = remedyHint(r);
  return hint ? `${message.replace(/\.$/, '')} — ${hint}` : message;
}

/** Where a trailing instruction starts: `— run \``, `; re-run \``, `(run \``. */
const HINT_START = /(?:\s+—\s+|;\s+|,\s+|\s+\()((?:re-)?run `)/i;

/** Separates a text whose tail is a command instruction into the condition and the instruction. */
export function splitHint(text: string): { message: string; hint?: string } {
  const m = HINT_START.exec(text);
  if (!m) return { message: text };
  let hint = text.slice(m.index + m[0].length - m[1]!.length);
  if (m[0].includes('(')) hint = hint.replace(/\)(?=[^)]*$)/, '');
  return { message: text.slice(0, m.index), hint };
}

/**
 * The condition alone, for text crew did not write for this purpose (an error
 * message, a stored item from an older crew). Whatever instruction survives the
 * split loses its verb, so no message tells a reader to run crew.
 */
export function stripCommandHint(text: string): string {
  const { message, hint } = splitHint(text);
  const kept = hint && !/crew/.test(hint) ? text : message;
  return kept.replace(/\b(?:re-)?run (`crew\b)/gi, '$1');
}
