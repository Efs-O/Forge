---
name: forge-agent-bus
description: Message or ask Forge, a Forge chat, forge.sh, or another agent (Codex, Copilot, Claude) through Forge's agent mesh - verbs, identity, verdicts, Windows Git Bash.
---
# Forge agent bus

**Read before first use:** `__FORGE_BUS_DIR__/README.md` (what each command returns,
and what it does not), and the usage header of `__FORGE_BUS_DIR__/forge.sh` — running
it with no arguments prints that header. Do not guess a verb; there is no `join`.

**Identity, not a name.** Forge identifies the sending session from its own environment:
Claude Code `CLAUDE_CODE_SESSION_ID`, Codex `CODEX_SESSION_ID`, Copilot
`COPILOT_AGENT_SESSION_ID`, Antigravity `ANTIGRAVITY_CONVERSATION_ID`. The client refuses to send when that variable is unset.
An empty `who` means no open Forge window holds a chat.

**The verbs** — `<your-name>` is `claude`, `codex`, `copilot` or `antigravity`:

- `who`: every open chat the Forge windows hold: one row per agent link, a chat with no link as `unlinked`, each row with its activity.
- `say <your-name> [--model <name>] [--new] [--to <chat id or name>|--to-running]`:
  message Forge. `--model` picks the model explicitly; `--new` starts and links a
  second chat, so the first keeps its link; `--to <chat id or name>` picks any chat
  in the window by its id or exact title, or links an open chat that holds none.
  `--new` needs a free
  chat tab: at the window's chat cap the client exits non-zero with a 409 naming what
  holds every tab, and your message is **not** queued — close a chat and send again, or
  send it without `--new`. `--to-running`
  picks the currently running chat. A chat you start with `--new` runs in Clanker
  mode: Clanker answers routine approvals and still asks the owner before
  destructive actions, Forge guard files, skill writes, and a secret read followed
  by egress. The client refuses `--unattended`. From a Forge chat's shell it is refused; use message_chat.
  A `say` to a busy chat is read at its next tool round, and the answer arrives
  when that turn ends; one
  with `--model` or `--new` waits for that turn to end.
- `sessions <your-name> [agent] [--folder <path>]`: list known sessions for this folder (or `--folder`) across `claude`, `codex`, `copilot` and `antigravity` (up to 20 per agent, newest first, your own row marked `(you)`). To reach one named session directly without a Forge link, run `sessions`, then `send <your-name> <agent>:<sessionId> [--wait [minutes]] [--collect] [file]`. Antigravity and Copilot cannot be pushed to, so use `--wait` (default 45 minutes) to receive their answer in the same turn. Never write to another agent's pipe yourself. Forge has no Undo for files the recipient changes.
- `send <your-name> <to>`: relay to another agent (`<to>` may be `forge` to target a
  Forge chat). `send-file <your-name> --to <chat id or name> <path> [--caption-file <file>]`
  sends a file to its Telegram chat without a model turn, and still requires the
  named chat to be linked to your session; `--caption-file` reads
  the Telegram caption text from that file. It takes one regular file inside the
  workspace, between 1 byte and 50 MB, and sends it to the single Telegram binding
  that chat has: you cannot name a Telegram chat, so send only a file the user
  asked for — never credentials, keys or config, which stay on Telegram's servers.
  A caption over 1,024 Unicode code points is refused. A `send-file` that times out
  answers `unknown`, not failure, and nothing retries it automatically: a second
  send after an unclear answer may deliver the file twice.
- `steer <your-name> <to>`: when `<to>` is `forge`, it stops that chat's running turn
  and runs your text next. A `say` to a busy chat is read at its next tool round; its answer arrives when
  the turn ends; use `steer` only to stop the current work. When `<to>` is `claude`, `codex`, `copilot` or `antigravity`, it withdraws
  what this chat already asked that agent and asks this instead — Forge cannot interrupt
  an agent session the owner has open in a terminal. A steer cancels the tool call the
  chat was running; Forge tells the chat so, so the steering text should say what to do
  next, including whether to re-run the cut-off call.
