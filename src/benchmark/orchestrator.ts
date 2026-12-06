import * as fs from 'node:fs';
import * as path from 'node:path';
import { renderSmokeReport, buildSmokeReport } from './report';
import type { BenchmarkArm, BenchmarkRunResult } from './contracts';
import { runOfficialSweEvaluator, evaluatorSucceeded } from './evaluator';
import {
  runCliArm,
  runQwenForge,
  runQwenMinimal,
  type AgentExecution,
  type ArmCallbacks,
} from './arms';
import { createBenchmarkToolHost } from './toolHost';
import { captureCliUsage, qwenUsage, type CapturedUsage } from './usageCapture';
import { commandSucceeded, runProcess } from './process';
import type { PreflightContext } from './preflight';
import {
  checkOrUnloadChatNode,
  ensureForgeQwen,
  startMinimalQwen,
  stopMinimalQwen,
  releaseForgeQwen,
  unloadForgeQwen,
  QwenArmUnavailableError,
  type QwenServerHandle,
} from './qwenServerLifecycle';
import { isJsonObject } from '../util/jsonInput';
import { describeError } from '../util/describeError';
import { getLogger } from '../util/logger';
import { runtimeRecord, type ArmFacts } from './armRuntimeRecord';

function append(file: string, text: string): void {
  fs.appendFileSync(file, text, 'utf8');
}

/**
 * Per-slot context window as llama-server itself reports it, read from /props.
 * `default_generation_settings.n_ctx` is already divided by `--parallel`, so it
 * is the number the agent actually competes against — unlike the configured
 * `num_ctx`, which is the total across slots.
 */
function slotContextFromProps(props: unknown): number | undefined {
  if (!isJsonObject(props)) return undefined;
  const settings = props.default_generation_settings;
  const nested = isJsonObject(settings) ? settings.n_ctx : undefined;
  const value = typeof nested === 'number' ? nested : props.n_ctx;
  return typeof value === 'number' && value > 0 ? value : undefined;
}

/**
 * The workspace this run bootstrapped for `arm`. Only the arms selected for
 * the run get a directory, so a missing entry means an arm was asked to run
 * without one — reported as such rather than passed on as `undefined`.
 */
function armWorkspace(context: PreflightContext, arm: BenchmarkArm): string {
  const workspace = context.workspaces[arm];
  if (!workspace) throw new Error(`forge-bench: no workspace was prepared for the ${arm} arm.`);
  return workspace;
}

/**
 * Record an arm that never ran. Without this the run directory is silent about
 * why an arm is absent — the reason only ever reached the driver's console — so
 * a reader scoring the results afterwards cannot tell an environment abort from
 * a model failure.
 */
function recordSkippedArm(
  context: PreflightContext,
  arm: BenchmarkArm,
  reason: string,
): BenchmarkRunResult {
  const at = new Date().toISOString();
  const armDir = path.join(context.runDir, arm);
  fs.mkdirSync(armDir, { recursive: true });
  const runtimeFile = path.join(armDir, 'runtime.json');
  fs.writeFileSync(
    runtimeFile,
    JSON.stringify(
      {
        version: 1,
        arm,
        status: 'SKIPPED',
        skipped: { reason: 'harness_unavailable', detail: reason },
        started_at: at,
        completed_at: at,
        task: { instance_id: context.task.instance_id },
      },
      null,
      2,
    ),
    'utf8',
  );
  process.stdout.write(`forge-bench: ${arm} SKIPPED — ${reason}\n`);
  return {
    arm,
    status: 'SKIPPED',
    started_at: at,
    completed_at: at,
    workspace: armWorkspace(context, arm),
    runtime_file: runtimeFile,
    error: reason,
  };
}

async function collectPatch(workspace: string, file: string): Promise<string> {
  const staged = await runProcess('git', ['add', '--all'], { cwd: workspace, timeoutMs: 120_000 });
  if (!commandSucceeded(staged))
    throw new Error(`Could not stage the agent patch: ${staged.stderr || staged.stdout}`.trim());
  const diff = await runProcess(
    'git',
    ['diff', '--binary', 'HEAD', '--', '.', ':(exclude).coordination/**'],
    {
      cwd: workspace,
      timeoutMs: 120_000,
    },
  );
  if (!commandSucceeded(diff))
    throw new Error(`Could not collect the agent patch: ${diff.stderr || diff.stdout}`.trim());
  fs.writeFileSync(file, diff.stdout, 'utf8');
  return diff.stdout;
}

