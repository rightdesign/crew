# Changelog

All notable changes to `@tablation/crew`. Versions are the `version` field in
`package.json`.

## How this file is maintained

Nobody edits this file or bumps `package.json` on a ticket branch. Each ticket
branch records, in its own commit message, a `Bump: patch|minor` trailer
(never `major`, that stays a manual call) and one or more `Changelog: <line>`
trailers worded as they should read here, each with its ticket reference.

Each cycle the release phase (`release.mode: ci_auto` in `.crew.yaml`)
squash-merges every verified ticket, then in one following commit adds one
`## [x.y.z] — YYYY-MM-DD` section here (newest first, a bullet per
`Changelog:` line across the batch) and bumps `package.json`, sized by the
largest `Bump:` in the batch. It pushes `main` and the annotated `v<x.y.z>`
tag; the tag triggers `.github/workflows/publish.yml`, which publishes to npm.

## [0.210.8] — 2026-12-31

- When a ship has no Pair row to use, `crew periscope up` now says to add one and link it to the Pair agent, instead of offering a reconnect that cannot fix it (CREW-5172)

## [0.210.7] — 2026-12-31

- A route that has no Pair seat stored now picks up this ship's Pair row on its next cycle, and a failed `crew periscope up` raises a reconnect item instead of only logging an error (CREW-5171)

## [0.210.6] — 2026-12-23

- A server restart that answers 502, 503 or 504 no longer raises "route stopped" or "releases stopped"; crew backs off and retries as for any outage (CREW-5083).

## [0.210.5] — 2026-12-23

- A post-run hand-off check the board could not answer is now retried until it can run, and never removes a worktree when it runs late (CREW-5065).
- A hand-off check that fails because the board is unreachable is now retried until it completes, and the ticket records that it ran late, instead of being silently skipped (CREW-5065).

## [0.210.4] — 2026-12-23

- QA now asks for the pull request review when a hand-off did not, its brief says when no review was requested for the commit under test, and a failed review step is posted on the ticket (CREW-5061).

## [0.210.3] — 2026-12-22

- CREW-5040 Pull requests crew opens for review are now ready for review instead of drafts, so Copilot reviews them; `prReview.draft: true` keeps them as drafts.

## [0.210.2] — 2026-12-22

- CREW-5044 Pull request reviews and feedback are read again: GitHub had been refusing crew's query as too large. A review that cannot be read is now reported as unreadable, with the reason, instead of as not arrived.

## [0.210.1] — 2026-12-22

- CREW-5018 Attention items and doctor findings now say when they are about the board rather than this computer (about: "board"), and name the affected tickets.

## [0.210.0] — 2026-12-22

- CREW-5015 The push access check uses the checkout's own SSH settings, so a repository with a deploy key in core.sshCommand is no longer reported as refused.

## [0.209.3] — 2026-12-22

- `crew doctor` no longer reports a red release test gate after the work has since been released or the failing commit replaced, and says when the gate last failed (CREW-5017)

## [0.209.2] — 2026-12-21

- In a hybrid project, a ticket handed back for a merge conflict or a failed release gate is now assigned to the dev seat, or the design seat when it needs design, so a lane picks it up (CREW-5012)
- CREW-5013 A pull request feedback round on a needs-design ticket is now worked by the design lane as the round section says, instead of conflicting with the lane's own brief.

## [0.209.1] — 2026-12-21

- A pull request feedback round on a needs-design ticket in a hybrid project now goes to the design seat instead of being left where neither lane picks it up (CREW-5011).

## [0.209.0] — 2026-12-21

- CREW-5009 A ticket sent back from review is picked up by the design or dev lane you assign it to.

## [0.208.0] — 2026-12-21

- `crew status` (and `--json`) now says, for each ticket under review with a pull request, why no feedback round has started (CREW-5010)
- A ticket whose pull request feedback waits for a person's approval now says so once, naming the reviewers and what releases them (CREW-5010)
- In a repository that merges its own work, hybrid tickets under review now get feedback rounds even when nothing else is waiting to release (CREW-5010)

## [0.207.2] — 2026-12-21

- CREW-5005 In a hybrid project, a ticket assigned to one ship's seat is now checked and turned into a pull request by that ship, and another takes over only if it stops checking in.
- CREW-5006 The `pr` and `merged` hooks now receive `CREW_TICKET_TAG`, the ticket's tag (or its `issue_id` when it has none), so a pull request body can name the ticket as people know it. `CREW_TICKET` is unchanged.

## [0.207.1] — 2026-12-21

- CREW-5007 A ship whose seat keys were minted before they named the seat's own Crew row now gets new keys on its next cycle or sync, so events it writes show its own seat; where that cannot happen, status and doctor name the commands to rotate them.

## [0.207.0] — 2026-12-20

- CREW-5004 A forge host can read its token from the GitHub CLI (`source: gh`), so a ship where `gh` is signed in needs no separately stored token.

## [0.206.0] — 2026-12-19

- CREW-5000 A labeled automatic-mode ticket now waits at reviewing after QA verifies it, and the crew merges it only once Copilot approves the verified commit.

## [0.205.0] — 2026-12-19

- CREW-4980 A verified ticket in a hybrid project on a GitHub repo now gets a pull request and moves to In Review instead of being merged by the crew.

## [0.204.0] — 2026-12-18

- CREW-4967 Overlap detection now holds a ticket only when a trial merge at push finds a real conflict, and asks its operator whether to hold or continue; a shared file no longer holds a start. A ship on an older crew writes pushes with no trial result, so its tickets are neither held nor asked.

## [0.203.0] — 2026-12-18

- CREW-4966 Footprint holds are now off unless a repository sets release.footprintHolds: true; a shared file no longer holds a start by default, and tickets already parked for one are released. A ship on an older crew keeps holding in a repository that has not opted in until it updates.

## [0.202.1] — 2026-12-18

- CREW-4964 A release publishes to npm only after its binaries are built, and a re-run of a failed release completes it.

## [0.202.0] — 2026-12-18

- CREW-4963 A refused repo contract with an unknown key says updating crew may fix it and carries a `crewUpdate` hint for clients, and `crew doctor` warns when a contract uses a key newer than its `minCrewVersion` and names the value to declare.

## [0.201.2] — 2026-12-17

- The daemon no longer starts a second run on a ticket while an earlier run on it is still working or finishing (CREW-4954).
- CREW-4954 The daemon no longer starts two runs on the same ticket at once.

## [0.201.1] — 2026-12-17

- `crew status` shows a ticket it has passed over by its tag instead of `ISSUE-123` (CREW-4929)
- `crew log`, `crew watch` and release, pull request and hand-off messages name a ticket by its tag (`CREW-123`) instead of `ISSUE-123` when it has one (CREW-4929)

## [0.201.0] — 2026-12-17

- `route:` in crew.yaml may name only the workspace and loads as `workspace/issues` (CREW-4930).
- Wherever a command takes a route, `workspace` alone now means `workspace/issues` (CREW-4930).

## [0.200.6] — 2026-12-17

- Pull request review now selects tickets by label when the Issues labels column links to a Labels table (CREW-4928).

## [0.200.5] — 2026-12-16

- A ship now returns a ticket held by another ship only when its own run's agent key made the hand-off; a write it cannot attribute is left alone (CREW-4923).
- CREW-4923 A ship no longer bounces another ship's valid hand-off as its own stray hand-off.

## [0.200.4] — 2026-12-16

- CREW-4903 crew doctor now lists a repository whose release test gate is failing.

## [0.200.3] — 2026-12-16

- CREW-4902 A release lock lost while the deploy hook is running is now reported when the hook ends, so the operator knows two deploys may have overlapped.

## [0.200.2] — 2026-12-16

- CREW-4899 The test and build gate failure alerts name the repository and no longer suggest a bare crew doctor that a multi-route ship refuses.
- CREW-4900 crew doctor no longer warns that several ships may release a local or integrate repository; it notes it, and warns only when the board has no Locks table.

## [0.200.1] — 2026-12-15

- CREW-4880 Tickets filed by a Grill-Me session carry the Needs design flag, true only for new interface elements or significant changes to existing ones, so interface work from an Epic reaches the design lane.

## [0.200.0] — 2026-12-15

- CREW-4875 A route can open a draft pull request per ticket at hand-off, have an automated reviewer (GitHub Copilot) review it before QA's verdict, and close it after the release, switched on by a route setting and ticket labels.

## [0.199.0] — 2026-12-14

- CREW-4859 A ship syncs the workspace's personas and skills itself when crew's own files change, instead of waiting for `crew agents sync`; `autoSyncAgents: false` turns it off.

## [0.198.1] — 2026-12-13

- CREW-4848 The documentation describes unattended handling of named automated reviewers' pull request feedback, including how to turn it on for Copilot.

## [0.198.0] — 2026-12-13

- CREW-4847 The dev lane judges an automated reviewer's feedback items itself, declining with a posted reason or asking a person when it cannot decide, and the crew tells the ticket's Operator about each question.

## [0.197.0] — 2026-12-13

- CREW-4853 A "Running a Pattern" skill (trigger `pattern`) runs a project's pattern as an epic and tickets after one approval, and can draft a new pattern from a description.
- CREW-4855 A lane's brief carries the pattern its epic is a run of: background, inputs, the step order with the ticket's step marked, and that step's instructions.

## [0.196.0] — 2026-12-13

- CREW-4846 A feedback round takes the items of a repository's named automated reviewers without waiting for approval, at most three such rounds per pull request.

## [0.195.0] — 2026-12-13

- CREW-4851 The work tracker interface (now 1.10) declares optional Patterns, Pattern Steps and Pattern Inputs tables and the epic and ticket columns a pattern run uses; a workspace without them behaves as before.

## [0.194.0] — 2026-12-13

- CREW-4845 A repository can list automated reviewers under feedback.autoReviewers in .crew.yaml; their pull request feedback gets its own automated standing

## [0.193.5] — 2026-12-11

- CREW-4763 The design lane's allowlist and skill describe only tools it has; an interactive comp is attached as one self-contained HTML file beside the PNG.

## [0.193.4] — 2026-12-10

- CREW-4727 Covers the new deploy guard attention kind in the remedy test.

## [0.193.3] — 2026-12-10

- CREW-4721 A repository whose base branch is master (and has no main) is now detected as such when no base is configured, instead of assuming main.

## [0.193.2] — 2026-12-09

- CREW-4684 The docs now describe pull request feedback: who can approve an item, how a round runs, the `feedback.enabled` and `feedback.quietMinutes` settings, the GitHub username column on the Crew table and how a team adopts it.
- CREW-4690 The crew repository now pins Node 24.24.0 (.nvmrc, CI workflows via .nvmrc, sandbox image).

## [0.193.1] — 2026-12-09

- CREW-4683 The crew replies on the pull request for each item it changed in a feedback round, naming the pushed commit; a refused reply is reported and retried and never holds the ticket.

## [0.193.0] — 2026-12-09

- CREW-4682 The dev lane works a pull request feedback round: it changes, answers or leaves each approved item; the crew posts its answers on the pull request, and a round with no commit goes back to review without a QA run.

## [0.192.0] — 2026-12-09

- CREW-4681 The crew starts a feedback round when a person-approved review comment sits on a ticket's pull request past a quiet period; set feedback.enabled or feedback.quietMinutes in .crew.yaml to opt out or change the wait.

## [0.191.0] — 2026-12-09

- CREW-4680 The crew can read a GitHub pull request's feedback and work out which items a person assigned to the project has approved, declined or disagreed on; nothing acts on it yet.

## [0.190.0] — 2026-12-09

- CREW-4678 Added the optional GitHub username column (github_login) to the Crew table contract and a lookup naming the person who may approve pull request feedback on a ticket; without the column nothing changes.

## [0.189.18] — 2026-12-09

- A run that moved to another ticket now receives that ticket's comments and counts as live on it for the worktree sweep and periscope up (CREW-4674).

## [0.189.17] — 2026-12-09

- CREW-4667 `crew status` answers in seconds on a ship with many repositories: base-branch fetches run together with a time limit, and `--json --no-tracker` does no network work.
- CREW-4671 The test hook runs at most four test files at once, so a busy ship no longer times out the git-heavy release tests.
- CREW-4675 `crew status` names a run that moved to another ticket by the claimed record's tag, never by a third ticket the run only mentioned.
- Tickets that agents file or comment on are now named by their tag as a clickable [[TAG]] link instead of showing both the tag and the ISSUE- id (CREW-4676).

## [0.189.16] — 2026-12-09

- CREW-4663 The sandbox image build for `intel: serena` no longer fails at the bridge's language prompt; it answers with empty lines, so the warm tree's main language is indexed.

## [0.189.15] — 2026-12-09

- `crew status` now names the ticket a live run has claimed, instead of the one it started on, until the run ends (CREW-4646).

## [0.189.14] — 2026-12-09

- `crew status` no longer waits forever on a tracker that does not answer: after 8 seconds it prints what the ship knows and says the tracker could not be read (CREW-4538).

## [0.189.13] — 2026-12-09

- That includes a refused-key `release_stopped` item, so releases no longer show as stopped after a successful sign-in (CREW-4536).
- A `crew connect` that gets through now clears the route's `agent_log_refused`, `route_stopped` and `run_failed` items that asked for a sign-in; they are raised again if the key is still refused (CREW-4536).

## [0.189.12] — 2026-12-09

- The release docs also say that a fix for a red base can be missed when a broken branch's failure reads the same as the base's (CREW-4519).
- The release docs now say that when a hook's output varies, a fix for a red base beside one broken branch can be missed, and that a fix pushed on the failure alert's ticket is still found (CREW-4519).

## [0.189.11] — 2026-12-09

- The `intel: serena` symbol service starts again with Serena 2.1.0, including for repositories that commit no `.serena/project.yml` (CREW-4520).
- A triage run now uses its own ticket's repository and toolchain, so it no longer starts on a toolchain another role just found signed out (CREW-4521).

## [0.189.10] — 2026-12-09

- A config with no `ship.agent.bin` now finds `claude` on the ship's PATH instead of looking for it in the config directory (CREW-4554).

## [0.189.9] — 2026-12-09

- `crew daemon start`, `stop`, `restart` and `crew reload` now refuse to act on the scheduler's daemon from a foreign HOME or under a config other than the installed unit's, as `crew uninstall` does (CREW-4516).

## [0.189.8] — 2026-12-09

- `crew ports` and `crew reap` now see tickets numbered 1000 to 9999, and the symbol service listens on 10000 plus the ticket number so it keeps working past ticket 5535 (CREW-4515).

## [0.189.7] — 2026-12-08

- `crew doctor` no longer says it will store a release seat that the next cycle would not take; it says which rows qualify, or that a person has to choose between them (CREW-4494).
- `crew status --json --no-tracker` shows ticket tags instead of ISSUE-nnn, and run events and run metadata carry a new `ticketTag` field (CREW-4504).

## [0.189.6] — 2026-12-08

- Running `crew connect` again after it stops for a choice reuses the release seat's Crew row instead of creating another one (CREW-4486).

