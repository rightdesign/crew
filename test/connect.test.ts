import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  discover, listWorkspaces, renderConnection, renderExistingRouteReport, type Discovered,
  listLibraryTemplates, previewTemplateInstall, installTemplate, provisionReleaseLocks,
} from '../src/connect.ts';

/** Wires a fetch mock keyed by exact pathname+query, ignoring host/baseUrl. */
function mockFetch(routes: Record<string, unknown>) {
  const originalFetch = globalThis.fetch;
  const seen: string[] = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const key = `${url.pathname}${url.search}`;
    seen.push(key);
    if (!(key in routes)) return new Response(JSON.stringify({ message: 'not found' }), { status: 404 });
    return new Response(JSON.stringify(routes[key]), { status: 200 });
  }) as typeof fetch;
  return { restore: () => { globalThis.fetch = originalFetch; }, seen };
}

/**
 * Same idea as `mockFetch`, but also records the method and (parsed) body of
 * every call, and lets a route's response depend on the method — POST
 * `.../records` (create) and GET `.../records?limit=200` (list) share a
 * pathname but never a query string, so a plain `mockFetch` route table
 * already disambiguates them; this is only for tests that need to assert
 * *what* got written, not just that a lookup happened.
 */
function mockFetchCalls(routes: Record<string, unknown>) {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ method: string; key: string; body: unknown }> = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const key = `${url.pathname}${url.search}`;
    const method = init?.method ?? 'GET';
    calls.push({ method, key, body: init?.body ? JSON.parse(init.body as string) : undefined });
    if (!(key in routes)) return new Response(JSON.stringify({ message: 'not found' }), { status: 404 });
    return new Response(JSON.stringify(routes[key]), { status: 200 });
  }) as typeof fetch;
  return { restore: () => { globalThis.fetch = originalFetch; }, calls };
}

const BASE = { baseUrl: 'https://example.test', apiKey: 'k', userAgent: 'crew-test' };

test('discover() resolves the workspace by slug, not by echoing the input as its id', async (t) => {
  const { restore } = mockFetch({
    '/api/workspaces/issues': { id: 'ws-uuid-1', name: 'Issue Tracker' },
    '/api/auth/me?workspaceId=ws-uuid-1': { role: 'WORKSPACE_ADMIN' },
    '/api/projects/bar?workspaceId=ws-uuid-1': { id: 'proj-1', name: 'Bar' },
    '/api/data-models?projectId=proj-1': [
      { id: 'issues-model', name: 'Issues' },
      { id: 'comments-model', name: 'Comments' },
      { id: 'crew-model', name: 'Crew' },
    ],
    '/api/data-models/crew-model/records?limit=200': [],
  });
  t.after(restore);

  const found = await discover({ ...BASE, workspace: 'issues', project: 'bar' });
  assert.equal(found.workspaceId, 'ws-uuid-1');
  assert.equal(found.workspaceName, 'Issue Tracker');
  assert.equal(found.projectId, 'proj-1');
});

test('a project name (not a slug) still resolves, falling back to a case-insensitive list match', async (t) => {
  const { restore } = mockFetch({
    '/api/workspaces/issues': { id: 'ws-1' },
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_USER' },
    // The slug-shaped lookup 404s (route absent from this mock's table) —
    // "Issues" is a display name, not a slug.
    '/api/projects?workspaceId=ws-1': [{ id: 'proj-9', name: 'Issues' }],
    '/api/data-models?projectId=proj-9': [{ id: 'i', name: 'Issues' }],
    '/api/data-models/undefined/records?limit=200': [],
  });
  t.after(restore);

  const found = await discover({ ...BASE, workspace: 'issues', project: 'Issues' });
  assert.equal(found.projectId, 'proj-9');
  assert.equal(found.projectName, 'Issues');
});

test('no project given, exactly one qualifies: it is picked without asking', async (t) => {
  const { restore } = mockFetch({
    '/api/workspaces/issues': { id: 'ws-1' },
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_USER' },
    '/api/projects?workspaceId=ws-1': [
      { id: 'p-issues', name: 'Issues', slug: 'issues-proj' },
      { id: 'p-marketing', name: 'Marketing', slug: 'marketing' },
    ],
    '/api/data-models?projectId=p-issues': [
      { id: 'i', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'm', name: 'Crew' },
    ],
    '/api/data-models?projectId=p-marketing': [{ id: 'pages', name: 'Pages' }],
    '/api/data-models/m/records?limit=200': [],
  });
  t.after(restore);

  const found = await discover({ ...BASE, workspace: 'issues' });
  assert.equal(found.projectId, 'p-issues');
  assert.equal(found.projectOptions, undefined);
  assert.ok(!found.problems.some((p) => p.includes('qualif')), 'no ambiguity/qualification problem expected');
});

test('no project given: a project installed from crew.issues is picked by source-template identifier, even if renamed/reslugged, with no ambiguity prompt even when another project also qualifies', async (t) => {
  const { restore } = mockFetch({
    '/api/workspaces/issues': { id: 'ws-1' },
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_USER' },
    '/api/projects?workspaceId=ws-1': [
      { id: 'p-tracker', name: 'Our Tracker', slug: 'our-tracker', sourceTemplateId: 'crew.issues' },
      { id: 'p-other', name: 'Other Issues-Shaped Project', slug: 'other', sourceTemplateId: null },
    ],
    '/api/data-models?projectId=p-tracker': [
      { id: 'i', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'm', name: 'Crew' },
    ],
    '/api/data-models?projectId=p-other': [{ id: 'i', name: 'Issues' }],
    '/api/data-models/m/records?limit=200': [],
  });
  t.after(restore);

  const found = await discover({ ...BASE, workspace: 'issues' });
  assert.equal(found.projectId, 'p-tracker');
  assert.equal(found.projectOptions, undefined);
});

test('no project given: a project installed from tablation.issues is picked by source-template identifier', async (t) => {
  const { restore } = mockFetch({
    '/api/workspaces/issues': { id: 'ws-1' },
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_USER' },
    '/api/projects?workspaceId=ws-1': [
      { id: 'p-tracker', name: 'Our Tracker', slug: 'our-tracker', sourceTemplateId: 'tablation.issues' },
      { id: 'p-other', name: 'Other Issues-Shaped Project', slug: 'other', sourceTemplateId: null },
    ],
    '/api/data-models?projectId=p-tracker': [
      { id: 'i', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'm', name: 'Crew' },
    ],
    '/api/data-models?projectId=p-other': [{ id: 'i', name: 'Issues' }],
    '/api/data-models/m/records?limit=200': [],
  });
  t.after(restore);

  const found = await discover({ ...BASE, workspace: 'issues' });
  assert.equal(found.projectId, 'p-tracker');
  assert.equal(found.projectOptions, undefined);
});

test('no project given: a successor template id is matched through the by-identifier lookup when the platform exposes it', async (t) => {
  const { restore } = mockFetch({
    '/api/workspaces/issues': { id: 'ws-1' },
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_USER' },
    '/api/projects?workspaceId=ws-1': [
      { id: 'p-tracker', name: 'Our Tracker', slug: 'our-tracker', sourceTemplateId: 'tpl-live' },
      { id: 'p-other', name: 'Other Issues-Shaped Project', slug: 'other', sourceTemplateId: null },
    ],
    '/api/data-models?projectId=p-tracker': [
      { id: 'i', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'm', name: 'Crew' },
    ],
    '/api/data-models?projectId=p-other': [{ id: 'i', name: 'Issues' }],
    '/api/data-models/m/records?limit=200': [],
    '/api/library-templates/by-identifier/tablation.issues': { id: 'tpl-live', identifier: 'tablation.issues' },
  });
  t.after(restore);

  const found = await discover({ ...BASE, workspace: 'issues' });
  assert.equal(found.projectId, 'p-tracker');
  assert.equal(found.projectOptions, undefined);
});

test('no project given: falls back to slug `issues` when no project carries the source-template identifier', async (t) => {
  const { restore } = mockFetch({
    '/api/workspaces/issues': { id: 'ws-1' },
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_USER' },
    '/api/projects?workspaceId=ws-1': [
      { id: 'p-issues', name: 'Issues', slug: 'issues' },
      { id: 'p-other', name: 'Other', slug: 'other' },
    ],
    '/api/data-models?projectId=p-issues': [
      { id: 'i', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'm', name: 'Crew' },
    ],
    '/api/data-models/m/records?limit=200': [],
  });
  t.after(restore);

  const found = await discover({ ...BASE, workspace: 'issues' });
  assert.equal(found.projectId, 'p-issues');
});

test('no project given: a slug-`issues` project missing required tables falls through to the ordinary qualifying-project search, not a hard failure', async (t) => {
  const { restore } = mockFetch({
    '/api/workspaces/issues': { id: 'ws-1' },
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_USER' },
    '/api/projects?workspaceId=ws-1': [
      { id: 'p-issues', name: 'Issues', slug: 'issues' },
      { id: 'p-real', name: 'Real Tracker', slug: 'real-tracker' },
    ],
    '/api/data-models?projectId=p-issues': [{ id: 'pages', name: 'Pages' }],
    '/api/data-models?projectId=p-real': [
      { id: 'i', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'm', name: 'Crew' },
    ],
    '/api/data-models/m/records?limit=200': [],
  });
  t.after(restore);

  const found = await discover({ ...BASE, workspace: 'issues' });
  assert.equal(found.projectId, 'p-real');
});

test('no project given, more than one qualifies: refused as an ambiguity, not guessed', async (t) => {
  const { restore } = mockFetch({
    '/api/workspaces/issues': { id: 'ws-1' },
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_USER' },
    '/api/projects?workspaceId=ws-1': [
      { id: 'p-a', name: 'Team A', slug: 'team-a' },
      { id: 'p-b', name: 'Team B', slug: 'team-b' },
    ],
    '/api/data-models?projectId=p-a': [{ id: 'i', name: 'Issues' }],
    '/api/data-models?projectId=p-b': [{ id: 'i', name: 'Issues' }],
  });
  t.after(restore);

  const found = await discover({ ...BASE, workspace: 'issues' });
  assert.equal(found.projectId, undefined);
  assert.equal(found.projectOptions?.length, 2);
  assert.ok(found.problems.some((p) => p.includes('team-a') && p.includes('team-b')));
});

test('no project qualifies: an admin is told they can install a template', async (t) => {
  const { restore } = mockFetch({
    '/api/workspaces/issues': { id: 'ws-1' },
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_ADMIN' },
    '/api/projects?workspaceId=ws-1': [{ id: 'p-a', name: 'Marketing' }],
    '/api/data-models?projectId=p-a': [{ id: 'pages', name: 'Pages' }],
  });
  t.after(restore);

  const found = await discover({ ...BASE, workspace: 'issues' });
  assert.equal(found.projectId, undefined);
  assert.ok(found.problems.some((p) => /install an Issues-tracker template/.test(p)));
  assert.equal(found.offerTemplateInstall, true);
});

test('no project qualifies: a plain member is told to ask an admin, not offered install', async (t) => {
  const { restore } = mockFetch({
    '/api/workspaces/issues': { id: 'ws-1' },
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_USER' },
    '/api/projects?workspaceId=ws-1': [{ id: 'p-a', name: 'Marketing' }],
    '/api/data-models?projectId=p-a': [{ id: 'pages', name: 'Pages' }],
  });
  t.after(restore);

  const found = await discover({ ...BASE, workspace: 'issues' });
  assert.ok(found.problems.some((p) => /ask a workspace admin/.test(p)));
  assert.ok(!found.problems.some((p) => /install an Issues-tracker template/.test(p)));
  assert.equal(found.offerTemplateInstall, false);
});

test('discover() carries the resolved workspace and project slugs, not just their display names', async (t) => {
  const { restore } = mockFetch({
    '/api/workspaces/issues': { id: 'ws-uuid-1', slug: 'issues', name: 'Issue Tracker' },
    '/api/auth/me?workspaceId=ws-uuid-1': { role: 'WORKSPACE_ADMIN' },
    '/api/projects/bar?workspaceId=ws-uuid-1': { id: 'proj-1', slug: 'bar', name: 'Bar' },
    '/api/data-models?projectId=proj-1': [
      { id: 'issues-model', name: 'Issues' },
      { id: 'comments-model', name: 'Comments' },
      { id: 'crew-model', name: 'Crew' },
    ],
    '/api/data-models/crew-model/records?limit=200': [],
  });
  t.after(restore);

  const found = await discover({ ...BASE, workspace: 'issues', project: 'bar' });
  assert.equal(found.workspaceSlug, 'issues');
  assert.equal(found.projectSlug, 'bar');
});

