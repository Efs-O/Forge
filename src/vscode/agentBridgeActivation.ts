import * as fs from 'fs';
import * as vscode from 'vscode';
import { randomUUID } from 'crypto';
import type { ForgeConfig } from '../config/types';
import type { SidebarProvider } from '../sidebar/SidebarProvider';
import type { CheckpointStack } from '../checkpoint/CheckpointStack';
import type { ControlServer } from '../backend/ControlServer';
import type { TailnetListener } from '../backend/TailnetListener';
import { AgentBridgeConfigSchema, validateBridgeControlPort } from '../config/agentBridgeSchema';
import { busPaths } from '../agentMesh/bus/agentBus';
import { BridgeId } from '../agentMesh/bridge/agentBridgeProtocol';
import { AgentBridgeStore } from '../agentMesh/bridge/agentBridgeStore';
import type { BridgeMarker } from '../agentMesh/bridge/agentBridgeMarker';
import { AgentBridgeClient, AgentBridgeSender } from '../agentMesh/bridge/agentBridgeClient';
import { AgentBridgeDispatch } from '../agentMesh/bridge/agentBridgeDispatch';
import { createAgentBridgeServer } from '../agentMesh/bridge/AgentBridgeServer';
import { registerBridgeSurface } from '../agentMesh/bridge/agentBridgeRegistry';
import { getHostIdentity, isHostAlive } from '../agentMesh/state/hostIdentity';
import { getLogger } from '../util/logger';
import { thisWindowHostedElsewhere } from './remoteWindowKind';
import { registerAgentBridgeSetup, validatePairingWorkspace } from './agentBridgeSetup';
import { createBridgeWindowRuntime } from './agentBridgeWindowRuntime';
import {
  restoreBridgeProvenance,
  hydrateBridgeControllerSessions,
  sweepBridgeNamespaces,
} from './agentBridgeProvenanceRecovery';
import { AgentBridgeWindowSurface, type WindowBridgeCore } from './agentBridgeWindowSurface';

