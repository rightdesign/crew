import type { AttentionAbout, ShipAttentionItem } from './ship-attention.ts';
import { displayKey } from './tracker.ts';
import { stripCommandHint, remedyHint, type Blocks, type Remedy } from './remedy.ts';
import { hookCommand, hookBlocks, normalizeItem, splitUnsafeBase, DOCKER_DAEMON_KEY, DOCKER_REMEDY } from './ship-attention.ts';
import { formatRowDifference, formatRowProblem, type RepoRowDifference, type RepoRowProblem } from './repo-row-settings.ts';
import { minVersionGapMessage, type MinVersionGap } from './contract-key-versions.ts';
import type { StyleGuideFailure } from './style-guide.ts';
import { gitOk, isAncestor, resolve } from './git.ts';

/**
 * The structured form of what `crew doctor` finds (CREW-2542), for
 * `crew doctor --json`. Built from the same inputs the text report prints
 * (the same `doctorBaseReport` result, the same `validateEffective` notes,
 * the same hook scan), so the two cannot disagree.
 *
 * - `blocker`: what makes doctor exit non-zero, i.e. stops `--fix` enabling the route.
 * - `attention`: open ship-attention items, `hook_missing` included.
 * - `note`: release-readiness advice; never changes the exit status.
 */
export interface DoctorProblem {
  severity: 'blocker' | 'attention' | 'note';
  /** Stable slug: `repo_missing_checkout`, `base_unsafe`, `release_note`, `hook_missing`, or a ship-attention kind. */
  kind: string;
  route?: string;
  repo?: string;
  /** The condition, unwrapped and untruncated; what to do about it is `remedy` (CREW-4035). */
  message: string;
  /** What would resolve it; the per-kind assignment is in `docs/remedies.md`. */
  remedy: Remedy;
  /** The terminal hint as one string, for a client that predates the structured `remedy`. Remove after one release. */
  remedyText?: string;
  /** What is stopped while the problem stands; absent when nothing is. */
  blocks?: Blocks;
  /** CREW-5018: absent means `ship`; `board` means nothing on this computer has to change. */
  about?: AttentionAbout;
  /** CREW-5018: tags of the affected tickets, where the finding has them. */
  tickets?: string[];
  /** `hook_missing` only: which hook, and the binary it runs. */
  hook?: 'setup' | 'test' | 'build' | 'deploy' | 'intel' | 'map';
  command?: string;
  /** `test_gate_red` only: when the gate last failed, as an ISO time. */
  lastFailedAt?: string;
  /** `repo_row_overridden` only: the setting, and what the app and the file each hold. */
  setting?: string;
  appValue?: string;
  fileValue?: string;
}

export interface DoctorFindings {
  problems: DoctorProblem[];
  /** Checks that raised nothing. */
  passed: number;
}

const HOOK_NAMES = ['setup', 'test', 'build', 'deploy'] as const;

/** A problem as `crew doctor --json` emits it: no command instruction in the message, and `remedyText` filled in. */
export function finishProblem(p: DoctorProblem): DoctorProblem {
  const hint = remedyHint(p.remedy);
  return { ...p, message: stripCommandHint(p.message), ...(hint ? { remedyText: hint } : {}) };
}

