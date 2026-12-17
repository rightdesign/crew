/**
 * The contract: what a workspace's own choices MEAN.
 *
 * A ship connects to several workspaces at once and must follow the rules
 * each one supplies. So none of this can be a constant in the runner — the
 * values below are only the DEFAULT, which is what an unmodified Issue
 * Tracker template ships with. A workspace that renames its statuses, adds
 * one, or orders priority differently supplies its own, and every route
 * carries its own resolved contract.
 *
 * See docs/CONTRACT.md for the documented default and how to override it.
 *
 * Three kinds of thing live here, and only the first is guessable:
 *   1. which column plays which part;
 *   2. the ORDER of choice values — nothing about "p0" says it beats "p3";
 *   3. what each status MEANS — and `fixed` being open but not resolved is
 *      load-bearing, since a ticket blocked by unmerged work is still blocked.
 */

import type { RepoRowKey } from './repo-row-settings.ts';
import { defaultGroup, defaultQuestionStatuses, defaultStatusValues } from './tracker-interface.ts';

export interface ContractColumns {
  key: string;
  /**
   * A per-project ticket key (`TABL-123`, `CREW-969`), where the workspace
   * has adopted one — ISSUE-969's Issue Tag. `key`'s own number is what is
   * globally unique. The tag is used for display and branch naming, and a
   * ticket command accepts it as the ticket's name (CREW-4374); its number
   * need not be the key's. A ticket whose row has no value in this
   * column (an older ticket, or a workspace that has not adopted the field)
   * reads as "no tag" at every call site, which falls back to plain
   * `issue-{number}` naming — exactly today's behaviour.
   */
  tag: string;
  title: string;
  status: string;
  assignee: string;
  priority: string;
  severity: string;
  /** Where the work source is partitioned — the area. */
  slice: string;
  repo: string;
  parent: string;
  blockedBy: string;
  updatedAt: string;
  needsDesign: string;
  /** The ticket's description (text); read by the platform, never by crew's own loop (1.2). */
  description: string;
  /** The human-only planning gate (boolean); the platform's scheduler skips flagged tickets (1.2). */
  needsPlanning: string;
  /**
   * The ticket's attachments (CREW-1558): a REFERENCE into the workspace's
   * Media Library table, holding record ids — not file ids and not URLs. The
   * crew never writes it; it reads the field's own type to learn which table
   * those ids live in (`Tracker.attachmentsProbe`), so the Environment section
   * can name that table and the download recipe rather than leaving a session
   * to guess a `files/<id>` path that does not exist.
   */
  attachments: string;
  /**
   * On the Projects (area) row: whether the crew consumes that project's
   * work automatically or only what a human hands a lane (CREW-1445). A
   * missing column or a null value reads as automatic.
   */
  workMode: string;
  /**
   * On the Projects (area) row: a yes/no flag retiring the project (CREW-4262).
   * An archived project is treated like a manual one: no lane selects its
   * tickets, sweeps skip them and crew files nothing against it. A missing
   * column or a null value reads as not archived.
   */
  archived: string;
  /** Carries the ISSUE-354 coordinating marker — a ticket's report/issue type. */
  reportType: string;
  /**
   * Which body of work a ticket belongs to, on a workspace that has an
   * Epics table (ISSUE-384). Meaningless — and never rendered — on one that
   * doesn't; `environment.ts` gates this on `resolved.epicsModelId`, not on
   * the column merely having a default here.
   */
  epic: string;
  /**
   * The Crew row that filed a ticket (CREW-1371's `filed_by_id`). Optional on
   * the workspace: a table that has not taken the column is written without
   * it (see `Tracker`'s authorship probe), so nothing reads it as required.
   */
  author: string;
  /**
   * The Crew row of the person responsible for a ticket (CREW-4232's
   * `operator_id`, "Operator"): the filing machine's operator, and only a
   * person's row with a User. Optional like `author`; written on create only.
   */
  operator: string;
  /**
   * The Pattern Steps row a ticket carries out (interface 1.10, `pattern_step_id`).
   * Optional like `operator`; a table without the column is never written to for it.
   */
  patternStep: string;
  /**
   * The Ships row a ticket was filed from (CREW-1371's `ship_id`, "Filed
   * from"). Optional, like `author` — absent on a workspace that has not
   * taken the column.
   */
  ship: string;
  /**
   * The Ships row currently HOLDING a ticket (CREW-1386's `held_by_ship_id`,
   * "Held by ship"). Separate from `ship` on purpose: `ship` means "filed
   * from" and is stamped on a ticket at `new`/`accepted`, so it cannot also
   * say "claimed". The claim writes this; hand-backs keep it; the `fixed`
   * hand-off and `verified` clear it. Optional like `ship`.
   */
  heldBy: string;
  /** Why a ticket was closed (the workspace's rule asks for one on a resolved close). */
  resolutionNote: string;
  /**
   * The branch head QA verified (`verified_sha`) — written by QA with the move
   * to `verified`, and what the review hand-off compares the branch against
   * every cycle: a head that no longer equals it means someone (a reviewer, a
   * rebase) changed what was verified, and the ticket returns to QA.
   *
   * Optional on the workspace, like `heldBy`: a table without the column has
   * simply not adopted review, and the comparison is skipped rather than
   * guessed at.
   */
  verifiedSha: string;
  /**
   * The pull request a ticket was handed off under (`pr_ref`) — free text, a
   * number or a URL, written from what `hooks.pr` prints. Carried to
   * `hooks.merged` as `CREW_PR`, because a branch-name lookup can resolve to
   * the wrong PR when a branch is reused. Optional like `verifiedSha`.
   */
  prRef: string;
  /**
   * The forge's web page for the branch crew pushed (`branch_url`, CREW-3255),
   * written with the `pushed` event and cleared once the remote branch is
   * deleted after release. Optional like `prRef`.
   */
  branchUrl: string;
  /**
   * The full URL of the ticket's pull request (`pr_url`, CREW-3255): from
   * `hooks.pr`, or discovered on the forge for one a person opened. Kept after
   * release as the record of the review. Optional like `prRef`.
   */
  prUrl: string;
  /**
   * The id a sync (Jira and the like) stamped on a ticket it imported. A row
   * with a value here was not filed by hand, so a missing Repo on it is "not
   * crew work yet", not a filing error. Optional like `prRef`: a workspace
   * with no such column reads as "hand-filed" everywhere.
   */
  externalId: string;
  /**
   * Manual order inside an effective-priority band (CREW-1552) — a nullable
   * NUMBER on the tracker, written by the Board's drag-to-reorder. Optional
   * like `heldBy`: a table without the column ranks exactly as it did
   * before. It is only ever a tiebreak within a band, never an override of
   * priority (see `rank` in priority.ts).
   */
  position: string;
  /**
   * Per-ticket run-spend counters (CREW-2580), all optional nullable numbers on
   * Issues: the number of runs attributed to the ticket and the sums of the
   * Agent Log row's token and cost figures. Each run increments them
   * atomically after its Agent Log row is written. A table without a column
   * simply is not written to for it.
   */
  agentRuns: string;
  tokensIn: string;
  tokensOut: string;
  cacheReadTokens: string;
  cacheWriteTokens: string;
  costUsd: string;
  /**
   * Whether the crew's Dev or QA lane has worked the ticket (CREW-3258): an
   * optional Yes/No column, set true when such a run starts and never cleared
   * by the crew. A table without it has not adopted the feature and is written
   * around.
   */
  crewAssisted: string;
  /**
   * The ticket's labels (`labels`, CREW-4875): a multi-choice or text column, or a link to a
   * Labels table (CREW-4928, resolved to each record's name), read for the pull request
   * review step's opt-in and opt-out labels. Optional: a table without it
   * follows the route's default.
   */
  labels: string;
}