export interface AgentBridgeActivationOptions {
  context: vscode.ExtensionContext;
  getConfig(): ForgeConfig;
  workspaceRoot: string;
  sidebar: SidebarProvider;
  checkpoints: CheckpointStack;
  controlServer: ControlServer;
}
/** Register inert surfaces first; network and journal activity need enabled+paired+right workspace. */
export function activateAgentBridge(options: AgentBridgeActivationOptions): {
  applyConfig(): void;
  dispose(): void;
} {
  const log = getLogger();
  const reportError = (error: unknown): void => {
    // Never format a secret, HTTP header or pairing bundle in an error report.
    const message = error instanceof Error ? error.message : 'Agent bridge operation failed.';
    log.error(`[AgentBridge] ${message}`);
  };
  const markers = new Map<string, BridgeMarker>();
  const pendingLaunches = new Set<string>();
  let ambiguousCliCustody = false;
  const refreshCustody = (): boolean => {
    try {
      ambiguousCliCustody = restoreBridgeProvenance(busPaths().root, options.sidebar, markers);
    } catch (error) {
      ambiguousCliCustody = true;
      reportError(error);
    }
    return ambiguousCliCustody;
  };
  // Read-only provenance recovery also applies while networking is disabled.
  refreshCustody();
  let core: WindowBridgeCore | undefined;
  let listener: TailnetListener | undefined;
  let bound = false;
  let key = '';
  let disposed = false;
  let sweepTimer: ReturnType<typeof setInterval> | undefined;
  const surface = new AgentBridgeWindowSurface({
    core: () => core,
    sidebar: options.sidebar,
    getConfig: options.getConfig,
    markers,
    pendingLaunches,
    refreshCustody,
    reportError,
  });
  const registration = registerBridgeSurface(surface);
  const stop = (): void => {
    if (sweepTimer) clearInterval(sweepTimer);
    sweepTimer = undefined;
    if (core) {
      core.dispatch.dispose();
      core.controller.abort();
      core.runtime.dispose();
      if (bound)
        try {
          core.store.revoke();
        } catch (error) {
          reportError(error);
        }
    }
    listener?.dispose();
    listener = undefined;
    bound = false;
    core = undefined;
    pendingLaunches.clear();
    key = '';
  };
  const applyConfig = (): void => {
    if (disposed) return;
    try {
      const config = AgentBridgeConfigSchema.parse(options.getConfig().agent_bridge ?? {});
      const pairing = vault.pairing;
      if (
        !config.enabled ||
        !pairing ||
        !config.workspace ||
        thisWindowHostedElsewhere() ||
        !sameRoot(config.workspace.root, options.workspaceRoot)
      ) {
        stop();
        return;
      }
      validatePairingWorkspace(pairing, config);
      validateBridgeControlPort(config, options.controlServer.status().port);
      const nextKey = JSON.stringify([config, pairing.pair_id, vault.generation]);
      if (nextKey === key && listener) return;
      stop();
      key = nextKey;
      let ready = false;
      const generation = vault.generation;
      const controller = new AbortController();
      const owner = { ...getHostIdentity(), windowId: randomUUID(), generation };
      const assertOwner = (): void => {
        if (
          disposed ||
          !bound ||
          core !== current ||
          controller.signal.aborted ||
          generation !== vault.generation ||
          vault.pairing?.pair_id !== pairing.pair_id ||
          !options.getConfig().agent_bridge?.enabled
        )
          throw new Error('Bridge is not the active bound owner for this pairing generation.');
        validateBridgeControlPort(config, options.controlServer.status().port);
      };
      const assertActive = (): void => {
        assertOwner();
        if (!ready) throw new Error('Bridge owner recovery is still in progress.');
      };
      const store = new AgentBridgeStore(busPaths().root, pairing.pair_id, owner, () => {
        if (!bound || core !== current)
          throw new Error('Only this bound bridge owner generation may mutate its journal.');
      });
      const runtime = createBridgeWindowRuntime({
        sidebar: options.sidebar,
        checkpoints: options.checkpoints,
        getConfig: options.getConfig,
        store,
        marker: (id) => surface.marker(id),
        assertActive,
        reportError,
        rememberSession: (id, marker) => {
          markers.set(`codex:${id}`, marker);
        },
        pendingLaunch: (id, pending) => {
          if (pending) pendingLaunches.add(id);
          else pendingLaunches.delete(id);
        },
      });
      const client = new AgentBridgeClient({ context: () => ({ config, pairing }), assertActive });
      const sender = new AgentBridgeSender(client, store);
      const dispatch = new AgentBridgeDispatch({
        config: () => config,
        pairing: () => pairing,
        store,
        runtime: runtime.runtime,
        assertActive,
        reportError,
        maxMessageChars: () => options.getConfig().remote?.max_message_chars ?? 16_000,
      });
      const current: WindowBridgeCore = {
        config,
        pair: pairing,
        store,
        runtime,
        client,
        sender,
        dispatch,
        controller,
        assertActive,
      };
      core = current;
      listener = createAgentBridgeServer({
        config,
        controlPort: options.controlServer.status().port,
        pairing,
        ownerWindowId: owner.windowId,
        store,
        dispatch,
        assertActive,
        targets: () => surface.receivingTargets(current),
        log,
        onBound: (value) => {
          if (core !== current) return;
          bound = value;
          if (!value) {
            ready = false;
            if (sweepTimer) clearInterval(sweepTimer);
            sweepTimer = undefined;
            return;
          }
          try {
            store.recover(
              (previous) =>
                previous.windowId === owner.windowId &&
                previous.generation === owner.generation &&
                isHostAlive(previous),
            );
          } catch (error) {
            reportError(error);
            if (core === current) stop();
            return;
          }
          void hydrateBridgeControllerSessions(busPaths().root, store, options.sidebar, assertOwner)
            .then(() => {
              assertOwner();
              ambiguousCliCustody = restoreBridgeProvenance(
                busPaths().root,
                options.sidebar,
                markers,
              );
              sweepBridgeNamespaces(busPaths().root, store, assertOwner);
              ready = true;
              surface.resume(current);
              sweepTimer = setInterval(() => {
                try {
                  assertActive();
                  sweepBridgeNamespaces(busPaths().root, store, assertOwner);
                } catch (error) {
                  reportError(error);
                }
              }, 3_600_000);
              sweepTimer.unref?.();
            })
            .catch((error) => {
              reportError(error);
              if (core === current) stop();
            });
        },
      });
    } catch (error) {
      stop();
      reportError(error);
    }
  };
  const vault = registerAgentBridgeSetup(
    options.context,
    () => AgentBridgeConfigSchema.parse(options.getConfig().agent_bridge ?? {}),
    applyConfig,
    reportError,
  );
  options.context.subscriptions.push(
    vscode.commands.registerCommand('forge.ackAgentBridgeVerdict', async () => {
      const id = await vscode.window.showInputBox({
        title: 'Acknowledge retained bridge verdict in the active chat',
        prompt: 'Full bridge exchange UUID. The complete result must already have been collected.',
      });
      if (!id) return;
      await surface.acknowledge(
        options.sidebar.getHostFacade().status().activeConversationId,
        BridgeId.parse(id),
      );
      void vscode.window.showInformationMessage(
        'Bridge verdict acknowledged. The local collected copy remains retained.',
      );
    }),
  );
  const wiring = {
    applyConfig,
    dispose: () => {
      if (disposed) return;
      stop();
      disposed = true;
      registration.dispose();
    },
  };
  options.context.subscriptions.push(wiring);
  applyConfig();
  return wiring;
}
function sameRoot(left: string, right: string): boolean {
  const normal = (value: string): string => {
    const resolved = fs.realpathSync.native(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return !!right && normal(left) === normal(right);
}
