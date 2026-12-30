# Forge architecture

Forge is a VS Code extension: a host process (`src/`, bundled by esbuild into
`dist/extension.js`) and its webviews. The chat sidebar is a React app
(`webview-ui/src/`) that talks to the host only through the typed message
bridge, `src/sidebar/messageBridge.ts`. The Model Manager is a second React
panel with its own message types (`src/sidebar/modelManager/messages.ts`), and
the Monitor panel (`src/monitor/MonitorPanel.ts`) is a vendored, non-React
page. `playwright-core` and the `pdf.js` worker are not bundled: esbuild copies
them beside the bundle (`esbuild.config.mjs`).

This file covers the layers, what CI enforces, and design decisions that were
considered and dropped. For which file owns each concern, see
[`docs/OWNERS.md`](OWNERS.md).

## Visual overview

For an interactive file- and folder-level import map of the codebase, run
`npm run arch:graph` (`scripts/arch-graph.mjs`) to generate an offline HTML
graph at `.forge/tmp/arch-graph.html`.

### End-to-end turn pipeline

```mermaid
flowchart LR
  subgraph Inputs["Inputs"]
    WV["Webview (webview-ui/src/)"]
    TG["Telegram (RemoteRuntime / TelegramChannel)"]
    BUS["Agent Bus (ControlServer / forge.sh)"]
  end

  subgraph Host["Host Pipeline"]
    SP["SidebarProvider (src/sidebar)"]
    SEND["SendPipeline"]
    AL["AgentLoop"]
    TCL["ToolCallingLoop (src/agent)"]
  end

  subgraph Model["Model Dispatch"]
    CC["ChatClient (src/llm)"]
    OAI["OpenAIClient"]
    OLL["OllamaNativeClient"]
    ENG["DirectBackend (llama-server) / Ollama / Cloud"]
  end

  subgraph Tools["Tool Execution"]
    TD["ToolDispatch (src/sidebar/toolDispatch)"]
    TAS["ToolApprovalService (policy.yaml)"]
    CS["CheckpointStack (Keep/Undo)"]
    TDIR["Tools (src/tools/*)"]
  end

  WV --> SP
  TG --> SP
  BUS --> SP
  SP --> SEND --> AL --> TCL

  TCL --> CC
  CC --> OAI --> ENG
  CC --> OLL --> ENG

  TCL --> TD
  TD --> TAS --> TDIR
  TD --> CS --> TDIR
```

### Process & trust-boundary map

```mermaid
flowchart TB
  subgraph VSCode["VS Code Process"]
    EXT["Extension Host (dist/extension.js)"]
    WEB["React Webviews (webview-ui/, Model Manager)"]
    SEC["VS Code SecretStorage (API keys)"]
    EXT <-->|"Typed message bridge"| WEB
    EXT --- SEC
  end

  subgraph Trust["Host Policy"]
    POL["~/.forge/policy.yaml (edits behind a card)"]
    EXT -.->|"reads"| POL
  end

  subgraph Loopback["Loopback HTTP Servers (127.0.0.1)"]
    CTRL["ControlServer"]
    OPT["Optional: ModelStarterServer / CloudRelayServer / AgentBridgeServer"]
    EXT --- CTRL
    EXT --- OPT
  end

  subgraph Tailnet["Remote Access (opt-in)"]
    TS["tailscale serve (tailnet ACL)"]
    OPT <--> TS
  end

  subgraph External["External Processes"]
    LLAMA["llama-server / sd-server"]
    CLI["CLI agents (claude / codex / copilot / agy)"]
    EXT <--> LLAMA
    EXT <--> CLI
  end
```

## Top-level folders of `src/`

