import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ALL_TOOL_PERMISSIONS, ToolRegistry } from '../../src/tools/ToolRegistry';
import { makeMaximalRegistry } from '../support/maximalToolRegistry';

/**
 * CI token budget for the native tool schema (TOOL_SCHEMA_GROWTH_PLAN.md, Step 1).
 *
 * The tool schema is a fixed cost on every request: the model re-prefills the
 * whole `tools` array on every round. This test gates that cost so that adding
 * a tool forces a decision *when it is added*, not after the catalog has grown
 * past where it is manageable.
 *
 * The budget is on **characters of `JSON.stringify(definitions)`**, not tokens:
 * CI has no tokenizer. The chars→tokens ratio is recorded next to the constant
 * (measured 2026-09-30 with llama.cpp b11243 and Qwen3.8-27B Q6_K; see the plan
 * doc). The
 * gate is on the **maximally-advertised** set — every optional block enabled —
 * because a config that turns on image_generation / jobs / agent_bus /
 * image_search advertises more tools than a bare one, and that is the case that
 * must stay under the ceiling.
 *
 * The failure message names the two sanctioned responses and the CHANGES.md
 * rule. Raising the ceiling without one of those is the thing this gate exists
 * to stop.
 */

// Reference measurement updated 2026-10-29 (tools-expansion lane F1, item 1.2):
// `edit_file` takes `replace_all` — at the top level and inside each `edits[]`
// item, because one batch often renames an identifier everywhere and fixes one
// line once. +404 chars over lane F1 item 1.1's 60,344, so the gate number is
// 60,748.
// Reference measurement updated 2026-10-29 (tools-expansion lane F1, item 1.1):
// `grep_search` now takes `output` ("content" | "files" | "count"), `context`
// (0-10), `ignore_case` and `offset`, because the audit's 1,164 shell greps
// mostly carried `-l`, `-c`, `-i` and `-A`/`-B` and this tool could answer none
// of them. +925 chars on the 89-tool catalog over the 59,419 that lane B's
// `write_file` description fix measured, so the gate number is 60,344 — still
// under the 64,625 ceiling, with 4,281 chars of headroom left for lanes F2 and
// the parts still queued.
// Reference measurement updated 2026-10-29 (skills lane F2): `load_skill` is
// registered and advertised, +455 chars on the 89-tool catalog (90 tools, the
// 300-char description plus the one-argument schema), so the gate number is
// 61,203. Skills are on unless `skills.enabled: false`; the maximal config
// below includes `load_skill` and measures the advertised cost.
// Reference measurement updated 2026-10-29 (tool-trim lane B, follow-up to B2):
// `write_file`'s top-level description no longer says that `mode "append"` adds
// to the end — the hold-back strips the `mode` property from the offer until a
// call is cut off, so a sentence beside it must not keep advertising the choice
// on every round. -52 chars on the 89-tool catalog, so the gate number is 59,419.
// Reference measurement updated 2026-10-29 (tool-trim lane A, items A3+A4):
// `read_file` takes `reads` — up to 10 `{path, start_line?, end_line?}` items
// in one call, because 901 shell commands read files in the 53 sessions since
// 0.17.80 and `sed -n` was in 639 of them, one round covering several ranges.
// +1,057 chars on the 89-tool catalog over lane B's 58,390 made 59,447; A4 then
// dropped `create_directory` from the `files` group map and the word "mkdir"
// from that group's purpose line, which is +24 chars on `load_tool_group`'s
// description, so the gate number is 59,471. The "65-tool" title is still
// exact: 89 registered tools minus the 24 browser/desktop schemas held out
// pending the owner's decision.
// Reference measurement updated 2026-10-29 (tool-trim lane B, items B2+B3):
// `append_file` and `create_directory` are gone — `write_file` carries both jobs
// (`mode: "append"`, and the parents every write makes), so the catalog is 89
// tools and 58,390 chars: 412 less than the 58,802 at B2, and 617 less than the
// 59,007 lane A measured earlier the same day. Measured with lane A's
// uncommitted A3 out of the tree, so it is what this commit checks out to;
// A4 re-measures once A3 is in.
// Reference measurement updated 2026-10-29 (tool-trim lane A, items A1+A2):
// `media` is no longer advertised by default and `render_html_to_image` joined
// the group, and `git_read` moved into `git`, so both purpose lines now carry
// their verbs — +87 then +47 chars on `load_tool_group`'s description, making
// the non-computer-use catalog 59,007. Re-measured in A4 once A3 and lane B's
// commits are in.
// Reference measurement updated 2026-10-29: the 65-tool non-computer-use
// catalog is 58,873 chars, 7 fewer than the 58,880 of earlier that day, because
// `install_llamacpp` now names the typed `/restart` instead of the stale
// `/restartBackend`. The 58,880 was 58,801 plus 79 for `message_chat`'s one
// `view` clause saying it also reads a closed chat and marks the result
// `closed`.
// (2026-10-28: 58,741 after 0.17.93's `message_chat` actions and the
// non-blocking `ask_agent` description, then 58,801 from that day's
// `message_chat` send-duplication fix and 12,000-character message cap.
// 2026-10-24: 58,149, when the eager `message_chat` schema raised the
// 57,500-char ceiling to 58,750.)
// The ≈4.62 chars/token ratio was measured 2026-09-30 with llama.cpp b11243
// and Qwen3.8-27B Q6_K (50,439 chars / 10,913 tokens).
// 2026-10-29: 62,501 after merging lane C's `export_document` (91 tools) onto
// main's `load_skill` and edit-diagnostics schemas (61,203 on 90 tools).
// 2026-10-30: 62,883, +382. `notify_on_exit` is on by default for a background
// command, so its description now states the default, the `false` opt-out and
// the case where a stopped turn sends no notice; `monitor_execution` and `wait`
// point at the automatic wake instead of at the flag. Still 1,742 under the
// 64,625 ceiling, so nothing here had to be paid for by cutting another tool.
// 2026-10-30: 62,978 after merging `find_files.include_ignored` (+95 chars)
// from fix/tool-error-fixes onto the above.
// 2026-11-04: 63,100 (+35) after naming video and music generation in the media
// tool-group description; recorded with the shipped feature in CHANGES.md.
// 2026-11-05: 63,092 (−8) after removing the Brave provider: `web_search`'s
// `provider` enum lost the `"brave"` member and its comma.
// 2026-11-05: 63,628 (+536) after clarifying tool fields and failure guidance
// for shell, message_chat, and ask_agent; still under the 64,625-char ceiling.
// 2026-11-05: 63,554 (-74) after review removed duplicate ask_agent wording and added the shell timeout default; 1,071 below the ceiling.
// 2026-11-05: 63,689 (+135) after the media group line named checking your own rendered work and headless rendering.
// 2026-11-08: 63,789 (+117) after the message_chat description named other Forge
// windows on this machine and the id-only rule for their chats; 836 below the ceiling.
// 2026-11-08: 64,604 (+815) — the maximal config now turns `permissions.chats`
// on, so the ceiling prices the two gated actions and their `model`/`window`
// fields as well as the ungated catalog. A window that enables them sits 21
// chars under the ceiling; one that does not is what the older number measured.
// 2026-11-10: 65,243 (-31) after making remember's description optional and removing its cap.
// 2026-11-10: 65,278 after restoring full message_chat routing guidance.
// 2026-11-10: 65,567 with both merged.
// 2026-11-10: 67,121 after naming lazy-group members so tools can be found by name.
// 2026-11-10: 67,593 after documenting consistent cwd and file path resolution for Git tools.
// 2026-11-10: 67,814 (+221) after the shell description says when and how to elevate on Windows.
// 2026-11-11: 67,825 (+11) after clarifying which code actions can be applied.
// 2026-11-11: unchanged after browser_scroll gained into_view; browser schemas are excluded below.
// 2026-11-11: 67,929 (+104) after clarifying shell cwd, notebook formats and video sampling.
// 2026-11-11: 67,962 (+33, merged) after adding branch context to git_read status and describing the editing-only code_intel group.
// 2026-11-11: 67,978 (+16, merged) after saying attended Clanker approves manage_jobs delete.
// 2026-11-11: 68,000 (+22, merged) after message_chat list described all chats and list_executions marked this chat's runs.
// 2026-11-11: 67,984 (-16, merged) after diagnostics editor scope and shared editor context.
// 2026-11-11: 66,897 (-1,087) after removing install_llamacpp (the llamacpp_update job covers it).
// 2026-11-11: 67,049 (+152) after manage_jobs names the fields create requires (Group F).
// 2026-11-11: 67,102 (+53) after manage_jobs says the job definition goes in definition.
// 2026-11-11: 67,283 (+181) after shell says Git Bash turns a lone /switch into a path (lab pass 2 group D).
// 2026-11-11: 67,429 (+146) after show_diff says its result carries no diff text.
// 2026-11-11: 67,739 (+83) after shell names the "shell" parameter in its Windows bash guidance.
// 2026-11-13: 67,985 (+246) after git_read blame gained start_line/end_line and refuses an
// oversized answer instead of returning it middle-truncated (lab BUG-06). Headroom is now 15 chars.
// 2026-11-13: runtime CLI targets and ask_agent.target_id add 986 chars
// (~214 estimated tokens) for per-task selection without editing config.
// 2026-11-13: 69,210 (+239) after two approval-cost clauses: message_chat says a chat that
// ingested untrusted content is asked to approve an outgoing send, and read_file says a secret
// path asks the owner first (tool-reliability Phase 1.5, lab BUG-14/BUG-15). The message_chat
// clause first claimed a clipboard read counted as untrusted content; `read_clipboard` does not
// declare `untrustedResult`, so dispatch cannot mark it — the claim was cut (Codex review).
// Headroom 790.
// 2026-11-13: 69,673 (+463) for the Phase 2 reporting text: read_clipboard says its text
// arrives marked untrusted, and format_file says it runs the project's own formatter and
// counts the lines it changed (tool-reliability B1, B6). Ceiling raised 70,000 → 70,600 with
// the owner's CHANGES.md note, because honest reporting is the point of the release.
// Reference measurement updated 2026-11-13: `replace_selection` and `insert_code`
// are retired (19 and 13 calls in the whole session archive, every one a harness
// probe, against 10,969 uses of `edit_file`), so the maximal catalog is 89 tools
// and the non-computer-use set is 65 — 68,575 chars, 1,098 less than the 69,673
// of 0.17.171. The retired names answer with a pointer to `edit_file`.
// 2026-11-14: 67,906 (−669) from the streamline pass (Phase 6): read_file, shell,
// grep_search, ask_user, render_html_to_image and message_chat re-worded to drop
// restatement and ceremony — every rule kept, including the /switch trap and the
// numbered-read prefix warning. Headroom is now 2,694.
// 2026-11-14: 67,974 (+68) restoring three facts the re-word pass had cut: "Optional"
// on read_file's line ranges (a parameter that reads as required invites a guessed
// end_line — the first shipped tip), "When omitted," on shell's cwd (which read as an
// instruction to omit it), and that shader_check opens no page and uses no network or
// GPU (an operational fact, not filler). Headroom is now 2,626.
// 2026-11-16: 68,011 (−3, re-measured, no schema change here). The recorded 68,014 had
// gone stale: an earlier commit shortened a description by 3 chars without re-measuring,
// so this gate was the thing that found it. Measured again after the dead-code sweep
// (the test-only exec formatter, MAX_TOOL_RESULT_READ_CHARS, the message_chat advertise
// gate and the stale-literal pass): none of them touches advertised schema text.
// 2026-11-16: 68,005 (-6) after manage_jobs said the `job` argument must be the exact id
// for a change: the Undo copy names the file that argument gives, so a name or partial
// match copied a path that does not exist. `get` and Telegram `/job` stay fuzzy.
// 2026-11-16: 68,017 (+12) after monitor_execution named its own ceiling in prose: the
// bound sat only in the schema's `maximum`, so an agent that guessed a longer wait was
// refused and lost a round.
// 2026-11-18: 68,029 (+12) after read_tool_result said "use exactly one mode" and moved
// the 1-to-10 `max_matches` range into that argument's own description. The lab's clean
// arm (T1) reproduced the model guessing a bigger limit and passing several modes at once.
// 2026-11-18: 68,029 (unchanged) made host-independent. The maximal config now pins
// `permissions.exec.shell` to bash: with no configured shell, `shellTool` asks
// whether Git for Windows is installed and falls back to pwsh, and the pwsh-shaped
// shell description is 518 chars shorter — so the ubuntu and macOS runners measured
// 67,511 for the same tree. Naming the shell makes bash-on-Windows the measured case
// everywhere, which is the worst case this gate says it prices.
// 2026-11-20: 68,161 (+132) after monitor_execution named the argument each returned value
// goes back as. "Reuse the returned cursors and suggested_next_wait_ms" was being read as
// "send suggested_next_wait_ms back as an argument", and the week's scan counted 6 refusals
// of exactly that unknown key (docs/plans/SESSION_SCAN_CAUSE_FIXES_PLAN.md Phase 2).
// 2026-11-21: 68,453 (+289) after frames state exact page time and what is not controlled.
// 2026-11-23: 68,457 (+4) after `load_tool_group`'s description stopped promising the
// next tools array (true only in normal mode) and said the result explains how to call
// its tools, which is true in both modes (tool_groups.schemas_in_result, Lane A).
// 2026-11-25: 68,531 (+96) after send_file said which roots a path may come from: the
// scan refused a sanctioned sibling project seven times because the schema named only
// the workspace and the screenshot directory.
// 2026-11-25: 68,661 (+130) after web_fetch said where a URL comes from: a session
// assembled five documentation paths itself and all five came back 404, one round each.
// 2026-11-25: 68,745 (+84) after view_image said there is no size or scale argument:
// the model sent `max_size: 960` to a tool that takes path and pages only.
// 2026-11-25: 68,959 (+214) after edit_file and apply_line_edits said their array
// argument is read as the array even when it arrives as text: the escape slips are
// repaired (src/tools/jsonArgumentRepair.ts), so the schema names what happens.
// 2026-11-25: 69,057 (+98) after monitor_execution and stop_execution said a unique
// prefix of a retained id resolves: a session sent the `exec-92bfe375` it had written in
// its own notes instead of the full id the shell had returned.
// 2026-11-25: 68,969 (-130) after dropping the web_fetch `url` description sentence: the
// advice was already this tool's tips row, which lands in the description anyway.
// 2026-11-25: 69,189 (+220) from the two description fixes out of the Hy4 session: manage_jobs
// now states the `report` default a watch job silently obeys, and notify_user says when it
// reaches nobody but this window (session 22f64367).
// 2026-11-27: 69,172 (-17) after `shell` dropped `maximum: 600000` from its `timeout_ms`:
// an over-limit value runs in the background now, so the schema no longer bounds it.
// 2026-11-28: 68,475 (-697) after edit_file took file_path/old_string/new_string (daa3880e):
// the `edits[]` batch schema and the model-habit sentences in its description went.
// 2026-11-28: 66,812 (-1,663) after read_file took file_path/offset/limit: the `reads`
// batch schema (four properties and their item object), the `numbered` property and the
// description's batch and habit sentences are gone. The output is line-numbered always,
// so nothing about the numbering is advertised any more.
// 2026-11-28: 66,453 (-359) after write_file took file_path and delete_file lost its `paths`
// batch (this commit): the `paths` property and its 1-50 bounds are gone, and both
// descriptions lost the one-form sentences the old two shapes needed.
// 2026-11-28: 66,496 (+43) after shell took `timeout` and `run_in_background`. Nothing
// was cut: the new names are longer than the ones they replace, and the extra 43 chars
// are all name text — the `run_in_background` property key, its mention in the timeout
// hint, the two `run_in_background: true` phrases in `notify_on_exit`'s description and
// the two `execution_id` descriptions that say where the id comes from. 4,104 chars of
// headroom left under the 70,600 ceiling.
// 2026-11-28: 66,529 (+33) after update_plan took Codex's shape: `plan: [{step, status}]`
// with `pending`/`in_progress`/`completed`, plus the optional `explanation` property. The
// `items` list and its `text` field cost the same in characters as `plan` and `step`; the
// longer status enum and the new property are the whole of the 33, and the old status
// description that explained the `in_progress`/`completed` aliases went with them. 4,071
// chars of headroom left under the 70,600 ceiling.
// 2026-11-28: 65,795 (-734) after ask_user took one shape: `questions: [{question, options:
// [{label}]}]`. The top-level `prompt`, `placeholder` and `options` properties and the
// `anyOf` that let an option be a bare string are gone, and the question's `options` is now
// optional, so the union and three property blocks left. The `exclusive` property gained the
// one description it never had. 4,805 chars of headroom left under the 70,600 ceiling.
// 2026-11-28: 65,880 (+85) after `list_directory`, `find_files` and `grep_search` joined
// the `files` group, `message_chat` and `set_checkin` joined `agents`, and
// `monitor_execution` joined `background` (STANDARD_TOOL_SHAPES_PLAN.md phase 1 task 7).
// This gate prices the MAXIMALLY-advertised catalog, where a tool moving between groups
// changes nothing but `load_tool_group`'s description: the nine member names that joined
// the group lines, less the purpose-line words the same change trimmed to keep the
// discovery text under its 530-token gate. The default offer did shrink — 27 tools to 21
// for a fresh config, which `DefaultToolSchemas.test.ts` pins — and that saving is what a
// real request pays; the wire number is read from `request_prefix.tools_chars` on the next
// session log (plan phase 2).
// 2026-11-28: 66,067 (+187) after edit_file refused a non-unique old_string and read_file's
// pages said which files it takes. The edit_file description lost the "FIRST occurrence"
// promise and gained the refusal and its two ways out; `replace_all` lost the sentence about
// the count it still names; `pages` gained the three extensions, the DOCX refusal, and what
// offset and limit mean once a page range is in play. 4,533 chars of headroom left under the
// 70,600 ceiling.
// 2026-11-28: 66,327 (+260) after manage_jobs after, ask_user exclusive described.
// The `after` enum gained one sentence per value (what each does to the machine
// after a scheduled wake), and the ask_user option `exclusive` gained the
// sentence that ties it to multiSelect and says when it is ignored.
// 2026-11-28: 66,853 (+526) after five more quiz misreads. shell
// `notify_on_exit` now names the two refused calls outright, web_fetch
// `https_only` says the model never sets it, update_plan's `status` says the
// one-in_progress rule is this chat only, `notify_user` says what has to be true
// for the ping to leave the machine, and the `files` group line carries the
// grep_search and find_files argument shapes.
// 2026-11-28: 67,544 (+691) after seven more quiz findings. read_tool_result
// now states one tool_call_id rule (exact id, unique 8+ prefix, or a tool name),
// message_chat names the set an omitted `to` counts, manage_jobs scopes `job` to
// the actions that need an id and says what actually mutes a job, shell
// `notify_on_exit` adds the stop-before-you-finish carve-out, and web_fetch
// `find` says its search covers the whole fetched body.
// 2026-11-28: 67,669 (+125) after five more quiz misreads of 0.17.233.
// read_file's `limit` now says count, not end line, and gives the 40-60
// example; ask_user states plainly that it waits with no timeout and what to
// do instead in an unattended chat; set_checkin is scoped to a multi-step task
// that uses tools; delete_file's `to_trash` says false is the only delete that
// cannot be undone; and `shell` names the files group for the two tools its rg
// note points at, since a model that has not loaded `files` cannot have them.
// 2026-11-29: +124 for absolute worktree paths and truthful none-check action guidance.
// 2026-12-01: 68,725 (+932) — the tool-text cleanup lane's ten commits (describing
// every undescribed parameter, and dropping `SSRF`, `LSP`, `KEYEVENTF`, `porcelain`,
// `(B3)` and `escape slips` from advertised text), plus this run's step A, which
// moved `ask_agent`, `message_chat`, `list_agent_targets`, `notify_user` and
// `set_checkin` out of the lazy `agents` group (AGENT_HANDOFF_SIMPLIFY_PLAN.md
// decision 3). Measured on the maximal registry; the 70,600 ceiling is unchanged,
// and the default request's own cost is recorded in the run report.
// 2026-12-01: 68,593 (-132) — lane 2's three shortening commits (-171: job
// delete wording, ask_user/load_skill/web_fetch/web_search) plus this run's
// step B (+39): `list_agent_targets` is now the one list of everyone a chat can
// hand work to, so its description names the current model, the cost tag and
// the bus mark it prints (AGENT_HANDOFF_SIMPLIFY_PLAN.md B).
// 2026-12-01: 67,098 (-1,495) — step D retired `ask_local_agent` and
// `list_delegation_targets`: both left the registry (their schemas were the
// 1,461 chars this drop is most of), and with them left the `agents` group line
// in `load_tool_group`'s description. The tools answer with
// `retiredToolResult`'s text instead, which costs nothing on every round.
// 2026-12-01: 67,895 (+797) — step E: the `ask_user`-or-choose rule now rides in
// both hand-off tool descriptions, `message_chat.action` and `ask_agent`'s
// `message`/`subject` finally have descriptions of their own, and `model` sends
// the reader to `list_agent_targets` instead of config.yaml.
// 2026-12-01: 67,839 (-56) — step G merge 1: `browser_tabs` took `browser_select_tab`,
// `browser_new_tab` and `browser_close_tab`. The three schemas are excluded from this
// measurement (computer_use is excluded pending the owner's decision), so the whole
// drop is the three member names leaving `load_tool_group`'s `computer_use` line.
// 2026-12-01: 67,649 (-190) — step G merge 2: `branch` took `create_branch` and
// `switch_branch`. The merged schema is one description plus one `action` enum
// against two whole tool schemas, and the two member names that left the `git`
// line of `load_tool_group`'s description are part of the drop.
// 2026-12-01: 67,345 (-239) — step G merge 3: `execution` took `list_executions`,
// `monitor_execution` and `stop_execution` (AGENT_HANDOFF_SIMPLIFY_PLAN.md G). Same
// arithmetic as merge 2: one description and one `action` enum against three whole
// schemas, plus the three member names that left `background`'s line in
// `load_tool_group`. This merge is the one that changes the default request: the
// `background` group is eager, so three schemas became one on every round. Step C's
// `clanker` parameter (+2) is in HEAD by now, so it is inside this number.
// Updated 2026-12-02 (Phase 5): adding 'antigravity' to ask_agent's enum/description (+61 chars).
// 2026-12-02: 67,406 → 67,799. `message_chat new` now describes the optional
// worktree folder and its schema field so the model can place a chat there.
// 2026-12-03: 68,904 (+384) after adding descriptions to the six board tool arguments.
// 2026-12-03: 68,618 (-286) after making media tool descriptions engine-neutral.
// 2026-12-04: 68,751 (+133) after the shell description said a path the file tools
// refused as outside the workspace is the owner's call (report the edit, do not write it).
// 2026-12-10: 69,230 (+479) after git_read blame answered one line per source line
// ("<sha> <author> <YYYY-MM-DD> <line>: <text>") by default and took `verbose` for the
// full per-line header blocks it used to always return (TOOL_BUGS_FIX_PLAN.md F2).
// 1,370 chars of headroom left under the 70,600 ceiling.
// 2026-12-10: 69,368 (+138) after restore_file said a folder path restores every tracked
// file under it, and its `paths` description said the call takes a list of files or folders
// (TOOL_BUGS_FIX_PLAN.md F4). 1,232 chars of headroom left under the 70,600 ceiling.
// 2026-12-10: 69,452 (+84) after `steer` said a steer to an idle chat in another window is
// queued there and read when that chat next runs, instead of promising it starts a turn
// (TOOL_BUGS_FIX_PLAN.md F1). 1,148 chars of headroom left under the 70,600 ceiling.
// 2026-12-10: 69,657 (+117) after the shell description said a grep given several -e
// patterns inside a pipeline aborts with exit 134, so the model writes one pattern instead
// of hitting it (TOOL_BUGS_FIX_PLAN.md F9, measured in 908c87b4). 943 chars of headroom
// left under the 70,600 ceiling.
// 2026-12-11: 69,786 (+129) after `ask_agent` said an Antigravity chat linked from the IDE
// takes the turn in that chat, which shows it only after its window is reloaded — a turn
// the model used to be told nothing about, and one the owner cannot see until they reload.
// 814 chars of headroom left under the 70,600 ceiling.
// 2026-12-12: 69,995 (+209) after `ask_agent` said to call it directly when the user names
// only an agent, and to list targets first only for a model, effort, session or a fresh
// session. 605 chars of headroom left under the 70,600 ceiling.
// 2026-12-12: 70,056 (+61) after send_file named all six self-delivering tools, so models stop
// sending the same file twice. All +61 is send_file: the generate_music and generate_video
// delivery sentences added the same round are NOT in this count, because maximalConfig() in
// test/support/maximalToolRegistry.ts has no media block and those tools never enter the
// measured registry. 544 chars of headroom left under the 70,600 ceiling.
// 2026-12-12: 75,906 (+5,850) after the media block and `mediaTools` went into
// test/support/maximalToolRegistry.ts, so the two tools that had never been priced are now
// measured: `generate_music` 4,034 and `generate_video` 1,782 chars of definition, plus the
// two commas `JSON.stringify` puts between the new array entries. The remaining 32 are not a
// media tool at all: `load_tool_group`'s `media` group line names both tools in its member
// list (2,382 chars with them, 2,350 without), and that line grows whenever a tool joins the
// group. 594 chars of headroom left under the 76,500 ceiling.
// 2026-12-13: 77,686 (+13) after generate_music.denoise switched from minimum: 0 to
// exclusiveMinimum: 0 and ">0 to 1" wording to match the TS guard and Python adapter.
// 314 chars of headroom left under the 78,000 ceiling.
// 2026-12-14: 77,981 (+295) — the media fix (F-02/F-03) states in both tool descriptions
// what actually happens when no remote chat is bound to the conversation, and that the
// model serving the calling conversation is never unloaded. The first draft cost 337
// chars and tripped the ceiling, so the sentence was shortened rather than the ceiling
// raised.
// 2026-12-14 review pass: 77,837 (−144) — the same two descriptions now say "watching
// this turn", the one phrase the rest of the repo uses, and the no-chat sentence is
// "With no chat watching, the wake names the file on disk." The run's own notes carry the
// detail, so the schema only has to point at them.
// 2026-12-14: render_html_to_image gained `output` (F-07) and read_file's `pages`
// description said "numeric" and "never a sheet name" (F-05): +295 on its own, which
// together with the line above would have put the tree 276 over the ceiling. The review
// made each lane pay for its own growth rather than raise the ceiling, so this lane's
// share is +6 net: `output` is one short line, and the `html`, `path` and `pages`
// sentences lost the clauses their own refusals already enforce.
// 2026-12-14: 77,930 (+87) — generate_video's last sentence changed from "The model
// serving this conversation is never unloaded" to what it now does: that model IS
// unloaded when idle, and the render is awaited in the call. The old sentence was a
// promise the code no longer keeps, so it could not just be deleted.
const MEASURED_CHARS = 77_930;
// 2026-11-09: 64,954 (+64) after read_tool_result clarified that message_index
// reads tool results and tool_call_id accepts a unique prefix.
// Phase 3 STOP: the historical full 88-tool wire schema was 67,128 chars.
// Exclude computer_use (24 browser/desktop schemas) pending the owner's product
// decision; the full and gated sizes are recorded in the report.
const COMPUTER_USE_TOOLS_EXCLUDED_PENDING_DECISION = ['browser_', 'desktop_'] as const;
// Ceiling a little above the measured size, so a single small update does not
// trip it, but a batch of new tools or large description growth does. Raised
// 55,483 → 56,600 on 2026-10-13 (CHANGES.md 0.17.22): the
// two additions are opt-in image tools, advertised only when configured.
// Raised 56,600 → 57,500 for `set_checkin`, then 57,500 → 58,750 for the
// required eager `message_chat` tool (CHANGES.md 0.17.73), then by 10%,
// 58,750 → 64,625, on 2026-10-28 (owner's call, CHANGES.md Unreleased): the
// catalog sat 9 chars under the old ceiling, so every description fix had to
// be paid for by cutting another one.
// Raised to 65,000 for the optional `stage.cwd` argument (CHANGES.md Unreleased):
// nested-repository paths can name their base, and the old budget had only
// 21 chars of headroom.
// 2026-11-10: raised to 68,000 because lazy-group member names are required for
// a model to find a requested tool's group; measured schema is 67,121 chars.
// 2026-11-13: 70,600 — the tool-reliability release adds reporting text that a model has to
// read (which formatter ran, how many lines it changed, that clipboard text is untrusted).
// 2026-12-12: 76,500 — the owner raised the ceiling to price generate_music (4,034) and
// generate_video (1,782), which had never been measured: maximalConfig() carried no media
// block, so both tools sat outside the gate for their whole life. The headroom is kept at
// the same order as before (594 chars, was 544) rather than widened, so the next addition
// still has to be paid for.
// 2026-12-13: 78,000 — the music skills batch's six `generate_music` fields (the SA3 edit
// modes and the eq tone stage) measured 77,673, past the old ceiling; the raise keeps the
// headroom at the same order (327 chars) rather than widening it.
const TOOL_SCHEMA_CHAR_BUDGET = 78_000;

