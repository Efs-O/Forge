import * as fs from 'fs';
import { randomBytes, randomUUID } from 'crypto';
import type { BusPaths } from '../agentMesh/bus/agentBus';
import { ensureBus } from '../agentMesh/bus/agentBus';
import {
  liveWindowEndpoints,
  processIsAlive,
  readWindowEndpoint,
  removeDeadWindowEndpoints,
  removeWindowEndpoint,
  writeWindowEndpoint,
  type WindowEndpoint,
} from '../agentMesh/bus/windowEndpoints';
import { writeFileAtomicSync } from '../util/atomicWrite';
import { getLogger } from '../util/logger';
import { errorCode } from '../util/errorCode';

const log = getLogger();

/**
 * The focused window owns the shared `endpoint.json` that `forge.sh` reads.
 * When no live window owns it (none focused since a reload, or the owner
 * closed or crashed), any live window takes it, and a closing owner hands it
 * to another live window.
 */
export class AgentWindowEndpointRegistry {
  readonly token: string;
  readonly windowId: string;
  private url: string | undefined;
  private enabled = false;

  constructor(
    private readonly paths: () => BusPaths,
    private readonly isFocused: () => boolean,
    token?: string,
    windowId?: string,
    private readonly isAlive: (pid: number) => boolean = processIsAlive,
  ) {
    this.token = token ?? randomBytes(32).toString('hex');
    this.windowId = windowId ?? randomUUID();
    try {
      removeDeadWindowEndpoints(paths().root);
    } catch (error) {
      log.error('[agentRoutes] could not sweep dead window endpoints', error);
    }
  }

  onListening(url: string): void {
    this.url = url;
    this.refresh();
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
    this.refresh();
  }

  claim(): void {
    this.refresh();
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  dispose(): void {
    this.url = undefined;
    this.releaseClientEndpoint();
    this.withdrawWindowEndpoint();
  }

  private refresh(): void {
    try {
      if (!this.url || !this.enabled) {
        this.releaseClientEndpoint();
        this.withdrawWindowEndpoint();
        return;
      }
      this.publishWindowEndpoint(this.url);
      // Unfocused, keep our own file and leave another live window's alone.
      if (this.isFocused() || !this.ownedByAnotherLiveWindow()) {
        this.publishClientEndpoint(this.ownEndpoint(this.url));
      }
    } catch (error) {
      log.error('[agentRoutes] could not update endpoint.json', error);
    }
  }

  private ownEndpoint(url: string): WindowEndpoint {
    return { windowId: this.windowId, url, token: this.token, pid: process.pid };
  }

  /** A missing, corrupt or dead-owner file has no owner, so this window may take it. */
  private ownedByAnotherLiveWindow(): boolean {
    const current = readWindowEndpoint(this.paths().endpoint);
    return current !== undefined && current.token !== this.token && this.isAlive(current.pid);
  }

  private publishClientEndpoint(endpoint: WindowEndpoint): void {
    const paths = this.paths();
    ensureBus(paths);
    const { url, token, pid, windowId } = endpoint;
    const text = `${JSON.stringify({ url, token, pid, windowId }, null, 2)}\n`;
    writeFileAtomicSync(paths.endpoint, text, { mode: 0o600 });
  }

  private publishWindowEndpoint(url: string): void {
    writeWindowEndpoint(this.paths().root, {
      windowId: this.windowId,
      url,
      token: this.token,
      pid: process.pid,
    });
  }

  /** Ours only: hand it to the newest other live window, or remove it when none is left. */
  private releaseClientEndpoint(): void {
    const file = this.paths().endpoint;
    try {
      // A corrupt or foreign file has no owner to withdraw, exactly as a missing
      // one has; `readWindowEndpoint` has already said why it has none.
      const current = readWindowEndpoint(file);
      if (!current || current.token !== this.token) return;
      const [heir] = liveWindowEndpoints(this.paths().root, this.windowId, this.isAlive);
      if (heir) this.publishClientEndpoint(heir);
      else fs.unlinkSync(file);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT')
        log.error('[agentRoutes] could not withdraw endpoint.json', error);
    }
  }

  private withdrawWindowEndpoint(): void {
    try {
      removeWindowEndpoint(this.paths().root, this.windowId, this.token);
    } catch (error) {
      log.error('[agentRoutes] could not withdraw window endpoint', error);
    }
  }
}
