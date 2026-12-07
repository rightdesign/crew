// CREW-4374: a ticket command's argument names a ticket by its display tag or its issue_id.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ambiguousTicketMessage, matchTicketArg, triedSpellings } from '../src/ticket-arg.ts';

const columns = { key: 'issue_id', tag: 'issue_tag' };
const tagged = { id: 'a', issue_id: 'ISSUE-900', issue_tag: 'TABL-12' };
const other = { id: 'b', issue_id: 'ISSUE-12', issue_tag: 'CREW-55' };
const padded = { id: 'c', issue_id: 'ISSUE-036', issue_tag: null };
const match = (arg: string, tickets: Array<{ id: string; issue_id: string; issue_tag: string | null }>) =>
  matchTicketArg(arg, tickets, columns);

test('a prefixed tag matches issue_tag, ignoring case', () => {
  assert.deepEqual(match('TABL-12', [tagged, other]), { ticket: tagged });
  assert.deepEqual(match('tabl-12', [tagged, other]), { ticket: tagged });
});

test('a prefixed tag never falls back to another ticket with the same number', () => {
  assert.deepEqual(match('TABL-12', [other]), { none: true });
});

test('the ISSUE prefix matches issue_id only', () => {
  assert.deepEqual(match('ISSUE-12', [tagged, other]), { ticket: other });
  assert.deepEqual(match('issue-900', [tagged, other]), { ticket: tagged });
  assert.deepEqual(match('ISSUE-55', [tagged, other]), { none: true });
});

test('a bare number matches the tag number or the issue_id number', () => {
  assert.deepEqual(match('12', [tagged]), { ticket: tagged });
  assert.deepEqual(match('900', [tagged, other]), { ticket: tagged });
  assert.deepEqual(match('12', [other]), { ticket: other });
});

test('a bare number matches a zero-padded key, and a padded number an unpadded one', () => {
  assert.deepEqual(match('36', [padded]), { ticket: padded });
  assert.deepEqual(match('036', [padded]), { ticket: padded });
  assert.deepEqual(match('012', [other]), { ticket: other });
});

test('a ticket whose tag and key carry the same number is one match', () => {
  const both = { id: 'd', issue_id: 'ISSUE-7', issue_tag: 'TABL-7' };
  assert.deepEqual(match('7', [both]), { ticket: both });
  assert.deepEqual(match('7', [both, { ...both }]), { ticket: both });
});

test('a bare number naming two tickets is ambiguous, and both are named', () => {
  const r = match('12', [tagged, other]);
  assert.deepEqual(r, { ambiguous: [tagged, other] });
  const said = ambiguousTicketMessage('12', [tagged, other], columns);
  assert.match(said, /TABL-12 \(ISSUE-900\)/);
  assert.match(said, /CREW-55 \(ISSUE-12\)/);
});

test('no match, with the spellings that were tried', () => {
  assert.deepEqual(match('4', [tagged, other, padded]), { none: true });
  assert.equal(triedSpellings('12', columns), '12 (an issue_tag or issue_id ending in -12)');
  assert.equal(triedSpellings('tabl-9', columns), 'tabl-9 (issue_tag tabl-9)');
  assert.equal(triedSpellings('ISSUE-9', columns), 'ISSUE-9 (issue_id ISSUE-9)');
});
