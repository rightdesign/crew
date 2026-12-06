import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ensureStyleGuide, pruneStyleGuides, styleGuideFailures, styleGuideFiles, styleGuideForRun, styleGuidePath, styleGuideRoot,
  type StyleGuideRow, type StyleGuideSource,
} from '../src/style-guide.ts';
import { DEFAULT_CONTRACT } from '../src/contract.ts';
import { resolvedPathFor, type Route } from '../src/config.ts';
import { refreshRepoRows } from '../src/repo-refresh.ts';
import { repoFindings, styleGuideProblems } from '../src/doctor-problems.ts';
import { Tracker } from '../src/tracker.ts';
import { FIELD_ENTRIES, TABLE_ENTRIES } from '../src/tracker-interface.ts';
import { compareSnapshot } from '../src/snapshot-staleness.ts';
import { discover } from '../src/connect.ts';
import { planAgentRun } from '../src/agent.ts';

const GUIDE = 'g-1';

interface Fixture {
  guide: StyleGuideRow | null;
  tokens: StyleGuideRow[];
  entries: StyleGuideRow[];
  examples: StyleGuideRow[];
}

const SNIPPET = '<Button variant="ghost">\n  Save   {{ name }}\n</Button>';

function fixture(): Fixture {
  return {
    guide: {
      id: GUIDE, name: 'Acme', version: '2.1', content_changed_at: '2026-12-01T10:00:00.000Z',
      summary: 'Quiet and dense.', principles: '- One accent.', foundation: 'shadcn and Lucide.', notes: 'Say less.',
      logo: 'img-logo', reference_images: ['img-ref', 'img-gone'],
    },
    tokens: [
      { id: 't2', style_guide_id: GUIDE, kind: 'color', group: 'Brand', label: 'Ink', token_name: '--ink', light_value: '#111111', dark_value: '#eeeeee', usage: 'Body text.', position: 2 },
      { id: 't1', style_guide_id: GUIDE, kind: 'color', group: 'Brand', label: 'Accent', token_name: '--accent', light_value: '#0055ff', dark_value: '#66aaff', usage: 'Links.', position: 1 },
      { id: 't3', style_guide_id: GUIDE, kind: 'text_style', group: 'Headings', label: 'Page title', recipe: 'text-2xl font-semibold', sample_text: 'Invoices', usage: 'One per page.', position: 1 },
      { id: 't4', style_guide_id: GUIDE, kind: 'measure', group: 'Spacing', label: 'Gap', token_name: '--gap', light_value: '12px', usage: 'Between cards.', position: 1 },
      { id: 't5', style_guide_id: GUIDE, kind: 'icon', group: 'Rules', label: 'Size', token_name: 'size-4', light_value: '16px', usage: 'Inline icons.', position: 1 },
    ],
    entries: [
      { id: 'e1', style_guide_id: GUIDE, kind: 'component', name: 'Button', origin: 'library', summary: 'The one action.', rules: '## Labels\n\nUse verbs.', variants: 'default, ghost', position: 1 },
      { id: 'e2', style_guide_id: GUIDE, kind: 'surface', name: 'Card', origin: 'project', summary: 'A box.', position: 1 },
      { id: 'e3', style_guide_id: GUIDE, kind: 'pattern', name: 'Empty state', origin: 'project', summary: 'Nothing yet.', built_from: ['e1', 'e2', 'nope'], position: 1 },
    ],
    examples: [
      { id: 'x2', entry_id: 'e1', caption: 'Second', snippet: 'a ``` fence', position: 2 },
      { id: 'x1', entry_id: 'e1', caption: 'Ghost', snippet: SNIPPET, image: 'img-ex', position: 1 },
    ],
  };
}

