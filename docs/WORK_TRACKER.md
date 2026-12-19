# Work tracker reference

<!-- Generated from src/tracker-interface.ts by `node --experimental-strip-types scripts/gen-tracker-reference.ts`. Do not edit by hand. -->

Interface `work-tracker`, owner `crew`, version 1.10. This crew reads versions 1.0 or a later 1.x.

An app that implements this interface declares a mapping from each role below to its own table, field or status value, and crew reads the app through that mapping. A table or column keeps working under any name as long as the mapping says so. An app that declares nothing is read from the defaults in the last column, found by table display name, and crew raises a non-blocking attention item asking the operator to update the app’s template.

## Tables

| Role | Default name | Required | What goes wrong without it |
| --- | --- | --- | --- |
| `issues` | Issues | yes | Without it crew has no tickets to work. |
| `comments` | Comments | yes | Without it crew cannot read answers or post progress. |
| `crew` | Crew | yes | Without it crew has no seats to act as and no people to hand work to. |
| `projects` | Projects | no | Without it tickets cannot be routed by project or work mode. |
| `repos` | Repos | no | Without it a ticket cannot name the repository it belongs to. |
| `ships` | Ships | no | Without it several machines cannot share one board. |
| `epics` | Epics | no | Without it tickets cannot belong to an epic. |
| `maps` | Maps | no | Without it a ticket cannot cite its epic’s planning document. |
| `periscopes` | Periscopes | no | Without it crew cannot host live previews. |
| `locks` | Locks | no | Without it ships cannot take the release lock through the board. |
| `questions` | Questions | no | Without it a seat that parks a ticket for an answer cannot also ask the question as a record with proposed answers; the comment still carries it. |
| `answers` | Answers | no | Without it a question cannot offer proposed answers. |
| `styleGuides` | Style Guides | no | Without it a repository cannot follow a style guide. |
| `styleGuideTokens` | Style Guide Tokens | no | Without it a style guide has no colors, text styles, measures or icon rules. |
| `styleGuideEntries` | Style Guide Entries | no | Without it a style guide has no components, surfaces or patterns. |
| `styleGuideExamples` | Style Guide Examples | no | Without it a style guide entry has no examples. |
| `patterns` | Patterns | no | Without it a project has no reusable multi-repository work to run, and no brief carries a pattern. |
| `patternSteps` | Pattern Steps | no | Without it a pattern has no steps, so a run files no tickets. |
| `patternInputs` | Pattern Inputs | no | Without it a pattern cannot ask for the values a run needs, so a brief cannot carry them. |

## Issues fields