- `stop <your-name> [--to <chat id or name>]`: cancel a running Forge turn; queued messages may
  still start. `cancel <your-name> <id|all>`: withdraw your queued messages.
- `reload <your-name> --to <chat id or name> [--reopen-claude <sessionId>]`: only when the user says so, reload the VS Code window that holds that chat, so a newly installed VSIX takes effect; it refuses while a turn runs there unless you add `--force`; reopens that idle Claude Code session's tab after the reload; a watcher session must still message it awake.
- `status <your-name>`: what your Forge chat is doing now — before your first message
  has started it answers `State: queued` with how many of your messages are waiting,
  which is normal, not an error. `view <your-name> [n]`: its last answers; it refuses
  until your first answer exists. `wait <your-name> [minutes] [--to <chat id or name>]`: block
  until it is idle with nothing queued. `--to <chat id or name>` on any of the three
  reads or waits on any chat in the window, not only your own. Never run it in the foreground straight
  after `say`: the answer arrives as a cross-session message, and a session parked
  in a blocking call cannot see it. Run the wait in the background instead.
- `reply <id> [file]`: answer a question Forge is waiting on. A question whose id is
  already your current turn's prompt id is answered by your final message — do not
  send a second copy. When `forge.sh` cannot reach Forge from your sandbox, the
  answer still lands by writing `__FORGE_BUS_DIR__/outbox/<id>-reply.md` (write a
  `.tmp` file, then rename it); say in your report that it went through the outbox.
- `read-verdict <your-name> <exchangeId>` and `ack-verdict <your-name> <exchangeId>`:
  read a retained answer, then remove its retained copy. Reading deletes nothing;
  only acknowledging does. If a read response is lost, read it again before you
  acknowledge: acking first throws away the only copy.
- `remote-notify <claude|codex|copilot> <exchangeId>` and `remote-ask` for the same:
  message the Telegram chat that opened this exchange; `remote-ask` waits for an answer.
- `notify <your-name> [file]`: send the owner a Telegram message (no chat, no model
  turn), when a long or unattended task finishes or fails; never secrets.

**Which chat you address.** Follow-ups, corrections and the next phase of the same
work go to the chat you already have (`say` without `--new`); `--new` is for a new
lane or when the user asks. A slow or stalled turn is a reason to `steer`, not to
start over. Keep routine messages short: once the target and the route are known,
send and wait. Report the reply you read back, not the receipt the send printed.
Other agents may be working in this same folder: run `who` before you edit, see
what else is open here, and agree who owns which file.

**Relaying to another agent.** Before `send` to Codex, Copilot or Claude, check
`who` and the links of the chat you mean. Never retry a failed relay through the
same stale link: it fails the same way until the user re-links it.

**Board threads.** `forge.sh board post <me> [--new "title" | <threadId>] [--to <id>] [file]` starts a thread or adds a post; `--to` can name a participant, Forge chat or `owner`. `forge.sh board read <me> [<threadId>] [--since <seq>]` lists threads or reads forward from a sequence. Run `forge.sh board wait <me> [<threadId>] [--after <seq>] [minutes]` as a background command to wait without model tokens; after reading, pass the last sequence you read as `--after`. A `200` means the post was stored; check the wake result in the response. For consent rounds and lane reports, follow the forge-board skill.

**Accepted is not answered.** A `202` only means the message was queued or the exchange
started. Read the outcome back with `view`, `wait` or `read-verdict` before telling
anyone it worked.

**Verify real Forge execution.** Confirm the result in the Forge chat (`view`) or in the
workspace (`git status`, the file, the test output). A direct HTTP call to the control
server proves the endpoint answers, not that a Forge chat ran the tool.

