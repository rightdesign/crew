import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Tracker } from '../src/tracker.ts';
import type { Route } from '../src/config.ts';

function makeRoute(opts: { shipsModelId?: string; reposModelId?: string; areaModelId?: string } = {}): Route {
  return {
    route: 'issues/test',
    enabled: true,
    dir: '/tmp/does-not-matter',
    repos: {},
    baseUrl: 'https://example.test',
    apiKey: 'sk_test',
    hooks: {},
    labels: {},
    release: {},
    resolved: {
      workspaceId: 'ws-1',
      models: { issues: 'issues-model-id', comments: 'comments-model-id', crew: 'crew-model-id' },
      seats: {},
      operator: 'operator-id',
      holds: [],
      shipsModelId: opts.shipsModelId,
      reposModelId: opts.reposModelId,
      areaModelId: opts.areaModelId,
    },
  } as unknown as Route;
}

function stubFetch(t: { after: (fn: () => void) => void }, respond: (url: URL) => unknown[]): URL[] {
  const requests: URL[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    requests.push(url);
    return new Response(JSON.stringify(respond(url)), { status: 200 });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  return requests;
}

test('ticketsByNumbers() asks for exactly the named numbers, in every spelling they are stored under — no sort, no global closed list (CREW-1593)', async (t) => {
  const requests = stubFetch(t, () => []);
  const tracker = new Tracker(makeRoute(), { userAgent: 'crew-test', name: 'test-ship' });
  await tracker.ticketsByNumbers(['1514', '036']);

  assert.equal(requests.length, 1);
  const filters = JSON.parse(requests[0]!.searchParams.get('filters')!) as Array<{ columnName: string; operator: string; value: string[] }>;
  assert.equal(filters.length, 1);
  assert.equal(filters[0]!.columnName, 'issue_id');
  assert.equal(filters[0]!.operator, 'IN');
  assert.deepEqual(filters[0]!.value.sort(), ['ISSUE-036', 'ISSUE-1514', 'ISSUE-36']);
  assert.equal(requests[0]!.searchParams.get('sort'), null);
});

test('ticketsByNumbers() with nothing to look up makes no request', async (t) => {
  const requests = stubFetch(t, () => []);
  const tracker = new Tracker(makeRoute(), { userAgent: 'crew-test', name: 'test-ship' });
  assert.deepEqual(await tracker.ticketsByNumbers([]), []);
  assert.equal(requests.length, 0);
});

test('ticketsByNumbers() chunks a long list and reports a page that came back full', async (t) => {
  const full = Array.from({ length: 500 }, (_, i) => ({ id: `r${i}`, issue_id: `ISSUE-${i}` }));
  const requests = stubFetch(t, (_url) => (requests.length === 1 ? full : []));
  const tracker = new Tracker(makeRoute(), { userAgent: 'crew-test', name: 'test-ship' });
  const limits: number[] = [];
  const nums = Array.from({ length: 150 }, (_, i) => String(1000 + i));
  const got = await tracker.ticketsByNumbers(nums, (l) => limits.push(l));

  assert.equal(requests.length, 2, '150 numbers x 1 spelling each is two requests of at most 100');
  assert.equal(got.length, 500);
  assert.deepEqual(limits, [500]);
});

test('setCrewStatus(working, ticketId) patches status, the ticket reference, and a timestamp', async (t) => {
  const bodies: Array<{ url: string; body: unknown }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    bodies.push({ url: input instanceof Request ? input.url : String(input), body: init?.body ? JSON.parse(init.body as string) : undefined });
    return new Response(JSON.stringify({ id: 'member-1' }), { status: 200 });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const tracker = new Tracker(makeRoute(), { userAgent: 'crew-test', name: 'test-ship' });
  await tracker.setCrewStatus('member-1', 'working', 'ticket-uuid-1');

  assert.equal(bodies.length, 1);
  assert.ok(bodies[0]!.url.includes('crew-model-id/records/member-1'));
  const body = bodies[0]!.body as Record<string, unknown>;
  assert.equal(body.status, 'working');
  assert.equal(body.current_issue_id, 'ticket-uuid-1');
  assert.ok(typeof body.status_updated_at === 'string' && body.status_updated_at.length > 0);
});

test('setCrewStatus(idle) clears current_issue_id in the same write as the status (CREW-3689)', async (t) => {
  const bodies: Array<Record<string, unknown>> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    bodies.push(init?.body ? JSON.parse(init.body as string) : {});
    return new Response(JSON.stringify({ id: 'member-1' }), { status: 200 });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const tracker = new Tracker(makeRoute(), { userAgent: 'crew-test', name: 'test-ship' });
  await tracker.setCrewStatus('member-1', 'idle');

  assert.equal(bodies.length, 1);
  assert.equal(bodies[0]!.status, 'idle');
  assert.equal(bodies[0]!.current_issue_id, null);
});

test('beatShip() is a no-op when the workspace has no Ships table', async (t) => {
  let calls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => { calls++; return new Response(JSON.stringify([]), { status: 200 }); }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const tracker = new Tracker(makeRoute(), { userAgent: 'crew-test', name: 'test-ship' });
  await tracker.beatShip("Brad's Mac");

  assert.equal(calls, 0, 'no Ships table means nothing to list or patch');
});

test('beatShip() is a no-op when no row (or more than one) matches this ship\'s name', async (t) => {
  const originalFetch = globalThis.fetch;
  let patched = false;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (init?.method === 'PATCH' || url.includes('/records/')) patched = true;
    return new Response(JSON.stringify([{ id: 'ship-1', name: 'Someone Else\'s Mac' }]), { status: 200 });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const tracker = new Tracker(makeRoute({ shipsModelId: 'ships-model-id' }), { userAgent: 'crew-test', name: 'test-ship' });
  await tracker.beatShip("Brad's Mac");

  assert.equal(patched, false, 'an unmatched ship name must not write to a row that isn\'t this ship\'s');
});

test('beatShip() patches last_seen/host/pid on this ship\'s own row, leaving engaged fields alone', async (t) => {
  const bodies: Array<Record<string, unknown>> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (init?.body) bodies.push(JSON.parse(init.body as string));
    if (url.includes('/records/ship-1')) return new Response(JSON.stringify({ id: 'ship-1' }), { status: 200 });
    return new Response(JSON.stringify([{ id: 'ship-1', name: "Brad's Mac" }]), { status: 200 });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const tracker = new Tracker(makeRoute({ shipsModelId: 'ships-model-id' }), { userAgent: 'crew-test', name: 'test-ship' });
  await tracker.beatShip("Brad's Mac");

  assert.equal(bodies.length, 1);
  assert.ok(typeof bodies[0]!.last_seen === 'string' && bodies[0]!.last_seen);
  assert.ok(typeof bodies[0]!.host === 'string' && bodies[0]!.host);
  assert.equal(bodies[0]!.pid, process.pid);
  assert.equal('engaged' in bodies[0]!, false, 'a plain heartbeat must not touch engagement state');
});

test('beatEngaged() marks the ship engaged, naming the route, ticket and since-when', async (t) => {
  const bodies: Array<Record<string, unknown>> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (init?.body) bodies.push(JSON.parse(init.body as string));
    if (url.includes('/records/ship-1')) return new Response(JSON.stringify({ id: 'ship-1' }), { status: 200 });
    return new Response(JSON.stringify([{ id: 'ship-1', name: "Brad's Mac" }]), { status: 200 });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const tracker = new Tracker(makeRoute({ shipsModelId: 'ships-model-id' }), { userAgent: 'crew-test', name: 'test-ship' });
  await tracker.beatEngaged("Brad's Mac", 'synthesis', 'ticket-uuid-1');

  assert.equal(bodies.length, 1);
  assert.equal(bodies[0]!.engaged, true);
  assert.equal(bodies[0]!.engaged_connection, 'synthesis');
  assert.equal(bodies[0]!.engaged_ticket_id, 'ticket-uuid-1');
  assert.ok(typeof bodies[0]!.engaged_since === 'string' && bodies[0]!.engaged_since);
});

test('beatIdle() clears engagement back to idle', async (t) => {
  const bodies: Array<Record<string, unknown>> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (init?.body) bodies.push(JSON.parse(init.body as string));
    if (url.includes('/records/ship-1')) return new Response(JSON.stringify({ id: 'ship-1' }), { status: 200 });
    return new Response(JSON.stringify([{ id: 'ship-1', name: "Brad's Mac" }]), { status: 200 });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const tracker = new Tracker(makeRoute({ shipsModelId: 'ships-model-id' }), { userAgent: 'crew-test', name: 'test-ship' });
  await tracker.beatIdle("Brad's Mac");

  assert.equal(bodies.length, 1);
  assert.equal(bodies[0]!.engaged, false);
  assert.equal(bodies[0]!.engaged_since, null);
  assert.equal(bodies[0]!.engaged_connection, null);
  assert.equal(bodies[0]!.engaged_ticket_id, null);
});

test('updateTunnelState() PATCHes tunnel_status onto this ship\'s own Ships row (ISSUE-553)', async (t) => {
  const bodies: Array<Record<string, unknown>> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (init?.body) bodies.push(JSON.parse(init.body as string));
    if (url.includes('/records/ship-1')) return new Response(JSON.stringify({ id: 'ship-1' }), { status: 200 });
    return new Response(JSON.stringify([{ id: 'ship-1', name: "Brad's Mac" }]), { status: 200 });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const tracker = new Tracker(makeRoute({ shipsModelId: 'ships-model-id' }), { userAgent: 'crew-test', name: 'test-ship' });
  await tracker.updateTunnelState("Brad's Mac", { tunnel_status: 'connected' });

  assert.equal(bodies.length, 1);
  assert.equal(bodies[0]!.tunnel_status, 'connected');
});

test('updateTunnelState() is a no-op when the workspace has no Ships row for this ship name', async (t) => {
  let calls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => { calls++; return new Response('[]', { status: 200 }); }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const tracker = new Tracker(makeRoute({ shipsModelId: 'ships-model-id' }), { userAgent: 'crew-test', name: 'test-ship' });
  await tracker.updateTunnelState("Brad's Mac", { tunnel_status: 'disconnected' });

  // One GET to look the row up, no PATCH to follow since nothing was found.
  assert.equal(calls, 1);
});

test('repoRow() is undefined when the workspace has no Repos table', async (t) => {
  let calls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => { calls++; return new Response('{}', { status: 200 }); }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const tracker = new Tracker(makeRoute(), { userAgent: 'crew-test', name: 'test-ship' });
  assert.equal(await tracker.repoRow('repo-1'), undefined);
  assert.equal(calls, 0);
});

test('repoRow() returns the row, project_id included', async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ id: 'repo-1', project_id: 'proj-1' }), { status: 200 })) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const tracker = new Tracker(makeRoute({ reposModelId: 'repos-model-id' }), { userAgent: 'crew-test', name: 'test-ship' });
  assert.deepEqual(await tracker.repoRow('repo-1'), { id: 'repo-1', project_id: 'proj-1' });
});

