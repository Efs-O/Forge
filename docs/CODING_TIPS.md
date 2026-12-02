# Coding tips — exact syntax, one line per mistake

**This repository's own tips.** Each line names a path in this repo or a fact of this PC, and the table is injected into your prompt, so there is nothing to open. Do not add, edit or delete lines unless the owner asks; then load the `record-tip` skill.

**Not a second copy of the rules.** General behaviour belongs in `config/templates/builtin/execute.njk` (injected for every user); facts about this machine or repo belong in `FORGE.md` (injected here). A line that reads like advice rather than syntax is in the wrong file. **Delete a line once the code refuses the mistake** — name the gate in the commit message instead.

## SEARCH
1. `rg -n x .` → `dist/`, `coverage/`, `docs/reports/**` and one-line `test/fixtures/*.json` drown the answer. exclude them: `rg -n x --glob '!dist/**' --glob '!coverage/**' --glob '!docs/reports/**' --glob '!test/fixtures/**'`
2. `grep_search` `include:"eslint.config.*"` → no matches: this repo's ESLint config is the dotfile `.eslintrc.json` (prettier: `.prettierrc`). glob the dotfile's real name
3. `grep_search` for a phrase copied from a lane brief → hits the brief itself in `.forge/tmp/lanes/*.md` plus all of `coverage/`. anchor it: `include: "src/**"`

## RUN
1. `npx eslint test/unit/x.test.ts` → "none of those TSConfigs include this file": the lint script is `eslint src webview-ui`, so tests have no typed-lint config. lint `src` only
2. `npx tsc --noEmit` → checks `src` only: the root tsconfig excludes `webview-ui` and `test`. a webview-ui change needs `npx tsc --noEmit -p webview-ui/tsconfig.json`
3. `scripts/check-changed.mjs` prints `Full CI required` (>3 listed code files, or a helper that does not reach its tests through imports) → the full `npm run ci` (~147 s here) passes the 120 s foreground limit: run it in the background, not the gate again
4. `cwd: "n:/vs code/apps/Forge"` → `does not exist`: this workspace root has a space, `N:/vs code apps/Forge`; in bash the same folder is `/n/vs code apps/Forge` (`/N:/…` fails). a typo'd cwd refuses the whole call, and a background one loses the job it was starting
5. `test/unit/ToolSchemaBudget.test.ts` red mid-run (`expected 68161 to be 68029`) → another lane's tool-description edit landed while my `npm run ci` was reading the schema, so that number is theirs: rerun the file alone, green, and report it as theirs
6. `python -m py_compile resources/skills/<skill>/scripts/*.py` → leaves `__pycache__/*.pyc` inside the shipped skill: `ShippedSkills.test.ts` and `MediaInspectSkill.test.ts` go red and `check-vsix-contents.mjs` refuses the `.pyc`. delete it before CI and before committing
7. python reading a git blob with `subprocess(text=True)` → this PC's cp1253 turns `—` into mojibake, so a verbatim-move scan of `src/sidebar/turn/ModelTurn.ts` against `git show` reports false differences. read bytes: `.stdout.decode("utf-8")`
8. `npm run package` dying in 1 s with `forge-llm-0.17.223.vsix already exists` → `scripts/check-vsix-version.mjs` refuses to overwrite a version already built: bump `version` (package.json + package-lock + CHANGES.md), or `FORGE_ALLOW_VSIX_OVERWRITE=1 npm run package`
9. a longer rule in `config/templates/builtin/execute.njk` → `test/unit/ShellRefactorGuards.test.ts` caps the file's bytes and prints size and cap. raise the cap and the dated comment above that `it(`; never cut a pinned rule to fit
10. a `N:\Strata\start-strata-*.bat` whose `STRATA_MODEL` names no entry in Forge's `.forge/config.yaml` → `start_strata.py:82` raises `model '...' is missing from`; Forge resolves that NAME, not the JSON path. re-check it after any Strata rename
11. a Strata tuning arm that sets `--spec` only in a run config's `args` → the engine boots the OLD value: `N:/Strata/serve/server.py` merges `user_args` OVER `args` (`strata_control/user_args.py`), so write the flag into both lists

