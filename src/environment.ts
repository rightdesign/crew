/**
 * The Environment block — everything a brief used to have to hard-code.
 *
 * The prompts under `prompts/` are shared by every project the crew is ever
 * pointed at, so they may not contain a path, a shell command, an id or a
 * person's name (ISSUE-293). What they CAN do is refer to things by role:
 * "the setup hook", "your worktree", "the Issues table". This module renders
 * what those refer to, for this route and this repository, and the crew
 * injects it above the brief at run time.
 *
 * Everything here is derived. Nothing in this file knows what project it is
 * describing, which is the property that makes the briefs portable.
 */

import { basename } from 'node:path';
import type { Route } from './config.ts';
import type { EffectiveRepoConfig, RepoHooks } from './repo-config.ts';
import type { Contract } from './contract.ts';
import type { Authorship, AttachmentsProbe } from './tracker.ts';
import { sandboxCheckoutSection, sandboxCodeToolsSection } from './sandbox-brief.ts';
import { renderBranchName, renderWorktreeName, effectiveBranchTemplate, effectiveWorktreeDirName, usesLegacyPrefixDir } from './repo-config.ts';

/** The environment variable the crew hands the session its tracker key in. */
export const API_KEY_VAR = 'CREW_API_KEY';

/** One repository this route serves, as the brief must describe it. */
export interface EnvironmentRepo {
  /** The name the tracker's `Repos` table uses — the digest's `repo` column. */
  name: string;
  /** The checkout on this machine. */
  dir: string;
  config: EffectiveRepoConfig;
  /** The budgeted output of the repo's `map` hook (`withRepoMaps`, `src/repo-map.ts`). */
  map?: string;
  /** Why a declared `map` hook produced no map: one sentence, reported by the session. */
  mapSkipped?: string;
  /**
   * This repo's row id in the tracker's `Repos` table — what a NEW ticket's
   * `repo` column must hold (ISSUE-411: a bug filed without this sits
   * unrouted, invisible to per-repo placement, until a person backfills it).
   * Absent when the route has no resolved id for this repo yet.
   */
  id?: string;
}

export interface EnvironmentInput {
  route: Route;
  /** From the ship: one identity for everything this machine sends. */
  userAgent: string;
  /**
   * Every repository this route serves, not just the first.
   *
   * An area spans several repos (ISSUE-331) and they do not share a branch
   * convention, a worktree name, or a test command. The environment is built
   * before the session picks its ticket, so it cannot know which one applies
   * — it describes them all, and the digest's `repo` column says which is
   * this ticket's (ISSUE-350).
   */
  repos: EnvironmentRepo[];
  contract: Contract;
  /** Where this ticket's work happens, when the cycle knows it. */
  repoDir?: string | null;
  /** The ticket this session was spawned to work, when the cycle knows it. */
  sourceTicket?: string | null;
  /**
   * Which authorship columns this workspace has, and this ship's Ships row id
   * (CREW-1371 D6), from `Tracker.authorshipProbe()`. Absent when the caller
   * did not probe, which renders no authorship guidance at all.
   */
  authorship?: Authorship | null;
  /**
   * This ship's name (its Ships row `name`, CREW-1389). Rendered so a seat that
   * mentions a ship in a comment says "Brads-Mac-mini", never a bare uuid.
   */
  shipName?: string;
  /**
   * Which table the Issues `attachments` column references (CREW-1558), from
   * `Tracker.attachmentsProbe()`. With it, the brief names the Media Library
   * table and the record-then-file download recipe; absent or null, it says
   * nothing and the `Ticket Attachments` skill's fallback (find the table by
   * name) applies.
   */
  attachments?: AttachmentsProbe | null;
  /**
   * CREW-2800: the run executes under the sandbox runner. The agent is already in a fresh
   * clone with no primary checkout, so the worktree section is replaced by a checkout
   * section naming `workDir`. Absent means a host run, rendered exactly as before.
   */
  sandbox?: { workDir: string };
}

