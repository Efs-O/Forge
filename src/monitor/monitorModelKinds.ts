/**
 * Which kind of model the Monitor reads, and so which readers apply to it. The reading
 * modules (`monitorReaders.ts`) and the model list (`monitorModelSelection.ts`) both
 * ask here, so the two cannot disagree about what is monitorable.
 */
import type { ForgeConfig, ModelConfig } from '../config/types';
import { isManagedExternalModel } from '../backend/ExternalModelServers';
import { isCliAgentModel } from '../jobs/cliAgentGate';
import { isStrataEngine } from '../llm/strataLane';
import { isCloudModel } from '../llm/ModelRouteClassifier';

/** A Forge-spawned llama-server, or an external engine declared as `stats: llama`.
 *  No `provider` means llama.cpp, as the schema says: most GGUF entries leave it out. */
export function isForgeLlama(model: ModelConfig): boolean {
  return (model.provider ?? 'llama.cpp') === 'llama.cpp';
}

export function isLlamaModel(model: ModelConfig): boolean {
  return isForgeLlama(model) || model.stats === 'llama';
}

/** Models the Monitor's picker lists as local engines: a Strata server or a llama.cpp engine.
 *  The cloud models are listed separately. */
export function isMonitorableModel(model: ModelConfig): boolean {
  return isStrataEngine(model) || isLlamaModel(model);
}

/** Models whose machine cards (GPU, CPU sensors, UPS) the Monitor reads: every model that is
 *  not a CLI agent and not a Strata engine (its server sends its own cards). That takes in a
 *  llama.cpp model, a cloud model (its cards are this machine's) and a local Ollama model,
 *  which gets the machine and Forge's request data with a notice (F8). A managed external
 *  engine with no stats reader is excluded: its error document is the answer, not a set of
 *  cards beside it. */
export function isMachineModel(config: ForgeConfig, model: ModelConfig): boolean {
  if (isCliAgentModel(config, model.name) || isStrataEngine(model)) return false;
  return isLlamaModel(model) || !isManagedExternalModel(model);
}

/** A model Forge sends requests to on this machine that has no engine reader of its own (a
 *  local Ollama model): the Monitor shows its machine cards and its request rows, and its
 *  page says that is all there is (F8). A cloud model is not one of these: its cards are this
 *  machine's too, but it has its own cloud block. */
export function isRequestOnlyModel(config: ForgeConfig, model: ModelConfig): boolean {
  return isMachineModel(config, model) && !isMonitorableModel(model) && !isCloudModel(model);
}
