/**
 * Which Crew person a GitHub username belongs to (CREW-4678, EPIC-118 Map v1
 * §3 and §4). Pure: it reads Crew rows already fetched and makes no GitHub
 * request.
 *
 * A row qualifies for a ticket when it has a User (a person, not an agent
 * seat), a GitHub username equal to the one given, and the ticket's project
 * among its Projects. Usernames compare without regard to letter case, ignoring
 * a leading `@` and surrounding spaces. A row with no Projects qualifies for no
 * ticket. When two rows carry the same username neither qualifies, because the
 * field is meant to be unique but crew must not rely on it.
 */
import { linkIds } from './work-mode.ts';

export interface GithubCrewRow {
  id: string;
  name?: string | null;
  user_id?: string | null;
  projects?: unknown;
  [column: string]: unknown;
}

export interface GithubColumns {
  githubLogin: string;
  projects: string;
}

export function normalizeGithubLogin(v: unknown): string {
  return typeof v === 'string' ? v.trim().replace(/^@/, '').trim().toLowerCase() : '';
}

export function findQualifyingPerson<R extends GithubCrewRow>(
  rows: R[],
  columns: GithubColumns,
  username: string,
  projectId: string | null | undefined,
  log: (line: string) => void = () => {},
): R | null {
  const wanted = normalizeGithubLogin(username);
  if (!wanted || !projectId) return null;
  const matching = rows.filter((r) => normalizeGithubLogin(r[columns.githubLogin]) === wanted);
  if (matching.length === 0) return null;
  if (matching.length > 1) {
    log(`github username "${wanted}" is on ${matching.length} Crew rows (${matching.map((r) => `${r.name ?? r.id} ${r.id}`).join(', ')}); none of them can approve pull request feedback until it is on one`);
    return null;
  }
  const row = matching[0]!;
  if (!row.user_id) return null;
  return linkIds(row[columns.projects]).includes(projectId) ? row : null;
}