| Folder | Owns |
| --- | --- |
| `src/sidebar/` | The host: the sidebar webview provider, conversations, turns, tool dispatch, approvals UI, compaction. The files at its root are the host itself; its subfolders (`approval/`, `compaction/`, `conversation/`, `turn/`, `toolDispatch/`) are groups with direction rules below; `modelManager/` (the Model Manager panel) has no rule yet. |
| `src/agent/` | The tool-calling loop one turn runs (`ToolCallingLoop.ts`, guards, mid-turn inbox). |
| `src/tools/` | Every tool the model can call: schemas, execution, result text, permission metadata. |
| `src/approval/` | Approval-key grammar and the per-chat and policy approval rules. |
| `src/llm/` | LLM dispatch (`ChatClient.ts` routes to the OpenAI-compatible or native Ollama client), cloud providers and the cloud relay. |
| `src/backend/` | Model engines and the servers around them: `DirectBackend.ts` runs the chat `llama-server`, `EmbeddingBackend.ts` the embedding one and `SdServerBackend.ts` `sd-server`, all spawned through `llamaProcess.ts`; the backend pool; the loopback control server with its routes; and `ModelStarterServer.ts`, which lets a laptop start desktop models over the tailnet. |
| `src/config/` | `config.yaml` and `policy.yaml`: Zod schemas, loading, migration, writing. |
| `src/agentMesh/` | The agent bus: `forge.sh`, links between Forge chats and CLI agent sessions, exchanges, the cross-machine bridge, and the per-repository agent message board (`board/`: store, post and read rules, the panel). |
| `src/cliAgents/` | Local CLI agents (Claude, Codex, Copilot, Antigravity; `src/cliAgents/adapters/`): delegated tasks, and whole chats run by a CLI (`CliChatRunner.ts`). |
| `src/remote/` | The Telegram transport (the only one; a fake one exists for tests), remote approvals, hand-off between windows. |
| `src/jobs/` | Scheduled jobs, their store, outbox and delivery. |
| `src/checkpoint/` | Per-turn checkpoints and Keep/Undo. |
| `src/chat/` | Chat-level helpers shared by the host and remote: titles, errors, model picker entries, limits. |
| `src/sessions/` | Session log rows, cursors and request statistics. |
| `src/memory/` | Workspace memories stored as files. |
| `src/search/` | Code index and embeddings. |
| `src/skills/` | Skill discovery and loading. |
| `src/documents/` | Reading DOCX, PDF, PPTX and XLSX; exporting DOCX and PDF. |
| `src/media/` | Image and media jobs, including remote media over the relay. |
| `src/voice/` | Speech input and output. |
| `src/monitor/` | The monitor panel (GPU, CPU, llama-server metrics). |
| `src/system/` | System report, power and wake control. |
| `src/vscode/` | VS Code integration: status bars, the agent-bridge window runtime, activation pieces. |
| `src/util/` | Small shared helpers: paths, atomic writes, leases, token estimates, diffs. Not a leaf: some import `vscode`, `src/tools/` or `src/cliAgents/` (`logger.ts`, `WorkspacePaths.ts`, `processSpawn.ts`, `workFolderValidation.ts`). |
| `src/benchmark/` | The benchmark harness. Nothing in production imports it, so it is tree-shaken out of the bundle. |
| `src/extension.ts` | `activate()` / `deactivate()`. |
| `src/uninstall.ts` | The uninstall hook bundle. |

## A turn, end to end

1. `src/sidebar/SidebarProvider.ts` receives the user's message from the
   webview; `src/sidebar/SendPipeline.ts` queues it and starts the turn.
2. `src/sidebar/AgentLoop.ts` builds the request and runs
   `src/agent/ToolCallingLoop.ts`, which calls the model through
   `src/llm/ChatClient.ts`.
3. Each tool call goes through `src/sidebar/toolDispatch/ToolDispatch.ts`.
   A gated call asks `src/sidebar/approval/ToolApprovalService.ts`, which
   shows a card or answers from the chat, project or policy rules.
4. Before a write, `src/checkpoint/CheckpointStack.ts` snapshots the file, so
   the turn's changes can be kept or undone.

## Trust boundaries

- **Permissions an agent cannot widen alone.** Security settings live in
  `~/.forge/policy.yaml`, outside every workspace; an agent may change it only
  through `edit_file`, behind an approval card (`src/config/PolicyLoader.ts`).
- **Secrets.** API keys live in VS Code SecretStorage, never in `config.yaml`.
- **Exfiltration.** A chat that has read a secret or taken in untrusted
  content is marked, and the fetch and outbound tools then ask first
  (`src/tools/exfilTaint.ts`).