| Role | Default column | Shape | Required | What goes wrong without it |
| --- | --- | --- | --- | --- |
| `issues.key` | `issue_id` | any column, plain or computed | yes | Without it tickets cannot be named in branches, comments or logs. |
| `issues.tag` | `issue_tag` | any column, plain or computed | no | Without it branches fall back to plain `issue-<number>` names. |
| `issues.title` | `title` | a text field | yes | Without it crew cannot show or file a ticket. |
| `issues.status` | `status` | a choice field | yes | Without it crew cannot tell which tickets to work. |
| `issues.assignee` | `assignee_id` | a link field | yes | Without it crew cannot claim a ticket or see who holds one. |
| `issues.priority` | `priority` | a choice field | yes | Without it tickets cannot be ordered by urgency. |
| `issues.severity` | `severity` | a choice field | yes | Without it tickets cannot be ordered by severity. |
| `issues.slice` | `project_id` | a link field | yes | Without it tickets cannot be partitioned by project. |
| `issues.repo` | `repo_id` | a link field | yes | Without it crew cannot tell which checkout a ticket belongs to. |
| `issues.parent` | `parent_id` | a link field | no | Without it coordinating tickets cannot roll up their children. |
| `issues.blockedBy` | `blocked_by` | a link (one or several) field | yes | Without it crew cannot park a ticket behind its dependencies. |
| `issues.updatedAt` | `updated_at` | any column | yes | Without it crew cannot tell what changed since the last poll. |
| `issues.needsDesign` | `needs_design` | a boolean field | no | Without it tickets cannot be split between the dev and design lanes. |
| `issues.attachments` | `attachments` | a file (one or several) field | no | Without it a seat cannot open a ticket’s screenshots. |
| `issues.reportType` | `report_type` | a choice field | no | Without it questions, investigations and coordinating tickets are treated as builds. |
| `issues.epic` | `epic_id` | a link field | no | Without it tickets cannot belong to an epic. |
| `issues.author` | `filed_by_id` | a link field | no | Without it a filed ticket does not name its filer. |
| `issues.operator` | `operator_id` | a link field | no | Without it a filed ticket does not name the person responsible for it, so per-person counts miss it. |
| `issues.ship` | `ship_id` | a link field | no | Without it a ticket does not name the machine it was filed from. |
| `issues.heldBy` | `held_by_ship_id` | a link field | no | Without it two machines can claim the same ticket. |
| `issues.resolutionNote` | `resolution_note` | a text field | no | Without it a close that needs a reason cannot give one. |
| `issues.verifiedSha` | `verified_sha` | a text field | no | Without it review cannot tell whether the verified branch changed. |
| `issues.prRef` | `pr_ref` | a text field | no | Without it the merged hook cannot be told which pull request it ends. |
| `issues.branchUrl` | `branch_url` | a text field | no | Without it the ticket does not link to its pushed branch. |
| `issues.prUrl` | `pr_url` | a text field | no | Without it the ticket does not link to its pull request. |
| `issues.externalId` | `external_id` | a text field | no | Without it imported tickets cannot be told from hand-filed ones. |
| `issues.position` | `position` | a number field | no | Without it the board’s manual order is ignored. |
| `issues.agentRuns` | `agent_runs` | a number field | no | Without it per-ticket run counts are not kept. |
| `issues.tokensIn` | `tokens_in` | a number field | no | Without it per-ticket token spend is not kept. |
| `issues.tokensOut` | `tokens_out` | a number field | no | Without it per-ticket token spend is not kept. |
| `issues.cacheReadTokens` | `cache_read_tokens` | a number field | no | Without it per-ticket token spend is not kept. |
| `issues.cacheWriteTokens` | `cache_write_tokens` | a number field | no | Without it per-ticket token spend is not kept. |
| `issues.costUsd` | `cost_usd` | a number field | no | Without it per-ticket spend is not kept. |
| `issues.labels` | `labels` | any column | no | Without it every ticket follows the route default for pull request review. |
| `issues.crewAssisted` | `crew_assisted` | a boolean field | no | Without it tickets the crew worked are not marked. |
| `issues.description` | `description` | a text field | no | Without it the platform cannot tell its own setup tickets from a first ticket, and cannot write one. |
| `issues.needsPlanning` | `needs_planning` | a boolean field | no | Without it the platform counts every ticket in a demand status as plannable, including ones a person still owes scoping. |
| `issues.patternStep` | `pattern_step_id` | a link field | no | Without it a ticket cannot say which step of the pattern it is, so a brief cannot mark it in the step order. |

## Comments fields

| Role | Default column | Shape | Required | What goes wrong without it |
| --- | --- | --- | --- | --- |
| `comments.parent` | `ticket_id` | a link field | yes | Without it a comment cannot be tied to its ticket. |
| `comments.body` | `body` | a text field | yes | Without it a comment has no text. |
| `comments.author` | `team_member_id` | a link field | yes | Without it crew cannot tell its own comments from a person’s. |
| `comments.createdAt` | `created_at` | any column | yes | Without it comments cannot be ordered. |
| `comments.ship` | `ship_id` | a link field | no | Without it a comment does not name the machine that posted it. |
| `comments.publicReply` | `is_public_reply` | a boolean field | no | Without it replies from a public form are read as the team’s. |
| `comments.authorName` | `author_name` | a text field | no | Without it a public reporter’s name is lost. |

