/**
 * Two managed engines on one endpoint are alternatives: Forge stops one and
 * starts the other when the chat's model changes (`ExternalModelServers.takeSharedPort`).
 * It can only tell which one is serving by the model id the server reports, so two
 * entries whose engines report the same id (or leave it unset) are indistinguishable:
 * picking the second while the first runs sends the chat to the first, silently.
 * This finds those pairs so the loader can warn; giving each engine its own port
 * removes the ambiguity.
 */
import type { ForgeConfig } from './types';
import { mergeGroupsIntoModel } from './ConfigResolver';

export interface IndistinguishableEnginePair {
  endpoint: string;
  first: string;
  second: string;
}

function engineKey(command: readonly string[] | undefined): string | undefined {
  return command?.length ? JSON.stringify(command) : undefined;
}

export function findIndistinguishableEngines(config: ForgeConfig): IndistinguishableEnginePair[] {
  const seen: Array<{ name: string; endpoint: string; engine: string; model?: string }> = [];
  const pairs: IndistinguishableEnginePair[] = [];
  for (const raw of config.models) {
    const model = mergeGroupsIntoModel(config, raw);
    const engine = engineKey(model.start_command);
    if (!model.endpoint || !engine) continue;
    const endpoint = model.endpoint.replace(/\/+$/, '');
    for (const other of seen) {
      if (other.endpoint !== endpoint || other.engine === engine) continue;
      if (other.model !== undefined && model.model !== undefined && other.model !== model.model)
        continue;
      pairs.push({ endpoint, first: other.name, second: model.name });
    }
    seen.push({
      name: model.name,
      endpoint,
      engine,
      ...(model.model !== undefined ? { model: model.model } : {}),
    });
  }
  return pairs;
}

export function indistinguishableEnginesWarning(
  pairs: readonly IndistinguishableEnginePair[],
): string | undefined {
  if (pairs.length === 0) return undefined;
  const rows = pairs.map((p) => `"${p.first}" and "${p.second}" on ${p.endpoint}`).join('; ');
  return (
    `Forge: ${rows} run different engines that report the same model, so Forge cannot ` +
    'tell which one is serving and may keep the wrong one running when you switch. ' +
    'Give each engine its own port, or stop the running one before you switch.'
  );
}
