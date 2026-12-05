/** v2 open-chat ordering and bodies, split from the smaller legacy memento. */

import type { Memento } from 'vscode';
import { z } from 'zod';
import { getLogger } from '../../util/logger';
import { ConversationBodyStore } from './ConversationBodyStore';
import { UNTITLED_TITLE } from '../../chat/conversationTitle';
import {
  SESSION_KEY_V1,
  SESSION_KEY_V1_CORRUPT,
  conversationPersistedSchema,
  newConversationId,
  sidebarSessionPersistedSchema,
  type ConversationPersisted,
  type ConversationRuntime,
  type SidebarRuntime,
  type SidebarSessionPersisted,
} from './sessionSchema';
import { logDetachedRejection } from '../../util/detachedPromise';

const log = getLogger();

export const OPEN_CONVERSATIONS_KEY_V2 = 'forge.conversations.v2';

interface OpenConversationsV2 {
  activeConversationId: string;
  order: string[];
  inline: ConversationPersisted[];
}

function openConversationsV2Schema(): z.ZodType<OpenConversationsV2> {
  return z
    .object({
      activeConversationId: z.string().min(1),
      order: z.array(z.string().min(1)),
      inline: z.array(conversationPersistedSchema),
    })
    .strict();
}

/** Every persisted key is deliberately classified by the signature test. */
const OPEN_SIGNATURE_FIELDS = [
  'id',
  'title',
  'createdAt',
  'updatedAt',
  'retention_activity_at',
  'keep_open',
  'messages',
  'agentLinks',
  'recovery_reply_route',
  'bridge_marker',
  'bridge_session_ids',
  'bridge_deliveries',
  'opened_by',
  'workFolder',
  'active_model',
  'cli_sessions',
  'compaction',
  'plan',
  'display_diffs',
  'display_question_records',
  'display_notices',
  'active_time_ms',
  'active_started_at',
  'input_tokens',
  'output_tokens',
  'last_input_tokens',
  'last_output_tokens',
  'model_request_count',
  'tool_call_count',
  'forge_instructions_pin',
  'coding_tips_pin',
  'title_source',
  'origin_agent',
  'untrusted_since_ms',
  'approval_rules',
  'clanker',
  'clankerSource',
] as const;

/** No persisted field currently relies on an `updatedAt`-only classification. */
const OPEN_UPDATED_AT_ONLY_FIELDS: readonly string[] = [];

type SignatureInput = ConversationRuntime | ConversationPersisted;

function lastContentLength(conversation: SignatureInput): number {
  const last = conversation.messages.at(-1);
  if (!last) return 0;
  if (typeof last.content === 'string') return last.content.length;
  if (!Array.isArray(last.content)) return 0;
  return last.content.reduce(
    (length, part) => length + (part.type === 'text' ? part.text.length : 0),
    0,
  );
}

function lastToolCallCount(conversation: SignatureInput): number {
  return conversation.messages.at(-1)?.tool_calls?.length ?? 0;
}

function lastAssistantSuggestion(conversation: SignatureInput): string | null {
  for (let index = conversation.messages.length - 1; index >= 0; index--) {
    const message = conversation.messages[index];
    if (message?.role === 'assistant') return message.nextSuggestion ?? null;
  }
  return null;
}

/** The metadata a signature reads from outside the conversation record: the
 *  display state, the instruction pins and the bridge state. One caller names
 *  them as the runtime stores them, the other as the persisted record does. */
interface SignatureExtras {
  displayDiffs: unknown;
  displayQuestionRecords: unknown;
  displayNotices: unknown;
  forgeInstructionsPin: unknown;
  codingTipsPin: unknown;
  recoveryReplyRoute: unknown;
  bridgeMarker: unknown;
  bridgeSessionIds: unknown;
  bridgeDeliveries: unknown;
}

/**
 * Open chats add in-place fields to history's signature: the compaction
 * revision/summary size, model, most recent input size and last message shape.
 * Other persisted metadata is included too, so a save cannot skip it.
 */