## [0.189.5] — 2026-12-08

- A release no longer treats a ticket as merged or shipped because another commit's body mentions it (CREW-4497).

## [0.189.4] — 2026-12-08

- When no route can run a pass, the `daemon_start_failed` item now offers `sign_in` (no readable API key) or `reconnect` (no resolved ids) for the route, instead of `none` (CREW-4565).

## [0.189.3] — 2026-12-08

- CREW-4505 `crew connect` no longer prints the API key when the OS keychain refuses to store it.
- `crew status` and `crew status --json` still report this ship's attention items for a route whose key or resolved ids are gone, exiting 0 and saying why the tracker was not read (CREW-4533).

## [0.189.2] — 2026-12-08

- `crew toolchains login <name> --json` now reports `hostable` and `opensBrowser`, so a client can send Gemini's login to a terminal and avoid opening the sign-in page twice (CREW-4550).

## [0.189.1] — 2026-12-08

- `crew status` and `crew status --json` still report this ship's attention items when the tracker refuses a route's key or cannot be reached, and say the tracker read failed (CREW-4483).

## [0.189.0] — 2026-12-08

- `crew connect <route> --sign-in` replaces one workspace's refused key without signing the others out, and `--json` asks which Crew row to use when a seat is ambiguous (CREW-4482).

## [0.188.4] — 2026-12-08

- `crew run` no longer starts another seat, or claims its ticket, on a toolchain it has just found signed out (CREW-4481).

## [0.188.3] — 2026-12-08

- The text to pass on to an admin for a missing Periscopes table, or a seat that cannot read the tracker, no longer tells the reader to run a crew command (CREW-4479).

## [0.188.2] — 2026-12-08

- `crew drop` keeps a ticket's pushed branch when another commit on the base only mentions the ticket (CREW-4472).

## [0.188.1] — 2026-12-08

- Each ticket now has a single symbol service folder, and it is removed whenever crew removes the ticket's worktree (CREW-4448).

## [0.188.0] — 2026-12-08

- A ship whose setup hook keeps failing now stands down from the release lock for a growing interval and raises an attention item, so another ship can release (CREW-4447).
- A release no longer builds every branch one at a time when the failure is the machine's: the base is re-checked first, and the search for a fix to a failing base takes far fewer runs (CREW-4447).

## [0.187.4] — 2026-12-08

- `crew install`, `uninstall` and `disconnect --reset` no longer touch scheduler jobs when run under another HOME or against a different config than the installed jobs use, and an installed job now runs the config it was installed with (CREW-4438).

## [0.187.3] — 2026-12-08

- `crew ask`, `footprint`, `unassign` and `worktree` now exit with one line naming the board when it does not answer or refuses a write, instead of a stack trace (CREW-4437).

## [0.187.2] — 2026-12-08

- `crew reap` and `crew periscope up` no longer stop an unrelated program that happens to be listening on a ticket's port; `up` now says which process holds it (CREW-4432).

## [0.187.1] — 2026-12-08

- CREW-4429 A conflict with a ticket released alongside it is now handed back with advice to merge the updated base, so the fixed branch merges cleanly next time; if that release never reached the base, the ticket stays verified and is retried.

## [0.187.0] — 2026-12-08

- CREW-4041 A seat that gets its key after `crew connect` could not issue it is no longer listed as having none.

## [0.186.0] — 2026-12-08

- CREW-4039 What `crew connect` could not set up now stays listed in `crew status` (and arrives as `attention` events under `--json`) until a later connect or cycle completes it.

## [0.185.1] — 2026-12-08

- CREW-4476 The release clone no longer runs git's background maintenance, and a ticket branch it fails to fetch is now reported instead of silently left out.

## [0.185.0] — 2026-12-08

- CREW-4038 Crew now repairs its own bookkeeping during a cycle (seat links, release seat, operator link, ship key, tracker mapping, repository list) instead of asking for a reconnect; `crew status --json` lists recent repairs as `ship.repairs`.

## [0.184.0] — 2026-12-08

- CREW-4037 A one-shot `crew run` reports a route or seat it cannot start, and a missing release tool is reported once

## [0.183.0] — 2026-12-08

- CREW-4040 A signed-out AI toolchain now shows as one `toolchain_signed_out` item listing the seats it stops; they are skipped until it is signed in, `crew toolchains login --json <name>` says how, and `crew selftest --toolchain <name>` confirms it.

## [0.182.0] — 2026-12-08

- CREW-4035 `crew status --json` and `crew doctor --json` now say, for every item, what would resolve it (`remedy`) and what it stops (`blocks`); messages no longer tell you to run a command, and the terminal output prints that hint after them.

## [0.181.23] — 2026-12-08

- CREW-4436 No user-visible change: two tests that failed on a heavily loaded machine no longer do.

## [0.181.22] — 2026-12-08

- CREW-4442 Fixed a flaky release-sandbox test that could fail the test gate when git's background maintenance repacked its fixture mid-build. No user-visible change.

## [0.181.21] — 2026-12-08

- CREW-4401 `crew drop` now deletes the pushed branch of a released ticket whose commit names only its tag, and with the board unreachable no longer deletes a branch because another ticket's number is on the base.

## [0.181.20] — 2026-12-08

- CREW-4388 `crew periscope up` now starts and cleans up the symbol service under the same ticket number `periscope down` removes it by, so nothing is left behind when a ticket's tag number differs.

## [0.181.19] — 2026-12-08

- CREW-4425 No user-visible change; adds tests that `crew worktree` reuses an existing worktree when the branch template puts the slug after the number (fixed in 0.181.13).

## [0.181.18] — 2026-12-08

- CREW-4386 A stray untracked file no longer stops a checkout's base refresh, and a base that cannot be refreshed is reported on the ship.

## [0.181.17] — 2026-12-08

- CREW-4382 `crew doctor` now reports a route it cannot read from the tracker (not connected, no API key, request failed) and finishes its other checks instead of exiting with a stack trace.
- CREW-4424 Removing a worktree no longer kills an unrelated process just because it listens on one of the ticket's ports.

## [0.181.16] — 2026-12-08

- CREW-4419 A release no longer repeats another ticket's changelog line or version bump after a branch merged that ticket's branch to resolve a conflict.

## [0.181.15] — 2026-12-08

- CREW-4416 Fixed an intermittently failing test of the worktree sweep; no change to how crew behaves.

## [0.181.14] — 2026-12-08

- CREW-4381 `crew unassign NNN` and `crew drop NNN` no longer read the ticket number as a route name; on a ship with several routes they find the route whose board has the ticket.
- CREW-4417 A branch name containing a slash now cuts one worktree folder beside the checkout instead of a nested one.

## [0.181.13] — 2026-12-08

- CREW-4399 With `{slug}` ahead of the ticket number in a branch template, crew no longer takes another ticket's branch or worktree for this one.

## [0.181.12] — 2026-12-07

- CREW-4380 `crew drop` and `crew periscope` accept a ticket's display tag, and no longer act on an unrelated ticket whose issue number matches it.

## [0.181.11] — 2026-12-07

- CREW-4377 When a release gate fails, a test path printed relative to a monorepo package now matches the changed file it refers to; a path that could mean several files blames nobody.

## [0.181.10] — 2026-12-07

- CREW-4376 Hooks, agents and `crew doctor` find Homebrew tools: `/opt/homebrew/bin` is on the runtime PATH when it exists, without listing it in `ship.extraPath`. Existing installs need no step; it applies when they run the new version.
- A crew process stopped while recording a run no longer leaves that run unnoticed after restart (CREW-4378)

## [0.181.9] — 2026-12-07

- CREW-4374 `crew worktree`, `footprint`, `ask` and `unassign` find a ticket by its display tag even when the tag's number differs from its `issue_id`, and refuse a bare number that names two tickets.
- CREW-4375 Sending a note to a live run, and reading its stream, now works on a ship whose route name has an organization prefix.

## [0.181.8] — 2026-12-07

- No user-visible change: a release test no longer fails on a busy machine (CREW-4370)
- When a release gate fails in a test suite with named projects, the failing test file is now read from the output and used to find the branch that broke it (CREW-4371)

## [0.181.7] — 2026-12-07

- CREW-4365 The flaky-gate alert now quotes the failing blocks of the test output instead of its passing tail, and names the test file the runner reports.

## [0.181.6] — 2026-12-06

- Epic statuses keep updating in a workspace with hundreds of epics; the epic sync no longer sends one oversized request (CREW-4304)

## [0.181.5] — 2026-12-06

- The style guide document now shows measure and icon rule values kept in the token's Value column (CREW-4298)

## [0.181.4] — 2026-12-06

- The Stranded Verified notes now name the ticket as a wiki-link too (CREW-4296)
- Ticket numbers in the crew's activity messages are now links to the ticket (CREW-4296).

## [0.181.3] — 2026-12-05

- `crew doctor` now reports release readiness when a repository ends up with release.mode integrate or external and a deploy hook from different places, since that hook never runs (CREW-4273)

## [0.181.2] — 2026-12-05

- CREW-4288 The attachment recipe in the agent brief now uses a record URL that resolves instead of returning 404.

## [0.181.1] — 2026-12-05

- `crew footprint`, `crew ask` and `crew sync` now run without a route on a ship with several routes, and the footprint step in the dev brief names its route (CREW-4270)
- CREW-4284 Two crew tests that failed once under load (daemon refusal with a disabled route, release re-run after a failed CI run) now allow for a slow machine.

## [0.181.0] — 2026-12-05

- Crew now records on a repository's Repos row (`settings_overridden`) which app settings its `.crew.yaml` overrides, so the Issues app can mark those fields (CREW-4265)

## [0.180.0] — 2026-12-05

- CREW-4266 A repository that sets `docs.styleGuideCopy` (or `style_guide_copy_path` on its Repos row) now gets one ticket whenever the committed copy is missing or older than its style guide, and the new `crew style-guide REPO [--write]` command prints the guide or writes the copy and its images into a ticket worktree.
- CREW-4272 A ship's release.tag without a tagPattern now derives the tag search pattern from that tag instead of leaving it at v*.
- CREW-4276 A passenger-sync-daemon test no longer fails intermittently under a loaded full run; its servers bind to 127.0.0.1 only (test-only change).
- Fixed a latent source of flaky failures in the passenger and periscope MCP tests, where another program on the same port could answer a test's request (CREW-4285)

## [0.179.1] — 2026-12-05

- CREW-4271 The work tracker reference now records that the optional roles crew.projects and projects.archived were added under interface 1.6 and are first listed with version 1.7.

## [0.179.0] — 2026-12-05

- A repository can follow a style guide from the Issues app: crew assembles it into a document in its state directory and tells every lane seat working that repository to read it before changing or reviewing anything a person sees (CREW-4263)

## [0.178.0] — 2026-12-05

- CREW-4262 A project marked archived in the tracker is no longer worked: no lane starts its tickets and crew files nothing against it, until the flag is cleared.

## [0.177.2] — 2026-12-05

- A setting stated in a repository's .crew.yaml now wins over the ship's even when it states the default (including `changelog: false` and `tag: false`), and a setting the file leaves out, such as `release.mode` or `release.versionFiles`, now falls to the ship; run `crew doctor` after upgrading if a ship sets release or branch values (CREW-4268)

## [0.177.1] — 2026-12-05

- `crew doctor` now notes, per repository, each setting where its `.crew.yaml` overrides a different value on its Issues app Repos row, naming both values and which is in effect (CREW-4264)

## [0.177.0] — 2026-12-05

- CREW-4261 A seat assigned to projects now takes tickets only from those projects, in every lane. Some workspaces filled a seat's Projects field by hand while it did nothing, so before upgrading check each seat's Projects list: add any project the seat should keep working, or clear the list. The first cycle after upgrading logs one line naming each restricted seat and its projects.

## [0.176.0] — 2026-12-05

- A repository's settings can be set on its Repos row in the Issues app; the repository's .crew.yaml and the ship's settings still win, and crew doctor names any value it cannot accept (CREW-4260)

## [0.175.10] — 2026-12-04

- CREW-4240 `crew doctor` now raises an attention item, with its remedy, when this machine's operator is missing, its Crew row is gone or the row has no User, so tickets filed here would carry no Operator; `crew connect` says the same.

## [0.175.9] — 2026-12-04

- CREW-4241 A leaked ticket lock is reclaimed reliably even when the file's timestamp reads slightly ahead of the clock, which also fixes a flaky test.

## [0.175.8] — 2026-12-04

- CREW-4232 Tickets filed by crew, a seat or a Pair session now name this machine's operator in the new Operator field, when the tracker has it and the operator's Crew row has a User; `crew doctor` reports the column.

## [0.175.7] — 2026-12-04

- CREW-4218 A branch that fails the release gate a second time with a different check is handed back to the dev lane with the new output instead of being parked for a person, and an escalation alert says the lane may push the fix to the named branch.

## [0.175.6] — 2026-12-04

- CREW-4216 A claim write that fails (a 502 during a release) no longer leaves its ticket locked for the ship; a lock the daemon leaked is taken over once no run works the ticket.
- CREW-4217 A role that finds nothing runnable on one route no longer starves the same role on another route of the same ship.

## [0.175.5] — 2026-12-04

- CREW-4215 A release no longer stalls when the gate fails on the base by itself and the fix is a verified branch the batch had left out; a repeatedly failing capped batch now lets the other branches have a turn.

## [0.175.4] — 2026-12-03

- CREW-4172 A building run is no longer handed an in-progress ticket that is waiting on a person's review or planning answer, so accepted tickets behind it are worked.

## [0.175.3] — 2026-12-03

- CREW-4160 `crew run` and `crew run --fleet` now back off and bounce a dev or design ticket whose run changed nothing, as the daemon does.

## [0.175.2] — 2026-12-03

- CREW-4159 crew worktree names a worktree <checkout>-<branch>, as the digest does, and reap, ports, the brief and doctor agree with it.

## [0.175.1] — 2026-12-03

- CREW-4155 A person's reply on a ticket parked to them now wakes the lane that asked, and the lane resumes it.

## [0.175.0] — 2026-12-02

- CREW-4142 A repository can list additional projects, and a ticket from one of them gets a worktree named with its own project's prefix; `crew repos list` shows them.

## [0.174.3] — 2026-12-02

- CREW-4098 A hybrid ticket that no ship holds now goes to the operator when a seat parks it or QA verifies it, instead of to the person who filed it.

## [0.174.2] — 2026-11-24

- CREW-4072 A hung git call in a periscope's MCP server now fails after 60 seconds instead of freezing the server.

## [0.174.1] — 2026-11-24

- CREW-4071 The Install and Getting started pages link the Crew disk image download instead of the removed zip.

## [0.174.0] — 2026-11-23

- CREW-4026 The release phase creates a missing release lock row itself, and a refused create shows as a ship attention item instead of a log line asking for `crew connect`.

## [0.173.2] — 2026-11-23

- CREW-4034 A flaky test in the release gate (a freed loopback port taken by a parallel test file) no longer fails the periscope port probe tests.

## [0.173.1] — 2026-11-23

