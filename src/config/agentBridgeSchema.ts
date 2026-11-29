import { isAbsolute } from 'path';
import { isIP, BlockList } from 'net';
import { z } from 'zod';

export const BridgeMachineSchema = z.enum(['desktop', 'laptop']);
export const BridgeTargetSchema = z.enum(['forge', 'codex']);
const tailnet = new BlockList();
tailnet.addSubnet('100.64.0.0', 10, 'ipv4');

/** Policy-approved addresses only. Never accept a request-selected host. */
export function isBridgePeerUrl(value: string, controlPort = 8799): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === 'http:' &&
      isIP(url.hostname) === 4 &&
      tailnet.check(url.hostname, 'ipv4') &&
      url.port !== '' &&
      Number(url.port) !== 8799 &&
      Number(url.port) !== controlPort &&
      !url.username &&
      !url.password &&
      url.pathname === '/' &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}

export const AgentBridgeConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    port: z.number().int().min(1024).max(65535).default(8796),
    machine: BridgeMachineSchema.optional(),
    peer: z
      .object({ machine: BridgeMachineSchema, url: z.string().refine(isBridgePeerUrl) })
      .strict()
      .optional(),
    workspace: z
      .object({ id: z.string().uuid(), root: z.string().refine(isAbsolute) })
      .strict()
      .optional(),
    expose: z
      .array(BridgeTargetSchema)
      .max(2)
      .refine((a) => new Set(a).size === a.length)
      .default(['forge']),
    allow_unrestricted_cli: z.boolean().default(false),
    max_hops: z.number().int().min(1).max(100).default(20),
    codex_target: z
      .object({
        model: z.string().trim().min(1).max(200),
        effort: z.string().trim().min(1).max(40),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.enabled && (!value.machine || !value.peer || !value.workspace))
      ctx.addIssue({
        code: 'custom',
        message: 'Enabled agent_bridge requires machine, peer and workspace.',
      });
    if (value.machine && value.machine === value.peer?.machine)
      ctx.addIssue({ code: 'custom', message: 'Bridge peer must be the other machine.' });
  });

export type AgentBridgeConfig = z.infer<typeof AgentBridgeConfigSchema>;
export type BridgeMachine = z.infer<typeof BridgeMachineSchema>;
export type BridgeTarget = z.infer<typeof BridgeTargetSchema>;

/** Also run at policy boundary with the actual configured control port. */
export function validateBridgeControlPort(config: AgentBridgeConfig, controlPort: number): void {
  if (
    config.port === controlPort ||
    config.port === 8799 ||
    (config.peer && !isBridgePeerUrl(config.peer.url, controlPort))
  )
    throw new Error('Agent bridge must never expose or contact the control-server port.');
}
export function refineBridgeControlPort(
  config: AgentBridgeConfig | undefined,
  controlPort: number,
  ctx: z.RefinementCtx,
): void {
  if (!config) return;
  try {
    validateBridgeControlPort(config, controlPort);
  } catch (error) {
    ctx.addIssue({
      code: 'custom',
      path: ['agent_bridge'],
      message: error instanceof Error ? error.message : 'Invalid agent bridge control port.',
    });
  }
}
