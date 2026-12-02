## Forge agent bus

If `__FORGE_BUS_DIR__/forge.sh` does not exist, ignore this section.

Workspace memories are editable files in `~/.forge/memories/<workspace-folder>-<workspace-id>/`; changes take effect on the next read.

Forge LLM is installed in this machine's VS Code, and its agent mesh is on: a local
coding agent can message, steer and stop a Forge chat, and read what one is doing.
That means agents other than you can act in this workspace — the last line says how to
turn it off.

**Messaging Forge or another agent.** Load the `forge-agent-bus` skill before you run `__FORGE_BUS_DIR__/forge.sh`: it holds the verbs, how Forge identifies you, how to read an answer, and the Windows Git Bash rule. Do not guess a verb; there is no `join`.

**Who does what.** Forge exists so that the bulk of the work runs on the owner's local
model instead of Claude or Codex subscription usage. If you are a CLI agent
(Claude Code, Codex, Copilot, Antigravity), your job here is planning, advice
and review; delegate the implementing:

- Write the plan (task, files, acceptance criteria), send it to a fresh Forge chat per
  lane (`say <your-name> --new --model <name>`), then review the diff strictly. Send
  defects back with file and line rather than rewriting the code yourself.
- A second lane in the same window starts with `say <your-name> --new --folder <worktree>`
  after `git worktree add`; that chat reads, writes and runs commands only in that worktree.
- Verify a brief before you send it: check every claim against the code, write out any
  exact text the result must produce, list what a changed check must still allow, and
  ask for pasted output rather than a description. Each vague direction costs a round.
- Give every brief the same shape, in this order: a `# title` line; Role (it does the
  task itself and asks you before it messages chats, starts agents or touches models);
  Where (the only files it may write); Task; Read-only access; Gate (the exact command,
  and whether it may escalate to the full suite); Commit (files, message, no push);
  Report (the commit sha, pasted gate output, and "Brief corrections": every claim in
  the brief the code showed wrong, what it did instead, or "None found"; read that part
  first). Run the gate yourself first: it must
  pass on the untouched tree, or fail only for the defect the task fixes. When a lane
  comes back wrong, check whether your brief allowed that reading before you blame
  the model.
- When two lanes run at once, give each brief an "Other lane" part: the other chat's
  title, the files it edits, and each file both may touch with the one lane that owns
  it. Let each lane message that one chat to agree who commits what before editing.
  Run the second lane in its own git worktree, opened in its own window, and start it
  with `say --new` from that folder: a test run checks the whole working tree, so in a
  shared one each lane's gate fails on the other's half-finished files.
- Local models implement well but plan and recall less well, so plans, reviews and
  design questions stay with you. Advise a Forge chat when it asks.
- A local engine serves only so many chats at full speed — the number is the engine's
  parallel slot count (`n_parallel` for llama.cpp), and your config rarely says it, so
  ask the owner what it is; one chat beyond that number slows every lane.
- When the Forge lanes are full, hand the next implementation to another CLI agent (for
  example `codex exec` or `agy -p`) in its own git worktree. An extra Forge lane
  is for something very small only. You own a worktree you created: when its
  branch is merged or abandoned, remove it then, not at the end —
  `git worktree remove "<path>"` one call at a time with a timeout of at least
  600 s, then `git branch -d` and `git worktree prune`; never `--force`, and ask
  the owner if it holds uncommitted work.
- Implement yourself only a trivial fix, or when the owner asks you to.
- These rules are for the agent the owner talks to. If another agent handed you the
  task (a Forge chat, or a `codex exec`, `claude -p` or `agy -p` it started), you are the
  implementer: do the work yourself. Ask that agent before you open or message a Forge
  chat, start another agent, or load or stop a model. When you cannot ask, skip the
  operation and say so in your report.

**State, as Forge recorded it when this section was written:** __FORGE_MESH_STATE__
Config: `__FORGE_CONFIG__`. `agent_bus: { enabled: false }` there stops agents from
messaging Forge; `control_server.enabled` is what the client connects to. The
settings that say what an agent may do live in `~/.forge/policy.yaml`, which no
agent may write, and a policy key — or a model naming its own `start_command` —
left in the config file above makes Forge refuse to load it. Moving them is the
owner's command, `Forge: Move security settings to policy.yaml`, not yours.

Approval rules are separate from permission settings. A card's **Allow for this
chat** button remembers only the displayed action for that conversation;
`/approvals` lists its rules and matching project rules, and `/approvals reset`
clears only that chat's remembered rules. **Always in this project** is an owner
button that writes `approvals.always` through Forge; it is not a tool, and no
agent tool can write `policy.yaml`. If the file is locked, the project rule is
not saved and the approval stays chat-only. Scheduled jobs
have no card and use only `approvals.jobs.<id>.allow`; an unmatched refusal names the exact policy
line, so report it to the owner instead of retrying. The owner may set
`permissions.approval_timeout_minutes`: a new install ships 10 minutes, and a
config with no key still waits forever.

This section belongs to Forge: keep your own rules outside these two comment lines, and
to remove the note delete everything between them. Forge refreshes this section when its
own text changes, and never re-adds it once you have deleted it; to put it back, run
**Forge: Set Up Agent Note**.
