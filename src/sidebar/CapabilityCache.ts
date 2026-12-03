import type { ModelConfig } from '../config/types';
import {
  inspectRuntimeModelCapabilities,
  type RuntimeModelCapabilities,
} from '../backend/ModelCapabilities';

/** The probe used to fill the cache. Injectable so tests need no HTTP. */
export type CapabilityProbe = (
  baseUrl: string,
  model?: ModelConfig,
) => Promise<RuntimeModelCapabilities>;

/** Cache only runtime-confirmed backend capabilities and their one-shot warnings.
 * Do not retain degraded name-heuristic results; retry runtime inspection next turn.
 */
export class CapabilityCache {
  private readonly entries = new Map<string, Promise<RuntimeModelCapabilities>>();
  private readonly warned = new Set<string>();

  constructor(private readonly probe: CapabilityProbe = inspectRuntimeModelCapabilities) {}

  /**
   * The pending promise — not the resolved value — is what's stored, so
   * concurrent turns on the same model share a single probe rather than
   * stampeding `/props`.
   */
  get(model: ModelConfig, baseUrl: string): Promise<RuntimeModelCapabilities> {
    const cached = this.entries.get(model.name);
    if (cached) return cached;
    const pending = this.probe(baseUrl, model).then((caps) => {
      // Guard the delete: clear() or a newer probe may have replaced this
      // entry while the fetch was still in flight.
      if (caps.source !== 'runtime' && this.entries.get(model.name) === pending) {
        this.entries.delete(model.name);
      }
      return caps;
    });
    this.entries.set(model.name, pending);
    return pending;
  }

  /** Show `message` the first time `key` is seen; a no-op after that. */
  warnOnce(key: string, message: string, show: (message: string) => void): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    show(message);
  }

  /** Drop everything. Called when config changes redefine what a model is. */
  clear(): void {
    this.entries.clear();
    this.warned.clear();
  }
}