const ALL_PERMISSIONS = new Set(ALL_TOOL_PERMISSIONS);

function advertisedChars(registry: ToolRegistry): number {
  return JSON.stringify(
    registry
      .definitions(ALL_PERMISSIONS)
      .filter(
        (definition) =>
          !COMPUTER_USE_TOOLS_EXCLUDED_PENDING_DECISION.some((prefix) =>
            definition.function.name.startsWith(prefix),
          ),
      ),
  ).length;
}

describe('tool schema CI budget (TOOL_SCHEMA_GROWTH_PLAN.md Step 1)', () => {
  // Windows advertises the most (shell, the desktop tools), so the
  // worst case is measured as Windows whatever the CI host is.
  const realPlatform = process.platform;
  beforeEach(() =>
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true }),
  );
  afterEach(() =>
    Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true }),
  );

  it('advertises every registered tool under the maximal config', () => {
    const registry = makeMaximalRegistry();
    const names = registry
      .definitions(ALL_PERMISSIONS)
      .map((d) => d.function.name)
      .sort();
    expect(names).toHaveLength(registry.names().length);
    // 85: the 83 this gate measured before, plus `generate_music` and
    // `generate_video`, which the media block now registers.
    expect(names).toHaveLength(85);
    expect(names.filter((name) => name.startsWith('browser_'))).toHaveLength(12);
    expect(names.filter((name) => name.startsWith('desktop_'))).toHaveLength(9);
    // Spot-check the six self-suppressing tools that only appear when their
    // config block is present — these are the ones a bare config would drop.
    for (const name of [
      'generate_image',
      'image_search',
      'manage_jobs',
      'board_post',
      'board_read',
      'ask_agent',
      'list_agent_targets',
      'upscale_image',
      'set_checkin',
    ]) {
      expect(names).toContain(name);
    }
  });

  // The purpose and member names together are ~519 estimated tokens for the
  // maximal registry; the ceiling catches unintended description growth.
  // 2026-11-28: 530 → 545. The `files` line now carries the argument shapes of
  // its two search tools (a GLM quiz tried to write a grep_search call before
  // loading the group and had no names to write it with), and the line was the
  // only room left in the old ceiling, so the shapes had to raise it.
  it('keeps load_tool_group discovery under 545 estimated tokens', () => {
    const registry = makeMaximalRegistry();
    const description = registry.get('load_tool_group')?.describe?.().function.description ?? '';
    // CI has no model tokenizer. Use the measured ~4.62 chars/token ratio
    // above, rounding up so this remains a conservative character gate.
    expect(Math.ceil(description.length / 4.62)).toBeLessThanOrEqual(545);
  });

  it('keeps the 64-tool non-computer-use schema under the character budget', () => {
    const registry = makeMaximalRegistry();
    const chars = advertisedChars(registry);
    expect({
      chars,
      budget: TOOL_SCHEMA_CHAR_BUDGET,
      measured: MEASURED_CHARS,
      message:
        chars > TOOL_SCHEMA_CHAR_BUDGET
          ? `Tool schema is ${chars} chars, over the ${TOOL_SCHEMA_CHAR_BUDGET}-char budget. ` +
            `Two sanctioned responses (TOOL_SCHEMA_GROWTH_PLAN.md): ` +
            `(1) merge the new tool into a family tool with an operation enum (Step 2), or ` +
            `(2) scope it by model/conversation so it is not advertised to every model (Step 3). ` +
            `Raising TOOL_SCHEMA_CHAR_BUDGET without one of those requires a note in CHANGES.md ` +
            `stating why.`
          : '',
    }).toMatchObject({ chars, budget: TOOL_SCHEMA_CHAR_BUDGET });
    expect(chars).toBeLessThanOrEqual(TOOL_SCHEMA_CHAR_BUDGET);
    // The recorded number is checked, not just reported. A `measured` that has
    // gone stale is how a half-finished edit in a shared worktree once read as a
    // flaky test: this line makes that impossible to miss.
    expect(chars).toBe(MEASURED_CHARS);
  });

  it('fails the budget when a new tool is registered (the gate actually bites)', () => {
    const registry = makeMaximalRegistry();
    // A dummy tool large enough to push the schema over the ceiling. The real
    // point is that the check is not a no-op: it must fail when the schema
    // grows, not just pass when it does not. Sized from the headroom, so a
    // raised ceiling cannot quietly outgrow a fixed-size canary.
    const headroom = TOOL_SCHEMA_CHAR_BUDGET - advertisedChars(registry);
    registry.register({
      definition: {
        type: 'function',
        function: {
          name: '_budget_canary',
          description: 'x'.repeat(headroom + 1_000),
          parameters: { type: 'object', properties: {}, additionalProperties: false },
        },
      },
      permission: 'read',
      handler: async () => 'canary',
    });
    const chars = advertisedChars(registry);
    expect(chars).toBeGreaterThan(TOOL_SCHEMA_CHAR_BUDGET);
  });
});
