import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';

import { linkTicketRefs, ticketRefCandidates } from '../src/ticket-links.ts';
import { Tracker } from '../src/tracker.ts';
import type { Route } from '../src/config.ts';

const keys = (...k: string[]) => new Map(k.map((x) => [x, x]));

test('ticket numbers in prose become wiki-links (CREW-4296)', () => {
  assert.equal(
    linkTicketRefs('Parked as **Blocked** — waiting on: TABL-897 (new), CREW-2 (fixed).', 'issues', keys('TABL-897', 'CREW-2')),
    'Parked as **Blocked** — waiting on: [[issues:TABL-897]] (new), [[issues:CREW-2]] (fixed).',
  );
});

test('a number written differently from the record key keeps its text as the alias (CREW-4296)', () => {
  assert.equal(
    linkTicketRefs('waiting on ISSUE-897', 'issues', new Map([['ISSUE-897', 'TABL-897']])),
    'waiting on [[issues:TABL-897|ISSUE-897]]',
  );
});

test('a number that is no ticket stays as written (CREW-4296)', () => {
  assert.equal(linkTicketRefs('UTF-8 and CREW-1', 'issues', keys('CREW-1')), 'UTF-8 and [[issues:CREW-1]]');
});

test('code, links, URLs, branches, paths and comments are left alone (CREW-4296)', () => {
  const untouched = [
    '`CREW-1`',
    '``a ` CREW-1``',
    '```\nerror in CREW-1\n```',
    '````\n```\nCREW-1\n````',
    '~~~\nCREW-1\n~~~',
    '```\ncut off before the fence closes CREW-1',
    '[[issues:CREW-1]]',
    '[CREW-1](https://example.test/x)',
    'https://example.test/t/CREW-1',
    '<!-- sig:CREW-1 -->',
    'CREW-1-fix',
    'x/CREW-1',
    'CREW-1/x',
    'CREW-1.log',
    'XCREW-1x',
  ];
  for (const text of untouched) {
    assert.equal(linkTicketRefs(text, 'issues', keys('CREW-1')), text, text);
    assert.deepEqual(ticketRefCandidates(text), [], text);
  }
});

test('prose after a closed fence is still linked (CREW-4296)', () => {
  assert.equal(
    linkTicketRefs('```\nCREW-1\n```\nSee CREW-1.', 'issues', keys('CREW-1')),
    '```\nCREW-1\n```\nSee [[issues:CREW-1]].',
  );
});

test('linking never takes a message over the limit (CREW-4296)', () => {
  const out = linkTicketRefs('CREW-1 CREW-1', 'issues', keys('CREW-1'), 'CREW-1 CREW-1'.length + 11);
  assert.equal(out, '[[issues:CREW-1]] CREW-1');
});

test('a key value that cannot sit inside a wiki-link is not linked (CREW-4296)', () => {
  assert.equal(linkTicketRefs('CREW-1', 'issues', new Map([['CREW-1', 'a|b']])), 'CREW-1');
});

interface Board {
  keyColumnName: string | null;
  rows: Array<{ id: string; issue_id: string; issue_tag?: string }>;
  fail?: boolean;
}

/** Post one event through a Tracker against a stubbed board and return the message it sent. */
async function posted(t: TestContext, board: Board, message: string): Promise<string> {
  const inner = globalThis.fetch;
  let sent: string | undefined;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith('/events')) {
      sent = (JSON.parse(init!.body as string) as { message: string }).message;
      return json({}, 201);
    }
    if (board.fail) return json({ message: 'no' }, 403);
    if (url.pathname.endsWith('/data-models/issues-model-id')) {
      return json({ tableName: 'issues', keyColumnName: board.keyColumnName, fields: [{ columnName: 'issue_id' }, { columnName: 'issue_tag' }] });
    }
    if (url.pathname.endsWith('/data-models/issues-model-id/records')) {
      const [f] = JSON.parse(url.searchParams.get('filters')!) as Array<{ columnName: 'issue_id' | 'issue_tag'; value: string[] }>;
      return json(url.searchParams.get('offset') && url.searchParams.get('offset') !== '0'
        ? [] : board.rows.filter((r) => f!.value.includes(r[f!.columnName] ?? '')));
    }
    return json({ fields: [] });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = inner; });
  const route = {
    route: 'r', baseUrl: 'https://example.test', apiKey: 'k', contract: {},
    resolved: { models: { issues: 'issues-model-id', comments: 'c', crew: 'w' }, seats: {} },
  } as unknown as Route;
  await new Tracker(route, { userAgent: 'crew-test' }).postEvent('ticket-1', message, 'seat');
  return sent!;
}

const ROWS = [{ id: 'a', issue_id: 'ISSUE-897', issue_tag: 'TABL-897' }];

test('postEvent() links by the key field the Issues table has set (CREW-4296)', async (t) => {
  assert.equal(
    await posted(t, { keyColumnName: 'issue_tag', rows: ROWS }, 'waiting on: TABL-897 (new), ISSUE-897'),
    'waiting on: [[issues:TABL-897]] (new), [[issues:TABL-897|ISSUE-897]]',
  );
});

test('postEvent() follows a table keyed on issue_id (CREW-4296)', async (t) => {
  assert.equal(
    await posted(t, { keyColumnName: 'issue_id', rows: ROWS }, 'ISSUE-897 and TABL-897'),
    '[[issues:ISSUE-897]] and [[issues:ISSUE-897|TABL-897]]',
  );
});

test('postEvent() writes plain text when the table has no key field (CREW-4296)', async (t) => {
  assert.equal(await posted(t, { keyColumnName: null, rows: ROWS }, 'TABL-897'), 'TABL-897');
});

test('postEvent() still posts the plain message when the lookup fails (CREW-4296)', async (t) => {
  assert.equal(await posted(t, { keyColumnName: 'issue_tag', rows: ROWS, fail: true }, 'TABL-897'), 'TABL-897');
});