export interface ContractComments {
  parent: string;
  body: string;
  author: string;
  createdAt: string;
  /**
   * The Ships row a comment was posted from (CREW-1371's `ship_id`, "Posted
   * from"). Optional: a comments table without the column is written without it.
   */
  ship: string;
  /**
   * The flag a public intake form's server stamps on a reply from someone
   * outside the workspace (CREW-1811). Optional: a comments table without the
   * column has no public form, and every comment is read as not public.
   */
  publicReply: string;
  /** The name a public reporter typed, the only authorship such a reply has (CREW-1811). */
  authorName: string;
}

export interface ContractStatuses {
  /** Everything a poll considers live. */
  open: string[];
  /**
   * A blocker stops counting only at these. Besides the deploy/won't-fix/
   * duplicate terminals, the default also names `closed_completed` (done but
   * not deployed — investigation-report-shaped tickets that have no build to
   * ship) and `closed_cant_reproduce` (closed as written, unreproducible) as
   * terminal. A workspace-added status not already in `open` or `resolved`
   * is still discovered per-route via `crew connect`'s prompt, same as ever.
   */
  resolved: string[];
  /** The one a human sets to authorise work. The runner may never set it. */
  approved: string;
  /** The sub-state of approved that the runner parks into and out of. */
  parked: string;
  building: string;
  /** Built, not yet checked. Open but NOT resolved. */
  handoff: string;
  verifying: string;
  verified: string;
  /**
   * `release.mode: pipeline` (CREW-2290): released to the QA environment,
   * not yet to production. Finished from every lane's point of view (nothing
   * picks it up, a ticket blocked by it is free) and NOT deployed: the epic
   * sync and the worktree sweep do not treat it as closed. Must exist in the
   * tracker's status list, which only a person edits; a pipeline release stops
   * naming it when it does not. Unlike the other roles it has no place in the
   * work tracker interface: the default is assumed, and only `pipeline` mode reads it.
   */
  releasedToQa: string;
  deployed: string;
  /** A person owes an answer. The runner surfaces these, never moves them. */
  needsHuman: string;
  /**
   * Under human review, off this machine — a pull request is open.
   *
   * **Null when this workspace has no review step**, which is the default: an
   * unmodified Issue Tracker has no such status, and inventing one the board
   * does not contain would be worse than admitting the gap. A workspace that
   * adopts review adds the status and names it here.
   *
   * Where present it is open but NOT resolved: unmerged work, so a ticket
   * blocked by one is still blocked. Deliberately not a hold — the QA seat
   * keeps watching, because a reviewer's own commits change what was verified.
   */
  reviewing: string | null;
  /**
   * Where a ticket goes when its review was closed WITHOUT merging.
   *
   * The crew may only write this on a DEFINITIVE signal (the repo's `merged`
   * hook), never on the commit-subject heuristic: a squash whose subject was
   * rewritten is indistinguishable from an abandoned branch, and closing a
   * ticket wrongly is worse than leaving it open.
   */
  wontFix: string;
  /**
   * The holding state for tickets not yet ready to act on (the epic grill-me
   * flow files Maps and child Issues here, then promotes them to `new`).
   *
   * Neither open nor resolved: never polled, and a blocker sitting here is
   * still blocking. It exists as a role only so `crew connect`'s status
   * discovery recognises it instead of asking whether it is terminal.
   */
  draft: string;
}