test('discover() auto-matches operator to the hold whose email matches this key\'s own identity', async (t) => {
  const { restore } = mockFetch({
    '/api/workspaces/issues': { id: 'ws-1' },
    '/api/data-models/agents?workspaceId=ws-1': { id: 'agents-model' },
    '/api/data-models/agents-model/records?limit=200': [
      { id: 'agent-dev', name: 'Developer' }, { id: 'agent-design', name: 'Design' }, { id: 'agent-qa', name: 'QA' },
      { id: 'agent-triage', name: 'Triage' }, { id: 'agent-pair', name: 'Pair' },
    ],
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_ADMIN', email: 'brad@example.test' },
    '/api/projects/bar?workspaceId=ws-1': { id: 'proj-1', name: 'Bar' },
    '/api/data-models?projectId=proj-1': [
      { id: 'i', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'crew-model', name: 'Crew' },
    ],
    '/api/data-models/crew-model/records?limit=200': [
      { id: 'seat-dev', name: 'Developer' },
      { id: 'hold-pair', name: 'Pair agent', agent_id: 'agent-pair', email: 'pair@example.test' },
      { id: 'hold-brad', name: 'Brad C.', email: 'brad@example.test' },
    ],
  });
  t.after(restore);

  const found = await discover({ ...BASE, workspace: 'issues', project: 'bar' });
  assert.equal(found.operator, 'hold-brad');
});

test('discover() leaves operator unset when several holds remain and no email matches', async (t) => {
  const { restore } = mockFetch({
    '/api/workspaces/issues': { id: 'ws-1' },
    '/api/data-models/agents?workspaceId=ws-1': { id: 'agents-model' },
    '/api/data-models/agents-model/records?limit=200': [
      { id: 'agent-dev', name: 'Developer' }, { id: 'agent-design', name: 'Design' }, { id: 'agent-qa', name: 'QA' },
      { id: 'agent-triage', name: 'Triage' }, { id: 'agent-pair', name: 'Pair' },
    ],
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_ADMIN', email: 'nobody@example.test' },
    '/api/projects/bar?workspaceId=ws-1': { id: 'proj-1', name: 'Bar' },
    '/api/data-models?projectId=proj-1': [
      { id: 'i', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'crew-model', name: 'Crew' },
    ],
    '/api/data-models/crew-model/records?limit=200': [
      { id: 'hold-brad', name: 'Brad C.', email: 'brad@example.test' },
      { id: 'hold-someone-else', name: 'Someone Else', email: 'someone@example.test' },
    ],
  });
  t.after(restore);

  const found = await discover({ ...BASE, workspace: 'issues', project: 'bar' });
  assert.equal(found.operator, undefined);
  assert.equal(found.holds.length, 2);
});

// CREW-978: a fresh (no previous resolved file) non-interactive `connect`
// against a workspace with exactly one non-seat Crew row and no email match
// used to leave `operator` unset — which then wrote a resolved file with no
// `operator` key at all, silently dropping the whole route on next load
// (`loadConfig`'s `operator is required`). One candidate is no more
// ambiguous than an exact email match, so `discover()` now picks it the
// same way.
test('discover() picks the operator when exactly one hold remains, even with no email match', async (t) => {
  const { restore } = mockFetch({
    '/api/workspaces/issues': { id: 'ws-1' },
    '/api/data-models/agents?workspaceId=ws-1': { id: 'agents-model' },
    '/api/data-models/agents-model/records?limit=200': [
      { id: 'agent-dev', name: 'Developer' }, { id: 'agent-design', name: 'Design' }, { id: 'agent-qa', name: 'QA' },
      { id: 'agent-triage', name: 'Triage' }, { id: 'agent-pair', name: 'Pair' },
    ],
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_ADMIN', email: 'nobody@example.test' },
    '/api/projects/bar?workspaceId=ws-1': { id: 'proj-1', name: 'Bar' },
    '/api/data-models?projectId=proj-1': [
      { id: 'i', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'crew-model', name: 'Crew' },
    ],
    '/api/data-models/crew-model/records?limit=200': [
      { id: 'hold-pair', name: 'Pair agent', agent_id: 'agent-pair', email: 'pair@example.test' },
      { id: 'hold-brad', name: 'Brad C.', email: 'brad@example.test' },
    ],
  });
  t.after(restore);

  const found = await discover({ ...BASE, workspace: 'issues', project: 'bar' });
  // "Pair agent" is claimed as the pair seat, not left as a hold — leaving
  // hold-brad as the only actual hold, and thus the operator.
  assert.equal(found.holds.length, 1);
  assert.equal(found.operator, 'hold-brad');
});

test('discover() best-effort-matches a "pair" Crew row into seats.pair, and drops it from holds', async (t) => {
  const { restore } = mockFetch({
    '/api/workspaces/issues': { id: 'ws-1' },
    '/api/data-models/agents?workspaceId=ws-1': { id: 'agents-model' },
    '/api/data-models/agents-model/records?limit=200': [
      { id: 'agent-dev', name: 'Developer' }, { id: 'agent-design', name: 'Design' }, { id: 'agent-qa', name: 'QA' },
      { id: 'agent-triage', name: 'Triage' }, { id: 'agent-pair', name: 'Pair' },
    ],
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_ADMIN' },
    '/api/projects/bar?workspaceId=ws-1': { id: 'proj-1', name: 'Bar' },
    '/api/data-models?projectId=proj-1': [
      { id: 'i', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'crew-model', name: 'Crew' },
    ],
    '/api/data-models/crew-model/records?limit=200': [
      { id: 'hold-pair', name: 'Pair agent', agent_id: 'agent-pair' },
      { id: 'hold-brad', name: 'Brad C.' },
    ],
  });
  t.after(restore);

  const found = await discover({ ...BASE, workspace: 'issues', project: 'bar' });
  assert.equal(found.seats.pair, 'hold-pair');
  assert.deepEqual(found.holds.map((h) => h.id), ['hold-brad']);
});

test('discover() reports no problem when no "pair" Crew row exists — it is optional, unlike the four polled seats', async (t) => {
  const { restore } = mockFetch({
    '/api/workspaces/issues': { id: 'ws-1' },
    '/api/data-models/agents?workspaceId=ws-1': { id: 'agents-model' },
    '/api/data-models/agents-model/records?limit=200': [
      { id: 'agent-dev', name: 'Developer' }, { id: 'agent-design', name: 'Design' }, { id: 'agent-qa', name: 'QA' },
      { id: 'agent-triage', name: 'Triage' }, { id: 'agent-pair', name: 'Pair' },
    ],
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_ADMIN' },
    '/api/projects/bar?workspaceId=ws-1': { id: 'proj-1', name: 'Bar' },
    '/api/data-models?projectId=proj-1': [
      { id: 'i', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'crew-model', name: 'Crew' },
    ],
    '/api/data-models/crew-model/records?limit=200': [
      { id: 'hold-brad', name: 'Brad C.' },
    ],
  });
  t.after(restore);

  const found = await discover({ ...BASE, workspace: 'issues', project: 'bar' });
  assert.equal(found.seats.pair, undefined);
  assert.ok(!found.problems.some((p) => p.includes('pair')));
});

test('discover() flags a status CHOICE value the default contract does not name (ISSUE-467)', async (t) => {
  const { restore } = mockFetch({
    '/api/workspaces/issues': { id: 'ws-1' },
    '/api/data-models/agents?workspaceId=ws-1': { id: 'agents-model' },
    '/api/data-models/agents-model/records?limit=200': [
      { id: 'agent-dev', name: 'Developer' }, { id: 'agent-design', name: 'Design' }, { id: 'agent-qa', name: 'QA' },
      { id: 'agent-triage', name: 'Triage' }, { id: 'agent-pair', name: 'Pair' },
    ],
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_ADMIN' },
    '/api/projects/bar?workspaceId=ws-1': { id: 'proj-1', name: 'Bar' },
    '/api/data-models?projectId=proj-1': [
      { id: 'issues-model', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'crew-model', name: 'Crew' },
    ],
    '/api/data-models/crew-model/records?limit=200': [],
    '/api/data-models/issues-model': {
      fields: [
        {
          columnName: 'status',
          fieldType: {
            choiceOptions: [
              { value: 'new', label: 'New', position: 0 },
              { value: 'accepted', label: 'Approved', position: 1 },
              { value: 'closed_escalated', label: 'Escalated', position: 2 },
              { value: 'triage', label: 'Triage', position: 3 },
              { value: 'draft', label: 'Draft', position: 4 },
            ],
          },
        },
      ],
    },
  });
  t.after(restore);

  const found = await discover({ ...BASE, workspace: 'issues', project: 'bar' });
  assert.deepEqual(
    found.unrecognizedStatuses,
    [{ value: 'closed_escalated', label: 'Escalated', position: 2 }, { value: 'triage', label: 'Triage', position: 3 }],
  );
});

test('discover() reports no unrecognized statuses when every value matches DEFAULT_CONTRACT', async (t) => {
  const { restore } = mockFetch({
    '/api/workspaces/issues': { id: 'ws-1' },
    '/api/data-models/agents?workspaceId=ws-1': { id: 'agents-model' },
    '/api/data-models/agents-model/records?limit=200': [
      { id: 'agent-dev', name: 'Developer' }, { id: 'agent-design', name: 'Design' }, { id: 'agent-qa', name: 'QA' },
      { id: 'agent-triage', name: 'Triage' }, { id: 'agent-pair', name: 'Pair' },
    ],
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_ADMIN' },
    '/api/projects/bar?workspaceId=ws-1': { id: 'proj-1', name: 'Bar' },
    '/api/data-models?projectId=proj-1': [
      { id: 'issues-model', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'crew-model', name: 'Crew' },
    ],
    '/api/data-models/crew-model/records?limit=200': [],
    '/api/data-models/issues-model': {
      fields: [
        { columnName: 'status', fieldType: { choiceOptions: [{ value: 'new', position: 0 }, { value: 'verified', position: 1 }, { value: 'draft', position: 2 }] } },
      ],
    },
  });
  t.after(restore);

  const found = await discover({ ...BASE, workspace: 'issues', project: 'bar' });
  assert.deepEqual(found.unrecognizedStatuses, []);
});

test('discover() leaves unrecognizedStatuses undefined rather than failing the whole connect when the Issues model cannot be read', async (t) => {
  const { restore } = mockFetch({
    '/api/workspaces/issues': { id: 'ws-1' },
    '/api/data-models/agents?workspaceId=ws-1': { id: 'agents-model' },
    '/api/data-models/agents-model/records?limit=200': [
      { id: 'agent-dev', name: 'Developer' }, { id: 'agent-design', name: 'Design' }, { id: 'agent-qa', name: 'QA' },
      { id: 'agent-triage', name: 'Triage' }, { id: 'agent-pair', name: 'Pair' },
    ],
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_ADMIN' },
    '/api/projects/bar?workspaceId=ws-1': { id: 'proj-1', name: 'Bar' },
    '/api/data-models?projectId=proj-1': [
      { id: 'issues-model', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'crew-model', name: 'Crew' },
    ],
    '/api/data-models/crew-model/records?limit=200': [],
    // No '/api/data-models/issues-model' route registered — mockFetch 404s it.
  });
  t.after(restore);

  const found = await discover({ ...BASE, workspace: 'issues', project: 'bar' });
  assert.equal(found.unrecognizedStatuses, undefined);
  assert.equal(found.projectId, 'proj-1');
});

test('discover() with no `ship` given never provisions — same workspace-wide, unscoped search as before (ISSUE-610)', async (t) => {
  const { restore, calls } = mockFetchCalls({
    '/api/workspaces/issues': { id: 'ws-1' },
    '/api/data-models/agents?workspaceId=ws-1': { id: 'agents-model' },
    '/api/data-models/agents-model/records?limit=200': [
      { id: 'agent-dev', name: 'Developer' }, { id: 'agent-design', name: 'Design' }, { id: 'agent-qa', name: 'QA' },
      { id: 'agent-triage', name: 'Triage' }, { id: 'agent-pair', name: 'Pair' },
    ],
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_ADMIN' },
    '/api/projects/bar?workspaceId=ws-1': { id: 'proj-1', name: 'Bar' },
    '/api/data-models?projectId=proj-1': [
      { id: 'i', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'crew-model', name: 'Crew' },
      { id: 'ships-model', name: 'Ships' },
    ],
    '/api/data-models/crew-model/records?limit=200': [{ id: 'seat-dev', name: 'Developer agent', agent_id: 'agent-dev' }],
  });
  t.after(restore);

  const found = await discover({ ...BASE, workspace: 'issues', project: 'bar' });
  assert.equal(found.seats.dev, 'seat-dev');
  assert.deepEqual(found.provisioning, []);
  assert.ok(!calls.some((c) => c.method === 'POST' || c.method === 'PATCH'), 'no writes without `ship`');
});

