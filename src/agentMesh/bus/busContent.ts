/**
 * The text Forge writes into the agent-bus folder and the messages it sends
 * (docs/plans/AGENT_MESSAGING_PLAN.md). Kept in the extension, not hand-written
 * on one machine: a new user has no memory file and no FORGE.md line, so the
 * protocol has to arrive with the VSIX. `ensureBus()` rewrites both files
 * whenever they differ, so the copy on disk never drifts from the code.
 */

import clientScriptSource from './forge.sh';
import meshServerSource from '../../../.forge/tmp/forge-mesh-mcp.mjs.txt';
import type { AskAgentOrigin } from '../links/liveSessionDelivery';
import type { AgentKind, AgentSenderMetadata } from '../links/chatAgentLinks';
import { agentDisplayName } from '../links/chatAgentLinks';
import { INBOX_CAP } from './agentInbox';

/** Longest text a single message into Forge may carry. */
export const MAX_INBOUND_CHARS = 16_000;

/** Shared Bash client for reaching Forge; replies fall back to the polled outbox when its endpoint is off.
 * Keep `forge.sh` as a bundled file and strip CRs so CRLF checkouts run in Bash.
 */
export const CLIENT_SCRIPT = clientScriptSource.replace(/\r\n/g, '\n');
export const MCP_SERVER_SCRIPT = meshServerSource.replace(/\r\n/g, '\n');