/**
 * An epic's own status, on a workspace that has an Epics table (CREW-1255).
 *
 * Separate from `ContractStatuses` because it is a separate CHOICE field on
 * a separate table: an epic is planned/in progress/done/cancelled, which
 * only coincidentally shares a value with a ticket's `building`. Ignored
 * entirely on a workspace with no Epics table.
 */
export interface ContractEpics {
  statusColumn: string;
  /** What a person calls the epic (`EPIC-024`) — for the log, never a lookup. */
  keyColumn: string;
  /** The Patterns row an epic is a run of (interface 1.10); optional, a table without it has no pattern runs. */
  patternColumn: string;
  /** The frozen copy of the pattern as the run was approved (interface 1.10); optional. */
  patternSnapshotColumn: string;
  statuses: {
    planned: string;
    /** Work on it is under way. Also what the ISSUE-385 tiebreaker reads. */
    building: string;
    done: string;
    /** Called off by a person. The runner never moves an epic into or out of this. */
    cancelled: string;
  };
}

/**
 * The `Maps` table: an epic's requirements document, which a ticket filed
 * from it cites ("Map v1 §11"). Optional — a workspace with no Maps table
 * never reads this section (CREW-3444).
 */
export interface ContractMaps {
  /** The Maps column holding the epic's row id, matching the ticket's `columns.epic`. */
  epicColumn: string;
  titleColumn: string;
  /** The requirements document itself, Markdown. */
  contentColumn: string;
  /** The interview record behind the decisions; never put in a brief, only pointed at. */
  conversationColumn: string;
  statusColumn: string;
  versionColumn: string;
  /** The one status whose document is the epic's current plan. Every other status is not. */
  activeStatus: string;
}