## Crew fields

| Role | Default column | Shape | Required | What goes wrong without it |
| --- | --- | --- | --- | --- |
| `crew.userId` | `user_id` | any column | no | Without it the platform cannot find the adding member’s seat (the field holds the workspace membership id of the person the seat is). |
| `crew.projects` | `projects` | a link field | no | Without it a seat cannot be limited to some projects; every seat works every project it can reach. When an agent seat lists projects it takes tickets only from those; a person’s row is never restricted. |
| `crew.githubLogin` | `github_login` | a text field | no | Without it crew reads no pull request feedback: nobody can be recognized as a person who may approve it. |

## Projects fields

| Role | Default column | Shape | Required | What goes wrong without it |
| --- | --- | --- | --- | --- |
| `projects.workMode` | `work_mode` | a choice field | no | Without it every project is worked automatically. |
| `projects.archived` | `archived` | a boolean field | no | Without it a project cannot be retired: its tickets keep being worked. |

## Repos fields

| Role | Default column | Shape | Required | What goes wrong without it |
| --- | --- | --- | --- | --- |
| `repos.name` | `name` | a text field | no | Without it a repository has no short name to show or route by. |
| `repos.remote` | `remote` | a text field | no | Without it the platform cannot tell which `owner/name` a repository is. |
| `repos.enabled` | `enabled` | a boolean field | no | Without it the platform cannot tell a repository crew works from one it has switched off. |
| `repos.ciProvider` | `ci_provider` | any column | no | Without it the platform cannot tell which CI system a repository uses (a text or choice field). |
| `repos.platform` | `platform` | any column | no | Without it the setting cannot be set in the app; the repository’s own file, the ship or the default decides it. |
| `repos.releaseMode` | `release_mode` | any column | no | Without it the setting cannot be set in the app; the repository’s own file, the ship or the default decides it. |
| `repos.versioning` | `versioning` | any column | no | Without it the setting cannot be set in the app; the repository’s own file, the ship or the default decides it. |
| `repos.versionFiles` | `version_files` | a text field | no | Without it the setting cannot be set in the app; the repository’s own file, the ship or the default decides it. |
| `repos.changelogPath` | `changelog_path` | a text field | no | Without it the setting cannot be set in the app; the repository’s own file, the ship or the default decides it. |
| `repos.verifyMatch` | `verify_match` | any column | no | Without it the setting cannot be set in the app; the repository’s own file, the ship or the default decides it. |
| `repos.verifyTimeoutSeconds` | `verify_timeout_seconds` | a number field | no | Without it the setting cannot be set in the app; the repository’s own file, the ship or the default decides it. |
| `repos.verifyIntervalSeconds` | `verify_interval_seconds` | a number field | no | Without it the setting cannot be set in the app; the repository’s own file, the ship or the default decides it. |
| `repos.branchBase` | `branch_base` | a text field | no | Without it the setting cannot be set in the app; the repository’s own file, the ship or the default decides it. |
| `repos.branchName` | `branch_name` | a text field | no | Without it the setting cannot be set in the app; the repository’s own file, the ship or the default decides it. |
| `repos.branchPush` | `branch_push` | a text field | no | Without it the setting cannot be set in the app; the repository’s own file, the ship or the default decides it. |
| `repos.branchRemote` | `branch_remote` | a text field | no | Without it the setting cannot be set in the app; the repository’s own file, the ship or the default decides it. |
| `repos.branchLowercase` | `branch_lowercase` | a boolean field | no | Without it the setting cannot be set in the app; the repository’s own file, the ship or the default decides it. |
| `repos.worktreePrefix` | `worktree_prefix` | a text field | no | Without it the setting cannot be set in the app; the repository’s own file, the ship or the default decides it. |
| `repos.worktreeCopy` | `worktree_copy` | a text field | no | Without it the setting cannot be set in the app; the repository’s own file, the ship or the default decides it. |
| `repos.triagePolicyPath` | `triage_policy_path` | a text field | no | Without it the setting cannot be set in the app; the repository’s own file, the ship or the default decides it. |
| `repos.designGuidePath` | `design_guide_path` | a text field | no | Without it the setting cannot be set in the app; the repository’s own file, the ship or the default decides it. |
| `repos.styleGuideCopyPath` | `style_guide_copy_path` | a text field | no | Without it the setting cannot be set in the app; the repository’s own file, the ship or the default decides it. |
| `repos.appUrl` | `app_url` | a text field | no | Without it the setup checklist has no link to where the app is served. |
| `repos.project` | `project_id` | a link field | no | Without it setup tickets cannot tell which project a repository belongs to. This is the repository’s home project. |
| `repos.projects` | `projects` | a link field | no | Without it only the repository’s home project can work tickets in it. The other projects whose tickets may be worked there; the home project is not repeated. |
| `repos.settingsOverridden` | `settings_overridden` | a text field | no | Without it the app cannot mark the settings a repository’s own file overrides. |
| `repos.styleGuide` | `style_guide_id` | a link field | no | Without it a repository cannot name the style guide it follows. |