/** The Operator line (CREW-4232); silent unless there is a row to stamp. */
function operatorBullet(a: Authorship, contract: Contract): string[] {
  return a.operatorId
    ? [`- \`${contract.columns.operator}\`: \`${a.operatorId}\` — the person responsible for this machine; write it exactly as listed on a ticket you file, never on an existing ticket`]
    : [];
}

/**
 * What the Pair prompt appends (CREW-4232). A Pair session gets its persona
 * alone, with no Environment section, so this is where it learns the Operator.
 */
export function pairFilingNote(a: Authorship | null | undefined, contract: Contract): string {
  if (!a?.operatorId) return '';
  return `\n\n## Filing a new ticket\n\nWhen you file a ticket from this machine, also set:\n\n${operatorBullet(a, contract).join('\n')}\n`;
}

/**
 * The authorship bullets for the filing block (CREW-1371 D6). Only the columns
 * this workspace actually has are named: an agent told to write a column the
 * Issues table lacks would have its whole ticket rejected, which costs far more
 * than the authorship it was trying to record. The probe is what makes this
 * safe to show at all.
 */
function authorshipBullets(a: Authorship | null | undefined, contract: Contract): string[] {
  if (!a) return [];
  return [
    ...(a.issueAuthor ? [`- \`${contract.columns.author}\`: your own Crew row id, from "Your crew" above — who filed it`] : []),
    ...operatorBullet(a, contract),
    ...(a.issueShip && a.shipId ? [`- \`${contract.columns.ship}\`: \`${a.shipId}\` — this ship, where it was filed from`] : []),
    ...(a.commentShip && a.shipId ? [`- \`${contract.comments.ship}\` on every comment you post: \`${a.shipId}\` — this ship`] : []),
  ];
}

/**
 * What each hook is FOR, in the brief's terms.
 *
 * The order is the order a session encounters them, so the rendered table
 * reads as a sequence rather than an alphabetical list.
 */
const HOOK_PURPOSE: Array<[keyof RepoHooks, string]> = [
  ['setup', 'make a fresh worktree usable — dependencies, generated clients'],
  ['isolate', 'point this worktree at state of its own; prints KEY=value overrides to export'],
  ['ports', 'this worktree\'s port assignments; prints KEY=value overrides to export'],
  ['handoff', 'leave the operator able to open what you built; put its output in your progress comment'],
  ['preview', 'start this worktree\'s dev server for a viewer, bound to CREW_PREVIEW_HOST, detached; its last stdout line is the URL'],
  ['intel', 'start this worktree\'s symbol service, loopback only, detached; its last stdout line is the URL of an MCP endpoint'],
  ['map', 'prints an outline of the repository; the crew places it under "Repository map" below'],
  ['test', 'run the suite'],
  ['build', 'build it'],
  ['ci_status', 'after you push and before you hand off: exit 0 means CI is green for your branch; on failure fix and push again, and say in your progress comment if it is still pending'],
];

