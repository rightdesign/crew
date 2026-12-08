// CREW-4037: a person watching the Mac app cannot run a command, so a new "run `crew …`" string has to be
// a deliberate choice: raise an attention item with a `remedy` instead, or list it in command-hint-allowlist.json.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');

/**
 * A command quoted for the reader: an escaped backtick inside a template literal, a backtick inside a
 * quoted string, or a bare "run crew x". Comment lines are not operator-facing.
 */
const HINTS = [
  /\\`(crew (?:[a-z][a-z-]*|\$\{))/g,
  /(?<=['"][^'"`\\]*(?:`[^'"`\\]*`[^'"`\\]*)*)`(crew [a-z][a-z-]*)/g,
  /\b(?:re-)?run (crew [a-z][a-z-]*)/gi,
];

export function commandHints(source: string): string[] {
  const found: string[] = [];
  for (const line of source.split('\n')) {
    if (/^\s*(\/\/|\/\*|\*)/.test(line)) continue;
    const code = line.replace(/\s\/\/ .*$/, '');
    for (const pattern of HINTS) for (const m of code.matchAll(pattern)) found.push(m[1]!);
  }
  return found;
}

function sources(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sources(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []);
}

type Allowlist = Record<string, { why: string; hints: Record<string, number> }>;

/** Each command hint in `files` beyond what the allowlist grants its file. */
export function unlisted(files: Record<string, string>, allow: Allowlist): string[] {
  return Object.entries(files).flatMap(([file, source]) => {
    const seen = new Map<string, number>();
    for (const h of commandHints(source)) seen.set(h, (seen.get(h) ?? 0) + 1);
    return [...seen]
      .filter(([hint, n]) => n > (allow[file]?.hints[hint] ?? 0))
      .map(([hint, n]) => `${file}: "${hint}" appears ${n} time(s), allowed ${allow[file]?.hints[hint] ?? 0}`);
  });
}

const allow = JSON.parse(readFileSync(join(ROOT, 'test', 'command-hint-allowlist.json'), 'utf8')) as Allowlist;
const files = Object.fromEntries(sources('src').map((f) => [f, readFileSync(join(ROOT, f), 'utf8')]));

test('no operator-facing string tells the reader to run crew unless the allowlist grants it', () => {
  assert.deepEqual(unlisted(files, allow), [],
    'raise an attention item with a `remedy` instead, or add the hint to test/command-hint-allowlist.json with why');
});

test('the allowlist grants nothing that is no longer there', () => {
  const stale = Object.entries(allow).flatMap(([file, { hints }]) => Object.entries(hints)
    .filter(([hint, n]) => commandHints(files[file] ?? '').filter((h) => h === hint).length < n)
    .map(([hint]) => `${file}: ${hint}`));
  assert.deepEqual(stale, []);
});

test('a new hint is caught however it is quoted, and comments are not', () => {
  for (const line of ['emit.warn(`broken — run \\`crew doctor\\``);', "die('x', '`crew doctor` says why');", "emit.warn('please run crew connect');"]) {
    assert.equal(unlisted({ 'src/new.ts': line }, allow).length, 1, line);
  }
  assert.deepEqual(unlisted({ 'src/new.ts': '// run `crew doctor`\n * `crew connect` writes it' }, allow), []);
});

test('one more hint in a file that already has some is caught', () => {
  const grown = { 'src/cli.ts': `${files['src/cli.ts']}\nemit.warn('\`crew doctor\` again');` };
  assert.equal(unlisted(grown, allow).length, 1);
});