- CREW-4023 The control API's GET /status accepts ?tracker=0 and answers the light document with no tracker request, so a remote ship can be watched cheaply.

## [0.173.0] — 2026-11-23

- CREW-4019 `crew status --json --no-tracker` makes no tracker request on a route that declares repositories; the area worktree prefix is left out of that light read.
- CREW-4021 A run's sidecar and Recent runs now name a ticket by its project tag (TABL-4009) instead of its ISSUE-nnn key.

## [0.172.1] — 2026-11-23

- CREW-4016 The poll no longer rereads the whole open ticket list every few seconds; it reads what changed since the last poll and the full list once a minute.

## [0.172.0] — 2026-11-22

- CREW-2290 release.mode: pipeline for repos whose pipeline deploys to QA and a person releases production; tickets go released to QA, then deployed when production reports their commit

## [0.171.1] — 2026-11-21

- CREW-3922 A route connected before the app declared its interface now picks up the questions part (and other mapped tables) from the app's declaration without `crew connect`, so `crew ask` no longer silently writes nothing.

## [0.171.0] — 2026-11-21

- CREW-3914 `crew connect` adds a missing route to an existing crew.yaml, disabled, instead of printing it for pasting.

## [0.170.0] — 2026-11-21

- CREW-3915 `crew routes available [--json]` lists the tracker apps you can reach that this machine has no route for, without starting a sign-in.

## [0.169.6] — 2026-11-21

- CREW-3912 `crew connect <workspace>` uses a key that belongs to that workspace, reuses a sibling project's key, or asks for a sign-in, instead of sending another workspace's key.

## [0.169.5] — 2026-11-21

- CREW-3910 A verified branch that conflicts on merge is now handed back in the same release cycle instead of failing the same three ways every cycle.

## [0.169.4] — 2026-11-21

- CREW-3887 Messages, generated files and published docs no longer cite internal ticket ids, and a test keeps them out.

## [0.169.3] — 2026-11-21

- CREW-3885 The Issues template shapes fixture no longer lists the deleted Resolved on formula column.

## [0.169.2] — 2026-11-21

- CREW-3876 The compiled crew binary no longer fails the passenger sync-daemon lifecycle, the git lock wait or crew daemon start with "SharedArrayBuffer is not defined"; the build now checks the synchronous sleep on each compiled binary.

## [0.169.1] — 2026-11-21

- CREW-3875 `crew install` and `crew uninstall` no longer ask for a route name on a ship with several routes, and the "two crew installs" refusal now names both copies and the exact command for each remedy.

## [0.169.0] — 2026-11-21

- CREW-3872 A failing release batch over the isolation limit shrinks instead of giving up, the next batch is capped until a release ships, and isolation bisects.

## [0.168.0] — 2026-11-21

- CREW-3874 A repo contract can declare `minCrewVersion`, so a crew older than the contract keeps serving the repository, ignoring keys it does not know in safe groups and naming the upgrade it needs otherwise.

## [0.167.0] — 2026-11-21

- CREW-3865 A release can run its build gate beside its test gate (`release.parallelGates`), off by default.

## [0.166.0] — 2026-11-21

- CREW-3864 A release no longer rebuilds the primary checkout unless the repo sets `release.rebuildPrimary`, and when it does the rebuild runs after the tickets are stamped and the release lock is released.
- CREW-3868 A release now starts the next one for the same repo straight away when tickets became verified while it ran, instead of waiting for the release timer.
- CREW-3869 A test or build hook can exit 86 to tell a release its failure will not pass on a rerun, so the gate skips the rerun and goes straight to finding the culprit branch.
- CREW-3870 A running release now renews its board lock, so a second ship no longer starts the same release after 20 minutes, and a release that has lost the lock does not push or deploy.

## [0.165.2] — 2026-11-20

- CREW-3811 The release seat holds a verified ticket while the release merges and ships it, and gives it back on a failed merge or a later-cycle stamp.
- CREW-3812 The Release agent has a robot avatar, uploaded by `crew agents sync` like the lane personas' faces.

## [0.165.1] — 2026-11-20

- CREW-3775 Release gate hand-backs quote the output lines naming the failing file, say only what the gate established, and give a repeat failure on an unchanged commit one more lap before parking.

## [0.165.0] — 2026-11-19

- CREW-3774 A release build that fails on the base alone no longer blames or bounces verified branches, files one alert, and no longer spawns a duplicate fix.

## [0.164.4] — 2026-11-19

- CREW-3760 A run's banner and other messages name a ticket by its Issue Tag, matching the digest.

## [0.164.3] — 2026-11-18

- CREW-3689 An idle crew member no longer shows the last ticket it worked on as its current issue.

## [0.164.2] — 2026-11-18

- CREW-3686 The hand-off guard repairs a worktree on a misnamed branch itself when the contract branch is only behind, and parks a ticket with a diagnosis instead of repeating the same bounce.

## [0.164.1] — 2026-11-18

- CREW-3646 A coordinating parent rolls up, and a footprint-parked ticket names its files, when a child or blocker is closed at an app-mapped status such as closed_obsolete.
- CREW-3648 `crew status --json` tags each run with its own route's ticket prefix, so FINC-157 no longer reads as TABL-157 when two routes share an issue number.

## [0.164.0] — 2026-11-18

- CREW-3642 A ticket blocked by one closed as obsolete is released from its park when the workspace maps that status as resolved; unmapped workspaces behave as before.

## [0.163.2] — 2026-11-18

- CREW-3645 A failed `crew connect` (and other one-shot commands) is logged under its own step and the route it was given, not as a poll error on the first route.

## [0.163.1] — 2026-11-18

- CREW-3643 Tracker interface notices are kept per route, so an undeclared app on a multi-route ship raises one standing item instead of a warning every cycle.

## [0.163.0] — 2026-11-18

- CREW-3638 The work tracker interface (now 1.3) lets the generated key roles be computed fields and asks for a file field for attachments, so the Issues app can declare it.

## [0.162.0] — 2026-11-18

- CREW-3633 The work tracker interface is now version 1.2 and adds optional roles for ticket description, needs planning, repository details and a crew member's workspace membership.

## [0.161.0] — 2026-11-18

- CREW-3588 A seat parking a ticket for a person's answer can also write the question as a record with proposed answers (`crew ask`), on an app that maps the work tracker interface's optional questions part (1.1); apps at 1.0 are unchanged.

## [0.160.0] — 2026-11-18

- CREW-3579 Crew publishes the work tracker interface (1.0) and reads the tracker app through the mapping it declares; connect and doctor report conformance, and a nonconforming or unreadable-version app stops claims with an attention item.

## [0.159.3] — 2026-11-17

- CREW-3563 The test hook's per-test timeout is 300s instead of 90s, so a heavily loaded machine no longer fails a release on a test that passes on rerun.

## [0.159.2] — 2026-11-17

- CREW-3558 A seat now asks its question plainly, asks for a reply in a comment, and parks a ticket again when it comes back unanswered

## [0.159.1] — 2026-11-16

- CREW-3475 The ci_run_failed ship attention item now carries the failing run's URL and whether the release is blocked as structured `ci` fields, in `crew status --json` and the Ships row.

## [0.159.0] — 2026-11-16

- CREW-3452 A member key that cannot sync personas and skills is reported as information, not a missing capability, unless the workspace has no persona rows.
- CREW-3470 The release phase checks the CI runs for the commit and tag it pushed, and reports a failed run instead of waiting out the timeout

## [0.158.3] — 2026-11-16

- CREW-3446 A help flag after a literal -- is passed through, not treated as a help request.

## [0.158.2] — 2026-11-16

- CREW-3468 The connect tests force the key store's outcome on every host, connect names the store it used, and ticket branches now run the suite on Linux before release.

## [0.158.1] — 2026-11-16

- CREW-3469 The docs site builds again after an unescaped placeholder in CONTRACT.md broke it, and the test suite now builds the docs so the same mistake fails on the branch.

## [0.158.0] — 2026-11-16

- CREW-3453 Lanes keep seeing actionable tickets and hold answers on boards with more than 500 open tickets; the poll pages its ticket and comment reads and fetches only what a lane can act on.

## [0.157.3] — 2026-11-16

- CREW-3451 `crew connect` on a route crew.yaml already has now reports what it did (seats, resolved ids) instead of printing a placeholder block to paste, and a new route's block carries only real values.

## [0.157.2] — 2026-11-16

- CREW-3449 A seat whose Crew row was deleted is now reported by `crew status`, `crew doctor` and the run cycle, with a `crew connect` remedy, instead of silently never picking up work.

## [0.157.1] — 2026-11-16

- CREW-3448 `crew connect` finds each seat by its Agent link instead of its name, so renamed seats are matched and a row named for a role is no longer mistaken for a seat.

## [0.157.0] — 2026-11-16

- CREW-3444 A lane's brief now includes the active Map behind a ticket's epic, or says there is none or that the seat cannot read it, so tickets citing "Map v1 §N" no longer send lanes searching the repository.

## [0.156.1] — 2026-11-16

- CREW-3389 `crew agents sync` reports a deleted Crew seat instead of failing with a 404 stack trace.

## [0.156.0] — 2026-11-15

- CREW-3387 Tickets that would change the same files as work already in flight now wait for it, with nothing to configure; the dev lane declares a footprint, `pushed` events record changed paths, and `crew status` lists waiting tickets.

## [0.155.0] — 2026-11-15

- CREW-3386 The right of way for a ticket handed back for a merge conflict now also holds when only one other branch is verified.

## [0.154.1] — 2026-11-15

- CREW-3384 A ticket built on a branch with the wrong name is now renamed to its contract name at hand-off, so QA and the release can find it; stranded-verified notes list near-miss branches.

## [0.154.0] — 2026-11-14

- CREW-3359 `crew projects add` creates a Projects row; `crew repos add` offers to create the first project and `crew doctor` flags a tracker with none.

## [0.153.1] — 2026-11-13

- CREW-3332 crew repos add names git's error when git refuses a folder (ownership, permission, broken .git) instead of saying it is not a checkout; crew doctor flags a git that cannot run.

## [0.153.0] — 2026-11-13

- CREW-3329 Tool events in the mapped stream carry the call's arguments as detail and description.

## [0.152.4] — 2026-11-13

- CREW-3326 `crew connect` no longer creates a duplicate seat Crew row when a seat's row was renamed.

## [0.152.3] — 2026-11-13

- CREW-3327 Fixed a flaky sandbox-runner test that failed the release test gate under load.

## [0.152.2] — 2026-11-13

- CREW-3318 The crew state folder no longer grows without bound: old event logs and run streams are swept on every fleet release, and ship.stateMaxBytes (default 2 GB) caps what is kept.

## [0.152.1] — 2026-11-13

- CREW-3323 `crew status` shows a running agent's ticket by its tag (TABL-3321) instead of its issue id (ISSUE-3321).

## [0.152.0] — 2026-11-13

- CREW-3310 `crew repos prompt` prints the repository setup prompt, the docs site serves it as raw text at /repo-setup-prompt.md, and the adopt skill shares its procedure instead of restating it.

## [0.151.3] — 2026-11-12

- CREW-3307 A hand-off bounce note is always delivered (shortened to fit, or posted as a comment), and a bounce whose note cannot be delivered leaves the ticket at fixed instead of looping the seat.

## [0.151.2] — 2026-11-12

- CREW-3300 Conflict hand-back, pending hand-off, release and blocked-sweep messages name a ticket by its Issue Tag instead of its Issue ID.

## [0.151.1] — 2026-11-12

- CREW-3286 The crew CLI's remaining error and warning messages (daemon, connect, repos, sandbox, periscope, reload, selftest, inbox) go through the same output path as the rest and end with a suggested next command; confirmations show under --verbose.

## [0.151.0] — 2026-11-12

- CREW-3285 `crew run` at a terminal prints the decision line and one outcome line when the run ends (handed off, parked, or failed with a suggested next command); `crew poll` and `crew release` show decisions and exceptions, with bookkeeping under `--verbose`.

## [0.150.2] — 2026-11-12

- CREW-3274 crew doctor now reports a stale connect snapshot (a table the workspace has but the snapshot lacks) instead of claiming the table is missing, and --fix refreshes it.

## [0.150.1] — 2026-11-12

- CREW-3284 `crew install` and `crew uninstall` report one line per job that changed, or a single line when every job is unchanged; the rest shows under `--verbose`.

## [0.150.0] — 2026-11-12

- CREW-3272 crew doctor leads with what needs attention and ends with a verdict; the full report moves under --verbose
- CREW-3280 `crew status` now prints about a dozen lines by default (what is running, what needs attention once, the five newest tickets waiting on you); `--verbose` shows the configuration and full lists.

## [0.149.6] — 2026-11-12

- CREW-3276 Tests for the relay control probe's failure classifications (no user-visible change).
- CREW-3279 The binary build now verifies the compiled binary can launch another copy of itself.
- CREW-3281 Fixed a flaky test gate: the SIGINT-during-agent test now signals only once the agent is running, not after a fixed 1.5 s sleep (no user-visible change).

## [0.149.5] — 2026-11-12

- CREW-3270 `crew connect` with a key whose identity has no workspace memberships now says so and suggests minting a key inside a workspace, instead of exiting silently.

## [0.149.4] — 2026-11-12

- CREW-3275 A ship whose Docker daemon is down keeps its relay tunnels and control URLs up, raises one docker_missing item, and `crew doctor` reports the cause once with the remedy.

## [0.149.3] — 2026-11-12

- CREW-3277 Test adjustment for the self-launch helper.

## [0.149.2] — 2026-11-12

- CREW-3273 Runs by seat keys now finalize their Agent Log row and ticket spend counters again; a refused report names the request instead of blaming the key's role.

## [0.149.1] — 2026-11-12

- CREW-3267 `crew agents sync` / `crew skills sync` show rows already in sync as one line (all under `--verbose`), and several command errors now end with a suggested fix.

## [0.149.0] — 2026-11-12

- CREW-3266 `crew` output is terse by default; routine progress shows under `--verbose` and `crew sync` summarizes its series

## [0.148.0] — 2026-11-11

- CREW-3258 A ticket's optional `crew_assisted` column is set when a Dev or QA run starts on it; `assistedRoles` on a route changes which roles count.

## [0.147.0] — 2026-11-11

- CREW-3255 Crew records a web link to a ticket's pushed branch (`branch_url`) and its pull request (`pr_url`), discovering pull requests a person opened.

## [0.146.2] — 2026-11-11

- CREW-3254 Fixed a flaky release test gate (worktree-sweep live-run test) caused by comparing the test process's real start time with 'now'.

## [0.146.1] — 2026-11-11

- CREW-3250 A route poll that fails on a transient tracker outage (connection drop, 502/503/504) is now logged as a warning instead of an error.

## [0.146.0] — 2026-11-11

- CREW-3249 The control API can leave a note for an idle or paused seat (POST /seats/<role>/notes); the seat's next run reads it in its brief.

## [0.145.0] — 2026-11-11

- CREW-3248 `crew status --json` run entries now include `notes`, `previewUrl` and `lastEvent.question`.

