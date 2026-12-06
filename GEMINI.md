# GEMINI.md — Forge (Antigravity Supervisor Guide)

Antigravity auto-loads `AGENTS.md` (which may truncate) and does **not** auto-load `CLAUDE.md`. Read the relevant `CLAUDE.md` section on demand before acting in that area:

- **Division of labour & brief rules:** `CLAUDE.md` § `## Division of labour (owner, 2026-10-28)` — Antigravity plans, briefs, and reviews; Forge Strata (`strata-flashnext-unsloth-iq2xs-multi-mtp`, max 2 parallel lanes) implements mechanical, fully specified work; complex refactors go to Codex or an isolated Antigravity subagent when Codex is out of quota.
- **Plan docs & ledger (CI enforced):** `CLAUDE.md` § `## Plan Docs: the state × lifecycle ledger` — every plan in `docs/plans/` carries `## State × lifecycle ledger` (all cells filled) and `## Acceptance criteria`.
- **Quality gates & push hygiene (CI enforced):** `CLAUDE.md` § `## Code Quality Gates` and § `## Push Hygiene (before every push)`. One `npm run ci` at a time (`scripts/ci-lock.mjs`). Never raise a baseline/ceiling fixture or pass `--no-verify`; write deterministic tests (`vi.waitFor` / fake timers, no tight `setTimeout`). Every commit ends with `Co-Authored-By: Forge <forge@evolvlabs.dev>`.
- **No fallbacks & tool errors:** `CLAUDE.md` § `## No Fallbacks Unless Requested` and § `## Tool errors: fix the cause (owner, 2026-11-09)`.
- **Messaging Forge / Strata / peers:** activate the `forge-agent-bus` skill (`~/.agents/skills/forge-agent-bus/SKILL.md`). Always run `~/.forge/agent-bus/forge.sh` through Git Bash (`C:\Program Files\Git\bin\bash.exe`), never bare `bash` (WSL).
- **Shared worktree:** check `git status` and `forge.sh who` before editing; never `git add -A` or touch files owned by a busy lane.
- **Parallel CLI agents & worktrees:** CLI agents (Codex, `agy`) running alongside go in their own git worktree, and whoever creates a worktree removes it (`CLAUDE.md` § `## Git Worktrees — the creator removes them`).
