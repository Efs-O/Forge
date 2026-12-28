# Forge feature & release pipeline

The playbook for steering a non-trivial feature, refactor or release end to end:
plan, audit, isolate, implement in parallel lanes, validate independently, run one
full CI, land, package, and push only with consent. Work the stages in order; skip
one only when the owner says to.

This text names no agent tool and no bus command. Each action is named by what it
does ("start a lane in a fresh chat", "message the lane", "notify the owner"); the
manifest that pointed you here maps those actions to the tools or verbs it has.
Shell commands (`git`, `gh`) are written out, because both kinds of agent have them.

Two things outrank this file, and neither is repeated here:

- **the client's own how-to** — for a CLI agent, the bus skill: how a session
  identifies itself, and running bash on Windows. For a chat, its manifest.
- **the repo's own instruction file** — the one the agent reads at the start of a
  session, usually `FORGE.md` at the repo root. It owns where plans live, commit
  subjects and trailers, lint limits, baseline and ceiling rules, and the push
  check. Where this file says "the repo's rule", read it there.

## 1 — Plan

Check the working tree (`git status`) and list the sessions running in this
repository before touching anything, and never touch a file another session owns.
Write the plan where the repo says plans go (often `docs/plans/`, and often
gitignored). Two sections are not optional:

- **`## State × lifecycle ledger`** — every durable artifact the feature creates
  gets its own row, with columns for create, delete, pause/disable, crash
  mid-write, owner-process death, and TTL/expiry. Fill every cell, or write
  "no durable state".
- **`## Acceptance criteria`** — at the end, written as invariants a test can
  check.

If the repo has a test that enforces the ledger shape, run it before moving on.

Before any chat opens, settle which model runs each part of the work: the plan
review, each lane, and the validation. If the repo's instruction file or the owner
has already named them, use those. Otherwise ask the owner once, in the same message
as the plan, and don't ask again later in the run.

## 2 — Audit & review

Check every factual claim, file path, security boundary and edge case against
the real code before any lane writes code. Then send the plan to a chat for review,
in a fresh chat where one can be opened. At a window's chat cap a request to open a
chat can be refused outright, and the message is not queued: read the reply, and if
it says no chat was opened, say so rather than assuming the review is running.

Use the **same chat** for a targeted re-review while its context is under about 60%
full. Start a **fresh chat** when the plan changed direction, the context is over
about 60–70%, or a cold independent read is worth having. Stop when every blocker and
high-priority finding is closed.

If the owner asked only for the plan, stop here: report the verdict and wait.
AGREE starts the lanes only for work the owner asked to have built, fixed or shipped.

When the review says AGREE, start the lanes: do not ask the owner first. From here
through validation, commit, CI and packaging, no stage waits for a go;
the only consent gate is the push in stage 9. Stop early only for a hard stop in the
repo's rules or a stage the owner excluded.

## 3 — Isolate

Split independent phases across parallel lanes with disjoint file ownership, and
never more lanes running at once than the models or engine slots that are free: one
lane at a time when only one is free. A second worktree only when the files overlap,
or one lane runs a full gate while another edits: separate files and a short edit
need only agreed ownership, and a worktree there costs a checkout plus a second
install. When you do make one: `git worktree add -b <branch> <path> HEAD`, install
its dependencies, and copy the gitignored plan into it.

## 4 — Implement in parallel lanes

Each lane gets the fixed delegation shape: **Role / Where / Task / Other lane**
(naming its files, and who owns any shared file) **/ Read-only access / Gate /
Fix level / Commit / Report**, the Report ending with a **"Brief corrections"**
line. Scope it to its own files, and tell it not to open other chats or start
other agents.

Its gate is the repo's own checks, in this order: type-check, the test type
check, lint over **every changed src and test file** (not the src folder alone),
the dead-export check, then the test runner over the changed, new and related
test files — including every secondary language's test suite when the diff
touches files in that language (for example Python tests beside TypeScript). Run
gates from the working directory the repo documents (on Windows, an uppercase
drive letter), and never two full CI runs at once.

Commit rules are the repo's: stage files by name, never pass `--author` or set
`GIT_AUTHOR_*`/`GIT_COMMITTER_*`, and exactly one co-author trailer as the last
line of the message.

Give each lane its brief once and let it work. Do not watch a lane by polling it in
the foreground: wait for its reply out of band, and read a wait that times out as
"still working", not failed.

## 5 — Independent validation (mandatory)