test('repoRow() is undefined, not thrown, when the row is gone', async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response('not found', { status: 404 })) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const tracker = new Tracker(makeRoute({ reposModelId: 'repos-model-id' }), { userAgent: 'crew-test', name: 'test-ship' });
  assert.equal(await tracker.repoRow('repo-1'), undefined);
});

test('projectRow() is undefined when the workspace has no Projects table', async (t) => {
  let calls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => { calls++; return new Response('{}', { status: 200 }); }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const tracker = new Tracker(makeRoute(), { userAgent: 'crew-test', name: 'test-ship' });
  assert.equal(await tracker.projectRow('proj-1'), undefined);
  assert.equal(calls, 0);
});

test('projectRow() returns the row, issue_prefix included', async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ id: 'proj-1', issue_prefix: 'CREW' }), { status: 200 })) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const tracker = new Tracker(makeRoute({ areaModelId: 'projects-model-id' }), { userAgent: 'crew-test', name: 'test-ship' });
  assert.deepEqual(await tracker.projectRow('proj-1'), { id: 'proj-1', issue_prefix: 'CREW' });
});

/**
 * Mock just enough of the Tablation API for the authorship probe (CREW-1371):
 * each table's field metadata, the Ships list, and every record create.
 */
function mockAuthorshipApi(
  t: { after(fn: () => void): void },
  opts: { issueFields: string[]; commentFields: string[]; operatorRow?: Record<string, unknown>; ships: Array<{ id: string; name: string }> },
): Array<{ model: string; body: Record<string, unknown> }> {
  const creates: Array<{ model: string; body: Record<string, unknown> }> = [];
  const originalFetch = globalThis.fetch;
  const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const path = url.pathname;
    if (init?.method === 'POST' && path.endsWith('/records')) {
      const model = path.split('/')[3]!;
      creates.push({ model, body: JSON.parse(init.body as string) });
      return json({ id: 'new-row', issue_id: 'ISSUE-1' });
    }
    if (path === '/api/data-models/issues-model-id') {
      return json({ id: 'issues-model-id', fields: opts.issueFields.map((columnName) => ({ columnName })) });
    }
    if (path === '/api/data-models/comments-model-id') {
      return json({ id: 'comments-model-id', fields: opts.commentFields.map((columnName) => ({ columnName })) });
    }
    if (path === '/api/data-models/ships-model-id/records') return json(opts.ships);
    if (path === '/api/data-models/crew-model-id/records/operator-id') {
      return opts.operatorRow ? json(opts.operatorRow) : new Response('{}', { status: 404 });
    }
    return json([]);
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  return creates;
}

