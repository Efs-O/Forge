# Coding tips — exact syntax, one line per mistake

**Reading this table.** It is injected into your system prompt, so there is nothing to open. Each line is `what was written → what happened → what to write instead`. Lines under `## FORGE_TOOLS` start with the tool's name, and Forge also shows them inside that tool's description. Do not add or edit tips unless the user asks; then load the `record-tip` skill.

**Not a second copy of the rules.** General behaviour belongs in `config/templates/builtin/execute.njk` (injected for every user); facts about this machine or repo belong in `FORGE.md` (injected here). A line that reads like advice rather than syntax is in the wrong file. **Delete a line once the code refuses the mistake** — name the gate in the commit message instead.

## SEARCH
1. `rg -l "a string" <folder>` → proves it exists somewhere, not whose file it is. read the record that names the file before attributing the hit
2. counting rows in a session log → many rows are duplicates. dedupe by row hash minus `timestamp_ms` and keep first occurrences, before counting
3. a lifetime failure rate → may describe a retired tool or an old build. date it by build and quant (`session_start.forge_version`) before quoting it
4. `rg -c`/`grep -rc` to rank files by mentions → counts matching LINES, not mentions. for mentions: `grep -o -e PATTERN | sort | uniq -c`
5. a control run that reuses the flag it contrasts (`rg -il` where the control needed `rg -l`) → both print the same number and read as agreement. check the control can differ before trusting it
6. `rg -rn PATTERN src` → `-r` eats the `n` as its replacement, so every match prints as the letter `n`. for line numbers use `rg -n`
7. `rg -F "phrase"` as the proof nothing was missed → it skips gitignored files silently. pass `--no-ignore` (`include_ignored: true`) or name the file
8. `search_sessions` returning `total_matches: 0` → not proof the archive lacks the topic. probe with a term you expect to hit and check `date_from` before reporting a gap
9. a follow-up search that drops one alternative from the `rg -l "a|b"` that listed the file → it matched the other one, so the narrow search is empty. repeat the whole pattern
10. `rg --include='*.ts'` or `grep --no-ignore` → unrecognized flag: each is the other tool's spelling. rg filters with `-g '*.ts'`; GNU grep has no ignore flag
11. an `rg` pattern ripgrep refuses: a look-around (`(?=`, `(?!`) → `look-around ... is not supported`, add `--pcre2`; `\n` → `the literal "\n" is not allowed`, drop it or pass `-U`; a NUL escape → `pattern contains "\0" but it is impossible to match`, the whole alternation prints nothing, pass `-a`
12. `grep --include` to skip a folder, or `grep -g` → `--include` filters names not dirs; `-g` is rg-only (`unknown option -- g`). exclude folders with rg `--glob '!dir/**'`
13. `gh api -H ...raw ... | grep -n x` → prints nothing, and gh dies `write /dev/stdout: The pipe is being closed`; `grep` on the saved file can still find 0 where python counts 6. save with `> f.md`, then search it with python

