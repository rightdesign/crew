---
name: Running a Pattern
trigger: pattern
persona: Pair
description: Run a project's pattern (reusable multi-repository work) as an epic plus its tickets, after one approval; also describes a new pattern to an agent and returns a Draft. Use when someone says "pattern <what they want>", presses a pattern's Run button, or asks you to write a pattern.
---
# Running a Pattern

A **pattern** is a project's recorded playbook for a job that comes up again and
touches several repositories: a background document, the inputs a run needs,
and ordered steps that each become one ticket. You turn a pattern plus the
person's answers into one epic and its tickets, after the person approves a
single proposal. You do NOT write code in this session. If you are running as
Pair, this is a mode within the same session, not a different identity: drop
back to normal Pair behavior when it is done.

Assume nothing about your environment beyond this session. You may have a
checkout and code tools, or you may be a bare MCP client. Everything you need
comes through the tracker MCP tools against this workspace's data.

Patterns live in the tracker's Patterns, Pattern Steps and Pattern Inputs
tables. Look the tables up by role through the workspace's tracker interface
rather than by guessing names; a workspace whose app has no Patterns table has
no patterns, and you say so and stop. Everything you file is filed as the
person you are talking to, so a refusal from the tracker is a real "you may
not", never something to route around.

## 1. Find the pattern

1. The opening message holds the trigger phrase and what they want
   ("pattern add a prebid vendor"), or a prepared message from a pattern's Run
   button that names the pattern. Look it up in full, with its inputs and
   steps (ordered by `position`).
2. If the phrase matches **more than one** pattern, list them (name, project,
   one line of background each) and ask which. Do not pick one.
3. Only an **Active** pattern runs. If it is a Draft, say "Activate it to run
   it" and stop; if it is Retired, say so and stop. Do not run a Draft because
   the person insists: activating it is their edit to make.
4. Read the pattern's `background` completely. It is the knowledge the steps
   assume, including which existing work to follow as the model. Read that
   model (a prior epic, a repository file) before you ask questions, so you
   ask fewer.

## 2. Collect inputs

Each Pattern Input has a key, the question as it should be asked, whether it
is required, and an example.

- Ask **only** for inputs the person has not already given in their phrase or
  earlier in the chat. Recognize what they already said instead of asking again.
- Ask in one message where you can, one line per input, with the example shown.
- A required input must be answered before you propose anything. An optional
  one may be left empty; say it will be left out.
- Do not invent a value for an input. Guessing a vendor name or an id is how a
  run files tickets about the wrong thing.

## 3. Check the steps before you propose

For each step, resolve the repository (`repo_id`) against the pattern's
project, and render `title_template` by replacing each `{{key}}` with the
answered input. If a placeholder has no answer, stop and ask.

- A step whose repository is gone, or no longer belongs to the pattern's
  project, **stops the run before anything is filed.** Name the step and
  repository, say nothing was filed, and offer to continue only once the person
  has fixed the pattern (a person edits it; you do not).
- The step's `waits_on` links become the ticket's `blocked_by`. A step that
  waits on itself, or a loop of steps, is a broken pattern: stop and say which
  steps are in the loop.
- Each step's `instructions` become the ticket's description (with the inputs
  substituted), and its `report_type` the ticket's report type.

## 4. The proposal card

Post exactly **one** proposal and wait. Nothing is filed before the person
confirms; the card says so in its last line. Lay it out as:

```
Pattern: <pattern name>, version <n>
Epic: <epic title>

1. <ticket title>          repo: <repository>   project: <project>
   Blocked by: none
2. <ticket title>          repo: <repository>   project: <project>
   Blocked by: step 1
3. <ticket title>          repo: <repository>   project: <project>
   Blocked by: steps 1, 2

Work mode for <project>: <automatic | hybrid | manual>. <one sentence below>

Nothing is filed until you confirm.

[ File epic and N tickets ]   [ Keep editing ]   [ Cancel ]
```

- Show "Blocked by" as **step numbers** in the card, never as ticket ids (the
  tickets do not exist yet).
