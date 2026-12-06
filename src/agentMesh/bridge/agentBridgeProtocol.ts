import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import { z } from 'zod';
import { BridgeMachineSchema, BridgeTargetSchema } from '../../config/agentBridgeSchema';

export const BRIDGE_BODY_BYTES = 65_536;
export const BRIDGE_PAGE_BYTES = 32_768;
export const BRIDGE_RESULT_BYTES = 8 * 1024 * 1024;
export const BRIDGE_DAY_MS = 24 * 60 * 60_000;
export const BRIDGE_PAIRING_KEY = 'forge.agentBridge.pairing.v1';
export const BridgeId = z.string().uuid();
export const BridgeDigest = z.string().regex(/^[a-f0-9]{64}$/u);
const epoch = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const message = z
  .string()
  .min(1)
  .max(1000)
  .refine((s) => s.trim().length > 0);
export const PairingSchema = z
  .object({
    v: z.literal(1),
    pair_id: BridgeId,
    token: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
    desktop_workspace: BridgeId,
    laptop_workspace: BridgeId,
  })
  .strict();
export type BridgePairing = z.infer<typeof PairingSchema>;

export const ProofSchema = z
  .object({
    v: z.literal(1),
    pair_id: BridgeId,
    thread_id: BridgeId,
    node_id: BridgeId,
    parent_node_id: BridgeId.nullable(),
    origin_machine: BridgeMachineSchema,
    receiver_machine: BridgeMachineSchema,
    workspace_id: BridgeId,
    hop: z.number().int().min(0).max(100),
    expires_at: epoch,
    mac: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
  })
  .strict();
export type BridgeProof = z.infer<typeof ProofSchema>;
const ThreadSchema = z.object({ parent: ProofSchema, node: ProofSchema }).strict();
export const BridgeSendSchema = z
  .object({
    v: z.literal(1),
    request_id: BridgeId,
    issued_at: epoch,
    workspace_id: BridgeId,
    target: BridgeTargetSchema,
    text: z
      .string()
      .min(1)
      .max(16_000)
      .refine((s) => !!s.trim()),
    from_label: z
      .string()
      .min(1)
      .max(80)
      .refine((s) => !/[\r\n]/u.test(s)),
    conversation_id: BridgeId.optional(),
    thread: ThreadSchema,
  })
  .strict()
  .refine((s) => s.target !== 'codex' || !s.conversation_id, 'Codex requires a new task.');
export type BridgeSend = z.infer<typeof BridgeSendSchema>;
export const AdmissionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('admitted') }).strict(),
  z.object({ kind: z.literal('claimed') }).strict(),
  z.object({ kind: z.literal('pending') }).strict(),
  z.object({ kind: z.literal('refused'), error: message }).strict(),
]);
export type BridgeAdmission = z.infer<typeof AdmissionSchema>;
export const OutcomeSchema = z.enum(['completed', 'failed', 'cancelled', 'interrupted']);
const common = {
  v: z.literal(1),
  pair_id: BridgeId,
  machine: BridgeMachineSchema,
  workspace_id: BridgeId,
};
export const BridgeTargetInfoSchema = z
  .object({
    id: BridgeTargetSchema,
    available: z.boolean(),
    reason: message.optional(),
    authority: z.enum(['native_policy', 'unrestricted_cli']),
    model: z.string().min(1).max(200).optional(),
    effort: z.string().min(1).max(40).optional(),
  })
  .strict();
export const BridgeWhoSchema = z
  .object({ ...common, owner_window_id: BridgeId, targets: z.array(BridgeTargetInfoSchema).max(2) })
  .strict();
export const BridgeAcceptedSchema = z
  .object({
    ...common,
    request_id: BridgeId,
    exchange_id: BridgeId,
    conversation_id: BridgeId.optional(),
    admission: AdmissionSchema,
    thread: ThreadSchema,
  })
  .strict()
  .refine((s) => s.exchange_id === s.request_id, 'Exchange identity differs from request.');
export const BridgeVerdictSchema = z.discriminatedUnion('state', [
  z
    .object({
      ...common,
      exchange_id: BridgeId,
      state: z.enum(['accepted', 'dispatching', 'running', 'unknown']),
      admission: AdmissionSchema,
      reason: message.optional(),
    })
    .strict(),
  z
    .object({
      ...common,
      exchange_id: BridgeId,
      state: z.literal('finished'),
      outcome: OutcomeSchema,
      sha256: BridgeDigest,
      total_bytes: z.number().int().min(0).max(BRIDGE_RESULT_BYTES),
      offset: z.number().int().min(0).max(BRIDGE_RESULT_BYTES),
      data: z
        .string()
        .max(44 * 1024)
        .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u),
      next_offset: z.number().int().positive().max(BRIDGE_RESULT_BYTES).optional(),
    })
    .strict(),
  z
    .object({
      ...common,
      exchange_id: BridgeId,
      state: z.enum(['acked', 'expired', 'revoked']),
    })
    .strict(),
]);
export const BridgeAckSchema = z.object({ v: z.literal(1), sha256: BridgeDigest }).strict();
export const BridgeAckedSchema = z
  .object({ ...common, exchange_id: BridgeId, state: z.literal('acked') })
  .strict();
