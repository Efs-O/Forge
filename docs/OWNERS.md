# OWNERS.md — Single Point of Truth Map

These are the canonical owners for each concern. Do not duplicate logic across
modules — extend the listed file or split it. Grep before adding any new
constant, type, or function; if you find yourself about to write logic that
overlaps with an existing owner, extend the owner instead.

## Sidebar / UI

| Concern                                              | Owner                                    |
| ---------------------------------------------------- | ---------------------------------------- |
| Extension manifest + contributions                   | `package.json`                           |
| Activation / deactivation sequencing                 | `src/extension.ts`                       |
| Activation phase helpers (environment, memories, sidebar, runtime, config watcher) | `src/vscode/extensionActivation.ts` |
| Webview lifecycle + message bridge entry             | `src/sidebar/SidebarProvider.ts`         |
| SidebarProvider constructor service & panel wiring   | `src/sidebar/sidebarProviderWiring.ts`   |
| SidebarProvider construction options type            | `src/sidebar/sidebarProviderOptions.ts`  |
| Sidebar panel view wiring (options, html, listeners) | `src/sidebar/sidebarViewWire.ts`         |
| Webview message routing                              | `src/sidebar/webviewMessageRouter.ts`    |
| Outbound webview payloads + status metrics           | `src/sidebar/sidebarPayloads.ts`         |
| Session sync timing: slow/large sync warn line (local log only) | `src/sidebar/sessionSyncTiming.ts` |
| Rows the sidebar panel already holds per chat (in-memory; sync leaves them out) | `src/sidebar/sessionSyncRowTracker.ts` |
| Transcript sync tail: tail size, per-chat `transcriptEpoch` and its bump | `src/sidebar/conversation/transcriptTail.ts` |
| File diff attached to its tool row, and the epoch bump it causes | `src/sidebar/conversation/displayDiffRecords.ts` |
| `loadOlderRows` reply: one page of rows before the panel's tail | `src/sidebar/olderTranscriptRows.ts` |
| Transcript view setting parse + validation           | `src/sidebar/activityViewSetting.ts`     |
| Active workspace root + folder-change watch          | `src/sidebar/workspaceInfo.ts`           |
| Once-a-day FORGE opening: when it plays, the day it played | `src/sidebar/forgeOpening.ts`      |
| Webview crash/diagnostic relay to host log           | `src/sidebar/webviewDiagnostics.ts`      |
| Auto vs manual compaction resume policy              | `src/sidebar/compaction/compactionPolicy.ts`        |
| Generation-event session timing                      | `src/sidebar/conversation/sessionTimerWiring.ts`      |
| Pure transcript/usage mutations                      | `src/sidebar/transcriptMutations.ts`     |
| Durable display-transcript notices (appendDisplayNotice, leaf) | `src/sidebar/conversation/displayNotices.ts` |
| Sidebar transcript activity row folding               | `webview-ui/src/activityRows.ts`          |
| Sidebar activity step types and step messages (leaf, breaks the rows↔groups cycle) | `webview-ui/src/activityStep.ts` |
| Sidebar message timestamp formatting                  | `webview-ui/src/messageTimestamp.ts`       |
| Count-up seconds for in-flight labels (hook)         | `webview-ui/src/useSecondsSince.ts` |
| Tool calls still being written (live progress rows)  | `webview-ui/src/pendingToolCalls.ts` (row: `components/PendingToolCallRow.tsx`; host message: `src/sidebar/toolCallProgress.ts`) |
| Sidebar grouped activity view (step runs → groups, recovered failures, long-group gaps) | `webview-ui/src/activityGroups.ts` |
| Sidebar open/closed and folded-tail choices in webview memory | `webview-ui/src/disclosureState.ts` |
| Sidebar transcript follow-the-bottom decision         | `webview-ui/src/scrollFollow.ts`          |
| Sessions panel Open-row order held while the panel is open | `webview-ui/src/openItemOrder.ts` |
| Compact activity step row component (the call row)   | `webview-ui/src/components/ActivityRow.tsx` |
| Folding repeated result lines before display         | `webview-ui/src/toolResultLines.ts`       |
| Images a tool call produced (row + group strip data) | `webview-ui/src/toolImages.ts` (thumbnails, strip, placeholder: `components/ToolThumbnails.tsx`) |
| Grouped activity row component                       | `webview-ui/src/components/ActivityGroup.tsx` |
| Sidebar host->webview event contract                 | `src/sidebar/providerEvents.ts`          |
| Sidebar collaborator construction order | `src/sidebar/sidebarWiring.ts` |
| Sidebar late-bound collaborator box (`refs`, `requireRef`) | `src/sidebar/sidebarWiringRefs.ts` |
| Sidebar AgentLoop configuration (per-round event callbacks) | `src/sidebar/agentLoopWiring.ts` |
| Sidebar context-budget publisher configuration (the three compaction asks) | `src/sidebar/contextBudgetWiring.ts` |
| The one CompactionDeps every sidebar compaction path runs on | `src/sidebar/compactionDepsWiring.ts` |
| Sidebar slash-command handler configuration | `src/sidebar/slashHandlerWiring.ts` |
| Sidebar send-pipeline configuration | `src/sidebar/sendPipelineWiring.ts` |
| The one prompt routing decision: busy chat's inbox, or a new turn | `src/sidebar/promptRouterWiring.ts` |
| Question and approval sinks: who renders and logs a card | `src/sidebar/questionApprovalSinksWiring.ts` |
| Sidebar listeners on the provider's turn events | `src/sidebar/sidebarTurnEventsWiring.ts` |
| Sidebar inbox and elapsed-time tell composition | `src/sidebar/midTurnTellWiring.ts` |
| Conversation eviction gate (signals, refusal labels) | `src/sidebar/evictionGate.ts`            |
| Chat inactivity timestamp, Keep open and nearest-deadline scheduler | `src/sidebar/conversation/ConversationRetentionScheduler.ts` |
| Final eligibility revalidation and persistence-checked idle archive | `src/sidebar/conversation/ConversationTabRetention.ts` |
| Persisted retention fields and compatibility mapping | `src/sidebar/conversation/conversationRetentionState.ts` |
| Retention scheduler and tab construction seam | `src/sidebar/conversation/conversationTabsWiring.ts` |
| Live open-conversation IDs for webview hydration | `src/sidebar/liveConversationIds.ts` |
| Draft-discard confirmations for Close/Delete | `src/sidebar/conversation/conversationDraftDisposition.ts` |
| Conversation eviction signals, gathered from named sources | `src/sidebar/conversation/conversationEvictionSignals.ts` |
| Webview queue/draft retention state (including hydration unknown) | `src/sidebar/evictionGate.ts` |
| Live streamed-token estimate (status bar)            | `src/sidebar/LiveStreamMeter.ts`         |
| Host facade construction (remote/extension seam)     | `src/sidebar/sidebarFacadeWiring.ts`     |
| What the host facade forwards to (its construction contract) | `src/sidebar/hostFacadeDeps.ts`   |
| The host facade's role interfaces (what each consumer may ask the host for) | `src/sidebar/hostFacadeRoles.ts` |
| Ctx bar, HalluMeter bridge, thresholds               | `src/sidebar/ContextBudgetPublisher.ts`  |
| Per-request usage effects (token bar, output budget, cache stats) | `src/sidebar/turn/requestUsageReporting.ts` |
| Chat create/switch/close/restore and capacity behavior | `src/sidebar/conversation/ConversationTabs.ts` |
| Tab-action contracts: the deps bag, the active-switch listener and the switch relay | `src/sidebar/conversation/conversationTabsContracts.ts` |
| Resetting approval rules on open or archived conversation tabs | `src/sidebar/approval/ConversationTabApprovals.ts` |
| Reposting a pending checkpoint affordance when a tab returns | `src/sidebar/conversation/ConversationTabCheckpoints.ts` |
| Checkpoint actions (Review, Undo, Keep) and what Undo tells the model | `src/sidebar/checkpointActions.ts` |
| Transcript notes for what the user did to the last turn (Undo, stop) | `src/sidebar/turn/turnEndNotes.ts` |
| A tab's model VRAM release (switch, close, `/unloadModel`) | `src/sidebar/conversation/TabModelRelease.ts` |
| Chat-cap refusal wording (`chatCapMessage`) | `src/sidebar/conversation/sessionTypes.ts` |
| Hidden conversation notifications (the finish notice's `command:` link target is registered here, not in `contributes.commands`, because the reveal order it needs lives here) | `src/sidebar/hiddenChatAlerts.ts` |
| Background process exit notice + end-of-turn still-running notice text | `src/sidebar/backgroundExitNotice.ts` |
| Shared typed/background/tool prompt delivery router | `src/sidebar/backgroundExitNotice.ts` |
| Tool-authored prompt entry into the shared router | `src/sidebar/SidebarProvider.ts` |
| Send admission: conversation choice, busy refusal, model resolution, chain reservation | `src/sidebar/SendPipeline.ts` |
| The two send refusal strings a remote caller answers back to the handset | `src/chat/chatErrors.ts` |
| Running a reserved chain: turn loop, continuations, tell disposition, end-of-turn wake | `src/sidebar/sendChainExecution.ts` |
| Per-conversation chain-settled listeners + worker-chat end-of-turn wake | `src/chat/workerChatWake.ts` |
| Per-conversation session-log lifecycle, event routing and cursor flush | `src/sidebar/conversation/SessionLogCoordinator.ts` |
| One-time repair of who started each saved chat, for the bodies older builds wrote without it | `src/sidebar/conversation/provenanceRepair.ts` |
| Folding that repaired provenance back into the chats this window has already loaded | `src/sidebar/conversation/loadedProvenance.ts` |
| /reindex progress interaction                        | `src/sidebar/reindexCommand.ts`          |
| Primary turn + streaming lifecycle                   | `src/sidebar/AgentLoop.ts`               |
| Contact-prompt capacity gate (ready-slot reservation) | `src/sidebar/contactPrompt.ts`          |
| Shared Strata status read and serving-slot capacity    | `src/backend/strataStatus.ts`            |
| A conversation's resolved model + its engine origin    | `src/chat/conversationModel.ts`   |
| TurnServices object assembly (ctor extraction)       | `src/sidebar/turn/turnServicesAssembly.ts`    |
| Out-of-band agent-progress pub/sub (safe dispatch)   | `src/sidebar/AgentProgressBus.ts`        |
| Sidebar attachment access (root URI + open)          | `src/sidebar/attachmentAccess.ts`        |
| Composer draft/attachment retention report           | `webview-ui/src/components/InputRow.tsx` + `useConversationDrafts.ts` + `useAttachments.ts` + `webview-ui/src/sessionRetentionMessages.ts` |
| Sidebar session and composer panels | `webview-ui/src/AppPanels.tsx` |
| Per-conversation streaming/cancel state              | `src/sidebar/turn/TurnLifecycle.ts`           |
| Provider question wait suspension and resumption     | `src/sidebar/turn/providerQuestionWait.ts`     |
| Model-endpoint turn: preflight + request             | `src/sidebar/turn/ModelTurn.ts`               |
| Cloud-or-local dispatch for one provider turn, with the cancelled turn's stop reason | `src/sidebar/turn/providerTurnDispatch.ts` |
| A finished turn's outcome: incomplete marks and the owner-facing notices | `src/sidebar/turn/turnOutcomeReporting.ts` |
| The once-per-turn prompt-head snapshot (Layer C, its side effects in order) | `src/sidebar/turn/turnPromptSnapshot.ts` |
| A turn's live output: stream callbacks, meters and progress | `src/sidebar/turn/turnStreamHandlers.ts` |
| A turn's tool list and its text-call definitions     | `src/sidebar/turn/turnToolDefinitions.ts`      |
| What this turn's model can do and may do: probe, warnings, trackers | `src/sidebar/turn/turnModelPreflight.ts` |
| Which tools this turn offers, with what limits, and to whom | `src/sidebar/turn/turnToolSurface.ts` |
| This turn's message builder: the prompt head once, the messages per round | `src/sidebar/turn/turnMessagePreparation.ts` |
| This turn's bound tool dispatch: activity rows, plan/diff writers, answer mirror | `src/sidebar/turn/turnToolDispatch.ts` |
| Vision-only turn preflight and its owner-facing refusal | `src/sidebar/turn/turnPreflight.ts` |
| Vision gate: single source of truth (advertise + refuse) | `src/sidebar/turn/visionGate.ts`    |
| Model-facing message preparation for a turn (window, images, system prompt, turn context, tool-result excerpts) | `src/sidebar/turn/prepareModelTurnMessages.ts` |
| Context-trim policy and per-conversation hysteresis state | `src/agent/toolResultContext.ts` |
| Per-round chat request assembly (native vs fallback tools, thinking kwargs, sampling, output cap) | `src/agent/buildRoundRequest.ts` |
| Tool-calling loop input and result contracts | `src/agent/toolCallingLoopTypes.ts` |
| Once-per-run nudge when a round's answer is unparsed tool-call markup | `src/agent/brokenToolCallMarkup.ts` |
| The two stop checks at the loop seam: a gate ran if code changed, and no leftovers list | `src/agent/stopChecks.ts` |
| One turn's evidence for the stop checks: the paths it mutated and the commands it ran | `src/agent/turnEvidence.ts` |
| Local backend startup turn                           | `src/sidebar/turn/ProviderTurn.ts`            |
| Cloud provider turn: token resolve and direct API call | `src/sidebar/turn/cloudProviderTurn.ts` |
| Turn served by a local CLI agent                     | `src/sidebar/turn/CliTurn.ts`                 |
| One-shot prompt (compaction, /review)                | `src/sidebar/PromptRun.ts`               |
| Thinking kwargs, strip, template context             | `src/sidebar/turn/turnModelBehavior.ts`       |
| Collaborator set handed to turn modules              | `src/sidebar/turn/turnServices.ts`            |
| Confirmation FIFO, the per-chat Clanker flag's live copy and its announcement | `src/sidebar/approval/ToolApprovalService.ts` |
| First pending approval event for a conversation (read-through selection) | `src/sidebar/approval/approvalEventLookup.ts` |
| Approval key and policy details passed to the confirmation queue | `src/sidebar/approval/approvalCallOptions.ts` |
| Plain-language approval-card offer text | `src/sidebar/approval/approvalMessages.ts` |
| `/approvals` listing and reset command | `src/sidebar/approval/approvalSlashCommands.ts` |
| What a non-user approval means (outcome shape, decline text, denial errors) | `src/sidebar/approval/toolApprovalOutcome.ts` |
| The approval card contract (request/resolved events, sink, the confirmRequest message) | `src/sidebar/approval/toolApprovalEvents.ts` |
| Which chats have read a secret (the flag a later fetch pays for) | `src/tools/exfilTaint.ts` |
| Unattended conversation registry                      | `src/chat/unattendedConversations.ts` |
| Agent question: local box + remote answer            | `src/sidebar/UserQuestionService.ts`     |
| Question numbering, reply parsing, answer format     | `src/util/questionAnswers.ts`            |
| Shared question option selection rules | `src/util/questionPicks.ts` |
| `ask_user` schema and tool handoff | `src/tools/askUserTool.ts` |
| System browser launch for `open_url_in_browser` | `src/tools/systemBrowser.ts` |
| Agent notification: toast + remote fan-out           | `src/sidebar/UserNotificationService.ts` |
| Per-turn notification budget (the burst cap and the quiet reset) | `src/chat/notifyLimits.ts` |
| Model residency polling timer                        | `src/sidebar/ResidencyPoller.ts`         |
| Timed pause for the agent loop                       | `src/tools/waitTool.ts`                  |
| Model-set elapsed-time check-in tool                 | `src/tools/setCheckinTool.ts`            |
| Linked-agent question ceiling and report handoff      | `src/agentMesh/bus/liveSessionLimit.ts`       |
| LSP read operations + strict `code_intel` dispatch   | `src/tools/codeIntelTool.ts`             |
| LSP code-action read/write handler                   | `src/tools/codeActionTools.ts`            |
| Guarded apply + save of a language-server WorkspaceEdit | `src/tools/workspaceEditApply.ts`     |
| Filesystem-miss error text for tools                 | `src/tools/pathErrorHint.ts`             |
| Pure filesystem-miss error text                      | `src/tools/pathMissText.ts`              |
| The one wording for "no remote chat is watching this turn", with the path it is still on disk at | `src/tools/noRemoteChatText.ts` |
| Owner-only write roots and open memory/skill exceptions | `src/tools/ownerPaths.ts` + `src/tools/ownerPathsOpen.ts` |
| Owner-only wall applied to a shell command line (which token writes, which `cd`-moved folder, which `>`) | `src/tools/ownerPathsShell.ts` |
| Owner-only wall attached to a file tool (`refuseBeforeApproval` + handler, before any card) | `src/tools/ownerPathsWriteGuard.ts` |
| Recycle-bin refusal diagnosis + short-lived path cache | `src/tools/trashRefusal.ts`             |
| Argument names a model reached for that a tool does not declare (rewrites + refusal hints) | `src/tools/argumentAliases.ts` |
| Typed readers for a tool's named arguments (string, number, boolean, string array) | `src/tools/toolArgs.ts` |
| Tool call execution + result formatting              | `src/sidebar/toolDispatch/ToolDispatch.ts`            |
| The one file's diff card after a write (before/after content, hunks, new/deleted) | `src/sidebar/toolDispatch/postFileDiff.ts` |
| Early refusals that stop a tool call before approval (cancelled, bad args, unknown/withheld tool, budget) | `src/sidebar/toolDispatch/toolCallPreflight.ts` |
| Who must approve a call, direct or redirected: chat rules first, then the queue | `src/sidebar/toolDispatch/callApproval.ts` |
| The notes a finished run carries back with its result (path/JSON repairs, the approval wait) | `src/sidebar/toolDispatch/toolCallRunNotes.ts` |
| A finished call's webview row: label, capped text, touched file, auto-open | `src/sidebar/toolDispatch/toolResultPosting.ts` |
| What a call that ran leaves in the trackers: streak reset, untrusted mark, file-change reminder | `src/sidebar/toolDispatch/toolCallEffects.ts` |
| Approval gate inputs and verdict for one tool call (shared by serial dispatch and parallel-read preflight) | `src/sidebar/approval/toolApprovalEvaluation.ts` |
| Tool dispatch context and result-message types/helpers | `src/sidebar/toolDispatch/toolDispatchTypes.ts`       |
| Ordered batching of independent read-only tool calls | `src/sidebar/toolDispatch/ToolDispatchParallel.ts`     |
| Grouping consecutive web fetches by distinct host    | `src/sidebar/toolDispatch/toolDispatchWebGroup.ts`      |
| Retired + unknown tool-name answers                  | `src/sidebar/toolDispatch/retiredTools.ts`            |
| Delete approval preview and bounded inventory        | `src/sidebar/approval/deletePreview.ts`           |
| Conversation CRUD pure ops                           | `src/sidebar/conversation/ConversationOps.ts`         |
| Slash command dispatch                               | `src/sidebar/SlashCommandHandler.ts`     |
| `/link` session picker (Claude registry, Codex thread list, by-hand fallback) | `src/sidebar/linkAgentPicker.ts` |
| `/chatMode` model picker and choice descriptions      | `src/sidebar/chatModeCommand.ts`          |
| `/checkin` reminder input box and its value check    | `src/sidebar/checkinReminderCommand.ts`  |
| `/init` (`/initForge`) agent turn that fills in FORGE.md | `src/sidebar/initForgeCommand.ts`      |
| Compaction: entry point, phase order, attempt close-out | `src/sidebar/compaction/CompactionService.ts` |
| Compaction cut point + the budget facts measured with it | `src/sidebar/compaction/compactionCutPlan.ts` |
| Compaction summarize request, floor-mode retry, and the busy bracket around them | `src/sidebar/compaction/compactionStageRun.ts` |
| Applying a compaction summary: fit the text, check it shrinks, write it in | `src/sidebar/compaction/compactionApply.ts` |
| One compaction attempt's mutable state + its terminal log row | `src/sidebar/compaction/compactionAttemptState.ts` |
| Compaction host-context assembly (preserved facts + candidate state) | `src/sidebar/compaction/compactionHostContext.ts` |
| Compaction between rounds of a running turn (policy) | `src/sidebar/compaction/midTurnCompaction.ts`       |
| Summary prompt text + summary validation             | `src/sidebar/compaction/compactionPrompt.ts`        |
| Summarizer transcript formatting + input shedding    | `src/sidebar/compaction/compactionSummarySource.ts` |
| One compaction summarize stage (host fit → summary; floor-mode retry runs it twice) | `src/sidebar/compaction/compactionStage.ts` |
| Compaction attempt hold/rearm + suppressed-attempt log row | `src/sidebar/compaction/compactionAttemptPolicy.ts` |
| Compaction attempt log rows (`compaction_attempt`)   | `src/sidebar/conversation/SessionLogger.ts`           |
| Compaction log row entry contracts                   | `src/sidebar/compaction/compactionLogTypes.ts`      |
| Admission-time auto-compact check                    | `src/sidebar/ContextBudgetPublisher.ts`  |
| Compaction error-to-category mapping (`compactionFailureCategory`) | `src/sidebar/compaction/compactionFailure.ts` |
| Host-fact fit (shed optional, then required to floors) | `src/sidebar/compaction/compactionHostFit.ts`       |
| Compaction service contract types (deps/options)     | `src/sidebar/compaction/compactionServiceTypes.ts`  |
| Summary run, one request, output cap                 | `src/sidebar/compaction/compactionSummaryRunner.ts` |
| Compaction budget math, `planOutput`, prompt fit     | `src/sidebar/compaction/compactionBudget.ts`        |
| Compaction tokenizer selection and per-model counter cache | `src/sidebar/compaction/compactionCounter.ts` |
| Applying the compaction window to a request          | `src/sidebar/compaction/compactionWindow.ts`        |
| Compaction message cost used by window measurement and split selection | `src/sidebar/compaction/compactionWindow.ts` |
| Frozen plan de-duplication and orphan-marker repair | `src/sidebar/turn/turnContextPlanDedup.ts` |
| Host-recorded summary facts (from messages)          | `src/sidebar/compaction/compactionLedger.ts`        |
| Ledger merge, retention cap, omission count          | `src/sidebar/compaction/compactionRecordedState.ts` |
| Agent's last reply carried past a compaction         | `src/sidebar/compaction/compactionLastReply.ts`     |
| Compaction state contract and one-shot resume-note text | `src/sidebar/compaction/compactionTypes.ts` |
| Working-tree snapshot for a compaction               | `src/sidebar/repoSnapshot.ts`            |
| Agent task plan tool + plan rendering                | `src/tools/planTools.ts`                 |
| Plan item bounds (`PLAN_MAX_ITEMS`, `PLAN_ITEM_MAX_CHARS`) | `src/tools/planLimits.ts` |
| Volatile turn context (file, plan, remote, compaction resume note)           | `src/sidebar/turn/turnContext.ts`             |
| Prompt KV-cache reuse stats from `usage`             | `src/llm/promptCacheStats.ts`            |
| Webview HTML builder                                 | `src/sidebar/WebviewBuilder.ts`          |
| Multi-conversation session types + persist           | `src/sidebar/conversation/sessionTypes.ts`            |
| Slim persisted message form (tool turns kept) and its ChatMessage conversion | `src/sidebar/conversation/slimPersist.ts` |
| Agent identity schema (`AgentKind`, `sessionIdSchemas`, `parseAgentIdentity`) | `src/agentMesh/links/agentIdentitySchema.ts` |
| Agent links: one session may hold several chats, current = newest `lastUsedAt` (sole `agentLinks` writer) | `src/agentMesh/links/chatAgentLinks.ts` |
| Per-chat durable agent session records (`agentSessions`, cap 200) | `src/agentMesh/links/chatAgentSessions.ts` |
| Explicit session delivery (`session_id` and `existing_session` `target_id`) | `src/agentMesh/links/explicitSessionDelivery.ts` |
| Linked-agent ask lifecycle and delivery policy | `src/agentMesh/links/askAgentService.ts` |
| The four routes one linked-agent ask takes: live session, panel, headless resume, fresh session | `src/agentMesh/links/askAgentSessionRoutes.ts` |
| The transport half of the ask ladder: live send, panel attempt, headless resume, unlink-and-replace | `src/agentMesh/links/askLinkedTransport.ts` |
| Linked-session liveness: Claude registry + transcript store answer live/stale/missing before the chat asks (threshold `LINKED_SESSION_STALE_MS`) | `src/agentMesh/links/linkedSessionLiveness.ts` |
| The ask_agent route that writes into a linked Antigravity IDE chat: which store to point `agy` at, one writer per chat, and never unlinking an IDE link | `src/agentMesh/links/antigravityIdeAsk.ts` |
| Mid-turn and unfinished-exchange guard before a headless write into an Antigravity IDE conversation | `src/agentMesh/links/antigravityIdeIdleCheck.ts` |
| Process-wide in-flight guard for headless runs keyed by `<agent>:<sessionId>` | `src/agentMesh/links/headlessSessionGuard.ts` |
| Direct session-to-session ask lifecycle (`to_session`) without a Forge chat or link | `src/agentMesh/links/directAgentAsk.ts` |
| Exchange-log rows and live sender delivery the outcomes of one direct ask record | `src/agentMesh/links/directAskRecords.ts` |
| Direct ask target resolution, pre-202 claiming, and sender folder lookup | `src/agentMesh/links/directAgentTarget.ts` |
| Wake a CLI sender that is no longer live with its answer: one-hop headless resume, the retry while it is busy, the superseding verdict row | `src/agentMesh/links/senderWake.ts` |
| What an answer path hands the sender wake (`SenderWakeRequest`), and the answer's first line | `src/agentMesh/links/senderWakeRequest.ts` |
| The agent-to-agent send routes (`relayAgent`, `directAgent`, `steer`) bound to one window | `src/agentMesh/links/agentSendRoutes.ts` |
| Shared retain, record, and live-delivery verdict step for relays and direct asks | `src/agentMesh/links/relayVerdict.ts` |
| Linked-agent ask request shape and its validation (subject/message limits) | `src/agentMesh/links/askAgentRequest.ts` |
| Live linked-session transport contract, the panel-came-up wait, and delivery through a live session | `src/agentMesh/links/liveSessionDelivery.ts` |
| Structured linked-agent outcomes + tool rendering | `src/agentMesh/links/askAgentResult.ts` |
| Agent-to-agent send through linked chats, the steer that withdraws one, and the in-flight relay registry | `src/agentMesh/links/agentToAgentRelay.ts` |
| Sidebar-hosted linked-agent asks + checkpoint/cancel | `src/sidebar/sidebarAgentAsk.ts` |
| Pending background ask_agent exchanges (memory-only registry, cancel, end-of-turn notice) | `src/agentMesh/links/pendingAgentAsks.ts` |
| VS Code panel opening + linked-agent runtime | `src/agentMesh/links/askAgentRuntime.ts` |
| Inbound linked-agent reply: the composition point for the turn events, the batch, and the start-up passes | `src/agentMesh/links/agentReplyLifecycle.ts` |
| Mid-turn reply owner: the replies a running chat claims, settled with its sender's answer as one group (`senderTurnHooks`, `toBusTurnEnd`) | `src/agentMesh/links/agentBusMidTurnReplies.ts` |
| What each linked-agent turn event does with the reply it owes its sender (started notice, finished delivery or retain, cancelled record) | `src/agentMesh/links/agentTurnReplyEvents.ts` |
| The recovery-reply route a finished chat turn answers, and whether that route is kept or cleared | `src/agentMesh/links/recoveryReplySettlement.ts` |
| Start-up passes over unfinished linked-agent replies: pending recovery, and announcing retained answers | `src/agentMesh/links/pendingReplyRecovery.ts` |
| Bounded multi-reply settlement: grouping claimed exchanges and choosing the settle path | `src/agentMesh/links/agentReplyBatch.ts` |
| One reply-cohort member made durable and readable: answer artifact, authorization row, read-back check | `src/agentMesh/links/agentReplyCohortMembers.ts` |
| The one live send a settled reply cohort gets, and the notice that follows it | `src/agentMesh/links/agentReplyCohortDelivery.ts` |
| The reply-cohort phase machine, its transport row, and finishing cohorts a dead window left | `src/agentMesh/links/agentReplyCohortPhases.ts` |
| Streaming/final next-message suffix grammar | `src/llm/NextSuggestionStripper.ts` |
| Authoritative reply cohorts and atomic recovery claims | `src/agentMesh/links/replyCohorts.ts` |
| Durable inbound pending-reply records | `src/agentMesh/links/pendingAgentReplies.ts` |
| Inbound session-to-chat routing (`say` to the chat last addressed, `--to` any linked chat, `--new` adds one) | `src/agentMesh/links/inboundAgentRouting.ts` |
| Per-window agent-bus endpoint files | `src/agentMesh/bus/windowEndpoints.ts` |
| Agent endpoint publication lifecycle | `src/backend/agentWindowEndpointRegistry.ts` |
| Inbound agent message routing/admission | `src/backend/agentInboundAdmission.ts` |
| Agent relay routing between linked chats | `src/backend/agentRelayDispatch.ts` |
| Relay HTTP surface: verdict collection and Claude reopen persistence | `src/backend/agentRelayRoute.ts` |
| Direct session-to-session route validation and response (`to_session`) | `src/backend/agentDirectSendRoute.ts` |
| Agent sessions listing route (`GET /agent/sessions`) and parallel collector | `src/backend/agentSessionsRoute.ts` |
| Inbound session identity validation (agent senders and plain bus sender names) | `src/backend/agentSenderParsing.ts` |
| Sidebar link-routing facade dependencies | `src/sidebar/agentLinkFacadeDeps.ts` |
| `ask_agent` strict tool boundary | `src/tools/askAgentTool.ts` |
| `message_chat` tool assembly: advertisement, approval wiring, and action routing | `src/tools/messageChatTool.ts` |
| `message_chat` per-call record: argument validation, the open-chat read, and the shared action context | `src/tools/messageChatCall.ts` |
| `message_chat` action dispatch: one function per action (`list`, `view`, `new`, `steer`, `send`) | `src/tools/messageChatDispatch.ts` |
| `message_chat` board_post wake path: deliver a board message here or to another window | `src/tools/messageChatBoardWake.ts` |
| `message_chat` delivery caps, new/steer actions, and steering guards | `src/tools/messageChatActions.ts` |
| `message_chat` local send: send/idle-wake caps, unclaimed guard, delivery wait, mirror lines, result sentences | `src/tools/messageChatLocalSend.ts` |
| Chat-to-chat message text: header format/parse (incl. 0.17.73-74 legacy), short titles, Telegram mirror lines | `src/chat/chatMessageText.ts` |
| Solo/multi chat mode for Strata launchers and llama.cpp slots | `src/config/ChatMode.ts` |
| Effective llama.cpp request-slot count shared by pool and chat mode | `src/backend/parallelCapacity.ts` |
| `message_chat` reference resolution and chat-list formatting | `src/tools/chatMessageResolver.ts` |
| `message_chat` peer windows: discovery, chat lists, limits, window/chat matching | `src/tools/messageChatPeers.ts` |
| `message_chat` cross-window chat-id prefix resolution and ambiguity | `src/tools/messageChatPeerTarget.ts` |
| `message_chat` refusal and local message formatting | `src/tools/messageChatToolFormatting.ts` |
| Conversation runtime and persisted schema | `src/sidebar/conversation/sessionTypes.ts` |
| Per-conversation AgentLoop disposal and runtime-state cleanup | `src/sidebar/agentConversationDisposal.ts` |
| `message_chat` cross-window send/steer/new/view | `src/tools/messageChatPeerActions.ts` |
| Bounded peer HTTP transport (one deadline, uncertain answers) | `src/agentMesh/bus/peerHttp.ts` |
| This window's own bus identity (window id, bus root) | `src/agentMesh/bus/selfWindow.ts` |
| Running-chat cap per model server (count the chats one model server runs, its capacity from Strata or `n_parallel`, refusal text) | `src/agentMesh/bus/laneCap.ts` |
| The agent routes' one capacity pre-flight (tab cap for a `--new`, then the running-chat cap for the model the action runs on) | `src/vscode/agentBusCapacity.ts` |
| `AgentRoutesDeps` + `AgentRelayResult` (the route dependency contract) | `src/backend/agentRoutesDeps.ts` |
| Copilot one-shot CLI argv and output parsing | `src/cliAgents/adapters/copilotAdapter.ts` |
| Antigravity (`agy`) one-shot CLI argv and JSON output parsing | `src/cliAgents/adapters/antigravityAdapter.ts` |
| Antigravity (`agy`) warm stream-json argv, user line, event parser and the gone-conversation pattern | `src/cliAgents/adapters/antigravityStreamProtocol.ts` |
| Conversation titles: placeholder + derive + `title_source` | `src/chat/conversationTitle.ts`       |
| Host-facing conversation summary (title, counts, `titleSource`) | `src/sidebar/hostConversationSummary.ts` (types in `ForgeHostFacade.ts`) |
| Image content parts: count/strip/age out             | `src/sidebar/imageParts.ts`              |
| Missing-image notices to the user                    | `src/sidebar/turn/imageNotices.ts`            |
| Session load/save/migrate (workspaceState; open-chat v2 delegated to `openConversationsPersistence`) | `src/sidebar/conversation/sessionPersistence.ts` |
| The field-by-field copies between a persisted conversation and its runtime object | `src/sidebar/conversation/sessionPersistenceCopies.ts` |
| Open-chat v2 memento, v1 merge/shrink, inline fallbacks, commit/prune ordering, `persistMemento` | `src/sidebar/conversation/openConversationsPersistence.ts` |
| Atomic per-id conversation body files (load/quarantine, signatures, deferred removal) | `src/sidebar/conversation/ConversationBodyStore.ts` |
| Per-chat coalescing of streamed transcript body saves (trailing debounce, max wait, cancel on turn-end save, dispose on loop dispose) | `src/sidebar/conversation/transcriptSaveCoalescer.ts` |
| History legacy-list migration + overflow wiring (bodies via `ConversationBodyStore`) | `src/sidebar/conversation/HistoryArchive.ts` |
| Overflow archived-session bodies and index           | `src/sidebar/conversation/ArchivedSessions.ts`        |
| Body validation that keeps a chat whose only bad field is `compaction` | `src/sidebar/conversation/conversationBodyParse.ts` |
| Shipped helper scripts for hand or agent use (`tools/user/`) | `tools/user/README.md` lists each; downloads **Forge** itself makes stay owned by `src/jobs/jobsFetch.ts` |
| Starter `FORGE.md` text written into a new workspace | `src/llm/ForgeInstructionsLoader.ts` (`STARTER_CONTENT`), `resources/instructions/FORGE.starter.md` |
| Session -> webview projections (rows, metas, counts) | `src/sidebar/conversation/sessionProjections.ts`      |
| Which tool row each diff / question record renders under (repeated call ids) | `src/sidebar/conversation/toolRowArtifacts.ts` |
| First-run setup wizard                               | `src/sidebar/FirstRunWizard.ts`          |
| First-run wizard llama-server binary name/help checks | `src/sidebar/llamaBinaryCheck.ts`        |
| Wizard Q6 extras (web search, Telegram, other computer) and the blocks they write | `src/sidebar/wizardExtras.ts`            |
| Post-wizard local-setup chat: its `globalState` marker and seed | `src/sidebar/localSetupChat.ts`          |
| Add-model setup wizard                               | `src/sidebar/AddModelWizard.ts`          |
| Missing-config setup mode                            | `src/sidebar/SetupMode.ts`               |
| Setup placeholder screen's message shape and schema   | `src/sidebar/setupMessages.ts`           |
| AI setup handoff (prompt for Claude Code / Codex)    | `src/vscode/agentSetupCommand.ts` + `AI_SETUP.md` |
| Keep/Undo CodeLens decorations                       | `src/sidebar/KeepUndoCodeLens.ts`        |
| Typed webview ↔ host message contract                | `src/sidebar/messageBridge.ts`           |
| Runtime schema for every sidebar message (`WebviewToHost`) | `src/sidebar/webviewMessageSchema.ts` |
| The malformed-message drop all five panel handlers share (warn line, no post back) | `src/util/webviewMessageBoundary.ts` |
| Webview diagnostic message shapes                    | `src/sidebar/diagnosticMessages.ts`      |
| Conversation-tab webview message shapes              | `src/sidebar/conversation/conversationMessages.ts`    |
| "Open this in the editor" message shapes             | `src/sidebar/openMessages.ts`            |
| Queued-chip message shapes (Cancel, Send now)        | `src/sidebar/tellMessages.ts`            |
| Model-picker message shapes (labels, residency)      | `src/sidebar/modelMessages.ts`           |
| Model-picker groups + their order (presentation only) | `src/chat/modelPicker.ts`       |
| Diff shapes, `fileDiff`, `diffStats`, checkpoint stats | `src/util/diffMessages.ts`            |
| Checkpoint bar net stats (snapshot vs disk)          | `src/sidebar/checkpointStats.ts`         |
| Chat attachment bytes on disk (thumbnails)           | `src/sidebar/ChatAttachmentStore.ts`     |
| In-editor green/red diff decorations                 | `src/sidebar/DiffDecorations.ts`         |
| Diff computation + unified-diff parsing              | `src/util/DiffUtils.ts`               |
| Per-call diff-card base (file before one tool call) | `src/sidebar/toolDispatch/callDiffBase.ts`            |
| Session transcript logging (~/.forge)                | `src/sidebar/conversation/SessionLogger.ts`           |
| The gate ledger: one `gate` row per card, timeout, guard refusal | `src/sidebar/gateEventLog.ts` |
| Replay-aware session-log row reading                 | `src/sessions/sessionLogRows.ts`         |
| Per-request prompt-head fingerprint (`request_prefix` rows: hashes and counts, no text) | `src/sessions/requestFingerprint.ts` |
| Per-request server/client stats (`request_stats` rows: numbers only), and the live-reader buses they also reach (`subscribeRequestCaptures` for finished requests, `subscribeRequestOutput` for streamed text and request ends) | `src/sessions/requestStats.ts` |
| Per-model day totals of `request_stats` rows (`/stats` `today.by_model`: requests and cost, folded by base model) | `src/sessions/requestStatsDayTotals.ts` |
| Recovering the session-log write cursor after a window reload | `src/sessions/sessionCursor.ts` |
| Per-turn server timings summed into one speed line, and the rule that a turn with no server timings gets no line | `src/sessions/turnSpeedTotals.ts` |
| Newest finished request per model kept in memory from the capture bus (`/speed`): its server timings, or why there are none | `src/sessions/latestRequestStats.ts` |
| Opt-in request-body dump writes, pruning and conversation deletion | `src/sessions/requestDump.ts` |
| Tool visibility and shell-workaround audit (daily files in ~/.forge/tool-usage/) | `src/sessions/toolUsage.ts` |
| Tool-call argument summary labels                    | `src/sidebar/toolSummary.ts`             |
| Runtime capability memo + warn-once ledger           | `src/sidebar/CapabilityCache.ts`         |
| Model/config mismatch warnings a turn reports (thinking toggle, chat template, per-slot `max_tokens`) | `src/sidebar/turn/modelMismatchWarnings.ts` |
| Status-bar and turn-counter events `extension.ts` hands the sidebar | `src/sidebar/statusBarTurnEvents.ts` |

## Chat webview transcript

| Concern                                         | Owner                                           |
| ----------------------------------------------- | ----------------------------------------------- |
| Streamed assistant turn finalization            | `src/agent/StreamedAssistantTurn.ts`            |
| Webview state reducer facade + action-family dispatch + per-action handlers | `webview-ui/src/reducer.ts` + `webview-ui/src/reducerActions.ts` + `webview-ui/src/reducerActionHandlers.ts` + `webview-ui/src/reducerActionHelpers.ts` |
| Reducer handlers for state-only actions (remote status, activity view, thinking display, session sync) | `webview-ui/src/reducerStateHandlers.ts` |
| Session snapshot reconciliation and transcript cache lifecycle | `webview-ui/src/sessionSyncReducer.ts`          |
| Pending prompts, queue flush, and mid-turn tells | `webview-ui/src/usePendingPrompts.ts`           |
| Fire-and-forget webview→host commands           | `webview-ui/src/hostCommands.ts`                |
| Host message → reducer action mapping           | `webview-ui/src/hostActions.ts`                 |
| Host message listener and processor for webview-ready, user prompts, session sync | `webview-ui/src/hostMessageHandler.ts` |
| Webview window message payload guard (`isTypedMessage`) | `webview-ui/src/messageGuard.ts` |
| Approval + per-question state and drafts | `webview-ui/src/useAgentDialogs.ts` |
| Agent question shell, tabs and keyboard | `webview-ui/src/components/QuestionDialog.tsx` |
| Agent question card header and folded control | `webview-ui/src/components/questionDialogParts.tsx` |
| Agent question body and options | `webview-ui/src/components/QuestionBody.tsx` |
| Agent question review step | `webview-ui/src/components/QuestionReview.tsx` |
| Agent question card theme | `webview-ui/styles/question-card.css` |
| Escape rule for the docked agent dialogs        | `webview-ui/src/components/ConfirmationDialog.tsx` (question: `components/QuestionDialog.tsx`) |
| Transcript row folding (diff / thinking runs)   | `webview-ui/src/components/MessageList.tsx`     |
| Transcript scroll listeners, observers, and follow behavior | `webview-ui/src/components/messageListScroll.ts` |
| Scroll event listeners and handlers (wheel, keyboard, touch, pointer, load) | `webview-ui/src/components/scrollListeners.ts` |
| Streaming follow glide: the per-frame travel to the new bottom while streaming | `webview-ui/src/components/followGlide.ts` |
| Display-only reveal buffer: streamed text queues and shows a few characters per frame | `webview-ui/src/streamReveal.ts` |
| Reveal buffer: burst pacing, backlog cap, flush triggers, stored text stays whole | `test/webview/StreamReveal.test.ts` |
| Reveal buffer in the DOM: the display lags while the stored text stays whole | `test/webview/StreamReveal.dom.test.ts` |
| Active transcript pane lifecycle               | `webview-ui/src/components/TranscriptPanes.tsx` |
| Transcript paging, page folding, and prepend viewport anchor | `webview-ui/src/useTranscriptWindow.ts` |
| Tail-sync merge, older-page prepend and window bookkeeping for the transcript | `webview-ui/src/transcriptTailMerge.ts` |
| Single-file diff rendering + stats              | `webview-ui/src/components/DiffBlock.tsx`       |
| Per-turn multi-file diff summary card           | `webview-ui/src/components/DiffGroup.tsx`       |
| Top-level reasoning blocks                    | `webview-ui/src/components/ThinkingGroup.tsx`   |
| Shared tail-preview folding for thinking + tool output | `webview-ui/src/components/FoldedContent.tsx` |
| Tool call rows + expandable results (`ToolResultContent`) | `webview-ui/src/components/ToolRow.tsx` |
| Model picker dropdown (grouped, opens upward)   | `webview-ui/src/components/ModelSelector.tsx`   |
| History panel shell: tabs, search, resize, dismissal | `webview-ui/src/components/HistoryList.tsx`     |
| History panel search, tabs, and scroll DOM | `webview-ui/src/components/historyPanelView.tsx` |
| History panel rows (chat, open tab, job) and their badges | `webview-ui/src/components/HistoryChatRow.tsx` (open rows, `relativeTime`), `HistoryJobRow.tsx` |
| What one tab of the panel shows: rows, empty, no-match | `webview-ui/src/components/HistoryTabContent.tsx` |
| Sidebar dictation host/webview message shapes | `src/sidebar/voice/dictationMessages.ts` |
| Per-conversation ffmpeg dshow dictation recording and device enumeration | `src/sidebar/voice/SidebarVoiceRecorder.ts` |
| Sidebar dictation pipeline, recorder map, and voice state/transcript posts | `src/sidebar/voice/SidebarVoiceService.ts` |
| Sidebar dictation mic button gestures and host-driven state rendering | `webview-ui/src/components/MicButton.tsx` |
| Panel row display rules: search ranking and job status | `webview-ui/src/historyFilter.ts` (title/badge metadata plus scored host results for saved text) |
| Sessions panel search box: when it asks, which answer is still current | `webview-ui/src/sessionContentSearch.ts` (hook); host walk: `src/sidebar/conversation/sessionContentSearch.ts`; wire shapes + query validation: `src/sidebar/conversation/sessionSearchMessages.ts` |
| What a chat content search may match (message text, not tool output, reasoning or hidden turns) | `src/sidebar/conversation/sessionContentSearch.ts` (`transcriptSearchText`, `sessionLogSearchText`) |
| Session search query language, relevance scoring and highlight spans | `src/sidebar/conversation/sessionSearchQuery.ts`; safe preview rendering: `webview-ui/src/components/SessionSearchPreview.tsx` |
| Shared chat title and sender-badge projection (host search + panel) | `src/sidebar/chatProvenance.ts` (`historyFilter.ts` re-exports it) |
| Async, read-only archive reads for the search (`readForSearch`: never quarantines or deletes) | `src/sidebar/conversation/ArchivedSessions.ts` |
| Session-log line split + replay decode, from disk or from text in hand | `src/sessions/sessionLogRows.ts` (`readSessionLogRows`, `parseSessionLogRows`) |
| Panel size contract (bounds, clamp) and its `globalState` half | `src/sidebar/historyPanelSize.ts`; stored and read back: `src/sidebar/historyPanelSizeStore.ts` |
| Sessions panel row shapes, host + webview contract | `src/sidebar/conversation/sessionMetaMessages.ts` (mirrored through `src/sidebar/messageBridge.ts`) |
| Panel resize by pointer, arrow keys and reset (hook) | `webview-ui/src/useResizablePanel.ts` |
| Top bar: brand, workspace root, slot for chat controls | `webview-ui/src/components/Header.tsx` |
| The Forge chip shapes and the logo: chip and FORGE as one drawing | `webview-ui/src/components/ForgeLogo.tsx` |
| Chat title row + exported top-bar controls (links strip, history, new chat) | `webview-ui/src/components/ChatHeader.tsx` |
| Context budget bar: fill, compaction tick, title text | `webview-ui/src/components/TokenBudget.tsx` |
| Forge chip cap + its `+N` overflow menu (chip, menu, keyboard, focus) | `webview-ui/src/components/ForgeChipOverflowMenu.tsx` |
| Empty-tab backend state (mark, day's opening, residency line) | `webview-ui/src/components/EmptyState.tsx`      |
| Webview side of the day's opening: ask, count plays | `webview-ui/src/useForgeOpening.ts` |
| Resumed-tab rule + marker wording               | `webview-ui/src/resumedTabs.ts`                 |
| Resume-marker hook: freeze facts at hydration, clear when the chat streams | `webview-ui/src/useResumedTabs.ts` |
| Staged attachment state + file validation       | `webview-ui/src/components/useAttachments.ts`   |
| Attachment tiles, size budget, reject notices   | `webview-ui/src/components/AttachmentTray.tsx`  |
| Message list ops + session-sync reconciliation  | `webview-ui/src/messageOps.ts`                  |
| Webview state shape, selectors, action union    | `webview-ui/src/appState.ts`                    |
| Render-time path/URL linkification              | `webview-ui/src/linkify.ts`                     |
| Tool result labelling + who-approved prefix for the transcript | `src/tools/toolResultView.ts` |
| Checkpoint review (virtual pre-turn documents)  | `src/sidebar/CheckpointReview.ts`               |
| Undo-history depth cap + review snapshots       | `src/checkpoint/checkpointHistory.ts`           |
| Attachment tray/tile styles (composer)          | `webview-ui/styles/attachments.css`             |
| Diff card styles                                | `webview-ui/styles/diff.css`                    |
| Tool + thinking row styles                      | `webview-ui/styles/tool-rows.css`               |
| Empty-tab styles                                | `webview-ui/styles/empty-state.css`             |
| Sessions panel styles                           | `webview-ui/styles/sessions-panel.css`          |
| Chat header styles                              | `webview-ui/styles/chat-header.css`             |
| Scrollbar look, on every bundled page           | `webview-ui/styles/scrollbar.css`               |
| Residency dot colours (reused by the empty tab) | `webview-ui/styles/model-selector.css`          |

## Model Manager (F7/§2.3)

| Concern                                        | Owner                                           |
| ---------------------------------------------- | ----------------------------------------------- |
| Typed webview ↔ host message contract          | `src/sidebar/modelManager/messages.ts`          |
| Runtime schema for every Model Manager message | `src/sidebar/modelManager/modelManagerMessagesSchema.ts` |
| Panel lifecycle + message dispatch (singleton) | `src/sidebar/modelManager/ModelManagerPanel.ts` |
| Panel HTML/CSP/nonce builder                   | `src/sidebar/modelManager/panelHtml.ts`         |
| Agent board panel lifecycle + message dispatch | `src/agentMesh/board/AgentBoardPanel.ts`        |
| Agent board panel host/webview message contract | `src/agentMesh/board/AgentBoardPanelMessages.ts`|
| Runtime schema for every agent board message    | `src/agentMesh/board/agentBoardPanelMessagesSchema.ts` |
| Agent board panel HTML/CSP/nonce builder        | `src/agentMesh/board/agentBoardPanelHtml.ts`    |
| Agent board panel webview (thread list with collapsed closed threads, posts with From → To, compose with recipient picker, new thread) | `webview-ui/src/agentBoard/index.tsx` |
| Agent board panel webview view helpers: re-export of the shared board labels (author colour key, author labels, participants, resolved recipient, post-count plural), plus badge classes and activity time | `webview-ui/src/agentBoard/boardView.ts` |
| Agent board panel webview one post: post number, disambiguated author name and colour bar, resolved → recipient, Markdown body | `webview-ui/src/agentBoard/PostView.tsx` |
| Agent board panel webview thread header: title, state badge, post count, participant chips with a +N overflow toggle | `webview-ui/src/agentBoard/ThreadHeader.tsx` |
| Agent board panel webview To picker: colour dots, clean labels, grouped Forge chats and CLI agents, wait-only tags, keyboard-accessible upward popover | `webview-ui/src/agentBoard/RecipientPicker.tsx` |
| Agent board panel webview divider drag: pointer capture, width clamp, save on up, cancel or lost capture | `webview-ui/src/agentBoard/useDivider.ts` |
| Monitor panel lifecycle and visibility polling  | `src/monitor/MonitorPanel.ts`                  |
| Monitor panel HTML/CSP builder (inlines the sprite) | `src/monitor/monitorHtml.ts`               |
| Ordered list of the Monitor page's classic scripts | `src/monitor/monitorScripts.ts`              |
| Monitor reading: poll and cancellation          | `src/monitor/monitorPollers.ts`                |
| Monitor shown model: Follow active, the pick, the picker list and the cloud entries | `src/monitor/monitorModelSelection.ts` |
| Monitor reading: the four sources and the document they assemble | `src/monitor/monitorReaders.ts`         |
| llama.cpp slots and Prometheus metrics          | `src/monitor/llamaServerStats.ts`              |
| Monitor llama decode speed from /slots n_decoded deltas | `src/monitor/llamaDecodeRate.ts` |
| Monitor model kinds: which models have an engine reader and which get machine cards | `src/monitor/monitorModelKinds.ts` |
| The `GET /metrics`-shaped document built for a llama.cpp engine (live, UPS, hardware and statics blocks) | `src/monitor/llamaMetricsShape.ts` |
| Monitor history ring (sparkline samples) for engines that keep none | `src/monitor/metricsHistory.ts` |
| Monitor request ring: recent rows, finish words and totals per model | `src/monitor/monitorRequestRing.ts` |
| Cloud models in the Monitor: the 15-minute cloud entry, its request window and its day figures | `src/monitor/cloudState.ts` |
| Cloud models in the Monitor picker: the 15-minute expiry clock over the cloud entries | `src/monitor/cloudPicker.ts` |
| Monitor live speed from streamed output (estimated tokens per second, the Follow active hold's last-output times) | `src/monitor/liveOutput.ts` |
| Strata `GET /metrics` pass-through              | `src/monitor/strataStats.ts`                   |
| NUT UPS client                                  | `src/monitor/nutClient.ts`                     |
| LibreHardwareMonitor CPU sensors                | `src/monitor/lhmCpuStats.ts`                   |
| Monitor message and `GET /metrics`-shaped types | `src/monitor/monitorTypes.ts`                  |
| Runtime schema for every Monitor message        | `src/monitor/monitorMessagesSchema.ts`          |
| Shared webview nonce generation                 | `src/util/webviewNonce.ts`                     |
| The Monitor page itself: vendored Strata JavaScript, CSS, sprite and fonts (its `README.md` lists every change) | `webview-ui/vendor/strata-monitor/` |
| Full-state assembly (stateless view contract)  | `src/sidebar/modelManager/modelSnapshot.ts`     |
| Group/defaults merge + inherited-key detection | `src/sidebar/modelManager/resolvedView.ts`      |
| Field edit / remove / purge write path         | `src/sidebar/modelManager/editOps.ts`           |
| Scan → candidate list → auto-generated entries | `src/sidebar/modelManager/scanOps.ts`           |
| Groups ("boards") editor write path            | `src/sidebar/modelManager/groupsOps.ts`         |
| `last_used` tracking (.forge/state.json)       | `src/sidebar/modelManager/usageTracker.ts`      |
| Webview entry point + master-detail shell      | `webview-ui/src/modelManager/App.tsx`           |
| Webview state reducer                          | `webview-ui/src/modelManager/reducer.ts`        |
| Webview host bridge wrapper                    | `webview-ui/src/modelManager/vscode.ts`         |

## Remote control

| Concern                                       | Owner                                           |
| --------------------------------------------- | ----------------------------------------------- |
| Extension-scoped transport lifecycle          | `src/remote/RemoteRuntime.ts`                   |
| The runtime's handoff wiring: coordinator, bundle, window watch | `src/remote/remoteRuntimeHandoffWiring.ts` |
| A config reload that keeps the transports up  | `src/remote/remoteRuntimeInPlaceUpdate.ts`      |
| Transport start/stop, lease takeover          | `src/remote/RemoteTransportManager.ts`          |
| Telegram window reload reservation and `/reload` recovery | `src/remote/remoteReloadReservation.ts` |
| Retry timer + policy for failed remote starts | `src/remote/RemoteStartRetry.ts`                |
| `/workspace` move, run after the cursor save  | `src/remote/remoteWorkspaceSwitch.ts`           |
| One window record per VS Code window, and the open-window count | `src/remote/RemoteWindowRegistry.ts`       |
| Close-request/result files; a window deciding on its own Close | `src/remote/RemoteWindowClose.ts`               |
| OS window count on Windows (`pwsh` + `Add-Type`, degrades to the files) | `src/remote/RemoteWindowsProbe.ts` |
| `/workspace windows`, its `✕` per row, `/workspace cap` | `src/remote/remoteWorkspaceWindows.ts`   |
| This window's 5 s watch: claim retry, come-back, close inbox | `src/remote/RemoteWindowWatch.ts`              |
| Bound-chat workspace file delivery            | `src/remote/remoteFileDelivery.ts`              |
| Remote transport validation status projection | `src/remote/remoteValidationStatus.ts`          |
| Inbound admission, queue drain, notifications | `src/remote/RemoteController.ts`                |
| Sidebar active chat → remote binding follow (debounced switch notice) | `src/remote/RemoteBindingFollower.ts` |
| Authenticated inbound event dispatch          | `src/remote/remoteInboundDispatch.ts`           |
| The optional services a `RemoteController` is built from | `src/remote/remoteControllerServices.ts` |
| Authenticated text routing priority order     | `src/remote/remoteTextRouting.ts`               |
| Remote command dependency assembly             | `src/remote/remoteCommandDeps.ts`               |
| Remote ownership/authentication gate           | `src/remote/remoteAuthGate.ts`                  |
| Ephemeral remote message cleanup policy       | `src/remote/RemoteEphemeralMessages.ts`         |
| Durable normal prompt admission               | `src/remote/RemotePromptAdmission.ts`           |
| Durable queue execution + terminal outcome    | `src/remote/RemoteQueueDrain.ts`                |
| Retry a failed remote claim settlement         | `src/remote/remoteClaimSettle.ts`               |
| Pairing + session-auth facade                 | `src/remote/RemoteAuth.ts`                      |
| TOTP session state + enrollment boundary      | `src/remote/RemoteSessionAuth.ts`               |
| Prompt held across a TOTP challenge           | `src/remote/RemotePendingPrompt.ts`             |
| Agent question presented in the remote chat   | `src/remote/RemoteQuestionBridge.ts`            |
| The channel/store/auth/host a question or approval bridge needs | `src/remote/remoteBridgeDeps.ts` |
| Pure remote question step state and transitions | `src/remote/RemoteQuestionSteps.ts` |
| RFC 6238 generation/verification              | `src/remote/RemoteTotp.ts`                      |
| Durable requests, bindings, cursors, outbox   | `src/remote/RemoteRequestStore.ts`              |
| Request terminal outcome: row, reply, announce | `src/remote/remoteRequestOutcome.ts`           |
| Age pruning and the request/outbox record caps  | `src/remote/remoteStateRetention.ts`            |
| Host outbox notification draft mutation        | `src/remote/remoteOutboxDraft.ts`               |
| Pure request and outbox health queries        | `src/remote/remoteStoreQueries.ts`              |
| Outbox delivery loop: retry, backlog coalescing, Telegram/media dispatch | `src/remote/RemoteOutboxDelivery.ts` |
| Backlog coalescing and summary text for held outbox items | `src/remote/outboxBacklog.ts` |
| One outbox item on the wire: reply edits, text, media with preview fallback | `src/remote/RemoteOutboxSender.ts` |
| Remote owner command behavior                 | `src/remote/RemoteCommandHandler.ts`            |
| Command argument → id, and miss messages      | `src/remote/remoteCommandSelectors.ts`          |
| `/workspace <n>` switch preflight             | `src/remote/remoteWorkspaceCommand.ts`          |
| `/clanker`, `/timeout`, `/ratelimit`          | `src/remote/remoteSettingsCommands.ts`            |
| `/models`, `/model`, `/system`, unload        | `src/remote/remoteModelCommands.ts`               |
| Shared helpers: busy check, progress edit     | `src/remote/remoteCommandShared.ts`               |
| /sleep, /wake, sleep confirmation state       | `src/remote/RemotePowerCommands.ts`             |
| Queue order, promote/cancel/claim rules       | `src/remote/remoteQueueOrdering.ts`             |
| Lease owner liveness and claim recovery        | `src/remote/remoteClaimLiveness.ts`             |
| Claim a queued request as a mid-turn tell     | `src/remote/RemoteMidTurnTells.ts`              |
| Telegram Send now receipt callbacks + registry | `src/remote/TelegramSendNowButton.ts`            |
| Promote a queued request from its receipt      | `src/remote/remoteSendNow.ts`                    |
| Turn outcome echoed to bound chats            | `src/sidebar/turnMirrorWiring.ts`               |
| Clip limit for a prompt mirrored to a bound chat      | `src/chat/mirroredPrompt.ts`            |
| Live progress message for a sidebar turn      | `src/remote/remoteHostProgress.ts`              |
| Remote turn progress (event routing, footer state, out-of-band sends) and pure status-footer rendering | `src/remote/RemoteAgentProgress.ts`, `src/remote/remoteProgressRender.ts` |
| Remote Stop action resolution                  | `src/remote/RemoteStopActions.ts`              |
| A turn's live chat bubbles: one per text block, status footer and Stop only on the newest, throttled coalesced edits, 429 re-render, 4096-char split | `src/remote/RemoteLiveBubble.ts` |
| Opening a turn's first progress bubble, shared by the queue drain and the sidebar mirror | `src/remote/remoteProgressOpen.ts` |
| `/view` transcript replay rendering           | `src/remote/RemoteTranscriptView.ts`            |
| Paged /list, /models, /workspace selections   | `src/remote/RemoteSelectionPager.ts`            |
| Direct HTML formatting for numeric picker pages | `src/remote/remoteSelectionFormat.ts`          |
| Selection list identity, token, expiry        | `src/remote/RemoteSelectionState.ts`            |
| Sibling-workspace discovery + alias merge     | `src/remote/RemoteWorkspaceDiscovery.ts`        |
| Chat handoff between workspace windows        | `src/remote/RemoteWorkspaceHandoff.ts`          |
| Handoff record state transitions              | `src/remote/RemoteHandoffState.ts`              |
| Live handoff claim + switch rollback          | `src/remote/RemoteHandoffCoordinator.ts`        |
| Remote state file: lock, reclaim, first read  | `src/remote/remoteStateFile.ts`                 |
| Telegram selection keyboard + callback codec  | `src/remote/TelegramSelectionPagination.ts`     |
| Telegram command shortcut callback codec      | `src/remote/TelegramCommandButtons.ts`          |
| Telegram job callback codec                    | `src/remote/TelegramJobButtons.ts`              |
| Telegram queue callback codec                  | `src/remote/TelegramQueueButtons.ts`            |
| Telegram callback query mapping                | `src/remote/telegramCallbackMapping.ts`         |
| Telegram report button action routing           | `src/remote/RemoteReportCallbacks.ts`            |
| Telegram job list and card rendering             | `src/remote/remoteJobReport.ts`                  |
| Telegram status/context report and commands      | `src/remote/remoteStatusReport.ts`              |
| Telegram report bars and short token counts      | `src/remote/telegramReportFormat.ts`             |
| Memory-only linked-agent force-reply rendezvous  | `src/remote/remoteAgentAsk.ts`                  |
| Bot API inline keyboard markup and callback limit | `src/remote/telegramInlineKeyboard.ts`          |
| Remote absolute and relative date formatting      | `src/remote/RemoteDateTime.ts`                   |
| Forge approval gate bookkeeping + correlation | `src/remote/RemoteApprovalBridge.ts`            |
| Remote approval card and waiting-line text    | `src/remote/RemoteApprovalMessages.ts`          |
| Telegram Bot API transport                    | `src/remote/TelegramChannel.ts`                 |
| Telegram media multipart transport            | `src/remote/TelegramMedia.ts`                   |
| Telegram `/media`, `/video`, `/music` dispatch | `src/remote/RemoteMediaCommands.ts`             |
| Telegram group-contact workflow (link, /owner) | `src/remote/TelegramGroupContacts.ts`          |
| New contact requests: the open-request cap, its audit record and the owner's hourly tally | `src/remote/TelegramContactRequests.ts` |
| Owner-approved contact records (who may speak, group links, thread, outbound) | `src/remote/remoteContactRecords.ts` |
| Group-link lifecycle on the contact draft: create, confirm, verify, unbind | `src/remote/remoteContactGroupLinks.ts` |
| Telegram command-text parsing helpers         | `src/remote/telegramContactText.ts`             |
| Telegram outbound sends, edits, and media | `src/remote/TelegramOutbound.ts`                   |
| Telegram status-bubble ⏹ Stop button (inline markup, U+2800 widening, callback codec, legacy key label) | `src/remote/TelegramStopButton.ts` |
| Telegram photo send + document fallback       | `src/remote/TelegramPhoto.ts`                   |
| Per-chat send ordering + Bot API 429 retry    | `src/remote/telegramSendQueue.ts`               |
| Telegram HTML escaping + line markup helpers  | `src/remote/telegramHtml.ts`                    |
| Telegram notice emoji + blockquote styling   | `src/remote/telegramNoticeStyle.ts`             |
| /help command map text + its markup           | `src/remote/remoteHelpText.ts`                  |
| Local setup/validation commands               | `src/vscode/remoteCommands.ts`                  |

## CLI agent lifecycle

| Concern                                              | Owner                                    |
| ---------------------------------------------------- | ---------------------------------------- |
| Shared CLI spawn and process-tree cleanup            | `src/cliAgents/cliProcess.ts`            |
| CLI spawn argv and child environment (no vscode, uninstall-safe) | `src/cliAgents/cliInvocation.ts` |
| One-shot delegation CLI execution                    | `src/cliAgents/CliAgentDriver.ts`        |
| Warm direct-chat CLI process lifecycle               | `src/cliAgents/CliAgentSession.ts`       |
| Warm CLI start gating and failure reporting          | `src/cliAgents/cliStartFailure.ts`      |
| Codex app-server JSON-RPC session                    | `src/cliAgents/CodexAppServerSession.ts` |
| JSON-RPC-over-stdio framing + correlation            | `src/cliAgents/jsonRpcStdio.ts`          |
| Codex turn text assembly + de-duplication            | `src/cliAgents/codexTurnText.ts`         |
| Codex app-server sandbox launch flags                | `src/cliAgents/codexAppServerArgs.ts`    |
| Conversation/model ownership, cap, and idle eviction | `src/cliAgents/CliSessionRegistry.ts`    |
| Direct-chat CLI run (cold + warm) and task text      | `src/cliAgents/CliChatRunner.ts`         |
| Codex approval decisions (bounded autonomy)          | `src/cliAgents/CodexApprovalPolicy.ts`   |
| Pre-run disk checkpoint for full-access CLIs         | `src/cliAgents/WorkspaceCheckpoint.ts`   |
| Windows `.cmd` shim quoting + Node launcher          | `src/cliAgents/windowsCmdShim.ts`        |
| Windows PATH refresh for CLI, shell and background spawns | `src/cliAgents/windowsUserPath.ts`       |

## Backend

| Concern                                           | Owner                                  |
| ------------------------------------------------- | -------------------------------------- |
| Mode-agnostic backend interface                   | `src/backend/BackendController.ts`     |
| Multi-backend lifecycle + port allocation         | `src/backend/BackendPool.ts`           |
| Cancellable turn-lease acquisition                 | `src/backend/turnLeaseAcquisition.ts`   |
| Backend pool activation, shared-runtime lease and external-model shutdown | `src/vscode/backendPoolSetup.ts` |
| Remote (laptop) model starter HTTP surface: four routes, `127.0.0.1`, no token; delegates listener lifecycle to TailnetListener | `src/backend/ModelStarterServer.ts`    |
| Desktop tailnet services activation, config reload and disposal wiring | `src/vscode/tailnetServicesSetup.ts` |
| :8799 control server construction, registry, agent routes and VS Code commands | `src/vscode/controlServerSetup.ts` |
| Shared loopback listener for Tailscale-exposed services: bind/rebind, request guards, body cap, and the streamed route a handler takes unread | `src/backend/TailnetListener.ts` |
| Shared JSON request/response helpers, independent of chat routing        | `src/backend/httpJson.ts`              |
| Remote lease map, TTL sweep and exactly-once release | `src/backend/ModelStarterLeases.ts`   |
| Model starter servability matrix + `POST /ensure` load and pin | `src/backend/ModelStarterEnsure.ts`   |
| Model starter pass-through: `/<model>/v1/<openai path>` forwarded byte for byte to the port that model is on, target set = `remote: true`, streams aborted on disconnect | `src/backend/ModelStarterPassThrough.ts` |
| Laptop "Connect to my desktop": the two desktop reads (the relay read shared with "Check connection"), the tailnet picker, one config write that never runs a model, the once-per-window keeping-up notice | `src/vscode/desktopConnect.ts` |
| What Connect decides: the laptop entry field table, the "already there" rule, the relay groups, the starter/relay address choice, the result message | `src/vscode/desktopConnectPlan.ts` |
| The one reader of the peer list in `tailscale status --json` (`Peer` object keyed by node key; `DNSName`/`HostName`), shared by Connect and Check connection | `src/vscode/tailscalePeers.ts` |
| The once-per-laptop-window keeping-up notice: one read, one "Add them", "Not now" remembered for the window only | `src/vscode/desktopKeepingUp.ts` |
| The laptop's "Check connection": the five-link walk, the first broken link named in plain words, the address choice reused from `RemoteStarterRoute`, nothing started and nothing written | `src/vscode/desktopCheckConnection.ts` |
| Desktop model metadata projection and omitted owned fields | `src/vscode/desktopModelMetadata.ts` |
| Desktop refresh ownership, changes, refusals and snapshot guard | `src/vscode/desktopRefreshPlan.ts` |
| Atomic desktop refresh write, snapshot check and verification | `src/vscode/desktopRefreshWrite.ts` |
| Shared desktop refresh triggers, coalescing, confirmation and cancellation | `src/vscode/desktopRefreshService.ts` |
| What the refresh decides about the cloud relay: which entries it owns, the removals and kind flips, the additions, and the relay groups left empty | `src/vscode/desktopRefreshRelay.ts` |
| This computer's `tailscale status --json` for Check connection: the daemon's state, the peers it sees (offline ones kept), and which dial addresses are tailnet rather than LAN | `src/vscode/desktopCheckTailscale.ts` |
| Desktop "Share this computer" and "Stop sharing": the confirmed dialog, the one comment-preserving switch write, the two `serve` changes and the window kinds that do nothing at all | `src/vscode/desktopShare.ts` |
| What Share and Stop sharing decide: which two ports are shared and which two are never named, the two config switches, the created blocks' required fields, and which shares the run leaves still open | `src/vscode/desktopSharePlan.ts` |
| The two warnings and the messages after a Share or Stop run: the ACL note, the hosted-window refusal, and the ports still shared that the message has to name | `src/vscode/desktopShareText.ts` |
| The `tailscale serve` shapes: the share and unshare argv, the command as the owner pastes it, and what `serve status --json` already forwards | `src/vscode/tailscaleServe.ts` |
| The Tailscale CLI run argv-only from one place: the install locations, the 4 s read and 15 s write deadlines, the caller's abort and the one not-found message | `src/vscode/tailscaleCli.ts` |
| BackendPool VRAM release: external coordination, local teardown, one-model release | `src/backend/BackendPoolExternal.ts` |
| Start / Restart Backend commands: route a managed server to `prepareExternal`, else `acquire` | `src/backend/restartBackend.ts` |
| llama.cpp slot table + LRU eviction               | `src/backend/poolSlots.ts`             |
| Ollama + borrowed-runtime acquisition, and the pool-side busy refusal (`ExternalBusyError`) | `src/backend/poolAcquisition.ts` |
| Delegation capacity check + eviction pins         | `src/backend/DelegationGate.ts`        |
| Direct mode (llama-server spawn)                  | `src/backend/DirectBackend.ts`         |
| Adopted llama-server health polling               | `src/backend/adoptedServerMonitor.ts`  |
| llama-server and sd-server process spawn/teardown | `src/backend/llamaProcess.ts`          |
| Embedding llama-server (semantic search)          | `src/backend/EmbeddingBackend.ts`      |
| stable-diffusion.cpp server lifecycle             | `src/backend/SdServerBackend.ts`       |
| stable-diffusion.cpp owner records + Windows process identity | `src/backend/sdServerOwnerRecord.ts` |
| stable-diffusion.cpp cross-window adoption       | `src/backend/sdServerAdoption.ts`      |
| stable-diffusion.cpp argv and process signature   | `src/backend/sdServerArgs.ts`          |
| stable-diffusion.cpp readiness + stderr diagnostics | `src/backend/sdServerReadiness.ts`   |
| stable-diffusion.cpp start-time process identity  | `src/backend/sdServerReconciliation.ts` |
| stable-diffusion.cpp idle-stop policy: the owner's idle timer and the orphan sweep | `src/backend/sdServerIdle.ts` |
| one `SdServerBackend` per configured sdcpp backend  | `src/backend/sdServerRegistry.ts`    |
| External server log → output channel (`server_log`) | `src/backend/serverLogFollower.ts`   |
| Which log surface `/logs` or the palette can reveal for one model, and why not | `src/backend/showModelLog.ts` |
| Unloading local servers Forge does not spawn (`unload_path`, Strata) | `src/backend/ExternalModelServers.ts` |
| Per endpoint-origin places cache (how many chats a managed server runs at once, epoch-guarded across a start or stop) | `src/backend/externalServerPlaces.ts` |
| Managed external server engine process control (`start_command` launch, stop and wait for the port, readiness polling) | `src/backend/externalServerProcess.ts` |
| Model server start failure class (the one signal every start path throws, so retry loops stop instead of relaunching the engine) | `src/backend/ModelServerStartError.ts` |
| Model unavailable predicate (the retry loops stop on a start failure or an unreachable starter) | `src/jobs/modelUnavailable.ts` |
| The detached deferred-stop watcher a managed external server leaves behind (`stop_command`, grace period, lease re-check) | `src/backend/ExternalServerStopWatcher.ts` |
| Managed external server residency classification (`/v1/models` and stale `/v1/status` claims) | `src/backend/ExternalModelResidencyProbe.ts` |
| Deferred `stop_on_exit` watcher (reload vs close) | `src/backend/deferredStop.ts` |
| Localhost model-control HTTP API                  | `src/backend/ControlServer.ts`         |
| Retry binding the control server's configured port after EADDRINUSE | `src/backend/controlPortReclaim.ts` |
| Localhost control-server session statistics (`GET /stats`) | `src/backend/controlStats.ts`          |
| In-memory listing of the session-log folder for `/stats` (background refresh, sync rescan for `buildFresh`, re-stat on an announced append, keeps the previous listing on a failed read, overlays appends noted during a refresh, caches each entry's local day) | `src/backend/sessionFileSnapshot.ts` |
| Control-server load/capacity/unload               | `src/backend/ControlModelLifecycle.ts` |
| Control-server HTTP/serialization helpers         | `src/backend/controlHttp.ts`           |
| `/agent/message` option, origin-chat and peer-writer id validation | `src/backend/agentMessageOptions.ts`    |
| `/models` catalog contract + availability         | `src/backend/ControlModelCatalog.ts`   |
| Control-server discovery records (LOCALAPPDATA)   | `src/backend/ControlServerRegistry.ts` |
| Machine-wide llama.cpp runtime discovery + leases | `src/backend/SharedRuntimeRegistry.ts` |
| Machine-wide managed-external turn holds (record dir, TTL, refresh interval, lock) | `src/backend/ExternalTurnHolds.ts` |
| Managed-server place wait: notice shape, model-load claim id, cancellation | `src/backend/ExternalTurnHoldLimit.ts` |
| Backend pool contract (IBackendPool)              | `src/backend/poolTypes.ts`             |
| Backend pool client endpoint and port lookup     | `src/backend/poolEndpoint.ts`          |
| Slot boot/restart + dead-slot reconcile           | `src/backend/poolStart.ts`             |
| llama-server stdio/exit diagnostics               | `src/backend/serverDiagnostics.ts`     |
| GGUF/mmproj existence + served-model match        | `src/backend/modelFileChecks.ts`       |
| Structural settings pinned across hot reload      | `src/backend/poolStructuralConfig.ts`  |
| Process-liveness check (stale resource reclaim)   | `src/util/processLiveness.ts`          |
| Extension-host event-loop stall and clock-jump log lines | `src/util/eventLoopStallMonitor.ts` |
| Orphan heartbeat temp cleanup for a lease (stale `*.heartbeat-*.tmp`) | `src/util/leaseHeartbeatTemps.ts` |
| llama-server CLI arg builder                      | `src/backend/LlamaServerArgs.ts`       |
| Ollama endpoint normalization + health            | `src/backend/OllamaAdapter.ts`         |
| Backend health polling                            | `src/backend/HealthCheck.ts`           |
| GGUF file scanner                                 | `src/backend/GgufScanner.ts`           |
| Model family heuristics                           | `src/backend/ModelHeuristics.ts`       |
| Runtime model capability detection                | `src/backend/ModelCapabilities.ts`     |

## Delegation

| Concern                                       | Owner                                      |
| --------------------------------------------- | ------------------------------------------ |
| Delegation target eligibility                 | `src/agentMesh/links/eligibility.ts`            |

## CLI Agents (`provider: cli` — F7/§2.4)

| Concern                                              | Owner                                     |
| ---------------------------------------------------- | ----------------------------------------- |
| Shared types (adapter contract, event/result shapes) | `src/cliAgents/types.ts`                  |
| Spawn/stream/cancel/timeout lifecycle                | `src/cliAgents/CliAgentDriver.ts`         |
| PATH/absolute-path executable resolution             | `src/cliAgents/resolveCliExecutable.ts`   |
| Structured driver error type                         | `src/cliAgents/CliAgentError.ts`          |
| Per-CLI adapter registry + warm stream-json protocol selector | `src/cliAgents/adapters/index.ts`         |
| Claude Code stream-json adapter and warm-session protocol    | `src/cliAgents/adapters/claudeAdapter.ts` |
| Codex JSONL adapter                                  | `src/cliAgents/adapters/codexAdapter.ts`  |

## LLM / Inference

| Concern                                      | Owner                                        |
| -------------------------------------------- | -------------------------------------------- |
| Unified chat dispatch (llama.cpp + Ollama)   | `src/llm/ChatClient.ts`                      |
| The chat label a local Strata engine is told about (`X-Strata-Lane`): header name, label shape, and the test for which endpoint understands it | `src/llm/strataLane.ts` |
| Cloud provider registry + base URLs          | `src/llm/CloudProviders.ts`                  |
| Cloud request URL + secret resolution        | `src/llm/CloudRequestResolver.ts`            |
| Key-based cloud models in a VS Code Remote window: the desktop-relay rule, the 2 s `/v1/models` probe and its four messages | `src/llm/RemoteWindowRoute.ts` |
| Remote (laptop) model starter client: ask the desktop to start or load, hold and renew its lease, remote unload | `src/llm/RemoteStarterClient.ts` |
| Remote starter HTTP: one POST to one address, the two read-only GETs a laptop makes (`GET /models`, the relay's `GET /v1/models`), the status messages, the unreachable classification | `src/llm/RemoteStarterHttp.ts` |
| Which starter address a laptop dials: probe order, the 2.5 s `GET /models` probe, the remembered route and its re-choose rules | `src/llm/RemoteStarterRoute.ts` |
| Desktop cloud relay HTTP surface and lifecycle | `src/llm/CloudRelayServer.ts`               |
| Cloud relay provider forwarding, header filtering and stream scrubbing | `src/llm/CloudRelayForward.ts` |
| Local/cloud route classification             | `src/llm/ModelRouteClassifier.ts`            |
| Shared native/fallback tool-calling loop     | `src/agent/ToolCallingLoop.ts`               |
| One round's stream state: the strippers, the quote-split guard and the handlers the round writes through | `src/agent/roundStreamState.ts` |
| Per-turn context budget: the round's measurement, mid-turn compaction, the exhaustion refusal | `src/agent/RoundContextPlan.ts` |
| One round's tool calls: dispatch, repetition guard, tell drain | `src/agent/RoundToolDispatch.ts` |
| Mid-turn tell inbox                          | `src/agent/MidTurnInbox.ts`                  |
| Mid-turn tell composer (sidebar + remote)    | `src/agent/MidTurnTellDrain.ts`              |
| Undelivered tells at turn end (batch, restore, Send now) | `src/sidebar/undeliveredTells.ts`     |
| Elapsed-time note (mid-turn tell source)     | `src/agent/elapsedTimeNote.ts`               |
| File-change reminder: what this chat read, and the note when it changed on disk | `src/agent/fileChangeReminder.ts` |
| Tool-calling stream helpers                  | `src/agent/toolCallingStream.ts`             |
| Truncated tool call: detection + recovery    | `src/agent/truncationRecovery.ts`            |
| Repeated identical tool call detection       | `src/agent/ToolLoopGuard.ts`                 |
| Heavy-thinking rounds without edits: nudge, never stop | `src/agent/ThinkingLoopGuard.ts`   |
| Fit-only tool-result excerpting (model copy) | `src/agent/toolResultContext.ts`             |
| Re-read annotation (model copy)              | `src/agent/staleReadSupersede.ts`            |
| Chat message / tool call wire types          | `src/llm/types.ts`                           |
| Buffered in-host chat for POST /chat         | `src/llm/ControlChatProxy.ts`                |
| FORGE.md workspace instructions loader       | `src/llm/ForgeInstructionsLoader.ts`         |
| FORGE.md chain assembly + byte budget        | `src/llm/forgeInstructionsChain.ts`          |
| Per-chat pinned FORGE.md text + change note  | `src/sidebar/turn/forgeInstructionsPin.ts`        |
| Coding-tips loading, budgets, shipped/project tables | `src/llm/codingTips.ts` |
| Coding-tips review mark (which project tips a review kept) | `src/llm/tipsReviewed.ts` |
| Forge-tool tips split from the table into tool descriptions | `src/llm/toolTips.ts` |
| Streaming OpenAI-compat client               | `src/llm/OpenAIClient.ts`                    |
| Provider wire-message filtering and mid-turn text | `src/llm/wireRequest.ts`                  |
| Stream idle watchdog + stall budgets         | `src/llm/streamWatchdog.ts`                  |
| Local-server stall probe (/slots, /v1/status; loopback only) | `src/llm/stallProbe.ts` |
| Local llama.cpp fetch (30 min headers wait)  | `src/llm/localLlamaFetch.ts`                 |
| Cut-off tool call: type + classification     | `src/llm/ToolCallTruncatedError.ts`          |
| No-projector backend error classification    | `src/llm/imageUnsupportedError.ts`           |
| Live per-request output budget tracking, and the re-export facade every consumer still imports from | `src/util/contextBudget.ts` |
| Token estimation for prompts and tool results (`CHARS_PER_TOKEN`, `estimateTokens`, `estimateContextParts`) | `src/util/tokenEstimate.ts` |
| llama.cpp context and KV sizing (`spawnArgs`, `kvUnified`, `perSlotContext`, `reasoningReserve`) | `src/util/llamaContextBudget.ts` |
| Token-count display formatting               | `src/util/formatTokens.ts`                   |
| Elapsed-duration display formatting          | `src/util/formatDuration.ts`                 |
| Local date + wall clock for the model        | `src/util/localClock.ts`                     |
| Abortable sleep (listener removed either way) | `src/util/abortableSleep.ts`                |
| Remote compaction notice policy              | `src/remote/remoteCompactionNotice.ts`       |
| Host activity event shape                    | `src/sidebar/HostActivity.ts`                |
| Finished-turn mirroring to remote chats      | `src/sidebar/turnMirrorWiring.ts`            |
| Streaming Ollama native client               | `src/llm/OllamaNativeClient.ts`              |
| Ollama response-frame schema, safe body and usage normalization | `src/llm/ollamaResponse.ts` |
| Ollama-native stream tool-call accumulation: slot reuse, whole vs fragment arguments | `src/llm/ollamaToolCallAccumulator.ts` |
| OpenAI-compat request transport: header watchdog, non-2xx classification, reader hand-off | `src/llm/openAiRequestTransport.ts` |
| Request normalization (per-provider)         | `src/llm/RequestNormalizer.ts`               |
| llama-server media-marker neutralization     | `src/llm/mediaMarkerGuard.ts`                |
| Sampling parameter merge                     | `src/llm/SamplingMerge.ts`                   |
| System-prompt injection                      | `src/llm/SystemPromptInjector.ts`            |
| Nunjucks template engine                     | `src/llm/TemplateEngine.ts`                  |
| Thinking/channel tag stripper                | `src/llm/ThinkingChannelStripper.ts`         |
| HTML boilerplate stripper                    | `src/llm/HtmlDocumentBoilerplateStripper.ts` |

## Tools

| Concern                                    | Owner                                 |
| ------------------------------------------ | ------------------------------------- |
| Tool dispatch + capability/permission gate | `src/tools/ToolRegistry.ts`           |
| Tool-argument JSON type checks and range text for refusals | `src/tools/toolArgumentTypes.ts` |
| Retired argument shapes refused before anything runs (`edit_file`) | `src/tools/argumentAliases.ts` |
| The wording a refused tool call gets back (missing field, bad shape, schema refusal) | `src/tools/toolErrorText.ts` |
| Per-model tool output limits               | `src/tools/toolOutputLimits.ts`        |
| `read_tool_result` tool (re-read a capped tool result or past message by id, query or index) | `src/tools/toolResultTools.ts` |
| search_code capped result rendering        | `src/tools/searchCodeOutput.ts`        |
| Config-to-tool permission resolution       | `src/tools/PermissionResolver.ts`     |
| Tool registration entry point              | `src/tools/registerAllTools.ts`       |
| Agent messaging family registration | `src/tools/registerAgentMessagingTools.ts` |
| What the tool set is wired from, and the guards derived once per registration | `src/tools/registerAllToolsContext.ts` |
| Tool-audit registry snapshot              | `scripts/tool-audit-registry.ts`       |
| Built-in tools + active-editor access      | `src/tools/builtinTools.ts`           |
| Workspace-relative display paths for tool and turn text | `src/tools/displayPath.ts` |
| File reads, one file per call (`file_path`, `offset`, `limit`)         | `src/tools/readFileTool.ts`          |
| read_file size and result guards (50 MiB cap, result cap) | `src/tools/readFileGuards.ts` |
| read_file's one-range read of one file (binary refusal, document pages, line slicing) | `src/tools/readFileRange.ts` |
| Document extension dispatch + Telegram PDF text facade | `src/documents/index.ts` |
| PDF text extraction per page | `src/documents/pdf.ts` |
| Pure-JS DOMMatrix + scoped global install for the packaged read | `src/documents/pdfDomMatrix.ts` |
| DOCX text, headings and tables | `src/documents/docx.ts` |
| XLSX sheets, shared strings and formulas | `src/documents/xlsx.ts` |
| PPTX slides and speaker notes | `src/documents/pptx.ts` |
| ZIP central-directory validation and XML helpers | `src/documents/zipXml.ts` |
| PDF page rendering for `view_image` | `src/documents/pdfRenderer.ts` |
| PDF printing for `export_document` | `src/documents/pdfExport.ts` |
| Host-side Markdown to styled HTML | `src/documents/markdownToHtml.ts` |
| Markdown document structure to DOCX | `src/documents/docxFromMarkdown.ts` |
| Truncation-recovery write ceiling           | `src/tools/writeChunking.ts`          |
| File read/write tools                      | `src/tools/fileEditTools.ts`          |
| `delete_file` safety scan: size caps, `.git` and link detection, and the one workspace folder a permanent delete is free in | `src/tools/deleteSafety.ts` |
| Shared workspace file delivery validation  | `src/util/fileDeliveryValidation.ts` |
| `send_file` tool                           | `src/tools/sendFileTool.ts`           |
| `edit_file` tool                           | `src/tools/editFileTool.ts`           |
| `write_file` line-ending selection and result note | `src/tools/writeEol.ts`       |
| `old_str` matching + line-ending handling + uniform indent shift | `src/tools/editMatch.ts`              |
| Structured line-edit validation + tool     | `src/tools/structuredEditTool.ts`     |
| Line-edit refusal texts (stale/moved/repeated) | `src/tools/structuredEditRefusals.ts` |
| Trailing-whitespace repair of path arguments (`path`, `paths`, `cwd`) | `src/tools/pathArgTrim.ts` |
| The file-length line a write result carries, and how its globs match | `src/tools/fileLengthWarning.ts` |
| The "new problems after this edit" note a write result carries: before/after snapshot, settle wait, diff | `src/tools/editDiagnostics.ts` |
| The VS Code-backed diagnostics source that note reads: the open that primes a closed file, the event, the workspace roots it will open inside | `src/tools/editDiagnosticsSource.ts` |
| The sentences that note falls back on when no check happened: not checked, nothing reported (with the reason a file was not opened), the time clause | `src/tools/editDiagnosticsNotes.ts` |
| Code + file search tools (ripgrep)         | `src/tools/dirTools.ts`               |
| `search_code`: dispatch — parse, crawl, secret gate, result | `src/tools/searchCodeTool.ts` |
| `search_code`: the definition the model reads, and the `context` bounds its description quotes | `src/tools/searchCodeSchema.ts` |
| `search_code`: argument normalisation (clamps, the output enum, the newline check) and the crawl call | `src/tools/searchCodeRequest.ts` |
| `search_code`: the drop-and-count secret gate over one page, and the notes a result carries | `src/tools/searchCodeResult.ts` |
| `search_code`: the ripgrep crawl, its argv and its page limit | `src/tools/searchCodeCrawl.ts` |
| Which paths are secrets, and how a path is matched | `src/tools/secretPaths.ts`       |
| Which paths the agent may not change (Forge's own files, and `config.yaml` only while its security settings are still inside it) | `src/tools/ownerPaths.ts` (its two application surfaces: `src/tools/ownerPathsShell.ts`, `src/tools/ownerPathsWriteGuard.ts`) |
| Which shell argument positions are reads, not writes (interpreters, `cp`/`Copy-Item`, inline `--target=`) | `src/tools/shellWritePositions.ts` |
| Which hosts a chat may reach (a fetch, its redirects, a preview page's scripts), and what a fetch asks for | `src/tools/fetchHostApprovals.ts` |
| Search scope: excludes + named-path rule   | `src/tools/searchScope.ts`            |
| search_code snippet/result size bounds     | `src/tools/searchSnippet.ts`          |
| list_directory + size/age formatting       | `src/tools/listDirectoryTool.ts`      |
| `shell` tool: dispatch — plan, classify, run | `src/tools/shellTool.ts` |
| `shell`: the eager definition the audit catalog reads, and the advertised one the describe step builds | `src/tools/shellToolSchema.ts` |
| `shell`: the approval card per classification, and the rule that picks its approval key | `src/tools/shellToolApproval.ts` |
| `shell`: the handler's steps — validate, refusal text, wake decision, child environment, background and foreground run | `src/tools/shellToolRun.ts` |
| `shell`: the mechanical CI-lock wait before a heavy command — the matcher, the lock read, the liveness proof, the foreground wait and the background wrapper's spawn | `src/tools/shellCiWait.ts` |
| The detached wrapper's own program text: waits for the CI lock, then spawns the command and enforces its timeout after the wait | `src/tools/ciWaitWrapperSource.ts` |
| Which program each shell segment runs — the reading the heavy-command matcher and stop check S1 must agree on | `src/tools/shellProgramPosition.ts` |
| Program each shell segment runs (basename, arguments, introducer and flag skip), read by the gate matcher and the printed-status reader (BL-114 split) | `src/tools/shellSegmentProgram.ts` |
| Printed-status reader of the gate-status evidence path: whether an echo/printf or a saved `$?` printed the gate status into the output, and the unique-line and last-line rules (BL-114 split) | `src/tools/shellPrintedStatus.ts` |
| Regex-pattern layer of the gate-status detection: the capture-group source for an echo/printf printing a saved or direct shell status (both branches), and the refusal when a free placeholder sits on both sides of the status | `src/tools/shellSavedStatusPattern.ts` |
| Shell word model the status path reads: quote kind and flags per tokenized word, and the unquoted-blank rule | `src/tools/shellWords.ts` |
| Splitting a command line into parts (quote-aware words, operators, the part each one ended) that the program and status readers consume | `src/tools/shellCommandParts.ts` |
| Conservative refusals of the gate-status evidence path, by whole class: reserved words and state builtins (backslash-escaped too), function definitions, `&` and process substitution, IFS, a CR that is not a line ending, command substitution, comment words, `$'`/`$"`, `$[`, `${…}` that is not a plain name, `name[`, `=(`, heredocs, special shell variables as a saved name; plus printing-segment words | `src/tools/shellStatusRefusals.ts` |
| Shell call classification cache and attended Clanker refusal release | `src/tools/shellToolCallGate.ts` |
| Shell `timeout_ms` hint text and argument check | `src/tools/shellToolTimeout.ts` |
| Hints appended to a command's result (PowerShell vs POSIX syntax, missing git identity) | `src/tools/commandHints.ts` |
| Background-execution registry (~/.forge/background-execs/, reaped after a killed host) | `src/tools/backgroundRegistry.ts` |
| Background-execution ledger (~/.forge/executions/, the lost report a new window shows after a reload) | `src/tools/backgroundExecutionLedger.ts` |
| Background-execution read-only views (job outcome + output between cursors) | `src/tools/backgroundExecutionSnapshot.ts` |
| Child-process event wiring for one execution: timeout kill, output pipes, error/close mapping, inherited-child drain | `src/tools/backgroundExecutionHandlers.ts` |
| Shell command classification (read-only/normal/dangerous/refused) | `src/tools/shellPolicy.ts` |
| Shell verdict assembly: the per-statement scan, the two secret questions, the rewrites, the record the gates read | `src/tools/shellPolicyVerdict.ts` |
| Shell grouping syntax scanned for nested commands: command substitution, backticks, brace and paren blocks | `src/tools/shellNestedBlocks.ts` |
| Shell scripts read and added to command classification | `src/tools/shellScriptFiles.ts` |
| `shell`: whether every target of a recursive delete sits in a folder delete_file accepts — the answer that picks redirect or owner card | `src/tools/shellDeleteContainment.ts` |
| `shell`: the workspace .forge/tmp scratch-delete carve-out — one statement, one folder, no links, else the card stays | `src/tools/shellTempDelete.ts` |
| Which token lists are read-only invocations (the program table + argument checks) | `src/tools/shellReadOnlyRules.ts` |
| Shell program names, the command-position matcher every deny rule reads, and Git global-option tokens | `src/tools/shellCommandTokens.ts` |
| The shell command-line parser: statements, separators, redirection targets, what can still be a read | `src/tools/shellCommandParse.ts` |
| Bash heredoc bodies split out before shell classification | `src/tools/shellHeredoc.ts` |
| Shell/git output cap + spill files          | `src/tools/shellOutput.ts`            |
| Git Bash `grep` abort recovery: merges a read-only command's grep patterns into one `grep -E -e` for a bounded retry | `src/tools/shellGrepRetry.ts` |
| Exec child-process helpers                 | `src/tools/execHelpers.ts`            |
| Git Bash / program resolution              | `src/tools/execProgramResolver.ts`    |
| Windows Restart Manager file-holder lookup | `src/util/windowsFileHolders.ts` |
| Git tools (status, diff, commit)           | `src/tools/gitTools.ts`               |
| Restore card counts for files or folders   | `src/tools/restoreFolderCounts.ts`    |
| Strict `git_read` operation schema/dispatch | `src/tools/gitReadTool.ts`           |
| Git read-operation handlers                 | `src/tools/gitReadTools.ts`          |
| Notebook read/edit tools                    | `src/tools/notebookTools.ts`         |
| Git handle, execution, status parsing      | `src/tools/gitRepo.ts`                |
| Git repository discovery + selection       | `src/tools/gitDiscovery.ts`           |
| Git tracked/ignored state of a path        | `src/tools/gitTrackedStatus.ts`       |
| git log argv, framing and parsing          | `src/tools/gitLog.ts`                 |
| Search provider requests and result formatting (DuckDuckGo / Tavily) | `src/tools/searchTool.ts` |
| DuckDuckGo HTML result extraction and anomaly detection | `src/tools/searchToolDuckDuckGo.ts` |
| HTML to plain text for fetched web pages                | `src/util/htmlText.ts` |
| URL fetch tool: redirects, response limits and tool wiring — the guard itself is owned by the row below | `src/tools/fetchTool.ts` |
| SSRF primitives + pinned-agent factory shared by `web_fetch` and the render-html preview | `src/tools/webFetchSsrf.ts` |
| Bounded streamed response text reader (shared web and jobs fetch) | `src/util/readTextCapped.ts` |
| `code_intel` symbol listing (document and workspace symbols), and the document priming every language-service call needs | `src/tools/lspTools.ts` |
| Diagnostics reading for `code_intel`, and the `path:line: severity code: message` spelling both diagnostics readers share | `src/tools/lspDiagnosticsTools.ts` |
| `code_intel` position operations — hover, definition, references, implementations, with the loading retry and the text-search gap note | `src/tools/lspPositionTools.ts` |
| LSP location and symbol-result formatting | `src/tools/lspFormat.ts` |
| Workspace memory store: folder scan, write loop, duplicate healing, migration | `src/memory/memoryStore.ts` |
| Workspace memory record shape, frontmatter encode/decode, file naming | `src/memory/memoryFileFormat.ts` |
| Legacy Memento-backed workspace memory (fallback after a failed migration) | `src/memory/memoryLegacyMemento.ts` |
| Workspace memory tool schemas and handlers | `src/tools/memoryTools.ts`            |
| UX tools (show_diff, open_file)            | `src/tools/uxTools.ts`                |
| Clipboard tools (copy/read_clipboard)      | `src/tools/clipboardTools.ts`         |
| Power tools (sleep, wake timer, WoL info)  | `src/tools/powerTools.ts`             |
| Denylist (dangerous command filter)        | `src/tools/DenyList.ts`               |
| Whole-tree git add / commit sweep detection the Denylist's one sweep rule reads | `src/tools/shellGitSweepRules.ts` |
| The git checkout/restore discard predicates the Denylist reads               | `src/tools/shellGitCheckoutRules.ts` |
| The recursive-delete approval key: which folder an owner may allow once for an `rdelete:` rule | `src/tools/shellRdeleteKey.ts` |
| The plain-push approval key: which remote refs an owner may allow once for a `gitpush:` rule | `src/tools/shellGitPushKey.ts` |
| Shell deletes refused outright: a `.git` delete/move, and a recursive delete of `.`/a root/a home/a wildcard | `src/tools/shellCatastrophicRules.ts` |
| Destructive and persistent shell commands that get a card: find-delete, disk wipes, .NET file deletes, writes to shell profiles/git hooks/authorized_keys, code-running git config, crontab writes, scheduled-task creates | `src/tools/shellPersistenceRules.ts` |
| Shell command-string extraction and control statement normalization | `src/tools/shellCommandStrings.ts` |
| User confirmation request + response flow  | `src/sidebar/approval/ToolApprovalService.ts`  |
| Tool strip (remove tools from request)     | `src/tools/StripTools.ts`             |
| Structured output / fallback tool parser   | `src/tools/StructuredOutputParser.ts` |
| Tool call JSON-fence fallback converter    | `src/tools/ToolCallFallback.ts`       |
| Fallback tool-format prompt instructions   | `src/tools/FallbackToolPrompt.ts`     |
| `get_system_status` tool                   | `src/tools/systemStatusTool.ts`       |
| Semantic codebase search tool              | `src/tools/semanticSearchTool.ts`     |
| MCP client bridge (external MCP servers)   | `src/tools/mcpBridge.ts`              |
| Demand-loaded native and MCP tool groups  | `src/tools/lazyToolGroups.ts`         |
| `board_post` and `board_read` schemas, validation and output paging | `src/tools/agentBoardTools.ts` |
| Text-form tool calls and their report row | `src/tools/textCallDefinitions.ts`  |
| `load_tool_group` discovery tool           | `src/tools/toolGroupTools.ts`         |
| The default tool offer (21 names, offered shapes) | `test/unit/DefaultToolSchemas.test.ts` |
| Retired argument names kept out of shipped text | `test/unit/RetiredArgumentWording.test.ts` (refusal table: `src/tools/argumentAliases.ts`) |
| Refusals never point at a hidden tool without a route | `test/unit/HiddenToolNextStepText.test.ts` |
| Static native lazy group names             | `src/config/toolGroupNames.ts`        |
| Tool-result size capping                   | `src/tools/resultCap.ts`              |
| Bundled ripgrep executable resolution      | `src/tools/RipgrepResolver.ts`        |
| Language-server project priming and identifier text search | `src/tools/symbolSearch.ts` |
| `list_agent_targets` tool (models + CLI targets) | `src/tools/listAgentTargetsTool.ts` |
| Delegation target VRAM classification      | `src/agentMesh/links/eligibility.ts`       |
| Per-turn tool allowlist + call-budget      | `src/tools/ToolBudget.ts`             |
| Plan rendering + `isPlanFinished` + `PLAN_GUIDANCE` | `src/tools/planTools.ts`              |
| `view_image` tool                          | `src/tools/imageTool.ts`              |
| `export_document` tool (source/output validation and checkpointed write) | `src/tools/exportDocumentTool.ts` |
| `send_file` tool (workspace + screenshot-dir delivery) | `src/tools/sendFileTool.ts` |
| `render_html_to_image` tool (schema, mode dispatch, image-mode naming and delivery) | `src/tools/renderHtmlToImageTool.ts` |
| Shared render-browser launch hardening, abort/timeout cleanup and preview origin | `src/tools/renderHtml/renderBrowser.ts` |
| Inert HTML→PNG rendering and full-page height cap | `src/tools/renderHtml/renderEngine.ts` |
| Interactive HTML preview (guarded request routing, frame capture and page diagnostics) | `src/tools/renderHtml/previewRenderer.ts` |
| Preview resource transport (host-side fetch of routed requests, redirects re-checked per hop, byte cap) | `src/tools/renderHtml/previewFetch.ts` |
| `render_html_to_image` input validation (HTML size cap, workspace file read, viewport bounds) | `src/tools/renderHtml/htmlInput.ts` |
| `render_html_to_image` preview mode (result text, vision-gated image part; saves and sends nothing) | `src/tools/renderHtml/previewMode.ts` |
| Shader discovery in workspace files (WGSL/GLSL files, typed script blocks, string literals; source-line mapping) | `src/tools/renderHtml/shaderExtract.ts` |
| `render_html_to_image` shader_check mode (isolated software-adapter compile, diagnostics with file locations) | `src/tools/renderHtml/shaderCheck.ts` |
| Code-point length counting (schema/Telegram char limits) | `src/util/codePoints.ts` |
| `generate_image` tool + save/deliver       | `src/tools/imageGeneration/generateImageTool.ts` |
| Local multi-variation render: dependency build, reference-collision guard, PNG probe, variation result text | `src/tools/imageGeneration/generateImageToolVariations.ts` |
| Cloud `/v1/images/generations` backend     | `src/tools/imageGeneration/cloudImageBackend.ts` |
| Local `/sdapi/v1/txt2img` backend          | `src/tools/imageGeneration/sdcppImageBackend.ts` |
| VRAM gate shared by local generation and `upscale_image` | `src/tools/imageGeneration/sdcppVramGate.ts` |
| Media GPU lease protocol shared with local image generation and media rendering | `src/media/mediaGpuLease.ts` |
| `media:` configuration schema                  | `src/config/mediaSchema.ts`            |
| Media setup report (sidebar and Telegram)    | `src/media/mediaSetupCheck.ts`          |
| Laptop↔desktop remote media wire contract (routes, schemas, error texts) | `src/media/remoteMediaContract.ts` |
| Desktop media jobs: FIFO queue, TTL sweep, approval gate with `cloud_relay.media` as standing consent | `src/media/remoteMediaJobs.ts` |
| Remote media job tools: the job-scoped generate/upscale instances and the `REMOTE_MEDIA_PATH_ARGS` path-argument rewrite | `src/media/remoteMediaJobTools.ts` |
| Desktop media job folder: `job.json` record, owner pid, inputs/out layout | `src/media/remoteMediaJobStore.ts` |
| Served-backend media capabilities payload (backends, tools[], refused[], body cap) | `src/media/remoteMediaCapabilities.ts` |
| The five `/v1/media/*` relay route handlers | `src/media/remoteMediaRoutes.ts` |
| `remote_media`: laptop switch + group-name rule | `src/config/remoteMediaSchema.ts` |
| Laptop→desktop media HTTP calls (capabilities, job submit/poll/cancel, file download) | `src/tools/remoteMedia/remoteMediaClient.ts` |
| Laptop `generate_image` / `upscale_image` aimed at the desktop (cache, approval, path moves, saves) | `src/tools/remoteMedia/remoteMediaTools.ts` |
| Laptop-side path handling: upload names made unique per job, output-vs-reference refusal, where a result lands | `src/tools/remoteMedia/remoteMediaInputs.ts` |
| Remote media result text: desktop paths reduced to bare names on the desktop, names rewritten to laptop paths on the laptop | `src/media/remoteMediaResultText.ts` |
| Media half of Connect to my desktop and Check connection (probe, config additions, check line) | `src/vscode/desktopConnectMedia.ts` |
| `generate_video` tool                       | `src/tools/media/generateVideoTool.ts`  |
| `generate_video` stage runner               | `src/tools/media/generateVideoRunner.ts` |
| `generate_music` tool                       | `src/tools/media/generateMusicTool.ts`  |
| `generate_music` stage runner               | `src/tools/media/generateMusicRunner.ts` |
| generate_music result text: header, execution notice, edit-source line, assembled result | `src/tools/media/generateMusicResult.ts` |
| Media source-file copies and accepted audio extensions | `src/tools/media/mediaInputFiles.ts` |
| Telegram media previews and workspace-relative paths | `src/tools/media/mediaDelivery.ts` |
| Finished-run delivery report: how many chats got the file, or the one reason it did not | `src/tools/media/mediaRunDelivery.ts` |
| Tempo, key and meter for a music run: which value was used and where it came from | `src/tools/media/musicTempoKey.ts` |
| Staged input still picture size (ffprobe) and the aspect-mismatch line | `src/tools/media/mediaInputSize.ts` |
| Which server a configured model name runs on (engine, endpoint), for the never-unload match | `src/tools/media/mediaModelIdentity.ts` |
| `image_generation:` config schema          | `src/config/imageGenerationSchema.ts` |
| `upscale_image` tool (input cap, VRAM gate, one-shot `sd-cli` pass, `_x4.png` naming/delivery) | `src/tools/imageGeneration/upscaleImageTool.ts` |
| `image_generation.upscale:` config schema   | `src/config/imageUpscaleSchema.ts` |
| `image_search` tool + attachment pick       | `src/tools/imageSearch/imageSearchTool.ts` |
| SerpApi Google Lens call + result trimming | `src/tools/imageSearch/serpApiLens.ts` |
| Litterbox temporary image upload           | `src/tools/imageSearch/litterboxUpload.ts` |
| Search thumbnail pick/download/prune       | `src/tools/imageSearch/imageThumbnails.ts` |
| SerpApi transport + error surfacing        | `src/tools/imageSearch/serpApi.ts`    |
| SerpApi Yandex Images call + formatting    | `src/tools/imageSearch/yandexImages.ts` |
| `image_search:` config schema              | `src/config/imageSearchSchema.ts` |
| Tool image thumbnail URLs: workspace + screenshots (webview) | `webview-ui/src/workspaceRootUri.ts` |
| `view_video` tool definition + handler     | `src/tools/videoTool.ts`              |
| ffmpeg probe + frame extraction            | `src/tools/videoExtract.ts`           |
| ffmpeg/ffprobe executable discovery        | `src/tools/ffmpegLocate.ts`           |
| Browser session lifecycle (system channel, lazy playwright-core) | `src/tools/browser/BrowserSessionManager.ts` |
| The browser session-lost error text: what a tool call answers when no live session exists | `src/tools/browser/browserSessionLost.ts` |
| Throwaway Chromium profile + per-channel blank-password seed (`%LOCALAPPDATA%\forge-llm\browser-seed\<channel>.json`) | `src/tools/browser/seededBrowser.ts` |
| Force-stop of one throwaway profile's browser processes (matched by its unique `--user-data-dir`, never by name) | `src/tools/browser/profileProcesses.ts` |
| Browser input-action guards (coordinate bounds, locator timeout, failure naming) | `src/tools/browser/browserActionGuards.ts` |
| Browser text-input mode for an inspected node (fill vs dropdown option) | `src/tools/browser/browserTextInput.ts` |
| Browser action tools that read a tab (`browser_screenshot`, `browser_inspect`) | `src/tools/browser/browserActionReadTools.ts` |
| Browser action tools that change a tab (`browser_click`, `browser_type`, `browser_press`, `browser_scroll`, `browser_hover`, `browser_drag`) | `src/tools/browser/browserActionInputTools.ts` |
| The parameter schemas the browser action tools repeat, in one wording | `src/tools/browser/browserActionParameters.ts` |
| Screenshot root, per-chat capture folder, `FORGE_SCREENSHOT_DIR` override, atomic writer, delete-with-owner | `src/tools/screenshots.ts` |
| Desktop driver contract (SendInput/GDI impl lands Phase 2) | `src/tools/desktop/DesktopDriver.ts` |
| Desktop tool approval predicates (window-capture binding, cloud monitor gate, system chords, consequential) | `src/tools/desktop/desktopApprovals.ts` |
| Desktop B2 target-window gate (refused windows, foreground + rect check, `allow_vscode` revocation) | `src/tools/desktop/targetWindowGate.ts` |
| Desktop driver wrapper (approval binding, coordinate transform, identity) | `src/tools/desktop/PowerShellDesktopDriver.ts` |
| Desktop target binding (capture/focus responses bound to approvals, window listing and lookup) | `src/tools/desktop/desktopTargetBinding.ts` |
| Desktop driver process transport (spawn/fallback, per-request timeout, respawn, release-all backstop) | `src/tools/desktop/PowerShellTransport.ts` |
| Desktop screen-reading and target-binding tools (`desktop_capture`, `desktop_windows`, `desktop_focus_window`) | `src/tools/desktop/desktopScreenTools.ts` |
| Desktop coordinate-input tools (`desktop_move_mouse`, `desktop_click`, `desktop_drag`, `desktop_scroll`) | `src/tools/desktop/desktopPointerTools.ts` |
| Desktop text-input tools (`desktop_type`, `desktop_press`) | `src/tools/desktop/desktopKeyboardTools.ts` |
| Anthropic-shaped desktop actions factory: driver seam, shared approvals, the thirteen opt-in tools | `src/tools/desktop/desktopAnthropicTools.ts` |
| Anthropic-shaped pointer actions (`desktop_left_click` … `desktop_triple_click`, drag, mouse down/up, wheel) | `src/tools/desktop/desktopAnthropicPointerTools.ts` |
| Anthropic-shaped key actions (`desktop_key`, `desktop_hold_key`) | `src/tools/desktop/desktopAnthropicKeyTools.ts` |
| Anthropic-shaped read-only actions (`desktop_zoom`, `desktop_cursor_position`) | `src/tools/desktop/desktopAnthropicScreenTools.ts` |
| Desktop input tool names and the turn-end release guard (rev 2 §R4) | `src/tools/desktop/desktopInputTools.ts` |

## Skills

| Concern                                              | Owner                                    |
| ---------------------------------------------------- | ---------------------------------------- |
| Skill roots, folder walk, `SKILL.md` frontmatter parse, later-root-wins shadowing, symlink containment, skip-with-reason | `src/skills/discover.ts` |
| "Is this resolved path inside that resolved folder" (the check a symlink has to pass) | `src/skills/paths.ts` |
| Reading one skill out for `load_skill`: body, script and reference real paths, `config.json` never read | `src/skills/loadSkill.ts` |
| Catalog text: header (the trust rule), one line per skill, 4,000-char cap and the count it cut | `src/skills/catalog.ts` |
| The three roots as a live object, the per-conversation frozen catalog, and the once-per-root-set skip log | `src/skills/skillsService.ts` |
| Building the skills service for an activation (its getters, and its log line) | `src/skills/createSkillsService.ts` |
| `load_skill` schema and tool handoff (eager, ungrouped, `skills:` is the gate) | `src/tools/loadSkillTool.ts` |
| The skills catalog template (layout only; the header and line format come from `catalog.ts`) | `config/templates/builtin/skills.njk` |
| Shipped skills, and the `.vscodeignore` exceptions that keep `SKILL.md` in the VSIX | `resources/skills/` and `.vscodeignore` |
| The board protocol (consent rounds, lane reports) as one rule set shipped to both agent kinds — the CLI agents and Forge's own `load_skill` | `resources/skills/forge-board/references/BOARD_PROTOCOL.md` (the only copy), hoisted into the installed CLI skill folder by `src/agentMesh/bus/agentSkillInstall.ts` and guarded by `test/unit/ForgeBoardSkillParity.test.ts` |
| The skills catalog reaching a prompt: provider set on the engine, read once per turn | `src/llm/TemplateEngine.ts` (wired in `src/extension.ts`, read in `ModelTurn.ts` / `PromptRun.ts`) |

## Semantic Search

| Concern                                  | Owner                            |
| ---------------------------------------- | -------------------------------- |
| Index build/update + query orchestration | `src/search/IndexManager.ts`     |
| Chunk build: file paths to embedded, batch-sized chunks (narrow context, no private widening) | `src/search/chunkBuilder.ts` |
| Search-index config defaults and derived paths: embeddings globs, token budget, model path | `src/search/indexSettings.ts` |
| Single-flight background reindex join    | `src/search/backgroundReindex.ts` |
| Off-main-thread binary index load/save   | `src/search/indexStorage.ts`     |
| Worker scripts for binary index load/save | `src/search/indexStorageWorkers.ts` |
| Superseded index file cleanup (legacy JSON, dead temp files) | `src/search/indexCleanup.ts` |
| Workspace file discovery + eligibility   | `src/search/workspaceFiles.ts`   |
| Embedding HTTP client (/v1/embeddings)   | `src/search/EmbeddingClient.ts`  |
| Exact token count (/tokenize)            | `src/search/TokenCounter.ts`     |
| Embedding token budget + byte bound      | `src/search/embeddingBudget.ts`  |
| Embedding task-prefix formatting         | `src/search/embeddingPrompts.ts` |
| File chunking + chunk hashing            | `src/search/chunking.ts`         |
| Vector math (cosine similarity)          | `src/search/semanticMath.ts`     |
| Search index types                       | `src/search/types.ts`            |

## Config

| Concern                                                 | Owner                                |
| ------------------------------------------------------- | ------------------------------------ |
| `config.yaml` schema (Zod)                              | `src/config/schema.ts`               |
| MCP server block (Zod) and its tool-permission enum      | `src/config/mcpServerSchema.ts`      |
| Search block (Zod) and the removed-Brave tombstone refine | `src/config/searchSchema.ts`        |
| Top-level monitor UPS configuration schema             | `src/config/monitorSchema.ts`        |
| Top-level video configuration schema                   | `src/config/videoSchema.ts`          |
| Runtime CLI target discovery and expiring chat-scoped target ids | `src/agentMesh/links/agentTargets.ts` |
| Per-agent existing-session store queries and uncapped `findInStore` lookup | `src/agentMesh/links/agentTargetStores.ts` |
| Explicit CLI target execution without changing links or defaults | `src/agentMesh/links/selectedAgentAsk.ts` |
| Model-facing CLI target discovery tool | `src/tools/listAgentTargetsTool.ts` |
| Model config schema (model/profile/active/group field)  | `src/config/modelSchema.ts`          |
| Remote config schema (queue/auth/attachments/aliases)   | `src/config/remoteSchema.ts`         |
| Shared Zod primitives (groups/spawn/sampling)           | `src/config/schemaShared.ts`         |
| `extra_llama_server_args` flag guard: the flags config.yaml may not use to rebind, swap or re-size the server, and the message that says why | `src/config/llamaExtraArgsGuard.ts` |
| `tools:` block schema (file-length warning, `edit_diagnostics`) and the `skills:` block | `src/config/toolsSchema.ts` |
| Config load + validation                                | `src/config/ConfigLoader.ts`         |
| Warn when two engines on one endpoint report the same model | `src/config/sharedEndpointEngines.ts` |
| `~/.forge/policy.yaml` schema (the owner's policy file) | `src/config/policySchema.ts`         |
| Policy file read + "one key, one file" rule             | `src/config/PolicyLoader.ts`         |
| Phase 3 enforcement: policy keys, program names and unapproved hosts config.yaml may no longer hold | `src/config/PolicyLoader.ts` |
| `Forge: Lock policy.yaml` / `Unlock policy.yaml` — the lock state, read back from the file | `src/config/policyLock.ts` |
| The card rule: which call leaves the machine, which chat is flagged, and the refusal wording per flag | `src/sidebar/approval/untrustedExitPolicy.ts` |
| Both chat flags (a secret read, outside content) and the transcript re-derivation that fails CLOSED | `src/tools/exfilTaint.ts` |
| The tool contract: what a registered tool declares (`untrustedResult`, `reachesOut`, `cardTextOnly`, `approvalKey`) | `src/tools/toolContract.ts` |
| Which shell command reaches a host (`networkReaching`, additive to the classification) | `src/tools/shellPolicy.ts` |
| The approval key: what a gated call has to be allowed to do, and the fail-closed rule that leaves it unkeyable | `src/approval/approvalKey.ts` |
| The key grammar: how a path compares, what a rule is allowed to name, whether a rule covers a requirement | `src/approval/approvalKeyGrammar.ts` |
| Human-readable names for approval keys | `src/approval/approvalKeyWords.ts` |
| The chat's approval rules: what may be stored, the fetch-store split for `net:`, and what clears them | `src/approval/chatApprovalRules.ts` |
| The chat-rule decision: one gated call in, one verdict out, and the `allow`/`always` writes that follow the owner's click | `src/sidebar/approval/chatRuleApproval.ts` |
| Chat approval write result and owner-facing message | `src/sidebar/approval/approvalChatWriter.ts` |
| Owner policy approval matching, unattended allow lists and `/approvals` policy rows | `src/approval/approvalPolicyRules.ts` |
| Current-window policy rules after an owner click | `src/sidebar/approval/approvalPolicySession.ts` |
| “Always in this project” write and locked-policy behavior | `src/sidebar/approval/approvalProjectWriter.ts` |
| Where a chat's Clanker flag lives (its record), the pair the queue reads and writes, and what `/clear` clears | `src/sidebar/chatClanker.ts` |
| Which program a shell statement reaches a host through, and the key name it gets | `src/tools/shellNetworkPrograms.ts` |
| Which arguments of a shell command read a secret file, and whether one file can be named | `src/tools/shellSecretReads.ts` |
| Which file a glob or `<rev>:<path>` read argument could name, and the `rev:path` split shared with `git_read` | `src/tools/secretReadTargets.ts` |
| Whether a recursive search (`grep -r`, `rg`, `findstr /s`, `Get-ChildItem -Recurse \| Select-String`) taints the chat with a secret file its tool would read | `src/tools/recursiveSecretSearch.ts` |
| Approval card timeout state, kept apart from the queue | `src/sidebar/approval/approvalTimeoutState.ts` |
| Closing the tool calls a reload left running | `src/sidebar/conversation/interruptedToolCalls.ts` |
| `engines`/`model_hosts` schema (programs Forge runs, and the `gpus` a server occupies) | `src/config/engineSchema.ts` |
| Policy migration YAML node utilities (vscode-free)      | `src/config/policyYamlNodes.ts`      |
| Model endpoint host classes: loopback, private, host of an endpoint (pure, no `fs`) | `src/config/hostAddress.ts` |
| Workspace config trust: which programs and endpoints a workspace config.yaml may run or reach (pure, no `fs`, no `vscode`) | `src/config/workspaceConfigScan.ts` |
| Workspace config trust gate: held-back items, locked permissions, modal lines (pure) | `src/config/workspaceConfigTrust.ts` |
| Workspace config trust record: globalState entry, realpath keys, declined ids (pure) | `src/config/workspaceConfigTrustRecord.ts` |
| Workspace config trust prompt, reader and forget command (VS Code) | `src/vscode/workspaceConfigTrustPrompt.ts` |
| config.yaml file watcher and reload pipeline | `src/config/configWatcher.ts` |
| `Forge: Move security settings to policy.yaml`          | `src/config/policyMigration.ts`      |
| Policy-key write routing (which file holds the key)     | `src/config/ConfigWriter.ts`         |
| Model references: which config fields name a model      | `src/config/modelReferences.ts`      |
| Post-schema cross-block checks (loader + writer)        | `src/config/configChecks.ts`         |
| Two-flavor model/profile/alias resolver                 | `src/config/ConfigResolver.ts`       |
| Config + model types                                    | `src/config/types.ts`                |
| Config types: model/group/profile entries               | `src/config/modelTypes.ts`           |
| Image, video, music and voice configuration types        | `src/config/mediaTypes.ts`           |
| Comment-preserving config writer (entry point)          | `src/config/ConfigWriter.ts`         |
| YAML Document mutation helpers (set/add/remove)         | `src/config/ConfigWriterHelpers.ts`  |
| Groups migration orchestration + resolved-diff verifier | `src/config/ConfigMigrator.ts`       |
| Groups migration clustering/lifting heuristic           | `src/config/ConfigGroupHeuristic.ts` |
| Schema-valid starter config generation                  | `src/config/StarterConfig.ts`        |
| Setup trust switches (Step 0 labels, config keys they turn on) | `src/config/trustSwitches.ts` |
| User-facing config example                              | `config/config.example.yaml`         |

## VS Code Integration

| Concern                              | Owner                            |
| ------------------------------------ | -------------------------------- |
| Status bar (backend state indicator) | `src/vscode/BackendStatusBar.ts` |
| Native VS Code commands              | `src/vscode/nativeCommands.ts`   |
| `Forge: Check Media Setup`            | `src/vscode/mediaCommands.ts`    |
| Stale build: window vs installed    | `src/vscode/staleBuild.ts`        |
| Editor-context commands              | `src/vscode/editorCommands.ts`   |
| Command behaviour (prefill, run)     | `src/vscode/commandHelpers.ts`   |
| Shared command dependency type       | `src/vscode/commandDeps.ts`      |
| Checkpoint settings -> stack         | `src/vscode/checkpointSetup.ts`  |
| Activation Keep/Undo editor registrations | `src/vscode/keepUndoSetup.ts` |
| Tool services, registry and MCP activation setup | `src/vscode/toolActivationSetup.ts` |
| Extension command and file code-action activation registrations | `src/vscode/commandRegistrationSetup.ts` |
| config.yaml hot-reload               | `src/vscode/configReload.ts`     |
| SecretStorage setup commands         | `src/vscode/secretCommands.ts`   |
| Model-control palette commands       | `src/vscode/controlCommands.ts`  |
| Code action provider (quick fixes)   | `src/vscode/codeActions.ts`      |
| Editor context collector             | `src/vscode/editorContext.ts`    |
| Scratch document (markdown preview)  | `src/vscode/scratchDocuments.ts` |
| Sidebar/panel + Keep/Undo commands   | `src/vscode/sidebarCommands.ts`  |
| Config bootstrap (first load, setup fallback) | `src/vscode/configBootstrap.ts` |
| Remote runtime setup (channels, config setters, wake relay) | `src/vscode/remoteRuntimeSetup.ts` |
| A notification that closes itself after 10 s of window focus (`showTransientNotice`) | `src/vscode/transientNotice.ts` |
| Shared VS Code window reload command (Telegram and agent bus) | `src/vscode/windowReload.ts` |
| Which VS Code remote kinds mean this window is hosted on another computer's behalf (`tunnel`, `ssh-remote`) | `src/vscode/remoteWindowKind.ts` |
| Workspace bootstrap (session migration, FORGE.md, the agent note, the four desktop-bridge commands) | `src/vscode/workspaceBootstrap.ts` |
| Index file watchers (save/create/delete/rename) | `src/vscode/indexWatchers.ts` |
| Sidebar lifecycle wiring and tracking (moved out of activation) | `src/vscode/sidebarActivation.ts` |
| Agent route report builders (chats and peer view) | `src/vscode/agentRouteReports.ts` |
| Bridge target discovery helpers (local, receiving, workspace) | `src/vscode/bridgeTargets.ts` |

## Checkpoints

| Concern                                        | Owner                                     |
| ---------------------------------------------- | ----------------------------------------- |
| Per-turn checkpoint stack (public entry point) | `src/checkpoint/CheckpointStack.ts`       |
| Undo-history depth cap + review snapshots      | `src/checkpoint/checkpointHistory.ts`     |
| Disk-backed capture + commit                   | `src/checkpoint/DiskCheckpointStore.ts`   |
| Disk-backed restore + discard                  | `src/checkpoint/DiskCheckpointRestore.ts` |
| In-memory snapshot capture/restore             | `src/checkpoint/MemoryCheckpointState.ts` |
| Workspace/paths inventory walk                 | `src/checkpoint/CheckpointInventory.ts`   |
| On-disk manifest schema + versioning           | `src/checkpoint/CheckpointManifest.ts`    |
| Change detection + inventory comparison        | `src/checkpoint/CheckpointDiff.ts`        |
| Size/count limits + free-space assertions      | `src/checkpoint/CheckpointPolicy.ts`      |
| Atomic writes, hashing, abort checks           | `src/checkpoint/CheckpointFileIO.ts`      |
| Leftover-checkpoint reporting on startup       | `src/checkpoint/CheckpointRecovery.ts`    |

## Voice (STT/TTS transport — plan `VOICE_STT_TTS_IMPLEMENTATION_PLAN.md`, untracked history at git 45b754ea)

| Concern                                          | Owner                                  |
| ------------------------------------------------ | -------------------------------------- |
| Voice transport types + `WhisperRunner` contract | `src/voice/VoiceTypes.ts`              |
| Temp-audio ownership + disposal                  | `src/voice/VoiceOperation.ts`          |
| Audio -> 16 kHz mono WAV + silence trim          | `src/voice/AudioNormalizer.ts`         |
| Normalize -> transcribe -> admission rule        | `src/voice/VoiceIngress.ts`            |
| Keep the last dictation recording as insurance   | `src/voice/VoiceLastRecorder.ts`       |
| Transcript acceptance, refusal + echo filters    | `src/voice/TranscriptAcceptance.ts`    |
| Unconfirmed transcript state machine             | `src/voice/PendingVoiceDraft.ts`       |
| Spoken command grammar + gate correlation        | `src/voice/VoiceGrammar.ts`            |
| Voice session-log events                         | `src/voice/VoiceAudit.ts`              |
| Voice audit JSONL writer                         | `src/voice/VoiceAuditFileSink.ts`      |
| Tier A STT test double                           | `test/support/FakeWhisperRunner.ts`    |
| Spoken pronunciation of technical tokens         | `src/voice/SpeechLexicon.ts`           |
| Pronunciation lexicon data                       | `src/voice/lexicon.json`               |
| whisper.cpp process + argv                       | `src/voice/WhisperCppRunner.ts`        |
| Piper process + argv                             | `src/voice/PiperRunner.ts`             |
| Markdown -> speakable text                       | `src/voice/SpeechRenderer.ts`          |
| Spoken reply delivery                            | `src/remote/RemoteSpeechDelivery.ts`   |
| Telegram voice note -> draft -> prompt           | `src/remote/RemoteVoiceBridge.ts`      |
| Voice config-to-bridge assembly and draft wiring | `src/remote/remoteVoiceWiring.ts`      |
| Extension-level shared whisper-server lifecycle and runner resolution | `src/voice/SharedWhisperRunner.ts` |
| Bot API update -> `RemoteInboundEvent`           | `src/remote/TelegramInboundMapping.ts` |

ffmpeg discovery is NOT owned here — it stays `src/tools/ffmpegLocate.ts`, and
the configured override stays the existing `video.ffmpeg_path` key.

## Machine report (`/system`)

| Concern                                    | Owner                              |
| ------------------------------------------ | ---------------------------------- |
| Machine report struct + collection         | `src/system/SystemReport.ts`       |
| nvidia-smi / WDDM counter probes + parsers | `src/system/systemProbes.ts`       |
| Report rendering (sidebar/Telegram/tool)   | `src/system/formatSystemReport.ts` |
| Suspend + wake-timer commands (sole spawn) | `src/system/PowerControl.ts`       |
| Wake config parsing + report formatting    | `src/system/wakeInfo.ts`           |

## Persistent agent jobs (the 2026-09-14 plan is local history, not in the repo)

| Concern                                                    | Owner                                                          |
| ---------------------------------------------------------- | -------------------------------------------------------------- |
| Stale owner job approval policy warning | `src/jobs/approvalJobRuleWarnings.ts` |
| Job definition + state + run-log store (disk layout)       | `src/jobs/JobStore.ts`                                         |
| Stable job-name slug and unique job-id generation          | `src/jobs/jobId.ts`                                            |
| Job schema (Zod) + state / run-row types                   | `src/jobs/jobSchema.ts`                                        |
| Schedule math (`nextDue`, `isDue`, `wakeTimesFor`)         | `src/jobs/schedule.ts`                                         |
| Tick loop, lease, concurrency                               | `src/jobs/JobScheduler.ts`                                     |
| Single admitted model-job lane + pending admission ordering | `src/jobs/jobModelLane.ts`                                     |
| Scheduler lease acquisition (FileLease + wake reset)        | `src/jobs/jobLease.ts`                                         |
| Per-job run leaves: check, backoff, sleep-if-idle           | `src/jobs/jobRunLifecycle.ts`                                  |
| Failure threshold and next-due backoff math                 | `src/jobs/backoff.ts`                                          |
| CLI-agent consent gate for jobs (`jobs.allow_cli_agents`)  | `src/jobs/cliAgentGate.ts`                                     |
| Wake-task ownership (dedupe, lease-guarded delete)         | `src/jobs/schedulerWakes.ts`                                   |
| Home-window match (`jobs.home_workspace`) + non-home note  | `src/jobs/jobsHome.ts`                                         |
| Outbox write, local toast, summarize-waits-for-idle        | `src/jobs/JobDelivery.ts`                                      |
| Shown-once dedupe for a repeated failure notice (lease, state write) | `src/jobs/DedupedNotice.ts` |
| Coalescing outbox (one pending message per job)            | `src/jobs/JobOutbox.ts`                                        |
| `forge.sh notify`: an agent's Telegram message to the owner, queued in the job outbox | `src/backend/agentNotifyRoute.ts` |
| Gated jobs network fetch (release API, binary download)    | `src/jobs/jobsFetch.ts`                                        |
| Check kinds (github_release, github_issue, hf_discussion, disk_space, none) | `src/jobs/checks/github.ts`, `src/jobs/checks/huggingface.ts`, `src/jobs/checks/diskSpace.ts`  |
| Check kind tool_usage (writes the daily tool-usage files, never notifies) | `src/jobs/checks/toolUsage.ts` |
| Check dispatch + check context                             | `src/jobs/checks/runCheck.ts`                                |
| Check context + result types                               | `src/jobs/checks/checkTypes.ts`                                |
| Human-readable job description (for `/jobs`)               | `src/jobs/jobDescribe.ts`                                      |
| `manage_jobs` create confirmation text (enabled/disabled, agent model) | `src/jobs/jobCreateText.ts` |
| `manage_jobs` tool (create/update/pause/delete)            | `src/tools/jobTools.ts`                                        |
| The `manage_jobs` action bodies: what each action does to the store and what it reports back | `src/tools/jobToolActions.ts` |
| Job reference resolution (exact id/name, then substring) shared by `manage_jobs` and `/job` | `src/jobs/jobRefResolver.ts` |
| Discuss chat seeding (`manage_jobs` + `/job chat`)         | `src/jobs/jobDiscuss.ts`                                       |
| `agent_task` runner (unattended agent turn)                 | `src/jobs/agentTask.ts`                                        |
| Scheduled occurrence timing, durable completion snapshots and append-before-cleanup | `src/jobs/jobTiming.ts` |
| Synchronous cross-window run-log locking, idempotent append/fsync and row reads | `src/jobs/jobRunLog.ts` |
| Sessions panel Jobs tab: what the store says, as one snapshot | `src/jobs/jobPanelSnapshot.ts` (push bridge: `src/sidebar/jobPanelUpdates.ts`) |
| Soonest-first Jobs order: the panel sort over the scheduler's stored due date | `src/jobs/jobPanelOrder.ts` |
| Agent task prompt and final result parsing                  | `src/jobs/agentTaskPrompt.ts`                                  |
| `agent_task` durable run state (config backup path, crash recovery) | `src/jobs/agentTaskState.ts`                                   |
| `agent_task` step 7 (restart after turn, config rollback)          | `src/jobs/agentTaskRestart.ts`                                   |
| `agent_task` admission (GPU-gate sequencing, slot and quiet check, busy/TTL defer, `task_run` claim) | `src/jobs/agentTaskAdmission.ts`                                 |
| Local-GPU agent-task admission gate (hold file + sampled probe)  | `src/jobs/gpuIdleGate.ts`                                     |
| `agent_task` max_minutes cap (send + cancel race)                  | `src/jobs/agentTaskCap.ts`                                       |
| `retitle` action: which chats may be renamed (pure filter)          | `src/jobs/retitleCandidates.ts`                                  |
| `retitle` action: reading this workspace's chats off disk            | `src/jobs/retitleRecords.ts`                                     |
| `retitle` action: gates, model ask, host apply, run row             | `src/jobs/retitleRun.ts`                                          |
| `retitle` slot admission: GPU gate, shared slots, quiet check        | `src/jobs/retitleAdmission.ts`                                    |
| `agent_task` report (outcome mapping, report text)                 | `src/jobs/agentTaskReport.ts`                                    |
| A failed run the owner closed by finishing it in the job's chat     | `src/jobs/resumedRun.ts` (wired at `src/sidebar/sendPipelineWiring.ts`) |
| `llamacpp_update` action (stages 6-8, switch, rollback)    | `src/jobs/actions/llamacppUpdate.ts`                           |
| llama.cpp install pipeline (download, verify, smoke test)  | `src/jobs/actions/llamacppInstall.ts`                          |
| Scheduler-facing llamacpp action wrapper + busy gate       | `src/jobs/actions/llamacppAction.ts`                           |
| Staged build metadata + 24 h TTL                           | `src/jobs/actions/stagedBuild.ts`                              |
| llamacpp IO (sha256, extractZip, runCommand, setBinary)    | `src/jobs/actions/llamacppIo.ts`                               |
| Production jobs wiring (home-window gate, scheduler + action deps) | `src/vscode/jobsSetup.ts`                              |
| Telegram `/jobs` + `/job <n>` commands                     | `src/remote/RemoteJobCommands.ts`                              |
| Outbox watcher (drains the outbox to the owner chat)       | `src/remote/JobOutboxWatcher.ts`                               |
| Agent-bus files (ids, wait, replies, orphans, TTL)         | `src/agentMesh/bus/agentBus.ts`                                     |
| Agent board event store, thread projection, lock and repository key | `src/agentMesh/board/agentBoardStore.ts` |
| Agent board post rules: thread lookup and refusal texts, close, size warning, guarded wake | `src/agentMesh/board/agentBoardPost.ts` |
| Agent board shared labels: CLI target regex, author colour and label, clean display titles, thread participants | `src/agentMesh/board/agentBoardLabels.ts` |
| Agent board-to-CLI wake: live delivery, detached headless fallback, guarded reply append | `src/agentMesh/board/agentBoardCliWake.ts` |
| Agent board read text: thread list, thread pages, wait pages, budget paging | `src/agentMesh/board/agentBoardRead.ts` |
| Agent board auto-open: watch this repository's board for agent-started threads | `src/agentMesh/board/agentBoardAutoOpen.ts` |
| Agent-bus shipped text (README, message bodies)            | `src/agentMesh/bus/busContent.ts`                                   |
| Workspace agent note (the marked `AGENTS.md` / `CLAUDE.md` section: text, markers, writer) | `src/agentMesh/bus/agentMeshNote.ts`, `src/agentMesh/bus/agentNote.md` |
| Which file the agent note goes into, when a start may refresh it, `forge.agentMesh.installNote` | `src/vscode/agentMeshNoteSetup.ts` |
| User-wide agent note (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, `~/.gemini/config/GEMINI.md` — that last only when Antigravity's folder exists) | `src/vscode/agentUserNote.ts` |
| Which files Forge wrote the agent note into (`~/.forge/agent-bus/note-files.json`), and removing its marked sections from them | `src/agentMesh/bus/agentNoteRemoval.ts` |
| CLI-agent skill install into `~/.claude/skills` (Claude Code) and `~/.agents/skills` (Codex, Copilot and Antigravity all read that one); `CLI_AGENT_SKILLS` | `src/agentMesh/bus/agentSkillInstall.ts` |
| Claude Code and Codex user-scope MCP registration, ownership marker and opt-out | `src/agentMesh/bus/agentMcpRegistration.ts` |
| Whether an agent-note file is committed by git, and Forge's block in .git/info/exclude | `src/agentMesh/bus/agentNoteGit.ts` |
| The `vscode:uninstall` entry: removes recorded agent notes, Forge-owned CLI MCP entries and bus scripts | `src/uninstall.ts` |
| Agent-bus client script (`~/.forge/agent-bus/forge.sh`)    | `src/agentMesh/bus/forge.sh` (bundled as text by busContent.ts)     |
| Claude session registry + peer-pipe delivery, transcript existence, liveness check | `src/agentMesh/bus/claudePeer.ts` |
| Claude Code transcript store discovery (`~/.claude/projects/<slug>/<id>.jsonl`) | `src/agentMesh/bus/claudeSessionStore.ts` |
| One-shot Claude Code session reopen across a VS Code window reload | `src/agentMesh/bus/claudeReopen.ts`                                  |
| Inbound agent messages → Forge turns (queue)               | `src/agentMesh/bus/agentInbox.ts`                                   |
| Inbound queue mid-turn eligibility, release + arrival listeners | `src/agentMesh/bus/agentInboxMidTurn.ts`                          |
| Inbound queue scan serialization and rescan scheduling      | `src/agentMesh/bus/agentInboxScanScheduler.ts`                     |
| Bounded peer startup receipts and strict receipt validation | `src/agentMesh/bridge/agentAdmissionReceipt.ts` |
| Which chat an inbound bus message lands in (sender affinity) | `src/agentMesh/bus/busTarget.ts`                                    |
| Plain-text bus status, queue and transcript answers      | `src/agentMesh/bus/busStatusView.ts`                                |
| `/agent/message` + `/agent/reply` routes, endpoint.json    | `src/backend/agentRoutes.ts`                                   |
| `/agent/board/*` authenticated CLI board routes | `src/backend/agentBoardRoute.ts` |
| A message addressed to Forge: admission, the steer chain, the 202 receipt | `src/backend/agentForgeSendRoute.ts` |
| Which window an unlinked sender belongs to (workspace containment score) | `src/backend/agentCwdMatch.ts`         |
| `/agent/who?format=text` participant field projection       | `src/backend/agentWhoText.ts`                                   |
| `GET /agent/status` + `GET /agent/view` — read the sender's own chat, or one linked to its session | `src/backend/agentChatReadRoute.ts` |
| `GET /agent/chats` + `GET /agent/peer-view` — what one window answers to another, on the bus token alone | `src/backend/agentChatReadRoute.ts` |
| Which `/agent/*` paths a window serves (the 404 gate)          | `src/backend/agentKnownRoutes.ts`                              |
| Authenticated `/agent/send-file` route                    | `src/backend/agentFileRoute.ts`                                |
| Agent-route request body parsing                           | `src/backend/agentRouteFields.ts`                              |
| `/agent/reply` route — the answer to a question still waited on | `src/backend/agentReplyRoute.ts`                        |
| Agent-messaging activation wiring (inbox, turn watch, disposal)  | `src/vscode/agentMessagingSetup.ts`                            |
| Which routes a window registers and what each does (`buildAgentRouteDeps`) | `src/vscode/agentRouteDeps.ts`                    |
| The rows behind `forge.sh who`: one per open chat and its link, with the activity column (`approval`, `running`, `busy`, `idle`) | `src/vscode/agentWhoReport.ts`                    |
| Agent-bus chat targeting, steer/stop resolution, model ids       | `src/vscode/agentBusSubmission.ts`                            |
| Agent-bus message submission (routes a bus message into its Forge chat) | `src/vscode/agentBusSubmission.ts` (shared owner with chat targeting) |
| Agent-bus delivery to an open Codex (`codex queue`)        | `src/agentMesh/bus/codexDelivery.ts`                                |
| `jobs:` config schema + agent_task model default and pin   | `src/config/jobsSchema.ts`                                     |
| `fetch:` config schema (`allowed_hosts`, the hosts a chat may reach without a card) | `src/config/fetchSchema.ts` |
| `agent_bus:` config schema                                 | `src/config/agentBusSchema.ts`                                 |
| `model_starter:` config schema (starter port, shared ports, lease TTL) | `src/config/modelStarterSchema.ts` |
| `cloud_relay:` config schema (port, body cap, desktop model allowlist) | `src/config/cloudRelaySchema.ts` |
| Live Claude session-id picker for `/link`                  | `src/vscode/agentBusCommands.ts`                               |

## Agent-bus exchange records

| Concern                                         | Owner                              |
| ----------------------------------------------- | ---------------------------------- |
| Host identity + process liveness                | `src/agentMesh/state/hostIdentity.ts`    |
| Exchange state transitions                      | `src/agentMesh/state/deliveryState.ts`  |
| Durable exchange event log and interprocess lock | `src/agentMesh/state/exchangeLog.ts`    |
| One bus housekeeping pass: drop unread retained answers, then compact the exchange log | `src/agentMesh/state/meshMaintenance.ts` |
| Tolerant NDJSON line reader shared by durable event logs | `src/util/ndjsonTolerantRead.ts` |
| Exchange file lock                              | `src/agentMesh/state/lock.ts`           |
| Full verdict retention and acknowledgment        | `src/agentMesh/state/verdictArtifact.ts`|
| Which retained answers are still waiting for a session, and the notice sentence | `src/agentMesh/state/verdictArtifact.ts`|
| The waiting-answer trailer on a route response    | `src/backend/agentWaitingVerdicts.ts` |
| Announcing a waiting answer when a window starts   | `src/agentMesh/links/agentReplyLifecycle.ts` |
| Codex thread liveness for a linked session       | `src/agentMesh/links/codexThreadLiveness.ts` |
| Antigravity session discovery (`agy acp` `session/list`) | `src/agentMesh/state/antigravityDiscovery.ts` |
| Copilot CLI session store (`~/.copilot/session-state/<uuid>/workspace.yaml`) | `src/agentMesh/state/copilotSessionStore.ts` |
| Authenticated verdict read/ack HTTP handlers     | `src/backend/agentVerdictRoute.ts`|
| Authenticated agent exchange state route         | `src/backend/agentExchangeRoute.ts`|
| Forge agent mesh MCP stdio server                | `src/agentMesh/mcp/forgeMeshMcp.ts`|
| Forge agent mesh MCP bundle build                | `scripts/buildAgentMeshMcp.mjs`|

## Build / packaging

| Concern                                                    | Owner                                     |
| ---------------------------------------------------------- | ----------------------------------------- |
| Extension + webview bundles, webview asset copy            | `esbuild.config.mjs`, `scripts/esbuild-options.mjs` |
| playwright-core ship (external + dist/node_modules copy)   | `esbuild.config.mjs` (`copyPlaywrightCore`) |
| pdf.js ship (browser pair + legacy worker for the inlined read) | `scripts/esbuild-options.mjs` (`copyPdfJs`) |
| Bundle load check (circular/TDZ + playwright-core resolve) | `scripts/bundle-load-check.js`            |
| VSIX contents allow-list check                             | `scripts/check-vsix-contents.mjs`          |
| One full `npm run ci` per machine (lock in os.tmpdir)       | `scripts/ci-lock.mjs`                      |
| The three static checks side by side, and their caches       | `scripts/ci-static.mjs`                    |
| Code-shape rules for `src` and `webview-ui/src` (five rules, ratcheted) | `eslint.config.mjs` (pinned by `test/unit/EslintRulesContract.test.ts`) |
| Suppression ceiling: derived from `eslint-suppressions.json`, refuses a rise (`npm run ceiling:sync`) | `scripts/ceiling-sync.mjs` (ceiling equality: `test/unit/SuppressionsShrink.test.ts`) |
| Proof a comment-diet commit changed nothing but comments (`npm run check:comment-diet`) | `scripts/comment-diet-check.mjs` |
| Dead-code check: knip's entry points and every ignore with its reason (`npm run check:dead`) | `knip.jsonc` |
| Comment numbers of a folder — a report, never a gate (`npm run comment:report`) | `scripts/comment-report.mjs` |
| Architecture overview: layers (generated from `check-cycles.mjs`), what CI guarantees, recorded decisions | `docs/ARCHITECTURE.md` (layer list: `scripts/gen-architecture-layers.mjs`, kept current by `test/unit/ArchitectureDoc.test.ts`) |
| Interactive file- and subsystem-level import graph generator (`npm run arch:graph`) | `scripts/arch-graph.mjs` (unit test: `test/unit/ArchGraph.test.ts`) |
| Tool-shapes baseline kit (fixture, reset, check, session measure) | `scripts/tool-shapes-bench/` |
| Test temp containment: per-run folder + dead-run sweep     | `test/support/tempGuard.global.ts`        |
| Test temp leak check: per-file folder, fails a leaking file | `test/support/tempGuard.setup.ts`         |
| Hermetic fake `claude` executable for tests                | `test/support/fakeCli.ts`                 |
| Shared Telegram contact fixtures and completion signals    | `test/support/telegramContactFixture.ts`  |
| Shared model starter fixtures: fake pool, live loopback listener, request helper | `test/support/modelStarterHarness.ts` |
| Canary: plant one known bug per gate in a throwaway worktree and check the gate goes red (`npm run canary`) | `scripts/canary.mjs` (plant list: `test/fixtures/canary-cases.json`, kept plantable by `test/unit/CanaryCases.test.ts`) |
| Forge log scan: group Forge's own WARN and ERROR lines in the VS Code output logs by signature | `scripts/log-scan/scan_forge_logs.py` |
| What the log scanner must keep doing: signature placeholders, cutoff written last, no token in any output | `scripts/log-scan/test_scan_forge_logs.py` |
| Log scanner run line, output formats and normalisation rules | `scripts/log-scan/README.md` |
| Docs index: one line per tracked doc, both directions checked | `docs/README.md` (kept true by `test/unit/DocsIndex.test.ts`) |
| Nothing tracked that the ignore rules exclude; history stays local | `test/unit/TrackedFiles.test.ts` (ignore rules: `.gitignore`) |
| Repository layout: README names every tracked root entry | `test/unit/RootLayout.test.ts` (the section it reads lives in `README.md`) |
| Which documents a test may read: the tracked set, never the folder listing | `test/support/trackedDocs.ts` |

## Test support

| Concern                                | Owner                                  |
| -------------------------------------- | -------------------------------------- |
| Shared sdcpp backend config fixtures   | `test/support/sdServerFixtures.ts`     |
| Shared silent PCM WAV fixture          | `test/support/silentPcmWav.ts`         |
| Benchmark harness (arms, evaluator, orchestrator, report; `bench:smoke` / `bench:ping`) | `src/benchmark/orchestrator.ts` |
| Benchmark runtime record (what `runtime.json` holds: model, CLI, context blocks) | `src/benchmark/armRuntimeRecord.ts` |

## Misc

| Concern                                     | Owner                         |
| ------------------------------------------- | ----------------------------- |
| Path containment test (vscode-free)         | `src/util/pathContainment.ts` |
| Every JSON parse in src — `parseJsonValue` / `parseJson` / `readResponseJson` — for tool arguments, session views and provider payloads | `src/util/jsonInput.ts` |
| Per-conversation async work-folder scope     | `src/util/workFolderScope.ts` |
| Per-call approved outside-workspace paths    | `src/util/approvedOutsideScope.ts` |
| Work-folder git repository validation       | `src/util/workFolderValidation.ts` |
| Work-folder write isolation guard            | `src/tools/workFolderWriteGuard.ts` |
| The drive fold `/n/x` → `N:/x` (vscode-free) | `src/util/drivePath.ts`       |
| The path API of the OS being judged, so a Windows-shaped path on a Linux runner is judged the Windows way (`pathApiFor`) | `src/util/drivePath.ts` |
| Real path of the nearest existing ancestor (8.3 names, junctions; sync), or the path itself when resolution must not throw (`realOrSelf`) | `src/util/realPath.ts` |
| Which Windows drive letters are mapped network shares (`net use`, read once), so path checks skip a dead host | `src/util/windowsNetworkDrives.ts` |
| Spawn-and-collect child process (no vscode) | `src/util/processSpawn.ts`    |
| Streamed child-output head+tail cap         | `src/util/outputCap.ts`       |
| Workspace path resolution + realpath        | `src/util/WorkspacePaths.ts`  |
| Missing workspace path error (vscode-free)  | `src/util/workspacePathMissingError.ts` |
| The folder a path was meant to name when a separator stands for a space in its name (`respacedExistingDir`) | `src/util/respacedPath.ts` |
| Structured logging                          | `src/util/logger.ts`          |
| Error message + cause-chain description     | `src/util/describeError.ts`   |
| The `code` field of a Node system error (ENOENT, EACCES, ESRCH), the one reader every errno check uses | `src/util/errorCode.ts` |
| Loop-based array max with no spread-argument limit (empty → -Infinity, matching Math.max()) | `src/util/arrayMax.ts` |
| The "keys are per computer" sentence on every missing-secret message | `src/util/secretHint.ts` |
| The ports `fetch()` refuses before it contacts anything (WHATWG blocked list) | `src/util/fetchBlockedPorts.ts`; rebinders: `src/jobs/actions/llamacppInstall.ts` (`findFreePort`) and `test/support/listenLoopback.ts` |
| Where a past-session lookup lives (raw logs, memento keys, the open body file) | `docs/WORKSPACE_FORENSICS.md`; `test/unit/SessionForensicsDocs.test.ts` keeps that doc and the starter `FORGE.md` text agreeing |
| Windows contention retry for atomic writes and renames — the one loop every writer shares, sync and async | `src/util/atomicWrite.ts` |

## Paired agents and prompt metadata

| Concern | Owner |
| --- | --- |
| Paired bridge listener: authentication and four bounded HTTP routes | `src/agentMesh/bridge/AgentBridgeServer.ts` |
| Bounded paired-peer transport and durable outgoing request/result custody | `src/agentMesh/bridge/agentBridgeClient.ts` |
| Durable inbound admission, execution ownership and cancellation | `src/agentMesh/bridge/agentBridgeDispatch.ts` |
| Persisted bridge provenance and reply-delivery marker schemas | `src/agentMesh/bridge/agentBridgeMarker.ts` |
| Bridge native submissions through the existing inbox and mid-turn drain | `src/agentMesh/bridge/agentBridgeNativeInbox.ts` |
| Bridge wire schemas, pairing identities, hashes and signed hop proofs | `src/agentMesh/bridge/agentBridgeProtocol.ts` |
| Durable bridge journal record and source-custody validation | `src/agentMesh/bridge/agentBridgeRecords.ts` |
| Per-window bridge capability seam and marked-source API guards | `src/agentMesh/bridge/agentBridgeRegistry.ts` |
| Native and configured new Codex task adapters with startup evidence | `src/agentMesh/bridge/agentBridgeRuntime.ts` |
| Trusted local provenance to signed outbound thread derivation | `src/agentMesh/bridge/agentBridgeSource.ts` |
| Atomic bridge journals, idempotency, retention and acknowledgement tombstones | `src/agentMesh/bridge/agentBridgeStore.ts` |
| Authenticated local machine-target routes using the bridge service | `src/backend/agentPeerRoutes.ts` |
| Owner-only bridge configuration and peer/control-port boundaries | `src/config/agentBridgeSchema.ts` |
| Sidebar bridge persistence and machine-origin reply integration | `src/sidebar/bridgeSidebarHooks.ts` |
| Trusted owner-input provenance for next-prompt eligibility | `src/sidebar/turn/nextSuggestionEligibility.ts` |
| Bridge workspace ownership, listener generation and lifecycle assembly | `src/vscode/agentBridgeActivation.ts` |
| Crash-aware machine-result representation and reply admission | `src/vscode/agentBridgeReplyDelivery.ts` |
| Owner pairing UI and SecretStorage generation fencing | `src/vscode/agentBridgeSetup.ts` |
| Real window native/CLI runtime assembly and persisted task bindings | `src/vscode/agentBridgeWindowRuntime.ts` |
| Source-scoped target capabilities, local routes and result monitoring | `src/vscode/agentBridgeWindowSurface.ts` |
| Memory-only active-chat suggestion state and stale DONE rejection | `webview-ui/src/nextSuggestionState.ts` |
| Composer hint selection and chat-switch clearing | `webview-ui/src/components/useNextSuggestion.ts` |
| Slash-menu keyboard precedence before composer hint acceptance | `webview-ui/src/components/slashMenuKeys.ts` |
| Composer controls and prompt DOM | `webview-ui/src/components/inputRowView.tsx` |
| Display-only persisted conversation message shapes | `src/sidebar/conversation/sessionDisplayTypes.ts` |
| Read-only historical bridge and controller provenance recovery | `src/vscode/agentBridgeProvenanceRecovery.ts` |
| Persisted agent links, recovery routing and bridge custody projections | `src/sidebar/conversation/sessionAgentState.ts` |
| Telegram HTML chunk splitting, tag reopening and plain-text fallback | `src/remote/telegramHtmlSplit.ts` |
| Telegram command menus, scopes and the Bot API calls that register them | `src/remote/telegramCommandMenu.ts` |
| Telegram prompt reactions on the sender's message, and the chats that refuse them | `src/remote/telegramReactions.ts` |
| The copy button a text message or shell card earns, and its 1-256 character rule | `src/remote/telegramCopyButton.ts` |