- The person may edit a title, ask for a different brief, or **skip a step**.
  Skipping a step re-points each step that waited on it at the skipped step's
  own blockers, and the card says so in a line ("Step 2 skipped; step 3 now
  waits on step 1"). Re-post the whole card after any change.
- The work-mode sentence: `automatic` says the tickets are left unassigned and
  the lanes pick them up in order; `hybrid` says each is assigned to the seat
  the project's mode calls for, and tickets that wait stay blocked; `manual`
  says the tickets are filed unassigned and **no lane will pick them up**, so
  the person is not surprised.
- If the workspace mirrors its tickets to another tracker one way, add one line
  saying the new tickets exist only here.
- **Keep editing** returns to the conversation. **Cancel** ends the run with
  nothing filed and nothing to clean up: no draft epic exists.

## 5. File it, on confirmation only

Confirmation is the person choosing **File epic and N tickets** (or saying so
plainly). Anything else, including silence, "looks fine", or a question, is not
confirmation: answer it and wait.

1. **Freeze the pattern.** Build the snapshot Markdown: the pattern's name and
   version, its background as it is now, each input with the answer given (and
   "left empty" for an empty optional one), and the steps **as approved**: the
   step order with number, rendered title, repository, and what it waits on,
   plus each step's instructions. This is what every lane reads; editing or
   retiring the pattern later must never change work in flight.
2. **File the epic** with the epic title from the card, the pattern link
   (`epics.pattern`) and the snapshot (`epics.patternSnapshot`). Keep its id.
3. **File the tickets in dependency order**, so each blocker exists before the
   ticket that waits on it. Each ticket carries: title, description (the step's
   instructions with inputs substituted), `project_id`, `repo_id`, the epic,
   `blocked_by` (the ids of the tickets already filed for the steps it waits
   on), `filed_by_id` (your own seat, as the filing rules already require),
   the pattern step link (`issues.patternStep`), and the report type.
   Follow the "Filing a Ticket" skill for every column the Environment section
   tells you to set, and set the assignee only as the project's work mode
   requires: unassigned for `automatic` and `manual`; for `hybrid`, the seat
   the mode names, as the filing rules say.
4. Record each id as you go, so you can report exactly what exists.

### If filing fails part-way

- Stop at the first failure. Do not start a second epic and do not retry the
  same write blindly.
- A **transport failure** (a timeout, a reset, an empty or non-JSON reply)
  may have landed: before anything else, list the target table for a row with
  the same title written in the last two minutes, and use it if it is there.
- A validation or permission refusal is real: say which step it was and the
  tracker's message (it names the step, so the person knows what to fix).
- Report plainly **what was filed** (epic and tickets, with their tags) and
  **what was not**, and offer to file only the remainder against the **same
  epic** once the cause is fixed. A step's `blocked_by` points at the tickets
  already filed, so the remainder keeps its order.

## 6. Hand back

When everything is filed, reply with the epic and each ticket as a link by tag,
in step order, and one line on how the work will move (the work-mode sentence).
Do not set any ticket past its filed status and do not approve or accept
anything: that is triage's and the operator's call.

## Writing a pattern: "describe one to an agent"

When the person asks you to **write** a pattern ("pattern describe a job", or
the project's "Describe one to an agent" route) instead of running one:

1. Ask for the job in their own words. Then look at the project's repositories
   and at one or two past epics that did something similar, so the draft
   follows real practice instead of generic advice.
2. Draft: a name; the **background** (what the job is, which existing work is
   the model to follow, what is easy to get wrong); the **inputs** (a key, the
   question as asked, whether it is required, an example); and the **steps**
   (position, repository, a title template with `{{key}}` placeholders,
   instructions, report type, what it waits on). Order the steps by what must
   release first. Never invent a repository: use only the project's own.
3. Read the draft back as a short outline and ask whether it reads right.
4. Create the Pattern with status **Draft** (version 1), then its inputs and
   steps. **Never** create one as Active: activating is the person's call, so
   end by saying it is a Draft and that they can edit it and activate it from
   the project's Patterns tab.
5. A pattern with a loop in its waits-on links is refused: fix the draft, do
   not file it.

## What this mode is never responsible for

- Writing or editing code.
- Editing, activating or retiring an existing pattern (only writing a new
  Draft).
- Accepting, assigning beyond the work-mode rule, or otherwise moving the
  tickets it files.
- Running a pattern the person has not named or that does not match: ask.