/**
 * The optional questions part of the work tracker interface (1.1, CREW-3588).
 * Only read for an app that declares the interface and maps the part; a
 * column left unmapped keeps the default and is written only when the
 * mapping names it (see `questionsPartMapped`).
 */
/** The `Repos` table columns the platform reads (interface 1.2, CREW-3633). */
export interface ContractRepos extends Record<RepoRowKey, string> {
  name: string;
  remote: string;
  enabled: string;
  appUrl: string;
  project: string;
  /** The additional projects whose tickets may be worked in the repository (CREW-4142). */
  projects: string;
  /** The style guide the repository follows (CREW-4263). */
  styleGuide: string;
  /** Written by crew: the settings the repository's file overrides (CREW-4265). */
  settingsOverridden: string;
}

/** The style guide tables (CREW-4263): column names, read only by `style-guide.ts`. */
export interface ContractStyleGuides {
  name: string; version: string; summary: string; principles: string; foundation: string; notes: string;
  logo: string; referenceImages: string; contentChangedAt: string;
}
export interface ContractStyleGuideTokens {
  guide: string; kind: string; group: string; label: string; tokenName: string; lightValue: string;
  darkValue: string; value: string; recipe: string; sampleText: string; usage: string; position: string;
}
export interface ContractStyleGuideEntries {
  guide: string; kind: string; name: string; origin: string; summary: string; rules: string;
  variants: string; builtFrom: string; position: string;
}
export interface ContractStyleGuideExamples {
  entry: string; image: string; snippet: string; caption: string; position: string;
}

/** The `Crew` table columns the platform reads (interface 1.2, CREW-3633). */
export interface ContractCrew {
  userId: string;
  /**
   * The projects a seat is assigned to (CREW-4261, EPIC-112 Map v1 §8): a multi
   * link to Projects. An agent seat listing any takes tickets only from them.
   * A table without the column, or an empty list, restricts nothing.
   */
  projects: string;
  /**
   * The person's GitHub username (CREW-4678, EPIC-118 Map v1 §4): text. Without
   * the column crew reads no pull request feedback.
   */
  githubLogin: string;
}

export interface ContractQuestions {
  parent: string;
  text: string;
  status: string;
  askedBy: string;
  addressedTo: string;
  answeredBy: string;
  chosenAnswer: string;
}

export interface ContractAnswers {
  question: string;
  label: string;
  detail: string;
  order: string;
}

/** The choice values of a question's status. */
export interface ContractQuestionStatuses {
  open: string;
  answered: string;
  withdrawn: string;
}

export interface Contract {
  columns: ContractColumns;
  comments: ContractComments;
  statuses: ContractStatuses;
  epics: ContractEpics;
  maps: ContractMaps;
  questions: ContractQuestions;
  answers: ContractAnswers;
  repos: ContractRepos;
  crew: ContractCrew;
  styleGuides: ContractStyleGuides;
  styleGuideTokens: ContractStyleGuideTokens;
  styleGuideEntries: ContractStyleGuideEntries;
  styleGuideExamples: ContractStyleGuideExamples;
  questionStatuses: ContractQuestionStatuses;
  /** Most urgent first. Cannot be inferred from the values themselves. */
  priorityOrder: string[];
  severityOrder: string[];
  /**
   * Where an unrecognised value sorts, as an index into the orders above.
   * Mid-pack as a priority, last as a tiebreaker — see priority.ts, where
   * that asymmetry is deliberate and load-bearing.
   */
  unknownPriorityRank: number;
  /**
   * The `columns.reportType` value meaning "coordinating parent, not a
   * filing error" (ISSUE-354) — exempt from needing a Repo, and what
   * `rollUpParents` keys off instead of an absent `columns.repo`.
   */
  coordinatingValue: string;
  /** The `columns.workMode` value meaning "no automation at all" (CREW-1445, CREW-1493). */
  manualWorkMode: string;
  /** The `columns.workMode` value meaning "automation only for tickets assigned to an agent" (CREW-1493). */
  hybridWorkMode: string;
  /**
   * Every `columns.reportType` value that legitimately needs no Repo
   * (ISSUE-387) — what `filingErrors` treats as exempt, kept separate from
   * `coordinatingValue`. A `question` or `investigation` ticket is
   * repo-less by design (a discussion or a spike, not a build) but is a
   * standalone ticket, not a coordinating parent with children — so it must
   * not also make `rollUpParents` treat it as one. Defaults to
   * `coordinatingValue` plus the two Report-type values an unmodified Issue
   * Tracker ships with for this.
   */
  repoExemptReportTypes: string[];
}

