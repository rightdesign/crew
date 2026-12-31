# Attention items and doctor problems

`crew status --json` (`ship.attention`, and each `ships[].attention`) and `crew doctor --json` (`problems`) say, for every entry, what would resolve it and what is stopped while it is open. The `message` describes the condition only; it never tells the reader to run a command. The text output of `crew status` and `crew doctor` prints a hint derived from `remedy` after the message.

## `remedy`

```ts
remedy: { action: RemedyAction; route?: string; repo?: string; role?: string; tool?: string; toolchain?: string; detail?: string; crewUpdate?: 'required' | 'possible';
          command?: string[]; dir?: string; base?: string; remote?: string; ahead?: number; behind?: number; commits?: { sha: string; subject: string }[];
          cause?: PushCause; host?: string }
```

| Action | Meaning |
| --- | --- |
| `sign_in` | The tracker refused or no longer accepts the ship's key, or a person has to sign in. |
| `reconnect` | Rerunning connect for `route` resolves it and needs no input. |
| `pick_seat` | A person has to choose a Crew row for `role` on `route`. |
| `locate_tool` | `tool` is not on the scheduler's path. |
| `vendor_login` | `toolchain` is signed out. |
| `install_scheduler` | The scheduler job is missing, not running or out of date. |
| `needs_admin` | Someone with more rights has to act. `detail` says what, in words that can be passed on. |
| `reconcile_base` | The base in the checkout `dir` has commits the remote lacks. Run `command` (`crew reconcile DIR`): it keeps them on a new `reconciled/` branch and makes `base` level with `remote`. It refuses, changing nothing, when the checkout is on another branch or has uncommitted changes to tracked files. `ahead`, `behind` and `commits` (at most five) describe it. |
| `load_ssh_key` | `host` accepts no SSH key this machine offers (`cause: ssh_key_missing`). |
| `git_sign_in` | git has no HTTPS credential `host` accepts (`cause: https_credential_missing`). |
| `set_forge_token` | `host` has no forge token (`cause: forge_token_missing`). `command` is `crew forge set HOST`. |
| `rotate_forge_token` | The forge token is read-only or refused (`cause: forge_token_read_only` or `forge_token_refused`). `command` is `crew forge rotate HOST`. |
| `none` | It clears by itself, or nothing can be done from here. |

The list is closed, but a later crew may add to it: **a client that meets an action it does not know ignores it, shows the message and offers nothing.**

`detail` is meant to be shown by a client only on `needs_admin`. On every other action it is the terminal user's hint, which may name a command. A `needs_admin` detail names no `crew` command.

`command` is the crew command that resolves the item, as arguments. A client runs it rather than composing git commands.

## `causedBy`

An item may carry `causedBy`, the `key` of another open item that is behind it: a `release_stopped` item names the `base_unsafe` or `push_auth` item of its repository. Absent when the cause is not known.

## `crewUpdate`

A field beside `action`, not a new action: a client that predates it ignores it, which is the same as ignoring an unknown action but keeps the action list closed. It says an update of crew may resolve the item, so a client can offer one without reading the message.

| Value | Meaning | Raised by |
| --- | --- | --- |
| `required` | The condition is known to need a newer crew: a repo contract declares a `minCrewVersion` above the running crew, or the workspace's minimum crew version is above it. | `repo_contract_refused` (declared newer contract), `crew_outdated` |
| `possible` | A refusal a newer crew might not make: the repo contract has an unknown key, which is either a mistake or a setting added by a newer crew. Fixing the file is the other way out. | `repo_contract_refused` (unknown key) |

Absent when updating crew would not help. A client offers an update on `required`, and may offer one alongside "fix the file" on `possible`.

## `blocks`

```ts
blocks?: { scope: 'ship' | 'route' | 'seat' | 'release'; route?: string; role?: string; repo?: string; seats?: { route: string; role: string }[] }
```

`seats` lists every seat stopped when one condition stops several; `route` and `role` are then set only if there is a single one.