## [0.144.0] — 2026-11-11

- CREW-3247 The status snapshot now reports each live run's ticket title, latest text excerpt and past-deadline state, and each seat's last run and outcome, for the macOS menu.

## [0.143.4] — 2026-11-11

- CREW-3054 crew connect now prints the server's own message after an HTTP error status, and no longer sends Ships kind/instance_class values the workspace's type has no option for (it names the missing option instead).

## [0.143.3] — 2026-11-11

- CREW-3239 Relay tunnel warnings in doctor for a workspace the ship no longer serves are now cleared on the next passengers cycle instead of staying open indefinitely.
- CREW-3241 In a hybrid project, a ticket held by a ship is handed back to that ship's operator when QA verifies it or a lane parks it, instead of to the person who filed it.

## [0.143.2] — 2026-11-11

- CREW-3236 A checkout whose built bundle is out of date now says so in crew --version, on stderr for other commands, and in crew doctor.
- CREW-3237 `crew daemon start` on macOS no longer fails with "Load failed: 5" when the unit is already loaded; it reports the real state and why a daemon did not stay up.
- CREW-3238 `crew daemon` on a multi-route ship starts when the first route in crew.yaml is disabled but another is enabled, and a refused start is now reported as a ship attention item instead of exiting silently.

## [0.143.1] — 2026-11-11

- CREW-3235 A hybrid-project ticket that QA verifies is reassigned to the person it returns to (the acceptor, else the filer, else the operator) instead of becoming unassigned and disappearing from their board.

## [0.143.0] — 2026-11-10

- CREW-3220 A release gate hook that fails once and passes on an immediate rerun no longer hands a branch back; the flake is filed as a ticket, and the escalation after a second hand-back says whether the two failures were the same test and whether they touch the branch's files.

## [0.142.6] — 2026-11-09

- CREW-3204 A worktree the sweep refuses now appears as a "Worktree held" ship attention item only after it stays refused across two sweeps or ten minutes, and a worktree with a live run is left alone without a hold.

## [0.142.5] — 2026-11-09

- CREW-3181 Lane personas now sync a fixed stock robot avatar per function instead of an initial disc.

## [0.142.4] — 2026-11-09

- CREW-3182 Lane agents now use @-mentions in comments when they need a particular person's attention.

## [0.142.3] — 2026-11-09

- CREW-3176 Fixed a flaky sync daemon test that could answer 404 on GET /activity and block a release.

## [0.142.2] — 2026-11-09

- CREW-3177 The lane skill carries a single pre-hand-off re-read step instead of two overlapping ones.

## [0.142.1] — 2026-11-09

- CREW-3175 A release-blocked or build-failed alert on a CI-mode repository now closes itself when a later release passes that stage.

## [0.142.0] — 2026-11-08

- CREW-3170 A new comment on a ticket a live agent run holds now reaches that run within about 30 seconds, framed with the commenter's roster name; public replies and unresolvable authors still wait for the next brief.
- CREW-3172 A lane re-reads its ticket's comments before hand-off and acts on anything that arrived during the run.

## [0.141.1] — 2026-11-08

- CREW-3171 The last step before a lane hands a ticket on is now re-reading its comments and mentions, and acting on anything new from a hold.

## [0.141.0] — 2026-11-08

- CREW-3144 A seat that parks a ticket on a question now addresses the person who accepted it (falling back to the filer, then the ship operator, then no one by name) instead of always the operator.

## [0.140.0] — 2026-11-08

- CREW-3119 The control API accepts notes for a live run (`POST /streams/<run>/messages`), and `crew status --json` runs report `acceptsInput` and `agentLogId`.

## [0.139.0] — 2026-11-08

- CREW-3117 Persona avatars ship beside each persona brief (lane-<role>.png|svg) and `crew agents sync` uploads them, leaving hand-set images alone; a failed upload is a `crew doctor` warning.
- CREW-3118 A note posted to a live Claude run now reaches the agent on its next turn; runs that cannot take input carry the note forward into the next run's brief.

## [0.138.0] — 2026-11-07

- CREW-3084 Sandbox runs receive their repository's environment from the lease payload and the tokens message, scoped to runs for that repository and never logged.
- CREW-3116 Agent runs now appear in the platform's Agent Log while they run, with the seat that ran them, instead of only after they end.

## [0.137.11] — 2026-11-07

- CREW-3104 The release phase looks at a verified branch's `.crew.yaml` when deciding whether this ship may release a repository, so a branch that changes `platform` to include this ship can be released by it; a repository no ship can release now raises an attention item and a doctor problem.

## [0.137.9] — 2026-11-07

- CREW-3103 `crew status` now shows the route's own advancing poll watermark instead of the legacy shared one.
- ISSUE-3100 Two routes on one ship no longer clear each other's stalled attention items or share a poll watermark, which re-announced the same stalled ticket every cycle.

## [0.137.8] — 2026-11-07

- CREW-3100 Two routes on one ship no longer clear each other's stalled attention items or share a poll watermark, which re-announced the same stalled ticket every cycle.
- CREW-3101 A design run that posts its design and sets needs_review is no longer reported as a run that changed nothing.

## [0.137.7] — 2026-11-07

- CREW-3099 A ticket awaiting a person's review or planning answer no longer raises a stalled item or a crew:stalled comment.

## [0.137.6] — 2026-11-07

- CREW-3085 New "Adopt Repository Contract" skill guides the crew in writing and verifying a repository's .crew.yaml.

## [0.137.5] — 2026-11-07

- CREW-3064 A daemon that cannot start now raises a `daemon_start_failed` ship attention item and an error event, and sleeps between identical failures so the unit's relaunch no longer floods the scheduler log; `crew status` still shows it when the route's key is missing.

## [0.137.4] — 2026-11-07

- CREW-3067 A passenger container for a workspace whose name contains a colon (or comma) now starts instead of failing with "invalid spec: too many colons".

## [0.137.3] — 2026-11-07

- CREW-3065 crew doctor now shows whether the daemon is running (pid, or exit code and last scheduler log line) and no longer says a dead daemon is waiting for its agents.

## [0.137.2] — 2026-11-07

- CREW-3063 `crew daemon` serves every enabled route when none is named, so the unit `crew install` writes starts on a ship with two or more routes

## [0.137.1] — 2026-11-07

- CREW-3062 The triage seat now fills in a blank project or repo when it can be determined, and otherwise parks the ticket for planning instead of accepting it.

## [0.137.0] — 2026-11-06

- CREW-3059 With `ship.relayPreviews` on, `crew periscope up` opens a relay tunnel for the preview and records a public `https://<slug>.<relay domain>` link that works until the periscope ends

## [0.136.1] — 2026-11-05

- CREW-3057 The lane policy now tells seats that a refused compound command is refused for its denied part only, so they drop that part and re-run the rest instead of parking the ticket.

## [0.136.0] — 2026-11-03

- CREW-3028 A new Periscope skill lets a chat message starting with "periscope" open a live preview of a named issue as Pair, pinning the host if one is named.

## [0.135.1] — 2026-11-03

- CREW-3022 docs: POST /periscopes issue field.
- CREW-3023 `crew agents sync` turns on "Available in chat" for the Pair persona row on create, and on an existing row only while it was never set.
- CREW-3041 `crew deprovision` on a retired managed ship now moves its Crew seats and Ships row to the trash instead of leaving them in the workspace.

## [0.135.0] — 2026-11-03

- CREW-3019 Skill files can declare a trigger phrase and a persona, which skill sync writes to the Agent Skills row.
- CREW-3020 The Grill-Me skill handles group threads: only the person who started the interview decides promotion, and the Map link is offered with the activation question.

## [0.134.0] — 2026-11-03

- CREW-3038 A sandboxed run's Agent Log row is posted when the run starts and updated when it ends, so its per-call rows fold under it while it runs.

## [0.133.2] — 2026-11-03

- CREW-3037 A second ship no longer starts a ticket another ship is engaged on, and a run whose ticket was closed or re-claimed ends without a push.

## [0.133.1] — 2026-11-03

- CREW-3036 The sandbox policy also lets runs write the /opt/crew/cache tool cache.

## [0.133.0] — 2026-11-03

- CREW-3021 A sandbox build cut short by a daemon reload restarts on the next pass, a failure with an empty log is retried at once, and doctor tells a stale image from a missing one.
- CREW-3034 Sandbox ships remove docker containers that belong to no live run and count them in attention, report disk use at 85% and stop starting runs and image builds at 95%, and label every sandbox with its role, ticket and run.

## [0.132.2] — 2026-11-03

- CREW-3033 The hand-off guard on a sandbox ship verifies the pushed branch against the remote, and no longer warns "could not check the hand-off" after a run whose clone was deleted with its sandbox.

## [0.132.1] — 2026-11-03

- CREW-3013 The sandbox cache volume is always created with its OpenShell labels before anything mounts it, and `crew doctor` flags an unlabeled volume as a blocker naming `crew sandbox cache --reset`.
- CREW-3032 A sandbox ship now starts a run from the ticket repository's recorded sandbox image, and refuses a ticket whose repository declares sandbox: but has no image, instead of running it in the ship layer.

## [0.132.0] — 2026-11-03

- CREW-3014 A sandbox ship no longer runs a declared repository in the bare crew layer before its image is built, recognizes an image from an interrupted build, and backs off, then bounces, a ticket whose runs keep ending with nothing pushed or handed off.

## [0.131.1] — 2026-11-03

- CREW-3010 Sandbox ships read sandbox.warm files from the repository mirror, so images are built with their lockfile; an unreadable warm declaration is logged.

## [0.131.0] — 2026-11-03

- CREW-2993 Merge main into the branch (no further user-visible change).
- CREW-3008 The ship control API (and so the relay's control path) serves GET /diagnostics, a redacted allow-listed diagnostic bundle for a managed ship.

## [0.130.7] — 2026-11-03

- CREW-3007 On a sandbox ship, crew doctor no longer raises hook_missing for hook binaries absent from the host PATH; it checks them inside the repository's sandbox image and names the image and the sandbox: declaration to fix.

## [0.130.6] — 2026-11-03

- CREW-2994 Fix Linux ships never keeping a relay tunnel: the passengers systemd unit now sets KillMode=process (run `crew install` to update), and `crew doctor` warns when it does not.
- CREW-3006 The daemon's select step also skips the host checkout on a sandbox ship.

## [0.130.5] — 2026-11-03

- CREW-2998 Sandboxed runs under workspace auth start again: the ticket and run headers travel in the settings payload instead of a multi-line environment variable.
- CREW-3005 A standalone (compiled) crew no longer registers a broken git credential helper, so host-side clones of private repositories on a managed ship authenticate again; `crew doctor` now runs the registered helper and reports one that fails.

## [0.130.4] — 2026-11-03

- CREW-3001 `crew provision` now sets ship.relayHttpPort from the lease payload, so a managed ship reports a relay URL on the port the relay actually serves.

## [0.130.3] — 2026-11-03

- CREW-2995 Sandbox image builds no longer fail on a 443-only host whose base image has no CA bundle.

## [0.130.2] — 2026-11-02

- CREW-2991 Managed ships no longer report a missing forge token for a host whose token was delivered at provision or rotation; a git lookup that finds no token still records the miss.

## [0.130.1] — 2026-11-02

- CREW-2984 `crew deprovision` revokes live seat keys named for the ship even when the state directory lost them, and removes every `crew-sandbox/*` image.

## [0.130.0] — 2026-11-02

- CREW-2980 A run with auth: workspace attributes its model calls to the ticket and run, and the ticket's token and cost counters and `crew logbook show` total those calls once.

## [0.129.1] — 2026-11-02

- CREW-2937 crew install and other systemctl --user callers default XDG_RUNTIME_DIR and the session bus address when unset; crew doctor reports a missing runtime directory

## [0.129.0] — 2026-11-02

- CREW-2940 A managed ship releases integrate and ci_* repositories from a sandbox over a shallow mirror-fed clone, with the gate hooks run inside it, and doctor/status read hooks from the mirror.

## [0.128.3] — 2026-11-02

- CREW-2942 `crew provision` sets `ship.cloneScheme: https` on a managed ship, so its first checkout is cloned over HTTPS instead of timing out on SSH.
- CREW-2943 On Linux the daemon unit restarts after a clean exit, so `crew reload` and self-upgrades no longer leave the ship without a daemon; `crew reload` starts a stopped unit and `crew doctor` flags one.

## [0.128.2] — 2026-11-02

- CREW-2935 A pooled instance connects its routes against the platform URL without the pool URL's trailing `/api`, so a lease no longer fails with 404.

## [0.128.1] — 2026-11-02

- CREW-2952 `crew status --json` now reports a periscope's current last activity and expiry when the daemon's idle pass refreshes it.
- CREW-2973 Sandbox images set pnpm_config_store_dir, so the pnpm store warmed at build time is the one a sandbox's offline `pnpm install` reads.

## [0.128.0] — 2026-11-02

- CREW-2970 The brief and the acceptance-bounce comment carry a ready-to-fill Acceptance checklist, and Agent Log runs record handoff_bounces (sortable with `crew logbook list --bounces`).

## [0.127.10] — 2026-11-02

- CREW-2965 Sandbox cache refresh authenticates through an inline git credential helper instead of http.extraHeader, so GitHub accepts it and the token stays out of git's argument list.

## [0.127.9] — 2026-11-02

- CREW-2968 Sandbox runs now see the crew layer's environment (PNPM_HOME, npm_config_store_dir, XDG_CACHE_HOME), so `pnpm install --offline` finds the warmed store.

## [0.127.8] — 2026-11-02

- CREW-2966 The sandbox cache volume is labeled for the OpenShell `default` workspace, so a fresh sandbox ship mounts it; `crew doctor` reports a volume labeled for another workspace.

## [0.127.7] — 2026-11-02

- CREW-2964 Sandboxed runs clone from the cache volume's root-owned mirror instead of failing with "dubious ownership", and sandbox preparation errors now carry git's first fatal line.

## [0.127.6] — 2026-11-02

- CREW-2963 A seat whose role cannot write the hand-off fields is now a doctor blocker, and a refused hand-off holds that role with an attention item instead of re-running the ticket every cycle.

## [0.127.5] — 2026-11-02

- CREW-2962 The hand-off guard checks the Acceptance checklist against every comment the seat posted during the run and hands a bounced ticket back to the building seat, so a hybrid ticket is no longer stranded on QA's seat.

## [0.127.4] — 2026-11-02

- CREW-2960 Sandbox image builds rewrite every Ubuntu apt source (including arm64's ports.ubuntu.com) to https, so 443-only hosts can build on arm64 too.

## [0.127.3] — 2026-11-02

- CREW-2961 A sandbox ship's cache refresh works with a token-only forge entry, and a failing refresh now shows in `crew sandbox cache`, the attention item and `crew doctor`.

## [0.127.2] — 2026-11-02

- CREW-2958 A run that ends at the harness's sign-out error (an expired Vertex or claude.ai login) is now logged as an error, releases its ticket hold, pauses the role and raises a `signed_out` attention item naming the fix; `crew selftest` prints the same remedy.

## [0.127.1] — 2026-11-02

- CREW-2955 `crew provision` now gives a managed ship's user a git identity (the ship's name and crew@tablation.dev) so its commits no longer fail with "Committer identity unknown"; `crew doctor` flags a managed ship without one.
- CREW-2957 The crew repository declares its own sandbox (Node 24.19.0, pnpm 11.22.0, warmed pnpm store) so a sandbox ship can build and test it.

## [0.127.0] — 2026-11-02

- CREW-2956 A sandbox ship builds the crew layer itself and runs every repository in it, so a repository with no `sandbox:` section still has git and Claude Code inside its sandbox.

## [0.126.12] — 2026-11-02

- CREW-2954 The release phase no longer reports a failed squash-merge or commit that is not a conflict as a merge conflict; the ticket stays verified, the ship shows an attention item (cleared by the next clean merge), and a checkout with no git identity gets a ship-local one.

## [0.126.11] — 2026-11-02

- CREW-2947 Sandbox names fit the OpenShell gateway's 19-character limit, and crew doctor probes a gateway with a crew-shaped sandbox name.
- CREW-2950 Seat keys are now minted with the seat's own Crew row id, so event-log bylines name the right ship's seat; keys minted earlier pick it up on the next seat-key rotation.

## [0.126.10] — 2026-11-02

- CREW-2946 A sandboxed run clones the ticket's own repository, so a provisioned ship can start runs and a multi-repository route no longer clones the wrong repository.
- CREW-2948 The sandbox policy's model route now covers Claude Code and node under /opt/crew/bin, where the crew layer installs them, so a sandboxed run's model calls are no longer denied.

## [0.126.9] — 2026-11-02

- CREW-2944 crew provision now links the personas and mints any missing seat keys before it starts the daemon, and reports 'seat keys: N minted' (and fails if one cannot be minted), so a host wiped and provisioned again from a lease starts its first run without a hand 'crew agents sync'.

## [0.126.8] — 2026-11-02

- CREW-2939 A relay too old for the control-path forward no longer takes the passengers tunnel down; the ship raises a relay_control_unsupported attention item and crew doctor reports it.

## [0.126.7] — 2026-11-02

- CREW-2938 A managed ship with no primary checkouts no longer fails the release phase on a missing directory every pass; it reads each repository's release mode from the mirror, logs one line per repository, and its connect mints the release seat's key.

## [0.126.6] — 2026-11-02

- CREW-2930 A periscope listening only on the IPv6 loopback is now reported as serving, and crew periscope list and crew status use the same probe.

## [0.126.5] — 2026-11-02

- CREW-2932 The relay tunnel offers only the ship's own key, so a ship with an ssh-agent no longer loses its slug to a conflict; crew doctor and ship attention report a tunnel the relay keeps refusing.

## [0.126.3] — 2026-11-02

- CREW-2928 A repository with a refused .crew.yaml is skipped at daemon start instead of crash-looping every lane on the ship.

## [0.126.2] — 2026-11-02

- CREW-2927 A release.versionFiles entry that is not a JSON document is refused at config load and in crew doctor, naming the file and hooks.bump.

## [0.126.1] — 2026-11-02

- CREW-2925 The first release of a new repository runs under the .crew.yaml its first ticket adds, and a verified ticket already merged onto an untagged base is released and stamped instead of waiting forever.

## [0.126.0] — 2026-11-02

- CREW-2924 Sandbox runs on a `hooks.intel: serena` repository start with a symbol cache the host keeps per mirror on the sandbox cache volume, so only the branch's changed files are re-indexed.

## [0.125.0] — 2026-11-02

- CREW-2922 Sandbox lane runs get the `code` server: the bridge and the symbol service run inside the sandbox, started lazily by the bridge.

## [0.124.0] — 2026-11-02

- CREW-2915 Sandbox images carry the Serena symbol service and its language servers for repositories that declare `hooks.intel: serena`.

## [0.123.1] — 2026-11-02

- CREW-2921 `crew worktree` now starts a repository's `hooks.intel: serena` service (seeded from the main checkout's index) instead of running the word `serena` as a command, and no longer starts a bridge for the `typescript-lsp` flavor.