## Epics fields

| Role | Default column | Shape | Required | What goes wrong without it |
| --- | --- | --- | --- | --- |
| `epics.status` | `status` | a choice field | no | Without it crew cannot keep an epic’s status from its tickets. |
| `epics.key` | `epic_id` | any column, plain or computed | no | Without it an epic has no name in the log. |
| `epics.pattern` | `pattern_id` | a link field | no | Without it an epic cannot say which pattern it is a run of, so a brief carries no pattern. |
| `epics.patternSnapshot` | `pattern_snapshot` | a text field | no | Without it a brief cannot carry the frozen copy of the pattern the run was approved with, so editing the pattern would change work in flight. |

## Maps fields

| Role | Default column | Shape | Required | What goes wrong without it |
| --- | --- | --- | --- | --- |
| `maps.epic` | `epic_id` | a link field | no | Without it a Map cannot be matched to its epic. |
| `maps.title` | `title` | a text field | no | Without it a Map has no name in a brief. |
| `maps.content` | `content` | a text field | no | Without it a brief cannot carry the Map. |
| `maps.conversation` | `conversation` | a text field | no | Without it the interview record cannot be pointed at. |
| `maps.status` | `status` | a choice field | no | Without it the active Map cannot be told from a draft. |
| `maps.version` | `version` | any column, plain or computed | no | Without it a brief cannot name the Map’s version. |

## Questions fields

| Role | Default column | Shape | Required | What goes wrong without it |
| --- | --- | --- | --- | --- |
| `questions.parent` | `ticket_id` | a link field | no | Without it a question cannot be tied to the ticket it is about, so crew writes none. |
| `questions.text` | `question` | a text field | no | Without it a question has no words. |
| `questions.status` | `status` | a choice field | no | Without it crew cannot tell an open question from an answered or withdrawn one. |
| `questions.askedBy` | `asked_by_id` | a link field | no | Without it a question does not say which seat asked it, so crew cannot withdraw its own earlier question. |
| `questions.addressedTo` | `addressed_to_id` | a link field | no | Without it a question does not say who it is waiting on. |
| `questions.answeredBy` | `answered_by_id` | a link field | no | Without it an answered question does not say who answered. |
| `questions.chosenAnswer` | `chosen_answer_id` | a link field | no | Without it an answered question does not say which answer was chosen. |

## Answers fields

| Role | Default column | Shape | Required | What goes wrong without it |
| --- | --- | --- | --- | --- |
| `answers.question` | `question_id` | a link field | no | Without it an answer cannot be tied to its question, so crew offers none. |
| `answers.label` | `label` | a text field | no | Without it an answer has no short label to show on a button. |
| `answers.detail` | `detail` | a text field | no | Without it an answer has no full instruction to act on when chosen. |
| `answers.order` | `position` | a number field | no | Without it the answers show in the order they were created, not the order the seat intended. |