/** Findings for one repository: its checkout, release-readiness notes, base branch and hook commands. */
export function repoFindings(o: {
  route: string;
  repo: string;
  dir: string;
  notes: string[];
  /** Cells of the repository's `Repos` row crew refused (CREW-4260). */
  rowProblems?: RepoRowProblem[];
  /** Settings where the repository's file overrides a different value on its `Repos` row (CREW-4264). A notice only. */
  rowDifferences?: RepoRowDifference[];
  /** CREW-4963: keys the contract uses that need a newer `minCrewVersion` than it declares. */
  minVersionGap?: MinVersionGap;
  base: { message: string; failed: boolean; skipRest: boolean; remedy?: Remedy };
  hooks: Partial<Record<(typeof HOOK_NAMES)[number], string | undefined>>;
  onPath: (command: string) => boolean;
  /** Sandbox ship (CREW-3007): hooks run in the image, so these gaps replace the host PATH check. */
  sandboxGaps?: Array<{ hook: string; command: string; message: string; remedy: string }>;
  /** Sandbox ship (CREW-3036): why the image's pnpm store cannot be written, when it cannot. */
  sandboxStoreProblem?: string | null;
  /** A file-form `map` (CREW-2919): what `hooks.map` names and whether it exists in the checkout. */
  mapFile?: { path: string; exists: boolean; lines: number; tokens: number };
  /** The `intel` hook's syntax check, when the repository declares one. */
  intelSyntax?: { status: 'ok' | 'error' | 'unchecked'; message?: string };
  /** A built-in `intel` flavor and the prerequisites it is missing from PATH (CREW-2914), each with its install line. */
  intelFlavor?: { name: string; missing: string[] };
}): DoctorFindings {
  const problems: DoctorProblem[] = [];
  let passed = 0;
  const at = { route: o.route, repo: o.repo };
  const none = (detail?: string): Remedy => ({ action: 'none', ...at, ...(detail ? { detail } : {}) });
  const repoStopped: Blocks = { scope: 'route', ...at };
  for (const n of o.notes) problems.push({ severity: 'note', kind: 'release_note', ...at, message: n, remedy: none() });
  if (o.notes.length === 0) passed++;
  for (const p of o.rowProblems ?? []) problems.push({ severity: 'note', kind: 'repo_row_setting', ...at, message: formatRowProblem(o.repo, p), remedy: none() });
  for (const d of o.rowDifferences ?? []) {
    problems.push({ severity: 'note', kind: 'repo_row_overridden', ...at, message: formatRowDifference(o.repo, d), setting: d.setting, appValue: d.appValue, fileValue: d.fileValue, remedy: none() });
  }
  if (o.minVersionGap) {
    problems.push({ severity: 'attention', kind: 'repo_contract_min_version', ...at, message: `${o.repo}: ${minVersionGapMessage(o.minVersionGap)}`, remedy: none(`add minCrewVersion: "${o.minVersionGap.needed}" to the repository's .crew.yaml`) });
  } else passed++;
  if (o.base.skipRest) {
    problems.push({
      severity: 'blocker', kind: 'repo_missing_checkout', ...at, message: `${o.repo}: ${o.base.message}`,
      remedy: none(`clone ${o.repo} to ${o.dir}, or correct its path in crew.yaml`), blocks: repoStopped,
    });
    return { problems, passed };
  }
  passed++;
  if (o.base.failed) {
    const unsafe = splitUnsafeBase(o.base.message);
    problems.push({ severity: 'blocker', kind: 'base_unsafe', ...at, message: `${o.repo}: ${unsafe.message}`, remedy: o.base.remedy ? { ...o.base.remedy, ...at } : none(unsafe.hint), blocks: repoStopped });
  } else if (o.base.message) passed++;
  for (const g of o.sandboxGaps ?? []) {
    problems.push({ severity: 'attention', kind: 'hook_missing', ...at, hook: g.hook as (typeof HOOK_NAMES)[number], command: g.command, message: g.message, remedy: none(g.remedy), blocks: hookBlocks(g.hook, o.route, o.repo) });
  }
  if (o.sandboxStoreProblem !== undefined) {
    if (o.sandboxStoreProblem === null) passed++;
    else problems.push({
      severity: 'attention', kind: 'sandbox_store_unwritable', ...at,
      message: `${o.route}/${o.repo}: the pnpm store in its sandbox image cannot be written, so every offline \`pnpm install\` in a run fails (${o.sandboxStoreProblem})`,
      remedy: none(`rebuild the image with \`crew sandbox build ${o.repo}\`; the store at /opt/crew/pnpm-store must be owned by the sandbox user`),
      blocks: repoStopped,
    });
  }
  for (const hook of o.sandboxGaps ? [] : HOOK_NAMES) {
    const script = o.hooks[hook];
    const command = script ? hookCommand(script) : null;
    if (!command) continue;
    if (o.onPath(command)) { passed++; continue; }
    problems.push({
      severity: 'attention', kind: 'hook_missing', ...at, hook, command,
      message: `${o.route}/${o.repo}: the ${hook} hook runs \`${command}\`, which is not on the scheduler PATH`,
      remedy: { action: 'locate_tool', ...at, tool: command }, blocks: hookBlocks(hook, o.route, o.repo),
    });
  }
  if (o.mapFile) {
    if (!o.mapFile.exists) {
      problems.push({
        severity: 'attention', kind: 'map_file_missing', ...at, hook: 'map',
        message: `${o.route}/${o.repo}: hooks.map names ${o.mapFile.path}, which is not in the checkout, so briefs carry no repository map`,
        remedy: none(`commit ${o.mapFile.path}, or correct hooks.map in the repository's .crew.yaml`),
      });
    } else passed++;
  }
  if (o.intelSyntax) {
    if (o.intelSyntax.status === 'error') {
      problems.push({
        severity: 'attention', kind: 'intel_hook_syntax', ...at, hook: 'intel',
        message: `${o.route}/${o.repo}: the intel hook fails its syntax check, so no symbol service will start: ${(o.intelSyntax.message ?? '').split('\n')[0]}`,
        remedy: none('fix hooks.intel in the repository\'s .crew.yaml (`crew repos check` prints the full error)'),
      });
    } else passed++;
  }
  if (o.intelFlavor) {
    if (o.intelFlavor.missing.length) {
      problems.push({
        severity: 'attention', kind: 'intel_prerequisite_missing', ...at, hook: 'intel',
        message: `${o.route}/${o.repo}: hooks.intel is \`${o.intelFlavor.name}\`, but ${o.intelFlavor.missing.join(' and ')} is not on the scheduler PATH, so no symbol service will start`,
        remedy: {
          action: 'locate_tool', ...at, tool: o.intelFlavor.missing[0]!.split(' ')[0]!,
          detail: `install it (${o.intelFlavor.missing.join('; ')}) or add its directory to ship.extraPath in crew.yaml`,
        },
      });
    } else passed++;
  }
  return { problems, passed };
}