function signatureFor(conversation: SignatureInput, extras: SignatureExtras): string {
  const {
    displayDiffs,
    displayQuestionRecords,
    displayNotices,
    forgeInstructionsPin,
    codingTipsPin,
    recoveryReplyRoute,
    bridgeMarker,
    bridgeSessionIds,
    bridgeDeliveries,
  } = extras;
  const historySignature = `${conversation.updatedAt}:${conversation.title}:${conversation.messages.length}:${JSON.stringify(conversation.agentLinks ?? {})}:${JSON.stringify(recoveryReplyRoute ?? null)}`;
  const compaction = conversation.compaction;
  return JSON.stringify([
    historySignature,
    conversation.id,
    conversation.createdAt,
    conversation.retention_activity_at ?? null,
    conversation.keep_open ?? false,
    compaction?.summary.length ?? null,
    compaction?.generation ?? null,
    compaction?.fromIndex ?? null,
    compaction?.memoryKeys ?? null,
    compaction?.resumeNote ?? null,
    conversation.opened_by ?? null,
    conversation.workFolder ?? null,
    conversation.active_model ?? null,
    conversation.last_input_tokens ?? null,
    lastContentLength(conversation),
    lastToolCallCount(conversation),
    lastAssistantSuggestion(conversation),
    bridgeMarker ?? null,
    bridgeSessionIds ?? null,
    bridgeDeliveries ?? null,
    conversation.cli_sessions ?? null,
    conversation.plan ?? null,
    displayDiffs ?? null,
    displayQuestionRecords ?? null,
    displayNotices ?? null,
    conversation.active_time_ms ?? null,
    conversation.active_started_at ?? null,
    conversation.input_tokens ?? null,
    conversation.output_tokens ?? null,
    conversation.last_output_tokens ?? null,
    conversation.model_request_count ?? null,
    conversation.tool_call_count ?? null,
    forgeInstructionsPin ?? null,
    codingTipsPin ?? null,
    conversation.title_source ?? null,
    conversation.origin_agent ?? null,
    // The untrusted-content flag is part of the signature because it is a fact
    // about the chat that can change without any message changing: the stamp is
    // written at the start of a turn from the stored value, the live mark and the
    // transcript, and a save that skipped it would let a reload forget that a page
    // was read — which is exactly the failure phase 4 exists to close.
    conversation.untrusted_since_ms ?? null,
    // The chat's approval rules are in the signature because they are a fact about
    // what this chat may do that can change with no message changing: an "Allow for
    // this chat" click, `/clear` or Reset rewrites it in place, and a save that
    // skipped it would let a reload forget an approval the owner made — or keep one
    // the owner just cleared.
    conversation.approval_rules ?? null,
    // Clanker is in the signature for the same reason and the same size: it is a
    // fact about what this chat is allowed to do, it is written on the chat's own
    // record by a toggle that changes no message, and a save that skipped it would
    // let a reload forget which chat the owner armed — or keep one they cleared.
    conversation.clanker ?? null,
  ]);
}

export function openConversationSignature(conversation: ConversationRuntime): string {
  return signatureFor(conversation, {
    displayDiffs: conversation.displayDiffs,
    displayQuestionRecords: conversation.displayQuestionRecords,
    displayNotices: conversation.displayNotices,
    forgeInstructionsPin: conversation.forgeInstructionsPin,
    codingTipsPin: conversation.codingTipsPin,
    recoveryReplyRoute: conversation.recoveryReplyRoute,
    bridgeMarker: conversation.bridgeMarker,
    bridgeSessionIds: conversation.bridgeSessionIds,
    bridgeDeliveries: conversation.bridgeDeliveries,
  });
}

function persistedOpenConversationSignature(conversation: ConversationPersisted): string {
  return signatureFor(conversation, {
    displayDiffs: conversation.display_diffs,
    displayQuestionRecords: conversation.display_question_records,
    displayNotices: conversation.display_notices,
    forgeInstructionsPin: conversation.forge_instructions_pin,
    codingTipsPin: conversation.coding_tips_pin,
    recoveryReplyRoute: conversation.recovery_reply_route,
    bridgeMarker: conversation.bridge_marker,
    bridgeSessionIds: conversation.bridge_session_ids,
    bridgeDeliveries: conversation.bridge_deliveries,
  });
}

