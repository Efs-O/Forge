import { z } from 'zod';
import { BridgeMarkerSchema } from './agentBridgeMarker';
import {
  AdmissionSchema,
  BridgeDigest,
  BridgeId,
  BridgeSendSchema,
  OutcomeSchema,
  BRIDGE_RESULT_BYTES,
  bridgeHash,
  sendHash,
} from './agentBridgeProtocol';
export const BridgeSourceSchema = z
  .object({
    kind: z.enum(['chat', 'claude', 'codex', 'copilot', 'antigravity']),
    id: z.string().min(1).max(200),
    workspace_id: BridgeId,
  })
  .strict();
export type BridgeSource = z.infer<typeof BridgeSourceSchema>;
export const BridgeOwnerSchema = z
  .object({
    pid: z.number().int().positive(),
    startedAt: z.number().nonnegative(),
    windowId: BridgeId,
    generation: z.number().int().nonnegative(),
  })
  .strict();
export type BridgeOwner = z.infer<typeof BridgeOwnerSchema>;
const phases = [
  'accepted',
  'dispatching',
  'running',
  'unknown',
  'finished',
  'acked',
  'expired',
  'revoked',
] as const;
export const RecordSchema = z
  .object({
    v: z.literal(1),
    id: BridgeId,
    pair_id: BridgeId,
    hash: BridgeDigest,
    accepted_at: z.number().int().nonnegative(),
    updated_at: z.number().int().nonnegative(),
    owner: BridgeOwnerSchema,
    phase: z.enum(phases),
    admission: AdmissionSchema,
    request: BridgeSendSchema.optional(),
    local_source: BridgeSourceSchema.optional(),
    target: z.enum(['forge', 'codex']).optional(),
    conversation_id: BridgeId.optional(),
    marker: BridgeMarkerSchema.optional(),
    descendant_ids: z.array(BridgeId).max(128).optional(),
    session_id: z.string().min(1).max(200).optional(),
    outcome: OutcomeSchema.optional(),
    text: z.string().optional(),
    digest: BridgeDigest.optional(),
    reason: z.string().max(1000).optional(),
  })
  .strict()
  .superRefine((r, ctx) => {
    if (r.request && (r.id !== r.request.request_id || r.hash !== sendHash(r.request)))
      ctx.addIssue({ code: 'custom', message: 'Bridge record request/hash identity mismatch.' });
    if (['accepted', 'dispatching', 'running', 'unknown'].includes(r.phase) && !r.request)
      ctx.addIssue({ code: 'custom', message: 'Nonterminal bridge record lacks request.' });
    if (
      r.phase === 'finished' &&
      (r.text === undefined || !r.outcome || r.digest !== bridgeHash(r.text))
    )
      ctx.addIssue({ code: 'custom', message: 'Finished bridge record lacks verified result.' });
    if (r.text !== undefined && Buffer.byteLength(r.text) > BRIDGE_RESULT_BYTES)
      ctx.addIssue({ code: 'custom', message: 'Bridge result exceeds store bounds.' });
    if (r.phase === 'acked' && !r.digest)
      ctx.addIssue({ code: 'custom', message: 'Acknowledged bridge record lacks digest.' });
  });
export type BridgeRecord = z.infer<typeof RecordSchema>;
export const OutgoingSchema = z
  .object({
    v: z.literal(1),
    id: BridgeId,
    pair_id: BridgeId,
    source: BridgeSourceSchema,
    request: BridgeSendSchema.optional(),
    hash: BridgeDigest,
    created_at: z.number().int().nonnegative(),
    updated_at: z.number().int().nonnegative(),
    phase: z.enum([
      'prepared',
      'attempted',
      'unknown',
      'accepted',
      'finished',
      'ack_pending',
      'acked',
      'expired',
    ]),
    remote_conversation_id: BridgeId.optional(),
    text: z.string().optional(),
    digest: BridgeDigest.optional(),
    reason: z.string().max(1000).optional(),
  })
  .strict()
  .superRefine((r, ctx) => {
    if (r.request && (r.id !== r.request.request_id || r.hash !== sendHash(r.request)))
      ctx.addIssue({ code: 'custom', message: 'Outgoing bridge identity mismatch.' });
    if (r.phase !== 'expired' && !r.request)
      ctx.addIssue({ code: 'custom', message: 'Outgoing bridge request missing before expiry.' });
    if (
      ['finished', 'ack_pending', 'acked'].includes(r.phase) &&
      (r.text === undefined || r.digest !== bridgeHash(r.text))
    )
      ctx.addIssue({ code: 'custom', message: 'Outgoing result lacks durable custody.' });
    if (r.text !== undefined && Buffer.byteLength(r.text) > BRIDGE_RESULT_BYTES)
      ctx.addIssue({ code: 'custom', message: 'Outgoing result exceeds bounds.' });
  });
export type BridgeOutgoing = z.infer<typeof OutgoingSchema>;
