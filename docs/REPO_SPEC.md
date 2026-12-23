# `.crew.yaml` — the repo contract

A repository that a crew works declares, in a file at its root, what a ship
must be able to do to build it and what the commands are. `.crew.yaml` is
preferred; `.crew.json` is accepted and parsed identically.

This file is **the repo describing itself**. It is deliberately not in the
tracker, for three reasons:

1. **A hook is code.** It belongs beside what it builds, under review and in
   version control, changing atomically with the thing it tests. A repo whose
   test command changes in the same commit as its test runner stays correct;
   one whose command lives in a database does not.
2. **Security.** Shell stored in a workspace record and executed on every
   connected ship would make the tracker a remote-code-execution vector:
   anyone who can edit a record could run commands on other people's
   machines. That matters more once templates are installed into workspaces
   nobody here controls.
3. It is the direction the PRD already sets (R14: *briefs name hooks rather
   than commands*).

Where a checkout lives is the ship's `crew.yaml`, not this file. A route's
`dir:` is the single-checkout form: it names one existing git checkout and
nothing else. `reposBasePath` (default `~/Crew`) is the directory *clones* go
under, as `<reposBasePath>/<workspace>/<repo>`; it is never itself a checkout.
A first-run `crew connect` therefore writes `repos: {}` rather than a `dir:`,
and `crew repos clone` / `crew repos add` fill `repos:` in. A leftover `dir:`
that is not a checkout is dropped by the first `repos add`/`clone`, and
`crew repos list --json` reports it as `cloneBase`, not as a repository.

The tracker's `Repos` row holds what the repo **cannot** know: which area it
serves, which other repos must release before it, and whether it is enabled.

## Minimal example

```yaml
version: 1
platform: unix
hooks:
  test: pnpm test
  build: pnpm build
```

## Full example

```yaml
# The version of THIS SPEC the file is written against. Required.
version: 1

# What a ship must be to run the hooks below:
#   any | unix | macos | linux | windows
# "unix" is right for POSIX-shell hooks; name a single host only when the
# repo genuinely requires it (an Xcode build needs macos). A ship that cannot
# satisfy this will not be given work from this repo.
platform: unix

# How this repo names the branches the crew creates. A convention, not a
# constant: `issue-326` suits one org, `feature/ISSUE-326-add-widget`
# another, and a repo with branch protection may require a prefix to be
# pushable at all.
#
# Placeholders: {key} (ISSUE-326), {number} (326), {slug} (the title,
# slugified and safe in a git ref), {role} (dev/design/qa), {prefix} (a
# ticket's own project prefix, lowercased — "tabl", "crew" — empty when the
# ticket carries no Issue Tag), {tag} (that same project's tag, as the
# workspace cases it — "TABL-326"; empty under the same condition as
# {prefix}), {issue} (the tag lowercased — "rav-57" — or the lowercased key
# when the ticket has no tag). Prefer {issue} / {tag} over {prefix}-{number}
# when the tag is what the team talks about: with a Jira-synced workspace
# `issue_tag` can be `RAV-57` while `issue_id` is `ISSUE-204`, and
# {prefix}-{number} would render `issue-204`. An explicit `branch.name` here always wins outright over the
# derived per-ticket default (below) — set it only when this repo's
# convention must not follow a ticket's own tag. `worktrees.prefix` is a
# separate override, for the worktree DIRECTORY rather than the branch —
# see its own entry below; most repos should leave it unset now.
branch:
  base: main                 # what work is cut from and merged back into
  name: "issue-{number}"     # the local working branch
  push: "crew/{key}"         # what it is called on the remote, if different
  remote: origin
  lowercase: false           # true lowercases the whole rendered name and push

# The interpreter the hooks are written for. Defaults to bash on macOS and
# Linux, PowerShell on Windows. The crew never parses a hook — it hands the
# script to this interpreter and reads the exit status — so the language is
# entirely yours.
shell: bash

hooks:
  # Every hook is a script run from the repo root. Exit status decides
  # pass/fail. Use a YAML block scalar for anything multi-step.
  #
  # Required for a repo the crew builds:
  test: |
    ok=0
    pnpm --filter backend test || ok=1
    pnpm --filter frontend test || ok=1
    exit "$ok"
  build: pnpm build

  # Optional. Omit any that do not apply.
  setup: pnpm install --frozen-lockfile   # run once in a fresh worktree
  deploy: ./deploy.sh                     # only when release.mode is `local`
  ports: scripts/dev-ports.sh             # prints KEY=value port assignments

  # Starts this worktree's dev server for a viewer. Runs after `setup` and
  # `ports`, with the `ports` output exported plus CREW_PREVIEW_HOST (default
  # `localhost`, the address to bind), CREW_TICKET and CREW_BRANCH. For a
  # periscope it also gets CREW_PERISCOPE=1 and CREW_POINTED_AT_FILE, the
  # absolute path of `.crew/pointed-at.jsonl`, which a dev-server inspector may
  # append one JSON line to (path, line, at; optional column, component, url) when
  # `periscope.inspector` is `repo`; by default crew's periscope proxy does that
  # itself. The server must outlive the hook (detached); the LAST stdout line is the URL. There is
  # no stop hook — a caller kills what listens on the worktree's ports AND runs
  # from inside the worktree or names its path on the command line.
  preview: |
    nohup pnpm dev --host "${CREW_PREVIEW_HOST:-localhost}" >/dev/null 2>&1 &
    echo "http://${CREW_PREVIEW_HOST:-localhost}:$PORT"

  # Prints this repo's CURRENT version, on one line. Where versions live is
  # entirely a repo's business — package.json, Cargo.toml, pyproject.toml, a
  # VERSION file, or `git describe --tags`.
  version: node -p "require('./package.json').version"

  # Applies a version increment and prints the NEW version, on one line.
  # Receives CREW_BUMP=major|minor|patch in its environment.
  #
  # Defining this REPLACES `release.versionFiles` — the repo owns where
  # versions are written and how they are computed, which is the only way a
  # non-npm project can be released at all.
  bump: |
    npm version "$CREW_BUMP" --no-git-tag-version >/dev/null
    node -p "require('./package.json').version"

  # Opens the pull request for the pushed branch and prints its URL.
  # CREW_TICKET is the stable key (the issue_id); CREW_TICKET_TAG is what a person
  # reads (see "What names the ticket in a hook").
  pr: |
    gh pr create --head "$CREW_BRANCH" --base "$CREW_BASE" \
      --title "$CREW_TITLE" --body "Worked by the crew for $CREW_TICKET_TAG."

  # Did this ticket's work land? Exit 0 for yes, non-zero for no.
  # Receives CREW_TICKET, CREW_TICKET_TAG, CREW_BRANCH and CREW_BASE in its environment.
  #
  # Define this wherever closure matters. Without it the crew falls back to
  # searching the base branch for the ticket key, which a squash merge keeps
  # only if whoever merged left the PR title alone — useful, but not something
  # to close a ticket on. One line is usually enough:
  merged: gh pr list --head "$CREW_BRANCH" --state merged --json number | grep -q number

  # Prints, on one line, WHAT IS LIVE RIGHT NOW — a commit sha or a version.
  # This is how the crew learns the outcome of a release it did not perform,
  # so it is REQUIRED for `ci_manual` and `ci_auto`, and merely useful for
  # `local`. A hook rather than a URL because "what is live" is answered very
  # differently per project: an HTTP health endpoint, `npm view <pkg>
  # version`, a registry query, `kubectl get deploy -o jsonpath=...`.
  released: curl -sf https://example.com/api/health-check | jq -r .commit

# Human-readable names for the hooks, used in log lines and in tickets the
# crew files. Defaults to the script itself, which reads badly when it is
# eight lines of shell.
labels:
  test: pnpm test (backend + frontend)
  build: pnpm build

release:
  # Whether the crew touches this repo's version at all:
  #   auto  bump on release — via `bump`, or by rewriting `versionFiles`
  #   none  never write a version. A release is identified by its commit.
  #         Right for a repo that does not version, and for one whose version
  #         a human or another tool controls; `version` is still read, if
  #         defined, so a release can be REPORTED by version without the crew
  #         ever setting one.
  versioning: auto

  # What "release" means here:
  #   local      the crew runs the deploy hook itself
  #   ci_manual  the crew triggers CI and waits for its result
  #   ci_auto    CI releases on its own; the crew pushes, then WATCHES.
  #              It must not also deploy, or the release happens twice.
  #   pipeline   a CI pipeline deploys each release to QA by itself and a
  #              person releases production from it; the crew pushes, follows
  #              the run, and marks tickets released to QA, then deployed when
  #              production reports their commit. See `release.mode: pipeline`.
  mode: local

  # Where CI lives, when mode is not `local`.
  ci:
    provider: github        # github | buildkite | other | none
    ref: .github/workflows/release.yml

  # How the crew waits for, and recognises, a release it did not perform.
  verify:
    # What `hooks.released` prints, so the crew knows what to compare it
    # against: `commit` (a sha, matched by prefix) or `version` (exact).
    match: commit
    # How long to keep asking before calling the release unconfirmed, and how
    # often. An unconfirmed release is NOT a failed one — the deploy may
    # simply be slower than the window — so it is reported, not treated as an
    # error to roll back.
    timeoutSeconds: 600
    intervalSeconds: 15

  # Every file the version is written into. The first is also read from.
  versionFiles: [package.json]
  # `false` for a repo that keeps no changelog — not every project does.
  changelog: CHANGELOG.md