const pendingMementoWrites = new WeakMap<Memento, Promise<void>>();

/** Serialize and report memento updates shared by both session persistence modules. */
export function persistMemento(
  workspaceState: Memento,
  key: string,
  value: unknown,
): Promise<boolean> {
  const previous = pendingMementoWrites.get(workspaceState) ?? Promise.resolve();
  const pending = previous.then(() => workspaceState.update(key, value));
  const reported = pending.then(
    () => true,
    (error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error);
      log.error(`[sessionPersistence] failed to persist ${key}: ${detail}`);
      return false;
    },
  );
  pendingMementoWrites.set(
    workspaceState,
    reported.then(() => undefined),
  );
  return reported;
}

export interface OpenConversationsLoad {
  hasSession: boolean;
  conversations: ConversationPersisted[];
  activeConversationId?: string;
  v1?: SidebarSessionPersisted;
  /** Non-open inline bodies are history fallbacks from a failed body write. */
  inlineHistory: ConversationPersisted[];
}

export function isMinimalV1(session: SidebarSessionPersisted | undefined): boolean {
  return Boolean(
    session &&
    session.conversations.length === 1 &&
    session.conversations[0]!.messages.length === 0 &&
    !Object.prototype.hasOwnProperty.call(session, 'history'),
  );
}

function newerInline(
  inline: ConversationPersisted | undefined,
  disk: ConversationPersisted | undefined,
): ConversationPersisted | undefined {
  return inline && (!disk || inline.updatedAt > disk.updatedAt) ? inline : disk;
}

