# Toolchains

A **toolchain** is the CLI crew launches for an agent session. Each one is a
named instance of a **harness adapter** — the code that knows how one vendor's
CLI is invoked, how it is granted tools, how the tracker MCP is registered with
it, and how its output stream is read. Three harnesses exist: `claude`, `codex` and `gemini`.

## Configuring

```yaml
ship:
  toolchain: claude          # the ship's default (omit for `claude`)
  toolchains:
    claude-wrapped:
      harness: claude
      bin: claude            # a bare name is found on PATH
      launcher: /opt/bin/run # optional: spawned instead, `bin` becomes its first argument
      model: claude-sonnet-5-5
      tiers:                 # light | standard | deep; harness defaults fill the gaps
        deep: { model: claude-opus-5-5, reasoning: high }
      args: []               # appended to the harness argv
      env: {}                # added to the session environment
routes:
  - route: ws/proj
    toolchain: claude-wrapped   # per-route override
    repos:
      sandbox-project:
        dir: /Users/me/src/sandbox-project
        toolchain: codex        # per-repo override
      crew: /Users/me/src/crew  # no override: the route's toolchain
```

A repo's `toolchain:` applies to any run that selected a ticket in that repo and
outranks the route's and the ship's default. Precedence: repo, then route, then
`ship.toolchain`, then `claude`. A persona `vendor` still re-targets on top of
whichever base won. Runs with no ticket (triage, nothing to pick) have no repo
and use the route/ship base. The key lives in your `crew.yaml`, never the repo's
own `.crew.yaml`: the vendor is an operator/billing decision, not a property of
the code. `crew run --dry-run` shows the reason (`repo <name> toolchain <x>`),
`crew status --json` reports `route.repos[].toolchain`, and `crew doctor` lists
each repo override.

The legacy `ship.agent: {bin, model, maxThinkingTokens}` block still works and
defines an implicit toolchain named `claude`. A `toolchains:` entry named
`claude` replaces it. Unknown toolchain names, harnesses and tiers fail at load
time (a bad route override drops only that route, with a warning).

### Forcing the subscription login (`auth`)

