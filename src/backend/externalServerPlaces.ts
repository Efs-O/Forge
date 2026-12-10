import { getLogger } from '../util/logger';
import type { ModelConfig } from '../config/types';
import { readServerPlaces } from './ExternalModelResidencyProbe';
import { describeError } from './externalServerProcess';

const log = getLogger();

/** Look up a stored secret by key; injected so a test never reads the machine's store. */
export type SecretLookup = (key: string) => Promise<string | undefined>;

/** How long a managed server's places answer is reused before it is read again. */
const PLACES_CACHE_MS = 30_000;

/**
 * How many chats a managed server runs at once, cached per endpoint origin.
 * `ExternalModelServers` resolves the model and owns WHEN an answer is invalid
 * (every start or stop); this owns the cache itself and the epoch that stops a
 * read in flight across one from being cached over. Split out of that class,
 * which stays past the 350-line soft threshold —
 * see docs/plans/AGENT_TASK_EXTERNAL_SERVERS_SPLIT_PLAN.md.
 */
export class ServerPlacesCache {
  /** Per endpoint origin: the places answer and when it was read. */
  private readonly cache = new Map<string, { places: number | undefined; readAt: number }>();
  /** Bumped on every start or stop, so a read in flight across one is not cached. */
  private epoch = 0;

  constructor(
    private readonly secret: SecretLookup,
    private readonly fetchImpl: typeof fetch,
  ) {}

  /**
   * How many chats `model`'s server runs at once, as the server reports it
   * (`readServerPlaces`). Undefined when unknown, which means no limit. The answer
   * is reused for `PLACES_CACHE_MS`, an undefined one included: a server that does
   * not report places applies no limit, and re-asking it every turn would only add
   * latency. Callers must await this OUTSIDE the machine-wide turn-hold lock.
   */
  async read(model: ModelConfig): Promise<number | undefined> {
    if (!model.endpoint) return undefined;
    const origin = new URL(model.endpoint).origin;
    const cached = this.cache.get(origin);
    if (cached && Date.now() - cached.readAt < PLACES_CACHE_MS) return cached.places;
    // Read synchronously right after the cache check: no await may sit between the
    // two, or a stop landing in that gap would be cached over.
    const epoch = this.epoch;
    let places: number | undefined;
    try {
      const token = model.api_key_secret ? await this.secret(model.api_key_secret) : undefined;
      places = await readServerPlaces(model.endpoint, token, this.fetchImpl);
    } catch (error) {
      log.debug(
        `[ExternalModelServers] places read for "${model.name}" failed: ${describeError(error)}`,
      );
    }
    if (places === undefined) {
      log.debug(`[ExternalModelServers] "${model.name}" did not report its places; no chat limit`);
    }
    // A start or stop that landed while this read was in flight must not be cached over.
    if (epoch === this.epoch) this.cache.set(origin, { places, readAt: Date.now() });
    return places;
  }

  /**
   * Forget the places answer because a server is starting or stopping. `endpoint`
   * names which server's entry to drop; the epoch bumps even without one, since a
   * model that has no endpoint still means something on this machine just changed.
   */
  forget(endpoint: string | undefined): void {
    if (endpoint) this.cache.delete(new URL(endpoint).origin);
    this.epoch += 1;
  }
}
