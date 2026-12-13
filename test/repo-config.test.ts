import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  parseRepoConfig, loadRepoConfig, findRepoConfig, resolveRepoConfig,
  validateEffective, hookLabel, RepoConfigError, renderBranchName, slugify,
  effectiveBranchTemplate, effectiveWorktreePrefix,
} from '../src/repo-config.ts';

const MIN = 'version: 1\nhooks:\n  test: pnpm test\n  build: pnpm build\n  deploy: ./ship.sh\n';
const dirWith = (name: string, body: string) => {
  const d = mkdtempSync(join(tmpdir(), 'crew-repo-'));
  writeFileSync(join(d, name), body);
  return d;
};

test('a minimal contract parses with documented defaults', () => {
  const c = parseRepoConfig(MIN, '.crew.yaml');
  assert.equal(c.platform, 'any');
  assert.equal(c.release.mode, 'local');
  assert.equal(c.release.changelog, 'CHANGELOG.md');
  assert.deepEqual(c.release.versionFiles, ['package.json']);
});

test('.crew.json is parsed identically to .crew.yaml', () => {
  const y = parseRepoConfig(MIN, '.crew.yaml');
  const j = parseRepoConfig(JSON.stringify({
    version: 1, hooks: { test: 'pnpm test', build: 'pnpm build', deploy: './ship.sh' },
  }), '.crew.json');
  assert.deepEqual({ ...y, file: '' }, { ...j, file: '' });
});

test('an unknown key is an error — a mistyped hook must never silently not run', () => {
  assert.throws(() => parseRepoConfig('version: 1\nhooks:\n  tests: pnpm test\n', 'f'),
    (e: Error) => {
      assert.ok(e instanceof RepoConfigError);
      assert.match(e.message, /unknown hooks key: tests/);
      assert.match(e.message, /allowed: build, bump, ci_status, deploy, handoff, intel, isolate, map, merged, ports, pr, preview, released, setup, test, version/);
      return true;
    });
  assert.throws(() => parseRepoConfig('version: 1\nplatfrom: unix\n', 'f'), /unknown top-level key: platfrom/);
});

test('version is required and must be understood', () => {
  assert.throws(() => parseRepoConfig('hooks: {}\n', 'f'), /version is required/);
  assert.throws(() => parseRepoConfig('version: 99\n', 'f'), /version 99 is not supported/);
});

test('an inconsistent release configuration fails at load, not mid-release', () => {
  assert.throws(() => parseRepoConfig('version: 1\nhooks: {test: t, build: b}\nrelease:\n  mode: ci_auto\n', 'f'),
    /needs release\.ci\.provider/);
  assert.throws(() => parseRepoConfig('version: 1\nhooks: {test: t, build: b}\n', 'f'),
    /"local" needs a hooks\.deploy/);
});

test('an empty or non-string hook is rejected', () => {
  assert.throws(() => parseRepoConfig('version: 1\nhooks:\n  test: ""\n', 'f'), /hooks\.test is empty/);
  assert.throws(() => parseRepoConfig('version: 1\nhooks:\n  test: 42\n', 'f'), /hooks\.test must be a string/);
});

test('the file is found by any of its accepted names', () => {
  for (const n of ['.crew.yaml', '.crew.yml', '.crew.json']) {
    const body = n.endsWith('.json') ? JSON.stringify({ version: 1, hooks: { test: 't', build: 'b', deploy: 'd' } }) : MIN;
    const d = dirWith(n, body);
    assert.ok(findRepoConfig(d)?.endsWith(n));
    assert.equal(loadRepoConfig(d)?.version, 1);
  }
});

test('a repo with no contract is not an error', () => {
  const d = mkdtempSync(join(tmpdir(), 'crew-repo-'));
  assert.equal(findRepoConfig(d), null);
  assert.equal(loadRepoConfig(d), null);
});

test('a repo with no contract is driven entirely by the ship, except platform: that has no ship fallback', () => {
  const eff = resolveRepoConfig(null, {
    hooks: { test: 'make test', build: 'make', deploy: 'make ship' },
  }, '/tmp/x');
  assert.equal(eff.hooks.test, 'make test');
  assert.equal(eff.provenance['hooks.test'], 'ship');
  assert.equal(eff.platform, 'any');
  assert.equal(eff.provenance['platform'], 'default');
  assert.deepEqual(validateEffective(eff), []);
  assert.match(eff.file, /no \.crew\.yaml — configured by this ship/);
});

test('the repo wins per field; platform is repo-only, so there is nothing for it to shadow', () => {
  const repo = parseRepoConfig('version: 1\nplatform: macos\nhooks:\n  test: repo-test\n  build: b\n  deploy: d\n', '.crew.yaml');
  const eff = resolveRepoConfig(repo, {
    hooks: { test: 'ship-test', setup: 'ship-setup' },
  }, '/tmp/x');
  assert.equal(eff.hooks.test, 'repo-test');       // repo wins
  assert.equal(eff.provenance['hooks.test'], 'repo');
  assert.equal(eff.hooks.setup, 'ship-setup');     // ship fills a gap
  assert.equal(eff.provenance['hooks.setup'], 'ship');
  assert.equal(eff.platform, 'macos');
  assert.equal(eff.provenance['platform'], 'repo');
  assert.ok(eff.shadowed.includes('hooks.test'));
  assert.ok(!eff.shadowed.includes('platform'));
  assert.ok(!eff.shadowed.includes('hooks.setup'));
});