test('discover() creates the Ships row when this ship has no row yet, and reports it in provisioning (ISSUE-610)', async (t) => {
  const { restore, calls } = mockFetchCalls({
    '/api/workspaces/issues': { id: 'ws-1' },
    '/api/data-models/agents?workspaceId=ws-1': { id: 'agents-model' },
    '/api/data-models/agents-model/records?limit=200': [
      { id: 'agent-dev', name: 'Developer' }, { id: 'agent-design', name: 'Design' }, { id: 'agent-qa', name: 'QA' },
      { id: 'agent-triage', name: 'Triage' }, { id: 'agent-pair', name: 'Pair' },
    ],
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_ADMIN' },
    '/api/projects/bar?workspaceId=ws-1': { id: 'proj-1', name: 'Bar' },
    '/api/data-models?projectId=proj-1': [
      { id: 'i', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'crew-model', name: 'Crew' },
      { id: 'ships-model', name: 'Ships' },
    ],
    '/api/data-models/ships-model/records?limit=200': [],
    '/api/data-models/ships-model/records': { id: 'ship-new' },
    '/api/data-models/crew-model/records?limit=200': [
      { id: 'seat-dev', name: 'Developer agent', agent_id: 'agent-dev', ship_id: 'ship-new' },
      { id: 'seat-design', name: 'Design agent', agent_id: 'agent-design', ship_id: 'ship-new' },
      { id: 'seat-qa', name: 'QA agent', agent_id: 'agent-qa', ship_id: 'ship-new' },
      { id: 'seat-triage', name: 'Triage agent', agent_id: 'agent-triage', ship_id: 'ship-new' },
    ],
    // The per-ship Release row (CREW-1371) is created alongside the new Ships row.
    '/api/data-models/crew-model/records': { id: 'release-new' },
  });
  t.after(restore);

  const found = await discover({
    ...BASE, workspace: 'issues', project: 'bar', ship: { name: "Brad's MacBook", platform: 'macos' },
  });
  assert.equal(found.seats.dev, 'seat-dev');
  assert.ok(found.provisioning.some((p) => p.includes('created Ships row')));
  const createShip = calls.find((c) => c.method === 'POST' && c.key === '/api/data-models/ships-model/records');
  assert.deepEqual(createShip?.body, { name: "Brad's MacBook", platform: 'macos', host_passengers: false });
});

test('discover() writes kind=developer_machine on a new Ships row only when the column exists (ISSUE-2791)', async (t) => {
  const run = async (withColumn: boolean) => {
    const { restore, calls } = mockFetchCalls({
      '/api/workspaces/issues': { id: 'ws-1' },
      '/api/data-models/agents?workspaceId=ws-1': { id: 'agents-model' },
    '/api/data-models/agents-model/records?limit=200': [
      { id: 'agent-dev', name: 'Developer' }, { id: 'agent-design', name: 'Design' }, { id: 'agent-qa', name: 'QA' },
      { id: 'agent-triage', name: 'Triage' }, { id: 'agent-pair', name: 'Pair' },
    ],
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_ADMIN' },
      '/api/projects/bar?workspaceId=ws-1': { id: 'proj-1', name: 'Bar' },
      '/api/data-models?projectId=proj-1': [
        { id: 'i', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'crew-model', name: 'Crew' },
        { id: 'ships-model', name: 'Ships' },
      ],
      '/api/data-models/ships-model': { fields: [{ columnName: 'host_passengers' }, ...(withColumn ? [{ columnName: 'kind' }] : [])] },
      '/api/data-models/ships-model/records?limit=200': [],
      '/api/data-models/ships-model/records': { id: 'ship-new' },
      '/api/data-models/crew-model/records?limit=200': [],
      '/api/data-models/crew-model/records': { id: 'seat-new' },
    });
    try {
      await discover({ ...BASE, workspace: 'issues', project: 'bar', ship: { name: "Brad's MacBook" } });
      return calls.find((c) => c.method === 'POST' && c.key === '/api/data-models/ships-model/records')?.body as Record<string, unknown>;
    } finally { restore(); }
  };
  assert.equal((await run(true)).kind, 'developer_machine');
  assert.equal('kind' in (await run(false)), false);
});

test('discover() creates a Release Crew row scoped to this ship, records it as releaseSeat, and never lists it as a hold (CREW-1371)', async (t) => {
  const { restore, calls } = mockFetchCalls({
    '/api/workspaces/issues': { id: 'ws-1' },
    '/api/data-models/agents?workspaceId=ws-1': { id: 'agents-model' },
    '/api/data-models/agents-model/records?limit=200': [
      { id: 'agent-dev', name: 'Developer' }, { id: 'agent-design', name: 'Design' }, { id: 'agent-qa', name: 'QA' },
      { id: 'agent-triage', name: 'Triage' }, { id: 'agent-pair', name: 'Pair' },
    ],
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_ADMIN' },
    '/api/projects/bar?workspaceId=ws-1': { id: 'proj-1', name: 'Bar' },
    '/api/data-models?projectId=proj-1': [
      { id: 'i', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'crew-model', name: 'Crew' },
      { id: 'ships-model', name: 'Ships' },
    ],
    '/api/data-models/ships-model/records?limit=200': [{ id: 'ship-1', name: 'Box' }],
    '/api/data-models/ships-model/records/ship-1': { id: 'ship-1' },
    '/api/data-models/crew-model/records?limit=200': [
      { id: 'seat-dev', name: 'Developer agent', agent_id: 'agent-dev', ship_id: 'ship-1' },
      { id: 'seat-design', name: 'Design agent', agent_id: 'agent-design', ship_id: 'ship-1' },
      { id: 'seat-qa', name: 'QA agent', agent_id: 'agent-qa', ship_id: 'ship-1' },
      { id: 'seat-triage', name: 'Triage agent', agent_id: 'agent-triage', ship_id: 'ship-1' },
    ],
    '/api/data-models/crew-model/records': { id: 'release-new' },
  });
  t.after(restore);

  const found = await discover({ ...BASE, workspace: 'issues', project: 'bar', ship: SHIP });
  assert.equal(found.releaseSeat, 'release-new');
  assert.ok(found.provisioning.includes('created Crew row for the release seat'));
  const create = calls.find((c) => c.method === 'POST' && c.key === '/api/data-models/crew-model/records');
  assert.deepEqual(create?.body, { name: 'Release agent', ship_id: 'ship-1' });
  assert.ok(!found.holds.some((h) => h.id === 'release-new'), 'the release row is not a person or a session');
  assert.ok(!Object.values(found.seats).includes('release-new'), 'the release row is not a polled seat');
});

test('discover() keeps a hold Crew row that belongs to another ship (CREW-1390)', async (t) => {
  const { restore } = mockFetchCalls({
    '/api/workspaces/issues': { id: 'ws-1' },
    '/api/data-models/agents?workspaceId=ws-1': { id: 'agents-model' },
    '/api/data-models/agents-model/records?limit=200': [
      { id: 'agent-dev', name: 'Developer' }, { id: 'agent-design', name: 'Design' }, { id: 'agent-qa', name: 'QA' },
      { id: 'agent-triage', name: 'Triage' }, { id: 'agent-pair', name: 'Pair' },
    ],
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_ADMIN', email: 'brad@example.test' },
    '/api/projects/bar?workspaceId=ws-1': { id: 'proj-1', name: 'Bar' },
    '/api/data-models?projectId=proj-1': [
      { id: 'i', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'crew-model', name: 'Crew' },
      { id: 'ships-model', name: 'Ships' },
    ],
    '/api/data-models/ships-model/records?limit=200': [{ id: 'ship-1', name: 'Box' }, { id: 'ship-2', name: 'Other' }],
    '/api/data-models/ships-model/records/ship-1': { id: 'ship-1' },
    '/api/data-models/crew-model/records?limit=200': [
      { id: 'seat-dev', name: 'Developer agent', agent_id: 'agent-dev', ship_id: 'ship-1' },
      { id: 'seat-design', name: 'Design agent', agent_id: 'agent-design', ship_id: 'ship-1' },
      { id: 'seat-qa', name: 'QA agent', agent_id: 'agent-qa', ship_id: 'ship-1' },
      { id: 'seat-triage', name: 'Triage agent', agent_id: 'agent-triage', ship_id: 'ship-1' },
      { id: 'release-1', name: 'Release agent', ship_id: 'ship-1' },
      // The operator's row is scoped to a different ship, with a user_id.
      { id: 'hold-brad', name: 'Brad C.', email: 'brad@example.test', ship_id: 'ship-2', user_id: 'ident-brad' },
    ],
  });
  t.after(restore);

  const found = await discover({ ...BASE, workspace: 'issues', project: 'bar', ship: SHIP, storedSeats: STORED_RELEASE });
  assert.deepEqual(found.holds.map((h) => h.id), ['hold-brad']);
  assert.equal(found.operator, 'hold-brad');
});

test('discover() stamps host_passengers on a newly-created Ships row when this route\'s config says true (ISSUE-644)', async (t) => {
  const { restore, calls } = mockFetchCalls({
    '/api/workspaces/issues': { id: 'ws-1' },
    '/api/data-models/agents?workspaceId=ws-1': { id: 'agents-model' },
    '/api/data-models/agents-model/records?limit=200': [
      { id: 'agent-dev', name: 'Developer' }, { id: 'agent-design', name: 'Design' }, { id: 'agent-qa', name: 'QA' },
      { id: 'agent-triage', name: 'Triage' }, { id: 'agent-pair', name: 'Pair' },
    ],
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_ADMIN' },
    '/api/projects/bar?workspaceId=ws-1': { id: 'proj-1', name: 'Bar' },
    '/api/data-models?projectId=proj-1': [
      { id: 'i', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'crew-model', name: 'Crew' },
      { id: 'ships-model', name: 'Ships' },
    ],
    '/api/data-models/ships-model/records?limit=200': [],
    '/api/data-models/ships-model/records': { id: 'ship-new' },
    '/api/data-models/crew-model/records?limit=200': [],
    '/api/data-models/crew-model/records': { id: 'seat-new' },
  });
  t.after(restore);

  await discover({
    ...BASE, workspace: 'issues', project: 'bar',
    ship: { name: "Brad's MacBook", platform: 'macos', hostPassengers: true },
  });
  const createShip = calls.find((c) => c.method === 'POST' && c.key === '/api/data-models/ships-model/records');
  assert.deepEqual(createShip?.body, { name: "Brad's MacBook", platform: 'macos', host_passengers: true });
});

test('discover() PATCHes host_passengers onto an existing Ships row when it disagrees with this route\'s config (ISSUE-644)', async (t) => {
  const { restore, calls } = mockFetchCalls({
    '/api/workspaces/issues': { id: 'ws-1' },
    '/api/data-models/agents?workspaceId=ws-1': { id: 'agents-model' },
    '/api/data-models/agents-model/records?limit=200': [
      { id: 'agent-dev', name: 'Developer' }, { id: 'agent-design', name: 'Design' }, { id: 'agent-qa', name: 'QA' },
      { id: 'agent-triage', name: 'Triage' }, { id: 'agent-pair', name: 'Pair' },
    ],
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_ADMIN' },
    '/api/projects/bar?workspaceId=ws-1': { id: 'proj-1', name: 'Bar' },
    '/api/data-models?projectId=proj-1': [
      { id: 'i', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'crew-model', name: 'Crew' },
      { id: 'ships-model', name: 'Ships' },
    ],
    '/api/data-models/ships-model/records?limit=200': [
      { id: 'ship-1', name: "Brad's MacBook", host_passengers: false },
    ],
    '/api/data-models/ships-model/records/ship-1': { id: 'ship-1' },
    '/api/data-models/crew-model/records?limit=200': [],
    '/api/data-models/crew-model/records': { id: 'seat-new' },
  });
  t.after(restore);

  const found = await discover({
    ...BASE, workspace: 'issues', project: 'bar',
    ship: { name: "Brad's MacBook", hostPassengers: true },
  });
  assert.ok(found.provisioning.some((p) => p.includes('synced host_passengers=true')));
  const patchShip = calls.find((c) => c.method === 'PATCH' && c.key === '/api/data-models/ships-model/records/ship-1');
  assert.deepEqual(patchShip?.body, { host_passengers: true });
});