## GIT
1. `git add AI SETUP.md` or `read_file "AI SETUP.md"` → `fatal: pathspec 'AI' did not match any files` / `nothing exists there`: the underscore I typed arrived as a space. the file is `AI_SETUP.md`
2. `npm run check:push` before the release tag exists → `no tag v0.17.207 locally`: `scripts/check-push.mjs` verifies `refs/tags/v<version>` locally, so `git tag v<ver>` comes before the push check; push the tag itself only after CI is green
3. `git checkout HEAD~2 -- src/` to run a test against an older tree → refused: `git checkout/restore discarding work`. `restore_file` with `ref: "HEAD~2"` for the tracked paths and `move_file` the new ones aside, then restore both ways
4. a brief that says "put both `Fix-level:` lines in the body" → `.githooks/commit-msg` refuses: `found 2 Fix-level lines`; `scripts/check-push.mjs` allows exactly one per fix(tools)/fix(prompt) commit, so keep the level matching the subject and describe the rest in the body

## EDIT
1. a rename lengthens an identifier, a call takes several args on one line, I hand-split a `.then()`, or a moved block re-indents (6→2) → `prettier/prettier` fails at `.prettierrc` printWidth 100; prettier also joins lines the old indent split. fix: `npx prettier --write <src file>` first
2. `apply_line_edits` on `docs/TOOL_COVERAGE.md` → `ToolHarness.test.ts` diffs it against a fresh generation and normalises only `Generated:`. restore_file it after a demo
3. `npx prettier --write` on a test file → it rewrites lines nobody touched: `test/` is not prettier-clean. --write only the src files the gate lints
4. `CommandNamesExist.test.ts` scans `docs/*.md` for a backticked single slash-word as a command a reader types → a bare metrics path in `docs/OWNERS.md` fails it. name the method first (`GET` then the path) or leave the path unbackicked
5. rewording `config/templates/builtin/execute.njk` and `resources/instructions/FORGE.starter.md` with the same rule → `InstructionSourceOverlap.test.ts` `over 0.45 is the same claim twice`; keep the two homes worded differently
6. renaming a Strata run JSON → the name is hardcoded too in `strata-update-common.ps1`'s launcher table and in `update-strata.ps1` / `update-strata-engine.ps1` file lists, not only the start `.bat`. grep `N:\Strata` for the old name across `*.ps1 *.bat *.vbs`

