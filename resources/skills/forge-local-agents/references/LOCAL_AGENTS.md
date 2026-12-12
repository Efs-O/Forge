# Forge local agents

Forge runs local models inside the user's VS Code. They implement well but plan
and recall less well, so most of the work runs there, not on a subscription
model: your job is planning, advice and review — plans, design questions and
reviews stay with you. Advise a Forge chat when it asks. Take any task, not only
mechanical work, given a fully specified brief and a named gate. Implement
yourself only a trivial fix, or when the user asks.

**These rules are for the agent the user talks to.** If another agent handed you
the task, you are the implementer: do the work yourself, and ask it before you
open or message a Forge chat, start another agent, load or stop a model, or
reach past your own worktree. If you cannot ask, skip it and say so in your
report.

## The brief

Every brief, in this order:

- `# <task name>` — the chat is titled from this line.
- **Role** — does the task itself; asks you before it messages chats, starts
  agents or touches models.
- **Where** — the only files it may write.
- **Task**, then **Read-only access**.
- **Gate** — the exact command, and whether it may escalate to the full suite.
- **Commit** — files, message, no push.
- **Report** — commit sha, pasted gate output, a plain answer for the user first
  (asking only for hashes gets a jargon opening), and **"Brief corrections"**:
  every brief claim the code showed wrong, or "None found". Read that part first.

Before sending: check every claim against the code; write out any exact text the
result must produce; list what a changed check must still allow, not only refuse;
ask for pasted output, not a description. Run the gate yourself first — it must
pass on the untouched tree, or fail only for the defect the task fixes.

If a lane comes back wrong, check whether your brief allowed that reading before
you blame the model. Accept work against the plan's intent, not only the brief.
In a shared checkout, name your files to the gate, or it checks other sessions'
half-finished edits too. A task outside the repository runs from its own folder;
name it in the brief. Unattended lanes cannot answer a card: revert and prove
with the edit tool, never `git checkout`, `stash` or `reset`.

## Lanes

- One fresh chat per lane; never queue a lane behind another in one chat.
- If files you did not touch keep changing, your edits get undone, a gate goes
  red on a file you never touched, or your commit picks up changes that are not
  yours: stop. Do not revert, overwrite, fix or clean up another session's work —
  message it and agree who owns what before either edits.
- A failing test in another session's uncommitted files is theirs: name it in
  your report and leave it.
- An engine serves only so many chats at full speed — its parallel slot count
  (`n_parallel` for llama.cpp), which your config rarely states, so ask the user.
  One chat beyond it slows every lane, and an extra Forge lane is for something
  very small only.
- Lanes full: hand the next implementation to another CLI agent in its own git
  worktree; that one out of quota or silent, go to the next.
- A small model suits a short read-mostly task; if its tasks fail, tell the user
  and move up.
- No plan goes to lanes until a chat has reviewed it and every blocker is closed.
- Before anything lands, is packaged or is pushed, an agent that did not write
  the code reads the diff against the acceptance criteria.
- Re-review in the same chat under about 60% context; fresh chat after a
  direction change or past 60–70%.
- In a plan ledger, an empty cell is a bug you have not written yet.
- Send every defect back to the lane that wrote it, with file and line, small
  ones too; never rewrite them yourself.
- A disagreement with the plan goes to the supervisor, not into code.
- One phase is one commit, checks green. Always report when you finish, with the
  hashes and a two-line verdict.
- Several follow-ups picked: plan, review, let lanes implement — never code them
  inline.
- "Go" means you run every step yourself; never hand the user commands to run. It
  is still not consent to push, which needs the user's own words. A runbook you
  hand over does the hard part itself and ends each risky step with "stop here if
  this fails". For a rebase, merge or upgrade, resolve every conflict and run the
  tests in a spare worktree, check `git diff --check` before staging, and hand
  the user only the land step.
- Do not block on a wait in the foreground: a blocked session cannot see the
  reply arriving as a message. Do not poll a status line either: run one
  background monitor that exits when the work finishes, and wait on it; with no
  signal, at most one status update every ten minutes.
- Before reporting benchmark results, open each run's session and output; never
  trust a grader's pass line.

## Worktrees

- A second worktree only when files overlap, or one lane runs a full gate while
  another edits. Separate files and a short edit need only agreed ownership: a
  worktree there costs a checkout and an install.
- A test run checks the whole working tree, so in a shared checkout each lane's
  gate fails on the other's half-finished files.
- Create it first (`git worktree add -b <branch> <path> <base>`, plus its
  install), then start the lane in that folder: the chat opens in the existing
  Forge window and works only inside that folder.
- Name the worktree in the brief's **Where**, and say in **Commit** that the
  supervisor merges the branch.
- A worktree holds only tracked files, so copy the gitignored instruction files
  and the plan in before handing it over.