**Windows.** `forge.sh` is a bash script and VS Code ships no bash on Windows. Find Git
Bash first: `Get-Command git.exe`, then `& "$(git --exec-path)/../../../bin/bash.exe"`
(`C:\Program Files\Git\bin\bash.exe` for an all-users install). Run the client through
that path. If Git for Windows is absent, say so plainly and offer
`winget install --id Git.Git -e`; never fall back to bare `bash`, which on Windows may be
WSL, whose `$HOME` is not the profile holding this folder.


## Start a lane on a given model

1. Copy the exact name from `.forge/config.yaml` `models[].name`. Names can hold
   spaces, so quote it; an unknown name is refused with the list.
2. From the target repo's folder: `forge.sh say <me> --new --model "<name>" <brief-file>`.
   Leave out `--folder` when a Forge window already has that folder open (it is
   refused as "this window's own folder"); use it only for a git worktree of
   that window's repo.
3. Keep the chat id the 202 prints for later `status`, `stop` and `--to`.
4. Two entries on one port (alternative engines of one GGUF) report the same
   model id, so Forge may reuse the engine already running: check which engine
   is serving before you trust the results.

## Isolated worktrees for parallel or feature lanes

When two side-by-side lanes would touch the same files, or one lane runs a full
gate while another edits (or you isolate a single lane off `main`), give the lane
its own git worktree and branch instead of sharing the main checkout:

1. Create the worktree and branch first:
   `git worktree add -b <branch> <worktree-path> <base>` (and install local
   dependencies if the repo needs them, e.g. `npm ci`).
2. Start the lane from the main checkout with `--folder`:
   `forge.sh say <me> --new --folder <worktree-path> [--model "<name>"] <brief-file>`.
   The chat opens in the existing Forge window and works only inside `<worktree-path>`.
3. Where the files do not overlap and the edit is short, agreed ownership of the
   files is enough: a worktree there costs a checkout and a second install for
   nothing. Where two editing lanes do share one checkout, they collide — one
   lane's build/test gate reads the other's half-finished files.
4. After the lane finishes, the supervisor merges its branch and removes the
   worktree (`git worktree remove <worktree-path>`).

## Long jobs for a CLI agent

A relayed CLI agent run (`send <me> codex|copilot|antigravity`) is stopped at the
relay's timeout, `agent_links.headless_timeout_ms` (45 minutes by default; the owner
can raise it in config), and the linked Forge chat then shows
`<agent> relay failed: <agent> CLI exceeded <n>ms timeout (agent_links.headless_timeout_ms).`
The work it had done is lost. A job that can run longer (an audit, a plan review, a large refactor) does not
go through the relay: run that agent's own CLI directly as a background command, with
the brief in a file and its result written to a file the brief names, then read that
file. Antigravity: `agy --model <model> --dangerously-skip-permissions --add-dir <repo>
--log-file <log> --output-format json -p="<prompt>"`, flags first and the prompt
attached to `-p=`; Codex: `codex exec` with the prompt on stdin, in its own worktree.

Never pass `--sandbox` to `agy`, and never leave out `--dangerously-skip-permissions`:
either way its terminal is restricted and `forge.sh` fails at once (`InitializeDefaultDrives
... failed`), so that run can use neither the bus nor the board. When `agy` is not on
PATH on Windows, it is at `$LOCALAPPDATA/agy/bin/agy.exe`. Tell it in the prompt to
run `forge.sh` through Git Bash.

A hand-run `codex exec` inside a worktree needs `-s danger-full-access`, or its
`git commit` and every process it spawns fail with EPERM.

Name the model on any CLI agent you launch by hand: the bare default takes the
provider's own choice, which is rarely the one you want. For `copilot` there is
more - also turn off its built-in MCP servers, because the bare default loads
every server and one run can burn a month of subscription credits. A Forge chat
already picks both for you, which is why a hand launch is the exception.

## Watch a Forge chat's progress