## Style Guides fields

| Role | Default column | Shape | Required | What goes wrong without it |
| --- | --- | --- | --- | --- |
| `styleGuides.name` | `name` | any column | no | Without it that part is missing from the style guide document crew gives a seat. |
| `styleGuides.version` | `version` | any column | no | Without it that part is missing from the style guide document crew gives a seat. |
| `styleGuides.summary` | `summary` | a text field | no | Without it that part is missing from the style guide document crew gives a seat. |
| `styleGuides.principles` | `principles` | a text field | no | Without it that part is missing from the style guide document crew gives a seat. |
| `styleGuides.foundation` | `foundation` | a text field | no | Without it that part is missing from the style guide document crew gives a seat. |
| `styleGuides.notes` | `notes` | a text field | no | Without it that part is missing from the style guide document crew gives a seat. |
| `styleGuides.logo` | `logo` | a file (one or several) field | no | Without it that part is missing from the style guide document crew gives a seat. |
| `styleGuides.referenceImages` | `reference_images` | a file (one or several) field | no | Without it that part is missing from the style guide document crew gives a seat. |
| `styleGuides.contentChangedAt` | `content_changed_at` | a date field | no | Without it that part is missing from the style guide document crew gives a seat. |

## Style Guide Tokens fields

| Role | Default column | Shape | Required | What goes wrong without it |
| --- | --- | --- | --- | --- |
| `styleGuideTokens.guide` | `style_guide_id` | a link field | no | Without it that part is missing from the style guide document crew gives a seat. |
| `styleGuideTokens.kind` | `kind` | any column | no | Without it that part is missing from the style guide document crew gives a seat. |
| `styleGuideTokens.group` | `group` | a text field | no | Without it that part is missing from the style guide document crew gives a seat. |
| `styleGuideTokens.label` | `label` | a text field | no | Without it that part is missing from the style guide document crew gives a seat. |
| `styleGuideTokens.tokenName` | `token_name` | a text field | no | Without it that part is missing from the style guide document crew gives a seat. |
| `styleGuideTokens.lightValue` | `light_value` | a text field | no | Without it that part is missing from the style guide document crew gives a seat. |
| `styleGuideTokens.darkValue` | `dark_value` | a text field | no | Without it that part is missing from the style guide document crew gives a seat. |
| `styleGuideTokens.value` | `value` | a text field | no | Without it that part is missing from the style guide document crew gives a seat. |
| `styleGuideTokens.recipe` | `recipe` | a text field | no | Without it that part is missing from the style guide document crew gives a seat. |
| `styleGuideTokens.sampleText` | `sample_text` | a text field | no | Without it that part is missing from the style guide document crew gives a seat. |
| `styleGuideTokens.usage` | `usage` | a text field | no | Without it that part is missing from the style guide document crew gives a seat. |
| `styleGuideTokens.position` | `position` | a number field | no | Without it that part is missing from the style guide document crew gives a seat. |

## Style Guide Entries fields

| Role | Default column | Shape | Required | What goes wrong without it |
| --- | --- | --- | --- | --- |
| `styleGuideEntries.guide` | `style_guide_id` | a link field | no | Without it that part is missing from the style guide document crew gives a seat. |
| `styleGuideEntries.kind` | `kind` | any column | no | Without it that part is missing from the style guide document crew gives a seat. |
| `styleGuideEntries.name` | `name` | any column | no | Without it that part is missing from the style guide document crew gives a seat. |
| `styleGuideEntries.origin` | `origin` | any column | no | Without it that part is missing from the style guide document crew gives a seat. |
| `styleGuideEntries.summary` | `summary` | a text field | no | Without it that part is missing from the style guide document crew gives a seat. |
| `styleGuideEntries.rules` | `rules` | a text field | no | Without it that part is missing from the style guide document crew gives a seat. |
| `styleGuideEntries.variants` | `variants` | a text field | no | Without it that part is missing from the style guide document crew gives a seat. |
| `styleGuideEntries.builtFrom` | `built_from` | a link field | no | Without it that part is missing from the style guide document crew gives a seat. |
| `styleGuideEntries.position` | `position` | a number field | no | Without it that part is missing from the style guide document crew gives a seat. |