test('discover() syncs host_periscopes only when the Ships table has the column (CREW-2853)', async (t) => {
  const run = async (row: Record<string, unknown>, withColumn: boolean) => {
    const { restore, calls } = mockFetchCalls({
      '/api/workspaces/issues': { id: 'ws-1' },
      '/api/data-models/agents?workspaceId=ws-1': { id: 'agents-model' },
    '/api/data-models/agents-model/records?limit=200': [
      { id: 'agent-dev', name: 'Developer' }, { id: 'agent-design', name: 'Design' }, { id: 'agent-qa', name: 'QA' },
      { id: 'agent-triage', name: 'Triage' }, { id: 'agent-pair', name: 'Pair' },
    ],
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_ADMIN' },
      '/api/projects/bar?workspaceId=ws-1': { id: 'proj-1', name: 'Bar' },
      '/api/data-models?projectId=proj-1': [
        { id: 'i', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'crew-model', name: 'Crew' },
        { id: 'ships-model', name: 'Ships' },
      ],
      '/api/data-models/ships-model': { fields: [{ columnName: 'host_passengers' }, ...(withColumn ? [{ columnName: 'host_periscopes' }] : [])] },
      '/api/data-models/ships-model/records?limit=200': [row],
      '/api/data-models/ships-model/records/ship-1': { id: 'ship-1' },
      '/api/data-models/crew-model/records?limit=200': [],
      '/api/data-models/crew-model/records': { id: 'seat-new' },
    });
    try {
      const found = await discover({
        ...BASE, workspace: 'issues', project: 'bar',
        ship: { name: "Brad's MacBook", hostPassengers: true, hostPeriscopes: true },
      });
      return { found, patch: calls.find((c) => c.method === 'PATCH' && c.key === '/api/data-models/ships-model/records/ship-1') };
    } finally { restore(); }
  };
  const withCol = await run({ id: 'ship-1', name: "Brad's MacBook", host_passengers: true, host_periscopes: false }, true);
  assert.deepEqual(withCol.patch?.body, { host_periscopes: true });
  assert.ok(withCol.found.provisioning.some((p) => p.includes('synced host_periscopes=true')));
  const noCol = await run({ id: 'ship-1', name: "Brad's MacBook", host_passengers: true }, false);
  assert.equal(noCol.patch, undefined);
  void t;
});

test('discover() leaves an existing Ships row alone when host_passengers already matches this route\'s config (ISSUE-644)', async (t) => {
  const { restore, calls } = mockFetchCalls({
    '/api/workspaces/issues': { id: 'ws-1' },
    '/api/data-models/agents?workspaceId=ws-1': { id: 'agents-model' },
    '/api/data-models/agents-model/records?limit=200': [
      { id: 'agent-dev', name: 'Developer' }, { id: 'agent-design', name: 'Design' }, { id: 'agent-qa', name: 'QA' },
      { id: 'agent-triage', name: 'Triage' }, { id: 'agent-pair', name: 'Pair' },
    ],
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_ADMIN' },
    '/api/projects/bar?workspaceId=ws-1': { id: 'proj-1', name: 'Bar' },
    '/api/data-models?projectId=proj-1': [
      { id: 'i', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'crew-model', name: 'Crew' },
      { id: 'ships-model', name: 'Ships' },
    ],
    '/api/data-models/ships-model/records?limit=200': [
      { id: 'ship-1', name: "Brad's MacBook", host_passengers: true },
    ],
    '/api/data-models/crew-model/records?limit=200': [],
    '/api/data-models/crew-model/records': { id: 'seat-new' },
  });
  t.after(restore);

  const found = await discover({
    ...BASE, workspace: 'issues', project: 'bar',
    ship: { name: "Brad's MacBook", hostPassengers: true },
  });
  assert.ok(!found.provisioning.some((p) => p.includes('host_passengers')));
  assert.ok(!calls.some((c) => c.method === 'PATCH' && c.key.includes('/ships-model/records/')));
});

test('discover() PATCHes ssh_public_key onto an existing Ships row when it disagrees with what this ship holds (ISSUE-553)', async (t) => {
  const { restore, calls } = mockFetchCalls({
    '/api/workspaces/issues': { id: 'ws-1' },
    '/api/data-models/agents?workspaceId=ws-1': { id: 'agents-model' },
    '/api/data-models/agents-model/records?limit=200': [
      { id: 'agent-dev', name: 'Developer' }, { id: 'agent-design', name: 'Design' }, { id: 'agent-qa', name: 'QA' },
      { id: 'agent-triage', name: 'Triage' }, { id: 'agent-pair', name: 'Pair' },
    ],
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_ADMIN' },
    '/api/projects/bar?workspaceId=ws-1': { id: 'proj-1', name: 'Bar' },
    '/api/data-models?projectId=proj-1': [
      { id: 'i', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'crew-model', name: 'Crew' },
      { id: 'ships-model', name: 'Ships' },
    ],
    '/api/data-models/ships-model/records?limit=200': [
      { id: 'ship-1', name: "Brad's MacBook", ssh_public_key: 'ssh-ed25519 OLD crew-ship' },
    ],
    '/api/data-models/ships-model/records/ship-1': { id: 'ship-1' },
    '/api/data-models/crew-model/records?limit=200': [],
    '/api/data-models/crew-model/records': { id: 'seat-new' },
  });
  t.after(restore);

  const found = await discover({
    ...BASE, workspace: 'issues', project: 'bar',
    ship: { name: "Brad's MacBook", sshPublicKey: 'ssh-ed25519 NEW crew-ship' },
  });
  assert.ok(found.provisioning.some((p) => p.includes('synced ssh_public_key')));
  const patchShip = calls.find((c) => c.method === 'PATCH' && c.key === '/api/data-models/ships-model/records/ship-1');
  assert.deepEqual(patchShip?.body, { ssh_public_key: 'ssh-ed25519 NEW crew-ship' });
});

test('discover() leaves ssh_public_key alone when this ship offers none (e.g. ssh-keygen unavailable) — never clobbers a working key with nothing (ISSUE-553)', async (t) => {
  const { restore, calls } = mockFetchCalls({
    '/api/workspaces/issues': { id: 'ws-1' },
    '/api/data-models/agents?workspaceId=ws-1': { id: 'agents-model' },
    '/api/data-models/agents-model/records?limit=200': [
      { id: 'agent-dev', name: 'Developer' }, { id: 'agent-design', name: 'Design' }, { id: 'agent-qa', name: 'QA' },
      { id: 'agent-triage', name: 'Triage' }, { id: 'agent-pair', name: 'Pair' },
    ],
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_ADMIN' },
    '/api/projects/bar?workspaceId=ws-1': { id: 'proj-1', name: 'Bar' },
    '/api/data-models?projectId=proj-1': [
      { id: 'i', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'crew-model', name: 'Crew' },
      { id: 'ships-model', name: 'Ships' },
    ],
    '/api/data-models/ships-model/records?limit=200': [
      { id: 'ship-1', name: "Brad's MacBook", ssh_public_key: 'ssh-ed25519 EXISTING crew-ship' },
    ],
    '/api/data-models/crew-model/records?limit=200': [],
    '/api/data-models/crew-model/records': { id: 'seat-new' },
  });
  t.after(restore);

  const found = await discover({
    ...BASE, workspace: 'issues', project: 'bar',
    ship: { name: "Brad's MacBook" },
  });
  assert.ok(!found.provisioning.some((p) => p.includes('ssh_public_key')));
  assert.ok(!calls.some((c) => c.method === 'PATCH' && c.key.includes('/ships-model/records/')));
});

test('discover() claims a pre-existing, unscoped Crew row for this ship rather than creating a duplicate (ISSUE-610)', async (t) => {
  const { restore, calls } = mockFetchCalls({
    '/api/workspaces/issues': { id: 'ws-1' },
    '/api/data-models/agents?workspaceId=ws-1': { id: 'agents-model' },
    '/api/data-models/agents-model/records?limit=200': [
      { id: 'agent-dev', name: 'Developer' }, { id: 'agent-design', name: 'Design' }, { id: 'agent-qa', name: 'QA' },
      { id: 'agent-triage', name: 'Triage' }, { id: 'agent-pair', name: 'Pair' },
    ],
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_ADMIN' },
    '/api/projects/bar?workspaceId=ws-1': { id: 'proj-1', name: 'Bar' },
    '/api/data-models?projectId=proj-1': [
      { id: 'i', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'crew-model', name: 'Crew' },
      { id: 'ships-model', name: 'Ships' },
    ],
    '/api/data-models/ships-model/records?limit=200': [{ id: 'ship-1', name: "Brad's MacBook" }],
    '/api/data-models/crew-model/records?limit=200': [
      // No ship_id — this is the single-machine-era row the ticket's own
      // framing describes; claiming it (not duplicating it) is the point.
      { id: 'seat-dev', name: 'Developer agent', agent_id: 'agent-dev' },
      { id: 'hold-brad', name: 'Brad C.' },
    ],
    '/api/data-models/crew-model/records/seat-dev': { id: 'seat-dev', ship_id: 'ship-1' },
    // design/qa/triage have no row at all in this fixture — each gets
    // created fresh, same as the dedicated "creates a new row" test below.
    '/api/data-models/crew-model/records': { id: 'seat-new' },
  });
  t.after(restore);

  const found = await discover({
    ...BASE, workspace: 'issues', project: 'bar', ship: { name: "Brad's MacBook" },
  });
  assert.equal(found.seats.dev, 'seat-dev');
  assert.ok(found.provisioning.some((p) => p.includes('claimed existing Crew row for the dev seat')));
  const claim = calls.find((c) => c.method === 'PATCH' && c.key === '/api/data-models/crew-model/records/seat-dev');
  assert.deepEqual(claim?.body, { ship_id: 'ship-1' });
  // design/qa/triage have no row at all in this fixture (only "dev" was
  // seeded) — created fresh rather than left unresolved, same as the
  // dedicated "creates a new row" test.
  assert.ok(found.provisioning.some((p) => p === 'created Crew row for the design seat'));
});

test('discover() creates a new, ship-scoped Crew row for a lane with no row at all, linked to its Agents-table persona (ISSUE-610)', async (t) => {
  const { restore, calls } = mockFetchCalls({
    '/api/workspaces/issues': { id: 'ws-1' },
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_ADMIN' },
    '/api/projects/bar?workspaceId=ws-1': { id: 'proj-1', name: 'Bar' },
    '/api/data-models?projectId=proj-1': [
      { id: 'i', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'crew-model', name: 'Crew' },
      { id: 'ships-model', name: 'Ships' },
    ],
    '/api/data-models/ships-model/records?limit=200': [{ id: 'ship-1', name: "Brad's MacBook" }],
    '/api/data-models/agents?workspaceId=ws-1': { id: 'agents-model' },
    '/api/data-models/agents-model/records?limit=200': [{ id: 'agent-dev', name: 'Developer' }],
    '/api/data-models/crew-model/records?limit=200': [],
    '/api/data-models/crew-model/records': { id: 'seat-dev-new' },
  });
  t.after(restore);

  const found = await discover({
    ...BASE, workspace: 'issues', project: 'bar', ship: { name: "Brad's MacBook" },
  });
  assert.equal(found.seats.dev, 'seat-dev-new');
  assert.ok(found.provisioning.some((p) => p === 'created Crew row for the dev seat'));
  const createCrew = calls.find((c) => c.method === 'POST' && c.key === '/api/data-models/crew-model/records');
  assert.deepEqual(createCrew?.body, { name: 'Developer agent', ship_id: 'ship-1', agent_id: 'agent-dev' });
});