function fakeSource(f: Fixture, o: { fail?: 'tokens' } = {}): { source: StyleGuideSource; calls: string[] } {
  const calls: string[] = [];
  const source: StyleGuideSource = {
    guide: async () => { calls.push('guide'); return f.guide; },
    tokens: async () => { calls.push('tokens'); if (o.fail === 'tokens') throw new Error('HTTP 502'); return f.tokens; },
    entries: async () => { calls.push('entries'); return f.entries; },
    examples: async () => { calls.push('examples'); return f.examples; },
    image: async (_table, _column, id) => {
      calls.push(`image:${id}`);
      if (id === 'img-gone') throw new Error('HTTP 404');
      return { name: `${id} shot.png`, bytes: new TextEncoder().encode(`bytes of ${id}`) };
    },
  };
  return { source, calls };
}

const columns = DEFAULT_CONTRACT;
const newRoot = (): string => join(mkdtempSync(join(tmpdir(), 'crew-guide-')), 'style-guides');
const read = (root: string, id = GUIDE): string => readFileSync(styleGuidePath(root, id), 'utf8');
const build = (root: string, f: Fixture, o?: { fail?: 'tokens' }) => {
  const s = fakeSource(f, o);
  return ensureStyleGuide({ root, guideId: GUIDE, contract: columns, source: s.source }).then((r) => ({ ...r, calls: s.calls }));
};

/** The part of the document under `## <title>`, up to the next section. */
function section(doc: string, title: string): string {
  const from = doc.indexOf(`\n## ${title}\n`);
  assert.ok(from >= 0, `no section ${title}`);
  const rest = doc.slice(from + title.length + 5);
  const end = rest.indexOf('\n## ');
  return end < 0 ? rest : rest.slice(0, end);
}