Crew unsets the billing variables (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`,
`CLAUDE_CODE_USE_VERTEX`, `ANTHROPIC_VERTEX_PROJECT_ID`, `ANTHROPIC_VERTEX_REGION`,
`CLOUD_ML_REGION` and `ANTHROPIC_MODEL`) in a run's shell environment. It cannot reach the `env` block that
the Vertex onboarding wizard writes into `~/.claude/settings.json`, which Claude
Code applies itself. On a machine where your interactive Claude Code bills a
corporate Vertex account but crew's runs should use your personal subscription,
opt in per toolchain:

```yaml
ship:
  toolchains:
    claude:
      harness: claude
      auth: subscription     # inherit (default) | subscription
```

With `subscription`, every launch passes `--settings` with an `env` block that
sets each billing variable to the empty string; `--settings` ranks above user,
project and local settings, so the override wins. `inherit` changes nothing.
`crew doctor` prints the resolved auth per Claude toolchain (`auth: claude:
subscription (settings override)`, or `inherit: vertex from
~/.claude/settings.json`), and a passing `crew selftest` repeats it. Only the
`claude` harness accepts `auth`.

#### `auth: workspace`

```yaml
      auth: workspace        # inherit (default) | subscription | workspace
```

`workspace` sends every model call through the route's Tablation inference
endpoint (`<baseUrl>/api/workspaces/<id>/inference`). The run's
`ANTHROPIC_BASE_URL` is the endpoint and its `ANTHROPIC_AUTH_TOKEN` is the
seat's own agent key; every other provider variable, including any set in the
toolchain's `env:`, is removed, and `--settings` blanks the ones a user settings
file could set (the key itself never goes on argv). The endpoint accepts seat
keys only, so a seat that would fall back to the ship key, or a route that is
not connected, is refused with a `workspace_auth` attention item. When the
endpoint refuses a run because the workspace is past its AI allowance, the role
pauses on that route (`workspace_allowance` attention item, five minutes) and
tries again on its own once a pass finds the allowance open. `crew doctor`
prints the endpoint host per route. Codex and Gemini reject `workspace` at load
time.

Every model call also carries `X-Crew-Ticket` (the ticket the run was planned
against) and `X-Crew-Run` (the run's id) through `ANTHROPIC_CUSTOM_HEADERS` (set in the
`--settings` payload, since a sandbox refuses a newline in an environment value), so
the endpoint's `inference` Agent Log rows name the ticket and run. Those rows
are the accounting for the run: the run's own `crew` row (which carries the same
`run_id`) reports turns but no tokens or cost, and after the run crew sums the
inference rows with that run id into the ticket's counters, so each token counts
once. If the endpoint wrote no row for the run (a server without the Run Id
column) the harness's own totals go to the ticket counters instead.
`crew logbook show` on the run row prints the same call count, tokens and cost.

### Running on Vertex or an API key

The strip above is deliberate, so a Vertex-billed or API-key-billed machine has
to opt back in: variables under a toolchain's `env:` are merged after the strip
and reach every run and `crew selftest`.

```yaml
ship:
  toolchains:
    claude:
      harness: claude
      bin: /opt/homebrew/bin/claude
      env:
        CLAUDE_CODE_USE_VERTEX: "1"
        CLOUD_ML_REGION: us-east5
        ANTHROPIC_VERTEX_PROJECT_ID: my-gcp-project
```

Leave `auth` absent or `inherit`; `subscription` blanks these variables again.
A `ship.toolchains.claude` entry replaces the implicit `ship.agent` block, so
carry `bin` over. `model` and `tiers` may need the model ids your Vertex project
exposes. Credentials must be findable without your shell; see
[What the scheduler sees](#what-the-scheduler-sees).

### Wall-clock limit (`maxRunMinutes`)

Every agent run the daemon spawns has a wall-clock limit: `maxRunMinutes` on the toolchain (default 240; `0` disables it; at most 35791, so write `0` rather than a huge number for no limit), overridable per route with a route-level `maxRunMinutes`. At the deadline the daemon ends the run's whole process group (SIGTERM, then SIGKILL after a few seconds), writes a `run_killed` event (reason `wall-clock`, elapsed time, limit) to the event stream and posts a comment on the ticket naming the limit. The worktree is left untouched and the ticket stays with its seat, so the next run resumes from it, as after any interrupted run.

The deadline is recorded in the run's `.pid` sidecar and `.meta.json`, so a daemon that restarts mid-run and adopts the run still enforces the original deadline. `crew status` shows it on each running seat (`crew status --json` as `deadline`).

### What the scheduler sees

The launchd job (and the systemd unit) carries only `PATH`. Nothing exported in
a shell profile reaches a scheduled run, stripped or not, so credentials must be
found without the shell. For Vertex that means `gcloud auth application-default
login` (the default credentials file needs no variable) or
`GOOGLE_APPLICATION_CREDENTIALS` under `env:`. The same applies to
`OPENAI_API_KEY` for Codex: set it under `env:`, not in a profile.

## Codex

```yaml
ship:
  toolchains:
    codex:
      harness: codex
      bin: codex             # the Codex CLI, logged in with `codex login`
      model: gpt-5.5         # defaults: gpt-5.4-mini (light), gpt-5.5 (standard, deep)
      tiers:
        deep: { model: gpt-5.5, reasoning: high }   # minimal | low | medium | high
      args: []               # appended to `codex exec`
      env: {}
```

A run is `codex exec --json --sandbox <mode> -`, prompt on stdin, with approvals
off (a headless run cannot answer a prompt). `read` (triage) maps to the
`read-only` sandbox. `write` and `edit` run with `danger-full-access`, not
`workspace-write`: that mode keeps every `.git` directory read-only (the
checkout's own included, whatever `writable_roots` or `--add-dir` add), so a
sandboxed seat could neither cut its worktree nor commit, and the escalation
Codex would ask for is auto-rejected under `approval_policy="never"`. `crew
doctor` lists this in the capability matrix; the lane guard and persona are the
backstop, as they are for the Claude adapter's unsandboxed Bash. The tracker MCP is passed per run as `-c
mcp_servers.tablation.*` overrides (`url`, `bearer_token_env_var`, and
`default_tools_approval_mode="approve"`, without which Codex auto-rejects every
MCP call under `approval_policy="never"`), with the key named by `CREW_API_KEY`,
never written. `OPENAI_API_KEY`-style variables are removed from the inherited
environment so the run bills the operator's Codex login; set them under `env:` to
opt in (the scheduler passes only `PATH`; see
[What the scheduler sees](#what-the-scheduler-sees)). Cost is not reported, only tokens.

For a local OpenAI-compatible endpoint, define a
provider in `~/.codex/config.toml` (`[model_providers.local]`, `base_url`,
`wire_api`) and select it with `args: ["-c", "model_provider=\"local\""]` and
the matching `model`; because the args select a non-default `model_provider`,
`provider` is recorded as `local` (it stays `openai` otherwise).

## Gemini CLI

```yaml
ship:
  toolchains:
    gemini:
      harness: gemini
      bin: gemini
      model: gemini-2.5-pro     # tiers default to flash (light) / pro (standard, deep)
```

Runs `gemini -p '' --model <model> --output-format stream-json` (the prompt goes on stdin; `-p ''` only selects non-interactive mode), billed as
`provider: google`. Run `crew connect` first: Gemini has no per-run MCP flag, so
the tracker server is read from `~/.gemini/settings.json` (the same
`mcpServers.tablation` entry `ship.pair: [gemini]` writes, key by `$CREW_API_KEY`
only). Capabilities map to `--approval-mode` / `--allowed-tools`; `crew doctor`
prints what that cannot enforce (no deny list, unrestricted shell, no design
tools, no thinking blocks, no cost or turn count). Gemini billing variables
(`GEMINI_API_KEY`, `GOOGLE_API_KEY`, Vertex settings) are unset at exec so the
operator's Google login is what pays. A tier's `reasoning` is ignored.

The stream mapping was written from Gemini CLI's documented schema; the fixture
is hand-built, not recorded. One real headless run is still owed.

## Running a harness through OpenRouter's Ori

`launcher: ori` runs the harness behind OpenRouter's Ori (`ori claude …`), which
serves the harness against OpenRouter's catalog. Ori is a launcher, not a
harness: the harness's own flags pass through unchanged and `bin` names the
harness as Ori expects it.

```yaml
ship:
  toolchains:
    claude-ori:
      harness: claude
      bin: claude                  # becomes `ori claude -p …`
      launcher: ori
      launcherBin: /opt/homebrew/bin/ori   # optional: Ori is not on the scheduler PATH
      model: anthropic/claude-sonnet-5-5   # OpenRouter catalog id, passed to --model as is
      tiers:
        deep: { model: anthropic/claude-opus-5-5 }
```

- Models are OpenRouter `vendor/model` ids; a persona's explicit `model` is
  accepted as-is behind Ori.
- A run records `provider: openrouter` with the harness (`claude`) and the
  catalog model id. Cost is null unless the harness reports it.
- `crew doctor` checks the Ori binary (`launcherBin`, else `launcher`) against the
  scheduler PATH and prints a caveat line: Ori signs in with an interactive OAuth
  login, and **whether that login is visible to a launchd/systemd job is not yet
  verified**. Run `ori login` as the user the scheduler runs as, then confirm one
  headless run lands in the Agent Log with `provider: openrouter`. If it cannot
  authenticate headlessly, treat Ori as interactive-only. Ori has only been
  exercised in front of the `claude` harness.

## Running a harness against a local oMLX server

`launcher: omlx` runs the harness against oMLX, an
MLX inference server on Apple Silicon, with `omlx launch <harness> --model <model> -- <harness args>`.
Everything after `--` reaches the harness unchanged; `--model` is required because
oMLX would otherwise prompt.

```yaml
ship:
  toolchains:
    local-qwen:
      harness: claude
      launcher: omlx
      launcherBin: /Users/you/.omlx/bin/omlx   # optional: defaults to ~/.omlx/bin/omlx
      model: Qwen3.8-27B-4bit
routes:
  - route: issues/issues
    repos:
      some-repo:
        dir: /Users/you/git/some-repo
        toolchain: local-qwen   # per-repo override: only this repo's tickets run locally
```

- The vendor and the recorded `provider` are `local`; a persona's explicit
  `model` is accepted as-is, and tier maps pass local model ids through.
- The API key lives in oMLX's own settings, never in `crew.yaml`; oMLX hands it to
  the harness itself.
- Crew passes its own `--disallowedTools` to Claude, so oMLX's default `LSP` deny
  would not apply; crew appends `LSP` to the list under this launcher.
- **Codex: do not use this launcher.** `omlx launch codex` rewrites
  `~/.codex/config.toml` (a persistent `model_provider = "omlx"`), which would
  redirect every Codex run on the ship. Use the per-run provider override above.
- `crew doctor` checks the oMLX binary, reads `server.host`/`server.port` and
  `model.model_dirs` from `~/.omlx/settings.json` (nothing under `auth`), probes
  `GET /v1/models` with no key (a 401 is reported as "up, key required") and
  checks the model is present in a model directory.
- Scope the local toolchain with the per-repo override (as above), or a
  route-level `toolchain:` when a whole project should go local, rather than
  making it the ship default: local models vary in tool-call reliability and
  prefill speed.

## Seat resolution: persona vendor, tier and model

A seat's Agents row can carry `vendor`, `tier` and `model` (all optional; a
workspace that predates the columns reads as `standard` / inherit). They choose
the toolchain and the concrete model for that seat's runs:

1. **Toolchain**: the route's `toolchain`, else the ship default. If the persona
   names a `vendor` the default does not serve, the first ship toolchain whose
   vendor matches is used instead. If none matches, the default runs anyway and
   a `warn` event (`step: agent`) names the seat, the vendor and the toolchain
   used. A toolchain's vendor is `openrouter` when its `launcher` is `ori`, `local`
   when it is `omlx`, else its harness's own (`anthropic` for `claude`).
2. **Model**, inside that toolchain: the persona's explicit `model` when it
   belongs to the toolchain's vendor (a mismatch is ignored with a `warn` event,
   never passed through); else the persona's `light` / `deep` tier through the
   toolchain's `tiers:` map; else the toolchain's own `model`, which is its
   `standard` entry. A persona with nothing set, or `standard`, therefore runs
   exactly what the ship configured.
3. **Reasoning**: a tier entry's `reasoning` is the harness's knob. For Claude it
   is the extended-thinking budget and supersedes `maxThinkingTokens` for that
   run. Defaults: `light` 2048, `deep` 16384; override them per entry under
   `tiers:`. For Codex it is the reasoning effort (`minimal`, `low`, `medium`, `high`).

`crew run --dry-run` prints the chain (`resolved: toolchain ← why; model ← why`)
and any warnings. `crew doctor` lists every seat whose persona vendor has no
toolchain on this ship.

## Operator notes during a run

A person responsible for a seat can post a note to a live run from the web. A Claude run on the host started with `--input-format stream-json`: the prompt is the first user message and stdin stays open until the harness reports its final result. When a cycle batch or heartbeat response returns a queued note, crew writes it to the run as `Note from <name> (operator): …` and marks it `delivered`; the agent sees it on its next turn. A harness without streaming input (Codex, Gemini, a sandbox run), a run whose stdin has closed, and a run adopted by a restarted daemon cannot take a note, so it is marked `carried_forward`. At the start of every run crew reads the work item's queued and carried-forward notes into an "Operator notes since the last run" section of the brief, with names and timestamps, and marks them `delivered`. Notes carry the operator's authority within the persona's limits, and the agent acknowledges them in its next text turn.

A new comment on the ticket a live run holds reaches that run too. Each daemon pass, for every run this daemon started that still takes input, crew takes the ticket's comments created after the run started, by someone other than the running seat, that the roster resolves (a seat by `team_member_id`, a person by the server-stamped `created_by_id`), and not yet handed over. It records each as a message on the run's Agent Log row and writes `Comment from <roster name> on <TICKET> at <time>: …` to the run, marked `delivered`. A public reply and a comment with no resolvable identity wait for the next brief. A run that cannot take input gets nothing and nothing is carried forward, because the next brief already shows the comment through the digest. While any run takes input the daemon's pass backoff stays at or below 30 s. If the platform refuses to record the message (403), delivery stays off and the daemon logs why.

## Capability profiles

Seats are granted neutral profiles; each adapter maps them onto its own
permission mechanism.

| profile | seats | meaning |
| --- | --- | --- |
| `read` | triage | read, run commands, call the tracker; no editing tools |
| `write` | QA | also writes throwaway files, but no editing tool |
| `edit` | dev, pair | full editing |
| `edit` + design tools | design | adds skills (no hosted canvas: interactive comps are attached as self-contained HTML) |

Each adapter also declares what it **cannot** enforce; `crew doctor` prints that
for every configured toolchain, next to its binary check and MCP registration.

## Where it shows up

- `crew run --dry-run` prints a `toolchain:` line when a run does not use the
  default `claude` toolchain.
- `crew status --json` carries `ship.toolchain`, `ship.toolchains[]`
  (name, harness, bin, launcher, model) and `route.toolchain`; `ship.agent`
  stays for older crew-macos builds.
- `crew connect` registers the tracker MCP server in each configured
  toolchain's user-level config.
- `ship.pair` lists the harnesses Pair is installed for (`claude`, `codex`,
  `gemini`, `copilot`); `crew connect` / `crew doctor` / `crew disconnect` act on each. See
  GETTING_STARTED §2.7.

## Run identity

Every run records which toolchain, harness and provider produced it, beside `model`:

- the `.meta.json` sidecar and the `agent run finished` event carry `toolchain` (the `crew.yaml` entry name), `harness` and `provider`;
- the Agent Log row carries `harness` and `provider` (not `toolchain`, which is a local config name). A server that predates these fields rejects them with a 400; crew then retries the row without them, so reporting never fails the run;
- `provider` is who serves and bills the model (`anthropic` for the Claude adapter); an adapter defines it via `provider(spec)`;
- `crew logbook list` / `show` print harness and provider beside the model.

Cost is recorded only when the harness reports one (null otherwise; crew carries no price tables), and cache-write tokens only where the harness's usage schema has them (Anthropic's).

## When a toolchain is signed out

A run that ends at its harness's sign-out result is recorded as failed, never as
a success. The ship raises one `toolchain_signed_out` item per toolchain, listing
the seats that use it, and does not start those seats while it is open, including
later in the `crew run` cycle that found it. Seats and repositories on other
toolchains keep working.

Sign in with the command `crew toolchains login <name>` prints. The item clears on
the first run or `crew selftest --toolchain <name>` that passes. The ship also
repeats that self-test itself about every 15 minutes while the item is open, so a
login made in a terminal is noticed without running anything.