test('discover() keeps a renamed seat row via its agent_id instead of creating a duplicate (CREW-3326)', async (t) => {
  const { restore, calls } = mockFetchCalls({
    '/api/workspaces/issues': { id: 'ws-1' },
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_ADMIN' },
    '/api/projects/bar?workspaceId=ws-1': { id: 'proj-1', name: 'Bar' },
    '/api/data-models?projectId=proj-1': [
      { id: 'i', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'crew-model', name: 'Crew' },
      { id: 'ships-model', name: 'Ships' },
    ],
    '/api/data-models/ships-model/records?limit=200': [{ id: 'ship-1', name: "Brad's MacBook" }],
    '/api/data-models/agents?workspaceId=ws-1': { id: 'agents-model' },
    '/api/data-models/agents-model/records?limit=200': [{ id: 'agent-dev', name: 'Developer' }],
    '/api/data-models/crew-model/records?limit=200': [
      { id: 'renamed-dev', name: 'Torchic', ship_id: 'ship-1', agent_id: 'agent-dev' },
    ],
    '/api/data-models/crew-model/records': { id: 'seat-new' },
  });
  t.after(restore);

  const found = await discover({
    ...BASE, workspace: 'issues', project: 'bar', ship: { name: "Brad's MacBook" },
  });
  assert.equal(found.seats.dev, 'renamed-dev');
  assert.ok(!found.provisioning.includes('created Crew row for the dev seat'));
  const devCreates = calls.filter((c) => c.method === 'POST' && c.key === '/api/data-models/crew-model/records'
    && (c.body as { name?: string })?.name === 'Developer agent');
  assert.equal(devCreates.length, 0);
});

test('discover() skips all provisioning on a dry run — writes nothing, falls back to the unscoped search (ISSUE-610)', async (t) => {
  const { restore, calls } = mockFetchCalls({
    '/api/workspaces/issues': { id: 'ws-1' },
    '/api/data-models/agents?workspaceId=ws-1': { id: 'agents-model' },
    '/api/data-models/agents-model/records?limit=200': [
      { id: 'agent-dev', name: 'Developer' }, { id: 'agent-design', name: 'Design' }, { id: 'agent-qa', name: 'QA' },
      { id: 'agent-triage', name: 'Triage' }, { id: 'agent-pair', name: 'Pair' },
    ],
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_ADMIN' },
    '/api/projects/bar?workspaceId=ws-1': { id: 'proj-1', name: 'Bar' },
    '/api/data-models?projectId=proj-1': [
      { id: 'i', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'crew-model', name: 'Crew' },
      { id: 'ships-model', name: 'Ships' },
    ],
    '/api/data-models/crew-model/records?limit=200': [{ id: 'seat-dev', name: 'Developer agent', agent_id: 'agent-dev' }],
  });
  t.after(restore);

  const found = await discover({
    ...BASE, workspace: 'issues', project: 'bar', ship: { name: "Brad's MacBook" }, dryRun: true,
  });
  assert.equal(found.seats.dev, 'seat-dev');
  assert.deepEqual(found.provisioning, []);
  assert.ok(!calls.some((c) => c.method === 'POST' || c.method === 'PATCH'), 'dry run writes nothing');
});

const DRY_ROUTES = {
  '/api/workspaces/issues': { id: 'ws-1' },
  '/api/data-models/agents?workspaceId=ws-1': { id: 'agents-model' },
  '/api/data-models/agents-model/records?limit=200': [
    { id: 'agent-dev', name: 'Developer' }, { id: 'agent-design', name: 'Design' }, { id: 'agent-qa', name: 'QA' },
    { id: 'agent-triage', name: 'Triage' }, { id: 'agent-pair', name: 'Pair' },
  ],
  '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_ADMIN' },
  '/api/projects/bar?workspaceId=ws-1': { id: 'proj-1', name: 'Bar' },
  '/api/data-models?projectId=proj-1': [
    { id: 'i', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'crew-model', name: 'Crew' },
    { id: 'ships-model', name: 'Ships' },
  ],
  '/api/data-models/ships-model/records?limit=200': [{ id: 'ship-other', name: 'Other Mac' }],
};

test('discover() dry run with no Ships row ignores another ship\'s seat rows and previews would-create (CREW-2471)', async (t) => {
  const { restore, calls } = mockFetchCalls({
    ...DRY_ROUTES,
    '/api/data-models/crew-model/records?limit=200': [
      { id: 'o-dev', name: 'Developer agent', agent_id: 'agent-dev', ship_id: 'ship-other' },
      { id: 'o-design', name: 'Design agent', agent_id: 'agent-design', ship_id: 'ship-other' },
      { id: 'o-qa', name: 'QA agent', agent_id: 'agent-qa', ship_id: 'ship-other' },
      { id: 'o-triage', name: 'Triage agent', agent_id: 'agent-triage', ship_id: 'ship-other' },
    ],
  });
  t.after(restore);

  const found = await discover({ ...BASE, workspace: 'issues', project: 'bar', ship: { name: "Brad's MacBook" }, dryRun: true });
  assert.deepEqual(found.seats, {});
  assert.deepEqual(found.seatRows?.map((r) => [r.role, r.action]), [
    ['dev', 'would-create'], ['design', 'would-create'], ['qa', 'would-create'], ['triage', 'would-create'],
  ]);
  assert.deepEqual(found.problems.filter((p) => p.includes('seat — create')), []);
  assert.ok(!calls.some((c) => c.method === 'POST' || c.method === 'PATCH'), 'dry run writes nothing');
});

test('discover() dry run claims legacy unscoped rows and reports the owning ship of a matched seat (CREW-2471)', async (t) => {
  const { restore } = mockFetchCalls({
    ...DRY_ROUTES,
    '/api/data-models/ships-model/records?limit=200': [{ id: 'ship-1', name: "Brad's MacBook" }, { id: 'ship-other', name: 'Other Mac' }],
    '/api/data-models/crew-model/records?limit=200': [
      { id: 'legacy-dev', name: 'Developer agent', agent_id: 'agent-dev' },
      { id: 'o-design', name: 'Design agent', agent_id: 'agent-design', ship_id: 'ship-other' },
      { id: 'mine-qa', name: 'QA agent', agent_id: 'agent-qa', ship_id: 'ship-1' },
    ],
  });
  t.after(restore);

  const found = await discover({ ...BASE, workspace: 'issues', project: 'bar', ship: { name: "Brad's MacBook" }, dryRun: true });
  assert.equal(found.seats.dev, 'legacy-dev');
  assert.equal(found.seats.qa, 'mine-qa');
  const by = Object.fromEntries((found.seatRows ?? []).map((r) => [r.role, r]));
  assert.equal(by.qa?.shipId, 'ship-1');
  assert.equal(by.design?.action, 'would-create');
});

test('listWorkspaces() reads /auth/my-workspaces, not the admin-only /workspaces list', async (t) => {
  const { restore, seen } = mockFetch({
    '/api/auth/my-workspaces': {
      workspaces: [
        { slug: 'issues', name: 'Issue Tracker', role: 'WORKSPACE_ADMIN' },
        { slug: 'paradium', name: 'Paradium', role: 'WORKSPACE_USER' },
      ],
      totalCount: 2,
    },
  });
  t.after(restore);

  const found = await listWorkspaces(BASE);
  assert.deepEqual(found, [
    { slug: 'issues', name: 'Issue Tracker', role: 'WORKSPACE_ADMIN' },
    { slug: 'paradium', name: 'Paradium', role: 'WORKSPACE_USER' },
  ]);
  assert.deepEqual(seen, ['/api/auth/my-workspaces']);
});

test('listLibraryTemplates() returns the published templates as-is', async (t) => {
  const { restore } = mockFetch({
    '/api/library-templates': [{ id: 'tpl-1', name: 'Issues', identifier: 'crew.issues' }],
  });
  t.after(restore);

  const templates = await listLibraryTemplates(BASE);
  assert.deepEqual(templates, [{ id: 'tpl-1', name: 'Issues', identifier: 'crew.issues' }]);
});

test('previewTemplateInstall() reads the diff for the given template/workspace pair', async (t) => {
  const { restore } = mockFetch({
    '/api/library-templates/tpl-1/install-preview?workspaceId=ws-1': {
      hasUnresolvedConflicts: true,
      dataModels: { conflicts: [{ name: 'Issues', tableName: 'issues' }] },
      fieldTypes: { conflicts: [] },
    },
  });
  t.after(restore);

  const preview = await previewTemplateInstall(BASE, 'tpl-1', 'ws-1');
  assert.equal(preview.hasUnresolvedConflicts, true);
  assert.equal(preview.dataModels.conflicts[0]?.name, 'Issues');
});

test('installTemplate() POSTs workspaceId (and projectName when given) and returns the new project', async (t) => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    calls.push({
      url: String(input instanceof Request ? input.url : input),
      method: init?.method ?? 'GET',
      body: init?.body ? JSON.parse(init.body as string) : undefined,
    });
    return new Response(JSON.stringify({ project: { id: 'p-new', slug: 'issues-2', name: 'Issues' } }), { status: 200 });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const installed = await installTemplate(BASE, 'tpl-1', 'ws-1', 'Issues');
  assert.deepEqual(installed, { project: { id: 'p-new', slug: 'issues-2', name: 'Issues' } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.method, 'POST');
  assert.ok(calls[0]!.url.endsWith('/api/library-templates/tpl-1/install'));
  assert.deepEqual(calls[0]!.body, { workspaceId: 'ws-1', projectName: 'Issues' });
});

test('renderConnection() no longer prints a resolved: block — those ids go to the state file', () => {
  const d: Discovered = {
    workspaceId: 'ws-1', workspaceSlug: 'issues', workspaceName: 'Issue Tracker',
    projectId: 'p-1', projectSlug: 'issues', projectName: 'Issues',
    models: { issues: 'i', comments: 'c', crew: 'm' }, seats: {}, holds: [], candidates: [], problems: [], provisioning: [],
  };
  const block = renderConnection(d, 'issues/issues', '/tmp/synthesis');
  assert.ok(!block.includes('resolved:'));
  assert.ok(block.includes('route: issues/issues'));
});

test('renderConnection() prints real apiKeyFile/apiKeyVar when a device-login key had to fall back to a file (ISSUE-966)', () => {
  const d: Discovered = {
    workspaceId: 'ws-1', workspaceSlug: 'issues', workspaceName: 'Issue Tracker',
    projectId: 'p-1', projectSlug: 'issues', projectName: 'Issues',
    models: { issues: 'i', comments: 'c', crew: 'm' }, seats: {}, holds: [], candidates: [], problems: [], provisioning: [],
  };
  const block = renderConnection(d, 'issues/issues', '/tmp/synthesis', {
    apiKeyFile: '/tmp/state/keys/issues/issues.env', apiKeyVar: 'CREW_API_KEY',
  });
  assert.ok(block.includes('apiKeyFile: "/tmp/state/keys/issues/issues.env"'));
  assert.ok(block.includes('apiKeyVar: CREW_API_KEY'));
  assert.ok(!block.includes('REPLACE — a file holding'));
  assert.ok(!block.includes('REPLACE_KEY_VAR'));
});

test('renderConnection() omits apiKeyFile/apiKeyVar entirely for a keychain-backed key (ISSUE-966) — hydrateApiKeys resolves it at runtime', () => {
  const d: Discovered = {
    workspaceId: 'ws-1', workspaceSlug: 'issues', workspaceName: 'Issue Tracker',
    projectId: 'p-1', projectSlug: 'issues', projectName: 'Issues',
    models: { issues: 'i', comments: 'c', crew: 'm' }, seats: {}, holds: [], candidates: [], problems: [], provisioning: [],
  };
  const block = renderConnection(d, 'issues/issues', '/tmp/synthesis', { keychainBacked: true });
  assert.ok(!block.includes('apiKeyFile:'));
  assert.ok(!block.includes('apiKeyVar:'));
  assert.ok(!block.includes('REPLACE — a file holding'));
  assert.doesNotMatch(block, /keychain|apiKey/);
});

const reportFixture = (): Discovered => ({
  workspaceId: 'ws-1', workspaceSlug: 'issues', workspaceName: 'Issue Tracker',
  projectId: 'p-1', projectSlug: 'issues', projectName: 'Issues',
  models: { issues: 'i', comments: 'c', crew: 'm' }, seats: { dev: 'row-dev', qa: 'row-qa', pair: 'row-pair' }, holds: [], candidates: [], problems: [], provisioning: [],
  seatRows: [{ role: 'dev', id: 'row-dev', action: 'matched' }, { role: 'qa', id: 'row-qa', action: 'claimed' }],
  releaseSeat: 'row-rel', releaseSeatAction: 'created',
});