const sectionTitles = (doc: string): string[] => [...doc.matchAll(/^## (.+)$/gm)].map((m) => m[1]!);

test('the document starts with name, version and stamp, then the sections in order', async () => {
  const root = newRoot();
  assert.equal((await build(root, fixture())).built, true);
  const doc = read(root);
  assert.deepEqual(doc.split('\n').slice(0, 5), ['# Acme', '', 'Version: 2.1', 'Content changed at: 2026-12-01T10:00:00.000Z', '']);
  assert.deepEqual(sectionTitles(doc), [
    'Overview and principles', 'Foundation', 'Colors', 'Typography', 'Measures', 'Icons', 'Components', 'Surfaces', 'Patterns', 'Imagery', 'Notes',
  ]);
  const overview = section(doc, 'Overview and principles');
  assert.match(overview, /Quiet and dense\./);
  assert.match(overview, /- One accent\./);
  assert.match(section(doc, 'Foundation'), /shadcn and Lucide\./);
  assert.match(section(doc, 'Notes'), /Say less\./);
});

test('an empty section is omitted', async () => {
  const root = newRoot();
  const f = fixture();
  f.guide = { id: GUIDE, name: 'Bare', content_changed_at: '2026-12-01T10:00:00.000Z', notes: 'Only this.' };
  f.tokens = []; f.entries = []; f.examples = [];
  await build(root, f);
  assert.deepEqual(sectionTitles(read(root)), ['Notes']);
});

test('colors are grouped, ordered by position, and show label, token, both values and usage', async () => {
  const root = newRoot();
  await build(root, fixture());
  const colors = section(read(root), 'Colors');
  assert.match(colors, /### Brand/);
  assert.ok(colors.indexOf('Accent') < colors.indexOf('Ink'), 'ordered by position, not by listing');
  for (const part of ['**Accent**', '`--accent`', 'light `#0055ff`', 'dark `#66aaff`', 'Links.']) assert.ok(colors.includes(part), part);
});

test('a text style shows label, recipe, sample text and usage', async () => {
  const root = newRoot();
  await build(root, fixture());
  const type = section(read(root), 'Typography');
  for (const part of ['### Headings', '**Page title**', '`text-2xl font-semibold`', 'Invoices', 'One per page.']) assert.ok(type.includes(part), part);
});

test('a measure and an icon rule show label, token, value and usage', async () => {
  const root = newRoot();
  await build(root, fixture());
  const doc = read(root);
  for (const part of ['### Spacing', '**Gap**', '`--gap`', '`12px`', 'Between cards.']) assert.ok(section(doc, 'Measures').includes(part), part);
  for (const part of ['### Rules', '**Size**', '`size-4`', '`16px`', 'Inline icons.']) assert.ok(section(doc, 'Icons').includes(part), part);
});

test('a measure and an icon rule take their value from `value`, with no light value (CREW-4298)', async () => {
  const root = newRoot();
  const f = fixture();
  f.tokens = [
    { id: 't4', style_guide_id: GUIDE, kind: 'measure', label: 'Radius', token_name: '--radius', value: '0.5rem', usage: 'Corners.' },
    { id: 't5', style_guide_id: GUIDE, kind: 'icon', label: 'Stroke', value: '1.5px' },
  ];
  await build(root, f);
  const doc = read(root);
  assert.ok(section(doc, 'Measures').includes('- **Radius** (`--radius`) — `0.5rem`. Corners.'));
  assert.ok(section(doc, 'Icons').includes('- **Stroke** — `1.5px`'));
});

test('`value` wins over a light value; an empty one falls back to it', async () => {
  const root = newRoot();
  const f = fixture();
  f.tokens = [
    { id: 't4', style_guide_id: GUIDE, kind: 'measure', label: 'Gap', value: '1rem', light_value: '12px' },
    { id: 't5', style_guide_id: GUIDE, kind: 'measure', label: 'Pad', value: '', light_value: '8px' },
    { id: 't6', style_guide_id: GUIDE, kind: 'measure', label: 'Old', light_value: '4px' },
  ];
  await build(root, f);
  const measures = section(read(root), 'Measures');
  for (const part of ['**Gap** — `1rem`', '**Pad** — `8px`', '**Old** — `4px`']) assert.ok(measures.includes(part), part);
  assert.ok(!measures.includes('12px'));
});

test('a color token shows its light and dark values only, whatever `value` holds', async () => {
  const root = newRoot();
  const f = fixture();
  f.tokens = [{ id: 't1', style_guide_id: GUIDE, kind: 'color', label: 'Ink', light_value: '#111111', dark_value: '#eeeeee', value: 'stray' }];
  await build(root, f);
  assert.equal(section(read(root), 'Colors').trim(), '- **Ink** — light `#111111`, dark `#eeeeee`');
});

test('a component shows origin, summary, rules, variants and its examples in order, snippets verbatim', async () => {
  const root = newRoot();
  await build(root, fixture());
  const components = section(read(root), 'Components');
  for (const part of ['### Button', 'Origin: library', 'The one action.', 'Use verbs.', 'default, ghost']) assert.ok(components.includes(part), part);
  // A heading inside the rules nests under the entry instead of opening a new section.
  assert.match(components, /^##### Labels$/m);
  assert.ok(components.includes(`\`\`\`\n${SNIPPET}\n\`\`\``), 'snippet verbatim in a fence');
  assert.ok(components.includes('````\na ``` fence\n````'), 'the fence outgrows backticks inside');
  assert.ok(components.indexOf('Ghost') < components.indexOf('Second'));
  assert.match(components, /!\[Ghost\]\(images\/img-ex-img-ex_shot\.png\)/);
});

test('a surface and a pattern render, and a pattern names the entries it is built from', async () => {
  const root = newRoot();
  await build(root, fixture());
  const doc = read(root);
  for (const part of ['### Card', 'Origin: project', 'A box.']) assert.ok(section(doc, 'Surfaces').includes(part), part);
  const pattern = section(doc, 'Patterns');
  assert.ok(pattern.includes('### Empty state'));
  assert.ok(pattern.includes('Built from: Button, Card, —'), pattern);
});

test('images are saved beside the document; one that cannot be fetched is named as unavailable', async () => {
  const root = newRoot();
  const result = await build(root, fixture());
  assert.equal(result.error, undefined);
  const doc = read(root);
  const images = join(root, GUIDE, 'images');
  assert.deepEqual(readdirSync(images).sort(), ['img-ex-img-ex_shot.png', 'img-logo-img-logo_shot.png', 'img-ref-img-ref_shot.png']);
  assert.equal(readFileSync(join(images, 'img-ex-img-ex_shot.png'), 'utf8'), 'bytes of img-ex');
  assert.match(section(doc, 'Overview and principles'), /!\[Logo\]\(images\/img-logo-/);
  assert.match(section(doc, 'Imagery'), /!\[[^\]]*\]\(images\/img-ref-/);
  assert.match(section(doc, 'Imagery'), /img-gone.*unavailable/);
  assert.deepEqual(styleGuideFiles(join(root, GUIDE)).sort(), [
    'guide.md', 'images/img-ex-img-ex_shot.png', 'images/img-logo-img-logo_shot.png', 'images/img-ref-img-ref_shot.png',
  ]);
});

test('an up-to-date document reads no guide tables; a later stamp rebuilds it', async () => {
  const root = newRoot();
  const f = fixture();
  await build(root, f);
  f.tokens[1]!['light_value'] = '#ff0000';
  const same = await build(root, f);
  assert.deepEqual([same.built, same.calls], [false, ['guide']]);
  assert.ok(!read(root).includes('#ff0000'));

  f.guide!['content_changed_at'] = '2026-12-02T10:00:00.000Z';
  assert.equal((await build(root, f)).built, true);
  assert.ok(read(root).includes('#ff0000'));
});

test('a missing document is built again', async () => {
  const root = newRoot();
  await build(root, fixture());
  writeFileSync(styleGuidePath(root, GUIDE), 'junk without a header');
  assert.equal((await build(root, fixture())).built, true, 'a document with no recorded stamp is rebuilt');
});

test('a failed build leaves the previous document and is reported until a build succeeds', async () => {
  const root = newRoot();
  const f = fixture();
  await build(root, f);
  const before = read(root);
  f.guide!['content_changed_at'] = '2026-12-02T10:00:00.000Z';
  const failed = await build(root, f, { fail: 'tokens' });
  assert.match(failed.error!, /502/);
  assert.equal(read(root), before);
  const failures = styleGuideFailures(root);
  assert.deepEqual(failures.map((x) => [x.guideId, x.name]), [[GUIDE, 'Acme']]);
  const [problem] = styleGuideProblems('ws/proj', failures);
  assert.equal(problem!.severity, 'attention');
  assert.match(problem!.message, /Acme.*502/);
  assert.deepEqual(readdirSync(root).filter((n) => n.startsWith('.')), [], 'no half-built directory is left');

  await build(root, f);
  assert.deepEqual(styleGuideFailures(root), []);
});

test('a guide row that no longer exists removes the document without reporting a failure', async () => {
  const root = newRoot();
  const f = fixture();
  await build(root, f);
  f.guide = null;
  const result = await build(root, f);
  assert.equal(result.error, undefined);
  assert.ok(!existsSync(join(root, GUIDE)));
});

test('an id that is not a plain record id never becomes a path', async () => {
  const root = newRoot();
  const s = fakeSource(fixture());
  const result = await ensureStyleGuide({ root, guideId: '../../etc', contract: columns, source: s.source });
  assert.equal(result.built, false);
  assert.deepEqual(s.calls, []);
});

test('pruning removes only the documents no repository names', async () => {
  const root = newRoot();
  await build(root, fixture());
  mkdirSync(join(root, 'g-2'), { recursive: true });
  writeFileSync(join(root, 'g-2.error.json'), '{}');
  pruneStyleGuides(root, [GUIDE]);
  assert.deepEqual(readdirSync(root), [GUIDE]);
  pruneStyleGuides(root, []);
  assert.deepEqual(readdirSync(root), []);
  pruneStyleGuides(join(root, 'never-made'), []); // no directory is not an error
});

// ---- the route: links, runs and removal -----------------------------------

function routeFixture(guides: boolean) {
  const stateDir = mkdtempSync(join(tmpdir(), 'crew-guide-route-'));
  const resolved = {
    workspaceId: 'w', reposModelId: 'repos', repoNames: { a: 'alpha', b: 'beta' }, models: {}, seats: {},
    ...(guides ? { styleGuidesModelId: 'sg', styleGuideTokensModelId: 'sgt', styleGuideEntriesModelId: 'sge', styleGuideExamplesModelId: 'sgx' } : {}),
  };
  const route = { route: 'ws/proj', repos: {}, dirIsCloneBase: true, dir: stateDir, resolved } as unknown as Route; // a partial Route: only the fields the style guide code reads
  const path = resolvedPathFor(stateDir, route.route);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(resolved));
  const rows = (a: string | null, b: string | null) => async () => [
    { id: 'a', name: 'alpha', style_guide_id: a }, { id: 'b', name: 'beta', style_guide_id: b },
  ];
  const refresh = (a: string | null, b: string | null) =>
    refreshRepoRows({ route, stateDir, columns: DEFAULT_CONTRACT.repos, fetchRows: rows(a, b) });
  const run = (repoId: string, s: StyleGuideSource) =>
    styleGuideForRun({ route, stateDir, repoId, source: () => s });
  return { stateDir, route, path, refresh, run, root: styleGuideRoot(stateDir, route.route) };
}

test('two repositories sharing a guide use one document, removed once neither names it', async () => {
  const { refresh, run, root, path, route } = routeFixture(true);
  await refresh(GUIDE, GUIDE);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).repoStyleGuides, { a: GUIDE, b: GUIDE });
  const first = await run('a', fakeSource(fixture()).source);
  const s = fakeSource(fixture());
  const second = await run('b', s.source);
  assert.equal(first!.dir, second!.dir);
  assert.deepEqual(s.calls, ['guide'], 'the second repository rebuilds nothing');

  await refresh(null, GUIDE);
  assert.ok(existsSync(styleGuidePath(root, GUIDE)), 'beta still names it');
  assert.equal(await run('a', fakeSource(fixture()).source), undefined);

  await refresh(null, null);
  assert.ok(!existsSync(join(root, GUIDE)));
  assert.equal(route.resolved!.repoStyleGuides, undefined);
  assert.equal(await run('b', fakeSource(fixture()).source), undefined);
});

test('a failed Repos read removes nothing', async () => {
  const { refresh, run, root, route, stateDir } = routeFixture(true);
  await refresh(GUIDE, null);
  await run('a', fakeSource(fixture()).source);
  await refreshRepoRows({ route, stateDir, columns: DEFAULT_CONTRACT.repos, fetchRows: async () => { throw new Error('offline'); } });
  assert.ok(existsSync(styleGuidePath(root, GUIDE)));
});

test('a workspace without the tables records no link, writes nothing and names no document', async () => {
  const { refresh, run, root, path } = routeFixture(false);
  const before = readFileSync(path, 'utf8');
  await refresh(GUIDE, null); // a same-named column on its own means nothing
  assert.equal(readFileSync(path, 'utf8'), before);
  const s = fakeSource(fixture());
  assert.equal(await run('a', s.source), undefined);
  assert.deepEqual(s.calls, []);
  assert.ok(!existsSync(root));
  assert.deepEqual(styleGuideProblems('ws/proj', styleGuideFailures(root)), []);
  assert.deepEqual(compareSnapshot({ models: {}, seats: {} } as never, { models: [{ id: '1', name: 'Issues' }] }).added, []);
});

test('a run whose rebuild fails is still pointed at the previous document', async () => {
  const { refresh, run } = routeFixture(true);
  await refresh(GUIDE, null);
  await run('a', fakeSource(fixture()).source);
  const f = fixture();
  f.guide!['content_changed_at'] = '2027-01-01T00:00:00.000Z';
  assert.ok(await run('a', fakeSource(f, { fail: 'tokens' }).source));
});

test('doctor says nothing about style guides when no build failed', () => {
  assert.deepEqual(styleGuideProblems('ws/proj', []), []);
  assert.deepEqual(repoFindings({
    route: 'ws/proj', repo: 'r', dir: '/x', notes: [], base: { message: '', failed: false, skipRest: false }, hooks: {}, onPath: () => true,
  }).problems, []);
});

// ---- the interface and the platform reads ----------------------------------

test('the four tables and the Repos link are optional parts of the interface with the Map\'s names', () => {
  const tables = TABLE_ENTRIES.filter((t) => t.role.startsWith('styleGuide'));
  assert.deepEqual(tables.map((t) => [t.defaultName, t.optional]), [
    ['Style Guides', true], ['Style Guide Tokens', true], ['Style Guide Entries', true], ['Style Guide Examples', true],
  ]);
  const fields = FIELD_ENTRIES.filter((e) => e.role.startsWith('styleGuide') || e.role === 'repos.styleGuide');
  assert.ok(fields.every((e) => e.optional));
  assert.equal(DEFAULT_CONTRACT.repos.styleGuide, 'style_guide_id');
  assert.equal(DEFAULT_CONTRACT.styleGuides.contentChangedAt, 'content_changed_at');
  assert.equal(DEFAULT_CONTRACT.styleGuideEntries.builtFrom, 'built_from');
  assert.equal(DEFAULT_CONTRACT.styleGuideExamples.entry, 'entry_id');
});

function mockFetch(routes: (url: URL) => Response | undefined) {
  const original = globalThis.fetch;
  const seen: string[] = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    seen.push(url.pathname);
    return routes(url) ?? new Response(JSON.stringify({ message: 'not found' }), { status: 404 });
  }) as typeof fetch;
  return { restore: () => { globalThis.fetch = original; }, seen };
}
const json = (v: unknown): Response => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });

