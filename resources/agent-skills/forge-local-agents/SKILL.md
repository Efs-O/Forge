---
name: forge-local-agents
description: Hand work to Forge's local-model chats and review what they do - brief shape, lane limits, worktrees, gates, engine slots and cost, reading a run back. Load before delegating to, reviewing, or diagnosing a Forge chat or a local model.
---
# Forge local agents (CLI agent)

You are the coordinator — Claude Code, Codex, Copilot or Antigravity: you plan,
advise and review, and Forge's chats do the editing. Plans, design questions and
reviews stay with you. Advise a Forge chat when it asks.

**Before you brief a lane, read `LOCAL_AGENTS.md` in this folder.** It holds
every rule for the brief, the lanes, the worktrees, the gates, the engines and
reading a run back. This file adds nothing to those rules; it only maps the
actions `LOCAL_AGENTS.md` names to the `forge.sh` verbs that do them.

One thing outranks both files, and it is not repeated here:

- **the `forge-agent-bus` skill** — every verb in full, how a session identifies
  itself, and running bash on Windows. Below, `forge.sh` means
  `__FORGE_BUS_DIR__/forge.sh`. It is also where you read which engine answers a
  port, when two config entries report the same model id.

## The verbs

`<your-name>` is `claude`, `codex`, `copilot` or `antigravity`.

- **"list the sessions running"**: `forge.sh who`. Run it again before a full
  gate, and hold every chat it lists (below), so two heavy runs never overlap.
- **"hold a chat before a heavy gate"**: `forge.sh steer <your-name> forge --to
  <chat> <file>` — it stops that chat's running turn and runs your text next. A
  `say` reaches a busy chat only at its next tool round, so it is not a hold. Run
  `who` first. A refused steer (the hourly cap or the two-minute gap to one chat):
  send the same text with `say --to <chat>` and say in your report that the hold
  landed late.
- **"one fresh chat per lane"**: `forge.sh say <your-name> --new <brief>`; add
  `--model <name>` to pick the model. Keep the conversation id the answer
  carries: a later `--to` needs it.
- **"start a lane in its own worktree"**: the same `say --new` with
  `--folder <path>` (`--folder` needs `--new`). At the window's chat cap this
  exits non-zero with 409 and does **not** queue the message.
- **"message the lane"**: `forge.sh say <your-name> --to <chat> <brief>`. A busy
  chat reads it at its next tool round.
- **"read a lane back"**: `forge.sh view <your-name> [n]` for its last answers,
  `forge.sh status <your-name>` for what it is doing now.
- **"hand work to another CLI agent"**: that agent runs its own brief in its own
  worktree; Forge does not start it for you.