const ROUTE_WITH_SHIPS = () => makeRoute({ shipsModelId: 'ships-model-id' });

test('fileTicket() stamps filed_by_id and ship_id when the Issues table has them (CREW-1371)', async (t) => {
  const creates = mockAuthorshipApi(t, {
    issueFields: ['title', 'filed_by_id', 'ship_id'],
    commentFields: ['body'],
    ships: [{ id: 'ship-row-1', name: 'test-ship' }],
  });
  const tracker = new Tracker(ROUTE_WITH_SHIPS(), { userAgent: 'crew-test', name: 'test-ship' });
  await tracker.fileTicket({ title: 'boom' }, 'seat-dev');

  assert.equal(creates.length, 1);
  assert.equal(creates[0]!.model, 'issues-model-id');
  assert.deepEqual(creates[0]!.body, { title: 'boom', filed_by_id: 'seat-dev', ship_id: 'ship-row-1' });
});

test('fileTicket() omits authorship columns the Issues table does not have yet (CREW-1371)', async (t) => {
  const creates = mockAuthorshipApi(t, {
    issueFields: ['title'],
    commentFields: ['body'],
    ships: [{ id: 'ship-row-1', name: 'test-ship' }],
  });
  const tracker = new Tracker(ROUTE_WITH_SHIPS(), { userAgent: 'crew-test', name: 'test-ship' });
  await tracker.fileTicket({ title: 'boom' }, 'seat-dev');

  assert.deepEqual(creates[0]!.body, { title: 'boom' });
});