test('merged config is validated too — ship settings do not escape the rules', () => {
  const eff = resolveRepoConfig(null, { hooks: { test: 't', build: 'b' } }, '/tmp/x');
  assert.deepEqual(validateEffective(eff), ['release.mode "local" needs a deploy hook']);
  const ci = resolveRepoConfig(null, { hooks: { test: 't', build: 'b' }, release: { mode: 'ci_auto' } as any }, '/tmp/x');
  assert.ok(validateEffective(ci).some((p) => /needs a CI provider/.test(p)));
});

const deployNeverRuns = (mode: string) =>
  `release.mode "${mode}" never runs a deploy hook, so the configured one will not run — remove it, or use "local" if the crew should deploy`;

test('a deploy hook under a ship-supplied integrate or external mode is reported, as the file parser refuses it', () => {
  const repo = parseRepoConfig('version: 1\nhooks: { test: t, build: b, deploy: d, merged: m }\n', 'f');
  for (const mode of ['integrate', 'external'] as const) {
    const eff = resolveRepoConfig(repo, { release: { mode } as any }, '/tmp/x');
    assert.equal(eff.provenance['release.mode'], 'ship');
    assert.deepEqual(validateEffective(eff), [deployNeverRuns(mode)]);
  }
});

test('a ship deploy hook under a file that states integrate or external is reported too', () => {
  for (const mode of ['integrate', 'external']) {
    const repo = parseRepoConfig(`version: 1\nhooks: { test: t, build: b, merged: m }\nrelease: { mode: ${mode} }\n`, 'f');
    const eff = resolveRepoConfig(repo, { hooks: { deploy: 'd' } }, '/tmp/x');
    assert.deepEqual(validateEffective(eff), [deployNeverRuns(mode)]);
  }
});

test('external needs no CI provider — it never touches CI at all, unlike ci_manual/ci_auto', () => {
  const c = parseRepoConfig('version: 1\nhooks:\n  test: t\n  build: b\n  merged: m\nrelease:\n  mode: external\n', 'f');
  const eff = resolveRepoConfig(c, undefined, '/tmp/x');
  assert.deepEqual(validateEffective(eff), []);
});

test('hookLabel prefers the readable name over eight lines of shell', () => {
  const c = parseRepoConfig('version: 1\nhooks:\n  test: |\n    a\n    b\n  build: b\n  deploy: d\nlabels:\n  test: the suite\n', 'f');
  assert.equal(hookLabel(c, 'test'), 'the suite');
  assert.equal(hookLabel(c, 'build'), 'b');
});

const CI = `version: 1
hooks:
  test: t
  build: b
  released: curl -sf https://x/health | jq -r .commit
release:
  mode: ci_auto
  ci: { provider: github, ref: .github/workflows/release.yml }
`;

test('a CI release mode requires a released hook — the crew must be able to observe', () => {
  const noHook = CI.replace('  released: curl -sf https://x/health | jq -r .commit\n', '');
  assert.throws(() => parseRepoConfig(noHook, 'f'), (e: Error) => {
    assert.match(e.message, /release\.mode "ci_auto" needs a hooks\.released/);
    assert.match(e.message, /cannot observe a release it did not perform/);
    return true;
  });
});

test('a CI release parses, with verify defaults', () => {
  const c = parseRepoConfig(CI, 'f');
  assert.equal(c.release.mode, 'ci_auto');
  assert.equal(c.release.ci.provider, 'github');
  assert.equal(c.release.verify.match, 'commit');
  assert.equal(c.release.verify.timeoutSeconds, 600);
  assert.equal(c.release.verify.intervalSeconds, 15);
  assert.equal(c.hooks.released, 'curl -sf https://x/health | jq -r .commit');
});

test('verify settings are validated, not merely read', () => {
  assert.throws(() => parseRepoConfig(CI + '  verify: { match: sha }\n', 'f'), /match must be commit\|version/);
  assert.throws(() => parseRepoConfig(CI + '  verify: { timeoutSeconds: 0 }\n', 'f'), /must be a positive number/);
  assert.throws(() => parseRepoConfig(CI + '  verify: { timeoutSeconds: -5 }\n', 'f'), /must be a positive number/);
  // an interval longer than the timeout would never be asked twice
  assert.throws(() => parseRepoConfig(CI + '  verify: { timeoutSeconds: 10, intervalSeconds: 60 }\n', 'f'),
    /exceeds timeoutSeconds/);
});

test('an unknown verify key is caught like any other', () => {
  assert.throws(() => parseRepoConfig(CI + '  verify: { retries: 3 }\n', 'f'), /unknown release\.verify key: retries/);
});