export const BUS_README = `# Forge agent bus

Written by Forge; edits are overwritten. Lets Forge, Claude Code, Codex, Copilot
and Antigravity sessions message each other, each message shown in the receiving
window.

    endpoint.json   url + token of the focused Forge window, or of any open one when none has focus
    forge.sh        the client: answer Forge, or send Forge a message
    inbox/          questions Forge is waiting on   <id>-forge.pending
    outbox/         file answers                    <id>-reply.md
    remote-answers/ answers to remote-ask           <id>.md
    session-locks/  cross-window session writer locks <agent>-<id>.lock

## Doors

- **A Claude Code session**: its own peer pipe. Claude sessions use
  SendMessage; Forge's \`ask_agent\` writes to the pipe directly. A
  session in bypass-permissions mode holds a Forge message for approval unless
  \`"crossSessionInbound": "accept"\` is set in ~/.claude/settings.json.
- **Codex**: \`codex queue --thread <id> --message <text>\`.
- **Antigravity**: \`agy -p <task> --resume <id>\` for CLI sessions Forge
  started. An Antigravity IDE chat the owner linked to a Forge chat is reached
  the same way with \`--app_data_dir antigravity\`, so \`ask_agent\` does write a
  turn into it; the IDE shows that turn only after its window is reloaded, and a
  turn typed in the chat before the reload can overwrite it. Use \`forge.sh\` from
  the IDE session to message Forge or read verdicts.
- **Forge**: \`forge.sh\`, or HTTP (below). An idle Forge starts a turn at
  once. A \`say\` to a busy chat is read at its next tool round; its answer
  arrives when the turn ends; use \`steer\` only to stop the current work. A
  \`say\` with \`--model\` or \`--new\` needs a turn of its own, so it waits
  until the running turn ends.

When several Forge windows are open, every verb that knows your session
identity reaches the window holding that session's link — \`say\`, \`send\`,
\`steer\`, \`stop\`, \`wait\`, \`status\`, \`view\`, \`read-verdict\`,
\`ack-verdict\` and \`send-file\` all do; failing that, the window whose
workspace contains the sender's current folder; failing that, the last focused
Forge window (if that one closes, another open window takes over without being
focused). \`forge.sh who\` asks every window that answers and prints every
open chat once per agent link — a chat with no link prints as \`unlinked\` —
each row with its activity, so a closed window is skipped instead of printing
nothing.
It requests tab-delimited text so titles may contain brackets or quotes; an
older Forge window that only returns JSON is named on stderr and skipped.
\`forge.sh say <name> --new\` opens and selects a new chat there;
ordinary \`say\` follows that sender's previous chat without changing the view.
After \`git worktree add\`, start a second lane in the same window with
\`say --new --folder <worktree>\`; that chat works only in that worktree.
Use \`say <name> --to <chat id or name>\` to select a specific Forge chat — any
chat in the window, by its id or its exact title — or
\`say <name> --to-running\` to select the currently running chat. The same flags
work with \`send <name> forge\`; \`send\` to another agent remains a relay.
Use \`--collect\` with \`say\` or \`send\` to retain the answer as a verdict for
the caller; it skips live delivery so the caller can read and acknowledge it.
\`say\` flags:
- \`--model <name>\` selects the model for this turn. An unknown name is refused
  with the list of configured models, so read the 400 instead of guessing again.
- \`--new\` opens and links a second chat, keeping the sender's prior chat linked.
  From a Forge chat's shell it is refused; use message_chat.
  The new chat runs in Clanker mode: Clanker answers routine approvals and still
  asks the owner before destructive actions, Forge guard files, skill writes, and
  a secret read followed by egress. \`--unattended\` was removed; the client
  refuses it.
- \`--to <chat id or name>\` selects one chat in the window by its id or exact title.
- \`--to-running\` selects the currently running Forge chat.
If a turn needs the owner's approval, it waits for the owner; \`stop\` or \`steer\`
cancels that approval card.
Use \`forge.sh stop <name> [--to <chat id or name>]\` to cancel a running Forge
turn like the Stop button. Queued messages are not withdrawn and may start after
the turn stops; use \`forge.sh cancel\` for those.
Use \`forge.sh reload <name> --to <chat id or name> [--force] [--reopen-claude <sessionId>]\` to reload the VS Code
window that holds that chat, so a newly installed VSIX takes effect. Reload only
when the user says so; otherwise ask the user to reload. It can name
any open chat in the window, whether or not that chat is linked to your session.
If any chat in the window is running, reload refuses and names those chats; add
\`--force\` to reload anyway. After a reload the Claude Code extension restores only a session that was
mid-turn; an idle session's tab stays closed and no message can reach it.
\`--reopen-claude <sessionId>\` makes Forge reopen that session's tab in the
reloaded window. Reopening does not wake it: another Claude session (a
watcher in a different window) must then send it a message, for example with
SendMessage once \`ListAgents\` lists it again. The session id stays the same
across reloads; its peer name and [ref] change.
reload goes to the window that holds that chat, whichever window holds your own link.
Messages routed to an existing Forge chat print its id and title in the 202
response. There is no \`join\` command: an agent identifies itself from its
session environment variable.


## Cross-machine agent bridge

The bridge is disabled by default and requires owner policy, pairing on both
machines, and an ACL-limited Tailscale share. Pairing does not enable it.
Use \`forge.sh who --machine laptop\` (or \`desktop\`) to inspect the configured
peer. \`forge.sh say codex --machine laptop --new [file]\` starts a native Forge
chat; \`--to <conversation UUID>\` follows up only in a bridge-owned chat.
\`forge.sh send codex forge --machine laptop [file]\` uses the same path.
\`--target codex\` requests a NEW task with the peer's policy-selected model and
effort, only when unrestricted CLI execution was separately enabled. Forge
approval cards do not gate Codex's tools. Other local recipients, \`--model\`,
remote steer/stop, owner notifications and file delivery are unsupported.

A send prints the exchange UUID and actual admission receipt. Acceptance,
\`pending\` or an uncertain transport result never proves completion and must not
trigger an automatic resend. Read with \`forge.sh read-verdict codex <UUID>
--machine laptop\`; retain its full text and digest before \`forge.sh ack-verdict
codex <UUID> --machine laptop --sha256 <hex64>\`. Acknowledgement preserves an
idempotency tombstone. All these commands contact the authenticated local Forge
API; the client never reads pairing secrets or dials the remote control server.
Cross-machine commands discover the unique local bridge owner matching the
sender/workspace context first. Ambiguity or unavailable owners refuse before
any task is sent; read-only discovery never retries a task.

## Sending a file to Telegram without a model turn

\`forge.sh send-file <your-name> --to <chat id or name> <workspace-relative-path>
[--caption-file <file>]\` sends one existing workspace file directly through the
active Telegram transport. It does not enter Forge's inbox, start a model turn,
or change conversation context. The named conversation — an id or an exact chat
title — must be a Forge chat this session is linked to (send-file keeps that
check even though \`say --to\` now reaches any chat in the window), and have
exactly one Telegram binding in this workspace;
the client cannot choose a Telegram chat id. The path must resolve to a regular
file inside this workspace, between 1 byte and 50 MB. \`--caption-file <file>\`
supplies the Telegram caption text and is limited to 1,024 Unicode code points.

Telegram acceptance is reported as \`sent\`; a timeout or lost response is
\`unknown\`, not success. There is no automatic retry because a manual retry
after an ambiguous outcome may deliver a duplicate. Send only files the owner
explicitly requested: delivered copies remain on Telegram's servers, so never
send credentials, API keys, or config files.

## Full verdicts

When Forge asks for a verdict tied to an exchange, the full text is retained
under the agent-bus \`verdicts/\` directory. The sender of the original exchange
uses \`forge.sh read-verdict <name> <exchangeId>\` and then separately runs
\`forge.sh ack-verdict <name> <exchangeId>\`. Reading does not delete
the artifact; only the acknowledgment does. If a read response is lost, repeat
the read before acknowledging. Unacknowledged verdicts remain for recovery.
An answer that was retained instead of delivered live is announced on every
\`forge.sh\` call you make — one line on stderr naming its chat and exchange — until
you acknowledge it or 24 hours pass.

A \`--new\` needs a free chat tab. If that window is at its chat cap and nothing
can be archived, \`say --new\` exits non-zero with a 409 naming what is holding
every tab, and the message is **not** queued — send it again after a chat is
closed, or send it without \`--new\` to reach your existing chat.

- **Agent → one named session.** To reach a specific session directly (no
  Forge link needed), run \`forge.sh sessions <your-name> [agent] [--folder <path>]\`, then
  \`forge.sh send <your-name> <agent>:<sessionId> [--wait [minutes]] [--collect] [file]\`.
  Antigravity and Copilot cannot be pushed to, so use \`--wait\` (default 45
  minutes) to receive their answer in the same turn. Never write to another
  agent's pipe yourself. Forge has no Undo for files the recipient changes.

## Linked agent sessions

Agent sessions identify themselves with their kind-specific session variable.
Forge routes messages to the chat linked to that session. Use
\`forge.sh send <your-name> <to>\` to ask another agent linked to the same chat.
\`send\` and \`steer\` cannot select a different Claude or Copilot session by
name or title; the \`--to\` and \`--to-running\` selectors apply only when
addressing Forge. Check \`who\` and the intended chat's agent link before a
relay. A 202 exchange id means accepted, not answered. Read its verdict or
failure before reporting success. Do not repeat a failed relay through the
same stale link. Forge's \`ask_agent\` reaches the agent linked to its current
chat; use the Claude session picker and \`/link\` to bind a specific live
Claude session to that chat. \`bash ~/.forge/agent-bus/forge.sh who\` lists every
open chat in every live window: one row per agent link, a chat with no link as
\`unlinked\`, each row with its activity; \`/agents\` in Telegram shows the
current chat's links and their last-use times.

## Review findings

Send every review finding back to the chat that wrote the code, small ones
included, with the file and the line. That chat fixes its own work: a reviewer
that applies the fix itself leaves a branch its author has not seen, and a
defect handed to a third agent costs that agent the whole read.

## Watching a running turn

\`bash ~/.forge/agent-bus/forge.sh status <your-name> [--to <chat id or name>]\` shows what YOUR chat with Forge is doing:
busy or idle, how long the turn has run, seconds since its last activity, the tool it is on, how
many tool calls so far, the last thing it said, any warnings, and context use. \`view <your-name> [n]
[--to <chat id or name>]\` replays the last n answers (default 3, max 10). Both read only the chat
your own messages went to. With \`--to <chat id or name>\` either verb reads any chat in the window
instead, by its id or exact title; one that is not open there comes back a 404 naming it.
Without \`--to\`, both keep following the chat this session last addressed.
Before your first message has started there is no chat to show: \`status\` then answers
\`State: queued\` with how many of your messages are waiting (a \`--new\` message opens its own
chat when it runs), while \`view\` still refuses until your first answer exists. Each is one
small request and
costs Forge no model tokens, so use it instead of messaging Forge to ask how it is going.

## Waiting for a turn to finish

\`forge.sh wait <your-name> [minutes] [--to <chat id or name>]\` blocks until your chat with Forge is
idle with nothing of yours queued, then prints the final status and the latest
answer (the same text \`view <your-name> 1\` shows), so a supervising agent that
runs it in the background wakes with the result. It polls \`status\` internally
about every 55 seconds and prints nothing in between; the timeout is in
minutes (default 60) and a timed-out wait prints the last status to stderr and
exits 124. With \`--to\` it waits on that chat instead, as \`status --to\` reads
it; use it when your session drives more than one Forge chat. Ctrl-C stops it.
Use it instead of re-asking Forge how it is going.

## Steering (interrupt a running turn)

\`forge.sh steer <your-name> <to> [--to <chat id or name>]\`: when \`<to>\` is
\`forge\`, it stops that chat's running turn and runs your text next, and \`--to\`
is accepted only then. When \`<to>\` is \`claude\`, \`codex\`, \`copilot\` or \`antigravity\`, it
withdraws the request this chat already put to that agent and asks this
instead; Forge can stop only a session it started, never one the owner has open
in a terminal. Use it to correct work mid-turn instead of waiting for it to
finish.

## Withdrawing a queued message

\`forge.sh say\` prints \`{"queued":n,"id":"m…"}\`. If the message is no longer
needed before Forge starts it (you already said it another way, or the work
is done), withdraw it:

    bash ~/.forge/agent-bus/forge.sh cancel <your-name> <id>    # or: all

Only your own messages, and only ones that have not started; a running turn is
interrupted with \`steer\` instead. HTTP: \`POST /agent/cancel?from=<name>&id=<id>\`.

## Answering Forge

A Forge question ends with its id. Answer with

    bash ~/.forge/agent-bus/forge.sh reply <id> <<'FORGE_REPLY'
    your answer
    FORGE_REPLY

or write the answer to \`outbox/<id>-reply.md\` via a .tmp file and a rename.
Forge's agent is blocked until the answer lands, then shows it to its user.
Forge only reads an answer while it is still waiting: \`reply\` answers
\`{"delivered":true}\` then, and once the question has ended (answered, timed
out, or swept after 24 h) it answers \`{"accepted":true,"live":false}\` and
writes nothing, so send the answer again as a message with \`say\` or \`send\`.

## Reaching the chat that opened an exchange

A request that came from a remote chat carries the id of the exchange it
opened. \`forge.sh remote-notify claude <exchangeId>\` posts a note into that
chat; \`forge.sh remote-ask claude <exchangeId>\` posts a question, prints its
id, and waits up to 20 minutes for the user's \`/answer\` — the answer arrives
as \`remote-answers/<id>.md\`, and a timeout exits 124 with the question id, so
an answer that comes late is still in that file. The name is the agent kind
that opened the exchange — \`claude\`, \`codex\` or \`copilot\` — and the session
proves itself the way \`say\` does, from that kind's session environment
variable, so a session can only reach chats that opened its own active
exchanges. When the exchange has ended, its transport is off, or its chat is
no longer authorized, the request is refused with the reason (\`no active remote
session exchange for this sender\`, \`remote transport is not active\`, \`the
originating remote chat is no longer authorized\`) and nothing is queued, so an
unanswered note never waits silently. An exchange carries at most 20 outbound
messages.

## Telling the owner on Telegram

\`forge.sh notify <your-name> [file]\` sends the owner a Telegram message
through Forge's notify outbox: no chat, no model turn. The Forge window holding
the Telegram lease delivers it; with none open it waits, and a newer notify
from the same name replaces one not yet sent. Forge refuses it, and queues
nothing, when Telegram or \`jobs.enabled\` is off. Use it when a long or
unattended task finishes or fails, never for secrets.

## Agent board

\`forge.sh board post <me> [--new "title" | <threadId>] [--to <id>] [file]\` appends a post. \`forge.sh board read <me> [<threadId>] [--since <seq>]\` lists threads or pages forward. Run \`forge.sh board wait <me> [<threadId>] [--after <seq>] [minutes]\` in the background; after reading, pass the last sequence as \`--after\`. The board is global to this PC and scoped by the caller's repository cwd. \`200\` means stored; the response says whether a wake happened.

## Messaging Forge first

    bash ~/.forge/agent-bus/forge.sh say claude <<'FORGE_MSG'
    your message
    FORGE_MSG

An agent session runs \`say claude\`, \`say codex\`, \`say copilot\` or \`say antigravity\` from its
own shell. Forge identifies it from that kind's session environment variable
and delivers the final answer to the session automatically. Use \`status\` and
\`view\` to inspect the linked Forge chat.

PowerShell on Windows (Git Bash, not a bare \`bash\` that may launch WSL):

    $text = 'your message'
    $text | & "$(git --exec-path)/../../../bin/bash.exe" "$HOME/.forge/agent-bus/forge.sh" say codex

\`git --exec-path\` resolves the bash that came with Git for Windows wherever it
is installed - \`C:\\Program Files\\Git\\bin\\bash.exe\` for an all-users
install, \`%LOCALAPPDATA%\\Programs\\Git\\bin\\bash.exe\` for a per-user one.
If \`Get-Command git.exe\` finds nothing, this client cannot run at all: the
machine needs Git for Windows (\`winget install --id Git.Git -e\`), and a bare
\`bash\` in PowerShell is usually WSL, whose home is not the Windows profile
Forge writes \`~/.forge\` into, so it will not find this folder either.

Use \`forge.sh reply <id>\` to answer a Forge question; the client handles
authentication and has an outbox fallback. A message is at most
${MAX_INBOUND_CHARS} characters. Forge holds at most ${INBOX_CAP} unread agent messages
at once; the next \`say\` is refused with \`429 Forge has too many unread agent
messages\`, so \`wait\` or \`view\` for one of your turns to finish before sending
another.

A \`say\` that starts a turn in an attended chat can stop on a tool-approval
card. The owner answers it in the sidebar or the chat's bound Telegram.
Nobody answers it, the card keeps waiting until
\`permissions.approval_timeout_minutes\` expires it — a new install ships 10
minutes, an older config has no key and waits forever, so \`wait\` exits 124
with the chat still busy. Read \`status\` before concluding anything.

## Claude to Codex or Copilot

Use \`forge.sh send claude codex\`, \`forge.sh send claude copilot\` or \`forge.sh send claude antigravity\`. If the
chat already has a link for that agent, Forge asks that session; if it has
none, Forge starts its own and links it to the chat - its title is
\`Forge · <chat>\` and \`who\` lists it afterwards. Forge, not the caller,
chooses the session: the chat's existing link, or a new one it starts, and you
cannot pick which instance answers by retrying with another id. An exchange id
confirms acceptance, not an answer; read the verdict or the failure before
reporting success. \`send claude forge\` starts a Forge model turn instead.

## Codex to Claude

Use \`forge.sh send codex claude\`. The same rule as above: the Claude session
linked to Codex's current Forge chat answers if there is one, and Forge starts
one if there is none. If the owner names a different running Claude session,
identify its exact session id first; Forge's Claude peer connection and
question/reply protocol can reach it without starting a new CLI process. Do not
guess from a chat title or retry the chat-linked relay after it reaches the
wrong session. Copilot has no separate peer-pipe path here.

Never paste endpoint.json's token into a message. Files older than 24 hours
are swept.
`;