/**
 * What an unmodified Issue Tracker template means by its own choices. Any
 * workspace that has not said otherwise is assumed to mean this.
 */
// Built from the work tracker interface (tracker-interface.ts), the single
// source for these defaults; docs/WORK_TRACKER.md is generated from the same data.
const STATUS_DEFAULTS = defaultStatusValues();
const EPIC_DEFAULTS = defaultGroup<{ statusColumn: string; keyColumn: string; patternColumn: string; patternSnapshotColumn: string }>('epics');
const MAP_DEFAULTS = defaultGroup<Omit<ContractMaps, 'activeStatus'>>('maps');
const single = (k: string): string => STATUS_DEFAULTS.single[k]!;

/** The stored value a pipeline release writes for "released to QA" (CREW-2290); documented in docs/REPO_SPEC.md. */
export const RELEASED_TO_QA_DEFAULT = 'released_to_qa';

/** `resolved`, plus the released-to-QA value: a ticket there is finished for a blocker's purposes. */
export function withReleasedToQaResolved(c: Contract): Contract {
  const v = c.statuses.releasedToQa;
  if (!v || c.statuses.resolved.includes(v)) return c;
  return { ...c, statuses: { ...c.statuses, resolved: [...c.statuses.resolved, v] } };
}

export const DEFAULT_CONTRACT: Contract = {
  columns: defaultGroup<ContractColumns>('columns'),
  comments: defaultGroup<ContractComments>('comments'),
  statuses: {
    open: STATUS_DEFAULTS.open,
    resolved: STATUS_DEFAULTS.resolved,
    approved: single('approved'), parked: single('parked'), building: single('building'),
    handoff: single('handoff'), verifying: single('verifying'), verified: single('verified'),
    releasedToQa: RELEASED_TO_QA_DEFAULT,
    deployed: single('deployed'), needsHuman: single('needsHuman'), reviewing: STATUS_DEFAULTS.single.reviewing ?? null,
    wontFix: single('wontFix'), draft: single('draft'),
  },
  epics: {
    statusColumn: EPIC_DEFAULTS.statusColumn,
    keyColumn: EPIC_DEFAULTS.keyColumn,
    patternColumn: EPIC_DEFAULTS.patternColumn,
    patternSnapshotColumn: EPIC_DEFAULTS.patternSnapshotColumn,
    statuses: { planned: 'planned', building: 'in_progress', done: 'done', cancelled: 'cancelled' },
  },
  maps: { ...MAP_DEFAULTS, activeStatus: 'active' },
  questions: defaultGroup<ContractQuestions>('questions'),
  answers: defaultGroup<ContractAnswers>('answers'),
  repos: defaultGroup<ContractRepos>('repos'),
  crew: defaultGroup<ContractCrew>('crew'),
  styleGuides: defaultGroup<ContractStyleGuides>('styleGuides'),
  styleGuideTokens: defaultGroup<ContractStyleGuideTokens>('styleGuideTokens'),
  styleGuideEntries: defaultGroup<ContractStyleGuideEntries>('styleGuideEntries'),
  styleGuideExamples: defaultGroup<ContractStyleGuideExamples>('styleGuideExamples'),
  questionStatuses: defaultQuestionStatuses(),
  priorityOrder: ['p0', 'p1', 'p2', 'p3'],
  severityOrder: ['s1', 's2', 's3', 's4'],
  unknownPriorityRank: 2,
  coordinatingValue: 'coordinating',
  manualWorkMode: 'manual',
  hybridWorkMode: 'hybrid',
  repoExemptReportTypes: ['coordinating', 'question', 'investigation'],
};