test('fileTicket() writes no ship_id when this ship has no Ships row, but still stamps the filer', async (t) => {
  const creates = mockAuthorshipApi(t, {
    issueFields: ['filed_by_id', 'ship_id'],
    commentFields: [],
    ships: [{ id: 'ship-row-1', name: 'some-other-ship' }],
  });
  const tracker = new Tracker(ROUTE_WITH_SHIPS(), { userAgent: 'crew-test', name: 'test-ship' });
  await tracker.fileTicket({ title: 'boom' }, 'seat-dev');

  assert.deepEqual(creates[0]!.body, { title: 'boom', filed_by_id: 'seat-dev' });
});

const PERSON = { id: 'operator-id', user_id: 'user-1' };

async function filedWith(
  t: { after: (fn: () => void) => void },
  o: { issueFields?: string[]; operatorRow?: Record<string, unknown>; route?: Route; fields?: Record<string, unknown> },
): Promise<Record<string, unknown>> {
  const creates = mockAuthorshipApi(t, {
    issueFields: o.issueFields ?? ['title', 'operator_id'], commentFields: [], ships: [], operatorRow: o.operatorRow,
  });
  const tracker = new Tracker(o.route ?? ROUTE_WITH_SHIPS(), { userAgent: 'crew-test', name: 'test-ship' });
  await tracker.fileTicket(o.fields ?? { title: 'boom' }, 'seat-dev');
  return creates[0]!.body;
}

test('fileTicket() stamps the operator whose Crew row has a User (CREW-4232)', async (t) => {
  assert.deepEqual(await filedWith(t, { operatorRow: PERSON }), { title: 'boom', operator_id: 'operator-id' });
});

test('fileTicket() leaves the operator out for a row with no User, an agent row or a missing row (CREW-4232)', async (t) => {
  for (const operatorRow of [{ id: 'operator-id', user_id: null }, { ...PERSON, agent_id: 'agent-1' }, undefined]) {
    assert.deepEqual(await filedWith(t, { operatorRow }), { title: 'boom' });
  }
});

test('fileTicket() never puts a seat row in the operator column (CREW-4232)', async (t) => {
  const route = ROUTE_WITH_SHIPS();
  route.resolved!.seats = { dev: 'operator-id' };
  assert.deepEqual(await filedWith(t, { operatorRow: PERSON, route }), { title: 'boom' });
});

test('fileTicket() writes nothing when the machine has no operator (CREW-4232)', async (t) => {
  const route = ROUTE_WITH_SHIPS();
  route.resolved!.operator = '';
  assert.deepEqual(await filedWith(t, { operatorRow: PERSON, route }), { title: 'boom' });
});

test('fileTicket() is unchanged when Issues has no operator column (CREW-4232)', async (t) => {
  assert.deepEqual(await filedWith(t, { issueFields: ['title'], operatorRow: PERSON }), { title: 'boom' });
});

test('fileTicket() writes the column an app maps issues.operator to (CREW-4232)', async (t) => {
  const route = ROUTE_WITH_SHIPS();
  route.contract = { columns: { operator: 'owner_person' } } as Route['contract'];
  assert.deepEqual(
    await filedWith(t, { issueFields: ['title', 'owner_person'], operatorRow: PERSON, route }),
    { title: 'boom', owner_person: 'operator-id' },
  );
});

