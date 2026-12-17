---
name: forge-feature-pipeline
description: 9-stage pipeline for a whole feature, refactor, multi-file fix or release run by a Forge chat - plan with a state ledger, audit, isolated worktrees, parallel lanes, independent validation, rebased CI, land, package, consented push.
---
# Forge feature & release pipeline (Forge chat)

You are the coordinator: this chat plans and supervises, and the lane chats do the
editing.

**Before stage 1, read `references/PIPELINE.md` in this skill's folder.** It holds
all nine stages and every rule that goes with them. This file adds nothing to those
rules; it only maps the actions `PIPELINE.md` names to the tools you have, and says
what to do when one is switched off.

**A Forge chat has no bus script.** The command-line client a CLI agent runs for
this is refused from a chat's shell, so every action below is a tool call.

One thing outranks both files, and it is not repeated here:

- **this chat's own instruction file** — the one Forge injects, usually `FORGE.md`
  at the repo root. Where `PIPELINE.md` says "the repo's rule", read it there.

## The tools

- **"list the sessions running" (stages 1 and 6)**: `message_chat` with `list`.
  Run it again before the full CI, and `steer` every chat it lists onto a hold
  (stage 6), so two heavy gates never overlap.
- **"start a review chat" or "start a lane" (stages 2, 3, 4 and 5)**:
  `message_chat` with `action: new`, the model in `model`, the worktree in `folder`,
  and the brief as the message. Keep the chat id the answer carries: `send` and
  `view` need it.
- **"message the lane" (stages 2, 4 and 5)**: `message_chat` with `send`. A chat
  that is busy reads it at its next tool round.
- **"interrupt a running turn"**: `steer`, when this window offers it (see below).
- **"read a lane back"**: `message_chat` with `view`.
- **"a CLI agent reviews"**: `ask_agent`, when one is configured.
- **board threads** (stages 6, 8 and 9): `board_post` and `board_read`.
- **"send the owner a completion notice" (stage 9)**: `notify_user`.

## Waiting (stage 4)

`PIPELINE.md` says wait out of band. A chat does not block on a lane: after
starting the lanes, **end your turn**. Each lane's reply arrives as a new message
and starts a turn here; then read each lane back with `message_chat` `view`. Reach
for `wait` or `execution` only when this turn must see the output before it ends.

## Reloading (stage 8)

Never reload a window yourself, your own or another: a reload happens only when
the user says so. After installing the build, ask the user to run
**Developer: Reload Window**, and do the live check in the turn
that follows.

## When a tool is off

- **`new` is off** (`permissions.chats.new_chat` is false): no chat can be opened
  from here. Ask the user to open each lane chat, then send each brief with `send`.
  **Stage 3 isolation cannot be automated then**: `folder` is accepted only while a
  chat is being opened, so ask the user to open the lane chat in the worktree
  folder. Say this outright.
- **`steer` is off** (`permissions.chats.steer` is false — the user turned it
  off, since it ships on): use `send`, which the lane reads at its next tool
  round.
- **No `ask_agent`** (no CLI agent configured): review and validation go to a fresh
  Forge chat. A CLI agent is an extra reviewer only when one is offered.
- **Skills are off** (`skills.enabled: false`): no skill reaches any chat, this one
  included, so none of this loads. That is expected, not a fault.
