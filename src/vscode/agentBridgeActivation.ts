import * as fs from 'fs';
import * as vscode from 'vscode';
import { randomUUID } from 'crypto';
import type { ForgeConfig } from '../config/types';
import type { SidebarProvider } from '../sidebar/SidebarProvider';
import type { CheckpointStack } from '../checkpoint/CheckpointStack';
import type { ControlServer } from '../backend/ControlServer';
import type { TailnetListener } from '../backend/TailnetListener';
import type { AgentBridgeConfig } from '../config/agentBridgeSchema';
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
interface BridgeActivationState {
  options: AgentBridgeActivationOptions;
  log: ReturnType<typeof getLogger>;
  markers: Map<string, BridgeMarker>;
  pendingLaunches: Set<string>;
  ambiguousCliCustody: boolean;
  core: WindowBridgeCore | undefined;
  listener: TailnetListener | undefined;
  bound: boolean;
  key: string;
  disposed: boolean;
  sweepTimer: ReturnType<typeof setInterval> | undefined;
  surface: AgentBridgeWindowSurface;
  vault?: ReturnType<typeof registerAgentBridgeSetup>;
  reportError: (error: unknown) => void;
  refreshCustody: () => boolean;
}

function stopBridgeRuntime(state: BridgeActivationState): void {
  if (state.sweepTimer) clearInterval(state.sweepTimer);
  state.sweepTimer = undefined;
  if (state.core) {
    state.core.dispatch.dispose();
    state.core.controller.abort();
    state.core.runtime.dispose();
    if (state.bound) {
      try {
        state.core.store.revoke();
      } catch (error) {
        state.reportError(error);
      }
    }
  }
  state.listener?.dispose();
  state.listener = undefined;
  state.bound = false;
  state.core = undefined;
  state.pendingLaunches.clear();
  state.key = '';
}

function handleBridgeBound(params: {
  state: BridgeActivationState;
  current: WindowBridgeCore;
  owner: ReturnType<typeof getHostIdentity> & { windowId: string; generation: number };
  assertOwner: () => void;
  assertActive: () => void;
  setReady: (value: boolean) => void;
  value: boolean;
}): void {
  const { state, current, owner, assertOwner, assertActive, setReady, value } = params;
  if (state.core !== current) return;
  state.bound = value;
  if (!value) {
    setReady(false);
    if (state.sweepTimer) clearInterval(state.sweepTimer);
    state.sweepTimer = undefined;
    return;
  }
  try {
    current.store.recover(
      (previous) =>
        previous.windowId === owner.windowId &&
        previous.generation === owner.generation &&
        isHostAlive(previous),
    );
  } catch (error) {
    state.reportError(error);
    if (state.core === current) stopBridgeRuntime(state);
    return;
  }
  void hydrateBridgeControllerSessions(
    busPaths().root,
    current.store,
    state.options.sidebar,
    assertOwner,
  )
    .then(() => {
      assertOwner();
      state.ambiguousCliCustody = restoreBridgeProvenance(
        busPaths().root,
        state.options.sidebar,
        state.markers,
      );
      sweepBridgeNamespaces(busPaths().root, current.store, assertOwner);
      setReady(true);
      state.surface.resume(current);
      state.sweepTimer = setInterval(() => {
        try {
          assertActive();
          sweepBridgeNamespaces(busPaths().root, current.store, assertOwner);
        } catch (error) {
          state.reportError(error);
        }
      }, 3_600_000);
      state.sweepTimer.unref?.();
    })
    .catch((error) => {
      state.reportError(error);
      if (state.core === current) stopBridgeRuntime(state);
    });
}