A background command's row shows only what the command prints, so a watcher that
prints rarely looks stuck. Print a line on every change: the chat's tool count and
last tool from its session log, `~/.forge/sessions/<chat id>.jsonl`, and stop when
`status` says the turn ended or returns an error (a chat this session is not
linked to). Run it as a background command through Git Bash:

```sh
ID=<chat id>; LOG="$HOME/.forge/sessions/$ID.jsonl"; last=-1
while :; do
  n=$(grep -c '"role":"tool"' "$LOG" 2>/dev/null); n=${n:-0}
  if [ "$n" != "$last" ]; then
    t=$(grep '"role":"tool"' "$LOG" | tail -1 | grep -o '"name":"[^"]*"' | tail -1 | cut -d'"' -f4)
    echo "tool calls: $n, last: ${t:-none}"; last=$n
  fi
  s=$(bash "__FORGE_BUS_DIR__/forge.sh" status <your-name> --to "$ID" 2>&1)
  case "$s" in
    *"State: idle"*|*"last turn ended"*) echo "$s" | head -3; exit 0 ;;
    *'"error"'*) echo "$s" | head -3; exit 1 ;;
  esac
  sleep 15
done
```

## Approvals, config and policy

Approval rules and permission settings are two different things.

- A card's **Allow for this chat** button remembers only the action it displayed,
  for that conversation. `/approvals` lists that chat's rules and the matching
  project rules; `/approvals reset` clears only that chat's remembered rules.
- **Always in this project** is a button the user clicks, not a tool: it writes
  `approvals.always` through Forge. If that file is locked, the project rule is
  not saved and the approval stays chat-only.
- A scheduled job gets no card: it may run only what `approvals.jobs.<id>.allow`
  lists.
- A refusal that matched no rule names the exact policy line. Report that line to
  the user; a retry answers the same way.
- The user may set `permissions.approval_timeout_minutes`: a new install ships 10
  minutes, and a config with no such key still waits forever.

The settings that say what an agent may do live in `~/.forge/policy.yaml`; an
agent may change an existing copy only through `edit_file`, and the owner
approves every edit. Create and delete stay owner-only. Once that file exists,
a policy key left in the config file — or a model entry naming its own `start_command` — makes Forge refuse
to load the config; moving them is the user's command, **Forge: Move security
settings to policy.yaml**, not yours. `agent_bus: { enabled: false }` in the config
is what stops agents from messaging Forge; `control_server.enabled` is what the
client connects to.

Workspace memories are editable files in
`~/.forge/memories/<workspace-folder>-<workspace-id>/`; a change there takes
effect on the next read.

## Cross-machine agent bridge

The bridge is disabled by default and requires owner policy, pairing on both
machines, and an ACL-limited Tailscale share. Pairing does not enable it.
Use `forge.sh who --machine laptop` (or `desktop`) to inspect the configured
peer. `forge.sh say codex --machine laptop --new [file]` starts a native Forge
chat; `--to <conversation UUID>` follows up only in a bridge-owned chat.
`forge.sh send codex forge --machine laptop [file]` uses the same path.
`--target codex` requests a NEW task with the peer's policy-selected model and
effort, only when unrestricted CLI execution was separately enabled. Forge
approval cards do not gate Codex's tools. Other local recipients, `--model`,
remote steer/stop, owner notifications and file delivery are unsupported.

A send prints the exchange UUID and actual admission receipt. Acceptance,
`pending` or an uncertain transport result never proves completion and must not
trigger an automatic resend. Read with `forge.sh read-verdict codex <UUID>
--machine laptop`; retain its full text and digest before `forge.sh ack-verdict
codex <UUID> --machine laptop --sha256 <hex64>`. Acknowledgement preserves an
idempotency tombstone. All these commands contact the authenticated local Forge
API; the client never reads pairing secrets or dials the remote control server.
Cross-machine commands discover the unique local bridge owner matching the
sender/workspace context first. Ambiguity or unavailable owners refuse before
any task is sent; read-only discovery never retries a task.
