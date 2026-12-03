import { getLogger } from '../util/logger';

const log = getLogger();

/** Track residency publications; unobserved changes invalidate the generation token. */
export class ResidencyPublisher {
  private hook: (() => void) | undefined;
  private broken = false;

  /** Supply the publisher. Unwired means nothing can be published. */
  wire(hook: (() => void) | undefined): void {
    this.hook = hook;
  }

  /** Publish one residency change, remembering a failure instead of swallowing it. */
  publish(): void {
    const hook = this.hook;
    if (!hook) {
      this.broken = true;
      return;
    }
    try {
      hook();
    } catch (error) {
      this.broken = true;
      log.error('[ExternalModelServers] could not publish a residency change', error);
    }
  }

  /** True only while every change made here is visible to the other windows. */
  trusted(): boolean {
    return this.hook !== undefined && !this.broken;
  }
}