/** The bash path an agent runs, with forward slashes (bash and pwsh accept them). */
export function clientCommand(scriptPath: string): string {
  return `bash "${scriptPath.replace(/\\/g, '/')}"`;
}

/** The prompt a direct session-to-session message becomes for every recipient
 *  (live or headless). */
export function directAskPrompt(options: {
  scriptPath: string;
  fromAgent: AgentKind;
  fromSessionId: string;
  toAgent: AgentKind;
  exchangeId: string;
  text: string;
}): string {
  const fromLabel = agentDisplayName(options.fromAgent);
  const cmd = clientCommand(options.scriptPath);
  return [
    `[Message from ${fromLabel} session ${options.fromSessionId}, exchange ${options.exchangeId}, delivered by Forge]`,
    options.text.trim(),
    'Your answer goes back to that session. To write to it later:',
    `${cmd} send ${options.toAgent} ${options.fromAgent}:${options.fromSessionId}`,
  ].join('\n');
}

/** What a Claude session receives for one `ask_agent` question. */
export function claudeQuestion(
  scriptPath: string,
  id: string,
  subject: string,
  question: string,
  origin?: AskAgentOrigin,
): string {
  const cmd = clientCommand(scriptPath);
  if (origin?.kind === 'agent') {
    const label = agentDisplayName(origin.agent);
    return [
      `[${label} session ${origin.sessionId} asks, question ${id}] ${subject}`,
      '',
      question,
      '',
      `${label} session ${origin.sessionId} is waiting for your answer. Show your user this question and your`,
      'answer, then send the answer with:',
      '',
      `${cmd} reply ${id} <<'FORGE_REPLY'`,
      '<your answer>',
      'FORGE_REPLY',
      '',
      `(Or write it to a file and run: ${cmd} reply ${id} <file>.) Not SendMessage: SendMessage`,
      `cannot reach ${label} session ${origin.sessionId}.`,
    ].join('\n');
  }
  return [
    origin?.kind === 'owner'
      ? `[Owner message via Telegram, question ${id}] ${subject}`
      : `[Forge asks, question ${id}] ${subject}`,
    '',
    question,
    '',
    origin?.kind === 'owner'
      ? 'The owner is waiting on Telegram for your answer. Show your user this message and your'
      : "Forge's agent is blocked until you answer. Show your user this question and your",
    'answer, then send the answer with:',
    '',
    `${cmd} reply ${id} <<'FORGE_REPLY'`,
    '<your answer>',
    'FORGE_REPLY',
    '',
    `(Or write it to a file and run: ${cmd} reply ${id} <file>.) Not SendMessage: Forge`,
    'is not a Claude session.',
  ].join('\n');
}

