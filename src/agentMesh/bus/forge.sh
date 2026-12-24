#!/usr/bin/env bash
#   forge.sh reply <id> [file]        answer a question Forge is waiting on
#   forge.sh say <your-name> [--model <name>] [--new] [--folder <path>] [--to <chat id or name>|--to-running] [--collect] [file]  message Forge (the chat this session last addressed; --to names any chat in the window by its id or exact title, or links an open chat that holds none; --new starts and links a second chat, the first keeps its link; --to-running selects the chat running a turn now; --collect retains the answer as a verdict; set at most one of --to, --to-running and --new, or the bus refuses the message)
#   --folder with --new resolves from the caller's directory and selects a git worktree
#   forge.sh send <your-name> <to> [--to <chat id or name>|--to-running] [--collect] [--wait [minutes]] [file]  relay (the verdict wakes the sending Forge chat when it is open), target a Forge chat when <to> is forge, or message one named session with <agent>:<id>
#   forge.sh sessions <your-name> [agent] [--folder <path>]  list known sessions for this folder (or --folder) across claude, codex, copilot and antigravity
#   forge.sh send-file <your-name> --to <chat id or name> <workspace-relative-path> [--caption-file <file>]  send a file directly to its Telegram chat (no Forge model turn); --to is required, --caption-file holds the caption (1,024 code points)
#   forge.sh remote-notify <claude|codex|copilot> <exchangeId> [file]  notify the Telegram chat that opened this exchange
#   forge.sh remote-ask <claude|codex|copilot> <exchangeId> [file]  ask that chat and wait up to 20 minutes for /answer
#   forge.sh notify <your-name> [file]  send the owner a Telegram message through Forge's notify outbox (no chat, no model turn); one pending per name, a newer one replaces it
#   forge.sh board post <me> [--new "title" | <threadId>] [--to <id>] [file]  append a post to this repository's agent board
#   forge.sh board read <me> [<threadId>] [--since <seq>]  read the board or page a thread forward
#   forge.sh board wait <me> [<threadId>] [--after <seq>] [minutes]  wait for another participant's post; run as a background command
#   forge.sh read-verdict <your-name> <exchangeId>  read the full retained verdict without consuming it
#   forge.sh ack-verdict <your-name> <exchangeId>   acknowledge a read verdict and remove its retained copy
#   forge.sh exchange <your-name> <exchangeId>      read the state of a collected exchange
#   An answer kept for you that you did not see live is announced on every call: one line on stderr naming its chat and exchange, until you acknowledge it or 24 hours pass.
#   forge.sh steer <your-name> <to> [--to <chat id or name>] [file] forge: interrupt the running turn and run this next (--to only here); claude/codex/copilot/antigravity: withdraw this chat's earlier ask to that agent and ask this instead
#   forge.sh stop <your-name> [--to <chat id or name>]  cancel a running Forge turn; queued messages may still start
#   forge.sh reload <your-name> --to <chat id or name> [--force] [--reopen-claude <sessionId>]  reload the window holding that chat; --force allows a running turn to be cut off; --reopen-claude reopens an idle Claude Code session
#   forge.sh cancel <your-name> <id|all>  withdraw your queued message(s) to Forge not yet started
#   forge.sh who                      every open chat in every live Forge window: one row per agent link, a chat with no link as unlinked, each row with its activity (titles may contain brackets or quotes)
#   forge.sh status <your-name> [--to <chat id or name>]  what your chat with Forge is doing now (tool, last words, context); --to reads any chat in the window by its id or exact title; before your first turn starts, your queue
#   forge.sh view <your-name> [n] [--to <chat id or name>]  the last n answers in your chat (default 3, max 10); --to reads any chat in the window by its id or exact title
#   forge.sh wait <your-name> [minutes] [--to <chat id or name>]  block until your chat is idle with nothing queued (default 60 min, exit 124 on timeout); --to waits on that chat, any chat in the window by its id or exact title
#   Bridge flags: --machine desktop|laptop on who/say/send/read-verdict/ack-verdict; --target forge|codex on remote say/send; --sha256 <hex64> on remote ack-verdict. Remote --new/--to selects a bridge-owned chat; model, steer, stop and owner notifications are unsupported.
#   Agent sessions identify themselves from their kind-specific session environment variable.
#   Every verb that knows your session identity follows that session's link to the Forge window holding it, so a second window being focused does not send your read somewhere else; a chat you start with --new has no link yet, so it opens in the window whose workspace holds the folder you ran forge.sh from; who reads every live window.
#   A chat you start with --new runs in Clanker mode: Clanker answers routine approvals and still asks the owner before destructive actions, Forge guard files, skill writes, and a secret read followed by egress.
#   From a Forge chat's shell it is refused; use message_chat.
#   A say to a busy chat is read at its next tool round; its answer arrives when the turn ends; use steer only to stop the current work.
#   A say with --model or --new needs its own turn, so it waits until the running turn ends.
#   A say with --new opens that chat and names it before its first message runs, and the answer carries its conversation id: keep it, because a later --to needs it, and a refusal that names a chat id means that chat is already open and empty.
# The text comes from the file, or from stdin when no file is given.
# Written by Forge on every start; edits are overwritten.