- **Untrusted content.** A tool whose result comes from outside (a fetched
  page, every MCP tool: `src/tools/mcpBridge.ts`) declares `untrustedResult`,
  which sets that mark.

## Windows and machines

Several VS Code windows can run Forge at once. They share engines through
`src/backend/SharedRuntimeRegistry.ts`, and one window at a time holds the
Telegram transport through a lease (`src/remote/RemoteTransportLease.ts`).

Every HTTP server Forge runs binds `127.0.0.1`:

- `src/backend/ControlServer.ts`: the control API the agent bus and scripts use.
- `src/backend/ModelStarterServer.ts`, `src/llm/CloudRelayServer.ts` and
  `src/agentMesh/bridge/AgentBridgeServer.ts`: off by default. When enabled,
  they are reachable from another machine only through `tailscale serve` and
  the tailnet ACL (`src/backend/TailnetListener.ts`).

## Import direction

Cycles are refused across the whole of `src/`, and these direction rules hold
on static, dynamic and `require()` edges (`npm run check:cycles`,
`scripts/check-cycles.mjs`). Each exception is a dependency someone read and
allowed, with its reason. The list below is generated from that script; run
`node scripts/gen-architecture-layers.mjs` after changing a rule.

<!-- layers:begin (generated by scripts/gen-architecture-layers.mjs) -->
- `src/tools/` may not import `src/sidebar/`: the host uses the tools, never the reverse.
- `src/remote/` may not import `src/sidebar/`: remote drives the host through its facade, never its internals.
- `src/sidebar/compaction/` may not import `src/sidebar/`: compaction is a service the host calls; it reaches the host only through the files named here.
  - allowed: `src/sidebar/compaction/`: the group imports itself.
  - allowed: `src/sidebar/PromptRun.ts`: the summary call runs through the host prompt runner (runPrompt), and its options and PromptIncompleteError are declared there.
  - allowed: `src/sidebar/conversation/sessionPersistence.ts`: TOOL_INTERRUPTED_RESULT, the sentinel that marks an interrupted tool call while the ledger classifies what the agent did.
  - allowed: `src/sidebar/imageParts.ts`: textWithImageNotes, which renders a message with a note per image for the summarizer transcript and the kept user messages.
  - allowed: `src/sidebar/conversation/transcriptTail.ts`: bumpTranscriptEpoch, which marks the transcript as rewritten when a compaction replaces messages, so the panel drops its cached rows.
  - allowed: `src/sidebar/ContextBudgetPublisher.ts`: DEFAULT_AUTO_COMPACT_AT, the shared auto-compact threshold the mid-turn trigger compares against.
  - allowed: `src/sidebar/conversation/displayNotices.ts`: appendDisplayNotice, the durable "Conversation compacted at ..." row a committed compaction leaves in the display transcript (a leaf with type-only imports).
- `src/sidebar/approval/` may not import `src/sidebar/`: the approval service is called by the host and never reaches back into it.
  - allowed: `src/sidebar/approval/`: the group imports itself.
- `src/sidebar/conversation/` may not import `src/sidebar/`: the conversation store is called by the host; it reaches the host only through the files named here.
  - allowed: `src/sidebar/conversation/`: the group imports itself.
  - allowed: `src/sidebar/approval/`: resetConversationTabApprovals, which clears the pending approval cards a closing or switching tab leaves behind.
  - allowed: `src/sidebar/compaction/`: retainLiveMemoryKeys, the memory keys a closing tab must keep, and compactionPersistedSchema, the compaction shape embedded in a persisted conversation body.
  - allowed: `src/sidebar/imageParts.ts`: fenceTextAttachment wraps a pasted text attachment for the transcript, and stripImageParts drops image parts from the slim persisted form.
  - allowed: `src/sidebar/checkpointStats.ts`: checkpointReadyMessage, the Keep/Undo affordance reposted when a chat with pending changes returns.
  - allowed: `src/sidebar/gateEventLog.ts`: buildGateRefusalRow and GateEventRow, the approval-card rows the session log writes.
  - allowed: `src/sidebar/evictionGate.ts`: the eviction rule itself — evictionBlockers, isConversationEvictable, retentionBlockState and remoteEvictionSignals — so gathering the signals and deciding what they mean stay one file each.
  - allowed: `src/sidebar/chatProvenance.ts`: chatRowView, withOriginChannel and ChatProvenance, the origin-channel badges a history or search row carries.
  - allowed: `src/sidebar/toolSummary.ts`: extractToolDetail, the tool-call detail the webview shows on a transcript row.
  - allowed: `src/sidebar/pinSchemas.ts`: codingTipsPinSchema and forgeInstructionsPinSchema, the pinned-instruction shapes the conversation schema embeds; they stay in this leaf module so the pin modules do not cycle back through sessionTypes.
  - allowed: `src/sidebar/planStatus.ts`: PLAN_STATUSES and canonicalPlanStatus, which validate the plan status a conversation persists.
