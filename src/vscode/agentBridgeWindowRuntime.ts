import type { SidebarProvider } from '../sidebar/SidebarProvider';
import type { CheckpointStack } from '../checkpoint/CheckpointStack';
import type { ForgeConfig } from '../config/types';
import { expandAlias, splitModelProfile, mergeGroupsIntoModel } from '../config/ConfigResolver';
import { makeAskAgentRuntime } from '../agentMesh/links/askAgentRuntime';
import {
  AgentBridgeRuntime,
  type BridgeMarker,
  type BridgeNativeHooks,
} from '../agentMesh/bridge/agentBridgeRuntime';
import { AgentBridgeNativeInbox } from '../agentMesh/bridge/agentBridgeNativeInbox';
import type { AgentBridgeStore } from '../agentMesh/bridge/agentBridgeStore';

export interface BridgeWindowRuntimeOptions {
  sidebar: SidebarProvider;
  checkpoints: CheckpointStack;
  getConfig(): ForgeConfig;
  store: AgentBridgeStore;
  marker(id: string): BridgeMarker | undefined;
  rememberSession(id: string, marker: BridgeMarker): void;
  pendingLaunch(id: string, pending: boolean): void;
  assertActive(): void;
  reportError(error: unknown): void;
}
function resolveNativeBridgeModel(
  facade: ReturnType<SidebarProvider['getHostFacade']>,
  getConfig: () => ForgeConfig,
  conversationId?: string,
): string | undefined {
  const config = getConfig();
  const selected =
    (conversationId && facade.getConversation(conversationId)?.active_model) || config.active_model;
  if (typeof selected !== 'string') return undefined;
  const id = expandAlias(config, selected);
  const base = splitModelProfile(id).base;
  const model = config.models.find((entry) => entry.name === base);
  return model && mergeGroupsIntoModel(config, model).provider !== 'cli' ? id : undefined;
}

function buildNativeBridgeHooks(params: {
  options: BridgeWindowRuntimeOptions;
  facade: ReturnType<SidebarProvider['getHostFacade']>;
  persist: (id: string, marker: BridgeMarker) => Promise<void>;
  ensureInbox: () => AgentBridgeNativeInbox;
  getInbox: () => AgentBridgeNativeInbox | undefined;
}): BridgeNativeHooks {
  const { options, facade, persist, ensureInbox, getInbox } = params;
  return {
    available: (id) => !!resolveNativeBridgeModel(facade, options.getConfig, id),
    create: async (marker) => {
      options.assertActive();
      const model = resolveNativeBridgeModel(facade, options.getConfig);
      if (!model)
        throw new Error('Select a native Forge model before receiving bridged Forge work.');
      const opened = await facade.createConversation({ activate: false });
      try {
        await persist(opened.id, marker);
        await facade.setConversationModel(opened.id, model);
        facade.setClankerMode(opened.id, true);
      } catch (error) {
        throw new Error(
          `Bridge chat "${opened.title}" (${opened.id}) was opened but could not start: ${error instanceof Error ? error.message : 'setup failed'}`,
        );
      }
      return opened.id;
    },
    getMarker: options.marker,
    persistMarker: persist,
    send: async (id, text, hooks) => {
      options.assertActive();
      return ensureInbox().send(id, text, hooks);
    },
    cancel: (id) => {
      const inbox = getInbox();
      return inbox ? inbox.cancel(id) : facade.cancel(id);
    },
    recordFailure: async (id, source, prompt, reason) => {
      if (
        !facade.recordConversationNotice(
          id,
          `Bridge sender "${source}" failed to start: ${reason}\n\nOriginal prompt:\n${prompt}`,
        )
      )
        throw new Error('Could not retain addressed bridge startup failure.');
      await options.sidebar.persistBridgeConversation(id);
    },
    reportError: options.reportError,
  };
}