## [0.123.0] — 2026-11-02

- CREW-2919 `hooks.map` may now name a Markdown file such as `docs/REPO_MAP.md`, which crew reads as the repository map instead of running a command; `crew repos check` and `crew doctor` report it.

## [0.122.0] — 2026-11-02

- CREW-2912 Lane runs on a repository declaring `intel` get a crew-owned `code` stdio bridge that carries the worktree's symbol service into the session once `crew worktree` has started it.

## [0.121.0] — 2026-11-02

- CREW-2916 `hooks.intel: typescript-lsp` gives Claude runs the harness's LSP tool for a repository's TypeScript and JavaScript files, through a crew-generated language-server plugin.

## [0.120.0] — 2026-11-02

- CREW-2914 `hooks.intel` accepts the flavor names `serena` and `typescript-lsp`; `serena` runs a crew-managed Serena symbol service per worktree, seeded from an index of the main checkout.

## [0.119.0] — 2026-11-02

- CREW-2880 A periscope is now served through a crew proxy that injects the point-at-it inspector and writes the drop file itself, so a repository only needs the source-attribute transform; `periscope.inspector: repo` opts out.

## [0.118.0] — 2026-11-02

- CREW-2879 The Agent Log records how many searches and symbol lookups a run made before its first edit, and how long that took; `crew logbook list --before-edit` surfaces the worst searches.

## [0.117.1] — 2026-11-02

- CREW-2878 Lane briefs and the pair persona gain "Finding where something lives" guidance: read the repository map, use the symbol tools, search a visible string once, and read the periscope's pointed-at file.

## [0.117.0] — 2026-11-02

- CREW-2872 A repository's `intel` hook can start a symbol service that crew probes and registers as the `code` MCP server in a periscope worktree; a service that never answers now fails by `ship.intelStartupSeconds`.

## [0.116.0] — 2026-11-02

- CREW-2873 A repository's optional `map` hook feeds a budgeted "Repository map" section into the brief (stdout only, re-run for each brief).

## [0.115.0] — 2026-11-02

- CREW-2874 Periscopes get a `.crew/pointed-at.jsonl` drop file: the preview hook receives `CREW_POINTED_AT_FILE`, a new line counts as activity, and `periscope list --json` shows the newest line as `pointedAt`.

## [0.114.0] — 2026-11-01

- CREW-2910 A provisioned managed ship now defaults to the sandbox runner and `auth: workspace`, `crew doctor` warns when a managed ship says otherwise, and the ship config loader accepts `ship.runner` and `ship.sandbox`.

## [0.113.0] — 2026-11-01

- CREW-2909 The sandbox image's crew layer installs Claude Code at a pinned, checksum-verified version, so a sandboxed run finds the harness on its PATH.

## [0.112.0] — 2026-11-01

- CREW-2800 Sandboxed runs get their own environment section and a Sandbox Setup skill instead of the worktree one, and a setup hook that reaches for a container engine fails at once with a message naming the in-sandbox services pattern.
- CREW-2902 A running pool member or managed ship now applies a forge token set delivered on the lease long poll, replacing its stored tokens in place and acknowledging on its next status report.

## [0.111.1] — 2026-11-01

- CREW-2908 `crew sandbox build`, `images` and `cache` work again; a duplicate `case` clause now fails the build.

## [0.111.0] — 2026-11-01

- CREW-2903 Pool member status reports include missingForgeHosts, the forge hosts git asked for a token the ship does not hold.

## [0.110.0] — 2026-11-01

- CREW-2906 The pool member's status report carries run activity (active runs, last run end) so the platform can tell an idle lease from a busy one.

## [0.109.0] — 2026-11-01

- CREW-2801 Crew generates the sandbox policy for every run (forge, tracker and model-route hosts, declared extras, metadata address refused) and `crew sandbox policy` prints it.

## [0.108.0] — 2026-11-01

- CREW-2807 Host Passengers work on a ship with no primary checkout: a sandbox-runner ship mounts a read-only tree written from the cache volume's mirror, refreshed after every mirror refresh, and `crew passengers status` names the source in use.

## [0.107.0] — 2026-11-01

- CREW-2900 A repository's sandbox image can warm its pnpm store from its lockfile via `sandbox.warm` in `.crew.yaml`.

## [0.106.0] — 2026-11-01

- CREW-2799 Sandbox runs clone from a per-route cache volume of bare mirrors refreshed between daemon passes, copy in a warmed dependency tree keyed by lockfile hash, and `crew sandbox cache [--prune|--reset]` manages the volume.

## [0.105.0] — 2026-11-01

- CREW-2794 Sandbox images: a `sandbox:` section in `.crew.yaml` and a three-layer image build on the ship, with `crew sandbox build|images` and a doctor check.

## [0.104.0] — 2026-11-01

- CREW-2793 Sandbox runner (ship.runner: sandbox): run each agent inside an OpenShell sandbox behind the spawn boundary.

## [0.103.0] — 2026-11-01

- CREW-2890 A ship's MCP endpoint registration now carries its control API URL, and periscope endpoints register as not discoverable.
- CREW-2893 Pool members connect each route with its own workspace's key from the lease's connectKeys; `crew provision` reads CREW_CONNECT_KEY_<WORKSPACE> and falls back to CREW_CONNECT_KEY.

## [0.102.0] — 2026-11-01

- CREW-2882 `crew pool-member` takes the ship kind from the register response, so a reserved managed instance is the same member with a standing lease.

## [0.101.0] — 2026-11-01

- CREW-2889 The ship control API accepts a workspace's tunnel secret for periscope operations of that workspace and GET /periscopes reports hosting capability.

## [0.100.3] — 2026-11-01

- CREW-2886 A daemon pass whose run claims nothing no longer chains with no sleep, so the loop backs off normally and honors `crew reload`.

## [0.100.2] — 2026-11-01

- CREW-2884 `crew status --json` ships entries now include id, kind, instanceClass and relayUrl.
- CREW-2887 A pending `crew reload` (or a rewritten resolved file) is now honored even when the daemon keeps chaining passes, and `crew status` and `crew doctor` show a reload request that has not been honored yet.

## [0.100.1] — 2026-11-01

- CREW-2885 The dev lane no longer skips tickets whose Repos row was created after crew connect; the map refreshes itself and a truly unservable ticket raises an attention item.

## [0.100.0] — 2026-11-01

- CREW-2862 A periscope's MCP endpoint serves worktree-scoped read, edit, hook and git tools behind a per-periscope secret, registered on up and removed on down.

## [0.99.1] — 2026-11-01

- CREW-2871 `crew periscope up --issue NNN` refuses a ticket that already has a live periscope, naming its ship, URL and worktree, and `crew doctor` flags an issue with more than one live Periscopes row.

## [0.99.0] — 2026-11-01

- CREW-2798 Clone and push URLs follow each Repos row's forge host, so a GitLab (or self-hosted GitLab) repository clones over HTTPS with that host's token; rows with no forge host behave as before.

## [0.98.0] — 2026-11-01

- CREW-2796 Toolchain auth mode `workspace` routes a seat's model calls through the Tablation inference endpoint, pausing the role with an attention item when the workspace allowance is spent.

## [0.97.0] — 2026-11-01

- CREW-2803 The ship tunnel carries the control API to the relay (`<url>/control/...`) even with Host Passengers off, writes the relay URL to the Ships row, shows it in `crew status`, and `crew doctor` probes it end to end.

## [0.96.0] — 2026-11-01

- CREW-2792 Headless Linux hosts: `crew install` enables lingering (or installs system units under root), `ship.env` reaches the unit environment, the lazy clone honors `ship.cloneScheme`, and `crew provision` plus `scripts/provision.sh` set a host up in one re-runnable command.

## [0.95.0] — 2026-11-01

- CREW-2786 Agent runs on the host runner now have a wall-clock limit (`maxRunMinutes`, default 240, 0 for none) that kills the run's process group at the deadline, survives a daemon restart and shows in `crew status`.
- CREW-2791 connect records a new ship's kind, and doctor names the forge host, ship kind, instance class and relay URL columns a workspace has not taken yet.

## [0.94.0] — 2026-11-01

- CREW-2859 The ship control API can open, end and list Passenger periscopes (POST /periscopes, POST /periscopes/TICKET/down, GET /periscopes) on routes that set hostPeriscopes.

## [0.93.0] — 2026-11-01

- CREW-2785 Headless Linux ships keep ship and seat keys in a file store under the state directory (`ship.secretStore`), and a seat whose key cannot be read is refused with an attention item instead of running as the ship.

## [0.92.0] — 2026-11-01

- CREW-2788 The crew daemon serves a bearer-authenticated control API on a unix socket in its state directory: status, event and stream tails, pause/resume, scheduler control and a read-only doctor.

## [0.91.0] — 2026-11-01

- CREW-2783 A ship can hold its own git forge token (`ship.forges`): `crew credential` serves it to git, `crew forge set|rotate` manages it, and `crew doctor` reports a missing, read-only or refused token.

## [0.90.0] — 2026-11-01

- CREW-2866 `crew periscope up` and `down` now work from a shell without arguments (route, repository and ticket come from the working directory, the topic is optional, the URL opens in the browser), and `crew shell-init` prints a `periscope` shell function that lands in the worktree.

## [0.89.0] — 2026-11-01

- CREW-2865 `crew periscope up --issue NNN` periscopes an existing ticket.

## [0.88.0] — 2026-11-01

- CREW-2856 Idle periscopes lose their server and raise a periscope_idle item; reap and drop keep draft worktrees.

## [0.87.1] — 2026-11-01

- CREW-2858 The Pair brief and worktree skill now say when to offer a periscope, how to run one through `crew periscope`, and that a periscope is the one case where Pair opens a worktree on a ticket it filed.
- CREW-2860 Documentation: a Periscope page, the periscope settings in the command reference, and amendments to the Host Passengers and Passenger chat pages.

## [0.87.0] — 2026-11-01

- CREW-2857 `crew status --json` gains a `periscopes` array and `crew doctor` checks periscope readiness; `crew periscope down` removes the periscope from status.

## [0.86.0] — 2026-11-01

- CREW-2855 `crew periscope down --keep|--discard` ends a periscope by keeping its branch as a prototype ticket or discarding it, and `crew periscope list` shows the live ones.

## [0.85.0] — 2026-11-01

- CREW-2854 `crew worktree NNN` recognizes the worktree of a draft (periscope) ticket.

## [0.84.0] — 2026-11-01

- CREW-2853 crew.yaml can set hostPeriscopes, ship.previewHost, maxPeriscopes and periscopeIdleMinutes for a route.

## [0.83.0] — 2026-11-01

- CREW-2850 Repositories can declare an optional `preview` hook that starts the worktree's dev server for a viewer, bound to CREW_PREVIEW_HOST, and prints its URL as the last line; it appears in the agent brief's hooks table and is syntax-checked by `crew repos check`.
- CREW-2851 crew connect now discovers an optional Periscopes table and syncs a Ships host_periscopes column; crew doctor reports the table and any missing columns.