test('a ship-configured CI repo does not escape the released-hook rule', () => {
  const eff = resolveRepoConfig(null, {
    hooks: { test: 't', build: 'b' },
    release: { mode: 'ci_manual', ci: { provider: 'buildkite' } } as any,
  }, '/tmp/x');
  assert.ok(validateEffective(eff).some((p) => /needs a released hook/.test(p)));
});

test('verify settings merge per field like everything else', () => {
  const repo = parseRepoConfig(CI + '  verify: { timeoutSeconds: 1200 }\n', 'f');
  const eff = resolveRepoConfig(repo, {
    release: { verify: { match: 'version', intervalSeconds: 30 } } as any,
  }, '/tmp/x');
  assert.equal(eff.release.verify.timeoutSeconds, 1200);            // repo
  assert.equal(eff.provenance['release.verify.timeoutSeconds'], 'repo');
  assert.equal(eff.release.verify.intervalSeconds, 30);             // ship fills the gap
  assert.equal(eff.provenance['release.verify.intervalSeconds'], 'ship');
  assert.equal(eff.release.verify.match, 'version');                // ship fills the gap
});

test('a repo can own its own versioning entirely', () => {
  const c = parseRepoConfig(`version: 1
hooks:
  test: t
  build: b
  deploy: d
  version: git describe --tags --abbrev=0
  bump: |
    cargo set-version --bump "$CREW_BUMP"
    cargo pkgid | cut -d'#' -f2
`, 'f');
  assert.equal(c.hooks.version, 'git describe --tags --abbrev=0');
  assert.match(c.hooks.bump!, /CREW_BUMP/);
});

test('bump and versionFiles together is an error, not a merge', () => {
  assert.throws(() => parseRepoConfig(`version: 1
hooks: { test: t, build: b, deploy: d, bump: "x" }
release:
  versionFiles: [package.json]
`, 'f'), (e: Error) => {
    assert.match(e.message, /either hooks\.bump or release\.versionFiles, not both/);
    assert.match(e.message, /how they drift apart/);
    return true;
  });
});

test('a repo with neither still gets the npm-shaped default', () => {
  const c = parseRepoConfig(MIN, 'f');
  assert.equal(c.hooks.bump, undefined);
  assert.deepEqual(c.release.versionFiles, ['package.json']);
});

test('a ship configuring versionFiles under a repo bump hook is reported', () => {
  const repo = parseRepoConfig('version: 1\nhooks: { test: t, build: b, deploy: d, bump: "x" }\n', 'f');
  const eff = resolveRepoConfig(repo, { release: { versionFiles: ['pkg/package.json'] } as any }, '/tmp/x');
  assert.ok(validateEffective(eff).some((p) => /bump hook wins and the ship setting is ignored/.test(p)));
});

test('bump and version are ordinary hooks — mistyping them is caught', () => {
  assert.throws(() => parseRepoConfig('version: 1\nhooks: { bumps: x }\n', 'f'), /unknown hooks key: bumps/);
});

test('a repo can opt out of versioning entirely', () => {
  const c = parseRepoConfig(`version: 1
hooks: { test: t, build: b, deploy: d }
release:
  versioning: none
  changelog: false
`, 'f');
  assert.equal(c.release.versioning, 'none');
  assert.equal(c.release.changelog, null);
});

test('opting out while keeping the machinery is refused, not merged', () => {
  assert.throws(() => parseRepoConfig(
    'version: 1\nhooks: { test: t, build: b, deploy: d, bump: x }\nrelease: { versioning: none }\n', 'f'),
    /versioning is "none" but hooks\.bump is defined/);
  assert.throws(() => parseRepoConfig(
    'version: 1\nhooks: { test: t, build: b, deploy: d }\nrelease: { versioning: none, versionFiles: [a] }\n', 'f'),
    /versioning is "none" but release\.versionFiles is set/);
});

test('versioning is validated', () => {
  assert.throws(() => parseRepoConfig(
    'version: 1\nhooks: { test: t, build: b, deploy: d }\nrelease: { versioning: sometimes }\n', 'f'),
    /versioning must be auto\|none/);
});

test('a repo with no changelog is expressed, not faked', () => {
  const c = parseRepoConfig(MIN, 'f');
  assert.equal(c.release.changelog, 'CHANGELOG.md');   // default
  const none = parseRepoConfig(MIN + 'release: { changelog: false }\n', 'f');
  assert.equal(none.release.changelog, null);
});

test('branch naming is a convention, not a constant', () => {
  const c = parseRepoConfig(MIN + 'branch:\n  name: "feature/{key}-{slug}"\n  remote: upstream\n', 'f');
  assert.equal(c.branch.name, 'feature/{key}-{slug}');
  assert.equal(c.branch.push, 'feature/{key}-{slug}');   // defaults to name
  assert.equal(c.branch.remote, 'upstream');
});

test('the default naming is what the crew has always used', () => {
  const c = parseRepoConfig(MIN, 'f');
  assert.deepEqual(c.branch, { base: 'main', name: 'issue-{number}', push: 'issue-{number}', remote: 'origin' });
});