test('connect finds the four tables by name', async (t) => {
  const { restore } = mockFetch((url) => {
    if (url.pathname === '/api/workspaces/app') return json({ id: 'ws-1' });
    if (url.pathname === '/api/auth/me') return json({ role: 'WORKSPACE_ADMIN' });
    if (url.pathname === '/api/projects/tracker') return json({ id: 'proj-1', name: 'Tracker' });
    if (url.pathname === '/api/data-models') {
      return json(['Style Guides', 'Style Guide Tokens', 'Style Guide Entries', 'Style Guide Examples'].map((name, i) => ({ id: `m${i}`, name })));
    }
    return undefined;
  });
  t.after(restore);
  const found = await discover({ baseUrl: 'https://example.test', apiKey: 'k', userAgent: 'crew-test', workspace: 'app', project: 'tracker' });
  assert.deepEqual(
    [found.styleGuidesModelId, found.styleGuideTokensModelId, found.styleGuideEntriesModelId, found.styleGuideExamplesModelId],
    ['m0', 'm1', 'm2', 'm3'],
  );
});

test('the tracker source reads the guide tables and downloads an image through the Media Library', async (t) => {
  const f = fixture();
  const { restore, seen } = mockFetch((url) => {
    const p = url.pathname;
    if (p === `/api/data-models/sg/records/${GUIDE}`) return json(f.guide);
    if (p === '/api/data-models/sg') return json({ fields: [{ columnName: 'logo', fieldType: { kind: 'REFERENCE', targetModelId: 'media' } }] });
    if (p === '/api/data-models/sgt/records') {
      assert.match(url.searchParams.get('filters')!, new RegExp(`style_guide_id.*${GUIDE}`));
      return json(f.tokens);
    }
    if (p === '/api/data-models/media/records/img-logo') return json({ id: 'img-logo', storage_key: 'abc/my logo.png' });
    if (p === '/api/workspaces/w/files/abc/my%20logo.png') return new Response('PNG', { status: 200 });
    return undefined;
  });
  t.after(restore);
  const resolved = {
    workspaceId: 'w', styleGuidesModelId: 'sg', styleGuideTokensModelId: 'sgt', styleGuideEntriesModelId: 'sge', styleGuideExamplesModelId: 'sgx',
    models: { issues: 'i', comments: 'c', crew: 'cr' }, seats: {},
  };
  const route = { route: 'ws/proj', baseUrl: 'https://example.test', apiKey: 'k', resolved } as unknown as Route; // a partial Route: only what the client reads
  const source = new Tracker(route, { userAgent: 'crew-test' }).styleGuideSource()!;
  assert.equal((await source.guide(GUIDE))!['name'], 'Acme');
  assert.equal(await source.guide('missing'), null);
  assert.equal((await source.tokens(GUIDE)).length, 5);
  const image = await source.image('styleGuides', 'logo', 'img-logo');
  assert.deepEqual([image.name, new TextDecoder().decode(image.bytes)], ['my logo.png', 'PNG']);
  await assert.rejects(source.image('styleGuides', 'logo', 'img-nope'));
  assert.ok(seen.length > 0);
  assert.equal(new Tracker({ ...route, resolved: { ...resolved, styleGuidesModelId: undefined } } as Route, { userAgent: 'crew-test' }).styleGuideSource(), undefined);
});