/** The prompt an inbound message becomes in Forge's chat. */
/** Sender attribution and automatic-reply footer for a linked session.
 *
 *  `deliverable` is whether this window can hand the answer to that session the
 *  moment the turn ends. It is false for a sender whose session lives on another
 *  machine (or is a Copilot session, which Forge never delivers to live), and
 *  then the footer must not promise a delivery nothing will make: the sender is
 *  pointed at `forge.sh read-verdict` instead. The `From <Label> session "`
 *  prefix is load-bearing — `busMessageActivityText` cuts the footer off the
 *  Telegram activity line at it. */
export function forgeInboundPrompt(
  from: string,
  text: string,
  sender?: AgentSenderMetadata,
  deliverable = true,
): string {
  if (!sender) return `**${from} says:**\n\n${text.trim()}`;
  const label = agentDisplayName(sender.kind);
  // An unnamed inbound link is titled `<Label> session <id8>`
  // (`createInboundLink`); quoting that whole read `From Claude session
  // "Claude session ae960211"`.
  const ownPrefix = `${label} session `;
  const bare = sender.title.startsWith(ownPrefix)
    ? sender.title.slice(ownPrefix.length)
    : sender.title;
  const title = bare.replaceAll('"', '\\"');
  const footer = deliverable
    ? `From ${label} session "${title}". Your final answer is delivered to it automatically, and so is the answer you write after a background job you started here finishes.`
    : `From ${label} session "${title}". That session is not running on this machine, so your final answer is kept for it to read later (forge.sh read-verdict).`;
  return `**${label} says:**\n\n${text.trim()}\n\n${footer}`;
}

/**
 * The inverse of `forgeInboundPrompt`: who sent a bus-delivered prompt and what
 * they said, or undefined for a prompt the user typed. Remote views label a bus
 * prompt by its sender. Labelling it "You:" made an agent's words read as the
 * user's own.
 */
export function parseForgeInboundPrompt(
  prompt: string,
): { from: string; text: string } | undefined {
  const match = /^\*\*([A-Za-z0-9._ -]{1,40}) says:\*\*\s*/u.exec(prompt);
  if (!match) return undefined;
  const body = prompt.slice(match[0].length).replace(/\s*_\(Agent-bus message\.[\s\S]*$/u, '');
  return { from: match[1], text: body.trim() };
}
