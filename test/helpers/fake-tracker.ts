/**
 * A tracker, in-process, over real HTTP.
 *
 * The unit tests all stop at a function boundary — they proved `planSweep`
 * computed the right answer, and never noticed that nothing applied it. Four
 * ported units were complete, tested and unwired for exactly that reason.
 *
 * So this speaks the same protocol the real tracker does, and the crew reaches
 * it through @tablation/client over a socket. What it records is what the crew
 * actually SENT — not what a mock was asked to pretend.
 */

import { createServer, type Server } from 'node:http';

export interface Row { id: string; [k: string]: unknown }

export interface Write { method: 'POST' | 'PATCH'; model: string; id?: string; body: Record<string, unknown> }

export class FakeTracker {
  private server?: Server;
  readonly tables = new Map<string, Row[]>();
  /** Every write the crew made, in order. */
  readonly writes: Write[] = [];
  /** Every event posted to a ticket's event log (CREW-1574), in order. */
  readonly events: Array<{ model: string; recordId: string; body: Record<string, unknown> }> = [];
  port = 0;
  /** What `GET /api/auth/me` answers; unset is a 404. */
  me?: { id: string; email?: string };
  /** Like the real route's cap on a page (`MAX_LIST_LIMIT`); a request for more gets this many. */
  pageCap = Infinity;
  /** Every `GET .../records` the crew made, as `{ model, limit, offset, filters }`. */
  readonly listCalls: Array<{ model: string; limit?: number; offset?: number; filters?: string }> = [];
  /**
   * Fired once, right after the NEXT `GET .../records` for `model` is
   * answered — for simulating a race (ISSUE-395): another ship's write
   * lands on a row between this ship's read of it and its own write.
   */
  private raceHooks = new Map<string, () => void>();
  raceOnNextList(model: string, fn: () => void): void {
    this.raceHooks.set(model, fn);
  }

  /** Models whose POST is answered 403, for a key that may not add rows (CREW-4026). */
  private refusedPosts = new Set<string>();
  /** Models whose PATCH is answered 403 (CREW-4265). */
  private refusedPatches = new Set<string>();
  refuse(model: string, method: 'POST' | 'PATCH'): this {
    (method === 'POST' ? this.refusedPosts : this.refusedPatches).add(model);
    return this;
  }
  /** Undo `refuse`. */
  allow(model: string, method: 'POST' | 'PATCH'): this {
    (method === 'POST' ? this.refusedPosts : this.refusedPatches).delete(model);
    return this;
  }

  /** The columns `GET /api/data-models/<id>` reports for a model; models without them answer as before. */
  private schemas = new Map<string, string[]>();
  schema(model: string, columns: string[]): this {
    this.schemas.set(model, columns);
    return this;
  }

  table(id: string, rows: Row[]): this {
    this.tables.set(id, rows.map((r) => ({ ...r })));
    return this;
  }

