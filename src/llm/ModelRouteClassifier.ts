import { endpointHostOf, isLoopbackHost, isPrivateHost } from '../config/hostAddress';
import type { ModelConfig } from '../config/types';
import { isCloudProvider } from './CloudProviders';

export type ModelRoute =
  | 'local-llama'
  | 'local-ollama'
  | 'ollama-cloud'
  | 'direct-cloud'
  | 'cli-agent';

export function isOllamaCloudModel(model: Pick<ModelConfig, 'name' | 'provider'>): boolean {
  return model.provider === 'ollama' && /[-:]cloud$/i.test(model.name);
}

/** The fields that say where a model runs. `engine` is the config-file pointer; a
 *  model resolved through `mergeGroupsIntoModel` has lost it and carries the engine's
 *  `start_command` / `unload_path` instead. */
export type CloudClassifiedModel = Pick<
  ModelConfig,
  'name' | 'provider' | 'endpoint' | 'engine' | 'start_command' | 'unload_path' | 'remote_start'
>;

/** A model whose requests cost API calls. The one rule the Monitor, the control
 *  catalog and the model log share. An Ollama `:cloud` name is cloud (its daemon is
 *  local, but the model is not). Otherwise a cloud provider is cloud unless the entry
 *  runs here: it names an engine or a start/unload command (Strata, Maya), is a
 *  `remote_start` server, or its endpoint is loopback or private (a tailnet address
 *  included). Never `isCloudProvider` alone. */
export function isCloudModel(model: CloudClassifiedModel): boolean {
  if (isOllamaCloudModel(model)) return true;
  return isCloudProvider(model.provider) && !isRunHere(model);
}

function isRunHere(model: CloudClassifiedModel): boolean {
  if (model.engine || model.start_command || model.unload_path || model.remote_start) return true;
  const host = endpointHostOf(model.endpoint);
  return host !== undefined && (isLoopbackHost(host) || isPrivateHost(host));
}

/** `cli` is checked first: it is local (the CLI handles its own subscription
 *  auth) and must never be classified as a cloud route. */
export function classifyModelRoute(model: ModelConfig): ModelRoute {
  if (model.provider === 'cli') return 'cli-agent';
  if (isCloudProvider(model.provider)) return 'direct-cloud';
  if (isOllamaCloudModel(model)) return 'ollama-cloud';
  if (model.provider === 'ollama') return 'local-ollama';
  return 'local-llama';
}

export function isCloudModelRoute(route: ModelRoute): boolean {
  return route === 'direct-cloud' || route === 'ollama-cloud';
}