function hookTable(repo: EffectiveRepoConfig): string {
  const declared = HOOK_PURPOSE.filter(([name]) => repo.hooks[name]);
  if (declared.length === 0) {
    return 'This repository declares no hooks. Do not guess commands for it — say so ' +
      'in your progress comment and stop.\n';
  }

  // A hook is often a small script, and a newline inside a table cell ends the
  // row — the table renders as wreckage and the command is unreadable. Only
  // one-liners go inline; the rest are written out below the table.
  const inline = (cmd: string) => (cmd.includes('\n') ? '_(below)_' : `\`${cmd}\``);
  const blocks = declared
    .filter(([name]) => repo.hooks[name]!.includes('\n'))
    .map(([name]) => [`### \`${name}\``, '', '```sh', repo.hooks[name]!.trimEnd(), '```', ''].join('\n'));

  const undeclared = HOOK_PURPOSE.filter(([n]) => !repo.hooks[n]);

  return [
    '| hook | what it is for | what it runs |',
    '| --- | --- | --- |',
    ...declared.map(([name, purpose]) => `| \`${name}\` | ${purpose} | ${inline(repo.hooks[name]!)} |`),
    '',
    'Run these **verbatim**, from the worktree. They come from the repository\'s own',
    'configuration, which is the only thing that knows them. A command you invented',
    'yourself is wrong even when it works, because the next repository will differ.',
    '',
    ...blocks,
    ...(undeclared.length
      ? [`Not declared here, so there is nothing to run for them: ${
          undeclared.map(([n]) => `\`${n}\``).join(', ')
        }.`, '']
      : []),
  ].join('\n');
}

/**
 * This repo's own worktree prefix, minus its trailing dash, when it is one
 * this repo actually derived (from `.crew.yaml`, the ship, or a project's
 * Issue Tag) rather than the bare directory-name fallback. `undefined` in
 * the fallback case, which is exactly what `effectiveBranchTemplate` reads
 * as "no prefix, plain `issue-{number}`".
 */
function repoPrefix(repo: EffectiveRepoConfig): string | undefined {
  return repo.provenance['worktrees.prefix'] !== 'default'
    ? repo.worktrees.prefix.replace(/-$/, '')
    : undefined;
}

/**
 * A worked example of this repo's branch name, using a real ticket key.
 *
 * The template alone is not enough: `{number}` and `{key}` are easy to
 * transpose, and a brief that says "substitute the placeholders" invites
 * exactly that mistake. Showing the answer for a concrete ticket removes the
 * substitution step.
 *
 * Uses `effectiveBranchTemplate`, not `repo.branch.name` directly: the
 * default template itself depends on whether this repo has a derivable
 * project prefix (ISSUE-969), which this brief is rendered before any
 * specific ticket is known, so the closest true example is this repo's own
 * prefix, when it has one.
 */
function branchExample(repo: EffectiveRepoConfig, key: string): string {
  const prefix = repoPrefix(repo);
  const template = effectiveBranchTemplate(repo, prefix);
  return renderBranchName(template, { key, title: 'Fix the widget', role: 'dev', prefix, lowercase: repo.branch.lowercase });
}

/**
 * The part of the environment that is true of ONE repository.
 *
 * Split out because a route may serve several, and everything in here —
 * where the worktree goes, what the branch is called, which files to copy,
 * which commands may be run — differs between them.
 */
function repoSection(r: EnvironmentRepo, key: string, heading: string): string[] {
  const repo = r.config;
  const branchTemplate = effectiveBranchTemplate(repo, repoPrefix(repo));
  const branchName = branchExample(repo, key);
  const checkoutName = basename(r.dir.replace(/[/\\]+$/, ''));
  const worktreeName = effectiveWorktreeDirName(
    repo, r.dir, branchName, key.replace(/^\D+/, ''),
    // The example ticket has no tag of its own, so `{issue}` is the key.
    (template) => renderWorktreeName(template, { dir: checkoutName, key, title: 'Fix the widget', role: 'dev', prefix: repoPrefix(repo) }),
  );
  const worktreePattern = repo.worktrees.name
    ?? (usesLegacyPrefixDir(repo)
      ? `${repo.worktrees.prefix}<number>`
      : `${checkoutName}-<branch>`);
  const lines: string[] = [
    '',
    heading,
    '',
    `- Cut it from \`${repo.branch.base}\`, beside the checkout, at`,
    `  \`../${worktreePattern}\` — for ${key} that is \`../${worktreeName}\`.`,
    `- Name the branch the way this repository names branches: \`${branchTemplate}\``,
    `  — for ${key} that is \`${branchName}\`.`,
    '- Never work in the main checkout. It is the operator\'s, and the release phase',
    '  uses it.',
    '',
    `${key} above is a placeholder, not a real ticket: this section is rendered`,
    'before any ticket is chosen, so it cannot know a specific ticket\'s own',
    'project prefix. Once you have a ticket, its digest row\'s `branch` and',
    '`worktree` columns are the real, per-ticket values — use those verbatim',
    'over this section\'s worked example if the two ever disagree.',
  ];

  if (repo.worktrees.copy.length) {
    lines.push(
      '',
      'A worktree is a clean checkout, so it is missing exactly the files git ignores.',
      'Copy these across from the main checkout before running anything:',
      '',
      ...repo.worktrees.copy.map((c) => `- \`${c}\``),
    );
  }

  if (repo.docs.designGuide) {
    lines.push(
      '',
      '## This project\'s design brief',
      '',
      `\`${repo.docs.designGuide}\`, in the repository. Read it from the primary`,
      'checkout before you `cd` into any worktree — a worktree cut from the base',
      'branch only has it once it has been committed there.',
    );
  }

  if (repo.docs.triagePolicy) {
    lines.push(
      '',
      '## This project\'s triage policy',
      '',
      `\`${repo.docs.triagePolicy}\`, in the repository. Where it and any brief`,
      'disagree about what a status means or when a ticket may be accepted, the',
      'policy document wins: it is the project\'s own decision, and the brief is',
      'shared with projects that decided differently.',
    );
  }

  return lines;
}