# usage prints the leading comment block (lines after the shebang up to the
# first non-# line; the blank line above ends it) — derived, not a fixed range, so adding a verb line cannot
# silently cut off the last lines (the old fixed range dropped the text note
# when the who line landed).
usage() { awk 'NR==1{next} /^#/{print;next} {exit}' "$0" >&2; exit 2; }
# Percent-encode one free-text query value (model names hold spaces; & # + = break a raw query).
urlencode() { printf '%s' "$1" | sed 's/%/%25/g; s/ /%20/g; s/#/%23/g; s/?/%3F/g; s/&/%26/g; s/\\/%5C/g; s/:/%3A/g; s/+/%2B/g; s/=/%3D/g; s/"/%22/g'; }
VERB="${1:-}"; [ -n "$VERB" ] || usage
ROOT="$(cd "$(dirname "$0")" && pwd)"
EP="$ROOT/endpoint.json"
SENDER_QUERY=""; SENDER_KIND=""; SENDER_ID=""
set_sender_identity() {
  case "$1" in
    claude) SENDER_KIND=claude; SENDER_VAR=CLAUDE_CODE_SESSION_ID; SENDER_ID="${CLAUDE_CODE_SESSION_ID:-}";;
    codex) SENDER_KIND=codex; SENDER_VAR=CODEX_SESSION_ID; SENDER_ID="${CODEX_SESSION_ID:-}";;
    copilot) SENDER_KIND=copilot; SENDER_VAR=COPILOT_AGENT_SESSION_ID; SENDER_ID="${COPILOT_AGENT_SESSION_ID:-}";;
    antigravity) SENDER_KIND=antigravity; SENDER_VAR=ANTIGRAVITY_CONVERSATION_ID; SENDER_ID="${ANTIGRAVITY_CONVERSATION_ID:-}";;
    *) return;;
  esac
  [ -n "$SENDER_ID" ] || { echo "forge.sh: $SENDER_VAR is not set; refusing to send as $SENDER_KIND" >&2; exit 2; }
  case "$SENDER_KIND:$SENDER_ID" in
    claude:*|codex:*|antigravity:*) echo "$SENDER_ID" | grep -Eq '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' || { echo "forge.sh: invalid $SENDER_VAR session id" >&2; exit 2; };;
    copilot:*) case "$SENDER_ID" in *[!A-Za-z0-9._:-]*|'') echo "forge.sh: invalid $SENDER_VAR session id" >&2; exit 2;; esac;;
  esac
  SENDER_QUERY="&sender=%7B%22kind%22%3A%22$SENDER_KIND%22%2C%22sessionId%22%3A%22$SENDER_ID%22%7D"
}
set_optional_sender_identity() {
  case "$1" in
    claude) [ -n "${CLAUDE_CODE_SESSION_ID:-}" ] && set_sender_identity "$1";;
    codex) [ -n "${CODEX_SESSION_ID:-}" ] && set_sender_identity "$1";;
    copilot) [ -n "${COPILOT_AGENT_SESSION_ID:-}" ] && set_sender_identity "$1";;
    antigravity) [ -n "${ANTIGRAVITY_CONVERSATION_ID:-}" ] && set_sender_identity "$1";;
  esac
}
# Resolve a --folder path (relative, POSIX, or Windows) to an existing Windows
# path (or POSIX path where cygpath is unavailable). Refuses missing folders
# with exit 2 and the exact string the caller typed.
resolve_existing_folder() {
  local raw="$1" mapped="$1"
  case "$mapped" in
    [A-Za-z]:\\*|\\\\*|[A-Za-z]:/*) [ -x "$(command -v cygpath 2>/dev/null)" ] && mapped="$(cygpath -u "$mapped")";;
  esac
  case "$mapped" in
    /*)
      [ -d "$mapped" ] || { echo "forge.sh: folder does not exist: $raw" >&2; exit 2; }
      mapped="$(cd "$mapped" 2>/dev/null && pwd -P)" || { echo "forge.sh: folder does not exist: $raw" >&2; exit 2; }
      ;;
    *)
      mapped="$(cd "$mapped" 2>/dev/null && pwd -P)" || { echo "forge.sh: folder does not exist: $raw" >&2; exit 2; }
      ;;
  esac
  if command -v cygpath >/dev/null 2>&1; then
    mapped="$(cygpath -w "$mapped")"
  elif [ -n "${WSL_DISTRO_NAME:-}" ] && command -v wslpath >/dev/null 2>&1; then
    mapped="$(wslpath -w "$mapped" 2>/dev/null || printf '%s' "$mapped")"
  fi
  RESOLVED_FOLDER="$mapped"
}
# Did the client reach this window at all? Its exit status alone cannot say on
# every curl build: the Git Bash curl this client runs under on Windows reports
# a refused loopback connection as exit 28 after the connect timeout, not exit
# 7 (measured 2026-12-02: exit 28 with time_connect 0.000000, where Windows'
# own curl gives exit 7 and the same 0). `--write-out %{time_connect}` answers
# it on every build: 0 when the socket never came up, positive once it did.
# So a never-connected window is a closed one with a stale endpoint file, and a
# window that was reached and then went silent is open and busy.
window_was_reached() {
  local status="$1" connect_time="$2"
  [ "$status" -eq 0 ] && return 0
  [ "$status" -eq 7 ] && return 1
  awk -v t="$connect_time" 'BEGIN { exit !(t + 0 > 0) }'
}
# Windows that were live but did not answer, in endpoint-file order: their ids
# and urls, read from the endpoint file. resolve_endpoint and
# resolve_reload_endpoint fill these and refuse while they are not empty; `who`
# prints one notice per entry and carries on listing the windows that answered.
UNANSWERED_IDS=()
UNANSWERED_URLS=()
refuse_unanswered_window() {
  local I
  for I in "${!UNANSWERED_IDS[@]}"; do
    echo "forge.sh: Forge window ${UNANSWERED_IDS[$I]} at ${UNANSWERED_URLS[$I]} did not answer within 3s." >&2
  done
  echo "forge.sh: nothing was sent: the target window is not certain while a window does not answer. Send again, or close that window." >&2
  exit 1
}
# Pick the window this request should go to, and set EP. A chat started with
# --new has no link to follow yet, so it goes to the window whose workspace
# holds the sender's folder (longest root), holder or not: with two windows
# open, a session linked to chats in one can start its new chat in the other.
# Otherwise the window holding this session's link wins. When more than one
# window holds it, the chat named by --to decides, then a strictly longer
# folder match, and only a tie is refused — nothing is sent. With no holder:
# the nearest folder match, else endpoint.json, the last focused window.
# A window the client never connected to is closed and its endpoint file is
# stale, so it is skipped (window_was_reached says how that is told). A window
# the client did reach and that then stayed silent — past the 3s total
# (--max-time 3), an empty reply, a reset — is open and busy, and while one
# stands the target window is not certain, so the verb sends nothing and
# refuses. The one case that stays certain: --to named a chat and exactly one
# answering window holds it, because a chat lives in one window.
# Every verb that knows the sender's identity calls this — reads included — so a
# read never lands on a window that never held the session.
resolve_endpoint() {
  [ -n "$SENDER_KIND" ] || return 0
  local HOLDERS=() HOLDER_MATCHES=() CHAT_HOLDERS=() HOLD_QUERY=()
  local NEAREST="" NEAREST_LEN=0 SENDER_CWD="$PWD" WINDOW_EP WINDOW_URL WINDOW_TOKEN WINDOW_ID HELD_RAW HELD HELD_STATUS CONNECT_TIME MATCH BEST BEST_LEN TIE I
  if command -v cygpath >/dev/null 2>&1; then SENDER_CWD="$(cygpath -w "$PWD")"
  elif [ -n "${WSL_DISTRO_NAME:-}" ] && command -v wslpath >/dev/null 2>&1; then SENDER_CWD="$(wslpath -w "$PWD" 2>/dev/null || printf '%s' "$PWD")"; fi
  HOLD_QUERY=(--data-urlencode "kind=$SENDER_KIND" --data-urlencode "sessionId=$SENDER_ID" --data-urlencode "cwd=$SENDER_CWD")
  # --to names a chat, so the answer also says whether this window holds it; the
  # route refuses an empty conversation_id, so ask only when one is set.
  [ -n "${CONVERSATION_ID:-}" ] && HOLD_QUERY+=(--data-urlencode "conversation_id=$CONVERSATION_ID")
  UNANSWERED_IDS=(); UNANSWERED_URLS=()
  for WINDOW_EP in "$ROOT"/endpoints/*.json; do
    [ -f "$WINDOW_EP" ] || continue
    WINDOW_URL="$(grep '"url"' "$WINDOW_EP" | cut -d'"' -f4)"
    WINDOW_TOKEN="$(grep '"token"' "$WINDOW_EP" | cut -d'"' -f4)"
    WINDOW_ID="$(grep '"windowId"' "$WINDOW_EP" | cut -d'"' -f4)"
    [ -n "$WINDOW_URL" ] && [ -n "$WINDOW_TOKEN" ] || continue
    HELD_RAW="$(curl -sS --connect-timeout 1 --max-time 3 -G -H "Authorization: Bearer $WINDOW_TOKEN" "${HOLD_QUERY[@]}" --write-out $'\n%{time_connect}' "$WINDOW_URL/agent/holds-link" 2>/dev/null)"
    HELD_STATUS=$?
    CONNECT_TIME="${HELD_RAW##*$'\n'}"
    HELD="${HELD_RAW%$'\n'*}"
    if ! window_was_reached "$HELD_STATUS" "$CONNECT_TIME"; then continue; fi
    if [ "$HELD_STATUS" -ne 0 ]; then
      # Reached, and the call still failed — the 3s ran out, the reply came
      # back empty, the socket reset. This window is open and busy, and its
      # answer would have decided the route, so it is recorded below.
      UNANSWERED_IDS+=("$WINDOW_ID"); UNANSWERED_URLS+=("$WINDOW_URL")
      continue
    fi
    MATCH="$(printf '%s' "$HELD" | sed -n 's/.*"cwdMatch":\([0-9][0-9]*\).*/\1/p')"
    [ -n "$MATCH" ] || MATCH=0
    if [ "$MATCH" -gt "$NEAREST_LEN" ]; then NEAREST="$WINDOW_EP"; NEAREST_LEN="$MATCH"; fi
    case "$HELD" in *'"holdsLink":true'*)
      HOLDERS+=("$WINDOW_EP"); HOLDER_MATCHES+=("$MATCH")
      case "$HELD" in *'"holdsChat":true'*) CHAT_HOLDERS+=("$WINDOW_EP");; esac;;
    esac
  done
  # While a live window did not answer, the only target that is still certain
  # is the window holding the chat named by --to: a chat lives in one window, so
  # exactly one answering window must have said holdsChat:true. A --new whose
  # folder match could sit in the silent window, and a holder chosen from a
  # partial answer, are both refused: nothing is sent.
  if [ "${#UNANSWERED_IDS[@]}" -gt 0 ] && [ "${#CHAT_HOLDERS[@]}" -ne 1 ]; then
    refuse_unanswered_window
  fi
  # A new chat has no link to follow, so the sender's folder decides.
  if [ -n "${NEW_CHAT:-}" ] && [ -n "$NEAREST" ]; then EP="$NEAREST"; return 0; fi
  case "${#HOLDERS[@]}" in
    0) if [ -n "$NEAREST" ]; then EP="$NEAREST"; fi; return 0;;
    1) EP="${HOLDERS[0]}"; return 0;;
  esac
  # Two windows claim the session: the holder of the chat named by --to, else
  # the holder whose workspace holds the sender's folder more tightly.
  if [ "${#CHAT_HOLDERS[@]}" -eq 1 ]; then EP="${CHAT_HOLDERS[0]}"; return 0; fi
  # A tie only stands while nothing matches more tightly: a later holder that
  # beats the current best clears it, so 0, 0, 10 sends to the third window.
  BEST=""; BEST_LEN=-1; TIE=""; I=0
  while [ "$I" -lt "${#HOLDERS[@]}" ]; do
    if [ "${HOLDER_MATCHES[$I]}" -gt "$BEST_LEN" ]; then BEST="${HOLDERS[$I]}"; BEST_LEN="${HOLDER_MATCHES[$I]}"; TIE=""
    elif [ "${HOLDER_MATCHES[$I]}" -eq "$BEST_LEN" ]; then TIE=1; fi
    I=$((I + 1))
  done
  if [ -z "$TIE" ]; then EP="$BEST"; return 0; fi
  echo "forge.sh: more than one live Forge window claims this session" >&2
  exit 1
}
# Reload is addressed to a chat rather than the sender's linked chat. The chat
# may be held by a different Forge window, so ask every live endpoint directly.
# A window the client never connected to is closed and is skipped; a window it
# reached and that then went silent is open but not answering, and while one
# stands "no window holds this chat" would be a guess: with no answering holder,
# the reload refuses like every other verb.
resolve_reload_endpoint() {
  local HOLDER="" SENDER_CWD="$PWD" WINDOW_EP WINDOW_URL WINDOW_TOKEN WINDOW_ID HELD_RAW HELD HELD_STATUS CONNECT_TIME
  if command -v cygpath >/dev/null 2>&1; then SENDER_CWD="$(cygpath -w "$PWD")"
  elif [ -n "${WSL_DISTRO_NAME:-}" ] && command -v wslpath >/dev/null 2>&1; then SENDER_CWD="$(wslpath -w "$PWD" 2>/dev/null || printf '%s' "$PWD")"; fi
  UNANSWERED_IDS=(); UNANSWERED_URLS=()
  for WINDOW_EP in "$ROOT"/endpoints/*.json; do
    [ -f "$WINDOW_EP" ] || continue
    WINDOW_URL="$(grep '"url"' "$WINDOW_EP" | cut -d'"' -f4)"
    WINDOW_TOKEN="$(grep '"token"' "$WINDOW_EP" | cut -d'"' -f4)"
    WINDOW_ID="$(grep '"windowId"' "$WINDOW_EP" | cut -d'"' -f4)"
    [ -n "$WINDOW_URL" ] && [ -n "$WINDOW_TOKEN" ] || continue
    HELD_RAW="$(curl -sS --connect-timeout 1 --max-time 3 -G -H "Authorization: Bearer $WINDOW_TOKEN" --data-urlencode "kind=$SENDER_KIND" --data-urlencode "sessionId=$SENDER_ID" --data-urlencode "cwd=$SENDER_CWD" --data-urlencode "conversation_id=$CONVERSATION_ID" --write-out $'\n%{time_connect}' "$WINDOW_URL/agent/holds-link" 2>/dev/null)"
    HELD_STATUS=$?
    CONNECT_TIME="${HELD_RAW##*$'\n'}"
    HELD="${HELD_RAW%$'\n'*}"
    if ! window_was_reached "$HELD_STATUS" "$CONNECT_TIME"; then continue; fi
    if [ "$HELD_STATUS" -ne 0 ]; then
      UNANSWERED_IDS+=("$WINDOW_ID"); UNANSWERED_URLS+=("$WINDOW_URL")
      continue
    fi
    case "$HELD" in *'"holdsChat":true'*|*'"closedChat":true'*)
      [ -z "$HOLDER" ] || { echo "forge.sh: more than one live Forge window holds chat \"$CONVERSATION_ID\"." >&2; exit 1; }
      HOLDER="$WINDOW_EP";;
    esac
  done
  if [ -n "$HOLDER" ]; then
    EP="$HOLDER"
  elif [ "${#UNANSWERED_IDS[@]}" -gt 0 ]; then
    # Not today's "no open Forge window holds it", which a window that never
    # got to answer cannot support.
    refuse_unanswered_window
  else
    echo "forge.sh: no open Forge window holds chat \"$CONVERSATION_ID\"." >&2
    exit 1
  fi
}
# B1 (docs/plans/AGENT_ADDRESS_BY_NAME_PLAN.md): --to may name a chat by its
# title instead of its id. The matcher is one node block, the way the board
# reads its replies, so ids and titles with spaces, quotes and brackets are
# compared as parsed strings, never as shell words. Exit codes: 0 resolved (the
# chat id on stdout), 2 a duplicate name, 3 an id-shaped value that matched
# nothing and passes through to the server, 4 no match (message on stderr).
RESOLVE_CHAT_ADDRESS_JS='
const fs = require("fs");
const value = process.argv[1];
const dir = process.argv[2];
const chats = [];
// Two endpoint files can name the same live window, so its chats arrive twice;
// dedupe by chat id, or one chat reads as a duplicate of itself.
const seenIds = new Set();
for (const name of fs.readdirSync(dir)) {
  if (!name.endsWith(".json")) continue;
  let report;
  try {
    report = JSON.parse(fs.readFileSync(dir + "/" + name, "utf8"));
  } catch (e) {
    continue;
  }
  if (!report || !Array.isArray(report.chats)) continue;
  for (const chat of report.chats) {
    if (chat && typeof chat.id === "string" && typeof chat.title === "string" && !seenIds.has(chat.id)) {
      seenIds.add(chat.id);
      chats.push({ id: chat.id, title: chat.title, closed: chat.closed === true });
    }
  }
}
const wanted = value.trim().toLowerCase();
let matches = chats.filter((chat) => chat.id === value);
if (matches.length === 0) {
  matches = chats.filter((chat) => chat.title.trim().toLowerCase() === wanted);
}
const format = (chat) => chat.title + " (" + chat.id + ")";
if (matches.length === 1) {
  process.stdout.write(matches[0].id);
  process.exit(0);
}
if (matches.length > 1) {
  console.error(
    "forge.sh: More than one chat is named \"" + value + "\": " +
      matches.map(format).join(", ") + "; use the id.",
  );
  process.exit(2);
}
if (/^[A-Za-z0-9._-]+$/.test(value)) process.exit(3);
const open = chats.filter((chat) => !chat.closed);
const listed = open.concat(chats.filter((chat) => chat.closed)).slice(0, 10).map(format);
console.error(
  listed.length === 0
    ? "forge.sh: No chat named \"" + value + "\". No reachable window lists any chats."
    : "forge.sh: No chat named \"" + value + "\". Chats: " + listed.join(", "),
);
process.exit(4);
'
# Ask every reachable window for GET /agent/chats — the same endpoint loop,
# bearer token and window_was_reached rule as resolve_endpoint — and turn the
# --to value into a chat id. A window whose /agent/chats answers non-200 is an
# older Forge and counts as reached with 0 chats; a window reached but silent
# makes a name lookup refuse, like resolve_endpoint does. With 0 reachable
# windows the verb's own "not reachable" exit answers (no_reachable_windows
# below), so "No chat named" and "bad conversation id" are never printed for
# them; an id-shaped value still passes through. Exactly one match replaces the
# value with its id and the rest of the script runs unchanged; the server,
# ConversationIdSchema, holds-link and agentBusSubmission stay id-only.
# No window was reached at all: today's "not reachable" exit 1 answers here for
# a name, which no shape check downstream can accept; an id-shaped value passes
# through unchanged, so the server's 404 and the exchange-id hint still answer.
no_reachable_windows() {
  case "$1" in
    *[!A-Za-z0-9._-]*)
      echo "forge.sh: not reachable: open Forge with control_server and agent_bus enabled" >&2
      exit 1;;
  esac
  return 0
}
resolve_chat_address() {
  local VARNAME="$1" VALUE="$2"
  [ -n "$VALUE" ] || return 0
  local FILES=("$ROOT"/endpoints/*.json)
  [ -f "${FILES[0]}" ] || FILES=("$EP")
  [ -f "${FILES[0]}" ] || no_reachable_windows "$VALUE"
  local WINDOW_EP WINDOW_URL WINDOW_TOKEN WINDOW_ID BODY_RAW STATUS LAST_LINE HTTP_CODE CONNECT_TIME BODY
  local REACHED=0 N=0 CHAT_DIR ERR_F RESULT RC MSG
  CHAT_DIR="$(mktemp -d)"; ERR_F="$CHAT_DIR/.stderr"
  UNANSWERED_IDS=(); UNANSWERED_URLS=()
  for WINDOW_EP in "${FILES[@]}"; do
    [ -f "$WINDOW_EP" ] || continue
    WINDOW_URL="$(grep '"url"' "$WINDOW_EP" | cut -d'"' -f4)"
    WINDOW_TOKEN="$(grep '"token"' "$WINDOW_EP" | cut -d'"' -f4)"
    WINDOW_ID="$(grep '"windowId"' "$WINDOW_EP" | cut -d'"' -f4)"
    [ -n "$WINDOW_URL" ] && [ -n "$WINDOW_TOKEN" ] || continue
    BODY_RAW="$(curl -sS --connect-timeout 1 --max-time 3 -H "Authorization: Bearer $WINDOW_TOKEN" --write-out $'\n%{http_code} %{time_connect}' "$WINDOW_URL/agent/chats" 2>/dev/null)"
    STATUS=$?
    LAST_LINE="${BODY_RAW##*$'\n'}"
    HTTP_CODE="${LAST_LINE%% *}"
    CONNECT_TIME="${LAST_LINE##* }"
    BODY="${BODY_RAW%$'\n'*}"
    if ! window_was_reached "$STATUS" "$CONNECT_TIME"; then continue; fi
    REACHED=$((REACHED + 1))
    if [ "$STATUS" -ne 0 ]; then
      # Reached, and the call still failed — the 3s ran out, the reply came back
      # empty, the socket reset. Recorded like resolve_endpoint does, so a name
      # lookup cannot claim "no such chat" while this window is silent.
      UNANSWERED_IDS+=("$WINDOW_ID"); UNANSWERED_URLS+=("$WINDOW_URL")
      continue
    fi
    [ "$HTTP_CODE" = 200 ] || continue
    N=$((N + 1))
    printf '%s' "$BODY" > "$CHAT_DIR/chat-$N.json"
  done
  if [ "$REACHED" -eq 0 ]; then
    rm -rf "$CHAT_DIR"
    no_reachable_windows "$VALUE"
    return 0
  fi
  RESULT="$(node -e "$RESOLVE_CHAT_ADDRESS_JS" "$VALUE" "$CHAT_DIR" 2>"$ERR_F")"
  RC=$?
  MSG="$(cat "$ERR_F")"
  rm -rf "$CHAT_DIR"
  # 0 resolved (a certain match, however silent a window stands), 2 duplicate,
  # 3 id-shaped passthrough, 4 no match. A 3 or a 4 next to a window that never
  # answered is a guess about that window, so it refuses like resolve_endpoint.
  case "$RC" in
    0) printf -v "$VARNAME" '%s' "$RESULT"; return 0;;
    2) printf '%s\n' "$MSG" >&2; exit 2;;
    3) if [ "${#UNANSWERED_IDS[@]}" -gt 0 ]; then refuse_unanswered_window; fi; return 0;;
    4)
      if [ "${#UNANSWERED_IDS[@]}" -gt 0 ]; then refuse_unanswered_window; fi
      printf '%s\n' "$MSG" >&2
      exit 2;;
  esac
  exit "$RC"
}
# An answer this session has not seen live travels in whichever form the route
# that answers can carry it in (src/backend/agentWaitingVerdicts.ts):
#   a text body (status, view, read-verdict) grows one line per answer:
#     WAITING_VERDICT<TAB><exchangeId><TAB><chat title>
#   a JSON body grows one field, and stays valid JSON:
#     "waiting_verdicts":[{"exchangeId":"…","chat":"…"}]
# Either way: print the sentence the agent can act on to stderr, and print the
# body on stdout exactly as Forge sent it — a session parsing say's JSON still
# sees exactly that JSON, the new field included. A chat title passes through
# verbatim, tabs, quotes and spaces included.
report_waiting_verdicts() {
  local name="$1"
  awk -v name="$name" '
    BEGIN { FS = "\t" }
    $1 == "WAITING_VERDICT" && NF >= 3 {
      id = $2
      title = substr($0, length($1) + length($2) + 3)
      printf "forge.sh: an answer is waiting for you from chat \"%s\" (exchange %s), not seen live. Read it with: forge.sh read-verdict %s %s\n", title, id, name, id > "/dev/stderr"
      next
    }
    { print }'
}
# The JSON form. Scans only inside the waiting_verdicts field, so an exchangeId
# the route itself put in the body cannot announce twice. Within it, each entry
# is read in the order Forge writes it — exchangeId, then chat — and the chat
# value is scanned a character at a time so an escaped quote ends the value in
# the right place. A newline or tab inside a title arrives as the two characters
# \n or \t, so one entry still prints as one line.
report_waiting_verdict_field() {
  local name="$1"
  awk -v name="$name" '
    BEGIN {
      FIELD = "\"waiting_verdicts\":["
      KEY = "\"exchangeId\":\""
      CHAT = "\"chat\":\""
    }
    function notice(id, title) {
      printf "forge.sh: an answer is waiting for you from chat \"%s\" (exchange %s), not seen live. Read it with: forge.sh read-verdict %s %s\n", title, id, name, id > "/dev/stderr"
    }
    function scanList(s,   i, j, k, p, c, nxt, id, title) {
      while ((i = index(s, KEY)) > 0) {
        s = substr(s, i + length(KEY))
        j = index(s, "\"")
        if (j == 0) return
        id = substr(s, 1, j - 1)
        s = substr(s, j + 1)
        title = ""
        if ((k = index(s, CHAT)) > 0) {
          s = substr(s, k + length(CHAT))
          p = 1
          while (1) {
            c = substr(s, p, 1)
            if (c == "") break
            if (c == "\\") {
              nxt = substr(s, p + 1, 1)
              if (nxt == "\"" || nxt == "\\") { title = title nxt; p += 2; continue }
              title = title c nxt
              p += 2
              continue
            }
            if (c == "\"") break
            title = title c
            p++
          }
          s = substr(s, p + 1)
        }
        notice(id, title)
      }
    }
    {
      at = index($0, FIELD)
      if (at > 0) scanList(substr($0, at + length(FIELD)))
      print
    }'
}
# Under WSL2 (NAT on Windows 10) 127.0.0.1 is the Linux VM, not Windows where
# Forge listens; Windows' curl.exe (via interop) reaches Windows' loopback.
# It cannot read /tmp, so @file bodies are translated with wslpath -w.
if [ -n "${WSL_DISTRO_NAME:-}" ] && command -v curl.exe >/dev/null 2>&1; then
  curl() {
    local a out=()
    for a in "$@"; do
      case "$a" in @/*) out+=("@$(wslpath -w "${a#@}")");; body@/*) out+=("body@$(wslpath -w "${a#body@}")");; caption@/*) out+=("caption@$(wslpath -w "${a#caption@}")");; text@/*) out+=("text@$(wslpath -w "${a#text@}")");; *) out+=("$a");; esac
    done
    curl.exe "${out[@]}"
  }
fi
# A path for curl's name@file fields. Git Bash rewrites a bare @/tmp/... for the
# native curl but not name@/tmp/..., which curl then cannot open; WSL's wrapper
# above translates those itself.
curl_file() {
  if [ -z "${WSL_DISTRO_NAME:-}" ] && command -v cygpath >/dev/null 2>&1; then cygpath -w "$1"
  else printf '%s' "$1"; fi
}

# Board requests use the global event store; their repository key comes from
# this caller's cwd, so never select a board from the window that answers.
if [ "$VERB" = "board" ]; then
  [ $# -ge 3 ] || usage
  BOARD_VERB="$2"; NAME="$3"; shift 3
  case "$BOARD_VERB" in post|read|wait) ;; *) usage;; esac
  case "$NAME" in claude|codex|copilot|antigravity) ;; *) echo "forge.sh: board needs <me> to be claude, codex, copilot or antigravity" >&2; exit 2;; esac
  set_sender_identity "$NAME"
  BOARD_THREAD=""; BOARD_TITLE=""; BOARD_TO=""; BOARD_SINCE=""; BOARD_AFTER=""; BOARD_MINUTES=60; BOARD_FILE=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --new) [ "$BOARD_VERB" = post ] && [ $# -ge 2 ] && [ -z "$BOARD_THREAD" ] || usage; BOARD_TITLE="$2"; shift 2;;
      --to) [ "$BOARD_VERB" = post ] && [ $# -ge 2 ] && [ -z "$BOARD_TO" ] || usage; BOARD_TO="$2"; shift 2;;
      --since) [ "$BOARD_VERB" = read ] && [ $# -ge 2 ] || usage; BOARD_SINCE="$2"; shift 2;;
      --after) [ "$BOARD_VERB" = wait ] && [ $# -ge 2 ] || usage; BOARD_AFTER="$2"; shift 2;;
      --*) usage;;
      *) if [ "$BOARD_VERB" = read ]; then [ -z "$BOARD_THREAD" ] || usage; BOARD_THREAD="$1"
         elif [ "$BOARD_VERB" = wait ]; then
           case "$1" in *[!0-9]*) [ -z "$BOARD_THREAD" ] || usage; BOARD_THREAD="$1";;
             *) [ -z "$BOARD_MINUTES_SET" ] || usage; BOARD_MINUTES="$1"; BOARD_MINUTES_SET=1;;
           esac
         elif [ -z "$BOARD_THREAD" ] && [ -z "$BOARD_TITLE" ]; then BOARD_THREAD="$1"
         elif [ -z "$BOARD_FILE" ]; then BOARD_FILE="$1"
         else usage; fi; shift;;
    esac
  done
  for VALUE in "$BOARD_SINCE" "$BOARD_AFTER"; do case "$VALUE" in ""|*[!0-9]*) [ -z "$VALUE" ] || { echo "forge.sh: board sequence must be a non-negative integer" >&2; exit 2; };; esac; done
  case "$BOARD_MINUTES" in *[!0-9]*) echo "forge.sh: minutes is a positive whole number" >&2; exit 2;; esac
  [ "$BOARD_MINUTES" -ge 1 ] || { echo "forge.sh: minutes is a positive whole number" >&2; exit 2; }
  BOARD_CWD="$PWD"
  if command -v cygpath >/dev/null 2>&1; then BOARD_CWD="$(cygpath -w "$PWD")"
  elif [ -n "${WSL_DISTRO_NAME:-}" ] && command -v wslpath >/dev/null 2>&1; then BOARD_CWD="$(wslpath -w "$PWD")"; fi
  [ -f "$EP" ] || { echo "forge.sh: not reachable: open Forge with control_server and agent_bus enabled" >&2; exit 1; }
  if [ "$BOARD_VERB" = post ] && [ -n "$BOARD_TO" ] && [ "$BOARD_TO" != owner ] && ! [[ "$BOARD_TO" =~ ^(claude|codex|copilot|antigravity): ]]; then
    CONVERSATION_ID="$BOARD_TO"
    if BOARD_TARGET_EP="$( (resolve_reload_endpoint; printf '%s' "$EP") 2>/dev/null)"; then EP="$BOARD_TARGET_EP"; fi
  fi
  URL="$(grep '"url"' "$EP" | cut -d'"' -f4)"; TOKEN="$(grep '"token"' "$EP" | cut -d'"' -f4)"
  BOARD_BASE="$URL/agent/board"; BOARD_IDENTITY=(--data-urlencode "kind=$SENDER_KIND" --data-urlencode "sessionId=$SENDER_ID" --data-urlencode "cwd=$BOARD_CWD")
  if [ "$BOARD_VERB" = read ]; then
    BOARD_ARGS=(-G -H "Authorization: Bearer $TOKEN" "${BOARD_IDENTITY[@]}")
    [ -z "$BOARD_THREAD" ] || BOARD_ARGS+=(--data-urlencode "thread=$BOARD_THREAD")
    [ -z "$BOARD_SINCE" ] || BOARD_ARGS+=(--data-urlencode "since_seq=$BOARD_SINCE")
    if ! RESULT="$(curl -sS --fail-with-body "${BOARD_ARGS[@]}" "$BOARD_BASE/read")"; then printf '%s\n' "$RESULT" >&2; exit 1; fi
    printf '%s' "$RESULT" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>process.stdout.write(JSON.parse(s).text))'
    exit 0
  fi
  if [ "$BOARD_VERB" = post ]; then
    BOARD_TMP="$(mktemp)"; trap 'rm -f "$BOARD_TMP"' EXIT
    if [ -n "$BOARD_FILE" ]; then cp "$BOARD_FILE" "$BOARD_TMP" || exit 2; else cat > "$BOARD_TMP"; fi
    BOARD_ARGS=(-X POST -H "Authorization: Bearer $TOKEN" --data-urlencode "kind=$SENDER_KIND" --data-urlencode "sessionId=$SENDER_ID" --data-urlencode "cwd=$BOARD_CWD" --data-urlencode "body@$(curl_file "$BOARD_TMP")")
    [ -z "$BOARD_THREAD" ] || BOARD_ARGS+=(--data-urlencode "thread=$BOARD_THREAD")
    [ -z "$BOARD_TITLE" ] || BOARD_ARGS+=(--data-urlencode "title=$BOARD_TITLE")
    [ -z "$BOARD_TO" ] || BOARD_ARGS+=(--data-urlencode "to=$BOARD_TO")
    curl -sS --fail-with-body "${BOARD_ARGS[@]}" "$BOARD_BASE/post" || exit 1
    exit 0
  fi
  DEADLINE=$(( $(date +%s) + BOARD_MINUTES * 60 )); CURSOR="$BOARD_AFTER"
  while [ "$(date +%s)" -lt "$DEADLINE" ]; do
    BOARD_ARGS=(-G -H "Authorization: Bearer $TOKEN" "${BOARD_IDENTITY[@]}")
    [ -z "$CURSOR" ] || BOARD_ARGS+=(--data-urlencode "after=$CURSOR")
    [ -z "$BOARD_THREAD" ] || BOARD_ARGS+=(--data-urlencode "thread=$BOARD_THREAD")
    if RESULT="$(curl -sS --fail-with-body "${BOARD_ARGS[@]}" "$BOARD_BASE/wait-poll")"; then
      case "$RESULT" in *'"text":"'*)
        NEXT="$(printf '%s' "$RESULT" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{const r=JSON.parse(s);process.stdout.write(String(r.after??""))})')"
        HAS_EVENTS="$(printf '%s' "$RESULT" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>process.stdout.write(String(JSON.parse(s).hasEvents===true)))')"
        if [ "$HAS_EVENTS" = true ]; then printf '%s' "$RESULT" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>process.stdout.write(JSON.parse(s).text))'; exit 0; fi
        [ -z "$NEXT" ] || CURSOR="$NEXT"; sleep 5;;
      *) printf '%s\n' "$RESULT"; exit 0;; esac
    else printf '%s\n' "$RESULT" >&2; exit 1; fi
  done
  exit 124
fi
# Explicit machine addressing always uses authenticated LOCAL routes. Never
# read pairing secrets or dial a peer/control port from this client.
resolve_bridge_endpoint() {
  local CANDIDATES=() FILES=("$ROOT"/endpoints/*.json) QUERY=() FILE URL TOKEN HELD MATCH WHO CODE BODY OWNER="" OWNER_URL="" CWD="$PWD"
  [ -f "${FILES[0]}" ] || FILES=("$EP")
  if command -v cygpath >/dev/null 2>&1; then CWD="$(cygpath -w "$PWD")"
  elif [ -n "${WSL_DISTRO_NAME:-}" ] && command -v wslpath >/dev/null 2>&1; then CWD="$(wslpath -w "$PWD")"; fi
  if [ -n "$SENDER_KIND" ]; then
    QUERY=(--data-urlencode "kind=$SENDER_KIND" --data-urlencode "sessionId=$SENDER_ID" --data-urlencode "cwd=$CWD")
  fi
  for FILE in "${FILES[@]}"; do
    [ -f "$FILE" ] || continue
    URL="$(grep '"url"' "$FILE" | cut -d'"' -f4)"; TOKEN="$(grep '"token"' "$FILE" | cut -d'"' -f4)"
    [ -n "$URL" ] && [ -n "$TOKEN" ] || continue
    if [ -n "$SENDER_KIND" ]; then
      HELD="$(curl -sS --fail-with-body --connect-timeout 1 --max-time 3 -G -H "Authorization: Bearer $TOKEN" "${QUERY[@]}" "$URL/agent/holds-link" 2>/dev/null)" || continue
      MATCH="$(printf '%s' "$HELD" | sed -n 's/.*"cwdMatch":[[:space:]]*\([0-9][0-9]*\).*/\1/p')"
      case "$HELD" in *'"holdsLink":true'*) ;; *) [ "${MATCH:-0}" -gt 0 ] || continue;; esac
    fi
    CANDIDATES+=("$FILE")
  done
  for FILE in "${CANDIDATES[@]}"; do
    URL="$(grep '"url"' "$FILE" | cut -d'"' -f4)"; TOKEN="$(grep '"token"' "$FILE" | cut -d'"' -f4)"
    WHO="$(curl -sS --fail-with-body --connect-timeout 1 --max-time 8 -G -H "Authorization: Bearer $TOKEN" --data-urlencode "machine=$BRIDGE_MACHINE" --write-out $'\n%{http_code}' "$URL/agent/peer/who" 2>/dev/null)" || continue
    CODE="${WHO##*$'\n'}"; BODY="${WHO%$'\n'*}"
    [ "$CODE" = 200 ] || continue
    printf '%s' "$BODY" | grep -q '"targets"' && printf '%s' "$BODY" | grep -q '"pair_id"' || continue
    if [ -n "$OWNER" ] && [ "$OWNER_URL" != "$URL" ]; then
      echo "forge.sh: more than one matching local window owns the agent bridge; nothing was sent" >&2; exit 1
    fi
    OWNER="$FILE"; OWNER_URL="$URL"; BRIDGE_WHO="$BODY"
  done
  [ -n "$OWNER" ] || { echo "forge.sh: no matching local bridge owner answered; nothing was sent" >&2; exit 1; }
  EP="$OWNER"
}
BRIDGE_MACHINE=""
BRIDGE_ARGS=()
while [ $# -gt 0 ]; do
  if [ "$1" = "--machine" ]; then
    [ $# -ge 2 ] && [ -z "$BRIDGE_MACHINE" ] || usage
    BRIDGE_MACHINE="$2"; shift 2
    case "$BRIDGE_MACHINE" in desktop|laptop) ;; *) echo "forge.sh: machine must be desktop or laptop" >&2; exit 2;; esac
  else BRIDGE_ARGS+=("$1"); shift; fi