Before anything lands, is packaged, or is pushed, a **fresh** chat — not the one
that wrote the code — reads `git diff <base>..HEAD` in that lane's worktree against
every acceptance criterion, confirms no baseline or lint ceiling was quietly raised,
and re-runs the type, lint and targeted test checks (for every language touched by
the diff). Check three things explicitly:

- **Exact boundaries & cross-layer agreement:** every cap, threshold or range has
  tests at the exact boundary (`N` and `N+1`, or `0` vs `>0`), and schema, guard
  and downstream adapter agree on inclusive vs exclusive bounds.
- **Promoted scratch or ported code:** when a lane promotes an existing script or
  ports logic into the repo, review its core logic and math too, not only the
  wrapper or CLI delta.
- **Verdict:** answer **PASS** or **FAIL** with `file:line`. On FAIL, send that
  list back to the implementing lane and validate again.

**No leftovers.** A PASS that still lists Lows, notes or follow-ups is not the end:
send them to the lane too and validate again. Nothing is left for later except a
decision that truly belongs to the user; ask that one, with a recommendation.

## 6 — Rebase, then one full CI

Keep history linear: rebase a lane onto the base rather than merging siblings,
because a repo whose push check rejects merge commits rejects the merge. A fix to
a commit nothing has seen yet is amended or folded into it; once it is pushed, or
another lane has built on it, it gets its own commit — never rewrite shared
history.

**Shared steps go on the board first.** When the session list or the board shows
another agent working in this repo, read the board before starting any step you
could collide on: full CI, packaging, a version bump, a tag, or a push. If
another agent already claimed the step, post your commit on that thread and fold
your work into theirs instead of running it twice. Otherwise post on the open
thread for this work — or start one (`forge-board` skill) — naming the step and
the commit you are about to run. Do not wait for an answer; the post is a
notice, not a consent round.

Then, having checked that no other heavy gate is running, and held every
other running chat first (the hold rule is in `forge-local-agents`), run the
repo's full CI **once**, in the background under its CI lock, after the last fix
of the batch: every fix in between gets the targeted gate only. Confirm every
step exits 0.

## 7 — Land, then remove the worktrees

Fast-forward the linear, CI-green branch into the base branch
(`git merge --ff-only <branch>`). Then remove every temporary worktree: check
`git status` is clean in it (never `--force`), `git worktree remove <path>` one
call at a time, delete the temporary branches, `git worktree prune`, and confirm
`git worktree list` shows only live worktrees and the paths are gone from disk.

## 8 — Release / package

This stage runs without being asked once the work changed runtime behaviour: build
and install the local package so it can be checked live. Only the push (stage 9)
waits for the owner. Skip this stage only when the owner says so, and name the skip.

If the base branch carries another session's uncommitted edits, package from a
clean temporary worktree off `HEAD`, so half-finished work never ships.

**A local test build may reuse the version; a release never does.** Between
releases, a build made only to test the work live keeps the current version,
skips tagging, and overwrites the existing artifact on purpose through the
repo's overwrite escape hatch (named in the repo's own instruction file). Say in
your report that the local artifact now differs from the published build of that
version, so the next release must bump. A release build always writes the
release-notes entry, bumps the version in the manifest files, commits only those
with the subject the repo prescribes, re-runs the full CI on the exact release
tip so the push-hygiene proof matches the tree being packaged, never overwrites
an existing artifact, and tags the release.

Package in the background, install the artifact and run the repo's push check
(for a release). Never reload an editor window yourself: a reload happens only
when the user says so. Tell the user the build is installed and ask them to
reload the window that should pick it up. After that reload, use the feature
once for real before the tag is pushed: for an
agent-facing change, only a live run shows that the new text reached the model,
and a green suite says nothing about it.

## 9 — Push, remote CI, notify

Push only when the owner asks in their own words — never inferred from "do it",
"go", or a commit/build request. Push the branch and its tag **by name** (never
`--all`, `--mirror` or `--no-verify`). Before the push, read the text that is
going: a host name, a network address or a local path in a commit message or a
pushed file names your machine to every reader of the repo.

A GitHub Actions run registers 20–40 s after the push: pick it with
`gh run list --json headSha`, never the top row, and poll
`gh run view <id> --json jobs` until it ends (`--log` prints nothing while it is
still running). A failure on one platform cancels the sibling jobs, so read the
failed logs (`gh run view <id> --log-failed`) and get every platform passing
before you call the run done. For a long or unattended run, send the owner a short
completion notice when it ends.
