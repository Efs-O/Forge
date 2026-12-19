---
name: lane-ci-gate
description: Running a gate (npm run ci, check:changed, tsc, eslint, vitest) in a repo while another lane works beside you - take the machine CI lock, steer the other lanes onto a hold before a heavy gate, and hold with no model work when steered.
---

# Gates beside another lane

A heavy gate running beside another lane's model work makes that lane lag, and
two gates at once are worse: on a small machine two full CIs have run the box out
of memory and killed the model engine. Where the repo has a CI lock script, one
gate runs at a time machine-wide.

**Find the lock before using this skill.** Look for the repo's CI lock script: a
file under `scripts/` whose name says the lock, or a `ci` entry in `package.json`
that wraps one. If the repo has none, skip every lock step and run gates as
usual; the steering below still applies.

## Every gate: take the lock

Every check runs inside the lock, in the foreground (shell timeout 600000 ms, the
shell tool's foreground limit; a larger value makes it run in the background):
wrap the command in the repo's CI lock script —
`node <lock script> npm run check:changed -- <files>`,
`node <lock script> npx tsc --noEmit -p .`, `node <lock script> npx eslint <files>`,
`node <lock script> npx vitest run <files>`.
A `ci` script that already takes the lock needs no wrapper; read it first.
The lock alone keeps two gates from overlapping; a small gate needs nothing else.

## Heavy gate: steer the others onto a hold first

A gate is **heavy** when it is the repo's full CI, a `check:changed` that runs the
full CI, a vitest run of more than 20 test files, or anything you expect to take
over a minute. Only before a heavy gate:

1. Run `message_chat` `action: "list"` and steer EVERY other chat it shows as
   `running` (a lane, a reviewer, any task); skip chats it shows as idle. Then
   also steer every chat your brief names (an "Other lane" section, a peer chat
   id) that the list does not show at all: the list may not reach another window
   (see below), so a missing chat is not a finished one. `message_chat`
   `action: "steer"` to each, this text, with the placeholder filled in from the
   paths `load_skill` printed:

   > Per the standing rules: STOP what you are doing NOW. I am about to run CI (or
   > a check that takes the CI lock). If a Forge chat held you, reply "On hold"
   > with message_chat to the holding chat first (skip the reply if an agent
   > session — Claude, Codex, or Antigravity — held you), then make
   > `<ABSOLUTE PATH OF THIS SKILL>/scripts/wait-ci-free.mjs` your next tool
   > call (shell timeout 600000) and stay on hold inside it. When it prints
   > "go ahead", the lock is free: do not wait for my reply. Then re-run any call I
   > interrupted and continue your task.

2. Start the gate at once (do not wait for "On hold"). If a full CI fails only on
   timeouts in files you did not touch, rerun those files alone under the lock
   and report both runs.
3. No "CI done" message: the other lane's wait ends when the lock frees.
4. If no "On hold" reply arrived by the time your gate ended, say so in your report.
5. A steer refused by the steer cap or the steer-loop guard: send the same text
   with `action: "send"` and say so in your report.

### What steering does not reach

- `message_chat` `action: "list"` names this window's chats always, and another
  window's chats only while the agent bus is on: a lane whose window does not
  publish there, and every CLI lane, is invisible, so it never gets the hold and
  keeps running through your gate.
- A CLI lane (an `agy`, `codex exec` or `claude -p` run) cannot be steered at all;
  only the CI lock serializes it, so its build still overlaps your gate until the
  lock makes it wait.

## When you are steered onto a CI hold

Forge tells you the call you were in was cancelled. Then:

1. If a Forge chat steered you, `message_chat` the steering chat: `On hold`. If
   an agent session (Claude, Codex, or Antigravity) steered you, skip the reply —
   `message_chat` reaches Forge chats only.
2. Your next tool call, shell timeout **600000** (never more: a larger timeout runs
   it in the background and you would not be holding):

       node "<this skill folder>/scripts/wait-ci-free.mjs"

   It waits up to 90 s for the steering chat's gate to take the lock, then until
   the lock is free, for at most 9 minutes. It uses no model work.
3. On `STILL HELD`: run the same command again as your next tool call, with no
   other work in between.
4. On `NOT HOLDING`: run the same command again, in the foreground with shell timeout 600000, as your next tool call.
5. On `go ahead`: re-run the call that was interrupted if it is still needed, and
   continue your task.

Never start your own gate while you hold, and never delete the lock file. The
lock file is the OS temp folder's `forge-ci.lock`; a repo whose lock lives
elsewhere passes it with `--lock <path>` or `FORGE_CI_LOCK_PATH`. If the repo has
no lock script at all, the wait prints `go ahead` after 90 s: answer the steer in
one line and continue.
