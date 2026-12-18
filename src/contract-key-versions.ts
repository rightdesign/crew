import { compareVersions } from './version-compare.ts';

/**
 * The crew release that introduced each repo-contract key added since
 * `minCrewVersion` exists (0.168.0; CREW-4963). A contract that uses one of
 * these keys without declaring a `minCrewVersion` at least that high is
 * refused outright by an older crew, with no way for that crew to say why, so
 * `crew doctor` tells the author which value to declare.
 *
 * Keys are dotted paths. An entry covers everything beneath it unless a more
 * specific entry says otherwise. Add a row in the same change that adds a key
 * to a list the loader accepts; `test/contract-key-versions.test.ts` fails when
 * an accepted key has neither a row here nor a place in its baseline.
 */
export const CONTRACT_KEY_INTRODUCED: Readonly<Record<string, string>> = {
  'release.pipeline': '0.172.0',
  'docs.styleGuideCopy': '0.176.0',
  'feedback': '0.192.0',
  'feedback.autoReviewers': '0.194.0',
  'release.footprintHolds': '0.203.0',
};

/** The dotted paths of every key `raw` sets, down to the second level (deeper keys are covered by their parent's entry). */
function usedPaths(raw: unknown): string[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    out.push(k);
    if (v && typeof v === 'object' && !Array.isArray(v)) for (const k2 of Object.keys(v as object)) out.push(`${k}.${k2}`);
  }
  return out;
}

/** The release that introduced `path`: its own entry, else the nearest parent's. */
export function introducedIn(path: string): string | undefined {
  for (let p = path; p; p = p.includes('.') ? p.slice(0, p.lastIndexOf('.')) : '') {
    const v = CONTRACT_KEY_INTRODUCED[p];
    if (v) return v;
  }
  return undefined;
}

const cmp = (a: string, b: string): number => compareVersions(a, b) ?? 0;

/** What a contract's keys need: the highest introducing release, and the keys that need more than `declared`. */
export interface MinVersionGap {
  /** The value `minCrewVersion` should be (the highest release among the keys the contract uses). */
  needed: string;
  /** The keys that need more than the contract declares. */
  keys: string[];
  /** What the contract declares, if anything. */
  declared?: string;
}

/**
 * Null when the contract declares a `minCrewVersion` that covers every key it
 * uses, or uses none of the table's keys.
 */
export function minVersionGap(raw: unknown, declared: string | undefined): MinVersionGap | null {
  let needed: string | undefined;
  const keys: string[] = [];
  for (const path of usedPaths(raw)) {
    const v = introducedIn(path);
    if (!v) continue;
    if (declared !== undefined && cmp(declared, v) >= 0) continue;
    // A used child always has its parent used too, so the keys with a row of their own name everything.
    if (path in CONTRACT_KEY_INTRODUCED) keys.push(path);
    if (!needed || cmp(v, needed) > 0) needed = v;
  }
  return needed ? { needed, keys, ...(declared !== undefined ? { declared } : {}) } : null;
}

/** What `crew doctor` says about a gap; one wording for the text report and `--json`. */
export function minVersionGapMessage(g: MinVersionGap): string {
  const uses = `${g.keys.join(', ')} ${g.keys.length === 1 ? 'needs' : 'need'} crew ${g.needed}`;
  return g.declared === undefined
    ? `the contract uses ${uses} and declares no minCrewVersion, so an older crew refuses the file with no hint that updating fixes it; declare minCrewVersion: "${g.needed}"`
    : `the contract uses ${uses} but declares minCrewVersion "${g.declared}"; declare minCrewVersion: "${g.needed}"`;
}
