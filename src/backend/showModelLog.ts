/**
 * Which log surface a "show me this model's log" request can reveal, and why
 * not when it cannot. One resolver for the sidebar `/logs` row and the palette
 * `Forge: Show Backend Console`, so the two cannot resolve differently. On
 * `none` they answer differently on purpose: `/logs` posts the reason, the
 * palette first falls back to the last console (see `sidebarCommands.ts`).
 *
 * The CALLERS resolve the model: this module takes an already-resolved
 * `ModelConfig` plus the name it was resolved from. Nothing under `src/backend/`
 * imports `src/chat/` — `conversationModel.ts` reaches
 * `sidebar/conversation/sessionTypes`, which `scripts/check-cycles.mjs` fences —
 * so the which-chat precedence still lives in exactly one place and this module
 * stays import-light.
 *
 * `ModelLogFollowers` is typed structurally on purpose: `serverLogFollower.ts`
 * imports `vscode`, and a structural type lets `showModelLog.test.ts` run with
 * no vscode mock.
 */
import type { ModelConfig } from '../config/types';
import { isCloudProvider } from '../llm/CloudProviders';

/** The follower registry, as this resolver needs it: reveal the output channel
 *  for that `server_log` path, and report whether a follower holds it. */
export interface ModelLogFollowers {
  show(path: string): boolean;
}

/** The pool, as this resolver needs it: reveal one model's console by name and
 *  report whether anything was revealed. Structural like the followers, so a
 *  test hands in one function; both callers pass an `IBackendPool`, so a
 *  signature drift in `poolTypes.ts` still fails the build at those call sites. */
interface ModelLogConsole {
  showConsole(modelName?: string): boolean;
}

/** The fallback for a caller whose wiring handed in no registry: it behaves like
 *  a window following no logs, so the resolver falls through to the console and
 *  says what it found instead of revealing nothing. */
export const NO_LOG_FOLLOWERS: ModelLogFollowers = { show: () => false };

/** What the reveal attempt did: a follower channel, a llama-server console, or
 *  nothing, with the line that tells the user why. */
export type ShowLogOutcome =
  | { kind: 'follower' }
  | { kind: 'console' }
  | { kind: 'none'; reason: string };

/** How the model is named in the reason: its own display name when it has one,
 *  otherwise the name that was asked for. */
function labelFor(entry: ModelConfig | undefined, modelName: string | null | undefined): string {
  if (entry) return entry.display_name ?? entry.name;
  return modelName ? `"${modelName}"` : 'this chat';
}

/** Why nothing could be revealed. The reason names the model and states what a
 *  reader can act on; it never carries an API key, an endpoint token or a URL,
 *  because this line lands in the chat transcript. */
function noneReason(entry: ModelConfig | undefined, label: string): string {
  if (!entry) {
    return `Forge: no log for ${label}: it does not resolve to a model in the config.`;
  }
  if (entry.server_log) {
    return `Forge: no log for ${label}: its server log file is not being followed in this window.`;
  }
  if (entry.provider === 'ollama') {
    return `Forge: ${label} runs through Ollama, which keeps its own log outside Forge.`;
  }
  // The repo's own local-versus-cloud rule (`ControlModelCatalog.isLocalModel`):
  // a cloud provider with no `unload_path` is one that costs API calls.
  // `openai-compatible` is also how a managed engine (Strata) and a hand-started
  // llama-server are declared, so `isCloudProvider` alone would tell the user
  // their local Strata "is a cloud model".
  if (isCloudProvider(entry.provider) && !entry.unload_path) {
    return `Forge: ${label} is a cloud model, so there is no local server log to open.`;
  }
  if (entry.provider === 'openai-compatible') {
    return (
      `Forge: no log for ${label}: its server runs outside Forge, so there is no console` +
      ' to show and no server_log path to follow (set server_log on that model to mirror its log).'
    );
  }
  return `Forge: no server for ${label} is running in this window, so there is no console to show.`;
}

/**
 * Reveal the log of one model: the followed `server_log` channel when there is
 * one (a Strata or hand-started server Forge does not spawn), else that model's
 * own llama-server console, else nothing.
 *
 * The follower channel wins because it is the only one that exists for a server
 * Forge did not spawn, and the console is asked for by NAME: revealing whichever
 * slot happens to be most recent would show a different model's log.
 */
export function showModelLog(options: {
  /** The model's entry, already resolved (chat `active_model` first, then
   *  config), or `undefined` when the name resolves to nothing. */
  entry: ModelConfig | undefined;
  /** That resolved name as it was written — `@profile` and aliases included:
   *  `BackendPool.showConsole` normalises it against its own slot keys. */
  modelName: string | null | undefined;
  followers: ModelLogFollowers;
  pool: ModelLogConsole;
}): ShowLogOutcome {
  const { entry, modelName, followers, pool } = options;
  if (!entry) {
    return { kind: 'none', reason: noneReason(undefined, labelFor(undefined, modelName)) };
  }
  if (entry.server_log && followers.show(entry.server_log)) return { kind: 'follower' };
  if (pool.showConsole(modelName ?? undefined)) return { kind: 'console' };
  return { kind: 'none', reason: noneReason(entry, labelFor(entry, modelName)) };
}