/** CREW-4263: style guide documents whose last build failed; runs still read any previous one. */
export function styleGuideProblems(route: string, failures: StyleGuideFailure[]): DoctorProblem[] {
  return failures.map((f) => ({
    severity: 'attention', kind: 'style_guide_build_failed', route,
    message: `${route}: the style guide "${f.name}" could not be assembled (${f.at}): ${f.message}. Seats keep reading the previous document, if there is one`,
    remedy: { action: 'none', route, detail: 'check that crew can read the style guide tables; the next run on a repository that follows the guide tries again' },
  }));
}

/**
 * CREW-3275: a Docker daemon that does not answer, on a ship that needs it, is one blocker with the
 * remedy; the sandbox image and relay lines that fail for that reason are its consequences.
 */
export function dockerDaemonFinding(o: { needed: boolean; up: boolean }): DoctorProblem | null {
  if (!o.needed || o.up) return null;
  return {
    severity: 'blocker', kind: 'docker_daemon_down',
    message: 'the Docker daemon does not answer `docker info`; Host Passengers containers, sandbox image builds and anything the relay reaches through them cannot work',
    remedy: { action: 'none', tool: 'docker', detail: DOCKER_REMEDY },
    blocks: { scope: 'ship' },
  };
}

/** CREW-3275: a tunnel whose state file says connected but whose process is gone. */
export function deadTunnelFindings(dead: Array<{ workspaceId: string; pid: number }>, dockerDown: boolean): DoctorProblem[] {
  return dead.map((t) => ({
    severity: 'attention' as const, kind: 'tunnel_dead',
    message: `the relay tunnel for workspace ${t.workspaceId} is recorded as connected but its process ${t.pid} is gone`,
    remedy: {
      action: 'none' as const,
      detail: dockerDown ? `run \`crew passengers\` to reopen it (control returns even while Docker is down); also: ${DOCKER_REMEDY}` : 'run `crew passengers` to reopen it',
    },
  }));
}

/** Open items worth printing on their own: the Docker daemon item is dropped when doctor already prints the Docker finding. */
export function visibleAttention(items: ShipAttentionItem[], dockerFindingPresent: boolean): ShipAttentionItem[] {
  return dockerFindingPresent ? items.filter((i) => i.key !== DOCKER_DAEMON_KEY) : items;
}

/** Open ship-attention items as problems, skipping any a fresh finding already covers (`hook_missing` repeats). */
export function attentionProblems(items: ShipAttentionItem[], already: DoctorProblem[]): DoctorProblem[] {
  const seen = new Set(already.filter((p) => p.kind === 'hook_missing').map((p) => `hook_missing:${p.route}/${p.repo}/${p.hook}`));
  if (already.some((p) => p.kind === 'docker_daemon_down')) seen.add(DOCKER_DAEMON_KEY);
  return items
    .filter((i) => !seen.has(i.key) && i.kind !== 'seat_missing') // seat_missing is its own blocker finding (CREW-3449)
    .map(normalizeItem)
    .map((i) => ({ severity: 'attention' as const, kind: i.kind, message: i.message, remedy: i.remedy, ...(i.blocks ? { blocks: i.blocks } : {}),
      ...(i.about ? { about: i.about } : {}), ...(i.tickets ? { tickets: i.tickets } : {}),
    }));
}

/**
 * CREW-3359: a tracker with no Projects row has nothing a crew can work (a ticket with no
 * project is manual) and no project for `crew repos add` to link a Repos row to.
 */
export const NO_PROJECTS_REMEDY = 'run `crew projects add NAME --prefix PREFIX` (or add a row to the Projects table)';
export function noProjectsFinding(route: string, projectCount: number): DoctorProblem | null {
  if (projectCount > 0) return null;
  return {
    severity: 'attention', kind: 'no_projects', route, about: 'board',
    message: `route ${route}: the tracker has no Projects row, so no ticket can be worked and a new Repos row has no project to belong to`,
    remedy: { action: 'none', route, detail: NO_PROJECTS_REMEDY },
    blocks: { scope: 'route', route },
  };
}

