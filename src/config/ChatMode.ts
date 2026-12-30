import * as path from 'path';
import * as YAML from 'yaml';
import { effectiveParallelCapacity } from '../backend/parallelCapacity';
import { DEFAULT_LLAMA_CTX, perSlotContext } from '../util/contextBudget';
import {
  expandAlias,
  resolveModelEntry,
  resolveSpawnModel,
  splitModelProfile,
} from './ConfigResolver';
import { loadConfig } from './ConfigLoader';
import { GLOBAL_CONFIG_TRUST } from './workspaceConfigTrustRecord';
import {
  findModelItem,
  type ScalarEdit,
  updateConfigFile,
  updateForgeKeyFile,
} from './ConfigWriter';
import type { ForgeConfig } from './types';

export type ChatModeChoice = 'solo' | 'multi';

interface ChatModeState {
  modelName: string;
  kind: 'strata' | 'llama';
  mode: ChatModeChoice;
  backendRunning: boolean;
  runningChatCount: number;
  /** llama only: effective per-chat context for the configured slot count. */
  perChatContext?: number;
}

export interface ChatModeResult {
  message: string;
  modelName?: string;
  mode?: ChatModeChoice;
  changed?: boolean;
}

type ChatModeRead = ChatModeState | { message: string };

/** Read the supported mode for the window-selected model without writing. */
export function readChatMode(
  configPath: string,
  fallbackModelName: string | undefined,
  isBackendRunning: (modelName: string) => boolean,
  runningChatCount: number,
): ChatModeRead {
  // Read-only: reads the selected model mode and slot count; this load starts and connects nothing.
  const config = loadConfig(path.dirname(configPath), { trust: GLOBAL_CONFIG_TRUST });
  return readChatModeFromConfig(config, fallbackModelName, isBackendRunning, runningChatCount);
}

/** Read or update the selected model's Strata launcher mode or llama slots. */
export function runChatModeCommand(
  configPath: string,
  fallbackModelName: string | undefined,
  choice: ChatModeChoice | 'status',
  isBackendRunning: (modelName: string) => boolean,
  runningChatCount: number,
): ChatModeResult {
  // Read-only: reads the selected model mode and slot count; this load starts and connects nothing.
  const config = loadConfig(path.dirname(configPath), { trust: GLOBAL_CONFIG_TRUST });
  const state = readChatModeFromConfig(
    config,
    fallbackModelName,
    isBackendRunning,
    runningChatCount,
  );
  if ('message' in state) return { message: state.message };

  const runningSuffix = runningChatSuffix(runningChatCount);
  if (choice === 'status') {
    return {
      message: `${statusMessage(config, state)}${runningSuffix}`,
      modelName: state.modelName,
      mode: state.mode,
      changed: false,
    };
  }
  if (state.mode === choice) {
    return {
      message: `Chat mode is already ${choice} for ${state.modelName}.${runningSuffix}`,
      modelName: state.modelName,
      mode: state.mode,
      changed: false,
    };
  }

  // The entry is looked up by name inside the document `updateConfigFile` reads
  // under the config lock, never by an index into the snapshot above: another
  // window that added or removed a model between the two reads shifts every
  // index after it, and the mode lands on the wrong model.
  if (state.kind === 'strata') {
    // The raw entry, not the folded one: `resolveModelEntry` would show the
    // engine's `start_command` as if the model had it, and this write has to land
    // in whichever file actually holds the line. Since the migration it lives in
    // policy.yaml under the engine; writing it back into config.yaml would put
    // `start_command` on a model that phase 3 refuses to load with one, and the
    // mode would then read as never-changed for the rest of the owner's life.
    const entry = config.models.find((model) => model.name === state.modelName);
    if (entry?.engine && entry.start_command === undefined) {
      writeEngineMode(configPath, entry.engine, choice);
    } else {
      updateConfigFile(configPath, (doc) => {
        const item = findModelItem(doc, state.modelName);
        if (!item) throw new Error(`Forge: model "${state.modelName}" is not in config.yaml.`);
        const launch = resolveYamlNode(item.get('start_command', true), doc);
        if (!YAML.isSeq(launch))
          throw new Error('Forge: selected model config has no start_command list.');
        const node = launch.items[3];
        if (!YAML.isScalar(node)) throw new Error('Forge: start_command[3] is not a plain value.');
        return [{ node, value: choice }];
      });
    }
    return {
      message: `${strataChangeMessage(choice)}${runningSuffix}`,
      modelName: state.modelName,
      mode: choice,
      changed: true,
    };
  }

  const targetParallel = choice === 'multi' ? 2 : 1;
  let sharedModels: string[] = [];
  const written = updateConfigFile(
    configPath,
    (doc) => {
      const write = writeLlamaParallel(doc, state.modelName, targetParallel);
      sharedModels = write.sharedModels;
      return write.edits;
    },
    () => {
      // Verification read after a write: compares the slot count only; this load starts and connects nothing.
      const after = loadConfig(path.dirname(configPath), { trust: GLOBAL_CONFIG_TRUST });
      return effectiveParallelCapacity(after, state.modelName) === targetParallel;
    },
  );
  if (!written) {
    return {
      message: `n_parallel for ${state.modelName} is set by another config layer; edit it there.`,
      modelName: state.modelName,
      mode: state.mode,
      changed: false,
    };
  }

  // Read-only: reads the slot count after the write; this load starts and connects nothing.
  const after = loadConfig(path.dirname(configPath), { trust: GLOBAL_CONFIG_TRUST });
  const context = llamaContext(after, state.modelName);
  const baseMessage = llamaChangeMessage(choice, context.perChatContext, context.totalContext);
  const sharedSuffix =
    sharedModels.length > 0
      ? ` Also applies to ${sharedModels.join(', ')} (they share one spawn block).`
      : '';
  return {
    message: `${baseMessage}${sharedSuffix}${runningSuffix}`,
    modelName: state.modelName,
    mode: choice,
    changed: true,
  };
}

