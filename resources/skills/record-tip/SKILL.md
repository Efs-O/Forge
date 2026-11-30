---
name: record-tip
description: Record a mistake as one line in the project's tips table (docs/CODING_TIPS.md). Load only when the user asks you to record a tip.
---

# record-tip

Forge injects `docs/CODING_TIPS.md` (this project's tips) and the shipped tips
table into every prompt. Agents do not record tips on their own; use this skill
only when the user asks for a tip to be recorded.

## Steps

1. Search both tables in your prompt for the tool name and for a phrase from the
   error. If a line already covers the mistake, sharpen that line with the exact
   syntax that failed instead of adding a second one. The write tool refuses a
   line the table already has.
2. Write one line, at most 300 characters:
   `what I wrote → what happened → what to write instead`, with the error's first
   words copied exactly.
3. Put it under the matching heading: `## READ`, `## SEARCH`, `## EDIT`,
   `## WRITE`, `## RUN`, `## GIT`, `## TEST`, `## PATHS`, `## DELEGATE` or
   `## FORENSICS`. A mistake with a Forge tool goes under `## FORGE_TOOLS` and
   starts with the tool's name and ` · ` (`` 1. `read_file` · … ``). Number it
   after the last line in its section. Create `docs/CODING_TIPS.md` with a
   `# Coding tips` title if it does not exist.
4. Name the change in your final answer, so the user sees what was added.

A line that reads like general advice rather than exact syntax does not belong
here. When the code later refuses the mistake, delete the line.