test('a pushed branch may be named differently from the local one', () => {
  const c = parseRepoConfig(MIN + 'branch:\n  name: "issue-{number}"\n  push: "crew/{key}"\n', 'f');
  assert.equal(c.branch.name, 'issue-{number}');
  assert.equal(c.branch.push, 'crew/{key}');
});

test('a repo with no .crew.yaml of its own takes branch.base from the ship\'s fallback, not the "main" default', () => {
  // The ship-level `branch:` fallback (crew.yaml's `routes[].branch` or a
  // repo's own `repos: <name>: branch:` override) used to be accepted by
  // the YAML parser and then silently discarded — never reaching here, so
  // this always fell through to the "main" default no matter what a ship
  // declared. Regression coverage for that.
  const eff = resolveRepoConfig(null, { branch: { base: 'master' } }, '/tmp/x');
  assert.equal(eff.branch.base, 'master');
  assert.equal(eff.provenance['branch.base'], 'ship');
});

test('a repo\'s own .crew.yaml branch.base still wins over the ship\'s fallback', () => {
  const repo = parseRepoConfig(MIN + 'branch:\n  base: develop\n', 'f');
  const eff = resolveRepoConfig(repo, { branch: { base: 'master' } }, '/tmp/x');
  assert.equal(eff.branch.base, 'develop');
  assert.equal(eff.provenance['branch.base'], 'repo');
});

test('with no branch.base declared anywhere, "main" is still the default', () => {
  const eff = resolveRepoConfig(null, {}, '/tmp/x');
  assert.equal(eff.branch.base, 'main');
  assert.equal(eff.provenance['branch.base'], 'default');
});

test('a template naming no placeholder is refused — every ticket would collide', () => {
  assert.throws(() => parseRepoConfig(MIN + 'branch: { name: "work" }\n', 'f'), (e: Error) => {
    assert.match(e.message, /names no placeholder/);
    assert.match(e.message, /every ticket would get the same branch/);
    return true;
  });
});

test('placeholders render, and titles are slugified safely for a git ref', () => {
  assert.equal(renderBranchName('issue-{number}', { key: 'ISSUE-326' }), 'issue-326');
  assert.equal(renderBranchName('feature/{key}', { key: 'ISSUE-326' }), 'feature/ISSUE-326');
  assert.equal(
    renderBranchName('{role}/{number}-{slug}', { key: 'ISSUE-7', title: 'Fix the "widget" — now!', role: 'dev' }),
    'dev/7-fix-the-widget-now',
  );
  assert.equal(slugify(''), 'work');                       // never an empty ref component
  assert.equal(slugify('---'), 'work');
  assert.ok(!slugify('A'.repeat(200)).includes(' '));
  assert.ok(slugify('A'.repeat(200)).length <= 40);
});

test('{prefix} and {tag} render from a ticket\'s own project tag (ISSUE-969)', () => {
  assert.equal(
    renderBranchName('{prefix}-{number}', { key: 'ISSUE-969', prefix: 'crew' }),
    'crew-969',
  );
  assert.equal(renderBranchName('{tag}', { key: 'ISSUE-969', tag: 'CREW-969' }), 'CREW-969');
  // No tag: {tag} falls back to the plain key, {prefix} renders empty rather
  // than leaving a literal "{prefix}" in the branch name.
  assert.equal(renderBranchName('{tag}', { key: 'ISSUE-969' }), 'ISSUE-969');
  assert.equal(renderBranchName('{prefix}-{number}', { key: 'ISSUE-969' }), '-969');
});

test('effectiveBranchTemplate: a repo/ship template wins outright; otherwise a ticket\'s own prefix decides the default', () => {
  const explicit = resolveRepoConfig(
    parseRepoConfig(MIN + 'branch: { name: "feature/{key}" }\n', 'f'), undefined, '/x/some-repo',
  );
  // Declared, so a ticket's own tag must not change it.
  assert.equal(effectiveBranchTemplate(explicit, 'tabl'), 'feature/{key}');
  assert.equal(effectiveBranchTemplate(explicit, undefined), 'feature/{key}');

  const defaulted = resolveRepoConfig(parseRepoConfig(MIN, 'f'), undefined, '/x/some-repo');
  assert.equal(effectiveBranchTemplate(defaulted, undefined), 'issue-{number}');
  assert.equal(effectiveBranchTemplate(defaulted, 'tabl'), '{prefix}-{number}');
});

test('effectiveWorktreePrefix mirrors effectiveBranchTemplate\'s precedence', () => {
  const explicit = resolveRepoConfig(
    parseRepoConfig(MIN + 'worktrees: { prefix: "paradium-" }\n', 'f'), undefined, '/x/some-repo',
  );
  assert.equal(effectiveWorktreePrefix(explicit, 'tabl'), 'paradium-');

  const defaulted = resolveRepoConfig(parseRepoConfig(MIN, 'f'), undefined, '/x/some-repo');
  assert.equal(effectiveWorktreePrefix(defaulted, 'tabl'), 'tabl-');
  assert.equal(effectiveWorktreePrefix(defaulted, undefined), 'some-repo-issue-');
});