function startBridgeRuntime(
  state: BridgeActivationState,
  config: AgentBridgeConfig,
  pairing: NonNullable<ReturnType<typeof registerAgentBridgeSetup>['pairing']>,
): void {
  const vault = state.vault;
  if (!vault) return;
  const { options, surface, markers, pendingLaunches, reportError, log } = state;
  let ready = false;
  const generation = vault.generation;
  const controller = new AbortController();
  const owner = { ...getHostIdentity(), windowId: randomUUID(), generation };
  const assertOwner = (): void => {
    if (
      state.disposed ||
      !state.bound ||
      state.core !== current ||
      controller.signal.aborted ||
      generation !== vault.generation ||
      vault.pairing?.pair_id !== pairing.pair_id ||
      !options.getConfig().agent_bridge?.enabled
    ) {
      throw new Error('Bridge is not the active bound owner for this pairing generation.');
    }
    validateBridgeControlPort(config, options.controlServer.status().port);
  };
  const assertActive = (): void => {
    assertOwner();
    if (!ready) throw new Error('Bridge owner recovery is still in progress.');
  };
  const store = new AgentBridgeStore(busPaths().root, pairing.pair_id, owner, () => {
    if (!state.bound || state.core !== current) {
      throw new Error('Only this bound bridge owner generation may mutate its journal.');
    }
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
  state.core = current;
  state.listener = createAgentBridgeServer({
    config,
    controlPort: options.controlServer.status().port,
    pairing,
    ownerWindowId: owner.windowId,
    store,
    dispatch,
    assertActive,
    targets: () => surface.receivingTargets(current),
    log,
    onBound: (value) =>
      handleBridgeBound({
        state,
        current,
        owner,
        assertOwner,
        assertActive,
        setReady: (nextReady) => {
          ready = nextReady;
        },
        value,
      }),
  });
}

function applyBridgeConfig(state: BridgeActivationState): void {
  const vault = state.vault;
  if (state.disposed || !vault) return;
  try {
    const config = AgentBridgeConfigSchema.parse(state.options.getConfig().agent_bridge ?? {});
    const pairing = vault.pairing;
    if (
      !config.enabled ||
      !pairing ||
      !config.workspace ||
      thisWindowHostedElsewhere() ||
      !sameRoot(config.workspace.root, state.options.workspaceRoot)
    ) {
      stopBridgeRuntime(state);
      return;
    }
    validatePairingWorkspace(pairing, config);
    validateBridgeControlPort(config, state.options.controlServer.status().port);
    const nextKey = JSON.stringify([config, pairing.pair_id, vault.generation]);
    if (nextKey === state.key && state.listener) return;
    stopBridgeRuntime(state);
    state.key = nextKey;
    startBridgeRuntime(state, config, pairing);
  } catch (error) {
    stopBridgeRuntime(state);
    state.reportError(error);
  }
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
  const refreshCustody = (): boolean => {
    try {
      state.ambiguousCliCustody = restoreBridgeProvenance(
        busPaths().root,
        options.sidebar,
        markers,
      );
    } catch (error) {
      state.ambiguousCliCustody = true;
      reportError(error);
    }
    return state.ambiguousCliCustody;
  };
  const stateRef: { current?: BridgeActivationState } = {};
  const surface = new AgentBridgeWindowSurface({
    core: () => stateRef.current?.core,
    sidebar: options.sidebar,
    getConfig: options.getConfig,
    markers,
    pendingLaunches,
    refreshCustody,
    reportError,
  });
  const state: BridgeActivationState = {
    options,
    log,
    markers,
    pendingLaunches,
    ambiguousCliCustody: false,
    core: undefined,
    listener: undefined,
    bound: false,
    key: '',
    disposed: false,
    sweepTimer: undefined,
    surface,
    reportError,
    refreshCustody,
  };
  stateRef.current = state;
  // Read-only provenance recovery also applies while networking is disabled.
  state.refreshCustody();
  const registration = registerBridgeSurface(state.surface);
  const applyConfig = () => applyBridgeConfig(state);
  state.vault = registerAgentBridgeSetup(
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
      await state.surface.acknowledge(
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
      if (state.disposed) return;
      stopBridgeRuntime(state);
      state.disposed = true;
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