test('fileTicket() keeps an operator the caller already set (CREW-4232)', async (t) => {
  assert.deepEqual(
    await filedWith(t, { operatorRow: PERSON, fields: { title: 'boom', operator_id: 'someone-else' } }),
    { title: 'boom', operator_id: 'someone-else' },
  );
});

test('postEvent() posts to the Issues event log with the seat as actor and the ship in metadata (CREW-1574)', async (t) => {
  mockAuthorshipApi(t, { issueFields: [], commentFields: ['body'], ships: [{ id: 'ship-row-1', name: 'test-ship' }] });
  const calls: Array<{ method?: string; url: string; body: Record<string, unknown> }> = [];
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/events')) {
      calls.push({ method: init?.method, url, body: JSON.parse(init!.body as string) });
      return new Response('{}', { status: 201 });
    }
    return inner(input, init);
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = inner; });
  const tracker = new Tracker(ROUTE_WITH_SHIPS(), { userAgent: 'crew-test', name: 'test-ship' });
  await tracker.postEvent('ticket-1', 'hello', 'seat-dev', 'pushed');

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.method, 'POST');
  assert.match(calls[0]!.url, /\/api\/data-models\/issues-model-id\/records\/ticket-1\/events$/);
  assert.deepEqual(calls[0]!.body, {
    type: 'pushed', message: 'hello', actorRecordId: 'seat-dev', metadata: { ship_id: 'ship-row-1' },
  });
});

test('postEvent() names the missing setting when the Issues table has no event log (CREW-1574)', async (t) => {
  mockAuthorshipApi(t, { issueFields: [], commentFields: [], ships: [] });
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    /\/events(\?|$)/.test(String(input)) ? new Response('{}', { status: 404 }) : inner(input, init)) as typeof fetch;
  t.after(() => { globalThis.fetch = inner; });
  const tracker = new Tracker(ROUTE_WITH_SHIPS(), { userAgent: 'crew-test', name: 'test-ship' });

  await assert.rejects(() => tracker.postEvent('ticket-1', 'hello', 'seat-dev'), /Event log/);
  assert.equal(await tracker.hasEventLog(), false);
});

test('events() asks the table-wide log for one event_type, newest first, and reads a missing log as empty (CREW-1574)', async (t) => {
  const urls: string[] = [];
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const url = String(input);
    urls.push(url);
    if (url.includes('/events')) {
      return new Response(JSON.stringify([
        { record_id: 'a', event_type: 'stalled', message: 'old', occurred_at: '2026-10-12T00:00:00Z' },
        { record_id: 'a', event_type: 'stalled', message: 'new', occurred_at: '2026-10-12T01:00:00Z' },
        { record_id: 'b', event_type: 'pushed', message: 'other type', occurred_at: '2026-10-12T02:00:00Z' },
      ]), { status: 200 });
    }
    return new Response('[]', { status: 200 });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = inner; });
  const tracker = new Tracker(makeRoute(), { userAgent: 'crew-test', name: 'test-ship' });

  const rows = await tracker.events('stalled');
  assert.deepEqual(rows.map((r) => r.message), ['new', 'old']);
  assert.match(decodeURIComponent(urls[0]!), /\/api\/data-models\/issues-model-id\/events\?.*"columnName":"event_type","operator":"EQ","value":"stalled"/);
  assert.equal((await tracker.latestEvent('a', 'stalled'))?.message, 'new');
  assert.equal(await tracker.latestEvent('zzz', 'stalled'), undefined);

  globalThis.fetch = (async () => new Response('{}', { status: 404 })) as typeof fetch;
  assert.deepEqual(await tracker.events('stalled'), []);
});

test('events() reads a 5xx, an HTML error page or a dropped connection as empty and warns once (CREW-1774)', async (t) => {
  const inner = globalThis.fetch;
  t.after(() => { globalThis.fetch = inner; });
  const tracker = new Tracker(makeRoute(), { userAgent: 'crew-test', name: 'test-ship' });
  const warns: string[] = [];
  tracker.onReadFailure = (m) => warns.push(m);

  globalThis.fetch = (async () => new Response('bad gateway', { status: 502 })) as typeof fetch;
  assert.deepEqual(await tracker.events('stalled'), []);
  assert.equal(warns.length, 1);
  assert.match(warns[0]!, /stalled events failed: HTTP 502/);

  globalThis.fetch = (async () => new Response('<!DOCTYPE html><html></html>', {
    status: 200, headers: { 'content-type': 'text/html' },
  })) as typeof fetch;
  assert.deepEqual(await tracker.events('pushed'), []);
  assert.equal(warns.length, 2);

  globalThis.fetch = (async () => { throw new TypeError('fetch failed'); }) as typeof fetch;
  assert.deepEqual(await tracker.events('pushed'), []);
  assert.equal(warns.length, 3);

  globalThis.fetch = (async () => new Response('{}', { status: 404 })) as typeof fetch;
  assert.deepEqual(await tracker.events('stalled'), []);
  assert.equal(warns.length, 3);
});

