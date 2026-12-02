import { spawn } from 'child_process';
import * as path from 'path';
import * as fs from 'fs';
import { waitForHealthy, probeHealthy } from './HealthCheck';
import { getLogger } from '../util/logger';

const log = getLogger();

/** The `ollama:` block, as a parsed config leaves it: both keys are optional in
 *  the schema, so either can arrive here as an explicit `undefined`. */
export interface OllamaSuperviseOptions {
  auto_start?: boolean | undefined;
  executable?: string | undefined;
}

export function normalizeOllamaEndpoint(endpoint: string): string {
  return endpoint.replace(/\/$/, '').replace(/\/(v1|api)$/, '');
}

function nativeApiBase(endpoint: string): string {
  return `${normalizeOllamaEndpoint(endpoint)}/api`;
}

function isLocalEndpoint(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname;
    return host === '127.0.0.1' || host === 'localhost' || host === '::1';
  } catch {
    return false;
  }
}

interface SpawnCandidate {
  exe: string;
  args: string[];
}

/**
 * Candidate launch commands, most explicit first: config override, then
 * `ollama serve` (CLI from the standard %LOCALAPPDATA% install or PATH —
 * never a hardcoded user path), then the Windows tray app as a last resort.
 * Bare `ollama serve` is preferred: launched programmatically it came up
 * reliably in seconds, while the tray app repeatedly spawned without ever
 * starting its server (its retry loop only re-connects, it does not
 * re-spawn). Note `ollama serve` reads only env vars — users with a custom
 * model directory must set OLLAMA_MODELS, the app-side setting does not
 * apply to it.
 */
function ollamaLaunchCandidates(configured?: string): SpawnCandidate[] {
  const candidates: SpawnCandidate[] = [];
  if (configured) {
    // The tray app starts the server by itself; the CLI needs `serve`.
    const isTrayApp = /app/i.test(path.basename(configured));
    candidates.push({ exe: configured, args: isTrayApp ? [] : ['serve'] });
  }
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const installDir = path.join(process.env.LOCALAPPDATA, 'Programs', 'Ollama');
    const cli = path.join(installDir, 'ollama.exe');
    if (fs.existsSync(cli)) candidates.push({ exe: cli, args: ['serve'] });
  }
  candidates.push({ exe: 'ollama', args: ['serve'] });
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const trayApp = path.join(process.env.LOCALAPPDATA, 'Programs', 'Ollama', 'ollama app.exe');
    if (fs.existsSync(trayApp)) candidates.push({ exe: trayApp, args: [] });
  }
  return candidates;
}

/** Spawn the candidate detached; resolves true once the child actually spawned. */
function trySpawnServe(candidate: SpawnCandidate): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      // Windows: do NOT detach — a detached process has no console, so every
      // console child ollama spawns (runners, GPU probes) flashes its own DOS
      // window. Non-detached + windowsHide gives the daemon one HIDDEN console
      // that all its children inherit.
      //
      // The cost, measured (2026-08-27, A/B with the same parent and command):
      // a non-detached daemon DIES with the process that spawned it, so it does
      // NOT survive an extension host reload — every reload pays a cold daemon
      // start and a cold model load. Detached survives, but showed one visible
      // console window during inference; that is the trade this keeps. Forge
      // itself never stops the daemon: stop() only sends keep_alive:0 to unload
      // the model. A daemon the USER started (tray app, `ollama serve`) is not
      // our child, so none of this touches it — ensureOllamaReady probes first
      // and spawns nothing when one is already up. An idle daemon holds no
      // VRAM (measured: 582 MiB with it up vs 584 MiB baseline).
      const child = spawn(candidate.exe, candidate.args, {
        detached: process.platform !== 'win32',
        stdio: 'ignore',
        windowsHide: true,
      });
      child.once('error', () => resolve(false));
      child.once('spawn', () => {
        child.unref();
        resolve(true);
      });
    } catch {
      resolve(false);
    }
  });
}

export async function ensureOllamaReady(
  endpoint: string,
  signal?: AbortSignal,
  supervise?: OllamaSuperviseOptions,
): Promise<void> {
  const baseUrl = normalizeOllamaEndpoint(endpoint);
  if (await probeHealthy(baseUrl)) return;

  // Daemon down. For LOCAL endpoints, launch it ourselves unless opted out.
  // Candidates are tried IN SEQUENCE with a per-candidate health wait: e.g. the
  // tray app can spawn yet fail to bring its server up (seen live: pending
  // self-update), in which case the next candidate (bare `ollama serve`) wins.
  const autoStartWanted = (supervise?.auto_start ?? true) && isLocalEndpoint(baseUrl);
  let anySpawned = false;
  if (autoStartWanted) {
    for (const candidate of ollamaLaunchCandidates(supervise?.executable)) {
      if (signal?.aborted) break;
      if (!(await trySpawnServe(candidate))) continue;
      anySpawned = true;
      const label = `${candidate.exe}${candidate.args.length ? ' ' + candidate.args.join(' ') : ''}`;
      log.info(`[OllamaAdapter] daemon down at ${baseUrl} — launched "${label}"`);
      const result = await waitForHealthy({ baseUrl, timeoutMs: 15_000 }, undefined, signal);
      if (result.ok) return;
      // An abort is not a failed candidate. Logging "still down — trying next
      // candidate" sent a cancelled start looking like a broken daemon, and the
      // loop's own `signal?.aborted` break then fell through to the final wait
      // below, which used to poll another 10 s on a dead signal.
      if (result.reason === 'aborted') throw new Error('Ollama start cancelled.');
      log.warn(
        `[OllamaAdapter] "${label}" spawned but ${baseUrl} still down — trying next candidate`,
      );
    }
  }

  if (signal?.aborted) throw new Error('Ollama start cancelled.');
  const result = await waitForHealthy({ baseUrl, timeoutMs: 10_000 }, undefined, signal);
  if (!result.ok) {
    // An abort DURING this final wait is a cancellation, not a dead daemon: the
    // message below tells the user to start ollama themselves and check their
    // config, which is wrong advice for someone who just pressed Stop.
    if (result.reason === 'aborted') throw new Error('Ollama start cancelled.');
    const attempted = anySpawned
      ? `Forge launched the ollama daemon but it did not become reachable: ${result.message}. `
      : autoStartWanted
        ? `${result.message}. Forge could not find an ollama executable to auto-start ` +
          `(set ollama.executable in config.yaml), so start it with "ollama serve" yourself. `
        : `${result.message}. Start it with "ollama serve". `;
    throw new Error(
      `Ollama daemon not reachable at ${baseUrl}: ${attempted}` +
        `The tray app alone does not always run the server. Also check the model's endpoint in config.yaml.`,
    );
  }
}

export async function releaseOllamaModel(endpoint: string, model: string): Promise<void> {
  const response = await fetch(`${nativeApiBase(endpoint)}/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      keep_alive: 0,
    }),
    // A hung daemon must not block stop()/hotSwap()/deactivate forever.
    signal: AbortSignal.timeout(5_000),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`Ollama release failed for "${model}": HTTP ${response.status} ${body}`.trim());
  }
}
