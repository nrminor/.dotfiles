---
name: review-in-rex
description: Open a diff for human review in a floating Rex pane when the user requests tuicr, an interactive Rex review, or a review handoff at completion.
---

# Review in Rex

Present the requested diff, not an automated critique or score. Open a pane only on explicit request or a standing instruction for this session. A Rex environment alone isn't consent. When delegated, return the scope to the primary agent instead of opening a pane.

## Select the work

Use the actual repository root and verify the intended diff before launching. For a requested handoff at completion, note immutable baseline IDs before editing or rewriting history. After verification and curation, re-resolve the resulting IDs.

- New commit or contiguous linear stack: use a single revision or `first::last`. Check the range with `jj log` and confirm it includes only the intended changes. Tuicr displays a cumulative diff, not a filtered union.
- Rewritten work: prefer the delta between the pre-task and final commit IDs. Check `jj diff --from BEFORE --to AFTER --stat`. Exclude unrelated rebases, intervening work, and changes already present at the start.
- Working copy: use the no-range action only when the requested scope is the entire working copy.

For mixed work, merges, or disconnected stacks, clarify the scope if a single faithful diff isn't possible. Don't move bookmarks, rewrite history, or open empty reviews.

## Hand off once

Verify the originating Rex block is live and belongs to the intended session. Use its full ID for both session and block, not the currently focused pane. Pass arguments as JSON so numeric IDs remain strings. For example, in a POSIX shell:

```sh
rex --autostart=false do -s "$REX_BLOCK" -b "$REX_BLOCK" open_tuicr --args '{"cwd":"/absolute/repo","revisions":"FIRST::LAST"}'
```

For a snapshot delta replace `revisions` with `"from":"BEFORE","to":"AFTER"`; for the working copy pass just `cwd`. Use the action's existing terminal and theme setup. Report the scope briefly without repeating the diff or waiting for the review to close.

If the origin is uncertain or the action is unavailable, give the equivalent command in the repository instead: `tuicr -r 'FIRST::LAST'`, `jj diff --git --from BEFORE --to AFTER | tuicr --stdin`, or `tuicr -w`. Don't open a pane in another session.