- `src/sidebar/turn/` may not import `src/sidebar/`: a turn is run by the host; it reaches the host only through the files named here.
  - allowed: `src/sidebar/turn/`: the group imports itself.
  - allowed: `src/sidebar/compaction/`: compactionWindowStart and applyCompactionWindow, the window boundary the two prompt pins compare against and the messages a turn sends get cut to, plus formatCompactionResumeNote and CompactionState, the note a compaction leaves for the next turn.
  - allowed: `src/sidebar/modelManager/`: recordModelUsage, which files the token counts of a CLI turn into the per-model usage tracker.
  - allowed: `src/sidebar/toolSummary.ts`: extractToolDetail and activityToolName, the tool-call detail and activity label a turn posts alongside its tool rows.
  - allowed: `src/sidebar/conversation/displayDiffRecords.ts`: recordDisplayDiff, which stores the display diff of a file-changing tool call and bumps the transcript epoch when it lands before the last message.
  - allowed: `src/sidebar/transcriptMutations.ts`: applyToolCalls and applyUsage, which fold a round of tool results and token usage into the transcript, and UserPromptOptions, the trusted-input provenance next-prompt eligibility reads.
  - allowed: `src/sidebar/checkpointStats.ts`: checkpointReadyMessage, the Keep/Undo affordance reposted when a provider turn ends on a chat with pending checkpoint changes.
  - allowed: `src/sidebar/pinSchemas.ts`: codingTipsPinSchema and forgeInstructionsPinSchema, the shapes a chat stores its pinned tips and FORGE.md text in.
  - allowed: `src/sidebar/imageParts.ts`: ageOutImageParts and stripImageParts, which drop aged-out images from the window a turn sends, and countImageParts with countReloadDroppedImages, which count them for the notice the user gets.
  - allowed: `src/sidebar/backgroundExitNotice.ts`: runningBackgroundExecutionsNotice, the warning a turn posts before it closes while background executions are still running.
  - allowed: `src/sidebar/chatClanker.ts`: chatClankerOn, read by the prompt-head snapshot so a turn records whether Clanker was on for its chat.
  - allowed: `src/sidebar/toolCallProgress.ts`: toolCallProgressMsg, the progress row a running tool call streams to the webview.
- `src/sidebar/toolDispatch/` may not import `src/sidebar/`: tool dispatch is run by the host loop; it reaches the host only through the files named here.
  - allowed: `src/sidebar/toolDispatch/`: the group imports itself.
  - allowed: `src/sidebar/approval/`: the approval seam: approvalCallOptions assembles the options of the card a gated call opens, describeDelete builds the text of a delete card, evaluateToolApproval and readToolApprovalMetadata decide the call, and toolApprovalOutcome turns the answer into the refusal text, the grant note and the policy-denied refusal.
  - allowed: `src/sidebar/conversation/sessionQuestionRecords.ts`: rememberQuestionRecord, the display-only record of an answered ask_user that the session store keeps beside the conversation and off the transcript.
<!-- layers:end -->

## What CI guarantees

`npm run ci` (`scripts/ci-lock.mjs` then `ci:steps`) runs every step below.
A push needs a green run recorded for the exact tree: the lock holder records it
(`scripts/ci-lock.mjs --ci-pass`, see `scripts/record-ci-pass.mjs`) only after the chain exits 0.

