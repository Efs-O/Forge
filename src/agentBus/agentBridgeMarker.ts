import { z } from 'zod';
import { BridgeId, ProofSchema } from './agentBridgeProtocol';
export const BridgeMarkerSchema = z
  .object({
    pair_id: BridgeId,
    node: ProofSchema,
    workspace_id: BridgeId,
    exchange_id: BridgeId,
  })
  .strict();
export type BridgeMarker = z.infer<typeof BridgeMarkerSchema>;
export const BridgeDeliverySchema = z
  .object({
    digest: z.string().regex(/^[a-f0-9]{64}$/u),
    status: z.enum(['pending', 'represented', 'unknown']),
  })
  .strict();