  row(model: string, id: string): Row | undefined {
    return this.tables.get(model)?.find((r) => r.id === id);
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async start(): Promise<this> {
    this.server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://x');
      const parts = url.pathname.split('/').filter(Boolean); // api data-models <id> records [rid]
      const send = (code: number, body: unknown) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };

      if (parts[1] === 'auth' && parts[2] === 'me' && this.me) return send(200, this.me);
      if (parts[1] !== 'data-models') return send(404, { message: 'not found' });
      const model = parts[2] ?? '';
      const rows = this.tables.get(model);
      if (!rows) return send(404, { message: `no such model ${model}` });
      // `GET /api/data-models?projectId=`: a test that needs the listing gives it as `table('', models)`.
      if (req.method === 'GET' && parts.length === 2) return send(200, rows);

      const columns = this.schemas.get(model);
      if (req.method === 'GET' && parts.length === 3 && columns) {
        return send(200, { id: model, fields: columns.map((columnName) => ({ columnName })) });
      }

      if (req.method === 'GET' && (parts[3] === 'events' || parts[5] === 'events')) {
        // The live route's row shape (`record_id`, `event_type`, `message`, `occurred_at`),
        // serving whatever the crew posted, filtered by `event_type` like the real one.
        const raw = url.searchParams.get('filters');
        const wanted = raw
          ? (JSON.parse(raw) as Array<{ columnName: string; value: unknown }>).find((f) => f.columnName === 'event_type')?.value
          : undefined;
        const scope = parts[5] === 'events' ? parts[4] : undefined;
        return send(200, this.events
          .map((e, i) => ({
            id: `event-${i + 1}`, record_id: e.recordId, event_type: e.body.type, message: e.body.message,
            occurred_at: new Date(Date.UTC(2026, 9, 12) + i * 1000).toISOString(),
            ...(e.body.metadata ? { metadata: e.body.metadata } : {}),
          }))
          .filter((e) => (wanted === undefined || (Array.isArray(wanted) ? wanted.includes(e.event_type) : e.event_type === wanted)) && (scope === undefined || e.record_id === scope))
          .reverse());
      }

      if (req.method === 'GET' && parts[3] === 'records') {
        // Only the operators the crew actually uses.
        const raw = url.searchParams.get('filters');
        let out = rows;
        if (raw) {
          // A flat array is an AND of leaves; the real route also takes a
          // `{ combinator, conditions }` tree (an OR lookup by key or tag).
          type Leaf = { columnName: string; operator: string; value: unknown };
          type Node = Leaf | { combinator: 'AND' | 'OR'; conditions: Node[] };
          const matches = (r: Record<string, unknown>, n: Node): boolean => {
            if ('conditions' in n) {
              return n.combinator === 'OR' ? n.conditions.some((c) => matches(r, c)) : n.conditions.every((c) => matches(r, c));
            }
            const v = r[n.columnName];
            if (n.operator === 'IN') return (n.value as unknown[]).includes(v);
            if (n.operator === 'NOT_IN') return !(n.value as unknown[]).includes(v);
            if (n.operator === 'EQ') return v === n.value;
            // Only the leading-wildcard form (`%-12`) the crew sends.
            if (n.operator === 'LIKE') return typeof v === 'string' && v.endsWith(String(n.value).replace(/^%/, ''));
            if (n.operator === 'GTE') return String(v) >= String(n.value);
            if (n.operator === 'IS_NULL') return v === null || v === undefined;
            if (n.operator === 'IS_NOT_NULL') return v !== null && v !== undefined;
            return true;
          };
          const parsedFilters = JSON.parse(raw) as Node | Node[];
          const tree: Node = Array.isArray(parsedFilters) ? { combinator: 'AND', conditions: parsedFilters } : parsedFilters;
          out = out.filter((r) => matches(r, tree));
        }
        if (parts[4] === 'count') return send(200, { count: out.length });
        const one = parts[4] && !parts[5] ? rows.find((r) => r.id === parts[4]) : undefined;
        if (one) return send(200, one);
        const limit = url.searchParams.get('limit');
        const offset = Number(url.searchParams.get('offset') ?? 0);
        this.listCalls.push({ model, ...(limit ? { limit: Number(limit) } : {}), offset, ...(raw ? { filters: raw } : {}) });
        if (limit || offset) out = out.slice(offset, offset + Math.min(limit ? Number(limit) : Infinity, this.pageCap));
        send(200, out);
        const hook = this.raceHooks.get(model);
        if (hook) { this.raceHooks.delete(model); hook(); }
        return;
      }

      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const parsed = body ? (JSON.parse(body) as Record<string, unknown>) : {};
        if (req.method === 'DELETE' && parts[4]) {
          const at = rows.findIndex((r) => r.id === parts[4]);
          if (at < 0) return send(404, { message: 'no such record' });
          rows.splice(at, 1);
          return send(200, {});
        }
        if (req.method === 'PATCH' && parts[4]) {
          if (this.refusedPatches.has(model)) return send(403, { message: 'Forbidden' });
          const row = rows.find((r) => r.id === parts[4]);
          if (!row) return send(404, { message: 'no such record' });
          // Conditional write (ISSUE-395, ISSUE-394's same primitive):
          // `RecordsResource.update`'s expectedUpdatedAt arrives as this
          // header, and a mismatch is a 409 — which @tablation/client
          // itself turns into `StaleWriteError` for the caller.
          const expected = req.headers['x-expected-updated-at'];
          if (expected !== undefined && expected !== row.updated_at) {
            return send(409, { message: 'stale write', conflict: true });
          }
          this.writes.push({ method: 'PATCH', model, id: parts[4], body: parsed });
          Object.assign(row, parsed, { updated_at: new Date(Date.parse(String(row.updated_at ?? 0)) + 1000).toISOString() });
          return send(200, row);
        }
        if (req.method === 'POST' && parts[3] === 'records' && parts[5] === 'events') {
          this.events.push({ model, recordId: parts[4] ?? '', body: parsed });
          return send(201, { id: `event-${this.events.length}`, ...parsed });
        }
        if (req.method === 'POST' && parts[3] === 'records') {
          if (this.refusedPosts.has(model)) return send(403, { message: 'Forbidden' });
          const created = { id: `created-${rows.length + 1}`, created_at: '2026-08-24T00:00:00.000Z', updated_at: '2026-08-24T00:00:00.000Z', ...parsed };
          this.writes.push({ method: 'POST', model, body: parsed });
          rows.push(created as Row);
          return send(201, created);
        }
        send(405, { message: 'not allowed' });
      });
    });
    // Never close an idle connection (CREW-4436). The crew runs git synchronously
    // between requests, and under load that outlasts Node's 5s default: its next
    // request then goes out on a socket this server already closed (`fetch failed`).
    this.server.keepAliveTimeout = 0;
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.port = (this.server!.address() as { port: number }).port;
    return this;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.server?.close(() => resolve());
      // With no idle timeout, a connection still busy at `close` would never end.
      this.server?.closeAllConnections();
    });
  }
}

export const MODELS = { issues: 'm-issues', comments: 'm-comments', crew: 'm-crew' };
export const SEATS = { dev: 'seat-dev', design: 'seat-design', qa: 'seat-qa', triage: 'seat-triage' };
export const OPERATOR = 'row-operator';

export const crewRows = (): Row[] => [
  { id: SEATS.dev, name: 'Developer agent' },
  { id: SEATS.design, name: 'Design agent' },
  { id: SEATS.qa, name: 'QA agent' },
  { id: SEATS.triage, name: 'Triage agent' },
  { id: OPERATOR, name: 'The Operator', email: 'op@example.test' },
];

export const ticket = (o: Partial<Row> & { id: string; issue_id: string; status: string }): Row => ({
  updated_at: '2026-08-01T00:00:00.000Z', needs_design: false, ...o,
});