test('opting out of versioning does not require also disabling the default tag', () => {
  const c = parseRepoConfig(
    'version: 1\nhooks: { test: t, build: b, deploy: d }\nrelease: { versioning: none }\n', 'f');
  assert.equal(c.release.versioning, 'none');
  assert.equal(c.release.tag, null);      // the default simply does not apply
});

test('but an EXPLICIT tag alongside versioning: none is a contradiction', () => {
  assert.throws(() => parseRepoConfig(
    'version: 1\nhooks: { test: t, build: b, deploy: d }\nrelease: { versioning: none, tag: "v{version}" }\n', 'f'),
    /there is no version to tag with/);
});

test('a tag template without {version} is refused', () => {
  assert.throws(() => parseRepoConfig(MIN + 'release: { tag: "release" }\n', 'f'),
    /does not include \{version\}/);
});

test('the tag pattern is derived from the template unless stated', () => {
  assert.equal(parseRepoConfig(MIN, 'f').release.tagPattern, 'v*');
  assert.equal(parseRepoConfig(MIN + 'release: { tag: "release-{version}" }\n', 'f').release.tagPattern, 'release-*');
  assert.equal(parseRepoConfig(MIN + 'release: { tagPattern: "rel/*" }\n', 'f').release.tagPattern, 'rel/*');
});

test('worktrees.copy carries gitignored files a fresh worktree cannot have', () => {
  const base = 'version: 1\nrelease:\n  mode: external\n';
  const c = parseRepoConfig(`${base}worktrees:\n  copy:\n    - .env\n    - apps/api/.env\n`, 'f');
  assert.deepEqual(c.worktrees.copy, ['.env', 'apps/api/.env']);
  // Absent is empty, not undefined — every consumer can iterate it.
  assert.deepEqual(parseRepoConfig(base, 'f').worktrees.copy, []);
});

test('worktrees.copy cannot reach outside the repository', () => {
  // It runs on every ticket, unattended. An absolute path or a climb out of
  // the tree would copy something that is not this repo's to copy.
  const base = 'version: 1\nrelease:\n  mode: external\n';
  assert.throws(() => parseRepoConfig(`${base}worktrees:\n  copy: ["/etc/passwd"]\n`, 'f'),
    /must be a path inside the repository/);
  assert.throws(() => parseRepoConfig(`${base}worktrees:\n  copy: ["../../.ssh/id_rsa"]\n`, 'f'),
    /must be a path inside the repository/);
  assert.throws(() => parseRepoConfig(`${base}worktrees:\n  copy: "just a string"\n`, 'f'),
    /must be a list of paths/);
});

test('a ship cannot supply worktrees.copy — it is the repo\'s fact alone', () => {
  const repo = parseRepoConfig('version: 1\nrelease:\n  mode: external\nworktrees:\n  copy: [".env"]\n', 'f');
  const eff = resolveRepoConfig(repo, { hooks: { test: 'x' } }, '/tmp');
  assert.deepEqual(eff.worktrees.copy, ['.env']);
  // ...and with no repo file at all it is empty rather than inherited.
  assert.deepEqual(resolveRepoConfig(null, { hooks: { test: 'x' } }, '/tmp').worktrees.copy, []);
});

test('integrate: merges and versions, with nothing to deploy', () => {
  // ISSUE-345. Before this mode existed the crew's own repo declared
  // `external`, which meant its verified branches were never merged and every
  // Crew ticket had to be closed by hand.
  const c = parseRepoConfig([
    'version: 1',
    'hooks:',
    '  test: node --test',
    '  build: npx tsc --noEmit',
    'release:',
    '  mode: integrate',
    '  versioning: none',
    '  changelog: false',
  ].join('\n'), 'f');
  assert.equal(c.release.mode, 'integrate');

  const eff = resolveRepoConfig(c, undefined, '/tmp');
  // No CI provider and no `released` hook are demanded: there is no pipeline,
  // which is the whole point of the mode.
  assert.deepEqual(validateEffective(eff), []);
});

test('integrate refuses a deploy hook rather than ignoring one', () => {
  // The alternative — silently not running it — would leave an operator
  // believing their deploy hook runs on every release.
  assert.throws(
    () => parseRepoConfig('version: 1\nhooks:\n  deploy: ./ship.sh\nrelease:\n  mode: integrate\n', 'f'),
    /means there is nothing to deploy, but hooks.deploy is defined/,
  );
});

test('the mode list is closed, and names itself in the error', () => {
  assert.throws(
    () => parseRepoConfig('version: 1\nrelease:\n  mode: whenever\n', 'f'),
    /must be one of local\|integrate\|ci_manual\|ci_auto\|external/,
  );
});

// ISSUE-350. `worktreePrefix` lived on the route, which spans several
// repos — so a session working the area's second repo was told to cut its
// worktree under the first repo's name.
test('a repo\'s worktree prefix defaults to its own directory name', () => {
  const c = resolveRepoConfig(null, undefined, '/w/tablation-js');
  assert.equal(c.worktrees.prefix, 'tablation-js-issue-');
  assert.equal(c.provenance['worktrees.prefix'], 'default');
  // A trailing separator must not eat the name.
  assert.equal(resolveRepoConfig(null, undefined, '/w/crew/').worktrees.prefix, 'crew-issue-');
});