## [0.82.1] — 2026-11-01

- CREW-2832 Crew now raises a ship attention item when the tracker keeps refusing Agent Log run reports, instead of only logging a warning per run.

## [0.82.0] — 2026-11-01

- CREW-2822 A seat now goes idle when its last run on that route ends even if another route runs the same role, and the ship heartbeat keeps the route name after a sibling run settles.

## [0.81.0] — 2026-11-01

- CREW-2821 A ship can run several agents of one role at once (`ship.roleConcurrency`), each on its own ticket; the ship-wide cap defaults to the sum of the role caps when `maxConcurrentAgents` is not set.
- A ship can run several agents of one role at once: `ship.roleConcurrency` caps each role under `maxConcurrentAgents`, a per-ticket lock keeps two runs off the same ticket, and streams and digests are per run (CREW-2821)

## [0.80.1] — 2026-11-01

- CREW-2820 In ci_auto and ci_manual repos a merged ticket now records its commit_sha and merged_at as soon as the merge reaches the base branch, so tickets it blocks are released without waiting for the deploy to be confirmed.

## [0.80.0] — 2026-10-31

- CREW-2777 A failed release gate now isolates the culprit branch (alone, by pair, then by bisecting), hands it back with the sibling named and releases the rest; the fallback alert says what isolation tried.

## [0.79.10] — 2026-10-31

- CREW-2679 The release-stale alert no longer fires for a paused ship or during a long release.

## [0.79.9] — 2026-10-30

- CREW-2668 `crew connect` now stores a device sign-in under a secondary workspace's full `<primary>:<slug>` address, so later runs and the macOS setup wizard find the key.

## [0.79.8] — 2026-10-29

- CREW-2634 The toolchain docs now explain how to run the claude harness on Vertex or an API key through `env:`, and why shell exports never reach scheduled runs.

## [0.79.7] — 2026-10-29

- CREW-2628 Seat keys are readable on a Mac whose ship name contains a non-ASCII character such as a typographic apostrophe, and `crew selftest` names an unparseable stored key.

## [0.79.6] — 2026-10-28

- CREW-2611 The docs site's top bar no longer lists "Install" twice.

## [0.79.5] — 2026-10-28

- CREW-2610 The repo-spec field reference table fits the page on wide screens with field names intact, and still scrolls on narrow ones.

## [0.79.4] — 2026-10-28

- CREW-2606 `crew selftest` names the actual keychain read failure (exit code and reason) and distinguishes a locked keychain from other keychain errors.

## [0.79.3] — 2026-10-28

- CREW-2605 `crew selftest` no longer prints the keychain-locked remedy twice.

## [0.79.2] — 2026-10-28

- CREW-2602 The release phase and `crew doctor` name the table, method and grant when a seat is refused (Ships, Locks, Epics, Repos included), and the seat-read probe now uses the real records route instead of one that always returned 404.

## [0.79.1] — 2026-10-28

- CREW-2603 (CREW-2603) A dirty or off-base primary checkout no longer blocks a release run in a temporary checkout; the release decision reads the remote base instead.

## [0.79.0] — 2026-10-28

- CREW-2600 The dev hand-off comment must quote each Acceptance line with the check that exercised it, and the hand-off guard bounces one that does not.

## [0.78.1] — 2026-10-28

- CREW-2593 The Agent Log now receives each run's turn count and first-turn prefix tokens, shown in the run sidecar and `crew logbook`.
- CREW-2598 Run attribution no longer credits a run to a ticket merely listed under "Other tickets" in the closing summary.

## [0.78.0] — 2026-10-28

- CREW-2590 `crew repos check [PATH]` validates a checkout's .crew.yaml (parse errors, release readiness, hook syntax, shadowed ship settings) before the repo is attached to a route.

## [0.77.0] — 2026-10-28

- CREW-2580 Each run's token spend is added to its ticket's counters, and an increment the tracker could not take is queued and sent later instead of being lost.

## [0.76.0] — 2026-10-28

- CREW-2579 The hand-off guard now completes a missing or behind push itself (plain fast-forward) instead of bouncing the ticket, and still bounces with git's error when the remote moved or the push is refused.

## [0.75.6] — 2026-10-28

- CREW-2578 The dev lane brief and the hand-off bounce note now say plainly that pushing the ticket branch is authorized, so a seat no longer parks a ticket asking permission to push.

## [0.75.5] — 2026-10-27

- CREW-2573 crew connect --dry-run on a brand-new Crew table now reports the operator row it would create instead of stopping with "cannot determine the operator".

## [0.75.4] — 2026-10-27

- CREW-2558 `crew connect --json` now emits a `config` event saying whether crew.yaml was written or left alone, and why.

## [0.75.3] — 2026-10-27

- CREW-2557 First-run `crew connect` now writes a crew.yaml in the plain block dialect: no `repos: {}`, no folded `extraPath`, no default `baseUrl`, and no maintainer-facing comments.

## [0.75.2] — 2026-10-26

- CREW-2548 The sweep warns once per ticket that has no repository, with a one-line summary each cycle, instead of repeating every warning every two minutes.

## [0.75.1] — 2026-10-26

- CREW-2549 crew doctor, connect and agents sync now flag seat keys that cannot read Issues, and the release phase reports a 403 once as an attention item

## [0.75.0] — 2026-10-26

- CREW-2542 `crew doctor --json` now lists every blocker, attention item and release-readiness note as a structured `problems` array, plus a `passed` count.
- CREW-2544 crew connect no longer hangs when the Docker daemon is installed but unresponsive.

## [0.74.0] — 2026-10-26

- CREW-2539 A Claude toolchain can set `auth: subscription` to force the subscription login over a Vertex or API-key setup in ~/.claude/settings.json; `crew doctor` and `crew selftest` report the resolved auth.

## [0.73.4] — 2026-10-25

- CREW-2537 crew doctor --fix now enables a route and offers the scheduler when a repository lacks a deploy hook; release-readiness gaps are listed separately and no longer block setup.

## [0.73.3] — 2026-10-25

- CREW-2529 Release hand-backs name the sibling branch a conflict comes from, and the tests-failed alert directs a composition-only fix onto an owning branch instead of a fresh one.

## [0.73.2] — 2026-10-25

- CREW-2528 A ticket branch cut fresh from the base no longer tracks it or blocks the release once another ship pushes the real branch; a skipped release is now noted on the ticket.

## [0.73.1] — 2026-10-25

- CREW-2524 The connect-json tests no longer hang on a macOS keychain prompt, and a stuck test child is killed instead of stalling the suite.

## [0.73.0] — 2026-10-25

- CREW-2523 `crew repos hooks` gains `--write route --replace` to overwrite existing route hooks and `--clear route` to remove them.

## [0.72.3] — 2026-10-25

- CREW-2514 crew connect now updates the Claude Code MCP entry it registered earlier when the route key rotates, instead of leaving it as foreign.

## [0.72.2] — 2026-10-25

- CREW-2516 First-run `crew connect` no longer writes a placeholder `dir:` that is never a checkout; `crew repos add`/`clone` drop a leftover one and `repos list --json` reports it as `cloneBase`.
- CREW-2521 `crew selftest --toolchain NAME` and `crew connect --machine-id ID` no longer read the option's value as the route or workspace, so the app's Verify step can pass.

## [0.72.1] — 2026-10-25

- CREW-2498 `crew connect` with no workspace now reuses the remembered keychain session on a real run instead of starting a new device approval.

## [0.72.0] — 2026-10-25

- CREW-2495 `crew ship rename` and two-way ship name sync between crew.yaml and the Ships table.

## [0.71.13] — 2026-10-25

- CREW-2492 An unknown command is rejected before any config is loaded, so the suite passes without a crew.yaml and npm publishes can succeed again.

## [0.71.12] — 2026-10-25

- CREW-2480 crew recognizes tablation.issues as the tracker template and follows identifier supersession, keeping crew.issues installs working

## [0.71.11] — 2026-10-25

- CREW-2471 `crew connect --dry-run` no longer reports another machine's seat rows as matched; it previews `would-create` seats and seat events carry `ship_id`.

## [0.71.10] — 2026-10-24

- CREW-2447 connect --json now emits signed_in before any workspace choice when the key comes from a flag or crew.yaml, and a dry run with a single-route crew.yaml no longer asks which workspace.

## [0.71.9] — 2026-10-24

- CREW-2443 `crew connect --sign-out` and `crew disconnect --reset` no longer fail with "no config found" on a machine without crew.yaml.

## [0.71.8] — 2026-10-24

- CREW-2440 Added `crew connect --sign-out` and made `crew disconnect --reset` clear host sessions stored by dry-run connects; signed_in events now name the host.

## [0.71.7] — 2026-10-24

- CREW-2431 crew connect's operator_row event now includes the matched Crew row's name and email.

## [0.71.6] — 2026-10-24

- CREW-2423 `crew connect` now offers only people as the operator's Crew row, matches by identity or email, and shows each option's email instead of a UUID.

## [0.71.5] — 2026-10-24

- CREW-2416 `crew connect --no-wizard` no longer requires the agent binary before sign-in or on a dry run, and finds `claude` in its usual install directories.

## [0.71.4] — 2026-10-23

- ISSUE-2411 A release lock held by a dead process on the same ship is reclaimed on the next cycle, and a failed lock release is retried and logged instead of silently leaving the row held until its TTL.
- ISSUE-2412 `crew doctor` now warns when a Locks row is held by this ship's own process that no longer runs, so a stale claim is visible before the next release cycle reclaims it.

## [0.71.3] — 2026-10-23

- CREW-2410 `crew --help`, `crew -h` and `crew help` now print usage to stdout and exit 0; an unknown command or flag still exits 2, with a first line naming it.

## [0.71.2] — 2026-10-23

- CREW-2404 `crew --version` and `crew version` print the version and exit 0 instead of printing help and exiting 2.

## [0.71.1] — 2026-10-23

- ISSUE-2390 A release's changelog now lists each ticket once, using the newest Changelog line from its branch, and spells the ticket reference with the project's prefix.

## [0.71.0] — 2026-10-23

- ISSUE-2392 Tagged releases now attach a universal macOS crew binary (Apple Silicon and Intel in one file) as crew-<version>-darwin-universal.tar.gz.

## [0.70.0] — 2026-10-23

- ISSUE-2383 A tracker restart no longer raises an error event on every failed daemon pass; it warns, backs off, and escalates once after about three minutes.

## [0.69.1] — 2026-10-23

- ISSUE-2379 A second merge conflict caused by main moving after a hand-back was answered is handed back to the dev lane instead of escalating to a person; the third in a row still escalates.

## [0.69.0] — 2026-10-23

- ISSUE-2363 A run that pushed its branch while the tracker was down keeps its hand-off and replays it when the tracker is back, instead of exiting as a success with the hand-off undone.
- CREW-2363 A hand-off that fails while the tracker is down is kept and replayed, runs are marked "hand-off pending", and the next run recognizes its own pushed work.

## [0.68.1] — 2026-10-23

- CREW-2364 Run attribution follows the ticket a run claimed or handed off instead of the most-mentioned one.

## [0.68.0] — 2026-10-22

- ISSUE-2350 crew whoami [route] [--json] reports the signed-in identity, key role, operator Crew row and credential source

## [0.67.2] — 2026-10-22

- CREW-2349 Two ships releasing one route no longer mint a new version every cycle while a deploy is failing; only a non-release commit lifts the not-retrying guard.

## [0.67.1] — 2026-10-22

- ISSUE-2260 Getting started now leads with the Crew app on a Mac and keeps the CLI as the Linux and scripting route, with a new short Install page and troubleshooting for the minimum crew version, push auth and self-test failures.

## [0.67.0] — 2026-10-22

- ISSUE-2320 `crew repos hooks --write` takes repeatable `--hook KEY=CMD` to write edited hook commands instead of only the detected ones.

## [0.66.0] — 2026-10-22

- ISSUE-2318 Added a `hooks.ci_status` repo-spec hook (exit 0 = CI green) that the dev lane runs after pushing and before hand-off, and made the `github-actions-ci-status` recipe from `crew repos hooks --suggest` writable.

## [0.65.0] — 2026-10-22

- ISSUE-2319 `crew repos list ROUTE --json` prints every Repos row the route knows (attached or not) plus unmatched checkouts, with remote, origin, existence and hooks source; text output is unchanged.

## [0.64.0] — 2026-10-22

- ISSUE-2317 `crew repos hooks --suggest` lists recipes and gains an optional read-only `--agent` review mode; `--write` accepts `--recipes ID,ID` and Ctrl-C cancels `--agent`.
- CREW-2317 crew repos hooks --suggest now returns detected recipes (GitHub Actions release) and an optional read-only --agent review mode.

## [0.63.2] — 2026-10-22

- ISSUE-2315 `crew connect --dry-run` with no workspace named now reuses the keychain session from an earlier dry-run sign-in instead of asking for a new device approval, so the macOS wizard can resume after a relaunch.

## [0.63.1] — 2026-10-22

- ISSUE-2313 `crew connect --dry-run` now works on a machine with no crew.yaml, so the macOS app can run device approval and discovery before anything is written.

## [0.63.0] — 2026-10-22

- ISSUE-2249 crew connect finds this machine's Ships row by a stable hashed machine id before its name, so a renamed host no longer creates a second ship; crew doctor reports which way the row matched.

## [0.62.0] — 2026-10-22

- CREW-2248 crew stops picking tickets and raises a crew_outdated attention item when it is below the workspace's minimum crew version; doctor and status --json show both versions.

## [0.61.0] — 2026-10-22

- ISSUE-2240 crew connect reports which permissions the signed-in member is missing before provisioning, and crew doctor repeats them until granted.
- CREW-2243 `crew disconnect --reset` removes everything connect and install wrote on this machine (scheduler units, Pair/MCP entries, seat keys, keychain credential, resolved state, crew.yaml), with --remove-checkouts, --dry-run and --json.

## [0.60.0] — 2026-10-21

- ISSUE-2238 `crew repos hooks <name>` proposes test/build (and version/bump) hooks for a checkout without a `.crew.yaml`, and can write them to `crew.yaml` (`--write route`) or as a starter `.crew.yaml` (`--write repo`).

## [0.59.0] — 2026-10-21

- ISSUE-2239 crew doctor probes push auth per repo and reports gh, Node and Docker with install hints; a repo with an invalid .crew.yaml is reported as failed instead of dropping the other repos' results.
- CREW-2239 crew doctor now checks push auth per repo and reports gh, Node and Docker with install hints; --offline and --json added.
- ISSUE-2241 crew connect runs agents sync for an admin automatically; members get a plain next step, and its --json events are emitted before done.
- ISSUE-2241 `crew connect` runs the persona/skill sync and seat key mint for an admin key; members get a plain next step; `--no-agents-sync` skips it.

## [0.58.0] — 2026-10-21

- ISSUE-2242 Add `crew sample-ticket`, a throwaway sandbox repo and one ticket that walks the full dev, QA and release loop.

## [0.57.0] — 2026-10-21

