---
name: forge-local-agents
description: Hand work to other Forge chats and review what they do - brief shape, lane limits, worktrees, gates, engine slots and cost, reading a run back. Load before delegating to, reviewing, or diagnosing another Forge chat.
---
# Forge local agents (Forge chat)

You are the coordinator: this chat plans, advises and reviews, and the lane
chats do the editing. Plans, design questions and reviews stay with you. Advise
a Forge chat when it asks.

**Before you brief a lane, read `references/LOCAL_AGENTS.md` in this skill's
folder.** It holds every rule for the brief, the lanes, the worktrees, the
gates, the engines and reading a run back. This file adds nothing to those
rules; it only maps the actions `LOCAL_AGENTS.md` names to the tools you have,
and says what to do when one is switched off.

**A Forge chat has no bus script.** The command-line client a CLI agent runs for
this is refused from a chat's shell, so every action below is a tool call.

## The tools

- **"list the sessions running"**: `message_chat` with `list`. Run it again
  before a full gate, and hold every chat it lists (below), so two heavy runs
  never overlap.
- **"hold a chat before a heavy gate"**: `message_chat` with `action: steer`,
  which cancels what that chat is running and reads your text next; `send` lands
  only at its next tool round, so it is not a hold. Run `list` first.
- **"one fresh chat per lane"**: `message_chat` with `action: new`, the model in
  `model`, and the brief as the message. Keep the chat id the answer carries,
  since `send` and `view` need it. Never queue a second lane into a chat that is
  already running one.
- **"start a lane in its own worktree"**: the same `action: new` with the
  worktree in `folder`, which is accepted only while a chat is being opened.
- **"message the lane"**: `message_chat` with `send`. A chat that is busy reads
  it at its next tool round.
- **"read a lane back"**: `message_chat` with `view`.
- **"hand work to another CLI agent"**: `ask_agent`, when one is configured.
- **"send the user a completion notice"**: `notify_user`.

## Waiting

`LOCAL_AGENTS.md` says never to block on a lane. A chat does not block: after
starting the lanes, **end your turn**. Each lane's reply arrives as a new
message and starts a turn here; then read each lane back with `message_chat`
`view`. Reach for `wait` or `execution` only when this turn must see the output
before it ends.

## When a tool is off

- **`new` is off** (`permissions.chats.new_chat` is false): no lane chat can be
  opened from here. Ask the user to open each lane chat, then send each brief
  with `send`. **Worktree isolation cannot be automated then**: `folder` is
  accepted only while a chat is being opened, so ask the user to open the lane
  chat in the worktree folder. Say this outright.
- **`steer` is off** (`permissions.chats.steer` is false — the user turned it
  off, since it ships on): `send` the hold instead, and tell the user it lands
  only at that chat's next tool round.
- **No `ask_agent`** (no CLI agent configured): the next implementation goes to
  another Forge chat instead, or waits. A CLI agent is an extra lane only when
  one is offered.
- **Skills are off** (`skills.enabled: false`): no skill reaches any chat, this
  one included, so none of this loads. That is expected, not a fault.
