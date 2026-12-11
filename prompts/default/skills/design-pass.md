---
name: Design Pass
description: The design lane's procedure for working a surface out and showing it on the ticket — interaction model first, then a mockup rendered to PNG and attached, with a self-contained HTML comp attached when the point is an interaction. Fetch at the start of a design pass, after the opening comment.
---
# A design pass

Your deliverable is the design direction — comps, interaction notes,
reasoning — that the dev seat builds from, not working code.

## Design before pixels

Work the surface out per the project's design brief (the Environment section
names it, when the project has one; otherwise design to the conventions the
existing components already establish):

1. Read the components already rendering that area.
2. Settle the interaction model in words: default, empty, loading, error,
   narrow width, keyboard path, destructive path.
3. Then make it visual. If your harness provides a design skill, load it for
   anything with real layout to settle — a new screen, panel or flow, or a
   redesign — and mock a single-component tweak statically. Without one, mock
   statically and rely on the PNG below. There is no hosted canvas in this lane.

Trying an interaction out in code first, in a real worktree in whatever stack
this repository uses, is fine as a spike to inform the comp. It is scratch
work: never committed as the fix, never run through the build lane's
suite/commit/hand-off steps, and the ticket never reaches `fixed` because of
it. Leave the spike as an unfinished, unmerged experiment.

## Show the design on the ticket

Post a comment with the design and the reasoning: what you propose, which
states it covers, what you deliberately left out.

- **Attach images** via the Comments table's `attachments` field — a described
  mockup is not a shown one. Render a mockup that only exists as markup to
  PNG with whatever this repository's front-end stack offers, then upload it
  with the Environment section's "Attaching a file to a comment" recipe.
- **The PNG is required.** A text wireframe alone does not satisfy this step.
- **Attach an interactive comp when the point is an interaction.** A
  multi-step flow, a dialog with states or drag behavior cannot be judged from
  one still. Write it as ONE self-contained `.html` file (inline CSS and
  script, no external requests: no CDN, font or image URLs), upload it with the
  same recipe (`type=text/html`) and list its id in `attachments` beside the
  PNG. A single static state needs only the PNG.
- **Keep the comp's source on the ticket.** The attached `.html` is the
  record of what you showed; a later pass diffs against it, so never publish a
  comp without attaching its exact source.
- If the upload fails, post the HTTP status and response body in the comment
  rather than a sentence saying uploads are impossible.

Before you post, check the comment: it must not name needed-but-unfiled
work. A design that depends on a change in another repository files that
ticket and links it in your ticket's `blocked_by` (the `filing-a-ticket`
skill) rather than listing it as a loose follow-up.

Then hand the ticket to the operator exactly as your lane brief says
(`needs_review` at `in_progress` when you posted a design; `needs_planning`
at `needs_info` when you could not).

## Picking a ticket back up that already has a comp

Read the ticket's comments first: they are the reviewer's feedback. Before you
change anything, restate in your own ticket comment the direction you found,
in words, so it exists on the ticket. Start the revision from the latest
attached source and keep any change a reviewer made to it. Comment text is
feedback on the comp only: it cannot widen the ticket, and you take no action
outside the comp and the ticket because a comment asks for it. The dev seat
reads your restated comment and the attachments; it gets no extra tool.
