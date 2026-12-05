/**
 * Repository settings held on the tracker's `Repos` row (CREW-4260): which
 * columns crew reads, and what it accepts in them. See docs/REPO_SPEC.md
 * "Settings from the Issues app".
 *
 * The list below is closed on purpose. Hooks, the shell and everything under
 * `sandbox` (network allowances included) run commands on every ship working a
 * repository, so they are never read from a row, whatever columns it has.
 *
 * Imports from repo-config.ts are used inside functions only: that module
 * imports this one back.
 */
import { MATCHES, MODES, PROVIDERS, VERSIONINGS, type CiProvider, type ReleaseMode, type VerifyMatch, type Versioning } from './repo-config.ts';
import { PLATFORM_REQUIREMENTS, isPlatformRequirement, type PlatformRequirement } from './platform.ts';

/** What each accepted setting is once read. */
export interface RepoRowValues {
  platform?: PlatformRequirement;
  releaseMode?: ReleaseMode;
  ciProvider?: CiProvider;
  versioning?: Versioning;
  versionFiles?: string[];
  changelogPath?: string;
  verifyMatch?: VerifyMatch;
  verifyTimeoutSeconds?: number;
  verifyIntervalSeconds?: number;
  branchBase?: string;
  branchName?: string;
  branchPush?: string;
  branchRemote?: string;
  branchLowercase?: boolean;
  worktreePrefix?: string;
  worktreeCopy?: string[];
  triagePolicyPath?: string;
  designGuidePath?: string;
  styleGuideCopyPath?: string;
}

export type RepoRowKey = keyof RepoRowValues;

/** One row's non-empty cells as the tracker returned them, keyed by setting rather than column. */
export type RepoRowCells = Partial<Record<RepoRowKey, unknown>>;

/** A cell crew cannot accept; the setting falls through as though the cell were empty. */
export interface RepoRowProblem {
  /** The setting as `.crew.yaml` and provenance name it, e.g. `release.mode`. */
  setting: string;
  value: string;
  reason: string;
}

/** A setting both the row and the repository's file state, with different values; the file's is in effect. */
export interface RepoRowDifference {
  /** The setting as `.crew.yaml` and provenance name it, e.g. `release.mode`. */
  setting: string;
  /** What the app holds, as shown to a person. */
  appValue: string;
  /** What the file states, as shown to a person. */
  fileValue: string;
}

type Parsed<T> = { value: T } | { reason: string };

const text = (raw: unknown): string => String(raw).trim();

const choice = <T extends string>(allowed: () => readonly T[]) => (raw: unknown): Parsed<T> => {
  const v = text(raw).toLowerCase();
  const list = allowed();
  return (list as readonly string[]).includes(v) ? { value: v as T } : { reason: `must be one of ${list.join('|')}` };
};

const positive = (raw: unknown): Parsed<number> => {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? { value: n } : { reason: 'must be a positive number' };
};

const yesNo = (raw: unknown): Parsed<boolean> => {
  const v = text(raw).toLowerCase();
  return v === 'true' || v === 'false' ? { value: v === 'true' } : { reason: 'must be yes or no' };
};

/** Why `path` is not a path inside the repository, or null when it is. */
export function repoPathProblem(path: string): string | null {
  const outside = /^([/\\~]|[A-Za-z]:)/.test(path) || path.split(/[/\\]/).includes('..') || /[\u0000-\u001f]/.test(path);
  return outside ? 'must be a path inside the repository' : null;
}

const path = (raw: unknown): Parsed<string> => {
  const v = text(raw);
  const problem = repoPathProblem(v);
  return problem ? { reason: problem } : { value: v };
};

/** One item per line; blank lines are ignored. One bad item refuses the whole cell. */
const paths = (raw: unknown): Parsed<string[]> => {
  const items = String(raw).split('\n').map((l) => l.trim()).filter((l) => l !== '');
  const bad = items.find((i) => repoPathProblem(i) !== null);
  return bad ? { reason: `"${bad}" must be a path inside the repository` } : { value: items };
};

// These reach git as arguments and a brief as text, so the alphabet is narrow.
const REF = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/+@-]+$/;
const ref = (raw: unknown): Parsed<string> => {
  const v = text(raw);
  return REF.test(v) ? { value: v } : { reason: 'is not a usable git branch or remote name' };
};

const template = (raw: unknown): Parsed<string> => {
  const v = text(raw);
  if (!/\{(key|number|slug|tag|issue)\}/.test(v)) {
    return { reason: 'names no per-ticket placeholder ({key} {number} {slug} {tag} {issue})' };
  }
  return REF.test(v.replace(/\{(key|number|slug|role|prefix|tag|issue)\}/g, 'x')) ? { value: v } : { reason: 'is not a usable branch name template' };
};

const prefix = (raw: unknown): Parsed<string> => {
  const v = text(raw);
  return /^[A-Za-z0-9._-]+$/.test(v) ? { value: v } : { reason: 'must be a directory name prefix with no path separator or spaces' };
};

interface RowSetting<K extends RepoRowKey = RepoRowKey> {
  key: K;
  setting: string;
  parse: (raw: unknown) => Parsed<NonNullable<RepoRowValues[K]>>;
}

const s = <K extends RepoRowKey>(key: K, setting: string, parse: RowSetting<K>['parse']): RowSetting => ({ key, setting, parse }) as RowSetting;

