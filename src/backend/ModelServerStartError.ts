import { StarterUnreachableError } from '../llm/RemoteStarterHttp';

/**
 * A model server could not be started: no start command, the launch failed, it
 * never became reachable, its port could not be handed over, or a remote starter
 * could not bring it up. Callers that retry across many requests (the retitle
 * pass, summary delivery) stop on this class, because every retry relaunches the
 * same engine. Backend-neutral: llama.cpp, managed external servers and
 * `remote_start` all throw it, with the same user-facing messages as before.
 */
export class ModelServerStartError extends Error {}

/**
 * The model cannot be used right now: it could not be started
 * (`ModelServerStartError`), or the laptop's starter could not be reached at any
 * address (`StarterUnreachableError`). Every job in a pass fails the same way
 * for either, so the retry loops stop on this predicate rather than on one class.
 */
export function isModelUnavailableError(err: unknown): boolean {
  return err instanceof ModelServerStartError || err instanceof StarterUnreachableError;
}