done
set -- "${BRIDGE_ARGS[@]}"
if [ -n "$BRIDGE_MACHINE" ]; then
  NAME=""; BRIDGE_TARGET=forge; BRIDGE_TARGET_SET=""; BRIDGE_CHAT=""; BRIDGE_NEW=""; BRIDGE_SHA=""; BRIDGE_ID=""; BRIDGE_SRC="-"; BRIDGE_SRC_SET=""
  case "$VERB" in
    who) shift;;
    say|send|read-verdict|ack-verdict)
      [ $# -ge 2 ] || usage
      NAME="$2"; shift 2; set_sender_identity "$NAME"
      [ -n "$SENDER_KIND" ] || usage
      if [ "$VERB" = "send" ]; then
        case "${1:-}" in *:*) echo "forge.sh: direct session addressing (<agent>:<id>) is unsupported with --machine" >&2; exit 2;; esac
        [ "${1:-}" = forge ] || { echo "forge.sh: remote send recipient must be forge; use --target codex for a new Codex task" >&2; exit 2; }
        shift
      elif [ "$VERB" = "read-verdict" ] || [ "$VERB" = "ack-verdict" ]; then
        [ $# -ge 1 ] || usage; BRIDGE_ID="$1"; shift
        printf '%s' "$BRIDGE_ID" | grep -Eq '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' || usage
      fi;;
    *) echo "forge.sh: $VERB is unsupported across machines" >&2; exit 2;;
  esac
  while [ $# -gt 0 ]; do
    case "$1" in
      --target) [ $# -ge 2 ] && [ -z "$BRIDGE_TARGET_SET" ] && { [ "$VERB" = say ] || [ "$VERB" = send ]; } || usage; BRIDGE_TARGET="$2"; BRIDGE_TARGET_SET=true; shift 2;;
      --to) [ $# -ge 2 ] && { [ "$VERB" = say ] || [ "$VERB" = send ]; } && [ -z "$BRIDGE_CHAT" ] || usage; BRIDGE_CHAT="$2"; shift 2;;
      --new) { [ "$VERB" = say ] || [ "$VERB" = send ]; } && [ -z "$BRIDGE_NEW" ] || usage; BRIDGE_NEW=true; shift;;
      --sha256) [ "$VERB" = ack-verdict ] && [ $# -ge 2 ] && [ -z "$BRIDGE_SHA" ] || usage; BRIDGE_SHA="$2"; shift 2;;
      --*) echo "forge.sh: unsupported bridge flag $1" >&2; exit 2;;
      *) { [ "$VERB" = say ] || [ "$VERB" = send ]; } && [ -z "$BRIDGE_SRC_SET" ] || usage; BRIDGE_SRC="$1"; BRIDGE_SRC_SET=true; shift;;
    esac
  done
  case "$BRIDGE_TARGET" in forge|codex) ;; *) usage;; esac
  [ -z "$BRIDGE_NEW" ] || [ -z "$BRIDGE_CHAT" ] || usage
  if [ -n "$BRIDGE_CHAT" ]; then
    printf '%s' "$BRIDGE_CHAT" | grep -Eq '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' || usage
    [ "$BRIDGE_TARGET" = forge ] || { echo "forge.sh: remote Codex requires a NEW task" >&2; exit 2; }
  fi
  if [ "$VERB" = ack-verdict ]; then
    printf '%s' "$BRIDGE_SHA" | grep -Eq '^[a-f0-9]{64}$' || { echo "forge.sh: remote ack requires --sha256 from the fully read verdict" >&2; exit 2; }
  fi
  resolve_bridge_endpoint
  if [ "$VERB" = who ]; then printf '%s\n' "$BRIDGE_WHO"; exit 0; fi
  [ -f "$EP" ] || { echo "forge.sh: local Forge is not reachable" >&2; exit 1; }
  URL="$(grep '"url"' "$EP" | cut -d'"' -f4)"
  TOKEN="$(grep '"token"' "$EP" | cut -d'"' -f4)"
  PEER_ARGS=(-sS --fail-with-body --connect-timeout 3 --max-time 60 -H "Authorization: Bearer $TOKEN" --data-urlencode "machine=$BRIDGE_MACHINE")
  [ -z "$NAME" ] || PEER_ARGS+=(--data-urlencode "kind=$SENDER_KIND" --data-urlencode "sessionId=$SENDER_ID")
  case "$VERB" in
    who) PEER_ROUTE=who; PEER_ARGS+=(-G);;
    read-verdict) PEER_ROUTE=verdict; PEER_ARGS+=(-G --data-urlencode "id=$BRIDGE_ID");;
    ack-verdict) PEER_ROUTE=ack; PEER_ARGS+=(-X POST --data-urlencode "id=$BRIDGE_ID" --data-urlencode "sha256=$BRIDGE_SHA");;
    say|send)
      PEER_ROUTE=send
      BRIDGE_TMP="$(mktemp)"; trap 'rm -f "$BRIDGE_TMP"' EXIT
      if [ "$BRIDGE_SRC" = '-' ]; then cat > "$BRIDGE_TMP"; else cp "$BRIDGE_SRC" "$BRIDGE_TMP" || exit 2; fi
      PEER_ARGS+=(-X POST --data-urlencode "target=$BRIDGE_TARGET" --data-urlencode "text@$(curl_file "$BRIDGE_TMP")")
      [ -z "$BRIDGE_CHAT" ] || PEER_ARGS+=(--data-urlencode "conversation_id=$BRIDGE_CHAT");;
  esac
  if PEER_RESULT="$(curl "${PEER_ARGS[@]}" "$URL/agent/peer/$PEER_ROUTE")"; then
    printf '%s\n' "$PEER_RESULT"
    if [ "$PEER_ROUTE" = send ]; then
      echo "forge.sh: acceptance is not completion; pending/unknown startup must not be retried automatically. Read the returned exchange_id with read-verdict --machine $BRIDGE_MACHINE." >&2
    fi
    exit 0
  fi
  [ -z "${PEER_RESULT:-}" ] || printf '%s\n' "$PEER_RESULT" >&2
  echo "forge.sh: bridge operation failed or is uncertain; do not resend work automatically." >&2
  exit 1
