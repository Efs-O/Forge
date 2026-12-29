import type { z } from 'zod';
import type { AgentBridgeConfig } from '../config/agentBridgeSchema';
import type { ForgeConfig } from '../config/types';
import type { WindowBridgeCore } from './agentBridgeWindowSurface';
import { discoverAgentTargets } from '../agentMesh/links/agentTargets';
import { BridgeTargetInfoSchema } from '../agentMesh/bridge/agentBridgeProtocol';

/** The pairing's workspace, proven rather than asserted: a core without one is
 *  the same fault `requireCore` names, so this says which field is missing. */
export function requireBridgeWorkspace(
  core: WindowBridgeCore,
): NonNullable<AgentBridgeConfig['workspace']> {
  const workspace = core.config.workspace;
  if (!workspace) throw new Error('Bridge pairing has no workspace.');
  return workspace;
}

/** The Codex task this window may offer, from its own config and CLI discovery. */
export async function localTargets(
  core: WindowBridgeCore,
  getConfig: () => ForgeConfig,
  signal?: AbortSignal,
): Promise<z.infer<typeof BridgeTargetInfoSchema>[]> {
  const selected = core.config.codex_target;
  if (!core.config.allow_unrestricted_cli || !core.config.expose.includes('codex') || !selected)
    return [
      {
        id: 'codex' as const,
        available: false,
        authority: 'unrestricted_cli' as const,
        reason: 'Receiving policy has not enabled an explicit unrestricted Codex task.',
      },
    ];
  const result = await discoverAgentTargets(
    getConfig(),
    requireBridgeWorkspace(core).root,
    signal,
    'new_task',
  );
  const found = result.targets.some(
    (t) =>
      t.kind === 'new_task' &&
      t.agent === 'codex' &&
      t.model === selected.model &&
      t.effort === selected.effort,
  );
  return [
    {
      id: 'codex' as const,
      available: found,
      authority: 'unrestricted_cli' as const,
      ...selected,
      ...(!found ? { reason: 'Configured Codex model/effort is unavailable.' } : {}),
    },
  ];
}

/** What this window offers a peer that asked what it can receive. */
export async function receivingTargets(core: WindowBridgeCore, getConfig: () => ForgeConfig) {
  const forge = core.config.expose.includes('forge')
    ? [
        {
          id: 'forge' as const,
          available: core.runtime.nativeAvailable(),
          authority: 'native_policy' as const,
          ...(!core.runtime.nativeAvailable()
            ? { reason: 'Select a native Forge model on this machine.' }
            : {}),
        },
      ]
    : [];
  return [
    ...forge,
    ...(core.config.expose.includes('codex')
      ? await localTargets(core, getConfig, core.controller.signal)
      : []),
  ];
}