async function runAgent(
  context: PreflightContext,
  arm: BenchmarkArm,
  callbacks: ArmCallbacks,
  signal: AbortSignal,
  server?: QwenServerHandle,
): Promise<AgentExecution> {
  const problem = context.record.problem_statement;
  const endpoint = server?.endpoint ?? context.options.baseUrl;
  const model = server?.facts.model ?? context.model;
  if (arm === 'qwen-minimal')
    return runQwenMinimal(
      endpoint,
      model,
      problem,
      createBenchmarkToolHost(armWorkspace(context, arm)),
      signal,
      callbacks,
      server?.requestModel,
    );
  if (arm === 'qwen-forge')
    return runQwenForge(
      endpoint,
      model,
      problem,
      createBenchmarkToolHost(armWorkspace(context, arm)),
      signal,
      callbacks,
      server?.requestModel,
    );
  const cliName = arm === 'claude-code' ? 'claude' : 'codex';
  const executable = context.cliExecutables[cliName];
  if (!executable) throw new Error(`No preflight executable was recorded for ${cliName}.`);
  return runCliArm(
    cliName,
    executable,
    problem,
    armWorkspace(context, arm),
    context.task.timeout_minutes * 60_000,
    signal,
    callbacks,
  );
}

/** The files one arm's run writes under its arm directory. */
interface ArmArtifacts {
  armDir: string;
  events: string;
  stdout: string;
  stderr: string;
  patchFile: string;
  usageFile: string;
  runtimeFile: string;
}

function armArtifacts(context: PreflightContext, arm: BenchmarkArm): ArmArtifacts {
  const armDir = path.join(context.runDir, arm);
  return {
    armDir,
    events: path.join(armDir, 'agent-events.jsonl'),
    stdout: path.join(armDir, 'stdout.log'),
    stderr: path.join(armDir, 'stderr.log'),
    patchFile: path.join(armDir, 'patch.diff'),
    usageFile: path.join(armDir, 'usage.json'),
    runtimeFile: path.join(armDir, 'runtime.json'),
  };
}

async function runArm(
  context: PreflightContext,
  arm: BenchmarkArm,
  server?: QwenServerHandle,
): Promise<BenchmarkRunResult> {
  const artifacts = armArtifacts(context, arm);
  const started = new Date();
  let execution: AgentExecution = { status: 'failed', finalText: '' };
  let patch = '';
  const log = (kind: string, text: string): void =>
    append(artifacts.events, `${JSON.stringify({ at: new Date().toISOString(), kind, text })}\n`);
  // Context pressure, recorded per round. The benchmark's Qwen arms call
  // `runToolCallingLoop` directly and therefore never auto-compact — there is
  // no compaction event to log. What they do instead is run out of room, and
  // that was invisible in the artifacts: a task killed by its context ceiling
  // looked identical to one the model simply failed. `prompt_tokens` against
  // the slot window is what distinguishes them after the fact.
  const slotContext = slotContextFromProps(server?.facts.props);
  let peakPromptTokens = 0;
  const callbacks: ArmCallbacks = {
    event: (kind, text) => log(kind, text),
    stdout: (text) => append(artifacts.stdout, text),
    stderr: (text) => append(artifacts.stderr, text),
    usage: (value) => {
      if (value.prompt_tokens > peakPromptTokens) peakPromptTokens = value.prompt_tokens;
      log('status', contextLine(value.prompt_tokens, slotContext));
    },
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), context.task.timeout_minutes * 60_000);
  try {
    log('status', `Starting ${arm} at ${context.record.base_commit}`);
    execution = await runAgent(context, arm, callbacks, controller.signal, server);
    if (execution.finalText) append(artifacts.stdout, `\n\nFINAL:\n${execution.finalText}\n`);
  } catch (error) {
    execution = {
      status: controller.signal.aborted ? 'timed_out' : 'failed',
      finalText: '',
      error: error instanceof Error ? error.message : String(error),
    };
    log('error', execution.error ?? 'agent failed');
  } finally {
    clearTimeout(timer);
  }
  try {
    patch = await collectPatch(armWorkspace(context, arm), artifacts.patchFile);
  } catch (error) {
    execution = {
      ...execution,
      status: 'failed',
      error: error instanceof Error ? error.message : String(error),
    };
    fs.writeFileSync(artifacts.patchFile, patch, 'utf8');
  }
  const evaluatorDir = path.join(artifacts.armDir, 'evaluator');
  const evaluator = await evaluateArm(context, patch, evaluatorDir, log);
  const usage = armUsage(arm, execution, started);
  const completed = new Date();
  const status = armStatus(execution, evaluator);
  const facts: ArmFacts = {
    context,
    arm,
    ...(server ? { server } : {}),
    execution,
    status,
    started,
    completed,
    slotContext,
    peakPromptTokens,
  };
  fs.writeFileSync(
    artifacts.runtimeFile,
    JSON.stringify(await runtimeRecord(facts), null, 2),
    'utf8',
  );
  fs.writeFileSync(
    artifacts.usageFile,
    JSON.stringify({ ...usage, qwen_round_usage: execution.qwenUsage }, null, 2),
    'utf8',
  );
  const output: BenchmarkRunResult = {
    arm,
    status,
    started_at: started.toISOString(),
    completed_at: completed.toISOString(),
    workspace: armWorkspace(context, arm),
    runtime_file: artifacts.runtimeFile,
    patch_file: artifacts.patchFile,
    usage_file: artifacts.usageFile,
    runtime_ms: completed.getTime() - started.getTime(),
  };
  if (evaluator) {
    output.evaluator_file = path.join(evaluatorDir, 'stdout.log');
    output.evaluator = { resolved: evaluator.resolved === true, exit_code: evaluator.exitCode };
  }
  const error =
    execution.error ??
    (evaluator && !evaluatorSucceeded(evaluator)
      ? 'Official evaluator did not produce a resolved result.'
      : undefined);
  if (error) output.error = error;
  return output;
}

