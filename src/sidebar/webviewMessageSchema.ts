/**
 * The host-side schema for `WebviewToHost`: the one runtime check a sidebar
 * message passes before `routeWebviewMessage` reads it.
 *
 * The TypeScript union in `messageBridge.ts` stays what `webview-ui/src`
 * imports (type-only, so nothing there pays for a parser), and this file is the
 * host's half of the same contract. It is the check the union cannot be: a
 * webview is a separate build, and at 0.17.248 the host had already decided to
 * trust it (the handler cast the message to `WebviewToHost`), so a field the
 * webview got wrong travelled
 * into dispatch and failed there.
 *
 * Drift is pinned both ways, so neither side can move alone:
 * - `satisfies z.ZodType<WebviewToHost>` refuses a schema that accepts anything
 *   the union does not (a `number` where the webview says `string`).
 * - `webviewToHostMatchesSchema` refuses a schema that has stopped covering a
 *   member of the union — a message type added to `messageBridge.ts` without a
 *   schema fails `tsc` here, not in production.
 */
import { z } from 'zod';
import type { UnionMatchesSchema } from '../util/webviewMessageBoundary';
import type { AttachmentData, WebviewToHost } from './messageBridge';

/** The two slash-command fields a `runSlashCommand` message can carry. */
const slashCommandIds = [
  'unloadModel',
  'chatMode',
  'unloadAll',
  'restartBackend',
  'reindex',
  'newChat',
  'showMemories',
  'rename',
  'checkin',
  'context',
  'config',
  'logs',
  'board',
  'clearChat',
  'review',
  'compact',
  'undo',
  'keep',
  'reloadWindow',
  'initForge',
  'clanker',
  'approvals',
  'system',
  'linkAgent',
  'unlinkAgent',
] as const;

const attachmentDataSchema = z.object({
  name: z.string(),
  mediaType: z.string(),
  data: z.string(),
}) satisfies z.ZodType<AttachmentData>;

/** One answer row: which options were picked, plus the free-text note. */
const structuredAnswerSchema = z.object({
  skipped: z.literal(true).exactOptional(),
  answers: z.array(
    z.object({
      picks: z.array(z.number()),
      note: z.string().exactOptional(),
    }),
  ),
});

/** The webview's self-report, content-free and bounded (`diagnosticMessages.ts`). */
const diagnosticBreadcrumbSchema = z.object({
  timestamp: z.number(),
  event: z.string(),
  conversationId: z.string().exactOptional(),
  detail: z.string().exactOptional(),
});

const diagnosticSummarySchema = z.object({
  uptimeMs: z.number(),
  hostMessages: z.number(),
  messageTypes: z.record(z.string(), z.number()),
  renders: z.number(),
  inputChanges: z.number(),
  activeConversationId: z.string(),
  displayedMessages: z.number(),
  renderedMessages: z.number(),
  heapUsedBytes: z.number().exactOptional(),
  queuedPrompts: z.number(),
  streaming: z.boolean(),
  prefillPending: z.boolean(),
});

/**
 * `ask_user`'s answer and its skip share one `type`, so the outer
 * `z.discriminatedUnion('type', …)` cannot hold both (duplicate keys are
 * refused): the branches discriminate on `kind` instead.
 */
const questionResponseSchema = z.discriminatedUnion('kind', [
  z.object({
    type: z.literal('questionResponse'),
    id: z.string(),
    kind: z.literal('answer'),
    answer: structuredAnswerSchema,
  }),
  z.object({
    type: z.literal('questionResponse'),
    id: z.string(),
    kind: z.literal('skip'),
  }),
]);