fi
# who is a GET with no body: it prints one row per open chat and exits before the body logic.
if [ "$VERB" = "who" ]; then
  [ $# -le 1 ] || usage
  # Ask every window, not the focused one: endpoint.json is a single window's
  # url, so `who` used to list one window's sessions while other windows held
  # sessions of their own. A window the client never connected to is closed and
  # its endpoint file is stale, so it is skipped silently. A window it reached
  # and that then went silent — past the 3s total (--max-time 3), an empty
  # reply, a reset — is open but not answering, and `who` only lists: it prints
  # one notice per such window on stderr, says whose sessions are missing, and
  # keeps going. A window that answered with an HTTP error (--fail-with-body
  # makes 401, 404 or 500 exit 22) is not silent: its notice names the status,
  # because closing that window is not the fix. A row is printed once — keyed on
  # the whole printed line, not on the session column, because one agent session
  # can hold several Forge chats (977ffbed) and each linked chat is its own row
  # with a different chat title; keying on the session column would hide every
  # chat after the first. Only the same window answering twice repeats a line,
  # which two endpoint files naming one live window can do. Nothing answering
  # is a failure with a reason, never an empty success.
  WHO_TMP="$(mktemp)"; trap 'rm -f "$WHO_TMP"' EXIT
  : > "$WHO_TMP"
  WHO_REACHED=0
  WHO_PEERS=""
  WHO_ENDPOINTS=("$ROOT"/endpoints/*.json)
  [ -f "${WHO_ENDPOINTS[0]}" ] || WHO_ENDPOINTS=("$EP")
  for WHO_EP in "${WHO_ENDPOINTS[@]}"; do
    [ -f "$WHO_EP" ] || continue
    URL="$(grep '"url"' "$WHO_EP" | cut -d'"' -f4)"
    TOKEN="$(grep '"token"' "$WHO_EP" | cut -d'"' -f4)"
    WINDOW_ID="$(grep '"windowId"' "$WHO_EP" | cut -d'"' -f4)"
    [ -n "$URL" ] && [ -n "$TOKEN" ] || continue
    BODY_RAW="$(curl -sS --connect-timeout 1 --max-time 3 --fail-with-body -X GET -H "Authorization: Bearer $TOKEN" --write-out $'\n%{http_code} %{time_connect}' "$URL/agent/who?format=text" 2>/dev/null)"
    WHO_STATUS=$?
    LAST_LINE="${BODY_RAW##*$'\n'}"
    HTTP_CODE="${LAST_LINE%% *}"
    CONNECT_TIME="${LAST_LINE##* }"
    BODY="${BODY_RAW%$'\n'*}"
    if ! window_was_reached "$WHO_STATUS" "$CONNECT_TIME"; then continue; fi
    if [ "$WHO_STATUS" -ne 0 ]; then
      # Reached, and still no rows. Exit 22 is --fail-with-body: the window
      # answered, with an HTTP error (401 after a token change, 404, 500), so
      # the notice names the status — "did not answer" would send the reader to
      # close a window that is not the problem. Any other status is the window
      # going quiet past the 3s. A listing is never refused for one window that
      # gave no rows.
      if [ "$WHO_STATUS" -eq 22 ]; then
        echo "forge.sh: Forge window $WINDOW_ID at $URL answered HTTP ${HTTP_CODE:-000}; its sessions are not listed." >&2
      else
        echo "forge.sh: Forge window $WINDOW_ID at $URL did not answer within 3s; its sessions are not listed." >&2
      fi
      continue
    fi
    WHO_REACHED=1
    case "$BODY" in
      \{*) echo "forge.sh: window $WINDOW_ID runs an older Forge; update it to list its sessions" >&2; continue ;;
    esac
    printf '%s\n' "$BODY" >> "$WHO_TMP"
    # Disabled/unpaired windows refuse this locally before any peer contact.
    if PEER_WHO="$(curl -sS --connect-timeout 1 --max-time 3 --fail-with-body -H "Authorization: Bearer $TOKEN" "$URL/agent/peer/who" 2>/dev/null)"; then
      if printf '%s' "$PEER_WHO" | grep -q '"targets"' && printf '%s' "$PEER_WHO" | grep -q '"pair_id"'; then
        WHO_PEERS="$WHO_PEERS$PEER_WHO
"
      fi
    fi
  done
  [ "$WHO_REACHED" = 1 ] || { echo "forge.sh: not reachable: open Forge with control_server and agent_bus enabled" >&2; exit 1; }
  awk -F'\t' 'NF >= 3 {
    row=sprintf("%-8s  %-9s  %-9s  %s", $1, $2, $3, $4)
    if (!seen[row]++) print row
  }' "$WHO_TMP"
  [ -z "$WHO_PEERS" ] || printf '%s' "$WHO_PEERS" | awk '!seen[$0]++'
  exit 0
fi
if [ "$VERB" = "sessions" ]; then
  [ $# -ge 2 ] || usage
  NAME="$2"; shift 2
  FILTER_AGENT=""; SESSIONS_FOLDER=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --folder) [ $# -ge 2 ] && [ -z "$SESSIONS_FOLDER" ] || usage; SESSIONS_FOLDER="$2"; shift 2;;
      --*) usage;;
      *) [ -z "$FILTER_AGENT" ] || usage; FILTER_AGENT="$1"; shift;;
    esac
  done
  case "$NAME" in claude|codex|copilot|antigravity) ;; *) echo "forge.sh: sessions needs <me> to be claude, codex, copilot or antigravity" >&2; exit 2;; esac
  if [ -n "$FILTER_AGENT" ]; then
    case "$FILTER_AGENT" in claude|codex|copilot|antigravity) ;; *) echo "forge.sh: agent must be one of: claude, codex, copilot, antigravity" >&2; exit 2;; esac
  fi
  set_sender_identity "$NAME"
  if [ -n "$SESSIONS_FOLDER" ]; then
    resolve_existing_folder "$SESSIONS_FOLDER"
    SESSIONS_CWD="$RESOLVED_FOLDER"
  else
    SESSIONS_CWD="$PWD"
    if command -v cygpath >/dev/null 2>&1; then SESSIONS_CWD="$(cygpath -w "$SESSIONS_CWD")"
    elif [ -n "${WSL_DISTRO_NAME:-}" ] && command -v wslpath >/dev/null 2>&1; then SESSIONS_CWD="$(wslpath -w "$SESSIONS_CWD" 2>/dev/null || printf '%s' "$SESSIONS_CWD")"; fi
  fi
  resolve_endpoint
  [ -f "$EP" ] || { echo "forge.sh: not reachable: open Forge with control_server and agent_bus enabled" >&2; exit 1; }
  URL="$(grep '"url"' "$EP" | cut -d'"' -f4)"
  TOKEN="$(grep '"token"' "$EP" | cut -d'"' -f4)"
  SESS_ARGS=(-sS --fail-with-body -G -H "Authorization: Bearer $TOKEN" --data-urlencode "folder=$SESSIONS_CWD" --data-urlencode "kind=$SENDER_KIND" --data-urlencode "sessionId=$SENDER_ID")
  [ -z "$FILTER_AGENT" ] || SESS_ARGS+=(--data-urlencode "agent=$FILTER_AGENT")
  if ! SESS_BODY="$(curl "${SESS_ARGS[@]}" "$URL/agent/sessions")"; then
    [ -z "${SESS_BODY:-}" ] || printf '%s\n' "$SESS_BODY" >&2
    echo "forge.sh: sessions listing failed" >&2
    exit 1
  fi
  printf '%s' "$SESS_BODY" | node -e '
const fs = require("fs");
const folder = process.argv[1];
const me = process.argv[2];
const data = JSON.parse(fs.readFileSync(0, "utf8"));
const errors = Array.isArray(data.errors) ? data.errors : [];
for (const err of errors) process.stderr.write("forge.sh: " + err + "\n");
const rows = Array.isArray(data.sessions) ? data.sessions : [];
if (rows.length === 0) {
  console.log(`No sessions found for ${folder}. For another project: forge.sh sessions ${me} --folder <path>`);
  process.exit(0);
}
const now = Date.now();
const fmtAge = (ms) => {
  if (!ms || ms <= 0) return "-";
  const sec = Math.max(0, Math.floor((now - ms) / 1000));
  if (sec < 60) return sec + "s";
  if (sec < 3600) return Math.floor(sec / 60) + "m";
  if (sec < 86400) return Math.floor(sec / 3600) + "h";
  return Math.floor(sec / 86400) + "d";
};
for (const r of rows) {
  const you = r.isCaller ? " (you)" : "";
  console.log(`${r.agent}:${r.sessionId}  ${r.state}  ${r.store}  ${fmtAge(r.lastActivityMs)}  ${r.title}${you}`);
}
' "$SESSIONS_CWD" "$NAME"
  exit 0
fi
if [ "$VERB" = "notify" ]; then
  [ $# -ge 2 ] && [ $# -le 3 ] || usage
  NAME="$2"; SRC="${3:--}"
  case "$NAME" in ""|*[!A-Za-z0-9._-]*) echo "forge.sh: a name is letters, digits, . _ - only" >&2; exit 2;; esac
  set_optional_sender_identity "$NAME"
  TMP="$(mktemp)"; EX_ERR=""; trap 'rm -f "$TMP"; [ -n "$EX_ERR" ] && [ "$EX_ERR" != "/dev/null" ] && rm -f "$EX_ERR"' EXIT
  if [ "$SRC" = "-" ]; then cat > "$TMP"; else cp "$SRC" "$TMP" || exit 2; fi
  resolve_endpoint
  [ -f "$EP" ] || { echo "forge.sh: not reachable: open Forge with control_server and agent_bus enabled" >&2; exit 1; }
  URL="$(grep '"url"' "$EP" | cut -d'"' -f4)"
  TOKEN="$(grep '"token"' "$EP" | cut -d'"' -f4)"
  curl -sS --fail-with-body -X POST -H "Authorization: Bearer $TOKEN" \
    -H "Content-Type: text/plain; charset=utf-8" --data-binary "@$TMP" \
    "$URL/agent/notify?from=$NAME$SENDER_QUERY" \
    || { echo; echo "forge.sh: Forge's endpoint did not accept it (see above)." >&2; exit 1; }
  echo; exit 0
fi
if [ "$VERB" = "remote-notify" ] || [ "$VERB" = "remote-ask" ]; then
  [ $# -ge 3 ] && [ $# -le 4 ] || usage
  NAME="$2"; EXCHANGE_ID="$3"; SRC="${4:--}"
  case "$NAME" in claude|codex|copilot) ;; *) echo "forge.sh: expected claude, codex or copilot" >&2; exit 2;; esac
  set_sender_identity "$NAME"
  case "$EXCHANGE_ID" in ""|*[!a-f0-9-]*) echo "forge.sh: invalid exchange id" >&2; exit 2;; esac
  TMP="$(mktemp)"; EX_ERR=""; trap 'rm -f "$TMP"; [ -n "$EX_ERR" ] && [ "$EX_ERR" != "/dev/null" ] && rm -f "$EX_ERR"' EXIT
  if [ "$SRC" = "-" ]; then cat > "$TMP"; else cp "$SRC" "$TMP" || exit 2; fi
  resolve_endpoint
  [ -f "$EP" ] || { echo "forge.sh: Forge is not reachable" >&2; exit 1; }
  URL="$(grep '"url"' "$EP" | cut -d'"' -f4)"
  TOKEN="$(grep '"token"' "$EP" | cut -d'"' -f4)"
  if [ "$VERB" = "remote-ask" ]; then ROUTE=remote-ask; else ROUTE=remote-notify; fi
  RESULT="$(curl -sS --fail-with-body -X POST -H "Authorization: Bearer $TOKEN" \
    -H "Content-Type: text/plain; charset=utf-8" --data-binary "@$TMP" \
    "$URL/agent/$ROUTE?from=$NAME&exchange_id=$EXCHANGE_ID$SENDER_QUERY")" \
    || { echo "forge.sh: remote delivery was not confirmed; do not retry blindly" >&2; exit 1; }
  if [ "$VERB" = "remote-notify" ]; then printf '%s\n' "$RESULT"; exit 0; fi
  QUESTION_ID="$RESULT"
  case "$QUESTION_ID" in ""|*[!a-f0-9-]*) echo "forge.sh: invalid question id from Forge" >&2; exit 1;; esac
  ATTEMPT=0
  while [ "$ATTEMPT" -lt 1200 ]; do
    if [ -f "$ROOT/remote-answers/$QUESTION_ID.md" ]; then
      cat "$ROOT/remote-answers/$QUESTION_ID.md"
      exit 0
    fi
    sleep 1
    ATTEMPT=$((ATTEMPT + 1))
  done
  echo "forge.sh: no Telegram answer within 20 minutes (question $QUESTION_ID)" >&2
  exit 124
fi
if [ "$VERB" = "status" ] || [ "$VERB" = "view" ]; then
  NAME="${2:-}"; COUNT=""; READ_CONVERSATION_ID=""
  [ $# -ge 2 ] || usage
  shift 2
  while [ $# -gt 0 ]; do
    case "$1" in
      --to) [ $# -ge 2 ] && [ -z "$READ_CONVERSATION_ID" ] || usage; READ_CONVERSATION_ID="$2"; shift 2;;
      --*) usage;;
      *) [ "$VERB" = "view" ] && [ -z "$COUNT" ] || usage; COUNT="$1"; shift;;
    esac
  done
  # Only `view` takes a count, and it takes it once, wherever `--to` sits.
  [ "$VERB" != "status" ] || [ -z "$COUNT" ] || usage
  case "$NAME" in ""|*[!A-Za-z0-9._-]*) echo "forge.sh: a name is letters, digits, . _ - only" >&2; exit 2;; esac
  [ -z "$READ_CONVERSATION_ID" ] || resolve_chat_address READ_CONVERSATION_ID "$READ_CONVERSATION_ID"
  case "$READ_CONVERSATION_ID" in ""|*[!A-Za-z0-9._-]*) [ -z "$READ_CONVERSATION_ID" ] || { echo "forge.sh: bad conversation id '$READ_CONVERSATION_ID'" >&2; exit 2; };; esac
  set_optional_sender_identity "$NAME"
  QUERY="from=$NAME"
  [ -n "$SENDER_KIND" ] && QUERY="$QUERY&kind=$SENDER_KIND&sessionId=$SENDER_ID"
  [ -z "$READ_CONVERSATION_ID" ] || QUERY="$QUERY&conversation_id=$(urlencode "$READ_CONVERSATION_ID")"
  if [ -n "$COUNT" ]; then
    case "$COUNT" in *[!0-9]*) echo "forge.sh: n is a number (1-10)" >&2; exit 2;; esac
    QUERY="$QUERY&count=$COUNT"
  fi
  resolve_endpoint
  [ -f "$EP" ] || { echo "forge.sh: not reachable: open Forge with control_server and agent_bus enabled" >&2; exit 1; }
  URL="$(grep '"url"' "$EP" | cut -d'"' -f4)"
  TOKEN="$(grep '"token"' "$EP" | cut -d'"' -f4)"
  if ! READING="$(curl -sS --fail-with-body -X GET -H "Authorization: Bearer $TOKEN" "$URL/agent/$VERB?$QUERY")"; then
    # The body of a refused read is the reason, and capturing it moved it off the
    # terminal: print it, or the line after it blames itself ("see above").
    [ -z "${READING:-}" ] || printf '%s\n' "$READING" >&2
    echo "forge.sh: Forge's endpoint did not accept it (see above)." >&2
    exit 1
  fi
  printf '%s\n' "$READING" | report_waiting_verdicts "$NAME"
  exit 0
fi
if [ "$VERB" = "read-verdict" ] || [ "$VERB" = "ack-verdict" ] || [ "$VERB" = "exchange" ]; then
  [ $# -eq 3 ] || usage
  NAME="$2"; EXCHANGE_ID="$3"
  case "$NAME" in ""|*[!A-Za-z0-9._-]*) echo "forge.sh: invalid sender" >&2; exit 2;; esac
  case "$EXCHANGE_ID" in ""|*[!A-Za-z0-9_-]*) echo "forge.sh: invalid exchange id" >&2; exit 2;; esac
  set_sender_identity "$NAME"
  resolve_endpoint
  [ -f "$EP" ] || { echo "forge.sh: not reachable: open Forge with control_server and agent_bus enabled" >&2; exit 1; }
  URL="$(grep '"url"' "$EP" | cut -d'"' -f4)"
  TOKEN="$(grep '"token"' "$EP" | cut -d'"' -f4)"
  IDENTITY_ARGS=()
  if [ -n "$SENDER_KIND" ]; then
    IDENTITY_ARGS+=(--data-urlencode "kind=$SENDER_KIND" --data-urlencode "sessionId=$SENDER_ID")
  fi
  if [ "$VERB" = "exchange" ]; then
    if ! EXCHANGE_STATE="$(curl -sS --fail-with-body -G -H "Authorization: Bearer $TOKEN" \
      --data-urlencode "from=$NAME" --data-urlencode "id=$EXCHANGE_ID" \
      "${IDENTITY_ARGS[@]}" "$URL/agent/exchange")"; then
      [ -z "${EXCHANGE_STATE:-}" ] || printf '%s\n' "$EXCHANGE_STATE" >&2
      echo "forge.sh: exchange read failed" >&2
      exit 1
    fi
    printf '%s\n' "$EXCHANGE_STATE"
  elif [ "$VERB" = "read-verdict" ]; then
    if ! VERDICT="$(curl -sS --fail-with-body -G -H "Authorization: Bearer $TOKEN" \
      --data-urlencode "from=$NAME" --data-urlencode "id=$EXCHANGE_ID" \
      "${IDENTITY_ARGS[@]}" \
      "$URL/agent/read-verdict")"; then
      [ -z "${VERDICT:-}" ] || printf '%s\n' "$VERDICT" >&2
      echo "forge.sh: verdict read failed" >&2
      exit 1
    fi
    printf '%s\n' "$VERDICT" | report_waiting_verdicts "$NAME"
  else
    if ! ACKED="$(curl -sS --fail-with-body -X POST -H "Authorization: Bearer $TOKEN" \
      --data-urlencode "from=$NAME" --data-urlencode "id=$EXCHANGE_ID" \
      "${IDENTITY_ARGS[@]}" \
      "$URL/agent/ack-verdict")"; then
      [ -z "${ACKED:-}" ] || printf '%s\n' "$ACKED" >&2
      echo "forge.sh: verdict acknowledgment failed" >&2
      exit 1
    fi
    printf '%s\n' "$ACKED" | report_waiting_verdict_field "$NAME"
    echo
  fi
  exit 0
fi
if [ "$VERB" = "wait" ]; then
  # Block until the sender's chat is idle with nothing of theirs queued, then
  # print the final status and the latest answer so a supervising agent wakes
  # with the result. Polls /agent/status silently (no per-poll output); Ctrl-C
  # stops it. Exit 124 on timeout (last status to stderr), 1 on endpoint/auth
  # failure, 2 on bad arguments.
  NAME="${2:-}"; MINUTES=""; WAIT_CONVERSATION_ID=""
  [ $# -ge 2 ] || usage
  shift 2
  while [ $# -gt 0 ]; do
    case "$1" in
      --to) [ $# -ge 2 ] && [ -z "$WAIT_CONVERSATION_ID" ] || usage; WAIT_CONVERSATION_ID="$2"; shift 2;;
      --*) usage;;
      *) [ -z "$MINUTES" ] || usage; MINUTES="$1"; shift;;
    esac
  done
  case "$NAME" in ""|*[!A-Za-z0-9._-]*) echo "forge.sh: a name is letters, digits, . _ - only" >&2; exit 2;; esac
  [ -z "$WAIT_CONVERSATION_ID" ] || resolve_chat_address WAIT_CONVERSATION_ID "$WAIT_CONVERSATION_ID"
  case "$WAIT_CONVERSATION_ID" in ""|*[!A-Za-z0-9._-]*) [ -z "$WAIT_CONVERSATION_ID" ] || { echo "forge.sh: bad conversation id '$WAIT_CONVERSATION_ID'" >&2; exit 2; };; esac
  if [ -n "$MINUTES" ]; then
    case "$MINUTES" in *[!0-9]*) echo "forge.sh: minutes is a positive whole number" >&2; exit 2;; esac
    [ "$MINUTES" -ge 1 ] || { echo "forge.sh: minutes is a positive whole number" >&2; exit 2; }
  fi
  # The sender identity first, because the window to poll is chosen by the
  # session link: reading endpoint.json before this would have polled whichever
  # window happened to be focused, not the one holding this session's chat.
  set_optional_sender_identity "$NAME"
  resolve_endpoint
  [ -f "$EP" ] || { echo "forge.sh: not reachable: open Forge with control_server and agent_bus enabled" >&2; exit 1; }
  URL="$(grep '"url"' "$EP" | cut -d'"' -f4)"
  TOKEN="$(grep '"token"' "$EP" | cut -d'"' -f4)"
  IDENTITY_ARGS=()
  if [ -n "$SENDER_KIND" ]; then
    IDENTITY_ARGS+=(--data-urlencode "kind=$SENDER_KIND" --data-urlencode "sessionId=$SENDER_ID")
  fi
  # --to names the chat to wait on, the same conversation_id the status and view
  # routes already take, so a session driving two Forge chats can wait on the one
  # it needs instead of the most recent one.
  TARGET_ARGS=()
  [ -z "$WAIT_CONVERSATION_ID" ] || TARGET_ARGS+=(--data-urlencode "conversation_id=$WAIT_CONVERSATION_ID")
  # ~55 s between polls: cheap for Forge, and a turn that ends between polls is
  # picked up on the next one. The test-only overrides keep route integration
  # tests deterministic without waiting for the production interval.
  POLL=55
  if [ -n "${FORGE_WAIT_POLL_MS:-}" ]; then
    case "$FORGE_WAIT_POLL_MS" in *[!0-9]*) echo "forge.sh: FORGE_WAIT_POLL_MS is a positive whole number of milliseconds" >&2; exit 2;; esac
    POLL_MS=$((10#$FORGE_WAIT_POLL_MS))
    [ "$POLL_MS" -ge 1 ] || { echo "forge.sh: FORGE_WAIT_POLL_MS is a positive whole number of milliseconds" >&2; exit 2; }
    POLL="$(printf '%d.%03d' "$((POLL_MS / 1000))" "$((POLL_MS % 1000))")"
  fi
  # Bounded: minutes up to 100000 keeps the deadline within 64-bit range.
  if [ "${MINUTES:-60}" -gt 100000 ]; then
    echo "forge.sh: minutes is 1-100000" >&2
    exit 2
  fi
  TIMEOUT_SECONDS=$((${MINUTES:-60} * 60))
  # Test-only: keep timeout coverage fast without replacing or evaluating a
  # command from the environment.
  if [ -n "${FORGE_WAIT_TIMEOUT_SECONDS:-}" ]; then
    case "$FORGE_WAIT_TIMEOUT_SECONDS" in *[!0-9]*) echo "forge.sh: FORGE_WAIT_TIMEOUT_SECONDS is a positive whole number of seconds" >&2; exit 2;; esac
    [ "$FORGE_WAIT_TIMEOUT_SECONDS" -ge 1 ] || { echo "forge.sh: FORGE_WAIT_TIMEOUT_SECONDS is a positive whole number of seconds" >&2; exit 2; }
    TIMEOUT_SECONDS="$FORGE_WAIT_TIMEOUT_SECONDS"
  fi
  START="$(date +%s)"
  LIMIT=$((START + TIMEOUT_SECONDS))
  LAST=""
  while :; do
    if LAST="$(curl -sS --fail-with-body -G -H "Authorization: Bearer $TOKEN" --data-urlencode "from=$NAME" "${IDENTITY_ARGS[@]}" "${TARGET_ARGS[@]}" "$URL/agent/status")"; then
      STATE="$(printf '%s\n' "$LAST" | sed -n 's/^State: //p' | head -n 1)"
      QUEUED="$(printf '%s\n' "$LAST" | sed -n 's/^Queued from you: //p' | head -n 1)"
      case "$STATE" in
        idle*)
          if [ "$QUEUED" = "0" ]; then
            printf '%s\n' "$LAST" | report_waiting_verdicts "$NAME"
            if ! WAIT_VIEW="$(curl -sS --fail-with-body -G -H "Authorization: Bearer $TOKEN" --data-urlencode "from=$NAME" --data-urlencode "count=1" "${IDENTITY_ARGS[@]}" "${TARGET_ARGS[@]}" "$URL/agent/view")"; then
              [ -z "${WAIT_VIEW:-}" ] || printf '%s\n' "$WAIT_VIEW" >&2
              echo "forge.sh: Forge's endpoint did not accept it (see above)." >&2
              exit 1
            fi
            printf '%s\n' "$WAIT_VIEW" | report_waiting_verdicts "$NAME"
            exit 0
          fi;;
      esac
    else
      echo "forge.sh: Forge's endpoint did not accept it (see above)." >&2
      exit 1
    fi
    if [ "$(date +%s)" -ge "$LIMIT" ]; then
      echo "forge.sh: still not idle after ${MINUTES:-60} minute(s); last status:" >&2
      printf '%s\n' "$LAST" >&2
      exit 124
    fi
    sleep "$POLL"
  done
fi
if [ "$VERB" = "send-file" ]; then
  NAME="${2:-}"
  [ $# -ge 5 ] || usage
  case "$NAME" in ""|*[!A-Za-z0-9._-]*) echo "forge.sh: a name is letters, digits, . _ - only" >&2; exit 2;; esac
  set_sender_identity "$NAME"
  [ -n "$SENDER_KIND" ] || { echo "forge.sh: send-file requires an agent session identity" >&2; exit 2; }
  shift 2
  [ "$1" = "--to" ] || usage
  CONVERSATION_ID="${2:-}"
  FILE_PATH="${3:-}"
  resolve_chat_address CONVERSATION_ID "$CONVERSATION_ID"
  case "$CONVERSATION_ID" in ""|*[!A-Za-z0-9._-]*) echo "forge.sh: bad conversation id" >&2; exit 2;; esac
  [ -n "$FILE_PATH" ] || usage
  shift 3
  CAPTION_FILE=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --caption-file)
        [ $# -ge 2 ] && [ -z "$CAPTION_FILE" ] || usage
        CAPTION_FILE="$2"; shift 2;;
      *) usage;;
    esac
  done
  if [ -n "$CAPTION_FILE" ] && [ ! -f "$CAPTION_FILE" ]; then
    echo "forge.sh: caption file does not exist or is not a regular file" >&2
    exit 2
  fi
  resolve_endpoint
  [ -f "$EP" ] || { echo "forge.sh: not reachable: open Forge with control_server and agent_bus enabled" >&2; exit 1; }
  URL="$(grep '"url"' "$EP" | cut -d'"' -f4)"
  TOKEN="$(grep '"token"' "$EP" | cut -d'"' -f4)"
  SEND_ARGS=(
    -sS --fail-with-body -X POST
    -H "Authorization: Bearer $TOKEN"
    --data-urlencode "from=$NAME"
    --data-urlencode "sender_kind=$SENDER_KIND"
    --data-urlencode "sender_session_id=$SENDER_ID"
    --data-urlencode "conversation_id=$CONVERSATION_ID"
    --data-urlencode "path=$FILE_PATH"
  )
  if [ -n "$CAPTION_FILE" ]; then
    SEND_ARGS+=(--data-urlencode "caption@$(curl_file "$CAPTION_FILE")")
  fi
  curl "${SEND_ARGS[@]}" "$URL/agent/send-file" \
    || { echo "forge.sh: file send was not confirmed; no automatic retry was attempted." >&2; exit 1; }
  echo
  exit 0
fi
[ $# -ge 2 ] || usage
ARG=""; SRC="-"; MODEL=""; NEW_CHAT=""; WORK_FOLDER=""; CONVERSATION_ID=""; TO_RUNNING=""; ORIGIN_CONVERSATION=""; FORCE=""; COLLECT=""; TO_SESSION=""; WAIT_DIRECT=""; WAIT_MINUTES=45
if [ "$VERB" = "say" ]; then
  shift
  while [ $# -gt 0 ]; do
    case "$1" in
      --model) [ $# -ge 2 ] || usage; MODEL="$2"; shift 2;;
      # From a Forge chat's shell it is refused; use message_chat. The refusal is
      # the shell tool's deny rule (src/tools/DenyList.ts); the bus itself still
      # takes --new for agents outside Forge.
      --new) NEW_CHAT=true; shift;;
      --folder) [ $# -ge 2 ] && [ -z "$WORK_FOLDER" ] || usage; WORK_FOLDER="$2"; shift 2;;
      # Temporary (added 2026-11-16, v0.17.183): remove this --unattended line and its test
      # ("refuses the removed say --unattended flag", test/unit/AgentBus.test.ts) after
      # 2026-12-16, once old notes that still pass the flag have aged out. The --*) usage
      # line below then refuses it.
      --unattended) echo "forge.sh: --unattended was removed. A chat you start with say --new runs in Clanker mode, which still asks the owner before destructive actions, Forge guard files, skill writes, and a secret read followed by egress." >&2; exit 2;;
      --to) [ $# -ge 2 ] || usage; CONVERSATION_ID="$2"; shift 2;;
      --to-running) TO_RUNNING=true; shift;;
      --collect) COLLECT=true; shift;;
      --*) usage;;
      *) if [ -z "$ARG" ]; then ARG="$1"; elif [ "$SRC" = "-" ]; then SRC="$1"; else usage; fi; shift;;
    esac
  done
  [ -n "$ARG" ] || usage
  if [ -n "$WORK_FOLDER" ] && [ -z "$NEW_CHAT" ]; then
    echo "forge.sh: --folder requires --new" >&2
    exit 2
  fi
  if [ -n "$WORK_FOLDER" ]; then
    resolve_existing_folder "$WORK_FOLDER"
    WORK_FOLDER="$RESOLVED_FOLDER"
  fi
  set_sender_identity "$ARG"
elif [ "$VERB" = "send" ] || [ "$VERB" = "steer" ]; then
  ARG="$2"
  [ $# -ge 3 ] || usage
  TO="$3"; shift 3
  while [ $# -gt 0 ]; do
    case "$1" in
      --to) [ "$TO" = "forge" ] && [ $# -ge 2 ] || usage; CONVERSATION_ID="$2"; shift 2;;
      --to-running) [ "$VERB" = "send" ] && [ "$TO" = "forge" ] || usage; TO_RUNNING=true; shift;;
      --collect) [ "$VERB" = "send" ] || usage; COLLECT=true; shift;;
      --wait)
        [ "$VERB" = "send" ] || usage
        WAIT_DIRECT=true
        COLLECT=true
        WAIT_MINUTES=45
        if [ $# -ge 2 ]; then
          case "$2" in
            *[!0-9]*|"") ;;
            *) WAIT_MINUTES="$2"; shift;;
          esac
        fi
        shift;;
      --*) usage;;
      *) [ "$SRC" = "-" ] || usage; SRC="$1"; shift;;
    esac
  done
  case "$WAIT_MINUTES" in *[!0-9]*|"") echo "forge.sh: minutes is a positive whole number" >&2; exit 2;; esac
  [ "$WAIT_MINUTES" -ge 1 ] && [ "$WAIT_MINUTES" -le 100000 ] || { echo "forge.sh: minutes is 1-100000" >&2; exit 2; }
  case "$TO" in
    *:*)
      TO_AGENT="${TO%%:*}"
      TO_SESSION="${TO#*:}"
      case "$TO_AGENT" in claude|codex|copilot|antigravity) ;; *) echo "forge.sh: bad recipient agent '$TO_AGENT' (expected claude, codex, copilot or antigravity)" >&2; exit 2;; esac
      printf '%s' "$TO_SESSION" | grep -Eq '^[A-Za-z0-9._-]+$' || { echo "forge.sh: bad session id '$TO_SESSION'" >&2; exit 2; }
      if [ "$VERB" = "steer" ]; then
        echo "forge.sh: cannot steer $TO_AGENT:$TO_SESSION; send it as a new message instead: forge.sh send $ARG $TO_AGENT:$TO_SESSION" >&2
        exit 2
      fi
      TO="$TO_AGENT"
      set_sender_identity "$ARG"
      ;;
    *)
      case "$TO" in ""|*[!A-Za-z0-9._-]*) echo "forge.sh: bad recipient '$TO'" >&2; exit 2;; esac
      case "$TO" in claude|codex|copilot|antigravity) set_sender_identity "$ARG";; esac
      ;;
  esac
  if [ "$TO" = "forge" ]; then
    if [ -n "$WAIT_DIRECT" ]; then
      echo "forge.sh: --wait is for agent relays and direct sends; to wait for a Forge chat, use: forge.sh wait $ARG" >&2
      exit 2
    fi
    set_sender_identity "$ARG"
  fi
  if [ "$VERB" = "send" ] && [ -n "${FORGE_CONVERSATION_ID:-}" ]; then
    case "$FORGE_CONVERSATION_ID" in
      *[!A-Za-z0-9._-]*) echo "forge.sh: invalid FORGE_CONVERSATION_ID; origin_conversation was not forwarded" >&2;;
      *) ORIGIN_CONVERSATION="$FORGE_CONVERSATION_ID";;
    esac
  fi
elif [ "$VERB" = "stop" ]; then
  ARG="$2"; shift 2
  while [ $# -gt 0 ]; do
    case "$1" in
      --to) [ $# -ge 2 ] && [ -z "$CONVERSATION_ID" ] || usage; CONVERSATION_ID="$2"; shift 2;;
      *) usage;;
    esac
  done
  set_sender_identity "$ARG"
  SRC=/dev/null
elif [ "$VERB" = "reload" ]; then
  ARG="$2"; shift 2
  REOPEN_CLAUDE_SESSION=""
  REOPEN_CLAUDE_SET=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --to) [ $# -ge 2 ] && [ -z "$CONVERSATION_ID" ] || usage; CONVERSATION_ID="$2"; shift 2;;
      --force) [ -z "$FORCE" ] || usage; FORCE=true; shift;;
      --reopen-claude) [ $# -ge 2 ] && [ -z "$REOPEN_CLAUDE_SET" ] || usage; REOPEN_CLAUDE_SESSION="$2"; REOPEN_CLAUDE_SET=true; shift 2;;
      *) usage;;
    esac
  done
  [ -n "$CONVERSATION_ID" ] || usage
  if [ -n "$REOPEN_CLAUDE_SET" ]; then
    printf '%s' "$REOPEN_CLAUDE_SESSION" | grep -Eq '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' || {
      echo "forge.sh: bad Claude session id '$REOPEN_CLAUDE_SESSION'" >&2
      exit 2
    }
  fi
  set_sender_identity "$ARG"
  SRC=/dev/null
elif [ $# -ge 2 ]; then
  ARG="$2"
  [ $# -ge 3 ] && SRC="$3"
fi
# say/send/steer/stop/reload take --to on CONVERSATION_ID; reply and cancel
# never set it, so this resolves nothing for them. Before the shape checks
# below, and before resolve_endpoint, which asks holds-link about the id.
[ -z "$CONVERSATION_ID" ] || resolve_chat_address CONVERSATION_ID "$CONVERSATION_ID"
case "$VERB" in
  reply) case "$ARG" in ""|*[!A-Za-z0-9_-]*) echo "forge.sh: bad id '$ARG'" >&2; exit 2;; esac
         ROUTE=reply; QUERY="id=$ARG" ;;
  say)   case "$ARG" in ""|*[!A-Za-z0-9._-]*) echo "forge.sh: a name is letters, digits, . _ - only" >&2; exit 2;; esac
         case "$CONVERSATION_ID" in ""|*[!A-Za-z0-9._-]*) [ -z "$CONVERSATION_ID" ] || { echo "forge.sh: bad conversation id '$CONVERSATION_ID'" >&2; exit 2; };; esac
         [ -z "$CONVERSATION_ID" ] || [ -z "$TO_RUNNING" ] || usage
         [ -z "$NEW_CHAT" ] || { [ -z "$CONVERSATION_ID" ] && [ -z "$TO_RUNNING" ]; } || usage
         ROUTE=message; QUERY="from=$ARG$SENDER_QUERY"; [ -n "$MODEL" ] && QUERY="$QUERY&model=$(urlencode "$MODEL")"; [ -n "$NEW_CHAT" ] && QUERY="$QUERY&new_chat=true"; [ -n "$WORK_FOLDER" ] && QUERY="$QUERY&folder=$(urlencode "$WORK_FOLDER")"; [ -n "$CONVERSATION_ID" ] && QUERY="$QUERY&conversation_id=$(urlencode "$CONVERSATION_ID")"; [ -n "$TO_RUNNING" ] && QUERY="$QUERY&to_running=true"; [ -n "$COLLECT" ] && QUERY="$QUERY&collect=1" ;;
  send)  case "$ARG" in ""|*[!A-Za-z0-9._-]*) echo "forge.sh: a name is letters, digits, . _ - only" >&2; exit 2;; esac
         case "$CONVERSATION_ID" in ""|*[!A-Za-z0-9._-]*) [ -z "$CONVERSATION_ID" ] || { echo "forge.sh: bad conversation id '$CONVERSATION_ID'" >&2; exit 2; };; esac
         [ -z "$CONVERSATION_ID" ] || [ -z "$TO_RUNNING" ] || usage
         ROUTE=message; QUERY="from=$ARG&to=$TO$SENDER_QUERY"; [ -n "$TO_SESSION" ] && QUERY="$QUERY&to_session=$(urlencode "$TO_SESSION")"; [ -n "$CONVERSATION_ID" ] && QUERY="$QUERY&conversation_id=$(urlencode "$CONVERSATION_ID")"; [ -n "$TO_RUNNING" ] && QUERY="$QUERY&to_running=true"; [ -n "$ORIGIN_CONVERSATION" ] && [ "$TO" != "forge" ] && QUERY="$QUERY&origin_conversation=$(urlencode "$ORIGIN_CONVERSATION")"; [ -n "$COLLECT" ] && QUERY="$QUERY&collect=1" ;;
  steer) case "$ARG" in ""|*[!A-Za-z0-9._-]*) echo "forge.sh: a name is letters, digits, . _ - only" >&2; exit 2;; esac
         case "$CONVERSATION_ID" in ""|*[!A-Za-z0-9._-]*) [ -z "$CONVERSATION_ID" ] || { echo "forge.sh: bad conversation id '$CONVERSATION_ID'" >&2; exit 2; };; esac
         ROUTE=message; QUERY="from=$ARG&to=$TO$SENDER_QUERY&priority=steer"; [ -n "$CONVERSATION_ID" ] && QUERY="$QUERY&conversation_id=$(urlencode "$CONVERSATION_ID")" ;;
  stop)  case "$ARG" in ""|*[!A-Za-z0-9._-]*) echo "forge.sh: a name is letters, digits, . _ - only" >&2; exit 2;; esac
         case "$CONVERSATION_ID" in ""|*[!A-Za-z0-9._-]*) [ -z "$CONVERSATION_ID" ] || { echo "forge.sh: bad conversation id '$CONVERSATION_ID'" >&2; exit 2; };; esac
         ROUTE=stop; QUERY="from=$ARG$SENDER_QUERY"; [ -n "$CONVERSATION_ID" ] && QUERY="$QUERY&conversation_id=$(urlencode "$CONVERSATION_ID")"; SRC=/dev/null ;;
  reload) case "$ARG" in ""|*[!A-Za-z0-9._-]*) echo "forge.sh: a name is letters, digits, . _ - only" >&2; exit 2;; esac
          case "$CONVERSATION_ID" in ""|*[!A-Za-z0-9._-]*) echo "forge.sh: bad conversation id '$CONVERSATION_ID'" >&2; exit 2;; esac
          ROUTE=reload; QUERY="from=$ARG$SENDER_QUERY&conversation_id=$(urlencode "$CONVERSATION_ID")"; [ -n "$FORCE" ] && QUERY="$QUERY&force=true"; [ -n "$REOPEN_CLAUDE_SET" ] && QUERY="$QUERY&reopen_claude_session=$REOPEN_CLAUDE_SESSION"; SRC=/dev/null ;;
  cancel) case "$ARG" in ""|*[!A-Za-z0-9._-]*) echo "forge.sh: a name is letters, digits, . _ - only" >&2; exit 2;; esac
         [ $# -eq 3 ] || usage
         case "$3" in ""|*[!A-Za-z0-9_-]*) echo "forge.sh: bad id '$3' (the id say printed, or all)" >&2; exit 2;; esac
         ROUTE=cancel; QUERY="from=$ARG&id=$3"; SRC=/dev/null ;;
  *) usage ;;
esac
TMP="$(mktemp)"; EX_ERR=""; trap 'rm -f "$TMP"; [ -n "$EX_ERR" ] && [ "$EX_ERR" != "/dev/null" ] && rm -f "$EX_ERR"' EXIT
if [ "$SRC" = "-" ]; then cat > "$TMP"; else cp "$SRC" "$TMP" || exit 2; fi
if [ "$VERB" = "reload" ]; then resolve_reload_endpoint; else resolve_endpoint; fi
if [ -f "$EP" ]; then
  URL="$(grep '"url"' "$EP" | cut -d'"' -f4)"
  TOKEN="$(grep '"token"' "$EP" | cut -d'"' -f4)"
  if [ "$VERB" = "reload" ]; then
    if RESULT="$(curl -sS --fail-with-body -X POST -H "Authorization: Bearer $TOKEN" \
        -H "Content-Type: text/plain; charset=utf-8" --data-binary "@$TMP" "$URL/agent/$ROUTE?$QUERY" 2>/dev/null)"; then
      printf '%s\n' "$RESULT"
      exit 0
    fi
    if [ -n "${RESULT:-}" ]; then printf '%s\n' "$RESULT" >&2
    else echo "forge.sh: Forge's endpoint did not accept reload." >&2; fi
    exit 1
  fi
  if RESULT="$(curl -sS --fail-with-body -X POST -H "Authorization: Bearer $TOKEN" \
      -H "Content-Type: text/plain; charset=utf-8" --data-binary "@$TMP" "$URL/agent/$ROUTE?$QUERY")"; then
    if [ -n "$WAIT_DIRECT" ]; then
      EX_ERR="$(mktemp 2>/dev/null || printf '%s' '/dev/null')"
      EXCHANGE_ID="$(printf '%s' "$RESULT" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{const r=JSON.parse(s);process.stdout.write(String(r.exchangeId||""))})')"
      [ -n "$EXCHANGE_ID" ] || { printf '%s\n' "$RESULT" >&2; echo "forge.sh: no exchangeId returned; cannot wait" >&2; exit 1; }
      SELF_SCRIPT="$0"
      if command -v cygpath >/dev/null 2>&1; then
        SELF_SCRIPT="$(cygpath -m "$0" 2>/dev/null || printf '%s' "$0")"
      fi
      READ_VERDICT_CMD="bash \"$SELF_SCRIPT\" read-verdict $ARG $EXCHANGE_ID"
      echo "Sent as exchange $EXCHANGE_ID; waiting for the answer. If this command is cut off: $READ_VERDICT_CMD" >&2
      EX_POLL=5
      if [ -n "${FORGE_EXCHANGE_POLL_MS:-}" ]; then
        case "$FORGE_EXCHANGE_POLL_MS" in *[!0-9]*) echo "forge.sh: FORGE_EXCHANGE_POLL_MS is a positive whole number of milliseconds" >&2; exit 2;; esac
        EX_POLL_MS=$((10#$FORGE_EXCHANGE_POLL_MS))
        [ "$EX_POLL_MS" -ge 1 ] || { echo "forge.sh: FORGE_EXCHANGE_POLL_MS is a positive whole number of milliseconds" >&2; exit 2; }
        EX_POLL="$(printf '%d.%03d' "$((EX_POLL_MS / 1000))" "$((EX_POLL_MS % 1000))")"
      fi
      EX_TIMEOUT=$((WAIT_MINUTES * 60))
      if [ -n "${FORGE_EXCHANGE_TIMEOUT_SECONDS:-}" ]; then
        case "$FORGE_EXCHANGE_TIMEOUT_SECONDS" in *[!0-9]*) echo "forge.sh: FORGE_EXCHANGE_TIMEOUT_SECONDS is a positive whole number of seconds" >&2; exit 2;; esac
        [ "$FORGE_EXCHANGE_TIMEOUT_SECONDS" -ge 1 ] || { echo "forge.sh: FORGE_EXCHANGE_TIMEOUT_SECONDS is a positive whole number of seconds" >&2; exit 2; }
        EX_TIMEOUT="$FORGE_EXCHANGE_TIMEOUT_SECONDS"
      fi
      EX_LIMIT=$(( $(date +%s) + EX_TIMEOUT ))
      EX_FAILS=0
      IDENTITY_ARGS=()
      [ -n "$SENDER_KIND" ] && IDENTITY_ARGS+=(--data-urlencode "kind=$SENDER_KIND" --data-urlencode "sessionId=$SENDER_ID")
      while :; do
        EX_POLL_OK=0
        EX_STATE=""
        if EX_RAW="$(curl -sS --fail-with-body -G -H "Authorization: Bearer $TOKEN" \
            --data-urlencode "from=$ARG" --data-urlencode "id=$EXCHANGE_ID" \
            "${IDENTITY_ARGS[@]}" "$URL/agent/exchange" 2>"$EX_ERR")"; then
          if EX_STATE="$(printf '%s' "$EX_RAW" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{try{const r=JSON.parse(s);const st=typeof r.state==="string"?r.state:"";if(st==="running"||st==="completed"||st==="failed"){process.stdout.write(st);}else{process.exit(1);}}catch{process.exit(1);}})' 2>/dev/null)"; then
            EX_POLL_OK=1
          fi
        fi
        if [ "$EX_POLL_OK" = 1 ]; then
          if [ "$EX_STATE" = "completed" ]; then
            if VERDICT="$(curl -sS --fail-with-body -G -H "Authorization: Bearer $TOKEN" \
                --data-urlencode "from=$ARG" --data-urlencode "id=$EXCHANGE_ID" \
                "${IDENTITY_ARGS[@]}" "$URL/agent/read-verdict" 2>"$EX_ERR")"; then
              if printf '%s\n' "$VERDICT"; then
                curl -sS --fail-with-body -X POST -H "Authorization: Bearer $TOKEN" \
                  --data-urlencode "from=$ARG" --data-urlencode "id=$EXCHANGE_ID" \
                  "${IDENTITY_ARGS[@]}" "$URL/agent/ack-verdict" >/dev/null || {
                    echo "forge.sh: warning: verdict printed, but ack-verdict failed for $EXCHANGE_ID" >&2
                    exit 1
                  }
                exit 0
              fi
              echo "forge.sh: failed to print verdict; leaving it unacknowledged for: $READ_VERDICT_CMD" >&2
              exit 1
            fi
            EX_FAILS=$((EX_FAILS + 1))
            if [ "$EX_FAILS" -ge 5 ]; then
              EX_READ_ERR="$(cat "$EX_ERR" 2>/dev/null || true)"
              if [ -n "${VERDICT:-}" ]; then
                printf '%s\n' "$VERDICT" >&2
              elif [ -n "$EX_READ_ERR" ]; then
                printf '%s\n' "$EX_READ_ERR" >&2
              fi
              echo "forge.sh: verdict read failed $EX_FAILS times in a row for $EXCHANGE_ID; read later with: $READ_VERDICT_CMD" >&2
              exit 1
            fi
          elif [ "$EX_STATE" = "failed" ]; then
            EX_DETAIL="$(printf '%s' "$EX_RAW" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{try{const r=JSON.parse(s);process.stdout.write(String(r.detail||r.failureState||"failed"));}catch{process.stdout.write("failed");}})' 2>/dev/null)"
            echo "forge.sh: exchange $EXCHANGE_ID failed: ${EX_DETAIL:-failed}" >&2
            exit 1
          else
            EX_FAILS=0
          fi
        else
          EX_FAILS=$((EX_FAILS + 1))
          if [ "$EX_FAILS" -ge 5 ]; then
            EX_POLL_ERR="$(cat "$EX_ERR" 2>/dev/null || true)"
            if [ -n "$EX_POLL_ERR" ]; then
              printf '%s\n' "$EX_POLL_ERR" >&2
            fi
            echo "forge.sh: exchange $EXCHANGE_ID polling failed $EX_FAILS times in a row; read later with: $READ_VERDICT_CMD" >&2
            exit 1
          fi
          resolve_endpoint
          if [ -f "$EP" ]; then
            URL="$(grep '"url"' "$EP" | cut -d'"' -f4)"
            TOKEN="$(grep '"token"' "$EP" | cut -d'"' -f4)"
          fi
        fi
        if [ "$(date +%s)" -ge "$EX_LIMIT" ]; then
          echo "forge.sh: timed out after ${WAIT_MINUTES} minute(s) waiting for exchange $EXCHANGE_ID; read later with: $READ_VERDICT_CMD" >&2
          exit 124
        fi
        sleep "$EX_POLL"
      done
    fi
    printf '%s\n' "$RESULT" | report_waiting_verdict_field "$ARG"
    exit 0
  fi
  [ -z "${RESULT:-}" ] || printf '%s\n' "$RESULT" >&2
  echo "forge.sh: Forge's endpoint did not accept it (see above)." >&2
  WHY="Forge refused it"
else
  WHY="Forge is not reachable: open Forge with control_server and agent_bus enabled"
fi
if [ "$VERB" = "reply" ]; then
  # Forge polls this file while it waits, so the answer still lands.
  mkdir -p "$ROOT/outbox"
  cp "$TMP" "$ROOT/outbox/$ARG-reply.md.tmp" && mv "$ROOT/outbox/$ARG-reply.md.tmp" "$ROOT/outbox/$ARG-reply.md" \
    && echo "delivered via the outbox file" && exit 0
fi
echo "forge.sh: not delivered. $WHY." >&2
exit 1