test('the ship supplies a worktree prefix, and the repo overrides it', () => {
  const shipOnly = resolveRepoConfig(null, { worktrees: { prefix: 'synthesis-issue-' } }, '/w/crew');
  assert.equal(shipOnly.worktrees.prefix, 'synthesis-issue-');
  assert.equal(shipOnly.provenance['worktrees.prefix'], 'ship');

  const repo = parseRepoConfig(`${MIN}worktrees:\n  prefix: wt-\n`, '.crew.yaml');
  const both = resolveRepoConfig(repo, { worktrees: { prefix: 'synthesis-issue-' } }, '/w/crew');
  assert.equal(both.worktrees.prefix, 'wt-');
  assert.equal(both.provenance['worktrees.prefix'], 'repo');
  // Reported rather than swallowed: a ship setting the repo overrides reads as
  // if it were in use, which is how this went unnoticed on the route.
  assert.ok(both.shadowed.includes('worktrees.prefix'));
});

test('a worktree prefix may not contain a path separator', () => {
  // A worktree is cut beside the checkout; a prefix with a slash puts it
  // somewhere nothing else looks — including `reap`, which kills what it
  // cannot find.
  assert.throws(
    () => parseRepoConfig(`${MIN}worktrees:\n  prefix: wt/issue-\n`, '.crew.yaml'),
    /must not contain a path separator/,
  );
  assert.throws(
    () => parseRepoConfig(`${MIN}worktrees:\n  prefix: ""\n`, '.crew.yaml'),
    /non-empty string/,
  );
});

test('release.ship names the one releasing ship, for local and integrate repos (CREW-1384)', () => {
  assert.equal(parseRepoConfig(MIN, 'f').release.ship, null);
  const c = parseRepoConfig(`${MIN}release:\n  mode: local\n  ship: Brads-Mac-mini\n`, 'f');
  assert.equal(c.release.ship, 'Brads-Mac-mini');
  const i = parseRepoConfig('version: 1\nhooks:\n  test: t\nrelease:\n  mode: integrate\n  ship: Mini\n', 'f');
  assert.equal(i.release.ship, 'Mini');
});

test('release.ship is refused on a CI-mode repo and when empty (CREW-1384)', () => {
  const ci = 'version: 1\nhooks:\n  released: r\nrelease:\n  mode: ci_auto\n  ci: { provider: github }\n  ship: Mini\n';
  assert.throws(() => parseRepoConfig(ci, 'f'), /release\.ship only applies to release\.mode "local" or "integrate"/);
  assert.throws(() => parseRepoConfig(`${MIN}release:\n  ship: ""\n`, 'f'), /release\.ship is empty/);
});

test('resolveRepoConfig carries release.ship from the repo only (CREW-1384)', () => {
  const repo = parseRepoConfig(`${MIN}release:\n  ship: Mini\n`, 'f');
  assert.equal(resolveRepoConfig(repo, undefined, '/x').release.ship, 'Mini');
  assert.equal(resolveRepoConfig(null, undefined, '/x').release.ship, null);
});

// CREW-1807
test('branch.name accepts {issue}; branch.lowercase must be a boolean', () => {
  const MINI = 'version: 1\nhooks:\n  test: t\n  build: b\n  deploy: d\n';
  assert.equal(parseRepoConfig(`${MINI}branch:\n  name: "{issue}"\n  lowercase: true\n`, 'f').branch.lowercase, true);
  assert.throws(() => parseRepoConfig(`${MINI}branch:\n  name: "{issue}"\n  lowercase: yes please\n`, 'f'), /lowercase must be true or false/);
  assert.throws(() => parseRepoConfig(`${MINI}branch:\n  name: "{dir}"\n`, 'f'), /names no placeholder/);
});

// CREW-2850
test('hooks.preview loads and is not rejected as an unknown key', () => {
  const c = parseRepoConfig('version: 1\nhooks:\n  deploy: ./ship.sh\n  preview: |\n    ./serve.sh\n    echo http://localhost:1\n', 'f');
  assert.match(c.hooks.preview!, /serve\.sh/);
});

test('periscope.inspector defaults to absent (proxy) and accepts proxy or repo only', () => {
  const base = MIN;
  assert.equal(parseRepoConfig(base, 'f').periscope, undefined);
  assert.deepEqual(parseRepoConfig(`${base}periscope:\n  inspector: repo\n`, 'f').periscope, { inspector: 'repo' });
  assert.deepEqual(parseRepoConfig(`${base}periscope:\n  inspector: proxy\n`, 'f').periscope, { inspector: 'proxy' });
  assert.throws(() => parseRepoConfig(`${base}periscope:\n  inspector: both\n`, 'f'), /periscope\.inspector must be/);
  assert.throws(() => parseRepoConfig(`${base}periscope:\n  other: 1\n`, 'f'), /unknown periscope key/);
});