## Style Guide Examples fields

| Role | Default column | Shape | Required | What goes wrong without it |
| --- | --- | --- | --- | --- |
| `styleGuideExamples.entry` | `entry_id` | a link field | no | Without it that part is missing from the style guide document crew gives a seat. |
| `styleGuideExamples.image` | `image` | a file (one or several) field | no | Without it that part is missing from the style guide document crew gives a seat. |
| `styleGuideExamples.snippet` | `snippet` | a text field | no | Without it that part is missing from the style guide document crew gives a seat. |
| `styleGuideExamples.caption` | `caption` | a text field | no | Without it that part is missing from the style guide document crew gives a seat. |
| `styleGuideExamples.position` | `position` | a number field | no | Without it that part is missing from the style guide document crew gives a seat. |

## Changes in version 1.10

Adds the optional pattern tables (`patterns`, `patternSteps`, `patternInputs`) and three optional field roles: `epics.pattern` (a link to the pattern an epic is a run of), `epics.patternSnapshot` (long text, the frozen copy of the pattern as the run was approved) and `issues.patternStep` (a link to the pattern step a ticket carries out). A workspace without them, including every app at an earlier 1.x, behaves as before.

## Changes in version 1.9

Adds the optional role `styleGuideTokens.value` (default column `value`, a text field): the value of a measure or an icon rule, since `light_value` and `dark_value` may be color fields that hold only a color. The style guide document shows it, and shows `light_value` when it is empty, so an app without the column, including every app at an earlier 1.x, behaves as before. Colors still use the light and dark values.

## Changes in version 1.8

Adds the optional role `repos.settingsOverridden` (default column `settings_overridden`, long text). Crew writes it: the column names of the settings the repository’s own file on its base branch states differently from the row, one per line, sorted, empty when there are none. An app without the column, including every app at an earlier 1.x, behaves as before.

## Changes in version 1.7

Adds the optional style guide tables (`styleGuides`, `styleGuideTokens`, `styleGuideEntries`, `styleGuideExamples`), their fields, and `repos.styleGuide`, the guide a repository follows. For a ticket in such a repository crew assembles the guide into a Markdown document in its state directory and names it in the seat’s prompt. An app without the tables, including every app at an earlier 1.x, behaves as before.

Version 1.7 is also the first to record two optional roles that were added under 1.6 without raising the version, so "1.6" does not say whether a crew release reads them: `crew.projects` (the projects a seat is assigned to; read from crew 0.177.0) and `projects.archived` (default column `archived`, a project that is no longer worked; read from crew 0.178.0). An app without the columns behaves as before: no seat is limited and no project is archived.

## Changes in version 1.6

Adds optional `repos.*` roles for the repository settings crew reads from a repository’s row (`platform`, `release_mode`, `versioning` and the rest of the Repos fields above); `repos.ciProvider` is now read as a setting too. An empty cell, or a table without the column, means not set. The repository’s own `.crew.yaml` and the ship’s settings win over the row. Hooks, shell and sandbox settings are never read from a row. An app that adds none of the columns, including every app at an earlier 1.x, behaves as before.

## Changes in version 1.5

Adds the optional role `issues.operator` (default column `operator_id`, a link to the Crew table): the person responsible for a filed ticket. Crew sets it, on create only, to the Crew row of the machine’s operator when that row is a person with a User; it never overwrites one already set. An app that leaves the column out, including every app at an earlier 1.x, behaves as before.

## Changes in version 1.4