/** The official SWE-evaluator run for the collected patch. A missing or failing
 *  evaluator is logged against the arm and reported as `undefined`: the arm's
 *  own run still stands, and the status the report shows comes from the pair. */
async function evaluateArm(
  context: PreflightContext,
  patch: string,
  evaluatorDir: string,
  log: (kind: string, text: string) => void,
): Promise<Awaited<ReturnType<typeof runOfficialSweEvaluator>> | undefined> {
  try {
    return await runOfficialSweEvaluator(
      context.task,
      context.record,
      patch,
      evaluatorDir,
      context.evaluatorExecutable,
    );
  } catch (error) {
    log('error', `Official evaluator failed: ${String(error)}`);
    return undefined;
  }
}

/** The one line that says how full the slot window is. */
function contextLine(promptTokens: number, slotContext: number | undefined): string {
  return slotContext
    ? `context: ${promptTokens}/${slotContext} tokens ` +
        `(${Math.round((promptTokens / slotContext) * 100)}% of slot)`
    : `context: ${promptTokens} prompt tokens (slot window unknown)`;
}

/** The token counts the arm reports: its own loop usage for a Qwen arm, the CLI's
 *  session record for a Claude or Codex arm. */
function armUsage(arm: BenchmarkArm, execution: AgentExecution, started: Date): CapturedUsage {
  return arm.startsWith('qwen')
    ? qwenUsage(execution.qwenUsage?.last)
    : captureCliUsage(
        arm === 'claude-code' ? 'claude' : 'codex',
        execution.sessionId,
        started.getTime(),
      );
}

/** How the run ended, in the word the report uses: a timeout, an arm that never
 *  completed, an evaluator that gave no verdict, or the evaluator's own answer. */
function armStatus(
  execution: AgentExecution,
  evaluator: Awaited<ReturnType<typeof runOfficialSweEvaluator>> | undefined,
): BenchmarkRunResult['status'] {
  if (execution.status === 'timed_out') return 'TIMEOUT';
  if (execution.status !== 'completed') return 'ERROR';
  if (!evaluator || !evaluatorSucceeded(evaluator)) return 'ERROR';
  return evaluator.resolved ? 'PASS' : 'FAIL';
}

/** Hand the GPU on after the qwen-forge arm: unload the server when a minimal
 *  arm still needs it, otherwise drop only our hold so the chat node keeps its
 *  resident model.
 *
 *  The forge arm is already scored at this point. A failed unload means the
 *  *next* arm has no GPU, not that this result is invalid — so the reason is
 *  returned for qwen-minimal to carry below, never by discarding this one. A
 *  dropped hold keeps the chat node's model resident; the run itself is already
 *  scored, so only that leak is reported. */
async function releaseAfterForgeArm(
  forge: QwenServerHandle,
  forgeConfigPath: string,
  needsExclusiveGpu: boolean,
): Promise<string | undefined> {
  if (!needsExclusiveGpu) {
    await releaseForgeQwen(forge, forgeConfigPath).catch((error) => {
      getLogger().warn(
        `forge-bench: releasing the Forge chat node hold failed: ${describeError(error)}`,
      );
    });
    return undefined;
  }
  try {
    await unloadForgeQwen(forge, forgeConfigPath);
  } catch (error) {
    if (!(error instanceof QwenArmUnavailableError)) throw error;
    return error.message;
  }
  return undefined;
}