test('versionFiles naming a non-JSON file is refused at load, naming the file and hooks.bump', () => {
  const d = dirWith('VERSION', '0.1.0\n');
  const yaml = `${MIN}release:\n  versionFiles: [VERSION]\n`;
  writeFileSync(join(d, '.crew.yaml'), yaml);
  assert.throws(() => loadRepoConfig(d), (e: Error) =>
    e instanceof RepoConfigError && /VERSION/.test(e.message) && /hooks\.bump/.test(e.message));
});

test('versionFiles naming JSON with a string version passes; a missing file is left alone', () => {
  const d = dirWith('package.json', '{"version":"1.2.3"}');
  writeFileSync(join(d, '.crew.yaml'), `${MIN}release:\n  versionFiles: [package.json, not-yet.json]\n`);
  assert.deepEqual(loadRepoConfig(d)?.release.versionFiles, ['package.json', 'not-yet.json']);
});

test('versionFiles naming JSON without a string version is refused', () => {
  const d = dirWith('package.json', '{"version":3}');
  writeFileSync(join(d, '.crew.yaml'), `${MIN}release:\n  versionFiles: [package.json]\n`);
  assert.throws(() => loadRepoConfig(d), /no string "version"/);
});

test('a versionFiles entry that exists but cannot be read is a RepoConfigError naming it (CREW-2927)', () => {
  const d = dirWith('keep', 'x');
  mkdirSync(join(d, 'VERSION'));
  writeFileSync(join(d, '.crew.yaml'), `${MIN}release:\n  versionFiles: [VERSION]\n`);
  assert.throws(() => loadRepoConfig(d), (e: Error) =>
    e instanceof RepoConfigError && /VERSION/.test(e.message) && /cannot be read/.test(e.message));
});

test('release.rebuildPrimary is a boolean, off when absent (CREW-3864)', () => {
  assert.equal(parseRepoConfig(MIN, 'f').release.rebuildPrimary, undefined);
  assert.equal(parseRepoConfig(`${MIN}release:\n  rebuildPrimary: true\n`, 'f').release.rebuildPrimary, true);
  assert.throws(() => parseRepoConfig(`${MIN}release:\n  rebuildPrimary: yes please\n`, 'f'), /release\.rebuildPrimary must be true or false/);
  assert.throws(() => parseRepoConfig(`${MIN}release:\n  rebuildPrimary: 1\n`, 'f'), /release\.rebuildPrimary must be true or false/);
});

test('a ship release.tag with no tagPattern derives the pattern from that tag (CREW-4272)', () => {
  const eff = resolveRepoConfig(null, { hooks: { test: 't', build: 'b' }, release: { tag: 'rel-{version}' } as any }, '/tmp/x');
  assert.equal(eff.release.tag, 'rel-{version}');
  assert.equal(eff.release.tagPattern, 'rel-*');
  const stated = resolveRepoConfig(null, { hooks: { test: 't', build: 'b' }, release: { tag: 'rel-{version}', tagPattern: 'x*' } as any }, '/tmp/x');
  assert.equal(stated.release.tagPattern, 'x*');
  assert.equal(resolveRepoConfig(null, { hooks: { test: 't', build: 'b' } }, '/tmp/x').release.tagPattern, 'v*');
});

// CREW-4268: precedence turns on whether the file states a setting, never on
// whether its value happens to differ from the default.
const CI_SHIP = {
  branch: { base: 'trunk', name: 'ship/{number}', push: 'ship-push/{number}', remote: 'upstream' },
  release: {
    mode: 'ci_auto' as const, ci: { provider: 'github' as const },
    verify: { match: 'version' as const, timeoutSeconds: 900, intervalSeconds: 30 },
    versioning: 'none' as const, versionFiles: ['pkg/package.json'], changelog: 'HISTORY.md',
    tag: 'rel-{version}', tagPattern: 'rel-*',
  },
};
const SHIP_SETTINGS: Array<[string, (c: ReturnType<typeof resolveRepoConfig>) => unknown]> = [
  ['branch.base', (c) => c.branch.base],
  ['branch.name', (c) => c.branch.name],
  ['branch.push', (c) => c.branch.push],
  ['branch.remote', (c) => c.branch.remote],
  ['release.mode', (c) => c.release.mode],
  ['release.ci.provider', (c) => c.release.ci.provider],
  ['release.verify.match', (c) => c.release.verify.match],
  ['release.verify.timeoutSeconds', (c) => c.release.verify.timeoutSeconds],
  ['release.verify.intervalSeconds', (c) => c.release.verify.intervalSeconds],
  ['release.versioning', (c) => c.release.versioning],
  ['release.versionFiles', (c) => c.release.versionFiles],
  ['release.changelog', (c) => c.release.changelog],
  ['release.tag', (c) => c.release.tag],
  ['release.tagPattern', (c) => c.release.tagPattern],
];