```

## Field reference

| field | required | default | meaning |
| --- | --- | --- | --- |
| `version` | yes | — | Spec version this file targets. Currently `1`. |
| `minCrewVersion` | no | — | The oldest crew (`x.y.z`) that understands everything in this file. Set it only when the file uses something a newer crew added; never required. An older crew reads it first — see "A contract written for a newer crew". |
| `platform` | no | `any` | `any` / `unix` / `macos` / `linux` / `windows` |
| `branch.base` | no | `main` | The integration branch — `master`, `develop`, a release train. Never assumed. |
| `branch.name` | no | `issue-{number}`, or `{prefix}-{number}` for a ticket carrying a project tag | Local working branch. Must name at least one placeholder. Set explicitly here only to override the per-ticket default — an explicit value always wins over a ticket's own tag. With `{slug}`, put `{number}`, `{key}`, `{tag}` or `{issue}` and a separator before it (`issue-{number}-{slug}`): the branch is then still found after the ticket is retitled. In any other order only the exact name is found. |
| `branch.push` | no | `branch.name` | Name on the remote — useful to namespace crew branches in a PR list. |
| `branch.remote` | no | `origin` | Where a review branch is pushed. |
| `branch.lowercase` | no | `false` | Lowercases the whole rendered `branch.name` and `branch.push` after substitution — `feature/{tag}-{slug}` becomes `feature/rav-57-add-widget` instead of `feature/RAV-57-add-widget`. Applies everywhere a branch name is rendered or looked up. A route's `branch:` block may set it per repo as a fallback. `{issue}` (the lowercased tag) is valid in `branch.name`/`branch.push` as well as `worktrees.name`. |
| `shell` | no | per platform | Interpreter for the hooks. |
| `hooks.test` | for building | — | Test suite. Non-zero blocks a release. |
| `hooks.build` | for building | — | Build. |
| `hooks.test` / `hooks.build` exit code 86 | no | — | Reserved: *failed, and a rerun on the same tree will fail the same way*. Return it from a failure of a static check (compilation, type checking, lint), **never** for a test run, which may be flaky. A release gate that fails is otherwise rerun once before any branch is blamed; on exit 86 the crew skips that rerun, logs one line, and goes straight to isolating the culprit branch, hand-back and alert. A pass on the rerun of any other non-zero exit is still recorded as a flake. The code means nothing on the rerun or in per-branch isolation runs (it is just a failure), and other hooks ignore it. No config key: a repo opts in by returning it. |
| `hooks.setup` | no | — | Run once in a fresh worktree, before anything else. |
| `hooks.deploy` | when `mode: local` | — | Ship it. |
| `hooks.ports` | no | — | Prints `KEY=value` lines assigning ports, so parallel worktrees do not collide. |
| `hooks.isolate` | no | — | Prints `KEY=value` lines pointing this worktree at state of its own — typically its own database. Receives `CREW_TICKET`, `CREW_BRANCH`. Without it, a session that changes a schema has nowhere to run migrations except the operator's own data. |
| `hooks.ci_status` | no | — | Is CI green for the pushed branch? Exit 0 = yes. Receives `CREW_TICKET`, `CREW_BRANCH`. The dev lane runs it after pushing and before setting the hand-off status; a failure means fix and push again, and a run still pending is stated in the progress comment. Written by the `github-actions-ci-status` recipe of `crew repos hooks --suggest`. |
| `hooks.handoff` | no | — | Leaves the operator able to open what was built, and prints how. Receives `CREW_TICKET`, `CREW_BRANCH` and whatever `isolate` printed. Its output goes into the session's progress comment. |
| `hooks.preview` | no | — | Starts this worktree's dev server for a viewer and prints its URL. Runs from the worktree after `setup` and `ports`. Receives the `ports` output exported in its environment, plus `CREW_PREVIEW_HOST` (default `localhost`; the address to bind), `CREW_TICKET` and `CREW_BRANCH`; a periscope's also receives `CREW_PERISCOPE=1` and `CREW_POINTED_AT_FILE` (the absolute path of the worktree's `.crew/pointed-at.jsonl`, which an inspector may append JSON lines to; see the Periscope page). It must start the server so it outlives the hook (detached), and its **last stdout line is the URL**. There is no stop hook: a caller stops the server by killing what listens on the worktree's ports, but only a process whose working directory is inside the worktree or whose command line names the worktree path. A server that does neither (a published container port, a daemon that changes directory to `/`) is left running. `crew repos check` syntax-checks it; `crew repos hooks` never proposes one. |
| `periscope.inspector` | no | `proxy` | Who delivers the periscope's point-at-it overlay and writes its drop file (`.crew/pointed-at.jsonl`). `proxy`: crew fronts the `preview` URL with its own proxy, injects the overlay into HTML and appends to the drop file; the repository only adds a `data-source="<path>:<line>"` attribute to the elements it renders (a compile-time transform), and its dev server serves no script or route for this. `repo`: the dev server serves its own overlay and route (using `CREW_PERISCOPE` and `CREW_POINTED_AT_FILE`), and the proxy passes everything through untouched. See the Periscope page. |
| `hooks.intel` | no | — | Starts this worktree's symbol service and prints its URL. Runs from the worktree after `setup`, with the `ports` output, `CREW_TICKET` and `CREW_BRANCH` exported. It must start a service that answers MCP over HTTP, bound to the loopback interface, detached so it outlives the hook; its **last stdout line is the URL**. There is no stop hook: the service dies with the worktree. The service should offer at least: find symbols by name, references to a symbol, a symbol's definition, and a file's symbol outline. Crew stays language-agnostic: the repository picks an existing bridge over its own language server. `crew periscope up` runs it after `preview` and waits up to `ship.intelStartupSeconds` for an MCP `initialize` to be answered; a hook that fails or never answers is reported and the periscope comes up without the service. `crew repos check` and `crew doctor` syntax-check it; `crew repos hooks` never proposes one. **Flavors:** the value may instead be a bare flavor name, and crew starts the service itself. `serena`: crew drives Serena (`serena-agent`, installed on the ship with `uv tool install -p 3.13 serena-agent`; `uv` and `serena` must be on the scheduler PATH, which `crew doctor` checks). It starts one `serena start-mcp-server` per worktree on a port from the intel band (10000 + ticket number), read-only, in the `ide` context so the harness keeps its own file and shell tools, and detects the project's languages itself (with no committed `.serena/project.yml`, crew has `serena project create` write one into its state folder, enabling the language with the most source files; commit the file to enable more); crew bundles no language server. State lives under `<stateDir>/intel/<route>/<ticket>/`, never in the worktree, and is deleted by `crew periscope down`. A committed `.serena/project.yml` is copied into that folder (forced `read_only: true`). Crew also indexes the main checkout under `<stateDir>/intel/<route>/main/` in the background whenever main has moved, and a new worktree starts with a copy of that symbol cache, so only the files its branch changed are re-indexed. **Sandbox:** a repository that declares `hooks.intel: serena` and a `sandbox:` section gets `uv`, Python 3.13 and the pinned bridge in the sandbox image's crew layer (under `/opt/crew`), and the repo layer runs the bridge's project indexing once over the `sandbox.warm` tree so the language server it detects is downloaded at build time; indexing answers the bridge's per-language prompts with empty lines, so only the language with the most files in the `sandbox.warm` tree is enabled and downloaded (a committed `.serena/project.yml` enables more). At run time the starter links those servers into the service's home. This only makes the bridge and its servers available in the image; the `code` server that uses them is under Lane runs. A repository without the declaration gets an unchanged crew layer. `typescript-lsp` is Claude-only: crew writes a language-server plugin (`.lsp.json`, copied from the official TypeScript plugin) under `<stateDir>/intel/plugins/typescript-lsp/` and appends `--plugin-dir` for it to every Claude run on the repository, so the harness's own `LSP` tool (definition, references, hover, file symbols, workspace symbol search, implementations, call hierarchy; read-only) serves its TypeScript and JavaScript files. It starts no service and registers no MCP server; Codex and Gemini runs are unchanged and their brief says no symbol service is available, as does a Claude run under the oMLX launcher (which denies `LSP`). The server is the main checkout's `node_modules/.bin/typescript-language-server` when present, else the bare name from PATH; `crew doctor` reports a repository with neither. Any other value is a command, as above; `crew repos check` prints `intel: serena` for a flavor and does not syntax-check it. **Lane runs:** the session cannot add a server after it starts and the worktree is cut during it, so a host lane run on a repository declaring `intel` is launched with a crew-owned stdio server named `code` (Claude `--mcp-config`, Codex `-c mcp_servers.code.*`, Gemini a per-run system settings file). It lists only `code_status` until `crew worktree` has run `setup`, `ports` and this hook and recorded the URL; the symbol tools then appear without a restart. A repository without `intel`, or with `typescript-lsp` (which loads at launch), gets no `code` server. A sandbox run gets the same `code` server with the same two-step behavior, started differently: with no `crew` binary, state directory or `crew worktree` inside a sandbox, the bridge is a bundled JavaScript file the crew layer copies to `/opt/crew/bin/intel-bridge` (built beside `dist/cli.js`) and runs with the image's `node`, and it starts the service itself on the first `tools/list` or `tools/call`: it runs the clone's `ports` hook, exports its output, then starts the `serena` flavor or the repository's `intel` command from the clone, with the service's state under `/sandbox/.crew/intel/`. `code_status` says whether it is starting, attached or failed (with the reason) and retries a failed start; the `Sandbox Setup` skill tells the agent to run `setup` before its first symbol lookup. The service and its language server run inside the sandbox, so nothing is opened in the network policy. The bundle is copied into the image only for a repository that declares `intel` as a command or `serena` (a repository without `intel` builds the image it always had), and the command needs `node` in the image (`serena` brings it; for a command, declare `nodejs` in `sandbox.packages`). `typescript-lsp` needs no bridge: crew writes its plugin directory into the sandbox at create time (`/sandbox/.crew/intel/plugins/typescript-lsp/`, server resolved to the clone's `node_modules/.bin`) and passes it to `--plugin-dir`. **Seeded symbol cache:** for a repository declaring `hooks.intel: serena`, the same helper pass that refreshes the sandbox cache volume's mirrors also keeps `intel/<forge host>/<remote path>/` beside the mirror: Serena's symbol cache (`cache/`) and `indexed-commit` for the mirror's default branch, built by `serena project index` in the repository's own built sandbox image against a temporary checkout. It re-indexes only when the default-branch commit moved, a failure raises the existing sandbox-cache attention item naming the index and runs keep the previous one, and a repository not declaring `serena` (or without a built image yet) gets no `intel/` tree. The in-sandbox bridge (`--seed-cache`) copies that `cache/` into the service's project folder before its first start (copied, never shared: the volume is read-only), so only the files the branch changed are re-indexed. `crew sandbox cache` lists the index with its commit and age beside each mirror; `--prune` drops it with the mirror. |
| `hooks.map` | no | — | Either a **file** or a **command**. A value that is a single relative path ending in `.md` (path characters only: no spaces, quotes, `$`, `|`, `;`, no absolute path, no `..`), such as `docs/REPO_MAP.md`, is read from the checkout and used as the map; the extension is the whole rule, so a committed outline needs no script. `crew repos check` prints `map: file <path> (N lines, about T tokens; ship budget B)` and fails when the file does not exist; `crew doctor` reports a missing file. A missing, unreadable or empty file omits the section like a failed command. Any other value is a command, as follows. Prints a plain-text or Markdown outline of the repository on stdout: the top-level areas, the registries where labels and routes live, the directories that matter and the ones to ignore. Runs from the repository's checkout (the brief is assembled before a ticket's worktree exists). The crew places the output in the brief's Environment section under **Repository map**, after the hooks table, capped at `ship.mapTokenBudget` tokens (default 1000, estimated as characters divided by four): whole lines are dropped from the bottom and a last line says how much was cut. Only stdout is the map (stderr is ignored), and the hook runs once per brief assembly, never cached across assemblies, so a committed outline merged later shows up in the next brief. Because it runs in the checkout, a checkout on a stray branch or with a dirty tree feeds the map. A hook that exits non-zero or prints nothing omits the section, adds one line to the brief asking the session to say so in its progress comment, and never blocks the run. `crew repos check` syntax-checks it. Start from a committed outline (`cat docs/MAP.md`); move to a generated, reference-ranked one once the structure changes often. How the map is produced is the repository's business; the budget is the crew's, so a map cannot crowd out the ticket. |
| `worktrees.copy` | no | `[]` | Gitignored paths to copy from the main checkout into a new worktree, before `setup` runs. Repo-relative; absolute paths and `..` are rejected. A ship cannot supply or override this. |
| `worktrees.name` | no | unset | A template for the whole worktree directory name, cut beside the checkout. Placeholders: `{dir}` (the checkout's directory name), `{issue}` (the ticket's tag, lower-cased — `cmac-1501`), `{number}`, `{key}`, `{slug}`, `{tag}`, `{prefix}`, `{role}`. An unknown placeholder, an unbalanced brace, a path separator, or a template naming no per-ticket placeholder is a config error listing the valid set. **Precedence:** a route's per-repo `worktreeName` (ship `crew.yaml`, `repos.<name>.worktreeName`) → this → an explicit `worktrees.prefix` (or route `worktreePrefix`), `<prefix><number>` → the default `<checkout directory name>-<branch name>` (`crew-macos-cmac-1501`), with each `/` in the branch name written as `-`. A ticket's existing worktree is reused across a template change, found by its rendered name, its branch, or a directory ending in its tag or `issue-<number>`. A directory ending only in the number is reused when no other ticket on the board carries that number. |
| `worktrees.prefix` | no | unset — see below | Overrides the default worktree naming outright: when set, a ticket's worktree is cut beside the checkout at `../<prefix><number>`, e.g. `../tabl-326`, no matter what its branch is called. **Left unset (the default, and now the common case, since every repo but paradium's has dropped it), a ticket's worktree is instead `<checkout directory name>-<branch name>`** — e.g. checkout `synthesis`, branch `tabl-123` → `../synthesis-tabl-123`; checkout `crew`, branch `crew-971` → `../crew-crew-971` (Brad, Pair session, 2026-09-20). A `/` in the branch name is written as `-`, so branch `feature/fix-login-12` → `../crew-feature-fix-login-12`: always one directory beside the checkout. This needs no per-repo or per-ticket configuration: the checkout's own directory name and the ticket's own branch name (`branch.name`'s per-ticket default, above) are the only inputs. No path separator on an explicit `prefix`: a worktree sits beside the checkout, not inside a directory of its own. A route's `worktreePrefix` supplies an explicit prefix for a repo that declares none; declaring it here shadows that, and `crew doctor` says so. |
| `sandbox.image` | no | — | A reference the repository already publishes (`ghcr.io/owner/repo-dev:1`). Used as the repo layer's base in place of crew's own layer, with crew's contract directory (`/opt/crew`) copied in. Mutually exclusive with `sandbox.packages`: a published image already carries its packages, so the rest goes in `sandbox.setup`. |
| `sandbox.packages` | no | `[]` | Distribution (apt) packages baked into the sandbox image, `name` or `name=version`. Anything else in a package string is a config error. |
| `sandbox.warm` | no | `[]` | Repo-relative paths or globs (`*` within one segment) copied from the base branch's committed tree into the repo layer's build context, so a `setup` step can warm a cache from them. See [Sandbox images](#sandbox-images). |
| `sandbox.setup` | no | `[]` | Commands baked at **build** time, in order, one image layer each, as uid 1000 in `/sandbox`. Not `hooks.setup`, which runs per checkout. See [Sandbox images](#sandbox-images). |
| `docs.triagePolicy` | no | — | The triage seat's contract for this project — what its statuses mean, when a ticket may be accepted. Where it and a brief disagree, it wins. |
| `docs.designGuide` | no | — | This project's design brief, read by the design seat before it works a surface out. |
| `docs.styleGuideCopy` | no | — | Where the repository keeps a committed copy of its style guide. Repo-relative; an absolute path or `..` is a config error. Absent means no copy. Crew files a ticket when the copy on the base branch is [behind the guide](GETTING_STARTED.md#a-committed-copy). |
| `hooks.version` | no | reads `versionFiles[0]` | Prints the current version. |
| `hooks.bump` | no | rewrites `versionFiles` | Applies `CREW_BUMP` (`major`/`minor`/`patch`) and prints the new version. Replaces `versionFiles`. |
| `hooks.pr` | `external` + a `reviewing` status: after the branch is pushed | — | Opens the pull request. Receives `CREW_TICKET`, `CREW_TICKET_TAG` ([what each holds](#what-names-the-ticket-in-a-hook)), `CREW_BRANCH` (the pushed name), `CREW_BASE`, `CREW_TITLE`, and `CREW_DRAFT` (`0`, or `1` under `prReview.draft: true`) for a ticket the route's `prReview` covers; what it prints (one line, a URL or number) is stored on the ticket's `pr_ref`, and as a full URL on `pr_url`. A pull request a person opens instead is discovered from the forge and recorded in `pr_url` (see `docs/CONTRACT.md`). Optional — without it the crew pushes and leaves the PR to a person. |
| `hooks.merged` | when a human merges | — | Did this ticket's work land? Exit 0 = yes. The only *definitive* closure signal; without it the crew guesses from commit subjects. Receives `CREW_TICKET`, `CREW_TICKET_TAG`, `CREW_BRANCH`, `CREW_BASE`, and `CREW_PR` when the ticket carries a pull request reference. |
| `hooks.released` | for `ci_*`; optional for `external` | — | Prints what is live now, on one line. The only way the crew can observe a release it did not perform. For `ci_*` this is matched against the crew's own release by prefix; for `external` it confirms each landed ticket by ancestry instead, since a batched external build commonly reports a later commit than any one ticket's own merge. |
| `labels.*` | no | the script | Readable names for log lines and filed tickets. |
| `release.mode` | no | `local` | `local` / `integrate` / `ci_manual` / `ci_auto` / `external` / `pipeline` |
| `release.pipeline.qa` | `pipeline` | — | QA's address: a URL (the one role `app`) or a map of role to URL (`web:`, `worker:`). `/api/ready` and `/api/health-check` are read below each. |
| `release.pipeline.production` | `pipeline` | — | Production's address, same shape. Only `/api/health-check` is read; the crew never releases to it. |
| `release.pipeline.pipeline` | `pipeline` | — | The CI pipeline to read runs from: `org/slug` for Buildkite. |
| `release.pipeline.qaTimeoutSeconds` / `qaIntervalSeconds` | no | `600` / `15` | How long, and how often, QA is asked after a run passed before the release is called failed. |
| `release.pipeline.startTimeoutSeconds` | no | `1800` | How long a pushed release may show no run at all before that is reported. |
| `release.ship` | no | any ship | The one ship (a `Ships` row name) that runs the release phase for this repo — `local` and `integrate` only; refused for `ci_*`/`external`, which keep multi-ship merging behind the board lock and the fast-forward-only push. Every other ship skips the repo and reports `release for <repo> runs on <ship>`. With none named, every ship may release the repo, which is supported: the board lock admits one release at a time, `crew deploy` takes the same lock, and the base-branch push is fast-forward-only, so a ship that lost the race ships nothing. `crew doctor` says so as a NOTE when more than one ship has been seen in the last day, and warns only when the board has no Locks table. Name a ship only when the repo must release from one machine (a signing key, a deploy credential). A lock lost while the deploy hook is already running is not interrupted. `crew status` shows the releaser and the repo's lock row. |
| `release.ci.provider` | when not `local` | `none` | `github` / `buildkite` / `other` / `none`. `github` is queried: while a `ci_*` release waits for `hooks.released`, and again on the later-cycle re-check of a release never confirmed live, the crew asks GitHub for every Actions run on the release commit, matched by commit and ref (the run the tag started and the one the push to the base branch started), using the ship's forge credential for the remote's host (`ship.forges`). A failed run stops the wait for a tag run that failed, raises a `ci_run_failed` ship attention item (key `ci_run_failed:<repo>/<version>`) and files one alert ticket per repository and version carrying the failing job, step, log tail and the batch's tickets; the batch stays `verified` unless `released` matches. A failed run while the version did go live is worded as not blocking the release. The item also carries a structured `ci` object in `crew status --json`'s `ship.attention` and the Ships row's `attention` column: `{ url?, blocking, repo, version }`, where `url` is the failing run's URL (absent, never empty, when the provider gave none) and `blocking` is true while `released` has not reported the version and false once it has, updated on the same item with `since` kept; `message` is unchanged for older clients. Green runs change nothing: `hooks.released` stays the authority for stamping. The item clears when the run is re-run and passes or a later release is confirmed live with its runs green. A credential that is missing, lacks permission, is rate limited or a forge that is unreachable is noted once per release and the release waits as before; `crew doctor` reports whether the crew can read each repository's runs. `buildkite` is read only by `release.mode: pipeline`; in a `ci_*` release it behaves like `other`, as does `none`: never queried. |
| `release.ci.ref` | when not `local` | — | Workflow file or pipeline slug. Same: validated, not yet read. |
| `release.tag` | no | `v{version}` | Template for the annotated tag the release creates (and, in `ci_*`, pushes). `false` for none. |
| `release.tagPattern` | no | `v*` | Glob the crew uses to find the last release tag. Must match what `release.tag` produces. |
| `release.versioning` | no | `auto` | `auto` or `none`. `none` means the crew never writes a version. |
| `release.verify.match` | no | `commit` | `commit` (prefix match against the released HEAD) or `version` (exact match against the version just released — for a `hooks.released` like `npm view <pkg> version`). If a `ci_*` release is not confirmed within `timeoutSeconds`, a later cycle re-checks it and stamps the batch once it is live; no further ticket needs to land. |
| `release.verify.timeoutSeconds` | no | `600` | How long to wait for `released` to match. |
| `release.verify.intervalSeconds` | no | `15` | How often to ask. |
| `release.isolateFailures.maxCandidates` | no | `8` | When the release's combined `test`/`build` fails with several branches merged, how many it will bisect to find the one that broke it, and how many branches a release takes after an unisolated failure. A failing batch over this shrinks to the oldest this many. `0` turns isolation off. See [A failed combined build](#a-failed-combined-build). |
| `release.rebuildPrimary` | no | `false` | `true` or `false`; anything else is refused at config load. After a `local`/`integrate` release fast-forwards the primary checkout, rebuild it with `hooks.build`. Set it only when something runs built output from the primary checkout (the crew repo's `dist/cli.js`); every other repo leaves it off, because the rebuild is minutes of output nothing reads. When on, the rebuild runs after the tickets are stamped and the release lock is released, so neither waits on it, and a failed rebuild is a warning that does not change the release outcome. |
| `release.rightOfWayMinutes` | no | `60` | How long a ticket handed back for a merge conflict keeps right of way over the files it conflicted in. `0` turns it off. See [Right of way after a conflict](#right-of-way-after-a-conflict). |
| `release.parallelGates` | no | `false` | Run the `build` hook at the same time as the `test` hook instead of after it. The version is bumped first (the build bakes it in), then both start together. If either fails nothing is pushed or deployed, the version commit is dropped, and the rerun-once and culprit isolation run for the gate that failed; when both fail the test gate is handled first and the alert names it. Off, the order is test, bump, build. **Load trade-off:** the two hooks share the release checkout and the machine, so on a ship already busy with other seats the saving can be smaller than the build's duration and the tests can run slower. Try it where the ship has headroom. |
| `release.footprintHolds` | no | `false` | Turns on overlap handling for the repository ([parking on a shared file](/CONTRACT)): a trial merge runs at each push, a `fixed` ticket that really conflicts with one further along is kept from QA until that one merges, and its operator is asked to Hold or Continue. A shared file alone holds nothing and `crew footprint` always answers `PROCEED` (with advice when another active ticket touches the same files). Off, nothing is held, advised or asked, and a ticket parked for a file by an older crew is released on the next poll. Needs crew 0.203.0 to declare; the trial merge and question need 0.204.0. A ship on an older crew writes pushes with no trial result, so its tickets are neither held nor asked. |
| `release.versionFiles` | no | `[package.json]` | Files the version is written into, when there is no `bump` hook. The built-in handling is npm-shaped — it rewrites a `"version": "…"` field — so any project that is not npm should define `version` and `bump` instead. A listed file that exists must be a JSON object with a string `version`; a plain-text `VERSION` file is refused at config load, by `crew doctor` and by `crew repos check`, naming the file and `hooks.bump`. A listed file that does not exist yet is left alone. |
| `release.changelog` | no | `CHANGELOG.md` | `false` for a repo that keeps none. |
| `feedback.enabled` | no | `true` | `false` opts the repository out of pull request feedback rounds: no request is made to GitHub for its tickets and no round starts. Applies to `release.mode: external` repositories with a `reviewing` status, hosted on GitHub. |
| `feedback.quietMinutes` | no | `10` | Whole minutes the pull request must go without a new comment, reply, review or reaction before approved feedback on it becomes a round: the ticket is given the approved items as comments and moves from `reviewing` back to in progress. `0` starts a round on the next cycle. |
| `feedback.autoReviewers` | no | `[]` | GitHub account names of automated reviewers (for example GitHub Copilot's pull request reviewer) whose feedback the crew takes up without waiting for a person's approval. Matching ignores letter case, a leading `@` and a trailing `[bot]`. An item written by a listed account has the standing `automated` unless a qualifying person's thumbs-up, thumbs-down or reply settles it first; a thumbs-up from an outside author counts for nothing. With a list, a pull request is read even when nobody qualifies for the ticket's project. Empty or absent: every item needs a qualifying person, as before. Not a list of non-empty strings: refused at load. |
| `sandbox.hosts` | no | `[]` | Extra hosts (`host` or `host:port`) a sandboxed run may reach, for a test that calls a public API. Everything else, package registries included, is denied. Loopback, private and cloud-metadata addresses are refused. Recorded in the run's event stream. |
| `sandbox.toolchains` | no | `[]` | Toolchains whose run-time downloads the policy must allow: `corepack`, `pnpm`, `yarn`, `npm`, `prisma`, `playwright`, `pip`, `cargo`, `go`, `swift`. |

### What names the ticket in a hook

A ticket has a stable key (its `issue_id`) and, in most projects, a tag
people use for it (`issue_tag`). Which one `CREW_TICKET` holds
depends on who runs the hook:

| Hook | `CREW_TICKET` | `CREW_TICKET_TAG` |
| --- | --- | --- |
| `pr`, `merged` | The stable key. Use it for lookups. | The tag, or the key when the ticket has none. Use it in text a person reads. |
| `ports`, `isolate`, `handoff`, `preview` run for a periscope | The tag (the key when the ticket has none). | Not set. |
| `ports`, `intel` run by `crew worktree` | The tag (the key when the ticket has none). | Not set. |

`released` is run for a release, not a ticket, and receives neither.

A ship running an older crew does not set `CREW_TICKET_TAG`. While a
repository is worked by mixed versions, write
`${CREW_TICKET_TAG:-$CREW_TICKET}` to fall back to the key.

### A contract written for a newer crew

An unknown key is normally an error, because a typo in a hook name would otherwise mean a suite that silently never runs. A key that a *newer* crew added looks the same to an older crew, and refusing it would take the repository out of service on every ship that has not upgraded yet. `minCrewVersion` tells the two apart. It is not a client floor on the tracker and does not stop an older crew from reading anything it understands.

| the file | on a crew older than `minCrewVersion` | on a crew that meets it, or with no `minCrewVersion` |
| --- | --- | --- |
| an unknown key under `release`, `release.isolateFailures`, `labels`, `periscope` or `docs` | the key is ignored, every key the crew knows is kept and the repository is served | refused as a typo: `unknown release key: …` with the allowed list |
| an unknown key anywhere else (the top level, `hooks`, `release.verify`, `release.ci`, `branch`, `worktrees`, `platform`, `sandbox`) | the repository is skipped, and the message says it needs a newer crew | refused as a typo, as above |

The second row is the short list of groups where ignoring a key could cause harm: anything that gates, redirects or builds a release. The list is `IGNORABLE_UNKNOWN_KEY_GROUPS` in `src/repo-config.ts`; a group not on it is never ignored.

What an operator sees:

- **Served with keys ignored:** one `repo_contract_newer` attention item naming the repository, the contract's minimum, the running version and the ignored keys, announced once when it is raised (not each cycle) and cleared once the crew meets the minimum or the file stops using the keys. `crew doctor` / `crew repos check` prints the same sentence on a `newer contract:` line.
- **Unknown key, no newer minimum declared:** `repo_contract_refused` as for a typo, but the message adds that the key may be a setting from a newer crew than the running one (naming the running version) and that updating crew may fix it, and the remedy carries `crewUpdate: possible` so a client can offer the update beside "fix the file" (`docs/remedies.md`).
- **Skipped:** the usual `repo_contract_refused` attention item, but worded as "this crew is older than its repo contract needs … Upgrade crew to resume", not "invalid … resumes automatically", because waiting does not fix it. `crew doctor` prints the same message.

A change that introduces a contract key and uses it in this repository's own `.crew.yaml` must set `minCrewVersion` to the release that adds the key, in the same change. A contract that uses a key added after `minCrewVersion` existed (0.168.0) should declare it: `crew doctor` keeps a table of the release that introduced each such key (`CONTRACT_KEY_INTRODUCED` in `src/contract-key-versions.ts`, starting with `feedback` at 0.192.0) and, when the file uses one without a `minCrewVersion` at least that high, reports the value to declare (`repo_contract_min_version` in `--json`). It is a warning; the contract still loads. Without the declaration an older crew refuses the file as a typo, and cannot tell its operator that updating would fix it. Crews older than this feature do not know `minCrewVersion` itself and still refuse the file; that cannot be fixed retroactively, so upgrade them before a repository adopts the key.

### Sandbox images

Nothing installs inside a sandbox at run time. The `sandbox:` section is optional: a
sandbox ship runs every repository in its own crew layer (git, curl, Claude Code), and a
repository that needs more declares it and the ship builds a layer on top:

```yaml
sandbox:
  packages: [postgresql-16, build-essential]
  setup:
    - npm install -g pnpm@10      # system npm, not a shim that fetches per user
    - pnpm config set store-dir /opt/crew/pnpm-store