export class ContractError extends Error {}

/**
 * The statuses at which a ticket is closed for good: `resolved` minus
 * `verified`. `verified` counts as resolved for a BLOCKER's purposes, but
 * the ticket itself is still pre-release — its branch is unmerged and its
 * worktree is what the release phase is about to ship.
 */
export function closedStatuses(c: Contract): string[] {
  return c.statuses.resolved.filter((s) => s !== c.statuses.verified && s !== c.statuses.releasedToQa);
}

/** Deep-merge an override onto the default. Absent keys keep the default. */
export function resolveContract(override?: Partial<Contract> | null): Contract {
  if (!override) return DEFAULT_CONTRACT;
  return {
    columns: { ...DEFAULT_CONTRACT.columns, ...override.columns },
    comments: { ...DEFAULT_CONTRACT.comments, ...override.comments },
    statuses: { ...DEFAULT_CONTRACT.statuses, ...override.statuses },
    epics: {
      ...DEFAULT_CONTRACT.epics,
      ...override.epics,
      statuses: { ...DEFAULT_CONTRACT.epics.statuses, ...override.epics?.statuses },
    },
    maps: { ...DEFAULT_CONTRACT.maps, ...override.maps },
    questions: { ...DEFAULT_CONTRACT.questions, ...override.questions },
    answers: { ...DEFAULT_CONTRACT.answers, ...override.answers },
    repos: { ...DEFAULT_CONTRACT.repos, ...override.repos },
    crew: { ...DEFAULT_CONTRACT.crew, ...override.crew },
    styleGuides: { ...DEFAULT_CONTRACT.styleGuides, ...override.styleGuides },
    styleGuideTokens: { ...DEFAULT_CONTRACT.styleGuideTokens, ...override.styleGuideTokens },
    styleGuideEntries: { ...DEFAULT_CONTRACT.styleGuideEntries, ...override.styleGuideEntries },
    styleGuideExamples: { ...DEFAULT_CONTRACT.styleGuideExamples, ...override.styleGuideExamples },
    questionStatuses: { ...DEFAULT_CONTRACT.questionStatuses, ...override.questionStatuses },
    priorityOrder: override.priorityOrder ?? DEFAULT_CONTRACT.priorityOrder,
    severityOrder: override.severityOrder ?? DEFAULT_CONTRACT.severityOrder,
    unknownPriorityRank: override.unknownPriorityRank ?? DEFAULT_CONTRACT.unknownPriorityRank,
    coordinatingValue: override.coordinatingValue ?? DEFAULT_CONTRACT.coordinatingValue,
    manualWorkMode: override.manualWorkMode ?? DEFAULT_CONTRACT.manualWorkMode,
    hybridWorkMode: override.hybridWorkMode ?? DEFAULT_CONTRACT.hybridWorkMode,
    // A workspace overriding `coordinatingValue` alone (renaming the rollup
    // marker) still gets that renamed value exempted here by default,
    // without also having to repeat it — only an explicit
    // `repoExemptReportTypes` overrides this derived default.
    repoExemptReportTypes:
      override.repoExemptReportTypes ??
      (override.coordinatingValue ? [override.coordinatingValue, 'question', 'investigation']
        : DEFAULT_CONTRACT.repoExemptReportTypes),
  };
}

/**
 * Every problem with a contract, rather than the first — the same reasoning
 * as crew.yaml's loader: someone correcting a workspace's contract should see
 * the whole list, not discover it one run at a time.
 *
 * These are consistency checks a workspace can genuinely fail. A `handoff`
 * status listed as resolved, for instance, would tell the runner that a
 * ticket blocked by unmerged work is free to build on.
 */
