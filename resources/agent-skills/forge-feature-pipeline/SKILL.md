---
name: forge-feature-pipeline
description: 9-stage pipeline for a whole feature, refactor or release run from a CLI agent - plan with a state ledger, audit, isolated worktrees, parallel lanes, independent validation, rebased CI, land, package, consented push.
---
# Forge feature & release pipeline (CLI agent)

You are the coordinator: Claude Code, Codex, Copilot or Antigravity plans and
supervises, and Forge's chats do the editing.

**Before stage 1, read `PIPELINE.md` in this folder.** It holds all nine stages and
every rule that goes with them. This file adds nothing to those rules; it only maps
the actions `PIPELINE.md` names to the `forge.sh` verbs that do them.

Two things outrank both files, and neither is repeated here:

- **the `forge-agent-bus` skill** — every verb in full, how a session identifies
  itself, and running bash on Windows. Below, `forge.sh` means
  `__FORGE_BUS_DIR__/forge.sh`.
- **the repo's own instruction file** — the one Forge injects into its chats,
  usually `FORGE.md` at the repo root. Where `PIPELINE.md` says "the repo's rule",
  read it there.

## The verbs

`<your-name>` is `claude`, `codex`, `copilot` or `antigravity`.

- **"list the sessions running" (stages 1 and 6)**: `forge.sh who`. Run it again
  before the full CI, and hold every chat it lists (stage 6), so two heavy gates
  never overlap.
- **"start a review chat" (stage 2)**: `forge.sh say <your-name> --new --model
  <name> <brief>`. At the window's chat cap this exits non-zero with 409 and does
  **not** queue the message.
- **"re-review in the same chat" (stage 2)**: `forge.sh say <your-name> --to
  <chat> <brief>`.
- **"start a lane" (stages 3 and 4)**: the same `say --new`, one per lane, with
  `--folder <path>` when the lane works in its own worktree (`--folder` needs
  `--new`). Keep the conversation id the answer carries: a later `--to` needs it.
- **"wait for a lane" (stage 4)**: one background
  `forge.sh wait <your-name> 30 --to <chat>` per lane. Exit 124 means still
  working, not failed. `forge.sh status <your-name> --to <chat>` and
  `forge.sh view <your-name> --to <chat>` read a lane without waiting.
- **"a fresh chat validates" (stage 5)**: `forge.sh say <your-name> --new
  <validation brief>`.
- **"read the board / post a notice before a shared step" (stages 6, 8 and 9)**:
  `forge.sh board read <your-name> [<threadId>]` and `forge.sh board post
  <your-name> [--new "title" | <threadId>] [file]` (the `forge-board` skill has
  the rest).
- **"ask the user to reload the window" (stage 8)**: never reload a window
  yourself. Only when the user says so in this run: `forge.sh reload <your-name> --to <chat>`.
- **"send the owner a completion notice" (stage 9)**: `forge.sh notify <your-name>
  [file]`.