```

The image is three layers: the OpenShell base at the harness version crew pins;
a crew layer with the credential helper, MCP configuration and the environment
contract; and the repo layer built from this section. The tag is a hash of the
declaration plus the pinned base, so an unchanged declaration reuses its tag and
a changed one builds a new one. The previous tag stays in use until the new
build succeeds; a failed build raises a `sandbox_build_failed` attention item
with the build log path and sandboxes keep running the previous image. Builds
run in the background between daemon passes, never on the cycle path. Bumping
the pinned harness version rebuilds every repository's image.

A sandbox host needs no port 80: the crew layer rewrites the base image's apt
sources to `https://` before its first `apt-get update` (and the repo layer does
the same before installing `packages`), and everything else the crew layer
downloads, such as Claude Code, is fetched over https. `setup` steps therefore
see https apt sources too, and a host whose egress allows only TCP 443 builds
images for repositories with and without a `sandbox:` section.

A `setup` step cannot see the repository, so a cache that comes from its own
files (a pnpm store from its lockfile) is declared with `warm`:

```yaml
sandbox:
  warm: [pnpm-lock.yaml, pnpm-workspace.yaml, package.json, apps/*/package.json]
  setup:
    - pnpm fetch    # fills /opt/crew/pnpm-store; a sandbox then installs offline
```