/** Update the engine's start command in its owning file; never fall back to config.yaml. */
function writeEngineMode(configPath: string, engineName: string, choice: ChatModeChoice): void {
  updateForgeKeyFile(configPath, 'engines', (doc) => {
    const engines = resolveYamlNode(doc.get('engines', true), doc);
    if (!YAML.isMap(engines)) throw new Error('Forge: no `engines` map to write into.');
    const entry = resolveYamlNode(engines.get(engineName, true), doc);
    if (!YAML.isMap(entry))
      throw new Error(
        `Forge: engine "${engineName}" is not configured, so its mode cannot be set.`,
      );
    const launch = resolveYamlNode(entry.get('start_command', true), doc);
    if (!YAML.isSeq(launch))
      throw new Error(`Forge: engine "${engineName}" has no start_command list.`);
    const node = launch.items[3];
    if (!YAML.isScalar(node))
      throw new Error(`Forge: engine "${engineName}" start_command[3] is not a plain value.`);
    return [{ node, value: choice }];
  });
}

function readChatModeFromConfig(
  config: ForgeConfig,
  fallbackModelName: string | undefined,
  isBackendRunning: (modelName: string) => boolean,
  runningChatCount: number,
): ChatModeRead {
  const selectedModel = config.active_model ?? fallbackModelName;
  if (!selectedModel) return { message: 'No model is selected for /chatMode.' };

  const modelName = splitModelProfile(expandAlias(config, selectedModel)).base;
  // Folded, not `config.models.find`: after the migration the launcher line lives
  // in the engine, and a raw read would tell the owner this model has no
  // solo/multi setting at all.
  const model = resolveModelEntry(config, modelName);
  if (!model) return { message: `Forge: ${modelName} has no solo/multi setting.` };

  const launcherMode = model.start_command?.[3];
  if (launcherMode === 'solo' || launcherMode === 'multi') {
    return {
      modelName,
      kind: 'strata',
      mode: launcherMode,
      backendRunning: isBackendRunning(modelName),
      runningChatCount,
    };
  }
  if (launcherMode === 'pair') {
    return {
      message: `Forge: ${modelName} start_command[3] is "pair"; set it to solo or multi.`,
    };
  }

  const spawnModel = resolveSpawnModel(config, modelName);
  if ((spawnModel.provider ?? 'llama.cpp') !== 'llama.cpp') {
    return { message: `Forge: ${modelName} has no solo/multi setting.` };
  }
  const parallel = effectiveParallelCapacity(config, modelName);
  if (parallel !== 1 && parallel !== 2) {
    return { message: `Forge: ${modelName} n_parallel is ${parallel}; /chatMode sets 1 or 2.` };
  }
  return {
    modelName,
    kind: 'llama',
    mode: parallel === 1 ? 'solo' : 'multi',
    backendRunning: isBackendRunning(modelName),
    runningChatCount,
    perChatContext: llamaContext(config, modelName).perChatContext,
  };
}

