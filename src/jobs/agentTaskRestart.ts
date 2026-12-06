import * as fs from 'fs';
import * as YAML from 'yaml';
import type { HostModels } from '../sidebar/hostFacadeRoles';
import type { IBackendPool } from '../backend/poolTypes';
import type { AgentTaskOutcome } from './agentTaskReport';
import { sleepWithAbort } from './agentTaskCap';
import { describeError } from '../util/describeError';
import { getLogger } from '../util/logger';
import { errorCode } from '../util/errorCode';

/** After the turn ends, restart only when requested and the result is successful.
 * Restore the prior config and retry once on failure; report a failed restore for manual repair.
 * With no model loaded, defer the binary change until the next load.
 */

/** The wall-clock cap on a single restart. A cap hit counts as a failed restart. */
export const RESTART_CAP_MS = 5 * 60_000;
/**
 * How long a restart that hit the cap gets to settle before the rollback
 * restart. The timed-out call keeps running; a rollback restart racing it
 * could finish first and leave the backend on the new binary with config
 * rolled back.
 */
const RESTART_SETTLE_MS = 60_000;

interface RestartResult {
  ok: boolean;
  error?: string | undefined;
  /** Set when the cap fired: the restart call that is still running. */
  running?: Promise<void>;
}

export interface RestartAfterTurnDeps {
  host: HostModels;
  pool: IBackendPool;
  /** The live config.yaml path (the rollback target). */
  configPath: string | undefined;
  /** The pre-turn config.yaml snapshot (the rollback source). */
  backupPath: string | undefined;
  /** Injectable abortable timer for the 5-minute restart cap. Defaults to setTimeout. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/**
 * Run step 7 and return the (possibly updated) outcome. Only restarts on
 * `RESTART: yes` AND `RESULT: ok`; a failed restart rolls back and maps the
 * outcome to `failed`. Never throws: every failure path returns a failed
 * outcome so the runner's report reflects it.
 */
export async function restartAfterTurn(
  deps: RestartAfterTurnDeps,
  jobModel: string,
  outcome: AgentTaskOutcome,
): Promise<AgentTaskOutcome> {
  // Step 7 fires only on RESTART: yes AND RESULT: ok.
  if (!outcome.restart || outcome.kind !== 'ok') return outcome;

  // No model is loaded, so there is no backend to restart. The config write is
  // done; the next model load uses the new binary.
  if (deps.pool.loadedModelNames().length === 0) {
    return {
      ...outcome,
      sentence: `${outcome.sentence} (no model loaded; new binary takes effect on next load)`,
    };
  }

  // Acceptance #6: the failure report names BOTH binaries. The new one is in
  // the live config (what the agent pointed it at), the old in the snapshot.
  const binaries: RestartBinaries = {
    old: readBinaryFrom(deps.backupPath) ?? 'the previous',
    newBin: readBinaryFrom(deps.configPath) ?? 'the new',
    // Both paths are needed for a restore; without either nothing is put back.
    hadBackup: deps.backupPath !== undefined && deps.configPath !== undefined,
  };
  let result: RestartResult;
  try {
    result = await restartWithCap(deps.host, jobModel, deps.sleep);
  } catch (err) {
    result = { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (result.ok) return outcome;

  if (result.running && !(await settlesWithin(result.running, RESTART_SETTLE_MS, deps.sleep))) {
    return stillRunningOutcome(deps, outcome, binaries, result.error);
  }
  return rollbackOutcome(deps, jobModel, outcome, binaries, result.error);
}

/** The two binaries a restart failure has to name (acceptance #6), and whether a
 *  restore is possible at all. */
interface RestartBinaries {
  /** The binary the pre-turn snapshot points at. */
  old: string;
  /** The binary the live config now points at. */
  newBin: string;
  /** Both paths are needed for a restore; without either nothing is put back. */
  hadBackup: boolean;
}

/** The backend is still coming up on the new binary, so a second restart would race
 *  it: put the old config back for the next load and say what state the backend may
 *  be in. */
async function stillRunningOutcome(
  deps: RestartAfterTurnDeps,
  outcome: AgentTaskOutcome,
  binaries: RestartBinaries,
  error: string | undefined,
): Promise<AgentTaskOutcome> {
  let restored = binaries.hadBackup
    ? `config.yaml was rolled back to ${binaries.old} for the next load`
    : '';
  try {
    await restoreConfig(deps.backupPath, deps.configPath);
  } catch (err) {
    restored = `restoring config.yaml also failed (${err instanceof Error ? err.message : String(err)})`;
  }
  return {
    kind: 'failed',
    sentence:
      `new binary ${binaries.newBin} did not load (${error ?? 'unknown error'}) and its restart ` +
      `is still running; ${restored || 'there is no snapshot to roll back to'} — check ` +
      'the backend and llama_server.binary',
    restart: false,
    finalText: outcome.finalText,
  };
}

/** Failed restart: restore config.yaml's bytes from the snapshot, then restart once
 *  more. The restore restart is the post-check for the restored binary. */
async function rollbackOutcome(
  deps: RestartAfterTurnDeps,
  jobModel: string,
  outcome: AgentTaskOutcome,
  binaries: RestartBinaries,
  error: string | undefined,
): Promise<AgentTaskOutcome> {
  let restoreOk = false;
  let restoreError = error ?? 'unknown error';
  try {
    await restoreConfig(deps.backupPath, deps.configPath);
    const restoreResult = await restartWithCap(deps.host, jobModel, deps.sleep);
    restoreOk = restoreResult.ok;
    restoreError = restoreResult.error ?? 'unknown error';
  } catch (err) {
    restoreError = err instanceof Error ? err.message : String(err);
  }
  if (restoreOk) {
    // With a snapshot the restore put the old binary back, so the new binary did
    // not take effect. Without one, nothing was restored and the retry simply
    // loaded the new binary on the second try — the honest end state is ok.
    if (binaries.hadBackup) {
      return {
        kind: 'failed',
        sentence: `new binary ${binaries.newBin} did not load, rolled back to ${binaries.old}`,
        restart: false,
        finalText: outcome.finalText,
      };
    }
    return {
      kind: 'ok',
      sentence:
        `${outcome.sentence} (new binary ${binaries.newBin} did not load on the first try ` +
        `but loaded on retry; no snapshot to roll back to)`,
      restart: false,
      finalText: outcome.finalText,
    };
  }
  // The rollback also failed to start: say so, and that the binary needs a
  // manual fix. Never swallow it.
  const rollback = binaries.hadBackup
    ? `the rollback to ${binaries.old}`
    : 'the rollback (no snapshot to roll back to)';
  return {
    kind: 'failed',
    sentence:
      `new binary ${binaries.newBin} did not load and ${rollback} also failed to start ` +
      `(${restoreError}) — fix llama_server.binary manually`,
    restart: false,
    finalText: outcome.finalText,
  };
}

const CAP_ERROR = `restart timed out after ${RESTART_CAP_MS / 60000} minutes`;

/**
 * Restart the model, racing it against the 5-minute cap. Resolves as soon as
 * either settles; a cap hit is a failed restart. The cap timer is aborted on a
 * normal finish so it never outlives the call.
 */
async function restartWithCap(
  host: HostModels,
  model: string,
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>,
): Promise<RestartResult> {
  const timer = sleep ?? sleepWithAbort;
  const controller = new AbortController();
  const cap = timer(RESTART_CAP_MS, controller.signal).then(
    () => ({ ok: false as const, error: CAP_ERROR }),
    () => {
      throw new Error('restart cap aborted');
    },
  );
  cap.catch(() => {}); // prevent unhandled rejection when the restart finishes first
  const running = host.restartModel(model);
  const restart = running.then(
    () => ({ ok: true as const, error: undefined as string | undefined }),
    (err: unknown) => ({
      ok: false as const,
      error: err instanceof Error ? err.message : String(err),
    }),
  );
  const outcome = await Promise.race([restart, cap]);
  controller.abort(); // cancel the cap on a normal finish (no-op if it already fired)
  if (outcome.ok || outcome.error !== CAP_ERROR) return outcome;
  return { ...outcome, running: restart.then(() => undefined) };
}

/** True when `running` settles within `ms`; the timer is cancelled either way. */
async function settlesWithin(
  running: Promise<void>,
  ms: number,
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>,
): Promise<boolean> {
  const controller = new AbortController();
  const expired = (sleep ?? sleepWithAbort)(ms, controller.signal).then(
    () => false,
    () => false,
  );
  const settled = await Promise.race([running.then(() => true), expired]);
  controller.abort();
  return settled;
}

/** Restore config.yaml's bytes from the pre-turn snapshot. A no-op with no backup. */
async function restoreConfig(
  backupPath: string | undefined,
  configPath: string | undefined,
): Promise<void> {
  if (!backupPath || !configPath) return;
  const bytes = await fs.promises.readFile(backupPath);
  await fs.promises.writeFile(configPath, bytes);
}

/** The `llama_server.binary` value in the pre-turn snapshot (the old binary). */
function readBinaryFrom(backupPath: string | undefined): string | undefined {
  if (!backupPath) return undefined;
  try {
    const doc = YAML.parse(fs.readFileSync(backupPath, 'utf8'));
    return doc?.llama_server?.binary;
  } catch (error) {
    // A snapshot that is gone or unreadable names no old binary, so the caller
    // falls back to its generic wording exactly as it does today.
    if (errorCode(error) !== 'ENOENT') {
      getLogger().warn(
        `[AgentTask] could not read llama_server.binary from ${backupPath}: ${describeError(error)}`,
      );
    }
    return undefined;
  }
}
