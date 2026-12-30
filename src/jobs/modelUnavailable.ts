import { ModelServerStartError } from '../backend/ModelServerStartError';
import { StarterUnreachableError } from '../llm/RemoteStarterHttp';

/**
 * The model cannot be used right now: it could not be started
 * (`ModelServerStartError`), or the laptop's starter could not be reached at any
 * address (`StarterUnreachableError`). Every job in a pass fails the same way
 * for either, so the retry loops stop on this predicate rather than on one class.
 */
export function isModelUnavailableError(err: unknown): boolean {
  return err instanceof ModelServerStartError || err instanceof StarterUnreachableError;
}
