/**
 * The pattern behind a ticket, handed to the lane in its brief (CREW-4855,
 * EPIC-129).
 *
 * A pattern is reusable multi-repository work. A run of one leaves an epic
 * whose `epics.patternSnapshot` is a frozen copy of what was approved (the
 * background, the inputs as answered, the steps), and tickets that each carry
 * `issues.patternStep`, the step they carry out. This module renders the
 * section of the run's brief that shows the lane the background, the whole
 * step order with this ticket marked, and this step's own instructions.
 * Modeled on `map-brief.ts`; the rules are the same and all pure:
 *   - **No epic, no snapshot: nothing.** The brief is byte-for-byte what it
 *     was, so a workspace that never adopted patterns sees no change.
 *   - **Only the snapshot is ever supplied, never the live pattern**: editing
 *     or retiring a pattern later must not change work in flight.
 *   - **A seat the tracker refuses is told so**, and so is a failed read or a
 *     snapshot that cannot be read; none of these stops a run.
 *   - **The ticket and its comments win** over the pattern where they differ.
 *
 * Snapshot format (JSON, written by the Running a Pattern skill):
 *   { "name", "version", "background": markdown,
 *     "inputs": [{ "key", "question", "answer" }],
 *     "steps": [{ "id": pattern step row id, "position", "title", "repo",
 *                 "instructions": markdown, "waitsOn": [step id or position] }] }
 * Every key is optional; a snapshot that is not JSON is shown as written.
 */

import type { Contract } from './contract.ts';
import type { EpicRow } from './epics.ts';
import { epicLabel } from './epics.ts';
import { isForbiddenError } from './seat-read-probe.ts';
import type { Ticket } from './tracker.ts';

/** How the epic row came back: the row, or why it did not. */
export type PatternRead = { epic: EpicRow | undefined } | { forbidden: true } | { failed: string };

export interface PatternStep {
  id?: string;
  position?: number;
  title?: string;
  repo?: string;
  instructions?: string;
  waitsOn?: Array<string | number>;
}

export interface PatternSnapshot {
  name?: string;
  version?: number | string;
  background?: string;
  inputs?: Array<{ key?: string; question?: string; answer?: unknown }>;
  steps?: PatternStep[];
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

const fence = (s: string): string => {
  let ticks = '````';
  while (s.includes(ticks)) ticks += '`';
  return `${ticks}markdown\n${s}\n${ticks}`;
};

/** The snapshot's JSON, or `null` when it is not an object (it is then shown as written). */
export function parseSnapshot(text: string): PatternSnapshot | null {
  try {
    const v: unknown = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as PatternSnapshot) : null;
  } catch {
    return null;
  }
}

const ANSWER = (a: unknown): string => (typeof a === 'string' ? a : a == null ? '' : JSON.stringify(a));

const PRECEDENCE = 'The pattern is the plan this ticket was filed from. Where it differs from the ticket\'s own text or a ' +
  'later comment on the ticket, the ticket and its comments win. This is the frozen copy approved for this run, not the live pattern, ' +
  'so a later edit to the pattern does not change it.';

export interface PatternBriefInput {
  ticket: Ticket;
  read: PatternRead;
  contract: Contract;
}