## RUN
1. `node -e '… /regex/ …'` under bash → quoting dies through bash → node → regex. use plain string comparisons, or a script file
2. `… | tail -3; echo "exit: $?"` → `$?` is tail's code, not the command's; a background job ending `echo "exit: $?"` says 0 whatever ran. in pwsh `$?` is True/False, never a code — use `$LASTEXITCODE`. read the line the command wrote
3. an f-string containing `\|` or `\n` inside `{…}` on Python 3.10 → SyntaxError: f-string expression part cannot include a backslash. build the escaped text into a variable first
4. a Python scan printing × or reading a child (`subprocess.run(text=True)`) → charmap codec error. first line: `sys.stdout.reconfigure(encoding="utf-8")`; give it `encoding='utf-8', errors='replace'`; `cat -A` in Git Bash prints CRLF as plain `$` — check endings with `open(..., newline='')`
5. `json.loads` on every line of a session log → one bad line kills the scan halfway. guard each line with `try/except` and keep going
6. `cd ../other && { … ; } > rel/file.txt; tail rel/file.txt` → the `cd` moves the cwd for every later command, so `tail` reads the wrong folder; a `curl > /tmp/x` whose reader names `./.forge/x` prints nothing. one absolute path for the write and the read
7. a bash double-quoted string holding backticks → bash runs them as command substitution. wrap the body in single quotes or a quoted heredoc
8. `probe && next && next` where the probe is meant to fail → the chain stops and the later commands never run. join probes with `;`
9. a 2nd gated call after one card expired → `... needs the approval that went unanswered earlier in this turn, so no new card was shown` → only the first card waits
10. a gated call batched with later gated calls → each raises its own card and waits the full `approval_timeout_minutes`. send one gated call, then the next
11. a heredoc terminator with a command after it (`MSG; echo ok`), or a delimiter typed wrong (`<<'PY"` not `<<'PY'`) → the command text lands in the file and never runs / bash: unexpected EOF while looking for matching quote. keep the delimiter exact and alone on its line
12. a field the tool does not declare (a result's field resent as input, a stray `=`, a typo'd `limit>`) → refused: unknown arguments; one refusal names them all. re-read the field list
13. `npm test 2>&1 > run.log` → vitest writes failures to stderr, so the file holds only the summary. write `> run.log 2>&1`
14. an approval-gated command inside `A && B && C` → the card can expire with the owner away and B/C never run. restore a tracked file with `git show HEAD:path > path`: no card
15. a pid taken in Git Bash (`$$`, `$!`) → an MSYS pid, so Win32 `OpenProcess` answers 87. take it from the Windows side (PowerShell `$PID`) or a Win32 tool
16. `"$Config:"` in a PowerShell double-quoted string → `ParserError: ':' was not followed by a valid variable name character`. write `${Config}:`; and `[BitConverter]::Int64(b,4)` → no such method: it is `ToInt64`
17. `node -e "import('C:/x/y.mjs')"` on Windows → `ERR_UNSUPPORTED_ESM_URL_SCHEME ... Received protocol 'c:'`. pass a file URL: `import('file:///C:/x/y.mjs')`
18. `sed -n '140,185'` → `missing command`: the range alone prints nothing. write `sed -n '140,185p'`
19. `npx prettier --check .dir/x.ts` → "All matched files use Prettier code style!" while nothing was checked: prettier skips dot-folders. copy the file out of the dot-folder first
20. `grep -P "(^|[^-])word" f` in Git Bash → "grep: -P supports only unibyte and UTF-8 locales"; adding `-E` → "conflicting matchers specified". use `rg -n` instead
21. `python -c "…split('\\\\')…"` under bash → bash eats the backslashes first → `SyntaxError: unterminated string literal`. keep backslashes out of a double-quoted `-c` body
22. a pwsh log name with a space (`> logs/run 1.log`) → a later `Select-String -Path` says the path does not exist. no spaces in log file names; a pwsh `-notmatch '\$\RECYCLE'` → `Invalid pattern … Unrecognized escape sequence \R` (.NET has no `\R`): write `\$RECYCLE`
23. `tail -5 a.log b.log` in Git Bash → `tail: option used in invalid context -- 5`: the old `-N` form takes one file only. write `tail -n 5`
24. `export PATH="$APPDATA/npm:$PATH"` in Git Bash → node resolves `C:\Program Files\Git\Users\…` → MODULE_NOT_FOUND: MSYS ate the `C:`. write the POSIX form `/c/Users/<name>/AppData/Roaming/npm`
25. `powershell -Command "… $p …"` from bash → EVERY `$var` in the body is substituted first (`$_` → `/usr/bin/bash`) → CommandNotFoundException; set `shell: "pwsh"`. paths too: `"D:\work\$f"` → `Could not find a part of the path 'D:\work\'`, write `"D:/work/$f"`