/**
 * CREW-4261 (EPIC-112 Map v1 §8): an automatic project with actionable tickets
 * that every agent seat is restricted away from. A notice, never a failure: it
 * only says no seat is assigned to the project. Silent when there are no agent
 * seats at all (nothing is restricted), when any seat has no restriction, or
 * when any seat lists the project.
 */
export function unworkedProjectFindings(o: {
  route: string;
  projects: Array<{ id: string; name?: string; mode: string }>;
  /** Agent seats on the ships the route can see; `projects` is the seat's restriction, empty for none. */
  seats: Array<{ projects: Set<string> }>;
  tickets: Array<{ project_id?: string | null; status: string; issue_id: string; issue_tag?: string | null }>;
  actionableStatuses: string[];
}): DoctorProblem[] {
  if (o.seats.length === 0 || o.seats.some((s) => s.projects.size === 0)) return [];
  const actionable = new Set(o.actionableStatuses);
  const withWork = new Set(o.tickets.filter((t) => t.project_id && actionable.has(t.status)).map((t) => t.project_id!));
  return o.projects
    .filter((p) => p.mode === 'automatic' && withWork.has(p.id) && !o.seats.some((s) => s.projects.has(p.id)))
    .map((p) => ({
      severity: 'note' as const, kind: 'project_unworked', route: o.route, about: 'board' as const,
      tickets: o.tickets.filter((t) => t.project_id === p.id && actionable.has(t.status)).map(displayKey),
      message: `route ${o.route}: project ${p.name ?? p.id} has open tickets but no seat is assigned to it (every seat is restricted to other projects)`,
      remedy: { action: 'none' as const, route: o.route, detail: `add ${p.name ?? p.id} to a seat's Projects, or clear a seat's Projects to let it work every project` },
    }));
}

/**
 * CREW-5017: the recorded test-gate failure, or null once the repository has moved past it. Only a
 * passing run on this ship removes the record, and that needs something to release, so a failure
 * another ship has since released would otherwise be reported for good. It no longer applies when
 * either:
 * - the head was on the local base and is not any more (it was replaced); or
 * - a release tag created after the last failure contains, and is past, the point where the head
 *   left the base: something was released on top of what failed. A head built on a temporary
 *   release branch is never on the base, so this is the only test for it.
 * Reads local refs only and writes nothing; a gate that is still red records itself again.
 */
export function currentTestGateFailure<T extends { sha: string; lastFailedAt: string; onBase: boolean }>(
  failure: T | null, cwd: string, base: string, tagPattern = 'v*',
): T | null {
  if (!failure) return null;
  if (failure.onBase && resolve(cwd, base) && !isAncestor(cwd, failure.sha, base)) return null;
  const fork = gitOk(cwd, ['merge-base', failure.sha, base]);
  // With the head pruned there is no fork point to compare, and the date alone decides.
  const tags = gitOk(cwd, [
    'for-each-ref', ...(fork ? ['--contains', fork] : []),
    '--format=%(creatordate:unix) %(objectname) %(*objectname)', `refs/tags/${tagPattern}`,
  ]);
  const failedAt = Math.floor(Date.parse(failure.lastFailedAt) / 1000);
  const released = (tags ?? '').split('\n').some((line) => {
    const [created, object, peeled] = line.trim().split(' ');
    return Number(created) > failedAt && (peeled || object) !== fork;
  });
  return released ? null : failure;
}

/**
 * CREW-4903: the release test gate is red for a repository on this ship, read from the failure count
 * the release phase keeps (`noteTestGateFailed`). An attention item, so the gate-red alert on the
 * board and `crew doctor` agree. Only the test gate keeps such a record; a red build gate is not shown.
 */
export function testGateRedFinding(route: string, repo: string, failure: { sha: string; count: number; lastFailedAt?: string } | null): DoctorProblem | null {
  if (!failure) return null;
  const times = failure.count === 1 ? 'once' : `${failure.count} cycles running`;
  return {
    severity: 'attention', kind: 'test_gate_red', route, repo,
    ...(failure.lastFailedAt ? { lastFailedAt: failure.lastFailedAt } : {}),
    message: `${route}/${repo}: the release test gate failed ${times} on ${failure.sha.slice(0, 8)}, so verified tickets are merged locally but not shipped`,
    remedy: { action: 'none', route, repo, detail: 'fix the failing test on the base branch (the gate re-runs each release cycle and clears itself once it passes)' },
    blocks: { scope: 'route', route, repo },
  };
}