function buildCliBridgeConfig(
  options: BridgeWindowRuntimeOptions,
  facade: ReturnType<SidebarProvider['getHostFacade']>,
  persist: (id: string, marker: BridgeMarker) => Promise<void>,
): ConstructorParameters<typeof AgentBridgeRuntime>[2] {
  const createController = async (marker: BridgeMarker): Promise<string> => {
    options.assertActive();
    const opened = await facade.createConversation({ activate: false });
    facade.setClankerMode(opened.id, true);
    await persist(opened.id, marker);
    return opened.id;
  };
  return {
    options: {
      getConfig: options.getConfig,
      runtime: makeAskAgentRuntime({ getConfig: options.getConfig }),
      getLinkConfig: () => {
        const links = options.getConfig().agent_links;
        if (!links) throw new Error('Agent link configuration is unavailable.');
        return links;
      },
    },
    registerLaunch: (id) => {
      options.pendingLaunch(id, true);
      return () => options.pendingLaunch(id, false);
    },
    bindSession: (id, marker) => {
      options.assertActive();
      const controllerId = options.store.get(marker.exchange_id)?.conversation_id;
      const controller = controllerId && facade.getConversation(controllerId);
      if (!controller)
        throw new Error('Bridge CLI controller disappeared before session identity was bound.');
      const sessions = [...new Set([...(controller.bridgeSessionIds ?? []), id])];
      if (sessions.length > 64)
        throw new Error('Bridge controller session identity capacity reached.');
      controller.bridgeSessionIds = sessions;
      options.rememberSession(id, marker);
      options.pendingLaunch(marker.exchange_id, false);
      void options.sidebar.persistBridgeConversation(controller.id).catch(options.reportError);
    },
    createContext: async (marker, signal) => {
      const id = await createController(marker);
      const conversation = facade.getConversation(id);
      if (!conversation)
        throw new Error('Bridge controller conversation disappeared before the turn began.');
      const workspaceRoot = options.getConfig().agent_bridge?.workspace?.root;
      if (!workspaceRoot) throw new Error('Bridge workspace policy is unavailable.');
      const checkpoint = options.checkpoints.beginTurn(`bridge-cli-${marker.exchange_id}`, id);
      return {
        context: {
          conversation,
          checkpoint,
          signal,
          workspaceRoot,
          persistConversation: () => {
            void options.sidebar.persistBridgeConversation(id).catch(options.reportError);
          },
        },
        dispose: async () => {
          options.checkpoints.commitTurn(checkpoint);
          await options.sidebar.persistBridgeConversation(id);
        },
      };
    },
  };
}

/** Real sidebar/native inbox and existing CLI driver, with no model lifecycle shortcuts. */
export function createBridgeWindowRuntime(options: BridgeWindowRuntimeOptions) {
  const facade = options.sidebar.getHostFacade();
  let inbox: AgentBridgeNativeInbox | undefined;
  const ensureInbox = () => {
    inbox ??= new AgentBridgeNativeInbox(
      facade,
      options.sidebar.tellDrain,
      options.reportError,
      (chat, prompt, started) => options.sidebar.submitBridgeReply(chat, prompt, started),
    );
    return inbox;
  };
  const persist = async (id: string, marker: BridgeMarker): Promise<void> => {
    options.assertActive();
    const conversation = facade.getConversation(id);
    if (!conversation)
      throw new Error('Bridge conversation disappeared before provenance was saved.');
    conversation.bridgeMarker = marker;
    await options.sidebar.persistBridgeConversation(id);
    options.assertActive();
  };
  const native = buildNativeBridgeHooks({
    options,
    facade,
    persist,
    ensureInbox,
    getInbox: () => inbox,
  });
  const runtime = new AgentBridgeRuntime(
    () => {
      const config = options.getConfig().agent_bridge;
      if (!config) throw new Error('Agent bridge policy is absent.');
      return config;
    },
    native,
    buildCliBridgeConfig(options, facade, persist),
  );
  return {
    runtime,
    nativeAvailable: () => !!resolveNativeBridgeModel(facade, options.getConfig),
    reply: (id: string, text: string, onStarted?: () => void) =>
      ensureInbox().send(id, text, {
        origin: { kind: 'chat' },
        internal: true,
        ...(onStarted ? { onStarted } : {}),
      }),
    dispose: () => inbox?.dispose(),
  };
}
