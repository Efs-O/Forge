# Documentation index

Every document this repository tracks, in one place. `test/unit/DocsIndex.test.ts`
fails when a tracked file under `docs/` is missing here, when a file listed here is
not tracked, or when a `!docs/` line in `.gitignore` admits nothing.

Reports, reviews, audits, investigations, one-off plans, validation logs, ADRs,
dated benchmark write-ups, design mockups and live reports are not tracked: they
describe finished work, and git history is the record (owner, 2026-12-05). They
stay on disk where they were written.

## Architecture

- [ARCHITECTURE.md](ARCHITECTURE.md) — how the host process, the webviews and the
  message bridges fit together, with the layer map.
- [OWNERS.md](OWNERS.md) — single point of truth: which file owns which concern.
- [LOCAL_MODEL_OPTIMIZATIONS.md](LOCAL_MODEL_OPTIMIZATIONS.md) — what Forge does at
  runtime to make a 20–30B model usable on one consumer GPU, and the file that owns each.
- [SHARED_RUNTIME.md](SHARED_RUNTIME.md) — how one llama-server is shared across
  windows, the token counter, and the setting that does not do what you expect.
- [TOOL_COVERAGE.md](TOOL_COVERAGE.md) — generated tool-by-tool coverage matrix.

## User guides

- [COMMANDS.md](COMMANDS.md) — every command Forge contributes to the VS Code palette.
- [JOBS.md](JOBS.md) — persistent agent jobs: the guide and the manual test plan.
- [MEDIA.md](MEDIA.md) — local video and music generation setup.
- [AGENT_BRIDGE.md](AGENT_BRIDGE.md) — cross-machine agents between two paired installs.
- [REMOTE_CONTROL.md](REMOTE_CONTROL.md) — remote control from a messaging provider:
  security model, pairing, commands and queue behaviour.
- [TELEGRAM_QUICKSTART.md](TELEGRAM_QUICKSTART.md) — the shortest path to talking to
  Forge from Telegram.
- [BROWSER_DESKTOP_TOOLS.md](BROWSER_DESKTOP_TOOLS.md) — browser and desktop tools:
  what a new install turns on, and how to turn either off.
- [DELEGATION.md](DELEGATION.md) — local delegation and the external CLI agents.

## Agent and tool notes

- [AGENT_TOOL_TRAPS.md](AGENT_TOOL_TRAPS.md) — root causes behind tool faults already
  fixed, so the next tool does not repeat them.
- [FORGE_TOOL_BUGS.md](FORGE_TOOL_BUGS.md) — the live queue of tool faults agents hit.
- [CODING_TIPS.md](CODING_TIPS.md) — this repository's one-line mistake table, the
  half of it injected into every agent prompt.
- [CODEX_MODEL_SELECTION.md](CODEX_MODEL_SELECTION.md) — how `ask_agent` asks for a
  model and effort, and how existing sessions are found and reused.

## Operations

- [README.md](README.md) — this index.
- [WORKSPACE_FORENSICS.md](WORKSPACE_FORENSICS.md) — the occasional lookups that do
  not belong in the system prompt of every request.
- [LLAMACPP_INSTALL.md](LLAMACPP_INSTALL.md) — installing a new llama.cpp build.
- [LLAMACPP_UPDATE.md](LLAMACPP_UPDATE.md) — the automatic job and the manual
  procedure for moving Forge onto a newer llama.cpp.