## GIT
1. `git commit -- <file> -m "msg"` → git reads `-m` and the message as pathspecs after `--`. put every flag before `--`, the files last; a new file needs `git add` first
2. `git commit -m '…the cell's body…'` → the apostrophe closes the bash quote (`pathspec 'body' did not match`). write the message to a file and `git commit -F` it
3. `git log --since/--until` after a rebase → committer dates were rewritten, so the window matches old commits. filter `%ad` (author date) instead

## EDIT
1. a multi-line string edit that drops the `+` between two literals → in `new_string` the parse error names a later line, not the missing one; in `old_string` the edit is refused: not found. copy both from the newest read
2. deleting entries from a numbered list by replacing a block → the renumbering duplicated one entry and dropped another. rewrite the section's whole tail, then read it back
3. new text inside a `String.raw` template literal containing a backtick → the template ends early and the parse error names a later line. no backticks in prose inside a template literal
4. repairing a mangled line from memory instead of rereading it → the fix re-adds what survived: `describe('x', () => { () => {`. read the line back, then fix it once
5. budgeting the net lines of a 500-line file → the tool warns "now 501 lines": an inserted documented method is doc+body+blank = 5 lines, not 4. `wc -l` after the edit
6. `SKILL.md` `description:` → the catalog carries only 240 chars (`MAX_SKILL_DESCRIPTION_CHARS`), so the trigger words must fit there; a wrapped description, or a `name` that is not the folder name, is refused
7. a one-line method `{ return x; }` written to fit a line cap → prettier expands it into three lines. keep it one line as an arrow property: `undo = (): Promise<string[]> => this.actions.undo();`
8. a maybe-undefined value passed into an optional interface field → TS2379 with `exactOptionalPropertyTypes`. declare the field `?: T | undefined`, not just `?: T`
9. `old_string` for a line inside a template literal, typed with bare backticks → refused: not found. the file has them escaped: `\``. copy the physical line from the newest read, escapes and all
10. a scripted line-range edit: `sed -i 'A,Bd'` ending on a block's closing brace → the blank line stays, neighbours sit two apart (delete through B+1); ops run in written order, not descending → one lands on a line an earlier delete moved. sort descending; assert each range's first line
11. an `old_string` that ends in a trailing comma and a `new_string` that does not → the object or array literal loses its separator and the file stops compiling. end both on the same character
12. `edit_file` `old_string` copied from a brief that quotes a JSDoc line with its leading ` * ` (` * endpoint gets it when…`), where that text sits mid-line on disk → refused: not found. anchor at the line's real start, or drop the ` * ` prefix and match the fragment alone
13. a write cut off mid-file, or an edit whose last line is a `describe(` header → vitest `PARSE_ERROR Expected } but found EOF`, naming the file's own last line. read the tail back and close the block
14. adding an import a test file already has → vitest `PARSE_ERROR Identifier x has already been declared`, a collection failure with no test run. grep the import block for the name before adding it
15. an eslint `--fix` pass that comes back clean → the code still does not compile: lint reads one tsconfig while the build reads three. run every type check after an autofix
16. a repo file written by PowerShell `Set-Content`/`Out-File`, or by Python's default text mode → CRLF endings land, and gitignored files keep what you wrote while git normalises tracked ones. write LF: `newline=''` with an explicit join, or the write tool