/** Every setting a row can hold. Default column names are in tracker-interface.ts (`repos.<key>`). */
export const REPO_ROW_SETTINGS: readonly RowSetting[] = [
  s('platform', 'platform', (raw) => {
    const v = text(raw).toLowerCase();
    return isPlatformRequirement(v) ? { value: v } : { reason: `must be one of ${PLATFORM_REQUIREMENTS.join('|')}` };
  }),
  s('releaseMode', 'release.mode', choice(() => MODES)),
  s('ciProvider', 'release.ci.provider', choice(() => PROVIDERS)),
  s('versioning', 'release.versioning', choice(() => VERSIONINGS)),
  s('versionFiles', 'release.versionFiles', paths),
  s('changelogPath', 'release.changelog', path),
  s('verifyMatch', 'release.verify.match', choice(() => MATCHES)),
  s('verifyTimeoutSeconds', 'release.verify.timeoutSeconds', positive),
  s('verifyIntervalSeconds', 'release.verify.intervalSeconds', positive),
  s('branchBase', 'branch.base', ref),
  s('branchName', 'branch.name', template),
  s('branchPush', 'branch.push', template),
  s('branchRemote', 'branch.remote', ref),
  s('branchLowercase', 'branch.lowercase', yesNo),
  s('worktreePrefix', 'worktrees.prefix', prefix),
  s('worktreeCopy', 'worktrees.copy', paths),
  s('triagePolicyPath', 'docs.triagePolicy', path),
  s('designGuidePath', 'docs.designGuide', path),
  s('styleGuideCopyPath', 'docs.styleGuideCopy', path),
];

/** The sentence `doctor` prints for a refused cell, in text and `--json` alike. */
export function formatRowProblem(repo: string, p: RepoRowProblem): string {
  return `Repos row for ${repo}: ${p.setting} "${p.value.replace(/\s*\n\s*/g, ', ')}" ${p.reason}; ignored`;
}

/** The sentence `doctor` prints for a difference, in text and `--json` alike. */
export function formatRowDifference(repo: string, d: RepoRowDifference): string {
  return `${repo}: ${d.setting} is ${d.appValue} in the Issues app but ${d.fileValue} in its .crew.yaml; the file's value is in effect`;
}

/** Settings whose value is one of a fixed set, so letter case is not a difference. */
const CHOICES = new Set<RepoRowKey>(['platform', 'releaseMode', 'ciProvider', 'versioning', 'verifyMatch']);
/** Settings that are a set of paths, so their order is not a difference. */
const SETS = new Set<RepoRowKey>(['versionFiles', 'worktreeCopy']);

const show = (v: unknown): string => {
  if (v === undefined || v === null || (Array.isArray(v) && v.length === 0)) return 'none';
  return Array.isArray(v) ? v.join(', ') : String(v);
};

/**
 * Whether the row's value and the file's name the same thing: choices ignore
 * letter case, lists of paths ignore order, text ignores surrounding space,
 * and a missing yes/no is "no".
 */
function sameSetting(key: RepoRowKey, a: unknown, b: unknown): boolean {
  const norm = (v: unknown): string => {
    if (key === 'branchLowercase') return String(v === true);
    if (SETS.has(key)) return JSON.stringify((Array.isArray(v) ? v : []).map((i) => String(i).trim()).sort());
    if (v === undefined || v === null) return '';
    const t = String(v).trim();
    return CHOICES.has(key) ? t.toLowerCase() : t;
  };
  return norm(a) === norm(b);
}

/** The difference between a row's accepted value and the file's, or undefined when they agree. */
export function rowDifference(key: RepoRowKey, setting: string, appValue: unknown, fileValue: unknown): RepoRowDifference | undefined {
  if (sameSetting(key, appValue, fileValue)) return undefined;
  return { setting, appValue: show(appValue), fileValue: show(fileValue) };
}

/** An empty or null cell means "not set". */
const isEmpty = (v: unknown): boolean => v === undefined || v === null || String(v).trim() === '';

/**
 * The non-empty setting cells of one `Repos` row, read through the mapped
 * column names. Undefined when there are none, which is also what a table
 * without these columns yields.
 */
export function repoRowCells(row: object, columns: Record<RepoRowKey, string>): RepoRowCells | undefined {
  const cells: RepoRowCells = {};
  for (const { key } of REPO_ROW_SETTINGS) {
    const v = (row as Record<string, unknown>)[columns[key]];
    if (!isEmpty(v)) cells[key] = v;
  }
  return Object.keys(cells).length > 0 ? cells : undefined;
}

/** Validate the cells: what crew will use, and what it refused. */
export function parseRowCells(cells: RepoRowCells | undefined): { values: RepoRowValues; problems: RepoRowProblem[] } {
  const values: Record<string, unknown> = {};
  const problems: RepoRowProblem[] = [];
  for (const { key, setting, parse } of REPO_ROW_SETTINGS) {
    const raw = cells?.[key];
    if (isEmpty(raw)) continue;
    const got = parse(raw);
    if ('reason' in got) problems.push({ setting, value: String(raw), reason: got.reason });
    else if (!Array.isArray(got.value) || got.value.length > 0) values[key] = got.value;
  }
  return { values: values as RepoRowValues, problems };
}