// ---- the prompt ------------------------------------------------------------

test('every seat gets one line naming the document, and nothing else from the guide', async () => {
  const root = newRoot();
  await build(root, fixture());
  const dir = join(root, GUIDE);
  const promptsDir = mkdtempSync(join(tmpdir(), 'crew-prompts-'));
  mkdirSync(join(promptsDir, 'personas'));
  for (const r of ['dev', 'design', 'qa', 'triage']) writeFileSync(join(promptsDir, 'personas', `lane-${r}.md`), `BRIEF ${r}\n`);
  const route = { route: 'test/proj', dir: '/tmp/proj', promptsDir, repos: {} } as unknown as Route; // a partial Route: what planning reads
  const plan = (role: 'dev' | 'design' | 'qa' | 'triage', styleGuide?: { guideId: string; dir: string }, runner?: 'sandbox') => planAgentRun({
    role, route, ship: { agent: { bin: '/bin/echo', model: 'claude-sonnet-5' }, runner } as never,
    stateDir: mkdtempSync(join(tmpdir(), 'crew-plan-')), roster: 'R', environment: 'ENV', cycle: 'c1', styleGuide,
  });
  for (const role of ['dev', 'design', 'qa', 'triage'] as const) {
    const without = plan(role).prompt;
    const withGuide = plan(role, { guideId: GUIDE, dir }).prompt;
    const added = withGuide.split('\n').filter((l) => !without.split('\n').includes(l) && l !== '');
    assert.equal(added.length, 1, added.join('\n'));
    assert.ok(added[0]!.includes(join(dir, 'guide.md')), added[0]);
    assert.doesNotMatch(without, /style guide/);
  }
  const boxed = plan('dev', { guideId: GUIDE, dir }, 'sandbox');
  assert.ok(boxed.prompt.includes(`/sandbox/.crew/style-guides/${GUIDE}/guide.md`));
  assert.ok(!boxed.prompt.includes(dir), 'a sandboxed seat is not given a host path');
  assert.deepEqual(boxed.sandboxUploads!.map((u) => u.path).sort(), [
    'guide.md', 'images/img-ex-img-ex_shot.png', 'images/img-logo-img-logo_shot.png', 'images/img-ref-img-ref_shot.png',
  ].map((f) => `/sandbox/.crew/style-guides/${GUIDE}/${f}`));
  assert.ok(boxed.sandboxUploads!.every((u) => existsSync(u.hostPath)));
});