## TEST
1. a harness that only emits calls, or a threshold measured by a script whose pair list differs from the gate's → the number certifies neither. dispatch the calls; measure with the gate's own list
2. a flaky test → do not raise the timeout: `child.once('exit')` attached after an `await` misses the event, so that await never settles. await the promise that ends the work
3. comparing objects by serialized source order → false failures on property order. compare by value; array order is meaningful
4. `expect(x).toHaveLengthLessThanOrEqual(n)` → no such matcher, so the assertion itself throws. `expect(x.length).toBeLessThanOrEqual(n)`
5. a tool rename swept only src+test → a bench script and its JSON fixture still name the old tool. sweep scripts/ and benchmarks/ in the same pass
6. a describe-level `path.join(dir, 'x')`, dir set in beforeEach → runs at collection while dir is '': a RELATIVE path that can overwrite a real repo file. build temp paths in the test
7. `vi.spyOn(fs, 'stat')` → Cannot spy on export: Module namespace is not configurable in ESM. wrap it in a `vi.mock('fs', async (orig) => ({...await orig(), stat: wrapped}))` factory, then `await import` the module
8. `arr.sort(stringComparator)` on an array of objects → both coerce to `[object Object]`, the comparator returns 0, the order stays. write a comparator that takes the objects
9. `fc.oneOf(...)` under fast-check v4 → `oneOf is not a function`: v4 dropped the camelCase combinators. use `fc.oneof`
10. vitest fake timers with a `node:timers/promises` sleep → not patched, so it waits real time and the test times out. use an abortable sleep built on `setTimeout`
11. a `vi.fn()` stand-in for an async dependency → returns `undefined`, so `.catch()` throws `Cannot read properties of undefined (reading 'catch')`. use `vi.fn(async () => undefined)`
12. a fake loopback `http` server closed with `server.close()` alone → the test hangs to its timeout: fetch keeps the connection alive. call `server.closeAllConnections()` first
13. an expected message built from fragments joined with `cond ? 'x' : ''` and no `+` before the next fragment → the assertion compares a mangled string. join with ` +`, wrap each conditional in parentheses
14. a new method on a class tests fake with `{ … } as unknown as X` → `TypeError: x.method is not a function` in other files' tests. `grep -rn "as unknown as X" test scripts` and add it to every fake
15. a python heredoc writing a file that holds `'\n'` or `'\\blender'` escapes → Python turns them into real newlines or a backspace (vitest: `PARSE_ERROR`; a markdown cell silently loses a letter). write the escape as `chr(92)+"n"`, or use the edit tool
16. a "the stale read must not publish" test asserting a snapshot count → fails on macOS: `fs.watch` reports the fixture's own writes. make the stale result distinguishable (`[]`) and assert none is it
17. a fake that picks "the first call is the slow one" after `await super.x()` → two concurrent calls race to that check and the wrong one goes slow. read and clear the flag before the first await
18. a function with a default parameter, tested for "no value" by calling it with an explicit `undefined` → the default takes it, so the test proves nothing. omit the argument, or pass a value that means none
19. a `toContain` failure whose received value is a whole document (AI_SETUP.md, README) → the log holds the entire text (40 KB). grep the log for `- Expected` and the `test/…:NN:` line, never read the log whole
20. a file-age test with `now = Date.now() + threshold + 1` → flaky on Windows: a new file's mtime can be stamped ahead of `Date.now()`, so the age lands under the threshold. give a whole threshold of margin, never 1 ms
21. a control run whose "fixed" backup was copied AFTER the control edit → the restore brings the control back (lint: `Unexpected constant condition`). copy the file before the control edit, or restore from the known text
22. `rejects.toThrow(/the real reason/)` on an undici `fetch` → the message is `fetch failed`: undici wraps every connector and custom-`lookup` error. assert on `err.cause`, or on the value from a `.then(()=>undefined,(e)=>e)`
23. `expect(obj as Record<string, unknown>)[key].toBeUndefined()` → `Invalid Chai property: <key>`: the cast sits inside the call, so the member access lands on the Assertion. write `expect((obj as Record<string, unknown>)[key]).toBeUndefined()`
24. a harness option used AS the injected `fetch` → its second argument is `RequestInit`, not the `configPath` you named it, so the mid-read write throws and the test reads `unreachable`. hand the side effect its own `beforeResponse(configPath)` hook
25. a React controlled textarea in a DOM test → `field.value = x` is ignored (React compares its own copy) and a key handler's state change lands after the assertions. set the value through `HTMLTextAreaElement.prototype`'s setter and wrap the `dispatchEvent` in `act()`