test('a setting the file states wins over the ship, even when it states the default', () => {
  const repo = parseRepoConfig(MIN + `branch: { base: main, name: "issue-{number}", push: "issue-{number}", remote: origin }
release:
  mode: local
  ci: { provider: none }
  verify: { match: commit, timeoutSeconds: 600, intervalSeconds: 15 }
  versioning: auto
  versionFiles: [package.json]
  changelog: CHANGELOG.md
  tag: "v{version}"
  tagPattern: "v*"
`, 'f');
  const eff = resolveRepoConfig(repo, CI_SHIP, '/tmp/x');
  const expected: unknown[] = ['main', 'issue-{number}', 'issue-{number}', 'origin', 'local', 'none', 'commit', 600, 15,
    'auto', ['package.json'], 'CHANGELOG.md', 'v{version}', 'v*'];
  SHIP_SETTINGS.forEach(([setting, get], i) => {
    assert.deepEqual(get(eff), expected[i], setting);
    assert.equal(eff.provenance[setting], 'repo', setting);
    assert.ok(eff.shadowed.includes(setting), `${setting} is reported as shadowed`);
  });
});

test('a setting the file does not state falls to the ship', () => {
  const eff = resolveRepoConfig(parseRepoConfig(MIN, 'f'), CI_SHIP, '/tmp/x');
  const expected: unknown[] = ['trunk', 'ship/{number}', 'ship-push/{number}', 'upstream', 'ci_auto', 'github', 'version', 900, 30,
    'none', ['pkg/package.json'], 'HISTORY.md', 'rel-{version}', 'rel-*'];
  SHIP_SETTINGS.forEach(([setting, get], i) => {
    assert.deepEqual(get(eff), expected[i], setting);
    assert.equal(eff.provenance[setting], 'ship', setting);
  });
  assert.deepEqual(eff.shadowed.filter((s) => !s.startsWith('hooks.')), []);
});

test('a setting neither states is the default, and is reported as one', () => {
  const eff = resolveRepoConfig(parseRepoConfig(MIN, 'f'), undefined, '/tmp/x');
  const expected: unknown[] = ['main', 'issue-{number}', 'issue-{number}', 'origin', 'local', 'none', 'commit', 600, 15,
    'auto', ['package.json'], 'CHANGELOG.md', 'v{version}', 'v*'];
  SHIP_SETTINGS.forEach(([setting, get], i) => {
    assert.deepEqual(get(eff), expected[i], setting);
    assert.equal(eff.provenance[setting], 'default', setting);
  });
});

test('a file saying "no changelog" or "no tag" is a statement, not a gap', () => {
  for (const off of ['false', 'null']) {
    const repo = parseRepoConfig(MIN + `release: { changelog: ${off}, tag: ${off} }\n`, 'f');
    for (const ship of [undefined, CI_SHIP]) {
      const eff = resolveRepoConfig(repo, ship, '/tmp/x');
      assert.equal(eff.release.changelog, null, `changelog: ${off}`);
      assert.equal(eff.release.tag, null, `tag: ${off}`);
      assert.equal(eff.provenance['release.tag'], 'repo');
    }
  }
});

test('an unstated tagPattern follows a tag the file states, not the ship\'s pattern', () => {
  for (const [tag, pattern] of [['release-{version}', 'release-*'], ['v{version}', 'v*']]) {
    const repo = parseRepoConfig(MIN + `release: { tag: "${tag}" }\n`, 'f');
    const eff = resolveRepoConfig(repo, CI_SHIP, '/tmp/x');
    assert.equal(eff.release.tagPattern, pattern);
    assert.equal(eff.provenance['release.tagPattern'], 'repo');
  }
});

test('an unstated branch.push still follows a branch.name the file states', () => {
  const repo = parseRepoConfig(MIN + 'branch: { name: "feature/{number}" }\n', 'f');
  assert.equal(resolveRepoConfig(repo, undefined, '/tmp/x').branch.push, 'feature/{number}');
  assert.equal(resolveRepoConfig(repo, CI_SHIP, '/tmp/x').branch.push, 'ship-push/{number}');
});

// --- feedback.autoReviewers (CREW-4845) ---------------------------------------

import { parseFeedback as parseFeedbackSetting } from '../src/repo-config.ts';

test('feedback.autoReviewers: a list of non-empty names is kept; anything else is refused naming the key', () => {
  const fail = (m: string) => new Error(m);
  assert.deepEqual(parseFeedbackSetting({ autoReviewers: [' @Copilot[bot] ', 'x'] }, fail), { autoReviewers: ['@Copilot[bot]', 'x'] });
  assert.equal(parseFeedbackSetting({ autoReviewers: [] }, fail), undefined);
  for (const bad of ['copilot', 5, { a: 1 }, [''], ['  '], [3], [null]]) {
    assert.throws(() => parseFeedbackSetting({ autoReviewers: bad }, fail), /feedback\.autoReviewers/, JSON.stringify(bad));
  }
});

test('feedback.autoReviewers is accepted in .crew.yaml and a bad value is refused at load', () => {
  const ok = parseRepoConfig(`${MIN}feedback:\n  autoReviewers: [copilot-pull-request-reviewer]\n`, 'x/.crew.yaml');
  assert.deepEqual(ok.feedback?.autoReviewers, ['copilot-pull-request-reviewer']);
  assert.throws(() => parseRepoConfig(`${MIN}feedback:\n  autoReviewers: copilot\n`, 'x/.crew.yaml'), /feedback\.autoReviewers/);
});
