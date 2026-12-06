/**
 * A repository's style guide as one Markdown document an agent can read
 * (CREW-4263).
 *
 * The guide lives in four tracker tables; a `Repos` row names the one a
 * repository follows. Before a run on such a repository crew assembles the
 * guide under its state directory, outside every checkout, one directory per
 * guide per route:
 *
 *   <stateDir>/style-guides/<route>/<guide id>/guide.md
 *   <stateDir>/style-guides/<route>/<guide id>/images/…
 *   <stateDir>/style-guides/<route>/<guide id>.error.json   (last build failed)
 *
 * The guide's `content_changed_at` is the only freshness test: an up-to-date
 * document costs one read of the guide's own row and none of the other tables.
 * A build happens in a scratch directory and is swapped in whole, so a failure
 * leaves the previous document as it was.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { routeSlug, type Route } from './config.ts';
import { resolveContract, type Contract } from './contract.ts';

export type StyleGuideRow = Record<string, unknown> & { id: string };

export type StyleGuideImageTable = 'styleGuides' | 'styleGuideExamples';

/** The tracker reads a build makes. `guide` is null for a row that no longer exists; everything else throws. */
export interface StyleGuideSource {
  guide(id: string): Promise<StyleGuideRow | null>;
  tokens(guideId: string): Promise<StyleGuideRow[]>;
  entries(guideId: string): Promise<StyleGuideRow[]>;
  examples(entryIds: string[]): Promise<StyleGuideRow[]>;
  image(table: StyleGuideImageTable, column: string, recordId: string): Promise<{ name: string; bytes: Uint8Array }>;
}

export type StyleGuideColumns = Pick<Contract, 'styleGuides' | 'styleGuideTokens' | 'styleGuideEntries' | 'styleGuideExamples'>;

export const STYLE_GUIDE_FILE = 'guide.md';
const UNRESOLVED = '—';

export const styleGuideRoot = (stateDir: string, route: string): string => join(stateDir, 'style-guides', routeSlug(route));
export const styleGuidePath = (root: string, guideId: string): string => join(root, guideId, STYLE_GUIDE_FILE);

/** Record ids become directory names, so only a plain one is accepted. */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

// ---- values ---------------------------------------------------------------

const text = (v: unknown): string => (v === null || v === undefined ? '' : String(v).trim());
const oneLine = (v: unknown): string => text(v).replace(/\s*\r?\n\s*/g, ' ');
/** A choice value as words: `text_style` and `Text style` are both `text style`. */
const choice = (v: unknown): string => text(v).toLowerCase().replace(/[_-]+/g, ' ');

/** The record ids of a reference or file cell: one id, a list, or expanded `{ id }` objects. */
function ids(v: unknown): string[] {
  const list = Array.isArray(v) ? v : [v];
  return list.map((x) => text(x && typeof x === 'object' ? (x as { id?: unknown }).id : x)).filter((x) => x !== '');
}

/** By `position` (unset last), then by id so a tie never reorders between builds. */
function byPosition(column: string): (a: StyleGuideRow, b: StyleGuideRow) => number {
  const at = (r: StyleGuideRow): number => (text(r[column]) === '' || Number.isNaN(Number(r[column])) ? Infinity : Number(r[column]));
  return (a, b) => (at(a) === at(b) ? a.id.localeCompare(b.id) : at(a) - at(b));
}

// ---- Markdown -------------------------------------------------------------

