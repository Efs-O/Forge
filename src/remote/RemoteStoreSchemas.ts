import { z } from 'zod';

/** The channels live code knows: `fake` is the test transport. */
const ChannelSchema = z.enum(['fake', 'telegram']);

const RequestSchema = z.object({
  id: z.string(),
  dedupKey: z.string(),
  channel: ChannelSchema,
  chatId: z.string(),
  providerMessageId: z.string(),
  conversationId: z.string(),
  text: z.string(),
  sessionTarget: z.enum(['claude', 'codex', 'copilot']).optional(),
  senderSessionId: z.string().min(1).max(256).optional(),
  priority: z.literal('steer').optional(),
  attachments: z
    .array(
      z.object({
        name: z.string().min(1).max(255),
        mediaType: z.string().min(1).max(128),
        relativePath: z.string().min(1).max(512),
        bytes: z
          .number()
          .int()
          .nonnegative()
          .max(25 * 1024 * 1024),
      }),
    )
    .max(10)
    .optional(),
  receivedAt: z.number(),
  admittedAt: z.number().optional(),
  state: z.enum(['queued', 'running', 'completed', 'failed', 'cancelled', 'unknown']),
  claimOwner: z
    .object({
      token: z.string().uuid(),
      pid: z.number().int().positive(),
      startedAt: z.number().int().nonnegative(),
    })
    .optional(),
  updatedAt: z.number(),
  finalText: z.string().optional(),
  error: z.string().optional(),
});

const OutboxStateSchema = z.enum(['pending', 'sending', 'delivered', 'abandoned', 'coalesced']);

export type OutboxState = z.infer<typeof OutboxStateSchema>;

export const OUTBOX_STATE_ROLE: Record<OutboxState, 'deliverable' | 'in_flight' | 'terminal'> = {
  pending: 'deliverable',
  sending: 'in_flight',
  delivered: 'terminal',
  abandoned: 'terminal',
  coalesced: 'terminal',
};

export const OutboxSchema = z.object({
  id: z.string(),
  requestId: z.string(),
  channel: ChannelSchema,
  chatId: z.string(),
  text: z.string(),
  state: OutboxStateSchema,
  attempts: z.number().int().nonnegative(),
  updatedAt: z.number(),
  /** Optional: records written before this field exist still parse. */
  ephemeral: z.boolean().optional(),
  /**
   * The turn's speed line, kept apart from `text` on purpose. `text` is what
   * the unlock-backlog summary coalesces, what speech reads aloud, and what
   * every channel sends as it stands; the line is appended only when Telegram
   * builds its last message, so none of those ever carries it.
   */
  speedLine: z.string().min(1).max(200).optional(),
  telegramReply: z
    .array(z.object({ text: z.string().min(1), messageId: z.string().optional() }))
    .min(1)
    .optional(),
  media: z
    .object({
      kind: z.enum(['video', 'audio']),
      workspacePath: z.string().min(1).max(2_048),
      previewPath: z.string().min(1).max(2_048).optional(),
    })
    .optional(),
});

const BindingSchema = z.object({
  channel: ChannelSchema,
  chatId: z.string(),
  workspaceId: z.string(),
  conversationId: z.string(),
  announcedConversationId: z.string().optional(),
});

const LegacyBindingSchema = BindingSchema.omit({ announcedConversationId: true });
const ControlReceiptSchema = z.object({
  dedupKey: z.string(),
  state: z.enum(['pending', 'completed', 'unknown']),
  updatedAt: z.number(),
});

const RemoteSelectionSchema = z.object({
  channel: ChannelSchema,
  chatId: z.string(),
  kind: z.enum(['models', 'conversations', 'workspaces']),
  /** Opaque pagination capability. Optional for state written before 0.15.7. */
  token: z
    .string()
    .regex(/^[A-Za-z0-9_-]{12}$/)
    .optional(),
  values: z.array(z.string().min(1).max(512)).min(1).max(100),
  issuedAt: z.number(),
  expiresAt: z.number(),
});
const WorkspaceHandoffSchema = z.object({
  id: z.string(),
  channel: ChannelSchema,
  chatId: z.string(),
  sourceWorkspaceId: z.string(),
  targetWorkspaceId: z.string(),
  targetAlias: z.string(),
  /**
   * `new-window` opens the target in a second VS Code window and keeps this
   * one; absent means `replace`, which is what has always happened. Optional
   * rather than required so a window still running an older build can read the
   * record it did not write — its schema strips unknown fields, and a record
   * with no `mode` must mean today's behaviour, not an accident.
   */
  mode: z.enum(['replace', 'new-window']).optional(),
  state: z.enum(['pending', 'claimed', 'completed', 'failed', 'expired']),
  createdAt: z.number(),
  updatedAt: z.number(),
  expiresAt: z.number(),
});