export async function executeBenchmark(context: PreflightContext): Promise<BenchmarkRunResult[]> {
  if (context.options.dryRun) return [];
  const results: BenchmarkRunResult[] = [];
  let forge: QwenServerHandle | undefined;
  let minimal: QwenServerHandle | undefined;
  let forgeEndpoint: string | undefined;
  let teardownFailure: string | undefined;
  const qwenModel = context.options.model;
  // The only arm that needs the GPU to itself. Everything else runs against
  // Forge's own pooled server and can share it with the sidebar.
  const needsExclusiveGpu = context.options.arms.includes('qwen-minimal');
  try {
    if (context.options.arms.includes('qwen-forge')) {
      process.stdout.write('forge-bench: loading Forge Qwen parameters\n');
      forge = await ensureForgeQwen({
        forgeConfigPath: context.options.forgeConfigPath,
        model: qwenModel,
      });
      forgeEndpoint = forge.endpoint;
      process.stdout.write(`forge-bench: running qwen-forge\n`);
      const forgeResult = await runArm(context, 'qwen-forge', forge);
      results.push(forgeResult);
      process.stdout.write(`forge-bench: qwen-forge ${forgeResult.status}\n`);
      // Unload only when the standalone minimal server needs the GPU. Otherwise
      // eviction costs the chat node its port; without a minimal arm, release
      // our hold and leave the model resident. (see a0309a01)
      teardownFailure = await releaseAfterForgeArm(
        forge,
        context.options.forgeConfigPath,
        needsExclusiveGpu,
      );
      forge = undefined;
    }
    if (context.options.arms.includes('qwen-minimal')) {
      process.stdout.write('forge-bench: checking Forge chat node VRAM state\n');
      const armDir = path.join(context.runDir, 'qwen-minimal');
      fs.mkdirSync(armDir, { recursive: true });
      // A minimal arm that cannot get its server is skipped, not fatal: the
      // qwen-forge result for this task is already scored and must survive.
      try {
        if (teardownFailure) throw new QwenArmUnavailableError(teardownFailure);
        await checkOrUnloadChatNode(
          context.options.forgeConfigPath,
          qwenModel ?? '',
          context.options.unloadChatNode ?? false,
        );
        minimal = await startMinimalQwen(
          {
            forgeConfigPath: context.options.forgeConfigPath,
            model: qwenModel,
            onStdout: (text) => append(path.join(armDir, 'server.stdout.log'), text),
            onStderr: (text) => append(path.join(armDir, 'server.stderr.log'), text),
          },
          forgeEndpoint ?? context.options.baseUrl,
        );
      } catch (error) {
        if (!(error instanceof QwenArmUnavailableError)) throw error;
        results.push(recordSkippedArm(context, 'qwen-minimal', error.message));
      }
      if (minimal) {
        process.stdout.write('forge-bench: running qwen-minimal\n');
        const minimalResult = await runArm(context, 'qwen-minimal', minimal);
        results.push(minimalResult);
        process.stdout.write(`forge-bench: qwen-minimal ${minimalResult.status}\n`);
      }
    }
  } finally {
    if (minimal) await stopMinimalQwen(minimal);
    if (forge) {
      const teardown = needsExclusiveGpu ? unloadForgeQwen : releaseForgeQwen;
      await teardown(forge, context.options.forgeConfigPath).catch((error) => {
        // The run is finished; a failed teardown leaves a model resident, which
        // the next run's preflight will report, so it is logged and not fatal.
        getLogger().warn(
          `forge-bench: final ${needsExclusiveGpu ? 'unload' : 'release'} of the Forge model failed: ${describeError(error)}`,
        );
      });
    }
  }
  const nonQwenArms = context.options.arms.filter(
    (arm) => arm !== 'qwen-forge' && arm !== 'qwen-minimal',
  );
  for (const arm of nonQwenArms) {
    process.stdout.write(`forge-bench: running ${arm}\n`);
    const armResult = await runArm(context, arm);
    results.push(armResult);
    process.stdout.write(`forge-bench: ${arm} ${armResult.status}\n`);
  }
  return results;
}

export function writeReports(
  context: PreflightContext,
  results: readonly BenchmarkRunResult[],
): void {
  const report = buildSmokeReport({ runId: context.runId, task: context.task, results });
  fs.writeFileSync(
    path.join(context.runDir, 'report.json'),
    JSON.stringify(report, null, 2),
    'utf8',
  );
  fs.writeFileSync(
    path.join(context.runDir, 'report.md'),
    renderSmokeReport(results, context.task),
    'utf8',
  );
}