/** A fenced block whose fence is longer than any run of backticks inside it; the content is untouched. */
function fenced(content: string): string {
  const longest = Math.max(0, ...[...content.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}\n${content}${content.endsWith('\n') ? '' : '\n'}${fence}`;
}

function code(v: unknown): string {
  const s = oneLine(v);
  return s.includes('`') ? `\`\` ${s} \`\`` : `\`${s}\``;
}

/** Author Markdown placed under a heading of `level`: its own headings move below it, fenced code is left alone. */
function nested(markdown: unknown, level: number): string {
  const body = text(markdown).replace(/\r\n/g, '\n');
  let fence: string | null = null;
  const lines = body.split('\n');
  const levels = [] as number[];
  for (const line of lines) {
    const f = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (f) { if (!fence) fence = f; else if (f.startsWith(fence)) fence = null; levels.push(0); continue; }
    levels.push(fence ? 0 : (/^(#{1,6})\s/.exec(line)?.[1]!.length ?? 0));
  }
  const used = levels.filter((n) => n > 0);
  const shift = used.length > 0 ? Math.max(0, level + 1 - Math.min(...used)) : 0;
  return lines.map((line, i) => (levels[i]! > 0 ? `${'#'.repeat(Math.min(6, levels[i]! + shift))}${line.slice(levels[i]!)}` : line)).join('\n');
}

const labelled = (label: string, value: unknown): string => (text(value) === '' ? '' : `${label}: ${oneLine(value)}`);
const blocks = (parts: string[]): string => parts.filter((p) => p !== '').join('\n\n');

// ---- rendering ------------------------------------------------------------

/** What became of each image id: its path beside the document, or why it is not there. */
export type StyleGuideImages = ReadonlyMap<string, string | null>;

export interface StyleGuideData {
  guide: StyleGuideRow;
  tokens: StyleGuideRow[];
  entries: StyleGuideRow[];
  examples: StyleGuideRow[];
}

function image(id: string, alt: string, images: StyleGuideImages): string {
  const path = images.get(id);
  return path ? `![${alt.replace(/[[\]\n]/g, ' ')}](${path})` : `Image ${id} is unavailable.`;
}

function tokenLine(kind: string, row: StyleGuideRow, c: Contract['styleGuideTokens']): string {
  const name = `- **${oneLine(row[c.label]) || oneLine(row[c.tokenName]) || UNRESOLVED}**`;
  const token = text(row[c.tokenName]) === '' ? '' : ` (${code(row[c.tokenName])})`;
  const usage = oneLine(row[c.usage]);
  if (kind === 'text style') {
    const recipe = text(row[c.recipe]);
    const detail = [
      recipe === '' ? '' : recipe.includes('\n') ? `  - Recipe:\n\n${fenced(recipe).replace(/^/gm, '    ')}` : `  - Recipe: ${code(recipe)}`,
      text(row[c.sampleText]) === '' ? '' : `  - Sample: ${oneLine(row[c.sampleText])}`,
      usage === '' ? '' : `  - Usage: ${usage}`,
    ].filter((l) => l !== '');
    return [name, ...detail].join('\n');
  }
  const values = kind === 'color'
    ? [text(row[c.lightValue]) && `light ${code(row[c.lightValue])}`, text(row[c.darkValue]) && `dark ${code(row[c.darkValue])}`]
    // A measure or icon rule; `light_value` is where one was kept before the app had `value` (CREW-4298).
    : [[row[c.value], row[c.lightValue]].filter((v) => text(v) !== '').map(code)[0]];
  const shown = values.filter(Boolean).join(', ');
  return `${name}${token}${shown ? ` — ${shown}` : ''}${usage ? `. ${usage}` : ''}`;
}

/** One token section: group headings in the order their first token appears. */
function tokenSection(kind: string, rows: StyleGuideRow[], c: Contract['styleGuideTokens']): string {
  const groups = new Map<string, string[]>();
  for (const row of rows.filter((r) => choice(r[c.kind]) === kind).sort(byPosition(c.position))) {
    const group = oneLine(row[c.group]);
    groups.set(group, [...(groups.get(group) ?? []), tokenLine(kind, row, c)]);
  }
  // Ungrouped tokens lead, so they are not read as part of the group above them.
  const ordered = [...groups].sort(([a], [b]) => Number(a !== '') - Number(b !== ''));
  return blocks(ordered.map(([group, lines]) => blocks([group && `### ${group}`, lines.join('\n')])));
}

function entryBlock(row: StyleGuideRow, data: StyleGuideData, columns: StyleGuideColumns, images: StyleGuideImages): string {
  const c = columns.styleGuideEntries;
  const x = columns.styleGuideExamples;
  const names = new Map(data.entries.map((e) => [e.id, oneLine(e[c.name])]));
  const builtFrom = ids(row[c.builtFrom]).map((id) => names.get(id) || UNRESOLVED);
  const examples = data.examples.filter((e) => ids(e[x.entry]).includes(row.id)).sort(byPosition(x.position)).map((e) => {
    const snippet = e[x.snippet] === null || e[x.snippet] === undefined ? '' : String(e[x.snippet]);
    return blocks([
      oneLine(e[x.caption]) && `**${oneLine(e[x.caption])}**`,
      snippet.trim() === '' ? '' : fenced(snippet),
      ...ids(e[x.image]).map((id) => image(id, oneLine(e[x.caption]) || 'Example', images)),
    ]);
  });
  return blocks([
    `### ${oneLine(row[c.name]) || UNRESOLVED}`,
    labelled('Origin', choice(row[c.origin])),
    nested(row[c.summary], 3),
    text(row[c.rules]) && blocks(['#### Rules', nested(row[c.rules], 4)]),
    text(row[c.variants]) && blocks(['#### Variants', nested(row[c.variants], 4)]),
    builtFrom.length > 0 ? `Built from: ${builtFrom.join(', ')}` : '',
    examples.some((e) => e !== '') ? blocks(['#### Examples', ...examples]) : '',
  ]);
}

/** The whole document. A section with nothing in it is left out. */
export function renderStyleGuide(data: StyleGuideData, columns: StyleGuideColumns, images: StyleGuideImages): string {
  const g = data.guide;
  const c = columns.styleGuides;
  const tokens = (kind: string): string => tokenSection(kind, data.tokens, columns.styleGuideTokens);
  const entries = (kind: string): string => blocks(
    data.entries.filter((e) => choice(e[columns.styleGuideEntries.kind]) === kind)
      .sort(byPosition(columns.styleGuideEntries.position))
      .map((e) => entryBlock(e, data, columns, images)),
  );
  const sections: [string, string][] = [
    ['Overview and principles', blocks([
      ...ids(g[c.logo]).map((id) => image(id, 'Logo', images)),
      nested(g[c.summary], 2),
      text(g[c.principles]) && blocks(['### Principles', nested(g[c.principles], 3)]),
    ])],
    ['Foundation', nested(g[c.foundation], 2)],
    ['Colors', tokens('color')],
    ['Typography', tokens('text style')],
    ['Measures', tokens('measure')],
    ['Icons', tokens('icon')],
    ['Components', entries('component')],
    ['Surfaces', entries('surface')],
    ['Patterns', entries('pattern')],
    ['Imagery', blocks(ids(g[c.referenceImages]).map((id, i) => image(id, `Reference ${i + 1}`, images)))],
    ['Notes', nested(g[c.notes], 2)],
  ];
  const head = [
    `# ${oneLine(g[c.name]) || 'Style guide'}`,
    '',
    `Version: ${oneLine(g[c.version]) || UNRESOLVED}`,
    `Content changed at: ${oneLine(g[c.contentChangedAt])}`,
  ].join('\n');
  return `${blocks([head, ...sections.filter(([, body]) => body !== '').map(([title, body]) => `## ${title}\n\n${body}`)])}\n`;
}

// ---- building -------------------------------------------------------------

/** The `content_changed_at` a document's header records, or null when it records none. */
export function stampIn(document: string): string | null {
  const head = document.split('\n', 8).join('\n');
  return /^Content changed at: ?(.*)$/m.exec(head)?.[1]?.trim() ?? null;
}

/** The `content_changed_at` recorded in a built document, or null when there is no readable one. */
function recordedStamp(path: string): string | null {
  try {
    return stampIn(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

/** Whether a document recording `recorded` is behind a guide last changed at `current`. */
export function isStale(recorded: string | null, current: string): boolean {
  if (recorded === null) return true;
  if (current === '') return false;
  const [was, now] = [Date.parse(recorded), Date.parse(current)];
  if (Number.isNaN(now)) return recorded !== current;
  return Number.isNaN(was) || now > was;
}

const safeName = (s: string): string => s.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '').slice(-80) || 'image';

/** Every image id the document names, with the table and column it came from. */
function imageRefs(data: StyleGuideData, columns: StyleGuideColumns): Map<string, [StyleGuideImageTable, string]> {
  const refs = new Map<string, [StyleGuideImageTable, string]>();
  const add = (row: StyleGuideRow, table: StyleGuideImageTable, column: string): void => {
    for (const id of ids(row[column])) refs.set(id, [table, column]);
  };
  add(data.guide, 'styleGuides', columns.styleGuides.logo);
  add(data.guide, 'styleGuides', columns.styleGuides.referenceImages);
  for (const e of data.examples) add(e, 'styleGuideExamples', columns.styleGuideExamples.image);
  return refs;
}

const errorPath = (root: string, guideId: string): string => join(root, `${guideId}.error.json`);

export interface StyleGuideFailure { guideId: string; name: string; message: string; at: string }

/** The guides whose last build failed (`crew doctor`). */
export function styleGuideFailures(root: string): StyleGuideFailure[] {
  let names: string[];
  try { names = readdirSync(root); } catch { return []; }
  return names.filter((n) => n.endsWith('.error.json')).sort().flatMap((n) => {
    try { return [JSON.parse(readFileSync(join(root, n), 'utf8')) as StyleGuideFailure]; } catch { return []; }
  });
}

function removeGuide(root: string, guideId: string): void {
  rmSync(join(root, guideId), { recursive: true, force: true });
  rmSync(errorPath(root, guideId), { force: true });
}

/** Remove the documents (and failure notes) of every guide not in `keep`. */
export function pruneStyleGuides(root: string, keep: Iterable<string>): void {
  const wanted = new Set(keep);
  let names: string[];
  try { names = readdirSync(root); } catch { return; }
  for (const n of names) {
    if (n.startsWith('.')) continue; // a build in progress
    const id = n.replace(/\.error\.json$/, '');
    if (!wanted.has(id)) rmSync(join(root, n), { recursive: true, force: true });
  }
}

/** Replace `target` with the finished `scratch` directory. */
function swapIn(scratch: string, target: string): void {
  const old = `${scratch}.old`;
  if (existsSync(target)) renameSync(target, old);
  try {
    renameSync(scratch, target);
  } catch (e) {
    // Another run swapped its own build in between; that one is as current as this.
    if (!existsSync(target)) throw e;
  } finally {
    rmSync(old, { recursive: true, force: true });
  }
}

export interface EnsureResult { built: boolean; error?: string }

/**
 * Make the guide's document current: build it when missing, rebuild it when the
 * guide's stamp is later than the recorded one, else touch nothing. Never
 * throws; a failure is returned and left for `doctor`.
 */
export async function ensureStyleGuide(o: {
  root: string;
  guideId: string;
  contract: StyleGuideColumns;
  source: StyleGuideSource;
}): Promise<EnsureResult> {
  const { root, guideId, contract, source } = o;
  if (!SAFE_ID.test(guideId)) return { built: false, error: `"${guideId}" is not a record id` };
  const path = styleGuidePath(root, guideId);
  let name = guideId;
  let scratch: string | undefined;
  try {
    const guide = await source.guide(guideId);
    if (!guide) {
      removeGuide(root, guideId);
      return { built: false };
    }
    name = oneLine(guide[contract.styleGuides.name]) || guideId;
    if (!isStale(recordedStamp(path), oneLine(guide[contract.styleGuides.contentChangedAt]))) {
      rmSync(errorPath(root, guideId), { force: true });
      return { built: false };
    }
    const [tokens, entries] = await Promise.all([source.tokens(guideId), source.entries(guideId)]);
    const examples = entries.length > 0 ? await source.examples(entries.map((e) => e.id)) : [];
    const data: StyleGuideData = { guide, tokens, entries, examples };

    scratch = join(root, `.building-${guideId}-${randomBytes(4).toString('hex')}`);
    mkdirSync(join(scratch, 'images'), { recursive: true });
    const images = new Map<string, string | null>();
    for (const [id, [table, column]] of imageRefs(data, contract)) {
      try {
        const got = await source.image(table, column, id);
        const file = `images/${safeName(id)}-${safeName(got.name)}`;
        writeFileSync(join(scratch, file), got.bytes);
        images.set(id, file);
      } catch {
        images.set(id, null);
      }
    }
    writeFileSync(join(scratch, STYLE_GUIDE_FILE), renderStyleGuide(data, contract, images));
    swapIn(scratch, join(root, guideId));
    rmSync(errorPath(root, guideId), { force: true });
    return { built: true };
  } catch (e) {
    const message = (e as Error).message;
    try {
      mkdirSync(root, { recursive: true });
      const failure: StyleGuideFailure = { guideId, name, message, at: new Date().toISOString() };
      writeFileSync(errorPath(root, guideId), `${JSON.stringify(failure)}\n`);
    } catch { /* the returned error still reaches the run log */ }
    return { built: false, error: `style guide ${name}: ${message}` };
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}

/** Every file of a built document, relative to its directory. */
export function styleGuideFiles(dir: string): string[] {
  let images: string[] = [];
  try { images = readdirSync(join(dir, 'images')); } catch { /* a document with no images */ }
  return [STYLE_GUIDE_FILE, ...images.sort().map((n) => `images/${n}`)];
}

// ---- for a run ------------------------------------------------------------

/** The document a run is pointed at. */
export interface StyleGuideRef { guideId: string; dir: string }

/**
 * The document for a run on the repository `repoId` (its `Repos` row), made
 * current first. Undefined when that repository names no guide, the workspace
 * has no guide tables, or no document could be had. `build: false` (a dry run)
 * only reports what is already there. Never throws: a guide never stops a run.
 */
export async function styleGuideForRun(o: {
  route: Route;
  stateDir: string;
  repoId: string | null | undefined;
  /** Asked only for a repository that names a guide. */
  source: () => StyleGuideSource | undefined;
  build?: boolean;
  warn?: (message: string) => void;
}): Promise<StyleGuideRef | undefined> {
  const guideId = o.repoId ? o.route.resolved?.repoStyleGuides?.[o.repoId] : undefined;
  if (!guideId || !SAFE_ID.test(guideId)) return undefined;
  const root = styleGuideRoot(o.stateDir, o.route.route);
  try {
    if (o.build !== false) {
      const source = o.source();
      if (!source) return undefined;
      const result = await ensureStyleGuide({ root, guideId, contract: resolveContract(o.route.contract), source });
      if (result.error) o.warn?.(result.error);
    }
  } catch (e) {
    o.warn?.(`style guide ${guideId}: ${(e as Error).message}`);
  }
  return existsSync(styleGuidePath(root, guideId)) ? { guideId, dir: join(root, guideId) } : undefined;
}

/** The guide's `content_changed_at` as a document header records it. */
export const guideStamp = (guide: StyleGuideRow, contract: StyleGuideColumns): string =>
  oneLine(guide[contract.styleGuides.contentChangedAt]);

/** The one line a run's prompt carries about its repository's style guide. */
export const styleGuideLine = (path: string): string =>
  `This repository has a style guide at \`${path}\`: read it before changing or reviewing anything a person sees.`;