/** The "Repository map" block for one repo, after its hooks table; empty when there is nothing to say. */
function mapSection(r: EnvironmentRepo, heading: string): string[] {
  if (r.map) return ['', heading, '', r.map, ''];
  if (r.mapSkipped) {
    return ['', `Note: ${r.mapSkipped}. Say so in one line of your progress comment; it does not block the work.`, ''];
  }
  return [];
}

export function renderEnvironment(i: EnvironmentInput): string {
  const { route, contract } = i;
  const repos = i.repos;
  const only = repos.length === 1 ? repos[0]! : undefined;
  const models = route.resolved?.models;
  const epicsModelId = route.resolved?.epicsModelId;
  const mediaLibraryModelId = i.attachments?.mediaLibraryModelId ?? null;
  const key = 'ISSUE-000';

  const lines: string[] = [
    '# Your environment',
    '',
    'Supplied by the crew for THIS run. The brief below is shared by every project',
    'the crew works on and deliberately names nothing specific; this section is where',
    'those names come from. Where the two appear to disagree, this section wins.',
    '',
    '## The board',
    '',
    `- Base URL: \`${route.baseUrl}\``,
    `- Your key is in the \`${API_KEY_VAR}\` environment variable. Send it as`,
    `  \`Authorization: Bearer $${API_KEY_VAR}\`. **Do not read it out of any file**,`,
    '  and never write it into a comment, a commit or a log line.',
    `- Send \`User-Agent: ${i.userAgent}\` on every request.`,
  ];

  if (models) {
    lines.push(
      '',
      'Tables, by id — use these directly rather than listing the workspace to find them:',
      '',
      `- Issues: \`${models.issues}\``,
      `- Comments: \`${models.comments}\``,
      `- Crew: \`${models.crew}\``,
      ...(epicsModelId ? [`- Epics: \`${epicsModelId}\``] : []),
      ...(mediaLibraryModelId ? [`- Media Library: \`${mediaLibraryModelId}\` (what a ticket's \`${contract.columns.attachments}\` ids point into)`] : []),
    );
  }

  const workspaceId = route.resolved?.workspaceId;
  if (workspaceId) {
    const base = route.baseUrl.replace(/\/+$/, '');
    lines.push(
      '',
      `- Workspace id: \`${workspaceId}\``,
      '',
      '## Attaching a file to a comment',
      '',
      'A screenshot or mockup goes on a comment\'s `attachments` field, which holds',
      'Media Library record ids, not URLs. Upload the file first, then put the',
      'returned `id` in the comment\'s `attachments` array:',
      '',
      '```sh',
      `curl -s -H "Authorization: Bearer $${API_KEY_VAR}" -H "User-Agent: ${i.userAgent}" \\`,
      `  -X POST "${base}/api/workspaces/${workspaceId}/files" \\`,
      '  -F "file=@shot.png;type=image/png" -F targetMediaLibrary=true',
      '```',
      '',
      'The response is JSON with `id` and `storageKey`. `targetMediaLibrary=true`',
      'means no field type id has to be looked up. If the upload fails, post the HTTP',
      'status and response body in your comment — do not write that uploads are',
      'impossible.',
    );
    if (mediaLibraryModelId) {
      lines.push(
        '',
        '## Opening a ticket\'s attachments',
        '',
        `A ticket\'s or a comment\'s \`${contract.columns.attachments}\` value is a list of Media Library`,
        '**record ids** — not file ids and not URLs. `files/<id>`, `files/<id>/download` and',
        '`media-library/<id>/...` do not exist for such an id and return 404. For each id,',
        'read the record, then fetch the file by its storage key:',
        '',
        '```sh',
        `curl -s -H "Authorization: Bearer $${API_KEY_VAR}" -H "User-Agent: ${i.userAgent}" \\`,
        `  "${base}/api/data-models/${mediaLibraryModelId}/records/<attachment id>"`,
        '# → JSON with `storage_key` ("<uuid>/<filename>") and `mime_type`',
        `curl -s -o <scratch dir>/<filename> -H "Authorization: Bearer $${API_KEY_VAR}" -H "User-Agent: ${i.userAgent}" \\`,
        `  "${base}/api/workspaces/${workspaceId}/files/<storage_key>"`,
        '```',
        '',
        'The MCP forms are `records_controller_find_one` (`dataModelId` = the Media Library',
        'id above) and `files_controller_download` (`uuid` and `filename` = the two halves',
        'of the storage key). Save the file outside the repository and open it; where it',
        'disagrees with the description, the picture is the reproduction.',
      );
    }
  }

  if (i.shipName) {
    lines.push(
      '',
      '## Ships',
      '',
      `This run is on the ship **${i.shipName}**. When a comment names a ship — this one or`,
      'another (the digest prints other ships by name) — write its name, never a Ships row id.',
    );
  }

  const seatIds = Object.entries(route.resolved?.seats ?? {}).filter(([, id]) => !!id);
  if (seatIds.length > 0) {
    lines.push(
      '',
      '## Seats on this ship',
      '',
      'The Crew row id of each role\'s seat on this ship, to write verbatim where a hand-off',
      'assigns the next lane (a ticket whose digest `mode` is `hybrid`):',
      '',
      ...seatIds.map(([role, id]) => `- ${role}: \`${id}\``),
    );
  }

  lines.push(
    '',
    '## What the columns are called here',
    '',
    'Every workspace names these itself. Use these names, not the ones you would',
    'guess, and not the ones another project used.',
    '',
    '| meaning | column |',
    '| --- | --- |',
    `| ticket key | \`${contract.columns.key}\` |`,
    `| status | \`${contract.columns.status}\` |`,
    `| assignee | \`${contract.columns.assignee}\` |`,
    `| severity | \`${contract.columns.severity}\` |`,
    `| priority | \`${contract.columns.priority}\` |`,
    `| blocked by | \`${contract.columns.blockedBy}\` |`,
    `| needs design | \`${contract.columns.needsDesign}\` |`,
    `| project | \`${contract.columns.slice}\` |`,
    `| repo | \`${contract.columns.repo}\` |`,
    ...(epicsModelId ? [`| epic | \`${contract.columns.epic}\` |`] : []),
    '',
    ...(epicsModelId
      ? [
          'An epic is a body of work a ticket belongs to. Set it when a ticket clearly',
          'fits an existing epic; proposing a new one is a taxonomy decision — leave it',
          'to a person rather than inventing one yourself.',
          '',
          'An epic\'s own status is kept by the crew runner, from its tickets: done once',
          'every one of them is closed, in progress while any is being worked. Do not',
          'set it yourself.',
          '',
        ]
      : []),
    'Statuses that matter to you:',
    '',
    `- Work you may pick up: \`${contract.statuses.approved}\``,
    `- While you are working it: \`${contract.statuses.building}\``,
    `- When you hand it on to be checked: \`${contract.statuses.handoff}\``,
    `- Being checked: \`${contract.statuses.verifying}\``,
    `- Waiting on a person to answer something: \`${contract.statuses.needsHuman}\``,
    `- Parked on an unresolved dependency, set by the crew and not by you: \`${contract.statuses.parked}\``,
    '',
    `\`${contract.statuses.verified}\` and the closed statuses are **never yours to set**.`,
  );

  const areaId = route.resolved?.areaId;
  if (areaId || repos.some((r) => r.id)) {
    lines.push(
      '',
      '## Filing a new ticket',
      '',
      'Something broken that is out of scope for the ticket you are working is not',
      'yours to fix inline — file it as its own new ticket instead, and keep working',
      'the one you were on. A ticket filed without its project and repo sits unrouted',
      'until a person notices and fixes it by hand, so always set:',
      '',
      ...(areaId ? [`- \`${contract.columns.slice}\`: \`${areaId}\` (this route's project, for every ticket you file)`] : []),
      ...(only?.id ? [`- \`${contract.columns.repo}\`: \`${only.id}\` (this repository)`] : repos.filter((r) => r.id).map(
        (r) => `- \`${contract.columns.repo}\`: \`${r.id}\` — when the new ticket belongs to ${r.name}`,
      )),
      ...authorshipBullets(i.authorship, contract),
      '',
      ...(i.sourceTicket
        ? [
            `Name [[${i.sourceTicket}]] — the ticket you were working when you noticed this — in the new`,
            'ticket\'s description, written exactly like that, as a wiki-link on its tag. Only put it in the new ticket\'s `blockedBy` if your own ticket',
            'genuinely cannot proceed without the new one being fixed first; merely having noticed it',
            'nearby is not a dependency.',
            '',
          ]
        : []),
    );
  }

  if (only && i.sandbox) {
    lines.push(...sandboxCheckoutSection(i.sandbox.workDir, '## Your checkout'), ...sandboxCodeToolsSection(only.config.hooks.intel));
  } else if (only) {
    lines.push(...repoSection(only, key, '## Your worktree'));
  } else {
    lines.push(
      '',
      '## The repositories this board covers',
      '',
      'This board spans several repositories, and they do not share a branch name,',
      'a worktree location or a test command. **The `repo` column of your queue',
      'says which one your ticket belongs to** — read the section for THAT one and',
      'ignore the others. A ticket whose repo is not listed here has no checkout on',
      'this machine and is not yours to work.',
    );
    if (i.sandbox) lines.push(...sandboxCheckoutSection(i.sandbox.workDir, '### Your checkout'));
    for (const r of repos) {
      lines.push(...(i.sandbox ? ['', `### ${r.name}`, ...sandboxCodeToolsSection(r.config.hooks.intel)] : repoSection(r, key, `### ${r.name} — \`${r.dir}\``)));
      lines.push('', `Hooks for ${r.name} — the only commands you should run here:`, '', hookTable(r.config));
      lines.push(...mapSection(r, `#### Repository map — ${r.name}`));
    }
  }

  if (i.repoDir) {
    lines.push('', `This ticket's work happens in \`${i.repoDir}\`.`);
  }

  // Rendered per repository above when there is more than one: a single hooks
  // table for a board spanning three repos would name one repo's test command
  // as though it ran everywhere.
  if (only) {
    lines.push('', '## Hooks — the only commands you should run', '', hookTable(only.config));
    lines.push(...mapSection(only, '## Repository map'));
  }

  return lines.join('\n');
}
