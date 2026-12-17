import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// CREW-4929: a person reads a ticket by its tag. Text built by interpolating
// `issue_id` shows `ISSUE-nnn` even when the ticket has one; use `displayKey`.
// `issue_id` stays right for lookups and event fields, which are not
// interpolated. Put `issue-id-ok` on a line that really needs the raw key.
test('no source line interpolates issue_id into text without preferring the tag', () => {
  const root = join(import.meta.dirname, '..', 'src');
  const offenders: string[] = [];
  for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'))) {
    readFileSync(join(root, file), 'utf8').split('\n').forEach((line, i) => {
      if (/\$\{[^}]*\.issue_id\b[^}]*\}/.test(line) && !/issue_tag|issue-id-ok/.test(line)) offenders.push(`${file}:${i + 1}`);
    });
  }
  assert.deepEqual(offenders, []);
});