- ISSUE-2235 `crew connect` can run without a terminal: wizard answers as flags, `--json` progress events, and `--choose` to answer the questions it would have asked.
- ISSUE-2236 `crew selftest` launches each configured toolchain as a real run would and proves it can read the workspace through the tracker, naming the failure class when it cannot; `crew doctor` shows the last result.
- ISSUE-2237 `crew repos clone [route] <name>` clones a Repos row's remote into the route directory and attaches it to crew.yaml (`--dir`, `--dry-run`, `--json`).

## [0.56.0] — 2026-10-21

- ISSUE-2234 Tagged releases now attach compiled crew binaries (darwin and linux, arm64 and x64) and a SHA256SUMS file to the GitHub Release; scripts/publish-binaries.sh does the same by hand.

## [0.55.0] — 2026-10-21

- ISSUE-2211 A release failure alert now closes itself when the same route's release next passes the stage that failed.

## [0.54.4] — 2026-10-21

- CREW-2210 The tests-failed failure alert now shows the failing test names, output, candidate and base shas and merged branches.

## [0.54.3] — 2026-10-21

- ISSUE-2208 A release with a single verified branch that fails the test or build gate now hands that branch back to the dev lane instead of failing the whole release.

## [0.54.2] — 2026-10-21

- ISSUE-2209 The lane digest now surfaces a build_failed hand-back from the release gate as direction until a push answers it, and shows gate_red as status only.

## [0.54.1] — 2026-10-20

- ISSUE-2149 Docs now explain connecting to a secondary workspace with `crew connect <primary>:<slug>`, including its route, keychain entry, repos directory, how Finder displays the colon and the `--dir` override.

## [0.54.0] — 2026-10-20

- ISSUE-2132 crew connect accepts the `<primary>:<slug>` workspace segment for secondary workspaces.

## [0.53.7] — 2026-10-20

- ISSUE-2148 Lane agents now check whether a tracker create that failed with a session or transport error actually landed before filing or posting it again, so a restart no longer produces duplicate tickets and comments.

## [0.53.6] — 2026-10-20

- ISSUE-2142 Crew tracker posts open with a styled callout header instead of an HTML-comment marker that showed as raw text.

## [0.53.5] — 2026-10-20

- ISSUE-2120 The Grill-Me skill sets a Map to planning while an interview runs, draft once the PRD is written and abandoned when work on it stops.

## [0.53.4] — 2026-10-20

- ISSUE-2051 A worktree the sweep refuses to remove now warns once and shows in `crew status`/`crew doctor` as a ship attention item, instead of warning every cycle.

## [0.53.3] — 2026-10-20

- ISSUE-2050 The worktree sweep now clears hand-back merges and suffixed QA worktrees of deployed tickets, reports failed removals, and warns about orphaned worktree directories.

## [0.53.2] — 2026-10-18

- ISSUE-1973 A run that lost its ticket to another ship (taken over) or never built it no longer bounces that ship's valid hand-off back to in_progress.

## [0.53.1] — 2026-10-16

- ISSUE-1811 The digest labels a public reporter's reply as "(public reporter)" instead of attributing it to the operator.

## [0.53.0] — 2026-10-16

- CREW-1807 `{issue}` is now valid in branch.name / branch.push, and a new `branch.lowercase` switch lowercases rendered branch names.

## [0.52.0] — 2026-10-16

- ISSUE-1802 Non-admin keys with the "Mint agent keys" capability can now mint seat keys from `crew agents sync`; a refused mint is reported once, `--revoke-seat-keys` rotates a ship's keys, and `crew doctor` shows whether the key can mint.

## [0.51.1] — 2026-10-16

- ISSUE-1800 Seat key minting no longer prints raw API keys when the keychain write fails; the keychain is probed before minting and a key that cannot be stored is revoked.

## [0.51.0] — 2026-10-16

- ISSUE-1798 `crew connect` now links your own Crew row to your account (or creates one) instead of leaving `user_id` for `crew doctor` to flag.

## [0.50.3] — 2026-10-16

- ISSUE-1797 `crew agents sync` no longer fails for a non-admin key: it links seats to the workspace's existing persona rows and reports what an admin must sync; `crew doctor` shows the key role and role-aware hints.

## [0.50.2] — 2026-10-16

- ISSUE-1796 `crew doctor` now reports a repo directory that is missing on disk (and any base-branch check that fails) instead of aborting with `spawnSync git ENOENT`.

## [0.50.1] — 2026-10-16

- ISSUE-1776 Run streams and the meta sidecar follow the ticket a run actually claims instead of the poll's hint, and an interrupted run still leaves a sidecar naming it.
- ISSUE-1776 Test expectation follows the stream mapper's new tool input field.
- ISSUE-1776 Run streams and meta sidecars are labelled with the ticket the run actually claimed, with a hint-to-claimed marker, and the sidecar is written at spawn so interrupted runs are still attributable.

## [0.50.0] — 2026-10-16

- ISSUE-1775 A daemon exit no longer takes the in-flight agent run down with it: agents run in their own process group, a restarted daemon adopts or reports them (interrupted event on the ticket, meta and Agent Log row), and `crew worktree` resumes the seat's own dirty worktree.

## [0.49.6] — 2026-10-16

- ISSUE-1774 The crew daemon no longer exits when a tracker read fails with a 502 or an HTML error page; the pass degrades, logs a warning and the next pass runs.

## [0.49.5] — 2026-10-15

- CREW-1761 The dev digest shows runner direction events (conflict hand-backs, requeues, bounces) so a handed-back ticket is no longer invisible, and a conflict escalates only after a hand-back was acted on.

## [0.49.4] — 2026-10-15

- ISSUE-1759 A dev run that hands off a ticket it never claimed is now caught: the ticket is bounced if another ship holds it, or its push is verified, without disturbing other ships' valid hand-offs.
- ISSUE-1759 A run that hands off a ticket it did not claim is now caught: a ticket held by another ship is bounced back, and an unheld one has its push verified.

## [0.49.3] — 2026-10-15

- ISSUE-1758 A verified ticket whose local branch diverged from the remote is reported and skipped by the release instead of being requeued forever with a false `pushed` event.

## [0.49.2] — 2026-10-15

- ISSUE-1730 A release that requeues a ticket whose branch moved now records the new tip as the hand-off, so one missed `pushed` event no longer loops the ticket through QA forever.

## [0.49.1] — 2026-10-15

- ISSUE-1729 A dev hand-off that QA claims before the run ends still records its `pushed` event.

## [0.49.0] — 2026-10-15

- ISSUE-1718 Lane runs now append a workspace Agent or Agent Skill row's Additional instructions after the persona brief and after each included skill, with or without Customize prompt.

## [0.48.0] — 2026-10-13

- CREW-1637 The release holds back a verified branch that gained commits after QA verified it and returns the ticket to QA, instead of shipping untested work.

## [0.47.3] — 2026-10-13

- ISSUE-1636 The release no longer squash-merges a stale local copy of a ticket branch held by a worktree; it fast-forwards a clean worktree to the pushed tip, or skips the ticket with an error.

## [0.47.2] — 2026-10-13

- ISSUE-1633 Fixed empty crew-release-* directories piling up in the temp directory after releases.

## [0.47.1] — 2026-10-13

- ISSUE-1632 Release failure alerts are filed under the failing repo's project so its lanes can pick them up.

## [0.47.0] — 2026-10-13

- ISSUE-1605 Release-phase comments, failure tickets and stamps are now written as the release seat's own agent principal instead of the ship's key.

## [0.46.1] — 2026-10-13

- ISSUE-1414 Host Passengers clones now show git's real error, use HTTPS when the repo's origin is HTTPS (or ship.cloneScheme says so), and a failing clone is reported once instead of every cycle.

## [0.46.0] — 2026-10-13

- CREW-1603 Seats write to the tracker as their own agent principal using per-seat agent API keys, with a ship-key fallback and a doctor line per seat.

## [0.45.4] — 2026-10-13

- ISSUE-1601 Lane agents now know how to react when the tracker's Issues table refuses a write under a status rule, and the getting-started guide describes those rules.

## [0.45.3] — 2026-10-12

- ISSUE-1593 — the worktree and branch sweep resolves only the tickets it has a worktree or branch for, so deployed tickets are no longer missed once the board holds more than 500 closed tickets; a truncated lookup now warns
- ISSUE-1593 — The worktree and remote-branch cleanup no longer miss deployed tickets once the board holds more than 500 closed tickets; it looks up only the tickets it has a worktree or pushed branch for, and warns if a lookup is truncated.

## [0.45.2] — 2026-10-12

- ISSUE-1592 (CREW-1592) The worktree sweep now runs on every release cycle, including ones where nothing was released, and removes the leftover local branch of a deployed ticket whose worktree is already gone.

## [0.45.0] — 2026-10-12

- ISSUE-1574 The runner records its audit events (pushed, blocked sweeps, stalls, conflict hand-backs, gate-red notes) in the tracker's Issues event log instead of Comments, and reads its own markers back from there.
- ISSUE-1574 Crew records its audit trail (pushed tips, claims, bounces) in the Issues table's event log instead of as Comments rows; the Issues table must have Event log turned on.

## [0.44.0] — 2026-10-12

- ISSUE-1581 A failed combined release build now finds the one verified branch that broke it, hands it back to the dev lane with the build output, and ships the rest

## [0.43.4] — 2026-10-11

- ISSUE-1577 The Grill-Me skill now sets the Epic to `planned` when its Map goes active.

## [0.43.3] — 2026-10-11

- CREW-1560 The digest's last-comment cell no longer shows a status-change event, so an operator's reply from the app is attributed to them instead of "(no identity)".

## [0.43.2] — 2026-10-11

- ISSUE-1559 `crew agents sync` no longer reports false local edits when two ships sync the same workspace, stamps unmanaged persona/skill rows as crew-managed, and `--force` now covers skills.

## [0.43.1] — 2026-10-11

- Dev, design and QA runs open ticket attachments reliably — the Environment section now names the workspace's Media Library table and the record-then-file download recipe, and the lane policy spells the steps out instead of pointing at a skill (CREW-1558)

## [0.43.0] — 2026-10-11

- CREW-1551 `crew worktree NNN` no longer reads the ticket number as a route name; on a multi-route ship it picks the route whose tracker has the ticket and whose checkout serves its repo.
- CREW-1551 `crew worktree NNN` no longer reads the ticket number as a route name, and `crew worktree NNN <role>` works without a route.
- CREW-1551 `crew worktree NNN` now works without a route argument (it failed with `no route "NNN"`), picking the route from the ticket's repo on a multi-route ship.
- `launcher: omlx` runs a harness against a local oMLX server, with provider `local` and doctor checks for the server and model (CREW-1554)
- `launcher: omlx` runs a harness against a local oMLX server, with provider `local` and doctor checks for the server and model (CREW-1554)

## [0.42.0] — 2026-10-11

- ISSUE-1552 Optional `columns.position` contract column: a manual order that breaks ties inside an effective-priority band, never across bands, and shows in the digest.

## [0.41.0] — 2026-10-11

- CREW-1549 A same-repo blocker now counts as resolved only once merged, so dependent tickets are no longer restored early and stacked on unmerged branches

## [0.40.1] — 2026-10-11

- CREW-1550 — Lane skill and QA brief now say a stale or conflicting pushed branch is fixed by merging the base into it and pushing fast-forward, never by rebasing

## [0.40.0] — 2026-10-11

- ISSUE-1544 `crew agents sync` and `crew skills sync` now skip Agents/Agent Skills rows with "Customize prompt" on (even with `--force`), report the override, and record prompt_source/prompt_baseline on the rows they write.

## [0.39.1] — 2026-10-11

- `crew agents sync --force <route>` no longer syncs the wrong route; sync prints the route it used and requires a route name on multi-route ships (CREW-1539)

## [0.39.0] — 2026-10-11

- Persona briefs can include a skill with a {{skill: Name}} marker expanded at run time, so the shared lane policy is a separate Agent Skill that an admin edit to a lane brief no longer forks (ISSUE-1534)

## [0.38.0] — 2026-10-11

- The building lanes' situational procedures (worktree setup, running the suite, question/investigation tickets, filing a ticket, ticket attachments, workspace-change authorization, the design pass) ship as Agent Skills that a run fetches only when the step applies, cutting the assembled dev/QA/design prompts roughly in half (CREW-1533)
- Triage and pair persona prompts are self-contained — common.md is prefixed only to the dev, design and QA briefs — and every persona prompt is shorter, generic across projects, toolchains and harnesses, with the incident history behind each rule moved to docs/prompt-rationale.md (CREW-1533)

## [0.37.0] — 2026-10-11

- `crew reload` and automatic daemon relaunch when crew.yaml changes (CREW-1532)

## [0.36.0] — 2026-10-11

- Codex is now a supported harness: `harness: codex` toolchains run `codex exec --json` with sandbox-mapped capabilities, tracker MCP registration and Agent Log cycles/tokens (CREW-1520)

## [0.35.0] — 2026-10-11

- A route's `repos.<name>.toolchain` runs tickets in that repo on a different ship toolchain (e.g. Codex) while the route stays on Claude (CREW-1529)

## [0.34.1] — 2026-10-11

- `crew repos add` creates the Repos row on a keychain-only route instead of failing with "no API key" (CREW-1528)

## [0.34.0] — 2026-10-10

- Gemini CLI harness adapter: headless runs, capability mapping, MCP registration and stream mapping, with assistant text fragments coalesced into one Agent Log cycle per turn (CREW-1521)
- Gemini CLI is now a toolchain harness (`harness: gemini`): headless runs with capability mapping, tracker MCP registration, Google env scrub and stream mapping (CREW-1521)

## [0.33.0] — 2026-10-10

- `crew connect` can install Pair for GitHub Copilot in VS Code (`ship.pair: [copilot]`): the tracker MCP in the user-profile `mcp.json` and a managed user-level instructions file; `crew doctor` warns when VS Code would not see `CREW_API_KEY` (CREW-1527)

## [0.32.0] — 2026-10-10

- A toolchain with `launcher: ori` now records `provider: openrouter`, accepts an optional `launcherBin`, and `crew doctor` flags that Ori's headless auth under the scheduler is unverified (CREW-1522)

## [0.31.0] — 2026-10-10

- `crew disconnect` no longer removes a Pair `tablation` MCP server crew did not install (CREW-1517)
- Pair now installs for Codex and Gemini CLI via `ship.pair` (a managed instructions block plus a key-by-env-var MCP entry in their user-level files), with `crew connect`/`doctor` support and a new `crew disconnect` (CREW-1517)

## [0.30.1] — 2026-10-10

- Persona prompts no longer assume Claude Code: wording is harness-neutral, and the design lane's Skill/canvas steps apply only where the harness provides them, with an edit-profile fallback (CREW-1526)

## [0.30.0] — 2026-10-10

- Run identity: harness, provider and toolchain are recorded in the sidecar, finished event and Agent Log, and shown by `crew logbook` (CREW-1516)
- Each agent run now records which harness, provider and toolchain served it (sidecar, finished event, Agent Log), `crew logbook` shows harness and provider beside the model, and an Agent Log report no longer fails against a server that predates the new fields (CREW-1516)