test('renderConnection() never prints a REPLACE placeholder, with or without a key store (CREW-3451)', () => {
  const d = reportFixture();
  for (const opts of [{}, { keychainBacked: true }, { apiKeyFile: '/s/k.env', apiKeyVar: 'CREW_API_KEY' }]) {
    assert.doesNotMatch(renderConnection(d, 'issues/issues', null, opts), /REPLACE/);
  }
});

test('renderConnection(): a key-store route carries no key lines, a file fallback carries real ones (CREW-3451)', () => {
  const d = reportFixture();
  const store = renderConnection(d, 'issues/issues', null, { keychainBacked: true, apiKeyFile: '/s/k.env', apiKeyVar: 'CREW_API_KEY' });
  assert.doesNotMatch(store, /apiKeyFile|apiKeyVar/);
  const file = renderConnection(d, 'issues/issues', null, { apiKeyFile: '/s/k.env', apiKeyVar: 'CREW_API_KEY' });
  assert.match(file, /apiKeyFile: "\/s\/k.env"/);
  assert.match(file, /apiKeyVar: CREW_API_KEY/);
  assert.doesNotMatch(file, /dir:/);
});

test('renderConnection(): no baseUrl line on the default server, the real URL on another (CREW-3451)', () => {
  const d = reportFixture();
  assert.doesNotMatch(renderConnection(d, 'issues/issues', null, { keychainBacked: true, baseUrl: 'https://app.tablation.com/' }), /baseUrl/);
  assert.match(renderConnection(d, 'issues/issues', null, { keychainBacked: true, baseUrl: 'https://other.example' }), /baseUrl: "https:\/\/other.example"/);
});

test('renderExistingRouteReport(): says crew.yaml was unchanged, lists each seat, prints no YAML block (CREW-3451)', () => {
  const text = renderExistingRouteReport({
    route: 'issues/issues', configFile: '/h/crew.yaml', resolvedPath: '/s/resolved/issues/issues.json', dryRun: false,
    found: reportFixture(), keys: [{ role: 'dev', action: 'minted' }],
  });
  assert.match(text, /\/h\/crew.yaml already has the route "issues\/issues"; it was not changed/);
  assert.match(text, /Resolved ids written to \/s\/resolved\/issues\/issues.json/);
  assert.match(text, /dev +Crew row row-dev — matched; key minted/);
  assert.match(text, /qa +Crew row row-qa — claimed/);
  assert.match(text, /design +no Crew row — unresolved/);
  assert.match(text, /pair +Crew row row-pair — matched/);
  assert.match(text, /release +Crew row row-rel — created/);
  assert.match(text, /Next: crew doctor issues\/issues/);
  assert.doesNotMatch(text, /REPLACE|enabled:|route:|paste/i);
  assert.match(renderExistingRouteReport({ route: 'a/b', configFile: '/c', resolvedPath: '/r', dryRun: true, found: reportFixture() }), /\(dry run\) would write \/r/);
});

/** A Ships-provisioning fixture for the owner_id tests (CREW-1286); `shipsRows` and `shipsModel` vary per test. */
function ownerFixture(me: Record<string, unknown>, shipsRows: unknown[], shipsModel?: unknown) {
  return {
    '/api/workspaces/issues': { id: 'ws-1' },
    '/api/data-models/agents?workspaceId=ws-1': { id: 'agents-model' },
    '/api/data-models/agents-model/records?limit=200': [
      { id: 'agent-dev', name: 'Developer' }, { id: 'agent-design', name: 'Design' }, { id: 'agent-qa', name: 'QA' },
      { id: 'agent-triage', name: 'Triage' }, { id: 'agent-pair', name: 'Pair' },
    ],
    '/api/auth/me?workspaceId=ws-1': me,
    '/api/projects/bar?workspaceId=ws-1': { id: 'proj-1', name: 'Bar' },
    '/api/data-models?projectId=proj-1': [
      { id: 'i', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'crew-model', name: 'Crew' },
      { id: 'ships-model', name: 'Ships' },
    ],
    '/api/data-models/ships-model/records?limit=200': shipsRows,
    '/api/data-models/ships-model/records': { id: 'ship-1' },
    ...(shipsModel ? { '/api/data-models/ships-model': shipsModel } : {}),
    '/api/data-models/ships-model/records/ship-1': { id: 'ship-1' },
    '/api/data-models/crew-model/records?limit=200': [
      { id: 'seat-dev', name: 'Developer agent', agent_id: 'agent-dev', ship_id: 'ship-1' },
      { id: 'seat-design', name: 'Design agent', agent_id: 'agent-design', ship_id: 'ship-1' },
      { id: 'seat-qa', name: 'QA agent', agent_id: 'agent-qa', ship_id: 'ship-1' },
      { id: 'seat-triage', name: 'Triage agent', agent_id: 'agent-triage', ship_id: 'ship-1' },
    ],
    // The per-ship Release row (CREW-1371) is created on the first connect.
    '/api/data-models/crew-model/records': { id: 'release-new' },
  };
}
const SHIP = { name: 'Box', platform: 'macos' as const };
/** The route already stored its Release row's id (CREW-3448: the release row is never matched by name). */
const STORED_RELEASE = () => ({ releaseSeat: 'release-1' });

test('discover() writes the caller\'s identity id as owner_id on a new Ships row (CREW-1286)', async (t) => {
  const { restore, calls } = mockFetchCalls(ownerFixture(
    { role: 'WORKSPACE_ADMIN', id: 'ident-1' }, [], { fields: [{ columnName: 'name' }, { columnName: 'owner_id' }] },
  ));
  t.after(restore);
  await discover({ ...BASE, workspace: 'issues', project: 'bar', ship: SHIP });
  const create = calls.find((c) => c.method === 'POST' && c.key === '/api/data-models/ships-model/records');
  assert.deepEqual(create?.body, { name: 'Box', platform: 'macos', host_passengers: false, owner_id: 'ident-1' });
});

test('discover() PATCHes owner_id onto an existing Ships row that lacks it, and leaves a matching one alone (CREW-1286)', async (t) => {
  const model = { fields: [{ columnName: 'owner_id' }] };
  const first = mockFetchCalls(ownerFixture(
    { id: 'ident-1' }, [{ id: 'ship-1', name: 'Box', host_passengers: false }], model,
  ));
  const found = await discover({ ...BASE, workspace: 'issues', project: 'bar', ship: SHIP });
  first.restore();
  const patched = first.calls.find((c) => c.method === 'PATCH');
  assert.deepEqual(patched?.body, { owner_id: 'ident-1' });
  assert.ok(found.provisioning.some((p) => p.includes('recorded owner')));

  const second = mockFetchCalls(ownerFixture(
    { id: 'ident-1' }, [{ id: 'ship-1', name: 'Box', host_passengers: false, owner_id: 'ident-1' }], model,
  ));
  t.after(second.restore);
  await discover({ ...BASE, workspace: 'issues', project: 'bar', ship: SHIP });
  assert.equal(second.calls.filter((c) => c.method === 'PATCH').length, 0);
});

test('discover() skips owner_id when the Ships table has no such column, and says so in provisioning (CREW-1286)', async (t) => {
  const { restore, calls } = mockFetchCalls(ownerFixture(
    { id: 'ident-1' }, [], { fields: [{ columnName: 'name' }] },
  ));
  t.after(restore);
  const found = await discover({ ...BASE, workspace: 'issues', project: 'bar', ship: SHIP });
  const create = calls.find((c) => c.method === 'POST' && c.key === '/api/data-models/ships-model/records');
  assert.ok(create && !('owner_id' in (create.body as object)));
  assert.ok(found.provisioning.some((p) => p.includes('could not record the ship owner')));
});

test('discover() treats unreadable Ships field metadata as "no owner_id column" rather than failing (CREW-1286)', async (t) => {
  const { restore } = mockFetchCalls(ownerFixture({ id: 'ident-1' }, []));
  t.after(restore);
  const found = await discover({ ...BASE, workspace: 'issues', project: 'bar', ship: SHIP });
  assert.ok(found.provisioning.some((p) => p.includes('could not record the ship owner')));
});

test('provisionReleaseLocks creates a row for each repo scope that has none and leaves existing rows alone (CREW-1384)', async (t) => {
  const { restore, calls } = mockFetchCalls({
    '/api/data-models/locks/records?limit=500': [{ id: 'l1', scope: 'ws/proj/crew', holder: 'Mini:1', updated_at: '2026-10-06T00:00:00Z' }],
    '/api/data-models/locks/records': { id: 'l2', scope: 'ws/proj/tablation', created_at: '2026-10-06T00:00:01Z', updated_at: '2026-10-06T00:00:01Z' },
  });
  t.after(restore);
  const made = await provisionReleaseLocks(BASE, 'locks', 'ws/proj', ['tablation', 'crew', 'crew']);
  assert.deepEqual(made, ['ws/proj/tablation']);
  const writes = calls.filter((c) => c.method !== 'GET');
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0]!.body, { scope: 'ws/proj/tablation', holder: '' });
});

// CREW-1798: connect links or creates the operator's own Crew row from /auth/me.
function operatorRoutes(crewRows: unknown[], extra: Record<string, unknown> = {}) {
  return {
    '/api/workspaces/issues': { id: 'ws-1' },
    '/api/data-models/agents?workspaceId=ws-1': { id: 'agents-model' },
    '/api/data-models/agents-model/records?limit=200': [
      { id: 'agent-dev', name: 'Developer' }, { id: 'agent-design', name: 'Design' }, { id: 'agent-qa', name: 'QA' },
      { id: 'agent-triage', name: 'Triage' }, { id: 'agent-pair', name: 'Pair' },
    ],
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_ADMIN', id: 'ident-brad', email: 'Brad@example.test', name: 'Brad C.' },
    '/api/projects/bar?workspaceId=ws-1': { id: 'proj-1', name: 'Bar' },
    '/api/data-models?projectId=proj-1': [
      { id: 'i', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'crew-model', name: 'Crew' },
      { id: 'ships-model', name: 'Ships' },
    ],
    '/api/data-models/ships-model/records?limit=200': [{ id: 'ship-1', name: 'Box' }],
    '/api/data-models/ships-model/records/ship-1': { id: 'ship-1' },
    '/api/data-models/crew-model/records?limit=200': [
      { id: 'seat-dev', name: 'Developer agent', agent_id: 'agent-dev', ship_id: 'ship-1' },
      { id: 'seat-design', name: 'Design agent', agent_id: 'agent-design', ship_id: 'ship-1' },
      { id: 'seat-qa', name: 'QA agent', agent_id: 'agent-qa', ship_id: 'ship-1' },
      { id: 'seat-triage', name: 'Triage agent', agent_id: 'agent-triage', ship_id: 'ship-1' },
      { id: 'release-1', name: 'Release agent', ship_id: 'ship-1' },
      ...crewRows,
    ],
    ...extra,
  };
}
const writes = (calls: Array<{ method: string; key: string; body: unknown }>) =>
  calls.filter((c) => c.method !== 'GET' && c.key.includes('crew-model'));

test('discover() creates the operator row when there are no holds (CREW-1798)', async (t) => {
  const { restore, calls } = mockFetchCalls(operatorRoutes([], { '/api/data-models/crew-model/records': { id: 'new-op' } }));
  t.after(restore);
  const found = await discover({ ...BASE, workspace: 'issues', project: 'bar', ship: SHIP, storedSeats: STORED_RELEASE });
  assert.equal(found.operator, 'new-op');
  assert.deepEqual(writes(calls).map((c) => c.body), [{ name: 'Brad C.', email: 'Brad@example.test', user_id: 'ident-brad' }]);
  assert.ok(found.provisioning.some((p) => p.includes('created Crew row "Brad C." for you')));
});

test('discover() links the hold with a matching email and null user_id (CREW-1798)', async (t) => {
  const { restore, calls } = mockFetchCalls(operatorRoutes(
    [{ id: 'hold-brad', name: 'Brad C.', email: 'brad@example.test' }, { id: 'hold-x', name: 'X', email: 'x@example.test' }],
    { '/api/data-models/crew-model/records/hold-brad': {} },
  ));
  t.after(restore);
  const found = await discover({ ...BASE, workspace: 'issues', project: 'bar', ship: SHIP, storedSeats: STORED_RELEASE });
  assert.equal(found.operator, 'hold-brad');
  const w = writes(calls);
  assert.equal(w.length, 1);
  assert.equal(w[0]!.method, 'PATCH');
  assert.deepEqual(w[0]!.body, { user_id: 'ident-brad' });
  assert.ok(found.provisioning.some((p) => p.includes('linked Crew row "Brad C."')));
});