export const BridgeErrorSchema = z
  .object({
    v: z.literal(1),
    accepted: z.boolean(),
    error: z
      .object({
        code: z.enum([
          'not_accepted',
          'unauthorized',
          'invalid_request',
          'forbidden',
          'unknown_id',
          'id_conflict',
          'digest_conflict',
          'bridge_owner_required',
          'expired',
          'too_large',
          'unsupported_type',
          'rate_limited',
          'quota_exceeded',
          'storage_error',
          'unavailable',
        ]),
        message,
      })
      .strict(),
  })
  .strict();
export type BridgeErrorCode = z.infer<typeof BridgeErrorSchema>['error']['code'];

export class BridgeError extends Error {
  constructor(
    readonly status: number,
    readonly code: BridgeErrorCode,
    text: string,
    readonly accepted = false,
  ) {
    super(text);
  }
}
export function bridgeHash(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}
export function sendHash(s: BridgeSend): string {
  return bridgeHash(
    JSON.stringify([
      s.v,
      s.request_id,
      s.issued_at,
      s.workspace_id,
      s.target,
      s.text,
      s.from_label,
      s.conversation_id ?? null,
      proofParts(s.thread.parent),
      s.thread.parent.mac,
      proofParts(s.thread.node),
      s.thread.node.mac,
    ]),
  );
}
function proofParts(p: Omit<BridgeProof, 'mac'>): unknown[] {
  return [
    p.v,
    p.pair_id,
    p.thread_id,
    p.node_id,
    p.parent_node_id,
    p.origin_machine,
    p.receiver_machine,
    p.workspace_id,
    p.hop,
    p.expires_at,
  ];
}
function sign(pair: BridgePairing, p: Omit<BridgeProof, 'mac'>): BridgeProof {
  return {
    ...p,
    mac: createHmac('sha256', pair.token)
      .update(JSON.stringify(proofParts(p)))
      .digest('base64url'),
  };
}
export function workspaceFor(pair: BridgePairing, machine: 'desktop' | 'laptop'): string {
  return machine === 'desktop' ? pair.desktop_workspace : pair.laptop_workspace;
}
export function createBridgePairing(desktop: string, laptop: string): BridgePairing {
  return PairingSchema.parse({
    v: 1,
    pair_id: randomUUID(),
    token: randomBytes(32).toString('base64url'),
    desktop_workspace: desktop,
    laptop_workspace: laptop,
  });
}
export function rootProof(
  pair: BridgePairing,
  machine: 'desktop' | 'laptop',
  now = Date.now(),
): BridgeProof {
  return sign(pair, {
    v: 1,
    pair_id: pair.pair_id,
    thread_id: randomUUID(),
    node_id: randomUUID(),
    parent_node_id: null,
    origin_machine: machine,
    receiver_machine: machine,
    workspace_id: workspaceFor(pair, machine),
    hop: 0,
    expires_at: now + BRIDGE_DAY_MS,
  });
}
export function childProof(pair: BridgePairing, parent: BridgeProof): BridgeProof {
  const machine = parent.receiver_machine === 'desktop' ? 'laptop' : 'desktop';
  return sign(pair, {
    ...parent,
    node_id: randomUUID(),
    parent_node_id: parent.node_id,
    receiver_machine: machine,
    workspace_id: workspaceFor(pair, machine),
    hop: parent.hop + 1,
  });
}
function hasValidBridgeCustody(
  pair: BridgePairing,
  s: BridgeSend,
  machine: 'desktop' | 'laptop',
): boolean {
  const { parent, node } = s.thread;
  return (
    node.receiver_machine === machine &&
    parent.receiver_machine !== machine &&
    parent.workspace_id === workspaceFor(pair, parent.receiver_machine) &&
    node.workspace_id === workspaceFor(pair, machine) &&
    s.workspace_id === node.workspace_id &&
    node.parent_node_id === parent.node_id &&
    node.hop === parent.hop + 1 &&
    node.thread_id === parent.thread_id &&
    node.origin_machine === parent.origin_machine &&
    node.expires_at === parent.expires_at &&
    (parent.hop === 0) === (parent.parent_node_id === null)
  );
}

export function verifyBridgeThread(
  pair: BridgePairing,
  s: BridgeSend,
  machine: 'desktop' | 'laptop',
  max: number,
  now = Date.now(),
): void {
  const { parent, node } = s.thread;
  for (const p of [parent, node]) {
    const expected = sign(pair, p).mac;
    if (p.pair_id !== pair.pair_id || !timingSafeEqual(Buffer.from(p.mac), Buffer.from(expected)))
      throw new BridgeError(403, 'forbidden', 'Invalid bridge thread authentication.');
  }
  if (node.hop > max)
    throw new BridgeError(
      403,
      'forbidden',
      `Hop limit reached (${max} sends along this thread branch). Report back in your reply instead.`,
    );
  if (!hasValidBridgeCustody(pair, s, machine))
    throw new BridgeError(403, 'forbidden', 'Invalid bridge thread custody.');
  if (
    node.expires_at <= now ||
    node.expires_at > now + BRIDGE_DAY_MS + 300_000 ||
    s.issued_at < now - BRIDGE_DAY_MS ||
    s.issued_at > now + 300_000
  )
    throw new BridgeError(410, 'expired', 'Bridge thread expired or clocks differ.');
}