## [0.29.0] — 2026-10-10

- Seat resolution reads each persona's vendor, tier and model: the vendor picks the ship toolchain that serves it (default plus a warning when none does), the tier picks the model and reasoning setting through the toolchain's tiers map, an explicit model is honored only for the toolchain's vendor, `--dry-run` prints the resolution chain and `crew doctor` lists seats whose vendor has no toolchain (CREW-1515)

## [0.28.0] — 2026-10-10

- Toolchain abstraction: Claude is the first adapter behind a harness-neutral seam, with a `toolchains:` map, ship default and per-route override (CREW-1511)

## [0.27.0] — 2026-10-10

- Run `crew reap` (not a nonexistent `crew clean`) once to rotate an existing oversized events.jsonl (CREW-1509)
- The shared events.jsonl now rotates by size (`ship.eventsRotateBytes`, default 64 MB) and rotated files are swept by `streamRetentionDays`; run `crew clean` once to rotate an existing oversized log, and `crew doctor` warns when rotation isn't running (CREW-1509)

## [0.26.0] — 2026-10-10

- Worktree directory names are configurable with a `worktrees.name` template (`{dir}`, `{issue}`, `{number}`, `{key}`, `{slug}`), overridable per route repo via `worktreeName` (CREW-1504)

## [0.25.0] — 2026-10-10

- Routes with no configured API key now fall back to the CREW_API_KEY environment variable, and the missing-key error names every source checked (CREW-1503)
- Lane prompts treat work needed in another repo as a filed, linked dependency and QA bounces hand-offs that list unfiled needed work (CREW-1505)
- blocked_by now holds past accepted — QA skips blocked fixed/qa tickets and the release phase holds blocked verified ones, reported once and shown in crew status (CREW-1506)

## [0.24.0] — 2026-10-10

- `crew projects [--route R] [--json]` lists the Projects rows each route can read (id, name, issue prefix, work mode, current area) for the macOS Project popup (CREW-1502)

## [0.23.1] — 2026-10-09

- QA bounces in a `hybrid` project assign the building seat rather than clearing the assignee, so the bounced ticket stays workable (ISSUE-1498)

## [0.23.0] — 2026-10-09

- Sweeps, release phase and crew status honour project work mode: manual and project-less excluded, hybrid only agent-assigned (CREW-1496)
- Sweeps, release phase and `crew status` honour project work mode (CREW-1496)
- Work mode gains `hybrid` and `manual` now means no automation for any lane; hybrid projects are worked only for agent-assigned tickets (CREW-1493)

## [0.22.0] — 2026-10-09

- Hybrid-project hand-offs assign the next lane's seat instead of clearing the assignee, and the digest and prompts carry each ticket's project work mode (CREW-1495)
- Work mode gains `hybrid` and `manual` now means no automation for any lane; hybrid projects are worked only for agent-assigned tickets (CREW-1493)

## [0.21.0] — 2026-10-09

- Work mode gains `hybrid` and `manual` now means no automation for any lane; hybrid projects are worked only for agent-assigned tickets (CREW-1493)

## [0.20.2] — 2026-10-09

- Host Passengers image workflow logs in to Docker Hub before qemu/buildx setup so release pulls are not rate-limited (CREW-1492)

## [0.20.0] — 2026-10-08

- Crew lanes honor Projects.work_mode — manual projects yield only tickets explicitly assigned to the lane (CREW-1445)

## [0.19.5] — 2026-10-07

- CREW-1415 Release phase no longer takes the board lock for repos with nothing verified, and still warns about verified tickets with no repository.
- Release phase no longer takes the board lock for repos with nothing verified (CREW-1415)

## [0.19.4] — 2026-10-07

- Two ships serving one repo no longer cut endless zero-merge releases off each other's release commits; release tags are pushed in every mode and fetched by every ship (CREW-1412)

## [0.19.3] — 2026-10-07

- Daemon passes now persist the per-route attention set, so "needs a person" is announced once per transition instead of every cycle (CREW-1413).

## [0.19.2] — 2026-10-06

- Getting started no longer says connecting requires workspace admin (CREW-1410)

## [0.19.1] — 2026-10-06

- A verified branch another ship already squash-merged and released is now recognised and stamped instead of conflicting and being handed back (CREW-1408)

## [0.19.0] — 2026-10-06

- Environment stops (a missing hook tool, low disk) are raised and cleared by the poll, and stop the building lanes for the affected repo (ISSUE-1406)
- Missing-tool and low-disk ship attention now clears itself at poll time and skips the affected repo for the building lanes (ISSUE-1406)
- Building lanes skip a repo whose primary checkout is diverged, say why in the digest, and resume on their own once it is level (CREW-1403)

## [0.18.0] — 2026-10-06

- Per-run worktrees are cut from the remote branch (`crew worktree NNN`) and removed once the branch is pushed at hand-off, unless a `handoff` hook keeps a server up (CREW-1385)
- The crew can now push a verified branch for human review, open the pull request through hooks.pr, move the ticket to a reviewing status, and send it back to QA if the branch moves past verified_sha (CREW-1393)
- `crew status` now opens with a "to do" block listing what the operator owes: needs_info tickets assigned to them, needs_planning tickets and ships needing attention (CREW-1402)
- Building lanes skip a repo whose primary checkout is diverged, say why in the digest, and resume on their own once it is level (CREW-1403)
- `crew reap` and the release phase remove a handoff-hook-kept worktree once its ticket is `verified`, the runner removes the worktree a QA run cut when that run ends, neither ever removes a worktree holding commits missing from the remote, and `crew worktree` is listed in the README and docs/commands.md (CREW-1405)

## [0.17.0] — 2026-10-06

- Per-run worktrees are cut from the remote branch (`crew worktree NNN`) and removed once the branch is pushed at hand-off, unless a `handoff` hook keeps a server up (CREW-1385)
- The crew can now push a verified branch for human review, open the pull request through hooks.pr, move the ticket to a reviewing status, and send it back to QA if the branch moves past verified_sha (CREW-1393)
- The release phase now logs whether it took the cross-ship board lock or ran with exclusion off because the board has no Locks table (CREW-1399)
- Release board lock now creates its missing Locks row and logs whether cross-ship exclusion is on (CREW-1399)
- A quiet in_progress/fixed/qa ticket with nothing engaged on it now gets a one-time crew:stalled event comment, and its holding ship raises attention; an unheld ticket is never moved to needs_info (CREW-1401)
- Stalled in_progress/fixed/qa tickets get a `crew:stalled` event and raise ship attention on the holder, or go to the operator when nobody holds them (CREW-1401)
- `crew status` now opens with a "to do" block listing what the operator owes: needs_info tickets assigned to them, needs_planning tickets and ships needing attention (CREW-1402)
- Building lanes skip a repo whose primary checkout is diverged, say why in the digest, and resume on their own once it is level (CREW-1403)

## [0.16.0] — 2026-10-06

- The runner now enforces the push at hand-off — a `fixed` ticket whose branch is not on the remote at the worktree's HEAD is sent back to `in_progress`, and the pushed sha is recorded on the ticket for QA to verify against (CREW-1380)

## [0.15.0] — 2026-10-06

- A stop for a person is now written in data (needs_info plus operator assignee, or a ship attention flag that `crew sync` raises for a diverged base and clears when level), every stop comment names its un-park condition, and a ticket that is yours but has no worktree or branch is a fresh start (CREW-1388)
- A release now pushes to the base branch before running the deploy hook, so a ship that loses the race to another never deploys a build the base branch does not carry (CREW-1400)

## [0.14.1] — 2026-10-06

- A comment posted from the app by a person whose Crew row is on another ship is now attributed to them instead of reading "(no identity)", and `crew doctor` checks the operator's identity link (CREW-1390)

## [0.14.0] — 2026-10-06

- A repo can name the one ship that releases it (`release.ship`), `crew connect` provisions the release lock row, and a missing lock row now refuses the release instead of silently skipping the lock (CREW-1384)

## [0.13.2] — 2026-10-06

- A failed release setup, build or deploy now files its alert with the failing hook's name and last output lines instead of a fixed message (CREW-1396)

## [0.13.0] — 2026-10-06

- Ship affinity leftovers: QA verification is held per ship, ship names in seat comments, crew doctor warns on unheld in-flight tickets, and a dead-ship takeover leaves a comment (CREW-1389)
- Ship affinity leftovers: QA verification is held per ship (a second ship's QA skips a ticket already being verified), ship names replace uuids in the brief and digest, `crew doctor` warns about in-flight tickets with no live ship hold, and taking over a dead ship's ticket leaves a comment (ISSUE-1389)

## [0.12.1] — 2026-10-06

- CREW-1394 — a QA resume no longer overwrites another live ship's hold on a qa/fixed ticket; the ticket is verified without re-stamping the hold.

## [0.12.0] — 2026-10-06

- Ship affinity: a ticket held by a dead ship is taken over cleanly, so the returning ship cannot resume it a second time (ISSUE-1386)
- Ship affinity (CREW-1386): a ticket held by one live ship is off-limits to every other ship's building lanes, the hold lives in its own `held_by_ship_id` column and survives an operator's re-`accepted` and a QA bounce, and it is released by the runner when the ticket reaches `fixed`/`verified`.
- A ticket claimed by one ship is now off-limits to every other live ship, even if the operator sets it back to accepted, so a QA bounce or hand-back can no longer lead two ships to build the same ticket (CREW-1386)
- A ticket claimed by one ship is now off-limits to every other live ship, so a QA bounce or hand-back can no longer lead two ships to build the same ticket (CREW-1386)

## [0.11.0] — 2026-10-06

- A release now refuses to deploy if another ship's release landed on origin meanwhile, cleans up checkouts a crashed release left behind, rebuilds the primary checkout's dist/ after releasing, and names hand commits that make the base unsafe (CREW-1383)
- The release phase cuts each release in a temporary checkout of the remote base and pushes it fast-forward, so a failed push leaves nothing behind on the primary checkout, and ticket worktrees are cut from the remote base (CREW-1383)

## [0.10.2] — 2026-10-06

- crew install, uninstall --all and doctor now also find loaded launchd crew jobs whose plist is already gone, whatever checkout hash they carry (CREW-1381)

## [0.10.1] — 2026-10-06

- Released persona prompt changes now reach the lanes on the next run without a manual `crew agents sync`; a workspace admin's own edit to a persona row still takes precedence (ISSUE-1382)

## [0.10.0] — 2026-10-06

- A release no longer proceeds on a base branch carrying local commits its remote lacks; it stops and says how to reconcile (CREW-1379)
- A diverged or ahead base branch is a hard stop for cutting ticket worktrees: `crew sync` exits 1, and `crew status`/`crew doctor` report it (CREW-1379)

## [0.9.0] — 2026-10-06

- CREW-1376 — `crew install` refuses, rather than removes, a foreign launchd unit whose ProgramArguments it cannot read, unless `--replace`
- CREW-1376 — `crew install` clears launchd units left by a crew installed from another path (a stale one is removed; a live other install is refused unless `--replace`), `crew uninstall --all` removes every crew launchd unit, and `crew doctor` lists foreign units

## [0.8.0] — 2026-10-05

- `crew connect` registers the Tablation MCP server with Claude Code when it is missing, using the key it just resolved; `crew doctor` reports it, `--no-mcp` opts out (CREW-1378)

## [0.7.1] — 2026-10-05

- Host Passengers reports a `docker` missing from the scheduler PATH with the directory to add to `ship.extraPath`, in `crew doctor`, `crew install` and the passengers timer (CREW-1375)

## [0.7.0] — 2026-10-05

- CREW-1371 — tickets and comments record the seat and ship that wrote them, and the queue digest names who filed each ticket, once the workspace's Issues and Comments templates have the new columns
- Queue digest shows who filed each ticket (CREW-1371)
- CREW-1371 — release alerts and failure tickets are credited to a per-ship "Release agent" Crew row instead of the Developer agent, and agents record the seat and ship that filed a ticket when the workspace has those columns
- CREW-1371 — tickets and comments record the seat and ship that wrote them, once the workspace's Issues template has the new columns

## [0.6.1] — 2026-10-05

- `crew pause` now stops the release timer and `crew daemon` too; `crew pause release` pauses only shipping (CREW-1372)
- `crew daemon` honors `crew pause` too: a paused ship claims no tickets and posts no comments until resumed (CREW-1372)
- `crew pause` now stops the release timer as well (merge, deploy, release), and `crew pause release` pauses shipping alone (CREW-1372)

## [0.6.0] — 2026-10-05

- Host Passengers runs the container image published to Docker Hub for this crew version, so `crew install` no longer needs a crew repo checkout to start it (CREW-1369)
- `crew install` pulls the Host Passengers image up front and reports a failed pull; `crew doctor` shows the image and whether it is present (CREW-1369)
- `ship.passengerImage` (or CREW_PASSENGER_IMAGE) runs a locally built Host Passengers image instead of the published one (CREW-1369)

## [0.5.0] — 2026-10-05

- `crew doctor` checks that the agent binary and git resolve on the PATH the scheduler gives the daemon, and says where to fix it when they do not (CREW-1365)
- Daemon no longer retries a failed agent spawn with zero backoff. A role whose agent binary cannot start backs off, is parked after repeated failures, and writes no Agent Log error row per attempt (CREW-1365)
- Ship-level attention items (a parked role, a hook command missing from the scheduler PATH, a stalled release timer) are shown on the Ships row, in `crew status`, and announced where a client or `hooks.notify` exists (CREW-1373)

## [0.4.1] — 2026-10-05

- `crew doctor` checks that the agent binary and git resolve on the PATH the scheduler gives the daemon, and says where to fix it when they do not (CREW-1365)
- Daemon no longer retries a failed agent spawn with zero backoff. A role whose agent binary cannot start backs off, is parked after repeated failures, and writes no Agent Log error row per attempt (CREW-1365)

## [0.4.0] — 2026-10-05

- A verified ticket whose commit already shipped in an earlier release is stamped deployed instead of being parked as stranded, and a test gate that stays red for 3 cycles is reported on the tickets it holds back (CREW-1368)

## [0.3.0] — 2026-10-05

- Remote ticket-branch cleanup deletes only a deployed ticket's own branch (`issue-N`, `<prefix>-N`, optional `-slug`), never other branches whose name merely contains its number (CREW-1364)
- Ticket branches are now pushed at the `fixed` hand-off and found on the remote by QA and the release phase, so a ticket built on one ship can be verified and released from another; the pushed branch is deleted after release, and a stranded-verified flag waits 30 minutes (and a successful fetch) before escalating (CREW-1364)

## [0.2.0] — 2026-10-05

- `crew repos add` takes optional route, repo name and path — run from inside a checkout it uses the current directory, the only configured route, and the origin remote's repo name (CREW-1362)

## [0.1.7] — 2026-10-05

- `merged_at` now records the merge commit's own date instead of the stamp time, so it no longer mirrors `released_at` in ci_* modes (CREW-1361)