export const webviewToHostSchema = z.union([
  z.discriminatedUnion('type', [
    z.object({
      type: z.literal('send'),
      text: z.string(),
      createdAt: z.number().exactOptional(),
      attachments: z.array(attachmentDataSchema).exactOptional(),
      conversationId: z.string().exactOptional(),
      tellId: z.string().exactOptional(),
    }),
    z.object({ type: z.literal('cancel') }),
    z.object({
      type: z.literal('cancelTell'),
      conversationId: z.string(),
      tellId: z.string(),
    }),
    z.object({
      type: z.literal('sendQueuedNow'),
      conversationId: z.string(),
      tellId: z.string().exactOptional(),
    }),
    z.object({ type: z.literal('switchModel'), name: z.string().nullable() }),
    z.object({
      type: z.literal('webviewReady'),
      screen: z
        .object({ width: z.number().int().positive(), height: z.number().int().positive() })
        .exactOptional(),
    }),
    z.object({ type: z.literal('queuedConversationIds'), ids: z.array(z.string()) }),
    z.object({ type: z.literal('draftBearingConversationIds'), ids: z.array(z.string()) }),
    z.object({
      type: z.literal('setConversationKeepOpen'),
      id: z.string(),
      keepOpen: z.boolean(),
    }),
    z.object({ type: z.literal('openingReady') }),
    z.object({ type: z.literal('undo') }),
    z.object({ type: z.literal('keep') }),
    z.object({ type: z.literal('reviewCheckpoint') }),
    z.object({ type: z.literal('voiceStart'), conversationId: z.string() }),
    z.object({ type: z.literal('voiceStop'), conversationId: z.string() }),
    z.object({ type: z.literal('newChat') }),
    z.object({ type: z.literal('newConversation') }),
    z.object({ type: z.literal('switchConversation'), id: z.string() }),
    z.object({ type: z.literal('closeConversation'), id: z.string() }),
    z.object({ type: z.literal('restoreConversation'), id: z.string() }),
    z.object({ type: z.literal('deleteConversation'), id: z.string() }),
    z.object({ type: z.literal('renameConversation'), id: z.string(), title: z.string() }),
    z.object({ type: z.literal('resetApprovals'), conversationId: z.string() }),
    z.object({
      type: z.literal('confirmResponse'),
      id: z.string(),
      decision: z.enum(['approve', 'allowChat', 'alwaysProject', 'decline']),
    }),
    z.object({
      type: z.literal('openFile'),
      path: z.string(),
      line: z.number().exactOptional(),
      beside: z.boolean().exactOptional(),
    }),
    z.object({ type: z.literal('openAttachment'), relativePath: z.string() }),
    z.object({
      type: z.literal('runSlashCommand'),
      commandId: z.enum(slashCommandIds),
      agentKind: z.string().exactOptional(),
      sessionId: z.string().exactOptional(),
      approvalAction: z.enum(['reset', 'invalid']).exactOptional(),
    }),
    z.object({
      type: z.literal('webviewDiagnostic'),
      instanceId: z.string(),
      kind: z.enum(['mount', 'unmount', 'heartbeat', 'error', 'unhandledrejection', 'react-error']),
      timestamp: z.number(),
      summary: diagnosticSummarySchema,
      message: z.string().exactOptional(),
      stack: z.string().exactOptional(),
      componentStack: z.string().exactOptional(),
      recent: z.array(diagnosticBreadcrumbSchema).exactOptional(),
    }),
    z.object({
      type: z.literal('loadOlderRows'),
      conversationId: z.string(),
      beforeMsg: z.number().int(),
      count: z.number().int(),
      epoch: z.number().int(),
    }),
    z.object({ type: z.literal('jobsPanelOpened'), panelId: z.number() }),
    z.object({ type: z.literal('jobsPanelClosed'), panelId: z.number() }),
    z.object({ type: z.literal('openJob'), panelId: z.number(), id: z.string() }),
    z.object({
      type: z.literal('historyPanelSize'),
      size: z.object({ width: z.number(), height: z.number() }).nullable(),
    }),
    z.object({
      type: z.literal('sessionSearchQuery'),
      panelId: z.number(),
      requestId: z.number(),
      tab: z.enum(['chats', 'archived']),
      query: z.string(),
    }),
  ]),
  questionResponseSchema,
]) satisfies z.ZodType<WebviewToHost>;

/**
 * Fails `tsc` if the union and the schema stop agreeing in the other direction:
 * a `WebviewToHost` member with no schema is not assignable to what the schema
 * infers, so `true` no longer fits the type.
 */
/**
 * Compile-time assertion, not a value anyone reads: assigning `true` fails to
 * type-check the moment the schema stops matching the hand-written type.
 *
 * @public knip: kept exported so `noUnusedLocals` does not delete the check.
 */
export const webviewToHostMatchesSchema: UnionMatchesSchema<
  WebviewToHost,
  z.infer<typeof webviewToHostSchema>
> = true;
