import type { ModelConfig } from '../config/types';
import { ModelServerStartError } from './ModelServerStartError';
import { getLogger } from '../util/logger';
import type { StopSpawner } from './ExternalServerStopWatcher';
import { probeHttp } from './HealthCheck';

const log = getLogger();

/** How long to wait for a started server to accept connections before giving up. */
export const START_TIMEOUT_MS = 180_000;
/** How often to probe while waiting for a started server. */
export const START_POLL_MS = 2_000;
/** An explicit stop waits for the server to leave its port before reporting success. */
const STOP_TIMEOUT_MS = 90_000;

/**
 * Process control for managed external servers. Spawn functions are injectable
 * for tests; `ExternalModelServers` owns start/stop decisions and residency.
 */

/** Launch `start_command` detached so it survives the extension host. */
export function launchStartCommand(
  spawnImpl: StopSpawner,
  model: ModelConfig,
  onError: (error: Error) => void,
): void {
  const startCommand = model.start_command;
  if (!startCommand?.length) {
    throw new ModelServerStartError(
      `Could not launch start command for "${model.name}": no start_command configured`,
    );
  }
  const [command, ...args] = startCommand;
  try {
    const resolvedArgs = args.map((arg) => {
      if (arg !== '{num_ctx}') return arg;
      const numCtx = model.num_ctx;
      if (numCtx === undefined || !Number.isInteger(numCtx) || numCtx <= 0) {
        throw new ModelServerStartError(
          `start_command uses "{num_ctx}", but "${model.name}" has no valid num_ctx`,
        );
      }
      return String(numCtx);
    });
    const child = spawnImpl(command, resolvedArgs, {
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    });
    child.once?.('error', (error) => {
      log.error(`[ExternalModelServers] start command failed for "${model.name}"`, error);
      onError(error);
    });
    child.unref();
    log.info(`[ExternalModelServers] launched start command for "${model.name}"`);
  } catch (error) {
    throw new ModelServerStartError(
      `Could not launch start command for "${model.name}": ${describeError(error)}`,
    );
  }
}

/** Poll the endpoint until it accepts connections or the timeout is reached. */
export async function waitUntilReachable(
  endpoint: string,
  failed: () => boolean,
): Promise<boolean> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    if ((await probeHttp(endpoint)).reachable) return true;
    if (failed() || Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, START_POLL_MS));
  }
}

/**
 * Spawn `stop_command` detached and wait until the endpoint stops answering.
 * `reason` is the log wording for why the server is going away. A command that
 * cannot run (ENOENT, EACCES) fails asynchronously, so the wait stops on it
 * rather than running out `STOP_TIMEOUT_MS`.
 */
export async function stopServerAndAwaitPort(
  spawnImpl: StopSpawner,
  model: ModelConfig,
  reason: string,
): Promise<void> {
  const stopCommand = model.stop_command;
  if (!stopCommand?.length) {
    throw new Error(`Could not stop "${model.name}": no stop_command configured`);
  }
  const endpoint = model.endpoint;
  if (!endpoint) {
    throw new Error(`Could not stop "${model.name}": no endpoint to probe`);
  }
  const [command, ...args] = stopCommand;
  let launchError: Error | undefined;
  try {
    const child = spawnImpl(command, args, {
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    });
    child.once?.('error', (error) => {
      launchError = error;
    });
    child.unref();
  } catch (error) {
    throw new Error(`Could not stop "${model.name}": ${describeError(error)}`);
  }
  const deadline = Date.now() + STOP_TIMEOUT_MS;
  for (;;) {
    if (launchError) throw new Error(`Could not stop "${model.name}": ${launchError.message}`);
    if (!(await probeHttp(endpoint)).reachable) {
      log.info(`[ExternalModelServers] stopped "${model.name}" ${reason}`);
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `"${model.name}" was unloaded but its server did not stop within ${STOP_TIMEOUT_MS / 1000}s`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, START_POLL_MS));
  }
}

export function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = err.cause;
  return cause instanceof Error ? `${err.message} (${cause.message})` : err.message;
}