`ship`: this ship's work, or a service it runs, is stopped. `route`: tickets of the route are not worked (`repo` narrows it to one repository). `seat`: `role`'s seat takes no runs. `release`: releases are not running (for `repo`, when given). Absent when nothing is stopped.

## `about` and `tickets`

```ts
about?: 'board' | 'ship'
tickets?: string[]
```

`about: 'board'` means nothing on this computer has to change: the cause is on the board. Absent means `ship`. `tickets` lists the tags of the affected tickets, for a client to link to. Both are on attention items in `crew status --json` and on problems in `crew doctor --json`.

| Kind | `about: 'board'` | `tickets` |
| --- | --- | --- |
| `tickets_unplaceable` | only when every ticket is there for having no repository | every ticket it names |
| `repo_unservable` | always | the skipped ticket |
| `project_unworked` (doctor only) | always | the project's open tickets |
| `no_projects` (doctor only) | always | none |

## Other fields

A doctor problem also carries `remedyText`, the terminal hint as one string, for a client that predates the structured `remedy`. It will be removed in a later release.

An item stored by an older crew (on this ship or on another ship's row) reads `remedy: { action: "none" }` with no `blocks` until it is raised again.

## Attention kinds

| Kind | Action | Blocks |
| --- | --- | --- |
| `agent_log_refused` | `sign_in` on a 401; `needs_admin` on a 403; else `none` | |
| `base_stale` | `none` | |
| `base_unsafe` | `reconcile_base` when diverged or ahead; `none` when it cannot fast-forward | `route` (repo) |
| `checkout_failed` | from the cause (see below) | `route` (repo) |
| `ci_run_failed` | `none` | `release` while the version is not live |
| `connect_incomplete` | per step: `needs_admin` for a refused write, a missing table or column, or missing agent rows; `pick_seat` when a person has to choose a row; `sign_in` on a 401 or with no operator; `reconnect` when running connect again can complete it; else `none` | `route`, `seat` or `release` when the missing piece stops it, else nothing |
| `crew_outdated` | `none`; `crewUpdate: required` | `ship` |
| `daemon_start_failed` | when no route can run a pass: `reconnect` for a route that has a key but no resolved ids, else `sign_in` for a route with no readable key; any other start failure `none` | `ship` |
| `disk_full` | `none` | `ship` |
| `deploy_guarded` | `none` | `release` |
| `disk_low` | `none` | `route` (repo) |
| `disk_pressure` | `none` | |
| `docker_missing` | `locate_tool` off the scheduler path; `none` when the daemon does not answer | `ship` |
| `hook_missing` | `locate_tool`; `none` when missing from a sandbox image | `route` for `setup`, `release` for the other hooks |
| `list_truncated` | `none` | |
| `noop_runs` | `none` | |
| `periscope_idle` | `none` | |
| `pr_feedback_unreadable` | `none`; `detail` names the repository the credential must read | |
| `pr_feedback_reply_failed` | `none`; `detail` names the repository whose pull requests the credential must be able to comment on | |
| `pr_feedback_question` | `none`; `detail` links the question on the pull request to answer | |
| `relay_control_unsupported` | `needs_admin` | |
| `push_auth` | `load_ssh_key`, `git_sign_in`, `set_forge_token` or `rotate_forge_token`, by `cause` | `route` (repo) |
| `release_lock_missing` | `needs_admin` when the write is forbidden, else `reconnect` | `release` |
| `release_merge_failed` | `none` | `release` |
| `release_setup_failing` | `none`; `detail` says releasing resumes by itself | `release` (repo) |
| `release_stale` | `install_scheduler` | `release` |
| `release_stopped` | from the cause (see below) | `release` (repo) |
| `repo_contract_newer` | `none` | |
| `repo_contract_refused` | `none`; `crewUpdate` is `required` for a contract that declares a newer `minCrewVersion`, `possible` for an unknown key | `route` (repo) |
| `repo_platform_unreleasable` | `none` | `release` |
| `repo_unservable` | `none` | `route` (repo) |
| `role_parked` | `locate_tool` when the binary is not found, else `none` | `seat` |
| `route_stopped` | from the cause (see below) | `route` |
| `run_failed` | from the cause (see below) | `seat` |
| `sandbox_build_failed` | `none` | `route` (repo) when there is no image yet; nothing while the previous image runs |
| `sandbox_cache` | `none` | |
| `sandbox_leak` | `none` | |
| `self_repair_failed` | `reconnect` when crew's own repair failed; `sign_in` on a 401; `needs_admin` on a 403 (a refused agent key names the capability or what the tracker app lacks); `pick_seat` when a person has to choose a row. A Crew write refused for want of table access is the route's `connect_incomplete` item naming the Crew table instead | |
| `seat_cannot_write` | `needs_admin` | `seat`, or `release` for the release seat |
| `seat_forbidden` | `needs_admin` | `release` |
| `seat_key_unreadable` | `none` | `seat`, or `release` for the release seat |
| `seat_missing` | `pick_seat` | `seat`, or `release` for the release seat |
| `stalled` | `none` | |
| `tickets_unplaceable` | `none`; `detail` says which field is missing | |
| `toolchain_signed_out` | `vendor_login` | `seat`, with every seat that uses the toolchain in `seats` |
| `tracker_interface` | mapping changed: `reconnect`; crew too old, or override ignored: `none`; app too old, not conforming or undeclared: `needs_admin` | `route`; nothing for the undeclared and override notices |
| `tracker_unreachable` | `none`; on `crew doctor`, `sign_in` for a refused key | `route` |
| `tunnel_rejected` | `none` | |
| `workspace_allowance` | `needs_admin` | `seat` |
| `workspace_auth` | `reconnect` when the route is not connected, else `none` | `seat` |
| `worktree_held` | `none` | |

## Ship fault or ticket fault

A failed seat run or release is either the ship's fault, which raises an item, or the ticket's, which stays on the ticket. `classifyFailure` (`src/failure-fault.ts`) is the one place that decides:

| Cause | Action |
| --- | --- |
| Disk full | `none` |
| A command that is not found | `locate_tool` |
| git credentials refused | `none` |
| The tracker answers 401 | `sign_in` |
| The tracker answers 403 | `needs_admin` |
| Invalid configuration | `none` |

A network error or a 5xx raises nothing here (`tracker_unreachable` covers an outage). In the output of a release hook only the first three count, because everything else it prints is the ticket's own code. Lines that only quote such a fault (test report lines, indented dumps and diffs, quoted strings) do not count either. An unrecognized failure stays on the ticket for a seat run, and raises an item when it escapes the release phase or a route's cycle, since no ticket owns it.

- `push_auth` is one per repository. The poll probes each checkout's push hourly, and every five minutes while the item is open; `crew doctor` (not `--json`) probes too. A failure that is not a refusal, such as no network, neither raises nor clears it.
- `connect_incomplete` is one per route and step. It clears when a later `crew connect` completes the step, or when a cycle sees the row, seat or link in place.
- `crew periscope up` on a route that stores no Pair seat raises `connect_incomplete` for step `seat:pair`, blocking the `pair` seat: `reconnect` when connecting would store one, `pick_seat` when no Crew row (or more than one) is linked to the Pair agent, `needs_admin` when the workspace has no Pair agent. A cycle stores the seat itself when exactly one Crew row of this ship is linked to the Pair agent; several are a `self_repair_failed` item (`pick_seat`).
- `run_failed` clears when a run of that seat gets through.
- `release_stopped` clears when a release of the repository gets past the stop or nothing is waiting for one. It covers a release sandbox that cannot start, a contract that cannot be read from the mirror, a `pipeline` release with nothing to read, a primary checkout that blocks a release for two cycles or more, a release checkout that cannot be cut, a refused push, and a release hook this ship cannot run. A hook that exits 127 raises `hook_missing` alone, not both.
- `release_setup_failing` is raised when the `setup` hook fails two releases running on this ship, with the count and the last lines of the hook's output; it clears at the next setup that passes. Nothing waiting to be released does not clear it.
- `checkout_failed` clears once the checkout exists.
- `route_stopped` clears on the route's next good cycle.
- A `crew connect` that gets through also clears the route's `agent_log_refused`, `route_stopped`, `run_failed` and `release_stopped` items whose remedy is `sign_in`, since they only said the key was refused. Each is raised again if the key is still refused.
- `tickets_unplaceable` is one per route and names the verified tickets no release here can take; it clears when none remain.

Conditions that do not stop a seat or a release (sweeps, heartbeats, comments and ticket writes that failed, periscopes and passengers) stay log lines.

## Doctor problem kinds

`crew doctor --json` also repeats each open attention item above as a problem, with the same `remedy` and `blocks`.

| Kind | Action | Blocks |
| --- | --- | --- |
| `base_unsafe` | `reconcile_base` when diverged or ahead, else `none` | `route` (repo) |
| `connect_snapshot_stale` | `reconnect` | |
| `daemon_not_installed` | `install_scheduler` | `ship` |
| `daemon_not_running` | `install_scheduler` | `ship` |
| `daemon_unreadable` | `none` | |
| `docker_daemon_down` | `none` | `ship` |
| `git_unrunnable` | `locate_tool` | `ship` |
| `hook_missing` | `locate_tool`; `none` when missing from a sandbox image | `route` for `setup`, `release` for the other hooks |
| `intel_hook_syntax` | `none` | |
| `intel_prerequisite_missing` | `locate_tool` | |
| `managed_git_identity` | `none` | `ship` |
| `managed_runtime_default` | `none` | |
| `map_file_missing` | `none` | |
| `no_projects` | `none` | `route` |
| `operator_missing` | `sign_in` | |
| `operator_row_missing` | `reconnect` | |
| `operator_row_no_user` | `reconnect` | |
| `periscope_duplicate_live` | `none` | |
| `periscopes_table_missing` | `needs_admin` | (hosting periscopes only) |
| `persona_avatar_upload_failed` | `none` | |
| `preview_hook_missing` | `none` | |
| `preview_host` | `none` | (hosting periscopes only) |
| `preview_host_unresolvable` | `none` | |
| `project_unworked` | `none` | |
| `release_note` | `none` | |
| `relay_control_unsupported` | `needs_admin` | |
| `repo_config_invalid` | `none` | `route` (repo) |
| `repo_missing_checkout` | `none` | `route` (repo) |
| `repo_row_overridden` | `none` | |
| `repo_contract_min_version` | `none`; `detail` names the `minCrewVersion` to declare | |
| `repo_row_setting` | `none` | |
| `role_cap_above_ship_cap` | `none` | |
| `route_no_api_key` | `sign_in` | `route` |
| `route_not_connected` | `reconnect` | `route` |
| `runtime_dir_missing` | `needs_admin` | `ship` |
| `sandbox_cache_unlabeled` | `none` | `ship` |
| `sandbox_cache_unmirrored` | `none` | `route` (repo) |
| `sandbox_cache_workspace_mismatch` | `none` | `ship` |
| `sandbox_store_unwritable` | `none` | `route` (repo) |
| `seat_cannot_read_issues` | `needs_admin` | `seat`, or `release` for the release seat |
| `seat_cannot_write` | `needs_admin` | `seat`, or `release` for the release seat |
| `seat_missing` | `pick_seat` | `seat`, or `release` for the release seat |
| `stale_bundle` | `none` | `ship` |
| `style_guide_build_failed` | `none` | |
| `test_gate_red` | `none`; the release test gate failed on the same head, shown until a run passes, a later release tag supersedes it, or the head is replaced on the base | `route` (repo) |
| `tracker_unreachable` | `sign_in` for a refused key (401), else `none` | `route` |
| `tunnel_dead` | `none` | |
| `tunnel_rejected` | `none` | |
