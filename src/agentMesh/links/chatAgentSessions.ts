import { z } from 'zod';
import { agentKindSchema, sessionIdSchemas, type AgentKind } from './agentIdentitySchema';

export const MAX_CHAT_AGENT_SESSIONS = 200;

const chatAgentSessionOriginSchema = z.enum([
  'linked',
  'new_task',
  'existing_session',
  'inbound',
  'user_set',
]);
export type ChatAgentSessionOrigin = z.infer<typeof chatAgentSessionOriginSchema>;

const chatAgentSessionSchema = z
  .object({
    agent: agentKindSchema,
    sessionId: z.string().min(1),
    cwd: z.string().min(1),
    title: z.string().min(1),
    origin: chatAgentSessionOriginSchema,
    ideStore: z.literal(true).optional(),
    createdAt: z.number().finite(),
    lastUsedAt: z.number().finite(),
  })
  .strict()
  .superRefine((entry, context) => {
    if (!sessionIdSchemas[entry.agent].safeParse(entry.sessionId).success) {
      context.addIssue({
        code: 'custom',
        path: ['sessionId'],
        message: 'Invalid session id shape',
      });
    }
  });
export type ChatAgentSession = z.infer<typeof chatAgentSessionSchema>;

export const chatAgentSessionsSchema = z.array(chatAgentSessionSchema).max(MAX_CHAT_AGENT_SESSIONS);

export interface ConversationSessionHost {
  agentSessions?: ChatAgentSession[];
  agentLinks?: Partial<Record<AgentKind, { kind: AgentKind; sessionId: string }>>;
}

function isCurrentLink(
  conversation: Pick<ConversationSessionHost, 'agentLinks'>,
  entry: Pick<ChatAgentSession, 'agent' | 'sessionId'>,
): boolean {
  const link = conversation.agentLinks?.[entry.agent];
  return link !== undefined && link.sessionId === entry.sessionId;
}

function evictOldestNonLink(
  entries: ChatAgentSession[],
  conversation: Pick<ConversationSessionHost, 'agentLinks'>,
): void {
  while (entries.length > MAX_CHAT_AGENT_SESSIONS) {
    let evictIndex = -1;
    let oldestTime = Infinity;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry || isCurrentLink(conversation, entry)) continue;
      if (entry.lastUsedAt < oldestTime) {
        oldestTime = entry.lastUsedAt;
        evictIndex = i;
      }
    }
    if (evictIndex < 0) {
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (entry && entry.lastUsedAt < oldestTime) {
          oldestTime = entry.lastUsedAt;
          evictIndex = i;
        }
      }
    }
    entries.splice(evictIndex < 0 ? 0 : evictIndex, 1);
  }
}

/** Record a confirmed agent session on the chat, keeping first title/origin and capping at 200. */
export function recordSession(
  conversation: ConversationSessionHost,
  value: ChatAgentSession,
): ChatAgentSession {
  const next = chatAgentSessionSchema.parse(value);
  const existing = conversation.agentSessions ?? [];
  const matchIndex = existing.findIndex(
    (entry) => entry.agent === next.agent && entry.sessionId === next.sessionId,
  );
  if (matchIndex >= 0) {
    const current = existing[matchIndex];
    if (current) {
      const updated: ChatAgentSession = {
        ...current,
        ...(next.ideStore ? { ideStore: true as const } : {}),
        lastUsedAt: next.lastUsedAt,
      };
      const copy = [...existing];
      copy[matchIndex] = updated;
      conversation.agentSessions = copy;
      return updated;
    }
  }
  const entries = [...existing, next];
  evictOldestNonLink(entries, conversation);
  conversation.agentSessions = entries;
  return next;
}

export function listSessions(
  conversation: Pick<ConversationSessionHost, 'agentSessions'>,
): ChatAgentSession[] {
  return [...(conversation.agentSessions ?? [])];
}

export function findSession(
  conversation: Pick<ConversationSessionHost, 'agentSessions'>,
  agent: AgentKind,
  sessionId: string,
): ChatAgentSession | undefined {
  const match = (conversation.agentSessions ?? []).find(
    (entry) => entry.agent === agent && entry.sessionId === sessionId,
  );
  return match ? { ...match } : undefined;
}

export function forgetSession(
  conversation: ConversationSessionHost,
  agent: AgentKind,
  sessionId: string,
): boolean {
  const existing = conversation.agentSessions;
  if (!existing || existing.length === 0) return false;
  const remaining = existing.filter(
    (entry) => !(entry.agent === agent && entry.sessionId === sessionId),
  );
  if (remaining.length === existing.length) return false;
  if (remaining.length > 0) conversation.agentSessions = remaining;
  else delete conversation.agentSessions;
  return true;
}
