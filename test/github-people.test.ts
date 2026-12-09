import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findQualifyingPerson, normalizeGithubLogin } from '../src/github-people.ts';
import { DEFAULT_CONTRACT } from '../src/contract.ts';
import { FIELD_ENTRIES } from '../src/tracker-interface.ts';

const cols = { githubLogin: 'github_login', projects: 'projects' };
const person = { id: 'p1', name: 'Pat', user_id: 'u1', github_login: 'PatDev', projects: ['proj'] };

test('the column defaults to github_login and is an optional contract role', () => {
  assert.equal(DEFAULT_CONTRACT.crew.githubLogin, 'github_login');
  const e = FIELD_ENTRIES.find((r) => r.role === 'crew.githubLogin');
  assert.ok(e && e.optional);
  assert.match(e.whatBreaks, /pull request feedback/);
});

test('a workspace without the column: nobody qualifies', () => {
  const rows = [{ id: 'p1', user_id: 'u1', projects: ['proj'] }];
  assert.equal(findQualifyingPerson(rows, cols, 'patdev', 'proj'), null);
  assert.equal(findQualifyingPerson(rows, cols, '', 'proj'), null);
});

test('a row with User, matching username and the ticket project qualifies', () => {
  assert.equal(findQualifyingPerson([person], cols, 'patdev', 'proj')?.id, 'p1');
});

test('removing any one of the three makes it not qualify', () => {
  assert.equal(findQualifyingPerson([{ ...person, user_id: null }], cols, 'patdev', 'proj'), null);
  assert.equal(findQualifyingPerson([{ ...person, github_login: null }], cols, 'patdev', 'proj'), null);
  assert.equal(findQualifyingPerson([{ ...person, projects: ['other'] }], cols, 'patdev', 'proj'), null);
  assert.equal(findQualifyingPerson([{ ...person, projects: [] }], cols, 'patdev', 'proj'), null);
  assert.equal(findQualifyingPerson([{ ...person, projects: undefined }], cols, 'patdev', 'proj'), null);
  assert.equal(findQualifyingPerson([person], cols, 'someone-else', 'proj'), null);
  assert.equal(findQualifyingPerson([person], cols, 'patdev', null), null);
});

test('letter case, a leading @ and spaces do not matter, on either side', () => {
  assert.equal(findQualifyingPerson([person], cols, ' @PATDEV ', 'proj')?.id, 'p1');
  assert.equal(findQualifyingPerson([{ ...person, github_login: '@patdev ' }], cols, 'PatDev', 'proj')?.id, 'p1');
  assert.equal(normalizeGithubLogin(null), '');
});

test('an agent seat row never qualifies', () => {
  assert.equal(findQualifyingPerson([{ ...person, user_id: null, agent_id: 'ag' }], cols, 'patdev', 'proj'), null);
});

test('two rows sharing a username: neither qualifies and the log names both', () => {
  const other = { ...person, id: 'p2', name: 'Pip', github_login: 'patdev' };
  const lines: string[] = [];
  assert.equal(findQualifyingPerson([person, other], cols, 'patdev', 'proj', (l) => lines.push(l)), null);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /Pat p1/);
  assert.match(lines[0]!, /Pip p2/);
});