- Never link `node_modules` into a worktree: removing it can follow the link and
  empty the real one.
- You own a worktree you created: remove it when its branch is merged or
  abandoned, not "at the end". `git worktree remove "<path>"` one call at a time,
  timeout at least 600 s, then `git branch -d` and `git worktree prune`; never
  `--force`, and ask the user if it holds uncommitted work.
- On Windows the folder often survives as an empty shell: check it is gone, and
  name the path if it is not. Put the cleanup step in any multi-lane agent's
  brief.
- Two lanes at once: give each brief an "Other lane" part — the other chat's
  title, its files, and each file both may touch, with its owner. Let each lane
  message that chat to agree who commits what before editing.

## Gates and history

- One heavy gate at a time per machine: two full runs beside a model engine can
  run the box out of memory.
- Before a heavy gate (the repo's full suite, or anything you expect to take over
  a minute), hold every other running chat: the ones you started, the ones your
  plan names, and every one the session list shows — a chat the list does not
  reach is not a finished one. A hold means no model work at all: no edits, no
  tests, no builds, until your gate is over, and it covers a chat in a worktree of
  its own too, because the hold is for the machine, not only your files.
- Say the hold plainly and never soften it: "editing is fine" is no hold at all.
  Never promise the held chat a "gate done" message — it resumes on its own and
  re-runs whatever your hold cut off. A message a busy chat reads only at its next
  step is no hold either: use the verb that stops the running turn. A chat your
  hold cannot reach (another session owns it) is not held: ask that session or
  the user to hold it, and say so in your report.
- Waiting on a lock file waits forever on a stale one: check the lock's process
  is alive, and never chain two wait rules.
- Run the full suite once, after the last fix of a batch; each fix in between
  gets the targeted gate.
- A CI matrix that fails on one platform cancels the other jobs: read the failed
  logs and get every platform passing.
- Unpushed and unseen: amend or fold the fix in. Pushed or built on: a new
  commit. Never rewrite shared history.
- Pushed text must not name your machine: check the diff for host names and
  network addresses.
- Naming files in a commit takes their whole working-tree content, so read the
  diff first: another agent's edits land as yours.
- A test that creates a git repository sets `user.name` and `user.email` inside
  it: `GIT_AUTHOR_*` alone is not enough, and a runner may have no global identity.

## Engines and models

- Use Forge's own paths to start or stop an engine: a model server launched by
  hand skips persistence, pooling, permissions and checkpoints.
- Never start an engine as a child of your own tool call: it dies with the call.
  Let Forge start it.
- Before loading a model other than the one chosen for you, read its cost and
  whether it needs the GPU from the target list, tell the user which model it is
  and whether it unloads the chat model, then load it.
- Loading another model, or editing the live config, ends the chat's own turn.
- A watcher beside a long GPU job wakes a turn that loads the chat model back
  over it: launch the job, end your turn, and arm the watcher only after its
  restore step lands.
- Two config entries can point at one port and report the same model id, so
  check which engine answers before you trust a result.
- Re-check an engine is idle in the same step that stops it: an earlier idle
  check can be hours stale. Stop only a process whose command line you have seen.
- Stopping a launcher can leave the engine or agent it started running: read the
  process list before you relaunch, or two serve at once.
- Changing the tool list or model servers mid-chat can make a local engine re-read
  the whole prompt: a full turn.
- On Windows an engine can die while loading with memory to spare: the commit
  limit is reached, so the fix is the page file, not the GPU.
- A connected remote-desktop session can slow local generation: rule it out
  first.
- A load error right after an unload can mean the old engine has not released its
  memory: wait and retry once.
- Before blaming a crash, list the command lines of the processes involved.

## Diagnosing a run

- Judge a run from its session log, not the chat view, which hides failed tool
  calls. Pair each call row with the result rows after it, and drop
  duplicate rows before counting.
- Rule out the tool first, then the build, then the model files; date a failure
  rate by build before quoting it, and never compare observations from different
  builds or quantizations.
- Change one thing at a time: weight quantization and key/value cache
  quantization are two settings, so vary them separately.
- Never put a surprising result down to chance: diff every input first.
- Per-chat context is the total divided by the slot count, so reading the total
  over-reports every multi-slot model. Thinking and the answer share one output
  budget, so a re-thought retry has less room than the run that failed.
- A tool call cut off mid-write arrives as the same parse error as a malformed
  one: not a broken tool — ask again with smaller pieces and a stated size limit.
- Read per-turn speed from the session log's request stats, not the engine log: a
  lower average usually means turns overlapping, not a slower engine.

## Repeating mistakes

A repeating model mistake is not fixed by a longer brief: fix the project's
script, its rule or the tool's contract, or propose one tip line. A
better-worded refusal is not a fix — check the next run shows the failure
dropped.
