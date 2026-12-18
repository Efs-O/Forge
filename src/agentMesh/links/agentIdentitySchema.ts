import { z } from 'zod';

export const agentKindSchema = z.enum(['claude', 'codex', 'copilot', 'antigravity']);
export type AgentKind = z.infer<typeof agentKindSchema>;

export function agentDisplayName(kind: AgentKind): string {
  return { claude: 'Claude', codex: 'Codex', copilot: 'Copilot', antigravity: 'Antigravity' }[kind];
}

export const sessionIdSchemas = {
  claude: z.string().uuid(),
  codex: z.string().uuid(),
  copilot: z
    .string()
    .min(1)
    .max(256)
    .regex(/^[A-Za-z0-9._:-]+$/u),
  antigravity: z.string().uuid(),
} satisfies Record<AgentKind, z.ZodType<string>>;

export function parseAgentIdentity(
  kind: unknown,
  sessionId: unknown,
): {
  kind: AgentKind;
  sessionId: string;
} {
  const parsedKind = agentKindSchema.parse(kind);
  return { kind: parsedKind, sessionId: sessionIdSchemas[parsedKind].parse(sessionId) };
}