function uniqueInOrder(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  return ids.filter((id) => {
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

export class OpenConversationsPersistence {
  private needsV1Shrink = true;
  private forceMigrationIds = new Set<string>();

  constructor(private readonly bodies?: ConversationBodyStore) {}

  /** Load v2 by order, then recover full v1 chats written by a downgraded build. */
  load(workspaceState: Memento): OpenConversationsLoad {
    const rawV1 = workspaceState.get<unknown>(SESSION_KEY_V1);
    const parsedV1 = sidebarSessionPersistedSchema.safeParse(rawV1);
    const v1 = parsedV1.success ? parsedV1.data : undefined;
    if (rawV1 !== undefined && !parsedV1.success) {
      log.error(
        `[sessionPersistence] invalid ${SESSION_KEY_V1}; keeping a quarantine copy: ${parsedV1.error.message}`,
      );
      logDetachedRejection(
        persistMemento(workspaceState, SESSION_KEY_V1_CORRUPT, {
          quarantinedAt: Date.now(),
          value: rawV1,
        }),
        'sidebar: quarantine a corrupt open-tab record',
      );
    }

    const rawV2 = workspaceState.get<unknown>(OPEN_CONVERSATIONS_KEY_V2);
    const parsedV2 = openConversationsV2Schema().safeParse(rawV2);
    if (rawV2 !== undefined && !parsedV2.success) {
      log.error(`[openConversationsPersistence] invalid v2 memento: ${parsedV2.error.message}`);
    }

    const disk = this.bodies?.load(persistedOpenConversationSignature) ?? [];
    const diskById = new Map(disk.map((body) => [body.id, body]));
    this.forceMigrationIds = new Set();
    this.needsV1Shrink = rawV1 === undefined || !parsedV1.success || !isMinimalV1(v1);

    if (parsedV2.success) {
      const value = parsedV2.data;
      const order = uniqueInOrder(value.order);
      const inlineById = this.inlineById(value.inline);
      const open = new Map<string, ConversationPersisted>();
      for (const id of order) {
        const body = newerInline(inlineById.get(id), diskById.get(id));
        if (!body) {
          log.error(`[openConversationsPersistence] missing body for open conversation ${id}`);
          continue;
        }
        open.set(id, body);
      }

      // A v1 chat a downgraded build wrote or continued (the shrink had not
      // committed yet) wins over an older v2 body of the same id.
      for (const body of v1?.conversations ?? []) {
        if (body.messages.length === 0) continue;
        const current = open.get(body.id);
        if (current && body.updatedAt <= current.updatedAt) continue;
        open.set(body.id, body);
        this.forceMigrationIds.add(body.id);
        this.needsV1Shrink = true;
        inlineById.delete(body.id);
      }

      const activeId = open.has(value.activeConversationId)
        ? value.activeConversationId
        : open.keys().next().value;
      return {
        hasSession: true,
        conversations: [...open.values()],
        ...(activeId ? { activeConversationId: activeId } : {}),
        ...(v1 ? { v1 } : {}),
        inlineHistory: [...inlineById.values()].filter((body) => !open.has(body.id)),
      };
    }

    if (v1 && v1.conversations.length > 0) {
      this.forceMigrationIds = new Set(v1.conversations.map((body) => body.id));
      this.needsV1Shrink = true;
      return {
        hasSession: true,
        conversations: v1.conversations,
        activeConversationId: v1.activeConversationId,
        v1,
        inlineHistory: [],
      };
    }

    return {
      hasSession: false,
      conversations: [],
      ...(v1 ? { v1 } : {}),
      inlineHistory: [],
    };
  }

  /** Body files precede v2; removals and v1 shrink follow its successful commit. */
  save(
    workspaceState: Memento,
    session: SidebarRuntime,
    build: (conversation: ConversationRuntime) => ConversationPersisted,
    historyFallback: readonly ConversationPersisted[],
    changedId?: string,
    pruneHistory?: () => void,
  ): Promise<boolean> {
    const openSave = this.bodies?.save(
      session.conversations,
      build,
      openConversationSignature,
      changedId,
      this.forceMigrationIds,
    );
    const openInline = openSave?.failedBodies ?? session.conversations.map(build);
    const inline = this.inlineById([...historyFallback, ...openInline]);
    const value: OpenConversationsV2 = {
      activeConversationId: session.activeConversationId,
      order: session.conversations.map((conversation) => conversation.id),
      inline: [...inline.values()],
    };
    const mementoWrite = persistMemento(workspaceState, OPEN_CONVERSATIONS_KEY_V2, value);
    return mementoWrite.then((committed) => {
      if (!committed) return false;
      this.bodies?.pruneRemoved();
      pruneHistory?.();
      if (this.needsV1Shrink)
        logDetachedRejection(
          this.shrinkV1(workspaceState),
          'sidebar: shrink the v1 open-tab record',
        );
      this.forceMigrationIds.clear();
      return true;
    });
  }

  private async shrinkV1(workspaceState: Memento): Promise<void> {
    const id = newConversationId();
    const now = Date.now();
    const minimal: SidebarSessionPersisted = {
      activeConversationId: id,
      conversations: [
        {
          id,
          title: UNTITLED_TITLE,
          createdAt: now,
          updatedAt: now,
          messages: [],
        },
      ],
    };
    if (await persistMemento(workspaceState, SESSION_KEY_V1, minimal)) this.needsV1Shrink = false;
  }

  private inlineById(bodies: readonly ConversationPersisted[]): Map<string, ConversationPersisted> {
    const byId = new Map<string, ConversationPersisted>();
    for (const body of bodies) {
      const current = byId.get(body.id);
      if (!current || body.updatedAt > current.updatedAt) byId.set(body.id, body);
    }
    return byId;
  }
}

const inlineOnlyPersistence = new WeakMap<Memento, OpenConversationsPersistence>();

/** Share in-memory migration state for workspaces without a storage directory. */
export function openConversationsPersistenceFor(
  workspaceState: Memento,
  persistent?: OpenConversationsPersistence,
): OpenConversationsPersistence {
  if (persistent) return persistent;
  let current = inlineOnlyPersistence.get(workspaceState);
  if (!current) {
    current = new OpenConversationsPersistence();
    inlineOnlyPersistence.set(workspaceState, current);
  }
  return current;
}

/** Kept explicit so the schema-coverage test can enforce future additions. */
export function openConversationSignatureFields(): readonly string[] {
  return OPEN_SIGNATURE_FIELDS;
}

export function openConversationUpdatedAtOnlyFields(): readonly string[] {
  return OPEN_UPDATED_AT_ONLY_FIELDS;
}