Adds the optional status meaning `obsolete` (default value `closed_obsolete`): closed, resolved, for a ticket overtaken or no longer wanted. It releases a dependent exactly as `wontFix` does. It counts only in an app that maps it; an app declared at an earlier 1.x, or one that leaves it unmapped, behaves as before.

## Changes in version 1.3

The roles crew only reads accept a computed field as well as a plain one: `issues.key`, `issues.tag`, `epics.key` and `maps.version`, which an app generates. `issues.attachments` asks for a file field (one or several) rather than a link field, because crew reads file references from it. Every role not named here is unchanged, and a role crew writes still asks for a plain field. An app declared at an earlier 1.x still conforms to that version and is read by this crew.

## Roles the platform reads (version 1.2)

Optional. The platform’s scheduler, project setup checklist and repository pages read `issues.description`, `issues.needsPlanning`, the `repos.*` roles and `crew.userId`. Crew itself also reads the optional `crew.projects`. An app that maps none of them, including every app at version 1.0 or 1.1, still conforms; the platform then reports the function that needs a missing role as not ready, naming the role.

## The questions part (version 1.1)

Optional. When the app maps the Questions and Answers tables and the roles below, a seat that parks a ticket for a person’s answer also writes the question as a record: one open question linked to the ticket, with two to four ordered answers (recommended first) when the choices are genuinely discrete, none when the answer is free-form. The comment is posted either way and still leads with the question. An app that maps none of it, including every app at version 1.0, still conforms and gets the comment alone. The shapes are the ones the platform’s Record choices component asks of its questions and answers tables. Crew writes the part only when the mapping carries `questions.parent`, `questions.text`, `questions.status`, `questions.askedBy`, `answers.question`, `answers.label`, `answers.detail`; the other roles are written when mapped.

| Value id | Default value | Meaning |
| --- | --- | --- |
| `open` | `open` | Waiting for a person to answer. |
| `answered` | `answered` | A person chose an answer or replied in writing. |
| `withdrawn` | `withdrawn` | The asker took it back, usually because it asked again on the same ticket. |

## Status meanings

Which statuses are open and which are resolved belongs to the interface, not to the app. A blocker stops counting only at a resolved status; `Handed off` is open and not resolved, because a ticket blocked by unmerged work is still blocked.

| Value id | Default value | Open | Resolved | Required | Meaning |
| --- | --- | --- | --- | --- | --- |
| `new` | `new` | yes | no | yes | Filed, not yet approved by a person. |
| `approved` | `accepted` | yes | no | yes | A person authorized the work. Only a person sets it. |
| `parked` | `blocked` | yes | no | yes | Approved but waiting on an unresolved dependency; crew parks and restores it. |
| `building` | `in_progress` | yes | no | yes | A seat is working it. |
| `needsHuman` | `needs_info` | yes | no | yes | A person owes an answer. |
| `handoff` | `fixed` | yes | no | yes | Built, not yet checked. Open and not resolved. |
| `verifying` | `qa` | yes | no | yes | Being checked. |
| `verified` | `verified` | yes | yes | yes | Checked and awaiting release. Resolves a blocker but is not closed. |
| `reviewing` | `reviewing` | yes | no | no | A pull request is open for human review. Only an app with a review step has it. |
| `deployed` | `closed_deployed` | no | yes | yes | Released; set by the release phase alone. |
| `wontFix` | `closed_wont_fix` | no | yes | yes | Called off without merging. |
| `duplicate` | `closed_duplicate` | no | yes | yes | Closed in favor of another ticket. |
| `completed` | `closed_completed` | no | yes | yes | Done with nothing to deploy. |
| `obsolete` | `closed_obsolete` | no | yes | no | Overtaken or no longer wanted, closed without being built. Releases a dependent exactly as Won’t fix does (interface 1.4). |
| `cantReproduce` | `closed_cant_reproduce` | no | yes | yes | Closed as written, unreproducible. |
| `draft` | `draft` | no | no | no | Held back; never polled. |