const ContactPendingSchema = z.object({
  id: z.string().min(1).max(128),
  telegramChatId: z.string().regex(/^-?[0-9]{1,32}$/),
  telegramUserId: z.string().regex(/^[0-9]{1,32}$/),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  status: z.enum(['pending', 'approved', 'rejected']),
});

const ContactSchema = z.object({
  id: z.string().min(1).max(128),
  displayName: z.string().trim().min(1).max(80),
  telegramChatId: z.string().regex(/^-?[0-9]{1,32}$/),
  telegramUserId: z.string().regex(/^[0-9]{1,32}$/),
  role: z.literal('contact_only'),
  status: z.enum(['active', 'disabled']),
  groupStatus: z.enum(['unbound', 'link_pending', 'bound']).default('unbound'),
  groupChatId: z
    .string()
    .regex(/^-?[0-9]{1,32}$/)
    .optional(),
  groupTitle: z.string().trim().min(1).max(256).optional(),
  groupBoundAt: z.number().int().nonnegative().optional(),
  groupVerifiedAt: z.number().int().nonnegative().optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

const ContactGroupLinkSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{16,48}$/),
  contactId: z.string().min(1).max(128),
  groupChatId: z.string().regex(/^-?[0-9]{1,32}$/),
  groupTitle: z.string().trim().min(1).max(256).optional(),
  ownerId: z.string().regex(/^[0-9]{1,32}$/),
  createdAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  state: z.enum(['pending', 'confirmed', 'cancelled', 'expired']),
});

const ContactThreadMessageSchema = z.object({
  id: z.string().min(1).max(128),
  contactId: z.string().min(1).max(128),
  role: z.enum(['contact', 'owner', 'assistant']),
  text: z.string().min(1).max(12_000),
  createdAt: z.number().int().nonnegative(),
  inboundKey: z.string().min(1).max(200).optional(),
  disposition: z.enum(['pending', 'running', 'answered', 'failed']).optional(),
});

const ContactOutboundSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{16,48}$/),
  contactId: z.string().min(1).max(128),
  ownerId: z.string().regex(/^[0-9]{1,32}$/),
  ownerChatId: z.string().regex(/^-?[0-9]{1,32}$/),
  recipientChatId: z.string().regex(/^-?[0-9]{1,32}$/),
  recipientDisplayName: z.string().trim().min(1).max(80),
  text: z.string().min(1).max(12_000),
  createdAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  state: z.enum(['pending', 'confirmed', 'cancelled', 'expired', 'sent', 'failed']),
});

export const LegacyRemoteStateSchema = z.object({
  version: z.literal(1),
  requests: z.array(RequestSchema),
  outbox: z.array(OutboxSchema),
  bindings: z.array(LegacyBindingSchema),
  cursors: z.record(z.string(), z.string()),
  controlReceipts: z.array(ControlReceiptSchema).default([]),
});

export const RemoteStateSchema = z.object({
  version: z.literal(2),
  requests: z.array(RequestSchema),
  sessionQuestions: z
    .array(
      z.object({
        id: z.string().uuid(),
        requestId: z.string().uuid(),
        channel: ChannelSchema,
        chatId: z.string(),
        expiresAt: z.number().int().nonnegative(),
        answerText: z.string().optional(),
        /** The outbox item carrying the question; absent on records written before replies. */
        outboxId: z.string().optional(),
        /** Provider message ids the question arrived as; a reply to one answers it. */
        messageIds: z.array(z.string()).max(20).optional(),
      }),
    )
    .default([]),
  outbox: z.array(OutboxSchema),
  bindings: z.array(BindingSchema),
  cursors: z.record(z.string(), z.string()),
  controlReceipts: z.array(ControlReceiptSchema).default([]),
  selections: z.array(RemoteSelectionSchema).default([]),
  workspaceHandoffs: z.array(WorkspaceHandoffSchema).default([]),
  contactPending: z.array(ContactPendingSchema).default([]),
  contacts: z.array(ContactSchema).default([]),
  contactGroupLinks: z.array(ContactGroupLinkSchema).default([]),
  contactThread: z.array(ContactThreadMessageSchema).default([]),
  contactOutbound: z.array(ContactOutboundSchema).default([]),
});