## PATHS
1. `~/.forge/sessions/<short-id>.jsonl` → no such file: logs carry the full 8-4-4-4-12 chat id. resolve a short id with a prefix glob
2. comparing a resolved path with a root in a test on Windows → `fs.realpathSync` keeps the 8.3 short form (`ABCDEF~1`), `fs/promises` `realpath` expands it. use one resolver for both
3. `fs.realpathSync.native` on a path that was deleted after it was read → throws ENOENT rather than handing the path back. catch it and carry on with the path as it came in
4. `git rev-parse --show-toplevel` + `path.relative` from `os.tmpdir()` on Windows → tmpdir can be the 8.3 short form (`ABCDEF~1`) while git answers the long one, so the relative path is `../../..`. ask git for the relative part: `git rev-parse --show-prefix`
5. Windows Python `glob.glob('/c/Users/<name>/.forge/sessions/*.jsonl')` → 0 matches, no error: it reads the leading `/c/` as a folder on the current drive. build the path with `os.path.expanduser('~')`
6. a test that reads a plan or report the repository does not track → on a clean clone or a CI runner the file is absent and the test fails. skip it when the file is missing, and say that it skipped
7. vitest run from a lower-case Windows drive letter (`d:\...` when the path is `D:\...`) → every file fails: `Vitest failed to find the current suite`. run it from the upper-case drive letter

## FORENSICS
1. pairing calls with results → pair the `tool_calls` row with the `tool` rows that follow it, positionally; the rendered chat hides tool failures entirely
2. reading the newest row of a session log → the newest rows are metadata (`type: request`, `written_count`) with no `role`. judge the newest row that has a `role`; a `request_prefix` row's `messages` is a COUNT and its body only hashes: the body is in `~/.forge/requests/<convId>/`
3. scripting over `tool_calls` rows → the keys are `name`, `input`, `raw_arguments`. guessing `args` returns null — print one row's keys first
4. attributing a log row or a file write to one chat → other chats share the workspace and the files, and this chat's own rows are still being written. attribute by session id from the row; counting hits, exclude the live log: `max(files, key=os.path.getmtime)`
5. reading a `tool_calls` row printed via `json.dumps` → `\n` there is a real newline in the argument. read the raw value before calling a call malformed
6. a session-log pattern that matches nothing → a backtick-anchored one hits only the template (agents write `- tool:`); `"tool": "x"` misses: rows are compact JSON. anchor on `tool:`
7. blaming a mistake on a filtered log window from memory → the rows I "remember" may be hours older. print each hit's wall-clock time before attributing it
8. a Fisher p quoted without its variant → the same 2×2 gives 0.21 strict vs 1.0 standard two-sided. name the variant; re-run the same function, never a library default
9. a tool call with no result row for minutes → not a hang: an unanswered approval card writes its `gate` row only when answered or expired. read the `gate` rows first
10. a tool-result string quoted from a staging file → it is the build that run used, not the current one. read the source before filing it as a live defect
11. `gh run view <number>` → HTTP 404: view wants the `databaseId` from `gh run list --json databaseId`; `elapsed`/`title` are not fields — duration is startedAt minus createdAt
12. a session-log call with arguments `{}` whose result says "was cut off after 47 bytes of arguments" → Forge logs `{}` in place of cut-off arguments. read the byte count, not the arguments
13. a `gh run list` run seconds after `git push` → only the older runs: the new one registers 20-40 s later. wait, then pick it with `--json headSha`, never from the top row
14. `gh run view <id> --log` on a run still in progress → prints nothing (1,676 lines once it ends). for live step status poll `gh run view <id> --json jobs --jq '.jobs[] | "\(.name)\t\(.status)\t\(.conclusion)"'`
15. `vsce publish` prints "Published vN" → the Marketplace index and item page still show v(N-1) for ~11 min. the package is live: proof GET `/publishers/<pub>/vsextensions/<ext>/<ver>/vspackage`, gunzip it (magic `1f 8b`) before `zipfile`, else BadZipFile
16. reading the control server's `GET /stats` → the `today` and `session` blocks repeat every counter name, so `compaction_attempts_failed: 2` can be the whole-chat number rather than today's. name the block before filing it