test('discover() matches by identity first and writes nothing on a re-run (CREW-1798)', async (t) => {
  const { restore, calls } = mockFetchCalls(operatorRoutes([
    { id: 'hold-brad', name: 'Brad C.', user_id: 'ident-brad' }, { id: 'hold-x', name: 'X', email: 'brad@example.test' },
  ]));
  t.after(restore);
  const found = await discover({ ...BASE, workspace: 'issues', project: 'bar', ship: SHIP, storedSeats: STORED_RELEASE });
  assert.equal(found.operator, 'hold-brad');
  assert.equal(writes(calls).length, 0);
});

test('discover() never touches a single hold that carries another identity; creates instead (CREW-1798)', async (t) => {
  const { restore, calls } = mockFetchCalls(operatorRoutes(
    [{ id: 'hold-other', name: 'Other', email: 'brad@example.test', user_id: 'ident-other' }],
    { '/api/data-models/crew-model/records': { id: 'new-op' } },
  ));
  t.after(restore);
  const found = await discover({ ...BASE, workspace: 'issues', project: 'bar', ship: SHIP, storedSeats: STORED_RELEASE });
  assert.equal(found.operator, 'new-op');
  const w = writes(calls);
  assert.deepEqual(w.map((c) => c.method), ['POST']);
});

test('discover() links the only hold even with no email match (CREW-1798)', async (t) => {
  const { restore, calls } = mockFetchCalls(operatorRoutes(
    [{ id: 'hold-solo', name: 'Solo', email: 'solo@example.test' }],
    { '/api/data-models/crew-model/records/hold-solo': {} },
  ));
  t.after(restore);
  const found = await discover({ ...BASE, workspace: 'issues', project: 'bar', ship: SHIP, storedSeats: STORED_RELEASE });
  assert.equal(found.operator, 'hold-solo');
  assert.deepEqual(writes(calls).map((c) => c.body), [{ user_id: 'ident-brad' }]);
});

test('discover() leaves an ambiguous operator to the interactive caller instead of creating (CREW-1798)', async (t) => {
  const { restore, calls } = mockFetchCalls(operatorRoutes([
    { id: 'hold-a', name: 'A', email: 'a@example.test' }, { id: 'hold-b', name: 'B', email: 'b@example.test' },
  ]));
  t.after(restore);
  const found = await discover({ ...BASE, workspace: 'issues', project: 'bar', ship: SHIP, interactive: true, storedSeats: STORED_RELEASE });
  assert.equal(found.operator, undefined);
  assert.equal(writes(calls).length, 0);
});

test('discover() reports a 403 on link and still selects the operator (CREW-1798)', async (t) => {
  const original = globalThis.fetch;
  const routes = operatorRoutes([{ id: 'hold-brad', name: 'Brad C.', email: 'brad@example.test' }]) as Record<string, unknown>;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const key = `${url.pathname}${url.search}`;
    if (init?.method === 'PATCH' && key.includes('hold-brad')) return new Response('{}', { status: 403 });
    return key in routes ? new Response(JSON.stringify(routes[key]), { status: 200 }) : new Response('{}', { status: 404 });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = original; });
  const found = await discover({ ...BASE, workspace: 'issues', project: 'bar', ship: SHIP, storedSeats: STORED_RELEASE });
  assert.equal(found.operator, 'hold-brad');
  assert.ok(found.provisioning.some((p) => p.includes('could not link your Crew row (no write access)')));
});

test('discover() under --dry-run says what it would do and writes nothing (CREW-1798)', async (t) => {
  const { restore, calls } = mockFetchCalls(operatorRoutes([]));
  t.after(restore);
  const found = await discover({ ...BASE, workspace: 'issues', project: 'bar', ship: SHIP, dryRun: true });
  assert.equal(calls.filter((c) => c.method !== 'GET').length, 0);
  assert.ok(found.provisioning.some((p) => /^would (create|link) Crew row/.test(p)));
});

test('discover() addresses a secondary by its <primary>:<slug> segment and reports the server path', async (t) => {
  const { restore } = mockFetch({
    '/api/workspaces/paradium:issues': { id: 'ws-2', slug: 'issues', path: 'paradium:issues', name: 'Issues' },
    '/api/auth/me?workspaceId=ws-2': { role: 'WORKSPACE_ADMIN' },
    '/api/projects/bar?workspaceId=ws-2': { id: 'proj-1', name: 'Bar' },
    '/api/data-models?projectId=proj-1': [
      { id: 'issues-model', name: 'Issues' },
      { id: 'crew-model', name: 'Crew' },
    ],
    '/api/data-models/crew-model/records?limit=200': [],
  });
  t.after(restore);
  const found = await discover({ ...BASE, workspace: 'paradium:issues', project: 'bar' });
  assert.equal(found.workspaceSlug, 'paradium:issues');
});

test('discover() falls back to slug when the server sends no path', async (t) => {
  const { restore } = mockFetch({
    '/api/workspaces/issues': { id: 'ws-1', slug: 'issues', name: 'Issues' },
    '/api/data-models/agents?workspaceId=ws-1': { id: 'agents-model' },
    '/api/data-models/agents-model/records?limit=200': [
      { id: 'agent-dev', name: 'Developer' }, { id: 'agent-design', name: 'Design' }, { id: 'agent-qa', name: 'QA' },
      { id: 'agent-triage', name: 'Triage' }, { id: 'agent-pair', name: 'Pair' },
    ],
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_ADMIN' },
    '/api/projects/bar?workspaceId=ws-1': { id: 'proj-1', name: 'Bar' },
    '/api/data-models?projectId=proj-1': [{ id: 'issues-model', name: 'Issues' }, { id: 'crew-model', name: 'Crew' }],
    '/api/data-models/crew-model/records?limit=200': [],
  });
  t.after(restore);
  assert.equal((await discover({ ...BASE, workspace: 'issues', project: 'bar' })).workspaceSlug, 'issues');
});

// CREW-2423: operator candidates are people, matched by identity then email.
test('discover() excludes agent and other-ship seat rows from the operator candidates (CREW-2423)', async (t) => {
  const { restore } = mockFetchCalls(operatorRoutes([
    { id: 'other-seat', name: 'QA agent', agent_id: 'agent-qa', ship_id: 'ship-2' },
    { id: 'other-agent', name: 'Dev agent', agent_id: 'a-1' },
    { id: 'p-co', name: 'Co-worker', email: 'co@example.test', user_id: 'someone-else' },
    { id: 'p-two', name: 'Other', email: 'o@example.test' },
    { id: 'p-three', name: '', email: 'u@example.test' },
  ]));
  t.after(restore);
  const found = await discover({ ...BASE, workspace: 'issues', project: 'bar', ship: SHIP, interactive: true, storedSeats: STORED_RELEASE });
  assert.deepEqual(found.candidates.map((c) => c.id), ['p-co', 'p-two', 'p-three']);
  assert.deepEqual(found.candidates.map((c) => c.detail), ['co@example.test', 'o@example.test', 'u@example.test']);
  assert.ok(found.holds.some((h) => h.id === 'other-seat'), 'holds keep the poll semantics');
  assert.ok(found.operatorCompared?.includes('Brad@example.test'));
});

test('discover() treats a row linked to another membership of the same identity as mine (CREW-2423)', async (t) => {
  const { restore, calls } = mockFetchCalls(operatorRoutes(
    [{ id: 'p-primary', name: 'Brad Choate', user_id: 'member-primary' }, { id: 'p-co', name: 'Co', email: 'co@example.test' }],
    {
      '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_ADMIN', id: 'member-alias', identityId: 'person-1', email: 'brad@alias.test', name: 'Brad' },
      '/api/workspaces/ws-1/members': [
        { id: 'member-primary', identityId: 'person-1', email: 'brad@primary.test' },
        { id: 'member-alias', identityId: 'person-1', email: 'brad@alias.test' },
      ],
    },
  ));
  t.after(restore);
  const found = await discover({ ...BASE, workspace: 'issues', project: 'bar', ship: SHIP, storedSeats: STORED_RELEASE });
  assert.equal(found.operator, 'p-primary');
  assert.equal(found.operatorAction, 'matched');
  assert.equal(writes(calls).length, 0);
});

test('discover() matches the sign-in email against the linked member when the row has none (CREW-2423)', async (t) => {
  const { restore } = mockFetchCalls(operatorRoutes(
    [{ id: 'p-sync', name: 'Brad', email: 'brad@example.test' }, { id: 'p-co', name: 'Co', email: 'co@example.test' }],
    { '/api/data-models/crew-model/records/p-sync': {} },
  ));
  t.after(restore);
  const found = await discover({ ...BASE, workspace: 'issues', project: 'bar', ship: SHIP, storedSeats: STORED_RELEASE });
  assert.equal(found.operator, 'p-sync');
  assert.equal(found.operatorAction, 'linked');
});

test('discover() resolves the optional Periscopes table by name, and leaves it unset when absent (EPIC-077)', async (t) => {
  const mk = (extra: Array<{ id: string; name: string }>) => mockFetchCalls({
    '/api/workspaces/issues': { id: 'ws-1' },
    '/api/data-models/agents?workspaceId=ws-1': { id: 'agents-model' },
    '/api/data-models/agents-model/records?limit=200': [
      { id: 'agent-dev', name: 'Developer' }, { id: 'agent-design', name: 'Design' }, { id: 'agent-qa', name: 'QA' },
      { id: 'agent-triage', name: 'Triage' }, { id: 'agent-pair', name: 'Pair' },
    ],
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_ADMIN' },
    '/api/projects/bar?workspaceId=ws-1': { id: 'proj-1', name: 'Bar' },
    '/api/data-models?projectId=proj-1': [
      { id: 'i', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'crew-model', name: 'Crew' }, ...extra,
    ],
    '/api/data-models/crew-model/records?limit=200': [],
  });
  const with_ = mk([{ id: 'per-model', name: 'Periscopes' }]);
  t.after(with_.restore);
  assert.equal((await discover({ ...BASE, workspace: 'issues', project: 'bar' })).periscopesModelId, 'per-model');
  with_.restore();
  const without = mk([]);
  t.after(without.restore);
  assert.equal((await discover({ ...BASE, workspace: 'issues', project: 'bar' })).periscopesModelId, undefined);
});

test('discover() syncs host_periscopes only when the route sets it and the Ships table has the column (EPIC-077)', async (t) => {
  const run = async (columns: string[]) => {
    const { restore, calls } = mockFetchCalls({
      '/api/workspaces/issues': { id: 'ws-1' },
      '/api/data-models/agents?workspaceId=ws-1': { id: 'agents-model' },
    '/api/data-models/agents-model/records?limit=200': [
      { id: 'agent-dev', name: 'Developer' }, { id: 'agent-design', name: 'Design' }, { id: 'agent-qa', name: 'QA' },
      { id: 'agent-triage', name: 'Triage' }, { id: 'agent-pair', name: 'Pair' },
    ],
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_ADMIN' },
      '/api/projects/bar?workspaceId=ws-1': { id: 'proj-1', name: 'Bar' },
      '/api/data-models?projectId=proj-1': [
        { id: 'i', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'crew-model', name: 'Crew' },
        { id: 'ships-model', name: 'Ships' },
      ],
      '/api/data-models/ships-model': { fields: columns.map((columnName) => ({ columnName })) },
      '/api/data-models/ships-model/records?limit=200': [{ id: 'ship-1', name: "Brad's MacBook", host_passengers: false }],
      '/api/data-models/ships-model/records/ship-1': { id: 'ship-1' },
      '/api/data-models/crew-model/records?limit=200': [],
      '/api/data-models/crew-model/records': { id: 'seat-new' },
    });
    t.after(restore);
    await discover({ ...BASE, workspace: 'issues', project: 'bar', ship: { name: "Brad's MacBook", hostPeriscopes: true } });
    restore();
    return calls.find((c) => c.method === 'PATCH' && c.key === '/api/data-models/ships-model/records/ship-1')?.body;
  };
  assert.deepEqual(await run(['host_periscopes']), { host_periscopes: true });
  assert.equal(await run([]), undefined);
});