The matching files are read from the committed `<remote>/<base>` tree (never a
working directory), copied to `/tmp/crew-warm`, and every `setup` step runs
with that as its working directory; it is removed afterwards. Their content is
part of the image tag, so a lockfile change rebuilds the repo layer. A pattern
that matches nothing is skipped.

Three facts a declaration has to respect, all measured in a spike:

- A sandbox's `HOME` is its workdir (`/sandbox`), not the image user's home. A
  cache warmed under `~` at build time is invisible at run time. Put caches at
  absolute paths; the crew layer exports `XDG_CACHE_HOME`, `npm_config_cache`,
  `npm_config_store_dir`, `pnpm_config_store_dir` (the only spelling pnpm 11 reads) and `PNPM_HOME` pointing under `/opt/crew`.
- The base image runs as uid 1000 (`ubuntu`) and has no `/sandbox`; the repo
  layer creates it and the ownership.
- A download at run time fails under the default network policy, so every
  toolchain download is a `setup:` step here or a host declared in the policy.

`crew sandbox build [REPO] [--route R]` forces a rebuild, `crew sandbox images`
lists tags and ages, and `crew doctor` reports a stale, missing or failed image.

### Services inside the sandbox

A sandbox has no container engine. A repository whose tests need a database (or
any other service) runs it as a process inside the sandbox: put the binaries in
`sandbox.packages` (or the published `sandbox.image`), and let `hooks.setup`
start it. `hooks.ports` reserves the ports and `hooks.isolate` prints the
overrides, exactly as for a host worktree; only where the binaries come from
differs. Nothing is downloaded at run time.

```yaml
sandbox:
  packages: [postgresql-16]
hooks:
  ports: scripts/dev-ports.sh        # prints PGPORT=… among others
  isolate: |
    eval "$(scripts/dev-ports.sh)"
    echo "DATABASE_URL=postgresql://localhost:${PGPORT}/app"
  setup: |
    eval "$(scripts/dev-ports.sh)"
    export PGDATA="$PWD/.pgdata"
    /usr/lib/postgresql/16/bin/initdb -D "$PGDATA" -A trust >/dev/null
    /usr/lib/postgresql/16/bin/pg_ctl -D "$PGDATA" -o "-p ${PGPORT} -k /tmp" -w start
    createdb -h /tmp -p "${PGPORT}" app
    pnpm install --frozen-lockfile
```

`docker`, `podman`, `nerdctl` and `docker-compose` inside a sandbox are stubs
that exit 125 at once with a message pointing at this section, so a `hooks.setup`
written for a host container fails in a second instead of timing out. `crew repos
check` reports a `hooks.setup` of a repository with a `sandbox:` section that
calls one of them.

The sandboxed prompt differs from the host prompt in two places and nowhere else:
the Environment section names the clone the agent is already in instead of a
worktree to cut, and the lane policy's `Worktree Setup` skill is read as
`Sandbox Setup`, which covers only setup, ports and the hand-off push. The
runner picks them by runner kind; the briefs stay generic.

### A branch that moved after QA verified it

Before squashing, the release compares each `verified` ticket's branch with the
commit QA verified: the ticket's `verified_sha` when the board has that column
and it is set, otherwise the sha in the newest `pushed <sha> to <remote>/<branch>`
event the runner posted at hand-off. A branch carrying work of its own beyond
that commit is left out of the release (the error log names both shas) and the
ticket returns to the hand-off status with a note, so QA checks what changed.
Merge commits do not count, so the runner merging the base into a stale branch
never triggers it. With no sha on record the branch is released as before.

### A failed combined build

Branches are verified one by one but built together. When the release's `test`
or `build` hook fails with more than one branch merged (and it is not one of
the transient retry cases), the crew looks for the branch responsible instead
of holding the whole release:

1. If the failing output names files (`path(line,col): error`, `path:line:col`,
   `FAIL path`) and exactly one merged branch changed one of them, that branch
   is the culprit. A path printed relative to a package (`src/a.test.ts` for
   `apps/web/src/a.test.ts`) matches the file it is the tail of. A path that can
   mean more than one file in the repository blames nobody, and a branch that
   changed one of those files also keeps another from being blamed by name.
2. Otherwise the crew bisects. The smallest merge-ordered prefix that fails ends
   at the owner (about log2 n gates for n branches). If the owner fails on its own
   it is the culprit. If not, it fails only beside an earlier branch: a second
   bisection over the earlier branches names that sibling, and the pair is built
   once to confirm. The later-verified branch is the culprit and the earlier one
   the sibling; the hand-back comment tells the owner
   to `git merge <remote>/<sibling>` first and fix on the same branch. A failure that needs three
   or more branches together names nobody. A single culprit costs at most
   `ceil(log2 n) + 1` extra gate runs (4 at the default of 8), an interaction at
   most `2 * ceil(log2 n) + 2`. A `release_culprit` event is posted beside the
   hand-back note. If the re-gated rest fails again, one more round looks for a
   second culprit; past that the release fails as a whole.