function llamaContext(
  config: ForgeConfig,
  modelName: string,
): { perChatContext: number; totalContext: number } {
  const model = resolveSpawnModel(config, modelName);
  const parallel = effectiveParallelCapacity(config, modelName);
  const totalContext = model.num_ctx ?? config.llama_server.default_num_ctx ?? DEFAULT_LLAMA_CTX;
  return {
    perChatContext: perSlotContext(
      { ...model, n_parallel: parallel },
      config.llama_server,
      'llama.cpp',
    ),
    totalContext,
  };
}

function statusMessage(config: ForgeConfig, state: ChatModeState): string {
  const backend = state.backendRunning ? 'running' : 'not running';
  if (state.kind === 'strata') {
    return `Chat mode for ${state.modelName}: ${state.mode}; backend is ${backend}.`;
  }
  const parallel = effectiveParallelCapacity(config, state.modelName);
  const context = state.perChatContext ?? 0;
  return `Chat mode for ${state.modelName}: ${state.mode} (${parallel} ${parallel === 1 ? 'chat' : 'chats'}, ${context.toLocaleString('en-US')} tokens each); backend is ${backend}.`;
}

function strataChangeMessage(choice: ChatModeChoice): string {
  return choice === 'multi'
    ? 'Chat mode set to multi (two chats at once, a lone chat ~10-20% slower). It takes effect at the next start: run /unloadModel when no chat is running.'
    : 'Chat mode set to solo (one chat at a time). It takes effect at the next start: run /unloadModel when no chat is running.';
}

function llamaChangeMessage(choice: ChatModeChoice, perChat: number, total: number): string {
  if (choice === 'multi') {
    const contextShare = perChat === total ? 'the full context' : 'half the context';
    return `Chat mode set to multi (two chats at once, each with ${contextShare}: ${perChat.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} tokens). It takes effect at the next start: run /unloadModel when no chat is running.`;
  }
  return `Chat mode set to solo (one chat at a time, full ${total.toLocaleString('en-US')}-token context for llama). It takes effect at the next start: run /unloadModel when no chat is running.`;
}

function runningChatSuffix(runningChatCount: number): string {
  return runningChatCount > 0
    ? ` ${runningChatCount} chat${runningChatCount === 1 ? '' : 's'} currently running.`
    : '';
}

function writeLlamaParallel(
  doc: YAML.Document,
  modelName: string,
  targetParallel: number,
): { edits: ScalarEdit[]; sharedModels: string[] } {
  const modelNode = findModelItem(doc, modelName);
  if (!modelNode) throw new Error(`Forge: model "${modelName}" is not in config.yaml.`);

  if (modelNode.has('n_parallel'))
    return { edits: setParallel(doc, modelNode, targetParallel), sharedModels: [] };

  const existingSpawn = modelNode.get('spawn', true);
  if (existingSpawn === undefined) {
    modelNode.set('spawn', doc.createNode({ n_parallel: targetParallel }));
    return { edits: [], sharedModels: [] };
  }
  const spawnNode = resolveYamlNode(existingSpawn, doc);
  if (!YAML.isMap(spawnNode)) throw new Error('Forge: model spawn config is not a YAML mapping.');
  const edits = setParallel(doc, spawnNode, targetParallel);

  // Models that share this spawn block are paired by node identity inside the
  // document being written, not by index into a snapshot taken before the lock.
  const sharedModels: string[] = [];
  const models = doc.get('models', true);
  if (YAML.isSeq(models)) {
    for (const item of models.items) {
      if (!YAML.isMap(item) || item === modelNode) continue;
      if (resolveYamlNode(item.get('spawn', true), doc) !== spawnNode) continue;
      const name = item.get('name');
      if (typeof name === 'string') sharedModels.push(name);
    }
  }
  return { edits, sharedModels };
}

/** An existing scalar is edited in place (keeping its comment); a missing key is added. */
function setParallel(doc: YAML.Document, map: YAML.YAMLMap, targetParallel: number): ScalarEdit[] {
  const node = map.get('n_parallel', true);
  if (YAML.isScalar(node)) return [{ node, value: targetParallel }];
  map.set('n_parallel', doc.createNode(targetParallel));
  return [];
}

function resolveYamlNode(node: unknown, doc: YAML.Document): unknown {
  return YAML.isAlias(node) ? node.resolve(doc) : node;
}