test('ConnectHttpError carries the server\'s message after the status (CREW-3054)', async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = (async () => new Response(JSON.stringify({ message: 'Invalid value "developer_machine" for kind' }), { status: 400, statusText: 'Bad Request' })) as typeof fetch;
  await assert.rejects(
    () => discover({ ...BASE, workspace: 'issues', project: 'bar' }),
    (e: Error) => e.message.includes('400 Bad Request — Invalid value "developer_machine" for kind'),
  );
  globalThis.fetch = (async () => new Response('<html>gateway down</html>', { status: 502, statusText: 'Bad Gateway' })) as typeof fetch;
  await assert.rejects(
    () => discover({ ...BASE, workspace: 'issues', project: 'bar' }),
    (e: Error) => e.message.includes('502 Bad Gateway — <html>gateway down</html>'),
  );
});

test('discover() leaves kind unset and names the missing option when the Ships kind type has none (CREW-3054)', async (t) => {
  const { restore, calls } = mockFetchCalls({
    '/api/workspaces/issues': { id: 'ws-1' },
    '/api/data-models/agents?workspaceId=ws-1': { id: 'agents-model' },
    '/api/data-models/agents-model/records?limit=200': [
      { id: 'agent-dev', name: 'Developer' }, { id: 'agent-design', name: 'Design' }, { id: 'agent-qa', name: 'QA' },
      { id: 'agent-triage', name: 'Triage' }, { id: 'agent-pair', name: 'Pair' },
    ],
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_ADMIN' },
    '/api/projects/bar?workspaceId=ws-1': { id: 'proj-1', name: 'Bar' },
    '/api/data-models?projectId=proj-1': [
      { id: 'i', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'crew-model', name: 'Crew' },
      { id: 'ships-model', name: 'Ships' },
    ],
    '/api/data-models/ships-model': { fields: [{ columnName: 'kind', fieldType: { choiceOptions: [] } }] },
    '/api/data-models/ships-model/records?limit=200': [],
    '/api/data-models/ships-model/records': { id: 'ship-new' },
    '/api/data-models/crew-model/records?limit=200': [],
    '/api/data-models/crew-model/records': { id: 'seat-new' },
  });
  t.after(restore);
  const found = await discover({ ...BASE, workspace: 'issues', project: 'bar', ship: { name: 'M' } });
  const body = calls.find((c) => c.method === 'POST' && c.key === '/api/data-models/ships-model/records')?.body as Record<string, unknown>;
  assert.equal('kind' in body, false);
  assert.ok(found.provisioning.some((p) => p.includes('no "developer_machine" option')));
});

test('discover() fails with a specific message when Ships platform lacks the option (CREW-3054)', async (t) => {
  const { restore } = mockFetchCalls({
    '/api/workspaces/issues': { id: 'ws-1' },
    '/api/data-models/agents?workspaceId=ws-1': { id: 'agents-model' },
    '/api/data-models/agents-model/records?limit=200': [
      { id: 'agent-dev', name: 'Developer' }, { id: 'agent-design', name: 'Design' }, { id: 'agent-qa', name: 'QA' },
      { id: 'agent-triage', name: 'Triage' }, { id: 'agent-pair', name: 'Pair' },
    ],
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_ADMIN' },
    '/api/projects/bar?workspaceId=ws-1': { id: 'proj-1', name: 'Bar' },
    '/api/data-models?projectId=proj-1': [
      { id: 'i', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'crew-model', name: 'Crew' },
      { id: 'ships-model', name: 'Ships' },
    ],
    '/api/data-models/ships-model': { fields: [{ columnName: 'platform', fieldType: { choiceOptions: [{ value: 'linux' }] } }] },
    '/api/data-models/ships-model/records?limit=200': [],
    '/api/data-models/crew-model/records?limit=200': [],
  });
  t.after(restore);
  await assert.rejects(
    () => discover({ ...BASE, workspace: 'issues', project: 'bar', ship: { name: 'M', platform: 'macos' } }),
    /Ships platform type has no "macos" option/,
  );
});

// CREW-3448: a seat is the Crew row linked to the role's Agents row; names never decide.
function seatRoutes(crewRows: unknown[], opts: { agents?: boolean } = {}) {
  return {
    '/api/workspaces/issues': { id: 'ws-1' },
    ...(opts.agents === false ? {} : {
      '/api/data-models/agents?workspaceId=ws-1': { id: 'agents-model' },
      '/api/data-models/agents-model/records?limit=200': [
        { id: 'agent-dev', name: 'Developer' }, { id: 'agent-design', name: 'Design' }, { id: 'agent-qa', name: 'QA' },
        { id: 'agent-triage', name: 'Triage' }, { id: 'agent-pair', name: 'Pair' },
      ],
    }),
    '/api/auth/me?workspaceId=ws-1': { role: 'WORKSPACE_ADMIN' },
    '/api/projects/bar?workspaceId=ws-1': { id: 'proj-1', name: 'Bar' },
    '/api/data-models?projectId=proj-1': [
      { id: 'i', name: 'Issues' }, { id: 'c', name: 'Comments' }, { id: 'crew-model', name: 'Crew' }, { id: 'ships-model', name: 'Ships' },
    ],
    '/api/data-models/ships-model/records?limit=200': [{ id: 'ship-1', name: 'Box' }],
    '/api/data-models/ships-model/records/ship-1': { id: 'ship-1' },
    '/api/data-models/crew-model/records?limit=200': crewRows,
    '/api/data-models/crew-model/records': { id: 'created-row' },
  };
}
const linked = (role: string, id: string, name: string, extra: Record<string, unknown> = {}) =>
  ({ id, name, agent_id: `agent-${role}`, ship_id: 'ship-1', ...extra });
const ALL_LINKED = [
  linked('dev', 'seat-dev', 'Developer agent'), linked('design', 'seat-design', 'Design agent'),
  linked('qa', 'seat-qa', 'QA agent'), linked('triage', 'seat-triage', 'Triage agent'),
];
const createsOf = (calls: Array<{ method: string; key: string; body: unknown }>, rowName?: string) =>
  calls.filter((c) => c.method === 'POST' && c.key === '/api/data-models/crew-model/records'
    && ((c.body as { name?: string }).name === 'Release agent') === (rowName === 'Release agent'));

test('discover() matches a linked seat renamed to text with no role word, and creates nothing (CREW-3448)', async (t) => {
  const { restore, calls } = mockFetchCalls(seatRoutes([
    linked('dev', 'seat-dev', 'Studio box #1'), ...ALL_LINKED.slice(1),
  ]));
  t.after(restore);
  const found = await discover({ ...BASE, workspace: 'issues', project: 'bar', ship: SHIP, storedSeats: STORED_RELEASE });
  assert.equal(found.seats.dev, 'seat-dev');
  assert.deepEqual(createsOf(calls), []);
});

test('discover() never takes a row by a role word in its name when its agent_id is empty or another Agent\'s (CREW-3448)', async (t) => {
  const { restore, calls } = mockFetchCalls(seatRoutes([
    { id: 'name-only', name: 'Developer agent', ship_id: 'ship-1' },
    { id: 'wrong-agent', name: 'Design agent', agent_id: 'agent-qa', ship_id: 'ship-1' },
    { id: 'legacy', name: 'Triage agent' },
    { id: 'pair-named', name: 'Pair agent', ship_id: 'ship-1' },
  ]));
  t.after(restore);
  const found = await discover({ ...BASE, workspace: 'issues', project: 'bar', ship: SHIP, storedSeats: STORED_RELEASE });
  assert.notEqual(found.seats.dev, 'name-only');
  assert.notEqual(found.seats.design, 'wrong-agent');
  assert.notEqual(found.seats.triage, 'legacy');
  assert.equal(found.seats.pair, undefined);
  assert.equal(found.seats.qa, 'wrong-agent', 'a row linked to the QA agent is the QA seat, whatever it is called');
  // The dev, design and triage seats get fresh linked rows.
  assert.deepEqual(createsOf(calls).map((c) => (c.body as { agent_id?: string }).agent_id), ['agent-dev', 'agent-design', 'agent-triage']);
});

test('discover() with no readable Agents table keeps the stored seat and creates nothing (CREW-3448)', async (t) => {
  const { restore, calls } = mockFetchCalls(seatRoutes([
    { id: 'seat-dev', name: 'Studio box', ship_id: 'ship-1' },
    { id: 'release-1', name: 'Release agent', ship_id: 'ship-1' },
  ], { agents: false }));
  t.after(restore);
  const found = await discover({
    ...BASE, workspace: 'issues', project: 'bar', ship: SHIP,
    storedSeats: () => ({ seats: { dev: 'seat-dev' }, releaseSeat: 'release-1' }),
  });
  assert.equal(found.seats.dev, 'seat-dev');
  assert.ok(found.notes?.some((n) => n.includes('dev seat kept by its stored id') && n.includes('crew links it on its next cycle')));
  assert.deepEqual(createsOf(calls), [], 'no row that could never be matched again');
  assert.ok(found.problems.some((p) => p.includes('design seat') && p.includes('Agents table could not be read') && p.includes('never matched by name')));
});

test('discover() keeps an unlinked stored seat while the Agents row exists, rather than duplicating it (CREW-3448)', async (t) => {
  const { restore, calls } = mockFetchCalls(seatRoutes([
    { id: 'seat-dev', name: 'Studio box', ship_id: 'ship-1' }, ...ALL_LINKED.slice(1),
    { id: 'release-1', name: 'Release agent', ship_id: 'ship-1' },
  ]));
  t.after(restore);
  const found = await discover({ ...BASE, workspace: 'issues', project: 'bar', ship: SHIP, storedSeats: () => ({ seats: { dev: 'seat-dev' }, releaseSeat: 'release-1' }) });
  assert.equal(found.seats.dev, 'seat-dev');
  assert.equal(found.notes?.length, 1);
  assert.deepEqual(createsOf(calls), []);
});

test('discover() reports two rows linked to one Agents row unless the stored id settles it (CREW-3448)', async (t) => {
  const rows = [
    linked('dev', 'dev-a', 'Dev A'), linked('dev', 'dev-b', 'Dev B'), ...ALL_LINKED.slice(1),
  ];
  const first = mockFetchCalls(seatRoutes(rows));
  const ambiguous = await discover({ ...BASE, workspace: 'issues', project: 'bar', ship: SHIP, storedSeats: STORED_RELEASE });
  first.restore();
  assert.equal(ambiguous.seats.dev, undefined);
  assert.ok(ambiguous.problems.some((p) => p.includes('dev seat is ambiguous') && p.includes('dev-a') && p.includes('dev-b')));
  assert.deepEqual(createsOf(first.calls), []);

  const second = mockFetchCalls(seatRoutes(rows));
  t.after(second.restore);
  const settled = await discover({ ...BASE, workspace: 'issues', project: 'bar', ship: SHIP, storedSeats: () => ({ seats: { dev: 'dev-b' }, releaseSeat: 'release-1' }) });
  assert.equal(settled.seats.dev, 'dev-b');
  assert.ok(!settled.problems.some((p) => p.includes('ambiguous')));
});

test('discover() keeps the Release row by its stored id, never by its name (CREW-3448)', async (t) => {
  const { restore, calls } = mockFetchCalls(seatRoutes([...ALL_LINKED, { id: 'release-1', name: 'Release agent', ship_id: 'ship-1' }]));
  t.after(restore);
  const noStore = await discover({ ...BASE, workspace: 'issues', project: 'bar', ship: SHIP });
  assert.equal(noStore.releaseSeat, 'created-row', 'a row named Release agent is not adopted without a stored id');
  assert.equal(createsOf(calls, 'Release agent').length, 1);
  const kept = await discover({ ...BASE, workspace: 'issues', project: 'bar', ship: SHIP, storedSeats: STORED_RELEASE });
  assert.equal(kept.releaseSeat, 'release-1');
});

test('discover() --dry-run reports a missing seat the same way without writing (CREW-3448)', async (t) => {
  const { restore, calls } = mockFetchCalls(seatRoutes([{ id: 'name-only', name: 'Developer agent', ship_id: 'ship-1' }]));
  t.after(restore);
  const found = await discover({ ...BASE, workspace: 'issues', project: 'bar', ship: SHIP, dryRun: true });
  assert.equal(found.seats.dev, undefined);
  assert.equal(found.seatRows?.find((r) => r.role === 'dev')?.action, 'would-create');
  assert.ok(!calls.some((c) => c.method !== 'GET'));
});