/** The brief section for one ticket, or `null` when it does not apply (the brief is then unchanged). */
export function patternBriefSection(i: PatternBriefInput): string | null {
  const c = i.contract;
  const epicId = i.ticket[c.columns.epic];
  if (typeof epicId !== 'string' || !epicId) return null;
  const stepId = str(i.ticket[c.columns.patternStep]);

  if ('forbidden' in i.read) {
    // Only a ticket that says it carries a step can be told about a pattern it cannot read.
    if (!stepId) return null;
    return '### Pattern for this ticket\n\nThis ticket carries out a step of a pattern, whose background and step order are held on its epic. ' +
      'Your seat is not allowed to read the Epics table, so they are not supplied. Work from the ticket and its comments; if you need something only the pattern would say, ask on the ticket.';
  }
  if ('failed' in i.read) {
    if (!stepId) return null;
    return `### Pattern for this ticket\n\nThis ticket carries out a step of a pattern, whose background and step order are held on its epic. Reading the epic failed this run (${i.read.failed}), so they are not supplied. Work from the ticket and its comments.`;
  }
  const epic = i.read.epic;
  const raw = epic ? str(epic[c.epics.patternSnapshotColumn]).trim() : '';
  if (!epic || !raw) return null;

  const label = str(epic.label) || epicLabel(epic, c);
  const head = `### Pattern for ${label}`;
  const snap = parseSnapshot(raw);
  if (!snap) {
    return `${head}\n\n${label} is a run of a pattern. Its frozen copy is below, as written. ${PRECEDENCE}\n\n${fence(raw)}`;
  }

  const name = str(snap.name);
  const intro = `${label} is a run of a pattern${name ? `, "${name}"` : ''}${snap.version != null ? ` (version ${snap.version})` : ''}. ${PRECEDENCE}`;
  const out = [head, intro];

  if (str(snap.background).trim()) out.push(`#### Background\n\n${fence(str(snap.background).trim())}`);

  const inputs = (snap.inputs ?? []).filter((x) => x && (x.key || x.question));
  if (inputs.length) {
    out.push('#### Inputs, as answered for this run\n\n' + inputs.map((x) => {
      const a = ANSWER(x.answer).trim();
      return `- \`${x.key ?? '?'}\`${x.question ? ` (${x.question})` : ''}: ${a || '(not answered)'}`;
    }).join('\n'));
  }

  const steps = [...(snap.steps ?? [])].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  const mine = stepId ? steps.find((s) => s.id === stepId) : undefined;
  if (steps.length) {
    const num = (s: PatternStep, n: number) => s.position ?? n + 1;
    const lines = steps.map((s, n) => {
      const waits = (s.waitsOn ?? []).map((w) => {
        const t = steps.findIndex((x) => x.id === w || x.position === w);
        return t >= 0 ? `step ${num(steps[t]!, t)}` : String(w);
      });
      return `${s === mine ? '**→ ' : ''}${num(s, n)}. ${s.title ?? '(untitled)'}${s.repo ? ` (${s.repo})` : ''}` +
        `${waits.length ? `, waits on ${waits.join(', ')}` : ''}${s === mine ? ' ← this ticket**' : ''}`;
    });
    const where = mine ? '' : stepId ? ' This ticket\'s step is not in the snapshot, so none is marked.' : ' This ticket does not name its step, so none is marked.';
    out.push(`#### The steps, in order\n\n${lines.join('\n')}${where ? `\n\n${where.trim()}` : ''}`);
  }

  if (mine && str(mine.instructions).trim()) {
    out.push(`#### This step's instructions\n\n${fence(str(mine.instructions).trim())}`);
  }
  return out.join('\n\n');
}

/** The slice of the tracker this needs; a test stands in for it. */
export interface PatternSource {
  /** Throws on a refusal or a failed read, unlike `epicRow()`: a brief must tell "refused" from "gone". */
  epicRowStrict(id: string): Promise<EpicRow | undefined>;
}

/**
 * Reads what the section needs, and renders it. Never throws: a failure here
 * must not stop a run. Returns `null` for a ticket the section does not apply to.
 */
export async function briefPatternFor(src: PatternSource, ticket: Ticket, contract: Contract): Promise<string | null> {
  const epicId = ticket[contract.columns.epic];
  if (typeof epicId !== 'string' || !epicId) return null;
  let read: PatternRead;
  try {
    read = { epic: await src.epicRowStrict(epicId) };
  } catch (e) {
    read = isForbiddenError(e) ? { forbidden: true } : { failed: (e instanceof Error ? e.message : String(e)).split('\n')[0]!.slice(0, 160) };
  }
  return patternBriefSection({ ticket, read, contract });
}