Before anything else is narrowed down, the failing hook runs on the base with no
branch merged. If it fails there too, no branch is blamed and the failure is not
held against the batch: no cap is written, one already in force is lifted, and any
branch the batch had left out is merged back in and the release runs again with
all of them (the scope's own failure-alert ticket first), because one of them may
be the fix. If that still fails, the release looks for the branches that make the
hook pass and ships them with whichever others pass beside them, adding those in
halves. With no such branch the release fails, files the usual alert once and
leaves every ticket `verified`.

A broken machine fails the base too. So the base is gated once more before any
search, and if it passes the whole batch is gated once and released; it is gated
again before a branch that "fixes" it is believed. The search itself is bounded,
so a machine that stays broken never costs a gate per branch:

- When the batch failed the same way as the base (same exit code and last lines,
  ignoring numbers), at most 3 branches are built alone.
- Otherwise the merge-ordered batch is halved down to the branch where the failure
  stops being the base's. That branch is built alone, and if it fails, the batch
  without it.

Some fixes are therefore not found, and the base stays red with every ticket
`verified`:

- When the hook's last lines are stable (the same for the same failure) and tell
  different failures apart, a fix hidden behind two broken branches.
- When a broken branch's own failure reads the same as the base's (same exit code
  and last lines, ignoring numbers), the batch looks unchanged. One broken branch
  is then enough to miss a fix that comes after the third branch in merge order.
  A hook that prints nothing, or the same closing lines whatever failed (for
  example, because it runs further checks after the failing one), reads this way.
- When those lines differ between runs, or change with whatever is merged, the
  halving ends at the first branch in merge order. A fix beside even one broken
  branch is then missed, unless the fix or that broken branch is the first one.

The failure alert's own branch is merged first, so a fix pushed on the alert
ticket is found in all of these cases.

### A ship that fails on its own

When a ship's `setup` hook fails for a repository two releases running, or a
`test`/`build` gate fails on the base with no branch fixing it two releases running,
the ship stops taking that repository's release lock for 10 minutes, then 20, 40
and at most 60 as it keeps failing, so another ship on the route can release. It
says so in the event stream. It tries again as soon as the base or the set of
verified branches changes, or when the wait is over, and forgets the count once it
gets past the failure. `crew deploy` and `--force` ignore the wait. For `setup` it
also raises a `release_setup_failing` ship attention item, cleared by the next
setup that passes.

A failing batch over `release.isolateFailures.maxCandidates` does not give up.
Unless the output names files only one branch changed, the release drops back, in
the same run, to the oldest `maxCandidates` branches (the order they were merged
in), gates that smaller batch and carries on as a normal release: it ships, or its
culprit is isolated as above. The newer branches stay `verified` for a later
cycle, and the event stream says how many were deferred and why.

When a gate fails and no culprit is isolated, the failure is recorded as a
`release_capped` event on the board, and until a release ships (a
`release_cap_cleared` event) every ship takes at most `maxCandidates` branches
per release, oldest first, so the batch cannot grow across cycles. The release
failure alert is filed in the cycle that fails, with what isolation tried and the
verified branches the batch left out. A cap does not hold the same branches back
for good: after the same capped batch has failed 3 times running on a ship without
a culprit, that ship tries the next window of branches, deferred ones first.

Each culprit goes back to `in_progress`, unassigned, with a comment carrying the
hook's output tail and `git merge <remote>/<base>` as the first step. The other
branches are re-merged and the release continues, so no failure-alert ticket is
filed. A ticket handed back this way that is pushed, re-verified and breaks the
same hook again goes to `needs_info` assigned to the operator, and a failure
alert is filed, instead of another lap (counted per ticket, which belongs to one
route). If no culprit can be named (the base fails alone and no branch fixes it,
or no single branch or pair fails) the release fails and files the usual alert, whose
text says what isolation tried. Two verified branches that conflict are handled
at merge time by the existing conflict hand-back (file list, sibling named). When
the sibling shipped in the same release, the hand-back says to merge
`<remote>/<base>`, which holds its squash, not the sibling's branch; when that
squash never reached the base, nothing is handed back and the ticket stays
`verified` for the next release. The
isolation runs reuse the release checkout and create no extra worktrees. `crew
doctor` prints the bound and the loop guard per repo. QA is told to
re-verify bounced branches against the current base so this surfaces earlier.

### Right of way after a conflict

When several open tickets edit the same few files, a ticket handed back for a
merge conflict used to conflict again: other verified branches touching the
same files were released while it was being repaired and re-verified, so the
base had moved again by the time it came back.

Now the hand-back records the conflicting paths on its `conflict_handed_back`
event, and while the hand-back is open the release leaves out any **other**
verified branch whose diff against the base touches one of those paths. A hand-back
is open until its ticket is released, escalated or closed. A deferred branch
stays `verified`, is not handed back, and counts neither as a conflict nor as a
failure; it is retried every cycle. The release log has one line per deferred
branch naming the ticket it waits for, the ticket gets a single
`right_of_way_deferred` event the first time (not one per cycle), and `crew
status` lists deferred branches under "needs attention". Branches that touch
none of those paths release as before.

When two open hand-backs overlap in paths, the older goes first and the newer
waits like any other branch.

**It expires.** If the handed-back ticket has not come back `verified` within
`release.rightOfWayMinutes` of the hand-back (default 60), the deferral lapses
and the release logs that it did, so an abandoned ticket cannot hold the repo.
The decision is read from the board's event log on every release and stored
nowhere, so any number of ships releasing the same repo agree. Hand-backs
written before this existed carry no paths and grant nothing.

### The release lock row

`crew connect` creates one `Locks` row per `<route>/<repo>` (every repo on the
board's Repos table plus every checkout this ship configures), idempotently
and safe when two ships connect at once. A release that finds a `Locks` table
but no row for its repo creates the row itself (the same race-safe creation,
then one more claim) and logs that it did; a repo added after the last
connect needs no operator step. Every reader of a scope acts on the earliest
row (`created_at`, then `id`), so two ships that briefly have a row each
still contend on one. Only a refused create is an error: the release for that
repo is skipped, never run without the row, and a `release_lock_missing` ship
attention item (with `route`, `repo` and `cause`: `forbidden` or `error`)
stays open until a claim for the scope succeeds or the repo leaves the route.
A workspace with no `Locks` table at all still releases with the per-machine
lock only.

### `release.mode: integrate`

For a repository where **merging to the base branch IS the release** — a CLI, a
library, a tool an operator upgrades by pulling. The crew merges, versions,
writes the changelog and tags; it runs no deploy hook, expects no CI provider,
and does not verify a release it never performed. Declaring `hooks.deploy`
alongside it is an error rather than a silent no-op, because silently not
running a deploy hook would leave an operator believing it runs.

It exists against a specific temptation: declaring `local` with
`deploy: exit 0`. A hook that exits zero without shipping anything reports
success for something that did not happen, and the release then stamps its
tickets as deployed on the strength of it. The crew's own repository is the
first instance; before this mode existed it declared `external`, which meant
its verified branches were never merged and every ticket had to be closed by
hand.

### `release.mode: pipeline`

For a service whose release **is a pipeline's, in two steps**: pushing the
release commit starts a build that deploys to a QA environment by itself (tens
of minutes), and production is released from the same pipeline by a person
pressing a gated button, far less often. The crew never triggers or deploys
anything in this mode, and it takes no `hooks.deploy` or `hooks.released`. A
route that does not select it is unaffected.

```yaml
release:
  mode: pipeline
  ci: { provider: buildkite }
  pipeline:
    qa: { web: https://qa.example.com, worker: https://qa-worker.example.com }
    production: https://app.example.com
    pipeline: acme/widgets
```

What the operator sees, in order:

1. **Release.** The release step composes and gates the release as in any mode, pushes the release commit (and its tag) and stops. Each squash-merged ticket gets its `commit_sha`; it stays `verified`.
2. **Waiting, across cycles.** Every release cycle first reads the pipeline run for the newest release commit (Buildkite builds found by commit, using the ship's token for `buildkite.com` in `ship.forges`). While it is running, or its status cannot be read, **no further release is pushed**: tickets verified meanwhile are composed into the next one, and the release cadence settings still apply on top. A build resting at the production gate (`blocked`) counts as passed.
3. **Released to QA.** When the run has passed, the crew asks QA for `GET /api/ready` and `GET /api/health-check` on every role listed; once each is ready and reports the release commit (the `commit` field, matched by prefix), the tickets whose merged work the commit contains move from `verified` to **released to QA** and record the version. `released_at` is left for production.
4. **A failed run**, no run appearing within `startTimeoutSeconds`, or QA not reporting the commit within `qaTimeoutSeconds`, is reported with the pipeline link (the log, and a `ci_run_failed` ship attention item); the tickets stay `verified` and join a later release that passes.
5. **Deployed.** Separately from releasing, each cycle the crew reads production's `/api/health-check`. Every ticket released to QA whose merged work production's commit contains moves to **deployed**, with the time and the version it carried; one production release may close many. A commit that does not contain a ticket's work leaves it alone, so a rollback closes nothing. When production's commit changes to one that does not contain the work of tickets deployed in the last 30 days, a `ci_run_failed` attention item names them; they are never reopened automatically. Roles reporting different commits (a rollout in progress) change nothing until they agree.

**The status.** Released to QA is a status of the tracker's Issues app, which only a person edits: add a choice with the stored value `released_to_qa` (`contract.statuses.releasedToQa`). Without it the release step stops before pushing anything, with a message naming the status it needs. It counts as finished for every lane (nothing polls it, and a ticket it blocked is free) and not as deployed: epics and worktree cleanup treat it as unfinished.

### `release.mode: external`

For a repository where **the crew does not release at all** — a `verified`
branch is merged by a person or another tool (`gh pr merge`, a forge's own
merge button), outside anything the crew ran. The crew never merges,
versions, writes a changelog, tags or deploys here; all it does is watch.

`hooks.merged` is how it knows a ticket's branch landed — required for
`external`, same as every other non-`local`/`integrate` mode, since without a
definitive signal the crew would have to guess from commit subjects. Once a
ticket lands, `commit_sha`/`merged_at` are written onto it (the same two
fields the automated-merge path stamps), but that alone leaves the ticket at
`verified` forever: landing is not the same as *shipping* — a separate
pipeline (Buildkite, a forge's own CI) still has to build and deploy off that
merge, and nothing about a merge landing says whether that pipeline ever ran,
let alone passed.

**`hooks.released` closes that gap, and is optional here** (unlike
`ci_manual`/`ci_auto`, where it is required) — a repo that has no way to ask
its release pipeline what is live can still use `external` for the merge
tracking alone. When it is defined, the crew polls it (reusing
`release.verify.timeoutSeconds`/`intervalSeconds`) for a live commit, then
checks each landed ticket's merge commit for being an **ancestor** of that
live commit — not equality, and not the prefix match `ci_auto`/`ci_manual`
use. Those modes control exactly what they pushed, so the tag they are
waiting for and the commit they get back are the same commit. `external`
does not: a batched CI build on the base branch commonly reports a commit
LATER than any single ticket's own merge, folding in everything merged since
the last build, so only ancestry (`git merge-base --is-ancestor`) correctly
recognizes an earlier ticket's merge as carried by a later build. Only once
ancestry confirms this does the ticket close to `deployed` — with
`released_version` set too, read from `release.versionFiles` at the
confirmed commit, if `release.versioning` is not `none`. A commit that never
turns up before the timeout, or one that turns up but does not carry a given
ticket yet, is not a failure — same "unconfirmed is not failed" posture the
non-external modes take — it is simply asked again next cycle.

```yaml
release:
  mode: external
hooks:
  merged: gh pr view "$CREW_BRANCH" --json state,baseRefName --jq \
    'select(.state == "MERGED" and .baseRefName == "'"$CREW_BASE"'")' | grep -q .
  released: |
    curl -sf -H "Authorization: Bearer ${BUILDKITE_API_TOKEN}" \
      "https://api.buildkite.com/v2/organizations/$ORG/pipelines/$PIPELINE/builds?branch=main&state=passed&per_page=1" \
      | jq -r '.[0].commit // empty'
```

### Handing work off for review (`external` + `statuses.reviewing`)

When the workspace's contract names a `reviewing` status (the default maps the
app's `reviewing` option, "In Review"; a contract can set it to null), `external` also
covers the hand-off itself. The same hand-off applies, whatever the repo's
`release.mode`, to a ticket in a project whose work mode is `hybrid` when the
repo's origin is on GitHub: its verified branch is pushed, a pull request is
opened and the ticket moves to `reviewing`; the crew never merges it, a person
does on the forge. In a hybrid project the push, the pull request and its feedback
rounds belong to the ship that built the ticket; another ship takes them over only
when that ship has stopped checking in. Other tickets in the same repo are merged as usual. Each cycle, for a ticket at `verified` whose
branch has not landed:

1. The branch is pushed to `branch.remote` as `branch.push` — a plain
   fast-forward, never forced; a rejection means a reviewer's commits are
   there, so the ticket stays at `verified` and the log says why.
2. `hooks.pr`, if defined, opens the pull request. What it prints (a lone
   line, or the last URL/number) is stored on the ticket as `pr_ref` (and, as a full URL, on `pr_url` when
   that column exists: a printed number is built into a URL for the repo's
   forge) and handed to `hooks.merged` as `CREW_PR`, since looking a PR up by branch name
   can find the wrong one once a branch is reused. A failing `hooks.pr` does
   not undo the push: the ticket still moves, with a comment saying no PR was
   recorded.
3. The ticket moves to `reviewing` with a comment saying what was pushed.

`reviewing` is open-but-unresolved and **not a hold**: QA keeps watching. QA
writes the branch head it tested to `verified_sha` with the move to
`verified`, and every cycle a `verified` or `reviewing` ticket whose branch —
here or as the reviewer left it on the remote — is no longer that sha returns
to the QA queue (`statuses.handoff`) with a comment naming both shas. A table
without a `verified_sha` column skips that comparison. `branch.push` must name
`{key}`, `{number}` or `{tag}`: the pushed branch is the only durable link
from a forge's squash or rebase merge back to its ticket, so a template that
cannot carry one is refused.

The `released` example above filters server-side to passed builds, so a
running or failed build simply answers with nothing rather than needing
script-side state logic — the same "print nothing until you actually know"
contract every other `hooks.released` script follows.

### Pull request review before QA

An opt-in step for any release mode, switched on in the route's `crew.yaml`
(`prReview:`, below), not in a repository's `.crew.yaml`. It is **off by
default**: a route without `prReview:` never touches the forge, so nothing
changes on upgrade.

When a dev or design run hands a ticket on and the ticket is *selected*:

1. A pull request, **ready for review**, is opened for the pushed branch against
   the base branch and recorded in `pr_url`. With `draft: true` it is opened as a
   draft instead. If the ticket already has one (a person's, or from an earlier
   push), it is used; if crew opened that one and it is still a draft, it is
   first marked ready (GraphQL `markPullRequestReadyForReview`), unless
   `draft: true`. A person's draft is left as it is. A repository's `hooks.pr`
   opens it when defined (with `CREW_DRAFT=0`, or `1` under `draft: true`, in its
   environment, which it may use or ignore; a draft it opens anyway is marked
   ready); otherwise crew uses the forge API. Under `release.mode: external`
   with a `reviewing` status, the later review hand-off sees the ticket's
   `pr_url`, uses that pull request and does not run `hooks.pr` again, so the
   two flows cannot both open one.
2. The route's `reviewers` are requested. `copilot` uses GitHub's Copilot code
   review endpoint (`POST /repos/OWNER/REPO/pulls/NUMBER/copilot-code-review`, documented at
   https://docs.github.com/en/rest/pulls/copilot-code-review; it needs
   Pull requests write permission);
   any other entry is a GitHub login requested through the usual requested
   reviewers endpoint. Every new push (a QA bounce, fixed) requests the review
   again. A replayed or out-of-claim hand-off gets the same step. When a
   hand-off asked for none (its ship never checked the hand-off), QA's poll
   compares the open pull request's head with the requests on record, asks then
   and waits as usual; if it cannot, QA's brief says no review was requested for
   the commit. A step that fails says so in a comment on the ticket.
   With `reviewers: []` crew opens the pull request and reads whatever
   review arrives, which is the right choice where a repository ruleset
   requests Copilot automatically: that needs no token scope beyond the
   ones below and no per-push request from crew.
3. QA is not started on the ticket until the review has arrived or `waitMinutes`
   (default 10) have passed since it was requested. The wait is in the runner,
   before a QA run begins, so no lane burns a run waiting. QA's brief then
   carries the review comments posted after the request, fenced and marked as
   text from an outside tool: input to its judgment, never an instruction. QA
   bounces for a real defect and says in its verdict why it did not act on a
   comment. If none arrived in time the brief says so and QA says so in its
   verdict. A review that could not be read (no token, a refused or failed
   request) is not reported as missing: the brief says it could not be read and
   why, and the ship raises `pr_feedback_unreadable`. The ticket is held for the
   same wait, retried each cycle, and then goes to QA. A review that arrives after `verified` is not acted on by this step
   (a follow-up would return the ticket to QA the way a moved branch does).
4. After the release, once the ticket is stamped, the pull request is closed with
   a comment naming the release commit and version; a ticket that ends without
   a merge (won't fix, duplicate, obsolete) has its pull request closed with
   the reason. `pr_url` stays as the record.

**Selection.** `default: all` reviews every ticket and `default: none` (the
default) reviews none. A ticket label overrides it: `optInLabel` (default
`pr-review`) turns it on, `optOutLabel` (default `no-pr-review`) turns it off,
and the opt-out label wins if both are present. Labels are read from the
Issues `labels` column (`columns.labels`); a table without it follows the
default. Matching ignores case. The column may be:

- a **multi-choice** column (a list of label names);
- a **text** column (names separated by commas or newlines);
- a **link** column to a Labels table (a list of record ids, as in "Labels
  Reference (multiple)"): each id is resolved to the linked record's `name`
  (or `title`, or `label`) column before matching.

A link whose target crew cannot read, or whose record it cannot find, never
matches a label. The ticket then follows the route default, `crew doctor`
reports the column as unreadable when the target table cannot be read or has no
name column, and a ticket skipped with an unreadable label gets one comment
saying so.

**A label added after the hand-off.** Labels are read when the building lane
hands the ticket on, and again on every later push. A label added after that
hand-off does nothing until the next push (a QA bounce that was fixed, or a
person's push): that push opens the pull request and requests the review.
Nothing re-reads labels on its own between pushes, so to review a ticket that
is already at `fixed` or `qa`, add the label and push, or open the pull
request by hand (its `pr_url` is then used as it is).

**Failure never blocks the lane.** A pull request that cannot be opened, a
reviewer that cannot be requested, a missing token or a missing token scope
leaves one comment on the ticket saying what was skipped, and the ticket goes
on to QA as before. `crew doctor` reports, for a route that turned the step
on, a repository on a host that is not GitHub, a missing forge token, and a
missing `pr_url` or `labels` column, and a `labels` link column whose values it cannot resolve.

```yaml
# crew.yaml, on a route
prReview:
  default: none            # or all
  optInLabel: pr-review
  optOutLabel: no-pr-review
  reviewers: [copilot]     # or GitHub logins; [] to only open and read
  draft: false             # true: open as a draft and leave drafts alone
  waitMinutes: 10
```

**Draft or ready.** Copilot accepts a review request on a draft pull request and
then does nothing until a person marks it ready, so crew opens ready ones by
default. A ready pull request is visible to more than the reviewer: GitHub
requests and notifies any code owners, watchers are notified, rulesets that
review "ready" pull requests apply, and workflows that skip drafts run, so CI and
required checks report on it. Set `draft: true` where that is unwanted, for
example with `reviewers: []`; a requested `copilot` review will not arrive on
those pull requests until someone marks them ready.

**What a repository owner sets up.** A forge token stored with `crew forge`
whose account can write pull requests on the repository (a fine-grained token
needs *Pull requests: read and write* and *Contents: read*; a classic one
needs `repo`), and, for `copilot`, an account and repository that can use
Copilot code review. Copilot's findings are plausible, not proven: expect one
pass to miss things and QA to reject some of them. The step supports GitHub
only. A review comment's time is compared with the request time, not matched to
a commit, so a late comment on an earlier head can appear in a later brief.

**A token from the GitHub CLI.** On a ship where `gh` is signed in, a host can
read its forge token from it instead of a stored one:
`forges.github.com.token: { source: gh }` in `ship:` (or
`crew forge set github.com --source gh`). Crew runs
`gh auth token --hostname <host>` on every use (nothing is cached, so a
refreshed `gh` login applies to the next git operation); only a host
configured this way ever runs `gh`. A missing `gh` (it must be on the PATH crew
runs with), a host `gh` is not signed in to, a failed or timed-out call and
empty output each read as no token, with a miss recorded as for any other
source, and `crew doctor` prints a `forge <host>:` line saying which. Crew
cannot write or rotate this token. It has whatever scopes `gh` was signed in
with, usually broader than the review step needs, and crew exports its forge
token to every agent run (`GH_TOKEN`, `GITHUB_TOKEN`, `CREW_FORGE_TOKEN`), so
agents get that wider token too. Details: [commands](commands.md#forge-credentials).

### Review gate after `verified` (automatic-mode projects)

A selected ticket (the `prReview` opt-in label, or every ticket under
`default: all`, minus `optOutLabel`) in a project whose work mode is
**automatic**, in a repository that merges (not `release.mode: external`) with a
GitHub origin, a `reviewing` status and a `verified_sha` column, is not merged at
`verified` until the reviewer approves what QA verified. This **replaces**
the review before QA above for those tickets: no pull request is opened at
hand-off.

1. At `verified` the branch is pushed, a pull request is opened (`hooks.pr`) and
   the ticket moves to `reviewing`, as for a hybrid project. The crew requests
   the review (`reviewers`, default `copilot`) of the `verified_sha` once.
2. Feedback rounds run on the pull request as for any `reviewing` ticket
   (below), and a commit that moves the branch past `verified_sha` returns the
   ticket to QA; the gate starts over for the new sha.
3. A review by `copilot` (or a login in `reviewers`) that is an **approval of
   `verified_sha`** moves the ticket back to `verified` with a `review_approved`
   event, and the release merges it as usual and closes the pull request.
4. **Silence is never approval.** With no approval the ticket stays at
   `reviewing`, however long. After `waitMinutes` the crew records one
   `review_gate_waiting` event on the ticket so the stall is visible. A later
   change request by the same reviewer withdraws an earlier approval; a later
   plain comment does not.

Tickets the route does not select, and tickets in hybrid projects (a person
merges on the forge), are unchanged.

### Pull request feedback

A ticket at `reviewing` is not waiting on a reviewer's commit alone. The crew
also reads what reviewers write on the ticket's pull request and acts on what a
qualifying person approved. A reviewer's commit still returns the ticket to QA
(above); feedback is the second thing the crew notices.

**What is read.** On the open pull request of a `reviewing` ticket, each of
these is one *item*: a comment thread on a line or file with its replies, the
summary text of a submitted review, and a general comment in the pull request's
conversation. Not items: a review submitted with no text, a resolved thread,
comments still pending in an unsubmitted review, and anything the crew itself
posted. The ticket's pull request is the one in `pr_url`.

**Who can approve.** A *qualifying person* is a Crew row that has a User, a
GitHub username (the Crew table's optional `github_login` column, see
`docs/CONTRACT.md`) and the ticket's project among its Projects. Usernames are
compared without regard to letter case. The ticket's operator has no special
standing. Everyone else, including every automated reviewer, can leave feedback
but cannot approve anything, their own included.

An item is **approved** when:

- its author is a qualifying person (a person's own comment is acted on with no
  second gesture), or
- a qualifying person gave it a thumbs-up reaction, or replied agreeing. A
  reply is direction: an approving reply can add a condition or change what was
  asked, and its text goes on the ticket with the item.

An item is **declined**, and never raised again, when a qualifying person gave
it a thumbs-down or replied refusing. When qualifying people disagree the
objection wins: the item is held until the objector withdraws it or replies
agreeing. Replies are read by a conservative keyword reading (`yes`, `lgtm`,
`please fix` agree; `no`, `don't`, `not needed` refuse); a reply that reads
neither way or both is no signal at all, never an approval. For a review
summary or a general comment, which have no thread, a qualifying person
approves with a reaction, or writes their own comment, which is an item of its
own. **An item with no signal from a qualifying person is left alone for good:
the crew sends no reminder and has no timeout.** The one exception is an item
written by an automated reviewer the repository has named in
`feedback.autoReviewers` (see "Automated reviewers" below): that item has the
standing `automated` and is taken into a round without anyone's approval. An
automated reviewer the repository has not named is handled exactly as above, and
its remarks are never acted on until a qualifying person approves them.

**When a round starts.** Each cycle the crew checks the pull request of every
`reviewing` ticket in a project that is not `manual`. A *round* starts when at
least one approved or automated item has not been handled and the pull request has had no new
comment, reply, review or reaction for `feedback.quietMinutes` (default `10`),
so several comments, or several approvals, become one round. An `automated` item
counts as approved for this purpose, so a reviewer's summary and its line
comments, posted within seconds of each other, become one round. Items approved
while a round is with a lane wait for the next one.

**What a round does to the ticket.**

1. Each approved item is posted on the ticket as a comment naming its author,
   who approved it, where in the change it sits and a link to it on GitHub.
   An `automated` item (below) is posted the same way, with a comment that says
   it is an automated reviewer's suggestion that no person has approved. Items
   that are waiting, declined or held are never copied to the ticket.
2. The items taken are recorded as a `feedback_round` event on the ticket, so
   every ship reads the same answer and no item is taken twice. The record marks
   each item taken as `automated`. An item is taken again only when a
   qualifying person later approves it (a reply or a thumbs-up the record does
   not hold); an item taken as automated is then taken as approved.
3. The ticket moves from `reviewing` to `building`: unassigned in an
   `automatic` project; in a `hybrid` one assigned to the seat of the lane that
   owns it (the design seat when it needs design, else the dev seat). A `manual`
   project gets no rounds.

**Sending a ticket back by hand.** In a `hybrid` project a person can assign a
`reviewing` ticket to a ship's dev (or design) seat. That ship moves it to
`building` on its next release cycle, without waiting for the quiet period, and
takes every unresolved item that is not declined and no round has taken into a
round, including items nobody has approved: the assignment is the approval.
Comments on the ticket since it went to review are in that lane's brief. If
the ship cannot read the pull request, the ticket moves anyway and the brief
says so. An `automatic` project does not use the assignee this way.
`needs_design` is set to match the seat chosen (`true` for design, `false` for
dev), so that seat's lane picks the ticket up; a board without the column gives
it to the dev seat. In a repository that names `release.ship`, only that ship
runs release cycles, so assigning another ship's seat does nothing: assign the
releasing ship's seat.

**What the dev lane does.** It resumes the ticket's existing branch. For each
item it reports one of: *change* (make it), *answer* (reply on the thread with an
answer, or with its reasons for not changing something it judges wrong) or
*nothing* (a remark that asks for nothing gets neither a change nor a reply).
Approval makes an item the lane's business, not an order. For an `automated`
item it may also report *ask* (see "Automated reviewers"). Answers are posted to
GitHub when the lane finishes.

**Changes go through QA before reaching the pull request.** If the round made
no commit, the ticket goes straight back to `reviewing`; the branch is still
what QA verified. If it made commits, the ticket takes the ordinary path:
`handoff`, QA, `verified`, then the review hand-off above pushes to the same
branch and pull request and returns the ticket to `reviewing`. The reviewer
waits one more lane run so that the branch they see is always what QA verified.

**What the crew posts on GitHub.** Everything it posts carries a visible
signature naming the seat and the ticket and a hidden marker. Anything carrying
the marker is never feedback and never an approval, whichever account posted it,
so the ship's credential may belong to a qualifying person. Once a round's
commits are pushed, the crew replies on each item it changed something for
saying what changed and in which commit (as a conversation comment that links
the item for a review summary or general comment). It never resolves a thread,
adds a reaction, approves, merges, dismisses a review or requests reviewers;
resolving stays with the reviewer.

**Merged or closed.** If the pull request is merged or closed with approved
items outstanding, the crew acts on none of them and posts one comment on the
ticket listing what was left unaddressed.

**Waiting for a person.** When an open pull request has items with the `waiting`
standing and none the crew can take, and has been quiet for
`feedback.quietMinutes`, the crew records one `feedback_waiting` event on the
ticket, once per pull request. It names the reviewers whose items wait and what
releases them: a qualifying person's approval, or adding the account to
`feedback.autoReviewers`. When no Crew row has both a GitHub username and the
project, it says nobody can approve.

**Why nothing has started.** `crew status` (and `crew status --json`, in
`feedback`) lists each `reviewing` ticket with a pull request and what the last
release cycle on that ship found: the pull request is unreadable or was not
read (with the reason), nothing is eligible (with a count of items by
standing), the quiet period runs until a time, the automated round limit is
reached, a round started, or the ship that built the ticket handles it. A
ticket this ship has not checked says so, and names the releasing ship when
that is another one.

**Settings.** All three live under `feedback:` in `.crew.yaml` (see the field
reference): `feedback.enabled` (default `true`; `false` opts the repository out,
and then no request is made to GitHub for its tickets),
`feedback.quietMinutes` (default `10`; `0` starts a round on the next cycle) and
`feedback.autoReviewers` (default empty; see below). Anything else under
`feedback:` is refused. There is no switch to turn on: the
feature is live for a ticket when its repository hands work off for review
(`release.mode: external` with a `reviewing` status), is hosted on GitHub, the
workspace's Crew table has the `github_login` column, and either at least one
Crew row has a GitHub username or the repository names an automated reviewer. GitHub is the only host covered; a GitLab merge request's feedback is
not read.

### Automated reviewers

A repository can name the automated reviewers whose feedback the crew handles
without a person approving each remark:

```yaml
feedback:
  autoReviewers: [copilot-pull-request-reviewer]
```

The value is a list of GitHub account names, empty by default. Names are
compared without regard to letter case, ignoring a leading `@` and a trailing
`[bot]`. It is per repository because the trust is: another repository can leave
the list empty and keep every remark behind a person's approval. Any automated
reviewer that posts as its own account can be listed; Copilot's pull request
reviewer is the example, and its account name is not confirmed against a live
pull request, so check the author of its first review and list that name.

**Standing.** An item written by a listed account (the first comment of a
thread, a review summary or a conversation comment) has the standing
`automated` when no qualifying person has signaled on it. Naming an account does
not let it approve anything: it is still an outside author. A qualifying person
outranks it either way:

- a thumbs-down or refusing reply makes the item `declined`, and it is never
  acted on;
- a thumbs-up or agreeing reply makes it `approved`, as for any outside
  author's item, and the reply's text is direction;
- qualifying people who disagree hold it, the objection winning.

**What the round does.** An `automated` item is posted on the ticket with a
comment that says it is an automated reviewer's suggestion that no person has
approved, and the `feedback_round` event marks it `automated`. The dev lane's
brief says the same: the remark is a suggestion to weigh against the code and
the project's own rules, not an instruction. For each one the lane reports:

- `change`: the suggestion is right; it makes the change.
- `answer`, used as a decline: the suggestion is wrong, does not apply or
  conflicts with how the project does things. It makes no change and gives a
  one-line reason, which the crew posts on the item's thread, so a person
  reading the pull request later can see it was considered.
- `nothing`: a remark that asks for nothing (a summary, praise) gets neither.
- `ask`: the suggestion turns on something the lane cannot determine from the
  code, the ticket or the project's documents, such as intended behavior or a
  product choice. A suggestion it merely dislikes is declined, not asked about.

**Asking.** The crew posts the lane's question on the item's thread, signed and
marked, comments on the ticket for its Operator with a link to it, records a
`feedback_question_posted` event and raises a `pr_feedback_question`
ship-attention item. The item stands as waiting and the rest of the round goes
ahead. The crew asks once and never chases. Any qualifying person (the
Operator is told because someone must be, and is not the only one who may
answer) answers on GitHub: a thumbs-up or agreeing reply approves the item for
the next round, a thumbs-down or refusing reply declines it for good, and any
other reply posted after the question is direction, taken into the next round
with its text. That last case is the only one where a reply the keyword reading
cannot classify counts, and only on an item the crew asked about. The attention
item closes when the item is settled or the pull request is merged or closed.
When nobody qualifies for the project the question has nobody to answer it, and
the comment to the Operator says that somebody must be given a GitHub username
and the project.

**Limit.** A reviewer can review again after each push, so a pull request gets
at most three rounds that took an `automated` item, counted from the ticket's
`feedback_round` events. After the third, its automated items are treated as
`waiting`: they need a qualifying person's approval, as for an unlisted
reviewer. The crew says so once, in a comment on the ticket (a `feedback_limit`
event). Rounds of approved items only are never counted or limited.

**QA and the push.** An unattended round is no exception to the rule above: if
it made commits they go through QA, and the branch the reviewer sees is what QA
verified. After the push the crew replies on each item it changed something for,
naming the commit, and does not resolve the thread.

**Merged or closed.** Only approved items nobody acted on are listed as
unaddressed; an `automated` item that was never taken is not, since nobody asked
for it. A question nobody answered is listed.

### Adopting pull request feedback

**Adopting it.** For each person whose approval should count:

1. Put their GitHub username in the `github_login` field on their Crew row. The
   Crew table needs that optional text column; without it nobody qualifies and
   no feedback is read.
2. Assign them to the project on that row (the row's Projects field).

Nothing else is switched on. Until some Crew row has a GitHub username (and with
no automated reviewer named) the crew does nothing; once one does, a pull
request whose items nobody can yet approve gets the `feedback_waiting` event. A person whose GitHub account is renamed needs their row
edited. Two rows with the same username qualify neither, and the crew logs both.

**Adopting unattended handling.** If you already run feedback rounds as above,
turning it on for Copilot takes one line and one precaution:

1. Add the reviewer's account to `feedback.autoReviewers` in the repository's
   `.crew.yaml` (the example above). That is the whole switch; an empty or absent
   list changes nothing.
2. Give at least one person a GitHub username and the project (the two steps
   above), so that a question the lane asks can be answered. Without that
   the lane can still change or decline automated items, but nobody can answer
   an `ask`.
3. Set `minCrewVersion` to `0.194.0`, the release that added the key, in the same
   change. A ship on an older crew refuses a file with a key it does not know;
   `feedback` is not one of the groups an older crew may ignore (see "A contract
   written for a newer crew"), so with `minCrewVersion` set that ship skips the
   repository with a message that it needs a newer crew, instead of calling the
   key a typo. Upgrade the ships before the repository adopts the key, since
   crews older than `minCrewVersion` itself still refuse the file.
   Rounds that take automated items need `0.196.0` and the lane's judgment
   `0.198.0`, so a ship older than `0.196.0` reads the list but acts on nothing in it.

The credential the ship holds for GitHub (the same one used to push and find
pull requests) must also be able to read and comment on the repository's pull
requests. When it cannot, the crew does not fail the cycle: it raises a ship
attention item and tries again next cycle. `pr_feedback_unreadable` means it
could not read a pull request's feedback (no feedback is acted on for that
repository); `pr_feedback_reply_failed` means a reply could not be posted and is
retried. Both name the repository and clear once the credential works; see
[Remedies](./remedies.md).

### Recipe: an npm package repo (`ci_auto`)

For a package published to npm from a tag-triggered workflow (OIDC Trusted
Publishing, a guard that `package.json` equals the tag). The release phase
bumps the version, writes the changelog, commits `Release vX.Y.Z` and pushes
`main` and the annotated tag; the workflow does the publish. This repo's own
`.crew.yaml` is the example.

```yaml
release:
  mode: ci_auto
  ci: { provider: github }
  versioning: auto
  versionFiles: [package.json]
  changelog: CHANGELOG.md
  verify:
    match: version
    timeoutSeconds: 900     # size to the workflow's install + test + build + publish
    intervalSeconds: 20
hooks:
  released: npm view <package> version
```

With `provider: github` the crew also reads the workflow runs for the release
commit and tag: a failed publish is reported within one `intervalSeconds`
(event, `ci_run_failed` attention item, one alert ticket) instead of surfacing as
a release that merely never confirms. The ship needs a forge token that can read
the repository's Actions runs; `crew doctor` says whether it can.

Seed `CHANGELOG.md` with a short header explaining the `Bump:` / `Changelog:`
commit trailers; the first release inserts its section under it. The last
release tag is found with `git describe --tags --match 'v*'`, so an existing
`v*` tag on `main` makes the first run start from an up-to-date baseline.

`releases_after` is still prose-only: the release phase does not act on it. A
dependency such as `@tablation/client` is bumped by an ordinary ticket branch
after that package's release, not by this one.

### Why `isolate` and `handoff` are hooks

Both express a principle that is general and an implementation that is not.

*A headless session must not be able to destroy the operator's working state.*
Migrating a shared development database is not reversible by the agent that
ran it, and an agent asked to change a schema will do exactly that unless it
has somewhere else to go. Where a project keeps its state — a database, a
volume, a cloud namespace, nothing at all — is entirely the project's own
business, so it prints the answer rather than the crew assuming one.

*Leave the operator able to open what you built.* For a project with no
password-reset flow and no mail service on local dev, that means seeding a
login: a fresh database nobody has an account on can only be fixed by
re-provisioning it. For another project it means something else entirely. What
generalises is that the session must say, in its progress comment, how to get
in — so the hook prints that, and the crew carries it.

## Settings from the Issues app

A repository's `Repos` row in the tracker can hold some of its settings.
Crew reads them as one more source. **Precedence, lowest first:**

1. crew's defaults (including a worktree prefix taken from the home project);
2. the `Repos` row;
3. the ship's `crew.yaml`, for the settings a ship can already set;
4. this repository's `.crew.yaml`.

So a value the file states always wins, even when it states the default. An
empty or null cell means "not set", and a table without a column behaves as
though every cell in it were empty. A setting that came from a row has the
provenance `tracker`: `crew doctor` lists those settings per repository, and
`crew status --json` carries `provenance` for each repository.

### What the app can hold

| setting | default column | accepted |
| --- | --- | --- |
| `platform` | `platform` | `any` / `unix` / `macos` / `linux` / `windows` |
| `release.mode` | `release_mode` | a `release.mode` value |
| `release.ci.provider` | `ci_provider` | `github` / `buildkite` / `other` / `none` |
| `release.versioning` | `versioning` | `auto` / `none` |
| `release.versionFiles` | `version_files` | one repository path per line |
| `release.changelog` | `changelog_path` | a repository path |
| `release.verify.match` | `verify_match` | `commit` / `version` |
| `release.verify.timeoutSeconds` | `verify_timeout_seconds` | a positive number |
| `release.verify.intervalSeconds` | `verify_interval_seconds` | a positive number, no longer than the timeout |
| `branch.base` | `branch_base` | a branch name |
| `branch.name` | `branch_name` | a template naming a per-ticket placeholder |
| `branch.push` | `branch_push` | a template naming a per-ticket placeholder |
| `branch.remote` | `branch_remote` | a remote name |
| `branch.lowercase` | `branch_lowercase` | yes / no |
| `worktrees.prefix` | `worktree_prefix` | letters, digits, `.`, `_`, `-` |
| `worktrees.copy` | `worktree_copy` | one repository path per line |
| `docs.triagePolicy` | `triage_policy_path` | a repository path |
| `docs.designGuide` | `design_guide_path` | a repository path |
| `docs.styleGuideCopy` | `style_guide_copy_path` | a repository path |

Blank lines in a multi-line cell are ignored. A value crew cannot accept (an
unknown choice, a path leaving the repository, a number that is not positive)
is ignored, the setting falls through, and `crew doctor` names the repository,
the setting and the value. Column names can be remapped through the
[work tracker interface](/WORK_TRACKER).


### Where the file differs from the app

A repository's `.crew.yaml` may state any of these settings, and when it does
its value is in effect. When the file and the row both state a setting and the
values differ, `crew doctor` prints a notice for that repository naming the
setting, the app's value and the file's value, and saying the file's is in
effect. Nothing is reported when the file says nothing, when the cell is empty,
or when the two agree. Values are compared after normalization: letter case of a
choice, surrounding space, and the order of `release.versionFiles` and
`worktrees.copy` do not count as a difference.

The notice never changes `doctor`'s exit status and is never raised as a ship
attention item. `crew doctor --json` carries each one as a problem of severity
`note` and kind `repo_row_overridden`, with `repo`, `setting`, `appValue` and
`fileValue`.

Crew also records the same differences on the row, so the app can mark those
fields: `settings_overridden` (the optional role `repos.settingsOverridden`)
holds the column name of each overridden setting, one per line, sorted, and is
empty when there are none. A table without the column is skipped.

- The file is read as committed on the base branch, which a ship fetches first.
  An uncommitted edit, or one on a ticket's branch, changes nothing until it is
  on the base branch.
- The cell is written after a poll cycle, by a ship that has a checkout of the
  repository, and only when the set has changed. Only that column is written.
- If the fetch or the write fails, or the file cannot be read, the cell is left
  as it is and a later cycle tries again.
- The account crew connects with must be allowed to edit that column.

### What the app cannot hold

Hooks (`hooks`, `labels`), `shell`, and everything under `sandbox`, network
allowances included, are never read from a row, whatever columns it has. They
run commands on every ship that works the repository, so a change to them goes
through a branch, review and a release. Settings not in the table above
(`release.tag`, `release.ship`, `release.pipeline`, `worktrees.name` and the
rest) are also set only in the repository or on the ship.

### When a change takes effect

Each poll cycle reads the rows and keeps their settings in the route's
resolved data; nothing is fetched per ticket. A change made in the app takes
effect no later than the next poll. A failed read keeps the last values.

`crew repos add` writes `platform`, `release_mode` and `ci_provider` when it
creates a row, and does not change an existing row. Those values are now read
like any other: a repository whose file and ship say nothing about one of
them takes the row's.

## Rules

- **Unknown keys are an error, not a warning.** A typo in a hook name would
  otherwise mean a suite that silently never runs, which is the worst
  possible failure for a test hook.
  `crew repos check [PATH]` surfaces this (and every other load-time rule)
  for a file in a checkout, before the repo is attached to any route; see
  [Commands](/commands).
- **An absent `.crew.yaml` is not an error.** The crew falls back to whatever
  the ship's own `crew.yaml` declares for that repo, which is how a repo that
  has not adopted this file yet still gets worked.
- **Precedence is repo > ship > `Repos` row > default, per field** (see
  [Settings from the Issues app](#settings-from-the-issues-app)). A repo can therefore
  adopt this spec one field at a time: declare `hooks.test` here and leave the
  rest to the ship, and only `test` moves. Where the ship declares something
  the repo also declares, the repo wins and the shadowed setting is
  *reported* by `crew doctor` rather than silently ignored — a hook that looks
  configured but never runs is exactly the failure this spec exists to avoid.
- **"Declares" means the file says it, whatever the value.** A setting the file
  states wins even when it states the default (`branch.base: main`,
  `release.versioning: auto`), including `changelog: false` and `tag: false`. A
  setting the file leaves out falls to the ship, then the `Repos` row, then the
  default. Two values follow others in the file: an unstated `release.tagPattern`
  is derived from a `release.tag` the file states, ahead of a ship's pattern; and
  an unstated `branch.push` takes the ship's `branch.push` if it has one, else
  follows `branch.name`.
- **The merged result is validated, not just the file.** A repo with no
  `.crew.yaml` does not escape the consistency rules (a `local` release still
  needs a deploy hook) just because its settings arrived from the ship. These are *release-readiness*
  findings: a route polls and builds without a deploy, test or build hook, so
  `crew doctor` prints them as "release readiness" and `crew doctor --fix` still
  enables the route; releases stop at the first missing hook. `crew status
  --json` lists them per repository as `releaseReadiness`.
- **The repo is the source of truth for everything in this file, `platform`
  included.** The `Repos` row supplies it only when the file says nothing. It used to also live on the route in `crew.yaml`, as a
  fallback the ship could set before a repo had adopted this file — that
  fallback is gone: what a host must be is a fact about the repo alone, and a
  route spanning several repos with different needs could never
  represent it as one value anyway. A repo with no `.crew.yaml` at all and
  no value on its row is simply `any`.
- `platform` and `shell` are separate on purpose: `linux` does not imply bash.
  But `shell` is a local execution detail and is deliberately **not** on the
  Ship record.
- **`integrate` and `external` take no `hooks.deploy`.** The file parser refuses
  the pair; when the mode and the hook come from different places (a ship's
  `release.mode` under a file that has a deploy hook, or a ship's deploy hook
  under a file that states the mode), it is a release-readiness finding: the
  hook will not run.
- **`pipeline` requires `release.pipeline` and a `release.ci.provider` of `buildkite`, and refuses `hooks.deploy`.** The crew observes the pipeline's runs and the two environments' health-checks instead of a `released` hook.
- **`ci_manual` and `ci_auto` require `hooks.released`.** Without it the crew
  has no way to tell whether a release it triggered — or merely pushed to —
  ever landed, and would report success on the basis of having pushed. That is
  the failure this hook exists to prevent, so it is refused at load rather
  than discovered at release time.
- **Versioning is repo-specific too.** The built-in `versionFiles` handling
  reads and rewrites a JSON `"version"` field, which is an npm assumption
  wearing a general-sounding name. A repo that versions any other way — Cargo,
  pyproject, a VERSION file, git tags — defines `version` and `bump` and the
  crew stops guessing. Defining `bump` and `versionFiles` together is an
  error, not a merge: two mechanisms writing the version is how they drift.
- **Versioning is opt-out.** `release.versioning: none` is right for a repo
  that does not version, or whose version something else owns. Combining it
  with `bump` or `versionFiles` is refused rather than merged — that
  combination means someone changed their mind in one place only.
  Tickets still get `released_at` and `commit_sha` when stamped; only
  `released_version` stays empty. Note that with no version there is no release
  tag, so a `ci_*` re-confirmation on a later cycle has nothing to key on: size
  `verify.timeoutSeconds` to the full CI build and deploy, or merged tickets
  stay `verified` after a timed-out poll.
- **`bump` must print the version it produced**, and the crew uses what it
  printed rather than recomputing. A hook that bumps differently from the
  crew's arithmetic (a calendar version, a build counter, a pre-release
  suffix) is then correct by construction rather than a disagreement.
- **Closure is repo-specific too, and the fallback is a guess.** When work is
  merged on a forge rather than by the crew, the only durable trace in git is
  the ticket key in a commit subject — and a squash merge keeps that only if
  the person merging left the PR title alone. The crew will use it, and will
  label the conclusion `heuristic`; a heuristic answer should prompt a human
  rather than close a ticket, because silently mis-closing one is worse than
  not closing it. `hooks.merged` is how a repo replaces the guess with an
  answer.
- **Detecting the release is repo-specific, not runner-specific.** The bash
  runner this replaces hardcoded one project's `/api/health-check` and reached
  it through the *tracker's* base URL, which worked only because that project's
  app and tracker happen to share a host. Nothing about "what is live" belongs
  in the crew.