## TEST
1. `fs.rmSync` on a killed child's cwd → EPERM is not in `maxRetries`' retried set, so the retries do nothing. use `removeTreeWhenFree` (test/support/removeTempTree.ts): polls until removable
2. a fake-timer test around a sleep → use `sleepOrThrow` from `src/util/abortableSleep.ts`: fake timers patch it
3. a `vi.hoisted` `fs.mkdtempSync(os.tmpdir())` in a test file → teardown fails: `temp leak: <file> left 1 entry in os.tmpdir()`. `test/support/tempGuard.setup.ts` narrows tmpdir per file, so rm it in an `afterAll`
4. a `toContain`/`toBe` pin retyped instead of copied — `AI_SETUP.md` prose (ASCII `'`, dashes `—`, not `’`) or the `load_tool_group` enabled text in `src/tools/toolGroupTools.ts` (members in `lazyGroupMembers` order, not registration order) → copy the string from the doc or from the failure
5. a new top-level `config.yaml` key → `test/unit/ModelReferences.test.ts` fails until it is in `NON_MODEL_REF_FIELDS`, and `config.example.yaml` needs a commented block for it; a `ForgeConfigSchema.safeParse` fixture needs one model: `models: []` fails "At least one model is required"
6. a gate setting added to `.github/workflows/ci.yml` only → `publish.yml` runs the same `npm run ci` without it and fails on a tree CI passed. grep every workflow that runs the gate and copy the env
7. a timing probe in `.forge/tmp/` → `npx vitest run` runs nothing: both projects include `test/**/*.test.ts`. give the probe its own config with `resolve.alias` vscode → `test/support/vscode.ts` and `setupFiles: ['test/support/tempGuard.setup.ts']`
8. any text inside a tool schema (a provider name in `test/unit/ToolSchemaBudget.test.ts`'s own fixture) → that file goes red at `expected 68164 to be 68161`: set `MEASURED_CHARS` to the number the failure prints
9. a settings read added to the model-turn path → `AgentLoop.test.ts` and `VisionHistoryStrip.test.ts` go red with `sent` empty: their `vi.mock('vscode')` factory has no `workspace`; the shared `test/support/vscode.ts` has no `commands.registerCommand`. add the field, or mock with `importOriginal`
10. `npx vitest run <file>` from a lowercase `n:\vs code apps\Forge` working directory → every file fails with "Vitest failed to find the current suite" (`test/support/tempGuard.setup.ts`). run it from `N:\` with a capital drive letter (`cd "/n/vs code apps/Forge"` in Git Bash)

## PATHS
1. `os.path.exists("V:/vs code apps/Blender/assets/textures")` → False: the Blender *project* is `N:/vs code apps/Blender`, only the program is `V:/Tools/Blender`. a `texture_set` miss prints the folder you passed, so it reads like a naming bug
2. `python -c` reading `N:/Strata/strata-unsloth-iq2xs-multi.json` → FileNotFoundError: the live names carry `-2gpu-` (`strata-unsloth-iq2xs-2gpu-multi.json`, `-2gpu-multi-mtp.json`, `-2gpu.json`). `ls N:/Strata | rg -i "\.json"` before naming one

## FORENSICS
1. counting shell failures by hand with `^exit \d+` → it matches `exit 0 · 0.6 s` too, so 5,000 instead of 168. mirror `bucket()` in `scripts/session-scan/scan_logs.py`, which only counts a non-zero exit
2. checking whether Maya runs with `Get-Process maya*` → nothing: its server is `python.exe V:\Maya\serve\server.py --engine maya --config maya-<quant>.json --port 8070` (as `test/support/modelStarterHarness.ts` pins), and `maya.exe` exists only while loaded. ask the port: `netstat -ano | grep 8070`
3. running Maya's installer (`AI_SETUP.md` Step 12a) as `python maya.py --setup` → `PermissionError: [Errno 13] Permission denied: 'C:\Program Files\Python310\.strata-pip.json'`: run `V:\Maya\.venv\Scripts\python.exe maya.py …`, the way START-MAYA.bat does
4. a running `N:\Strata` server keeps answering with the model id it booted with, not the JSON you retargeted afterwards → check `/v1/models` and `GET /health` before trusting a retarget; and a stop-*.bat whose WINDOWTITLE you re-titled no longer matches the window already running
5. existence-checking a `N:\Strata-data\...json` or `V:\Maya\...json` `args` path like `...\refusal-direction-r.gguf:1.0` → always MISSING: the `:1.0` is llama.cpp's scale suffix, not part of the filename. strip `:\d+(\.\d+)?$` before `os.path.exists`
6. calling a signature "uncovered" straight from `failed_tools_sig.txt` → if every row of it sits below the running version, the shape is history, not a live fault. `scripts/session-scan/version_join.py` prints the `CLASS x VERSION` block that names the builds a class fell on
7. a model-bench run that unloads THIS chat's own model → any tool call after the `explorer.exe "N:\Strata\…\run-hidden.vbs"` line reloads the chat model onto cards 0+1: the arm dies exit 1 and `mb_step` then waits 120 s on a strata.exe it cannot stop. launch, then end the turn
8. `N:/Strata/stop-strata-unsloth-iq2xs-multi.bat` filters `WINDOWTITLE eq Strata Unsloth-IQ2XS multi server*` → it stops nothing when Forge started the engine, and `/ensure` 422s on that name (cloud-provider class, `src/backend/ControlModelLifecycle.ts:72`), so restore is the launcher `.vbs`
9. waiting on a detached model-bench run → its `NOTIFY` line goes to the owner's outbox and never starts a chat turn, so you sleep through it. a watcher is safe only once the `... is loaded` restore line lands, not at `arms done`: `N:/Strata/bench/results/<name>/run.log`

<!-- tips reviewed: e9bf309b 97af9238 67b1edfc b55029a9 20ad3f4c fafe6ca6 2a94ed91 5cf0951d 9b8dd3fe dd752e43 ab3cf873 72b55522 d7090058 8dd8f2ee 70ad484b a1f8c82c 0a5406bf a5fc29b2 c4631984 ca453525 a0110573 c2e41f4d 58c76cac e69de674 e7434a41 51b92648 a502630b c39efea2 7a5852b5 163024b3 02f1ebe2 2b1f3a19 de977a41 9087fee4 1980ddb3 729096bb 7714eff6 b3232f10 38fb2ce7 51dd9b4a 0291c2c8 60bc4334 7e3afd17 4a1e36aa 8b195501 70303c19 e1c2165e be095f5f 5b92a3ef 8e42a862 9cfe17b9 f3c889de 0b3dc93a 9ebd9496 8f836529 7a5468d8 7bf95f08 d087747c 3f5798c5 6de8f6c6 05c316aa 6e0e1daf 571066cd 8719d5be c728429e ffe83a59 50aa00f2 6a16435b bdf3d251 171b7588 4c5fe260 76753e02 1f424dfa 099f7edf 2e16f48a 42f7863e 855495d4 c923c471 af4ec556 7e778477 -->