| Rule | Enforced by |
| --- | --- |
| TypeScript `strict` for the extension and the webview; `exactOptionalPropertyTypes` for the extension only | `npm run type-check:ext`, `npm run type-check:webview` (`tsconfig.json`, `webview-ui/tsconfig.json`) |
| No `any` (`@typescript-eslint/no-explicit-any`), no unawaited promises (`@typescript-eslint/no-floating-promises`) | `npm run lint` (`eslint.config.mjs`) |
| At most 450 lines per `.ts` / `.tsx` file, blank lines and comments not counted | `max-lines` in `eslint.config.mjs`, via `npm run lint` |
| No import cycles; the direction rules above | `npm run check:cycles` (`scripts/check-cycles.mjs`) |
| Every `vi.mock` / `vi.importActual` path in `test/` resolves to a file | `npm run check:mocks` (`scripts/check-mocks.mjs`) |
| Every `src/` path named in `docs/OWNERS.md` exists | `npm run check:owners` (`scripts/check-owners.mjs`) |
| No file, export, exported type or dependency that nothing reaches is left behind | `npm run check:dead` (`knip.jsonc`) |
| The static checks above run side by side; type-check and lint are cached, the `check:` scripts are not | `scripts/ci-static.mjs` |
| All tests pass, with coverage floors of 80% statements, 83% lines, 79% functions, 74% branches | `npm run test:coverage` (`vitest.config.mts`) |
| The bundle builds (`--all`, unminified; the release build is `npm run package`), loads, exports `activate` / `deactivate` and resolves its shipped dependencies | `npm run build`, `npm run check:bundle` (`scripts/bundle-load-check.js`) |
| This file's layer list matches the rules, and every path and script it names exists | `test/unit/ArchitectureDoc.test.ts` |
| Every plan in `docs/plans/` has a State × lifecycle ledger with every cell filled (skipped on a clean checkout, where the folder is absent) | `test/unit/PlanLedgerContract.test.ts` |
| One full CI at a time per machine | `scripts/ci-lock.mjs` |

Not part of `npm run ci`:

- `npm run check:push` (`scripts/check-push.mjs`) checks commit subjects,
  release commits and tags, requires the recorded green CI for the tip tree,
  and scrubs machine identifiers. It refuses a non-fast-forward push of `main`
  only when run as the `.githooks/pre-push` hook, which each clone opts into
  (`git config core.hooksPath .githooks`).
- `npm run check:comment-diet` (`scripts/comment-diet-check.mjs`) proves a
  comment-only change is comment-only. Run it by hand.

## Recorded decisions

These were proposed and dropped on purpose. Do not raise them again unless what
they rest on has changed.

- **`conversations.find(` → `findConversation`.** `findConversation` also
  searches archived chats, while the id lookups search open tabs only on
  purpose. Swapping them changes behaviour.
- **Merging `formatDuration`.** The three copies produce three different
  formats on purpose (`4.2 s`, `1m 5s`, `1 h 05 min`).
- **Shared `str` / `num` tool-argument helpers.** The helpers follow three
  different contracts (coerce to `''` / `0`, trim, or return `undefined`). The
  one matching pair is 2 lines, and sharing it would couple the browser and
  desktop tool families.
- **Vision-refusal strings.** The browser tools already share theirs; the
  desktop tools' text is deliberately their own.
- **`if`-chain routers → tables.** Not scheduled. Convert one only when that
  file is being rewritten anyway.
- **Feature breadth.** Accepted as it is (owner, 2026-12-02). Maintainability
  work does not remove features.
- **The host stays at the root of `src/sidebar/`.** The files that match no
  group (`SidebarProvider`, `AgentLoop`, `SendPipeline` and the rest) are the
  host. Splitting them is a later, separate decision.
- **`ForgeHostFacade` stays in `src/sidebar/`.** Tools and remote import it
  type-only, so it creates no runtime edge. Moving it to a new host folder
  would give that folder type imports of about 15 sidebar types. Type-level
  layering is a later decision.

## Comment density

Measured with `npm run comment:report -- src` (a report, not a gate).

| | Comment lines | Share of lines | Large blocks |
| --- | --- | --- | --- |
| Before the comment pass (2026-12-02) | 40,833 | 21.0% | 1,413 blocks, 17,743 lines, in 683 files |
| After the comment pass (2026-12-03) | 31,074 | 16.8% | 662 blocks, 6,561 lines, in 405 files |