test('missingAuthorshipColumns() names each column the workspace lacks, so doctor can say what to add', async (t) => {
  mockAuthorshipApi(t, {
    issueFields: ['filed_by_id'],
    commentFields: ['body'],
    ships: [],
  });
  const tracker = new Tracker(ROUTE_WITH_SHIPS(), { userAgent: 'crew-test', name: 'test-ship' });

  assert.deepEqual(await tracker.missingAuthorshipColumns(), ['Issues.operator_id', 'Issues.ship_id', 'Issues.held_by_ship_id', 'Comments.ship_id']);
});

test('missingRuntimeColumns() names the forge_host / kind / instance_class / relay_url columns a workspace lacks (ISSUE-2791)', async (t) => {
  const originalFetch = globalThis.fetch;
  const fields: Record<string, string[]> = {
    'repos-model-id': ['name'],
    'ships-model-id': ['name', 'kind'],
  };
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const id = new URL(input instanceof Request ? input.url : String(input)).pathname.split('/').pop()!;
    return new Response(JSON.stringify({ id, fields: (fields[id] ?? []).map((columnName) => ({ columnName })) }), { status: 200 });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const tracker = new Tracker(makeRoute({ shipsModelId: 'ships-model-id', reposModelId: 'repos-model-id' }), { userAgent: 'crew-test', name: 'test-ship' });
  assert.deepEqual(await tracker.missingRuntimeColumns(), ['Repos.forge_host', 'Ships.instance_class', 'Ships.relay_url']);

  fields['repos-model-id'] = ['forge_host'];
  fields['ships-model-id'] = ['kind', 'instance_class', 'relay_url'];
  assert.deepEqual(await tracker.missingRuntimeColumns(), []);
});

test('beatShip() carries the open attention items when the Ships table has the column, omits them when it does not (CREW-1373)', async (t) => {
  const { mkdtempSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { State } = await import('../src/state.ts');
  const dir = mkdtempSync(join(tmpdir(), 'crew-trk-att-'));
  new State(dir).shipAttention().persist([
    { remedy: { action: 'none' }, kind: 'role_parked', key: 'role_parked:qa', message: 'qa parked', since: '2026-10-05T00:00:00.000Z' },
  ]);

  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const run = async (row: Record<string, unknown>) => {
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (init?.body) bodies.push(JSON.parse(init.body as string));
      if (url.includes('/records/ship-1')) return new Response(JSON.stringify({ id: 'ship-1' }), { status: 200 });
      return new Response(JSON.stringify([{ id: 'ship-1', name: "Brad's Mac", ...row }]), { status: 200 });
    }) as typeof fetch;
    const tracker = new Tracker(makeRoute({ shipsModelId: 'ships-model-id' }), { userAgent: 'crew-test', stateDir: dir });
    await tracker.beatShip("Brad's Mac");
    return bodies;
  };

  const withColumn = await run({ attention: null });
  assert.equal(withColumn.length, 1);
  assert.deepEqual((withColumn[0]!.attention as Array<{ key: string }>).map((i) => i.key), ['role_parked:qa']);

  const withoutColumn = await run({});
  assert.equal('attention' in withoutColumn[0]!, false, 'an install without the column must not be sent it');
});

// CREW-1558: the attachments probe reads the Issues `attachments` field's own
// REFERENCE target — the Media Library table — and reads null for a table
// without the column, a type with no target, or unreadable metadata.
function mockIssuesModel(t: { after(fn: () => void): void }, fields: unknown[] | null): void {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === '/api/data-models/issues-model-id') {
      if (fields === null) return new Response('nope', { status: 500 });
      return new Response(JSON.stringify({ id: 'issues-model-id', fields }), { status: 200 });
    }
    return new Response('[]', { status: 200 });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
}

test('attachmentsProbe() names the Media Library table the attachments reference points at (CREW-1558)', async (t) => {
  mockIssuesModel(t, [
    { columnName: 'title' },
    { columnName: 'attachments', fieldType: { kind: 'REFERENCE', targetModelId: 'media-library-model-id' } },
  ]);
  const tracker = new Tracker(makeRoute(), { userAgent: 'crew-test', name: 'test-ship' });
  assert.deepEqual(await tracker.attachmentsProbe(), { mediaLibraryModelId: 'media-library-model-id' });
});