export function validateContract(c: Contract): string[] {
  const problems: string[] = [];
  const open = new Set(c.statuses.open);
  const resolved = new Set(c.statuses.resolved);

  for (const role of ['approved', 'parked', 'building', 'handoff', 'verifying', 'needsHuman'] as const) {
    const v = c.statuses[role];
    if (!open.has(v)) problems.push(`statuses.${role} ("${v}") is not listed in statuses.open`);
  }
  // Only checked when this workspace actually has a review step.
  if (c.statuses.reviewing && !open.has(c.statuses.reviewing)) {
    problems.push(`statuses.reviewing ("${c.statuses.reviewing}") is not listed in statuses.open`);
  }
  if (!resolved.has(c.statuses.deployed)) {
    problems.push(`statuses.deployed ("${c.statuses.deployed}") is not listed in statuses.resolved`);
  }
  if (resolved.has(c.statuses.handoff)) {
    problems.push(
      `statuses.handoff ("${c.statuses.handoff}") is listed as resolved — it means built-but-unchecked, ` +
        'so a ticket blocked by it is still blocked; calling it resolved would build on unverified work',
    );
  }
  if (!resolved.has(c.statuses.wontFix)) {
    problems.push(`statuses.wontFix ("${c.statuses.wontFix}") is not listed in statuses.resolved`);
  }
  if (c.statuses.reviewing && resolved.has(c.statuses.reviewing)) {
    problems.push(
      `statuses.reviewing ("${c.statuses.reviewing}") is listed as resolved — it is unmerged work ` +
        'under review, so a ticket blocked by it is still blocked',
    );
  }
  if (resolved.has(c.statuses.approved)) {
    problems.push(`statuses.approved ("${c.statuses.approved}") is listed as resolved`);
  }
  if (c.statuses.parked === c.statuses.approved) {
    problems.push('statuses.parked and statuses.approved are the same value — parking would be a no-op');
  }
  const epicValues = Object.values(c.epics.statuses);
  if (new Set(epicValues).size !== epicValues.length) {
    problems.push('epics.statuses names the same value twice — the epic sync could not tell those states apart');
  }
  if (c.priorityOrder.length === 0) problems.push('priorityOrder is empty');
  if (c.severityOrder.length === 0) problems.push('severityOrder is empty');
  for (const [name, order] of [['priorityOrder', c.priorityOrder], ['severityOrder', c.severityOrder]] as const) {
    if (new Set(order).size !== order.length) problems.push(`${name} contains duplicates`);
  }
  return problems;
}

/**
 * Order read from the tracker's own CHOICE options, which carry a `position`.
 *
 * This is the half a workspace never has to configure: if someone reorders
 * priority in the UI, the crew follows. Only the MEANINGS below need stating.
 */
export function orderFromChoiceOptions(
  options: Array<{ value: string; position?: number | null }>,
): string[] {
  return [...options]
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .map((o) => o.value);
}

/** What `crew connect` and doctor say when the Issues table has no event log (CREW-1574). */
export const EVENT_LOG_MISSING =
  "the Issues table has no event log — crew writes its audit trail there. In the app, open the Issues table's Data & lifecycle tab and turn on Event log, then rerun.";

/** What `crew connect` and doctor say when the event log does not track the status column (CREW-3144). */
export const EVENT_LOG_STATUS_UNTRACKED = (column: string): string =>
  `the Issues table's event log does not track the "${column}" column, so who accepted a ticket cannot be known and a seat parks questions on the filer or operator instead. In the app, open the Issues table's Data & lifecycle tab and add "${column}" to the tracked fields.`;

/**
 * The columns the crew writes on an optional `Periscopes` table (EPIC-077).
 * Fixed, not overridable per route: the table is discovered by name like
 * `Epics`, and a workspace without it simply cannot host periscopes. `crew
 * doctor` names any of these a present table lacks.
 */
export const PERISCOPE_COLUMNS = [
  'issue_id', 'ship_id', 'url', 'host', 'worktree', 'branch', 'state', 'isolated',
  'started_at', 'last_activity_at', 'expires_at',
] as const;

/** The `state` choice values of a Periscopes row. */
export const PERISCOPE_STATES = ['live', 'kept', 'discarded'] as const;