export type RemoteStoreState = z.infer<typeof RemoteStateSchema>;
export type RemoteSelection = z.infer<typeof RemoteSelectionSchema>;
export type WorkspaceHandoff = z.infer<typeof WorkspaceHandoffSchema>;

export const EMPTY_REMOTE_STATE: RemoteStoreState = {
  version: 2,
  requests: [],
  sessionQuestions: [],
  outbox: [],
  bindings: [],
  cursors: {},
  controlReceipts: [],
  selections: [],
  workspaceHandoffs: [],
  contactPending: [],
  contacts: [],
  contactGroupLinks: [],
  contactThread: [],
  contactOutbound: [],
};

export const MAX_RECORDS = 1_000;
export const MAX_OUTBOX_RECORDS = 1_000;
export const RETENTION_MS = 30 * 24 * 60 * 60_000;

/** Channel names a transport that no longer exists wrote into stored state. */
const RETIRED_CHANNELS: ReadonlySet<string> = new Set(['whatsapp']);

/**
 * Whether a stored row was written by a transport this build no longer has.
 * A row that carries no `channel` field is not such a row.
 */
function isRetiredChannelRow(entry: unknown): boolean {
  if (typeof entry !== 'object' || entry === null) return false;
  const channel = (entry as { channel?: unknown }).channel;
  return typeof channel === 'string' && RETIRED_CHANNELS.has(channel);
}

/**
 * Drop every row a retired transport wrote, before the stored document is
 * parsed.
 *
 * Both stored files fail closed: a row this build cannot name makes `parse`
 * throw, and the whole file then fails to load — for the remote state file
 * that is no queue, no bindings and no outbox on a machine that had all
 * three. So narrowing the channel enum alone would have turned a removed
 * transport into data loss for everybody. The retired rows come out of the
 * raw JSON first, and the schema keeps its strict shape.
 *
 * Which arrays carry a channel is a fact about the stored shape, not about
 * the caller, so this walks every top-level array of the document and drops
 * the elements naming a retired channel. That is `requests`,
 * `sessionQuestions`, `outbox`, `bindings`, `selections` and
 * `workspaceHandoffs` for v2, plus `requests`, `outbox` and `bindings` for
 * v1, and `entries` for the audit log. `controlReceipts` and the contact
 * arrays carry no channel field, and no channel field sits inside a nested
 * array, so a walk that stops at the top level reaches all of them and
 * nothing else. `cursors` keys are left alone: the only key ever written is
 * `telegram:update-offset`, so no retired channel has ever appeared in one.
 *
 * Anything else passes through unchanged — a non-object included — so a file
 * malformed in another way still fails to parse exactly as it did before.
 * When nothing matched, the input comes back, so the ordinary path allocates
 * nothing.
 */
export function dropRetiredChannelRows(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return raw;
  let dropped = false;
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!Array.isArray(value)) {
      copy[key] = value;
      continue;
    }
    const kept = value.filter((entry) => !isRetiredChannelRow(entry));
    if (kept.length !== value.length) dropped = true;
    copy[key] = kept;
  }
  return dropped ? copy : raw;
}

/**
 * v1 → v2. Selections and workspace handoffs are window-lifetime concerns with
 * short expiries, so an upgrade starts them empty rather than inventing history.
 */
export function migrateLegacyState(
  legacy: z.infer<typeof LegacyRemoteStateSchema>,
): RemoteStoreState {
  return {
    version: 2,
    requests: legacy.requests,
    sessionQuestions: [],
    outbox: legacy.outbox,
    bindings: legacy.bindings,
    cursors: legacy.cursors,
    controlReceipts: legacy.controlReceipts,
    selections: [],
    workspaceHandoffs: [],
    contactPending: [],
    contacts: [],
    contactGroupLinks: [],
    contactThread: [],
    contactOutbound: [],
  };
}