test('attachmentsProbe() reads null without the column, without a target, or when metadata cannot be read', async (t) => {
  mockIssuesModel(t, [{ columnName: 'title' }]);
  assert.deepEqual(await new Tracker(makeRoute(), { userAgent: 'crew-test', name: 'test-ship' }).attachmentsProbe(), { mediaLibraryModelId: null });
});

test('attachmentsProbe() reads null for an attachments column whose type names no target', async (t) => {
  mockIssuesModel(t, [{ columnName: 'attachments', fieldType: { kind: 'STRUCTURED' } }]);
  assert.deepEqual(await new Tracker(makeRoute(), { userAgent: 'crew-test', name: 'test-ship' }).attachmentsProbe(), { mediaLibraryModelId: null });
});

test('attachmentsProbe() reads null when the Issues metadata cannot be read', async (t) => {
  mockIssuesModel(t, null);
  assert.deepEqual(await new Tracker(makeRoute(), { userAgent: 'crew-test', name: 'test-ship' }).attachmentsProbe(), { mediaLibraryModelId: null });
});

test('labelsProbe() and labelNames() read a link column through its target table (CREW-4928)', async (t) => {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
    const body = path.endsWith('/data-models/labels-model') ? { id: 'labels-model', fields: [{ columnName: 'name' }, { columnName: 'color' }] }
      : path.includes('/data-models/labels-model/records/') ? (path.endsWith('/ok') ? { id: 'ok', name: 'PR-Review' } : null)
      : path.includes('/data-models/') ? { id: 'x', fields: [{ columnName: 'title' }, { columnName: 'labels', fieldType: { kind: 'REFERENCE', targetModelId: 'labels-model' } }] }
      : null;
    return body ? new Response(JSON.stringify(body), { status: 200 }) : new Response('{}', { status: 404 });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = original; });
  const tracker = new Tracker(makeRoute(), { userAgent: 'crew-test', name: 'test-ship' });
  assert.deepEqual(await tracker.labelsProbe(), { kind: 'link', targetModelId: 'labels-model', nameColumn: 'name', problem: null });
  assert.deepEqual([...(await tracker.labelNames(['ok', 'missing']))], [['ok', 'PR-Review']]);
});

test('labelsProbe() reports a link target it cannot read, and a plain column as fine (CREW-4928)', async (t) => {
  mockIssuesModel(t, [{ columnName: 'labels', fieldType: { kind: 'REFERENCE', targetModelId: 'gone-model' } }]);
  const probe = await new Tracker(makeRoute(), { userAgent: 'crew-test', name: 'test-ship' }).labelsProbe();
  assert.equal(probe.kind, 'link');
  assert.match(probe.problem ?? '', /gone-model/);
});

test('labelsProbe() treats a column with no link target as names (CREW-4928)', async (t) => {
  mockIssuesModel(t, [{ columnName: 'labels', fieldType: { kind: 'PRIMITIVE' } }]);
  assert.deepEqual(await new Tracker(makeRoute(), { userAgent: 'crew-test', name: 'test-ship' }).labelsProbe(), { kind: 'plain', problem: null });
});

test('periscopesStatus() reports an absent table as absent, not as a fault (EPIC-077)', async () => {
  const tracker = new Tracker(makeRoute(), { userAgent: 'crew-test', name: 'test-ship' });
  assert.deepEqual(await tracker.periscopesStatus(), { present: false, missing: [] });
});

test('periscopesStatus() names each column a present Periscopes table lacks (EPIC-077)', async (t) => {
  const route = makeRoute();
  route.resolved!.periscopesModelId = 'periscopes-model-id';
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
    const fields = path === '/api/data-models/periscopes-model-id'
      ? ['ship_id', 'url', 'host', 'worktree', 'branch', 'isolated', 'started_at', 'last_activity_at', 'expires_at']
      : [];
    return new Response(JSON.stringify({ id: 'x', fields: fields.map((columnName) => ({ columnName })) }), { status: 200 });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = original; });
  const tracker = new Tracker(route, { userAgent: 'crew-test', name: 'test-ship' });
  assert.deepEqual(await tracker.periscopesStatus(), {
    present: true, modelId: 'periscopes-model-id', missing: ['issue_id', 'state'],
  });
});