## FORGE_TOOLS
1. `read_file` · a guessed module path → `nothing exists there`: the refusal names the real folder. `find_files` (files group) `"**/<name>.ts"` before the first read
2. `web_fetch` · `find=` misses on a big page → the search covers the whole fetched body, so the miss means the phrase sits past the byte cut the result names. download the raw URL to a file and `rg` it
3. `web_fetch` · a URL slug I guessed from a title → HTTP 404: posts truncate their own links. web_search the exact title, take the real URL, then fetch
4. `code_intel` · first call of a session → `No symbol provider answered ... may still be starting`: the file has symbols. retry once; do not fall back to whole-file reads
5. `grep_search` · a query holding a newline or `\n` → refused before the search: a regex cannot span lines. match one line, or list the alternatives without the newline
6. `grep_search` · `path`, `glob` or `output_mode` → refused as unknown arguments. it takes `include` (a folder or glob goes inside it) and `output`
7. `grep_search` · query `constructor(` → `rg: regex parse error: ... unclosed group`; a balanced `(a, b)` is a valid group and silently finds nothing. the query is ripgrep regex: escape every paren or set `literal: true`
8. `find_files` · `path:` or an absolute, `~` or `..` pattern → refused, or opens nothing outside the workspace. put the folder in the pattern: `{"pattern":"src/**/*.ts"}`; outside it, `list_directory` the absolute path
9. `shell` · `cd "<dir>" && …`, or `cwd` inside `~/.forge/sessions` → refused: writes are judged from the start folder. pass `cwd:` and the command alone; scan sessions from the workspace
10. `shell` · bash↔pwsh mix-ups: `wc`/`sed`/`tail`/`head` in a `shell: pwsh` call → "The term 'wc' is not recognized" (`tail` → `Get-Content -Tail`); a pwsh cmdlet in a bash call → `command not found`; `2>/dev/null` → `Out-File: Could not find a part of the path`. rerun with the other `shell`
11. `shell` · a write on `~/.forge/` refused: `rm -f ~/.forge/x` → "refuses to change Forge's own files"; a path there as an argument → `cannot tell whether ... changes Forge's own files`. read with `grep_search` (files group); to feed a script, `cp -r` it into the workspace and pass the copy
12. `shell` · `query:`/`include:` or another tool's field → refused: unknown argument. fields are `command`/`cwd`/`timeout`/`run_in_background`/…; an empty call → `missing required argument "command"`, resend with `command`
13. `execution` · action "stop" on a background `npm run ci` → the wrapper dies, the child tree may live and hold its lock: `MSYS_NO_PATHCONV=1 taskkill /PID <top> /T /F`; with NO_PATHCONV `//PID` → `Invalid argument/option - '//PID'`
14. `execution` · action "watch" with `wait_ms: 90000` remembered from `wait`'s 900 s → refused: must be within 0 to 60000. re-read the advertised bounds instead of recalling them
15. `execution` · action "watch" with `suggested_next_wait_ms` echoed back as an argument, or `output_stream: "none"` → refused: the first is a returned field — pass its value as `wait_ms`; never invent an enum value
16. `edit_file` · `old_string` rebuilt from wrapped prose, retyped (`diver` for `diverge`), or read before a formatter pass → refused: not found. copy the physical lines from the newest read; `Its first line WAS found at line N` means a later line differs, so copy the region the refusal prints
17. `edit_file` · `new_string` that drops or retypes part of what `old_string` covers (a heading, a trailing line, a re-included context line) → the text is deleted, the next line glues on, or a character vanishes silently. end both at the same point; copy re-included lines from the newest read
18. `edit_file` · `new_string` equal to the current text → nothing changes, whatever the reply says. diff the file, not the reply; drop the no-op edit
19. `edit_file` · a new function inserted just above `export async function f` → f's doc comment ends up describing the new function. anchor above that doc comment, not below it
20. `apply_line_edits` · `expected_text` invented rather than copied → refused: has N lines but the range is M. copy the current lines the refusal prints
21. `apply_line_edits` · a range counted from a `read_file` taken before an edit or a formatter pass → refused: `operation 1 is stale ... it DOES match lines 276-279`. use the line numbers the refusal names, or read_file again in the same round
22. `write_file` · a backtick I thought it had escaped → it writes exactly what I typed, so a later `old_string` misses. read_file it back before blaming the write
23. `desktop_click` · on a field may not move the caret → text runs on behind it. move with `tab`, clear with `ctrl+a`+`delete`; a new capture drops the old `capture_id`
24. `read_tool_result` · `tool_call_id: "read_file"` (a tool's NAME) reads that tool's most recent result, not an error; a prefix under 8 characters or matching several is refused. prompts take `message_index`, which counts from 0 (`-1` → `must be within at least 0`)
25. `update_plan` · the former text/status list as the plan argument, or a bare-string entry → refused. every entry is exactly `{"step":…,"status":…}` with status `pending`, `in_progress` or `completed`; resend the whole `plan` array
26. `remember` · `title:`, `path:`, `name:` or `content:` → refused: unknown argument. name the memory with `key`, put its text in `value`
27. `recall` · the fields `remember` takes → refused. send the memory's name alone: `{"key": …}`
28. `ask_user` · a top-level `prompt`/`options`/`header`, or options as bare strings → refused. it takes only `questions: [{question, header, options: [{label}]}]`; `header` belongs inside each question
29. `image_search` · `query:"red fox"` → refused: unknown argument "query"; it takes `image_url`/`attachment_index`. it is a reverse search of an image you have; for pictures by words use `web_search`
30. `render_html_to_image` · `html` plus `path:"out/x.png"` → refused: exactly one of html or path. `path` is an HTML file to render, not the output; send html alone, then `move_file` (files group) the PNG it names
31. `notify_user` · with no remote chat bound → `Shown in the VS Code window only`: a local toast, never a phone ping. do not report that the user was notified remotely
33. `manage_jobs` · `run_now` → runs in whichever window holds the scheduler lease, ~40 s later. verify in `jobs/runs/<name>.jsonl`; do not re-call `run_now`
34. `ask_agent` · with a `target_id` → `existing_session` is that live session, `new_task` a new background one; without it → the linked session (`/link`)
35. `list_agent_targets` · lists local models beside cloud ones → a local one loads weights and fights the chat model for VRAM. prefer cloud
36. `shell` · a `timeout` recalled from memory → refused: `"timeout" must be within N to N`. take the bounds from the schema; for longer runs, use the background option
37. `desktop_focus_window` · a VS Code window → `refusing to control a VS Code window`: Forge never drives an editor. pick another window from `desktop_windows`
38. `desktop_focus_window` · `window_id: 123` → `window_id must be a JSON string, not a number`; `window:` → unknown argument. send the id as a string, or `window_title`
39. `desktop_focus_window` · a window under a dialog → `is disabled because Open (HWND N) is open over it`; `focus lock` → ask the user to click it once. focus or close the dialog first
40. `apply_code_action` · a refactor or command action → `this action is not a workspace-edit-only action`: only plain-edit actions run. make the change with `edit_file`
41. `ask_agent` · a `target_id` from an earlier `list_agent_targets` → `CLI target is unknown or expired`: ids expire. call `list_agent_targets` again, then send
42. `desktop_drag` · retried with the same `capture_id` after `foreground window is not the approved target` → every drag refused alike. `desktop_focus_window` the target, `desktop_capture`, then drag with the new id
43. `desktop_press` · after focus moved to another window → `target lost focus (foreground is '<window>')`. call `desktop_capture` to re-capture and re-approve, then press again
44. `desktop_press` · `consequential: true` → `unknown argument "consequential"`: it takes only `keys`. send `{"keys": ["enter"]}` alone
45. `shell` · a script given a file under `~/.forge/` (a screenshot) → `refuses to change Forge's own files`, even when it only reads it. sample the live screen region instead
46. `desktop_click` · a stale `capture_id` once the app lost focus → refused again on each retry. re-focus it (`desktop_focus_window`), capture anew, click by that id
47. `find_files` · `include_ignored: "True"` → `"include_ignored" must be a JSON boolean, not a string`. send the bare `true`, no quotes; inside a `<parameter=…>` block, the bare word `true`
48. `desktop_capture` · a window title from before the app renamed it (`Untitled*` once edited) → `window not found`; a bare `Paint 3D` matches another window of that name. `desktop_focus_window` with the `window_id` from `desktop_windows`, then capture with the exact title its reply prints
49. `desktop_capture` · the last `capture_id` sent back to refresh it → `unknown argument "capture_id"`: a capture always starts new and returns its own id. send only `window_title` (or `monitor`) and `kind`
50. `shell` · a background script that drives the mouse for minutes and checks the foreground once at the start → a dialog that pops up meanwhile takes the clicks. check the foreground before every stroke and stop when it changes
51. `shell` · `cd "C:/Users/<name>/.forge/jobs" && python -c '…'` → refused: after a `cd` into Forge's own files only a classed read may follow, so a read-only scan dies too. run from the workspace and pass absolute paths
52. `edit_file` · an import block whose `old_string` held one name → the name was replaced, not added, and the file lost a symbol it still used: `ReferenceError: OUTBOX_STALE_MS is not defined` at the use line, not the import. anchor the edit on the neighbouring line and keep ASCII sort
53. `shell` · `ls test/unit | grep -i -e a -e b` → `exit 134` with `Aborted` and no listing, so the answer is lost not just failed: Git Bash aborts a `grep` that is a pipeline stage given several `-e` patterns. give it one pattern (`grep -E 'a|b'`), or use `find_files` / `grep_search` (files group)
54. `web_fetch` · `remember` or a `gh api` shell call in a scheduled job → `approval key denied by policy`: a job holds only the keys in `approvals.jobs.<job>.allow` in `~/.forge/policy.yaml` (the owner adds them). do not retry; name the denied key in the job's result and work from its own snippets
55. `edit_file` · a path outside the workspace → `Path is outside the workspace ... outside extra_file_roots`, though `read_file`, `open_file` (editor_ui group) and shell reach it. edit it with a script through `shell`, or ask for the folder in `extra_file_roots`
56. `execution` · action "watch" given an execution id shortened from a note or summary → `unknown execution id "exec-92bfe375"`: ids are the full `exec-<8>-<4>-<4>-<4>-<12>`. call action "list" for the live one, or read the job's own log file
57. `manage_jobs` · `resume` on a job whose state file another VS Code window holds → `EPERM: operation not permitted, rename ... held by <pid> Visual Studio Code`, job unchanged. wait ~8 s and resend the same call
58. `shell` · `gh api --jq` strings: `\(user.login)` → `function not defined: user/0`, `\user` → `invalid escape sequence "\u"`; keep them dot-only (`.user.login + ": " + .body`). `search/code?q=...+in:README.md` → 422 `unable to parse query`; fetch the raw file instead
59. `message_chat` · `action:"new"` with no `model` → the worker opens on the sender's own current model (`pickWorkerModel` line 62), not a hardcoded one; a named model is config-checked before anything opens. to get a different brain, name it — and read the result's model before claiming which.
60. `message_chat` · `model:` whose files are gone → chat opens, `turn_error` with no text, `view` says "No answers yet". Run the model's own launcher redirected to see the real reason (`server.py: tokenizer missing`) in 0.7 s
61. `edit_file` · `replace_all: true` with a bare path as `old_string`, when that same path also sits behind a key (`"model": "D:\…"`) → only the standalone copy is replaced, the keyed one is missed. scan the file for the old string after every replace_all
62. `edit_file` · writing the live `.forge/config.yaml` mid-turn (a `shell` script writing it too) → Forge reloads its own config, so this chat's turn dies: `request interrupted by a config reload`; the edit lands anyway. verify the file, never re-run the edit