test('retireShip() trashes a managed_instance ship\'s seats then its Ships row; any other kind is only cleared (CREW-3041)', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const run = async (kind: string) => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const method = init?.method ?? 'GET';
      const [, , , modelId, , rowId] = url.pathname.split('/');
      if (method === 'GET' && !rowId && modelId === 'ships-model-id') return new Response(JSON.stringify([{ id: 'ship-1', name: 'test-ship', kind, relay_url: 'x' }]), { status: 200 });
      if (method === 'GET' && !rowId && modelId === 'crew-model-id') {
        return new Response(JSON.stringify([
          { id: 'seat-a', ship_id: 'ship-1' }, { id: 'seat-b', ship_id: 'ship-1' }, { id: 'seat-other', ship_id: 'ship-2' },
        ]), { status: 200 });
      }
      calls.push(`${method} ${modelId}/${rowId}`);
      return new Response(method === 'DELETE' ? null : '{}', { status: method === 'DELETE' ? 204 : 200 });
    }) as typeof fetch;
    const tracker = new Tracker(makeRoute({ shipsModelId: 'ships-model-id' }), { userAgent: 'crew-test', name: 'test-ship' });
    return { res: await tracker.retireShip('test-ship'), calls };
  };

  const managed = await run('managed_instance');
  assert.deepEqual(managed.res, { found: true, removed: true, seats: 2 });
  assert.deepEqual(managed.calls, ['DELETE crew-model-id/seat-a', 'DELETE crew-model-id/seat-b', 'DELETE ships-model-id/ship-1']);

  const operator = await run('developer_machine');
  assert.deepEqual(operator.res, { found: true, removed: false, seats: 0 });
  assert.equal(operator.calls.length, 1);
  assert.ok(operator.calls[0]!.startsWith('PATCH ') || operator.calls[0]!.startsWith('PUT '), operator.calls[0]);
});

test('statusChanges() reads status rows, preferring metadata.to over the label, and degrades to empty (CREW-3144)', async (t) => {
  const urls: string[] = [];
  const inner = globalThis.fetch;
  t.after(() => { globalThis.fetch = inner; });
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    urls.push(String(input));
    return new Response(JSON.stringify([
      { record_id: 'a', event_type: 'field_changed', field: 'status', to_value: 'Approved', metadata: { to: 'accepted', api_key_id: 'key-1' }, actor_kind: 'user', actor_id: 'u1', actor_name: 'Maria', actor_record_id: 'c1', occurred_at: '2026-11-01T00:00:00Z' },
      { record_id: 'a', event_type: 'field_changed', field: 'assignee_id', to_value: 'x', occurred_at: '2026-11-02T00:00:00Z' },
      { record_id: 'b', event_type: 'field_changed', field: 'status', to_value: 'Fixed', actor_kind: 'agent', occurred_at: '2026-11-03T00:00:00Z' },
    ]), { status: 200 });
  }) as typeof fetch;
  const tracker = new Tracker(makeRoute(), { userAgent: 'crew-test', name: 'test-ship' });
  const rows = await tracker.statusChanges();
  assert.deepEqual(rows.map((r) => [r.record_id, r.to, r.actor_kind, r.actor_record_id]), [['b', 'Fixed', 'agent', null], ['a', 'accepted', 'user', 'c1']]);
  assert.match(decodeURIComponent(urls[0]!), /"columnName":"field","operator":"EQ","value":"status"/);
  assert.deepEqual(rows.map((r) => r.api_key_id), [null, 'key-1']);

  const warns: string[] = [];
  tracker.onReadFailure = (m) => warns.push(m);
  globalThis.fetch = (async () => new Response('bad gateway', { status: 502 })) as typeof fetch;
  assert.deepEqual(await tracker.statusChanges(), []);
  assert.equal(warns.length, 1);
  globalThis.fetch = (async () => new Response('{}', { status: 404 })) as typeof fetch;
  assert.deepEqual(await tracker.statusChanges(), []);
  globalThis.fetch = (async () => { throw new Error('reset'); }) as typeof fetch;
  assert.deepEqual(await tracker.statusChanges(), []);
});

test('eventLogTracksStatus() names an untracked status column and stays quiet when unreadable (CREW-3144)', async (t) => {
  const inner = globalThis.fetch;
  t.after(() => { globalThis.fetch = inner; });
  const tracker = new Tracker(makeRoute(), { userAgent: 'crew-test', name: 'test-ship' });
  const model = (tracked: string[]) => (async () => new Response(JSON.stringify({ eventLogEnabled: true, eventLogConfig: { trackedFields: tracked } }), { status: 200 })) as typeof fetch;
  globalThis.fetch = model(['assignee_id']);
  assert.equal(await tracker.eventLogTracksStatus(), false);
  globalThis.fetch = model(['status', 'assignee_id']);
  assert.equal(await tracker.eventLogTracksStatus(), true);
  globalThis.fetch = (async () => new Response('no', { status: 500 })) as typeof fetch;
  assert.equal(await tracker.eventLogTracksStatus(), null);
});
