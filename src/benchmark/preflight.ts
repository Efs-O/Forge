import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import { parse as parseYaml } from 'yaml';
import { isJsonObject, readResponseJson } from '../util/jsonInput';
import type { BenchmarkArm, BenchmarkTask } from './contracts';
import { commandSucceeded, runProcess, type ProcessResult } from './process';
import {
  bootstrapWorkspace,
  fetchSweTask,
  publicTaskRecord,
  type SweTaskRecord,
  readManifest,
} from './task';
import { inferCliAgentName } from '../cliAgents/types';
import { resolveCliExecutable } from '../cliAgents/resolveCliExecutable';
import { BENCHMARK_TOOL_NAMES } from './toolHost';

export interface BenchmarkOptions {
  dryRun: boolean;
  taskPath: string;
  outputRoot: string;
  arms: BenchmarkArm[];
  baseUrl: string;
  model?: string;
  evaluatorExecutable: string;
  forgeConfigPath: string;
  /**
   * When the qwen-minimal arm would otherwise collide with the live Forge chat
   * node (same Qwen model still resident in VRAM), pass this to have the
   * benchmark call the control server's /unload first. Without it the benchmark
   * fails loudly with the exact unload command instead of silently contending
   * for the GPU. Only meaningful when the chat node is idle (holds === 0).
   */
  unloadChatNode?: boolean;
}

export interface PreflightContext {
  options: BenchmarkOptions;
  task: BenchmarkTask;
  record: SweTaskRecord;
  runId: string;
  runDir: string;
  model: string;
  llamaModels: unknown;
  llamaProps: unknown;
  cliExecutables: Partial<Record<'claude' | 'codex', string>>;
  evaluatorExecutable: string;
  workspaces: Partial<Record<BenchmarkArm, string>>;
  checks: Record<string, unknown>;
}

/** The `models[]` entries this probe reads out of Forge's YAML config file. */
const cliConfigSchema = z.object({
  models: z
    .array(z.object({ provider: z.string().optional(), cli: z.string().optional() }))
    .optional(),
});

function cliFromConfig(configPath: string, wanted: 'claude' | 'codex'): string | undefined {
  if (!fs.existsSync(configPath)) return undefined;
  try {
    const checked = cliConfigSchema.safeParse(parseYaml(fs.readFileSync(configPath, 'utf8')));
    if (!checked.success) return undefined;
    const found = checked.data.models?.find(
      (model) =>
        model.provider === 'cli' &&
        typeof model.cli === 'string' &&
        inferCliAgentName(model.cli) === wanted,
    );
    return found?.cli;
  } catch {
    return undefined;
  }
}

async function probeJson(
  url: string,
): Promise<{ ok: boolean; status: number; body: unknown; error?: string }> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
    // A server answering with a non-JSON body still has a status to report, so
    // the body stays undefined rather than failing the probe.
    const body = await readResponseJson(response).catch(() => undefined);
    return {
      ok: response.ok,
      status: response.status,
      body,
      ...(response.ok ? {} : { error: `HTTP ${response.status}` }),
    };
  } catch (error) {
    return { ok: false, status: 0, body: undefined, error: String(error) };
  }
}

function modelId(models: unknown, requested: string | undefined, manifestModel?: string): string {
  const data = isJsonObject(models) ? models.data : undefined;
  const entries: unknown[] = Array.isArray(data) ? data : [];
  const available = entries
    .map((entry) => (isJsonObject(entry) ? entry.id : undefined))
    .filter((id): id is string => typeof id === 'string');
  const chosen = requested ?? manifestModel ?? (available.length === 1 ? available[0] : undefined);
  if (!chosen)
    throw new Error(
      `Multiple or no llama-server models are available; pass --model (available: ${available.join(', ') || 'none'}).`,
    );
  if (available.length > 0 && !available.includes(chosen))
    throw new Error(
      `Model ${chosen} is not served by llama-server (available: ${available.join(', ')}).`,
    );
  return chosen;
}

export interface QwenEndpointFacts {
  baseUrl: string;
  model: string;
  models: unknown;
  props: unknown;
  modelsCheck: { ok: boolean; status: number; body: unknown; error?: string };
  propsCheck: { ok: boolean; status: number; body: unknown; error?: string };
}

export function normalizeLlamaBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/gu, '');
  return trimmed.replace(/\/v1$/iu, '');
}

export async function inspectQwenEndpoint(
  baseUrl: string,
  requestedModel?: string,
): Promise<QwenEndpointFacts> {
  const root = normalizeLlamaBaseUrl(baseUrl);
  const models = await probeJson(`${root}/v1/models`);
  const props = await probeJson(`${root}/props`);
  if (!models.ok || !props.ok) throw new Error(`llama-server preflight failed at ${baseUrl}.`);
  return {
    baseUrl: root,
    model: modelId(models.body, requestedModel),
    models: models.body,
    props: props.body,
    modelsCheck: models,
    propsCheck: props,
  };
}

/** The one field of Forge's YAML config this probe needs. */
const controlServerConfigSchema = z.object({
  control_server: z.object({ port: z.number().optional() }).optional(),
});

async function inspectQwenControlServer(configPath: string): Promise<{
  health: Awaited<ReturnType<typeof probeJson>>;
  models: Awaited<ReturnType<typeof probeJson>>;
}> {
  if (!fs.existsSync(configPath))
    throw new Error(`Forge config not found for Qwen lifecycle control: ${configPath}`);
  const checked = controlServerConfigSchema.safeParse(
    parseYaml(fs.readFileSync(configPath, 'utf8')),
  );
  const port = checked.success ? checked.data.control_server?.port : undefined;
  if (!port) throw new Error('Forge control_server.port is required for Qwen lifecycle control.');
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    health: await probeJson(`${baseUrl}/healthz`),
    models: await probeJson(`${baseUrl}/models`),
  };
}

async function executableCheck(
  executable: string,
  cli: 'claude' | 'codex',
): Promise<{ ok: boolean; executable: string; version: string; auth: string; error?: string }> {
  const version = await runCliCommand(executable, ['--version']);
  const authArgs = cli === 'claude' ? ['auth', 'status'] : ['login', 'status'];
  const auth = await runCliCommand(executable, authArgs);
  return {
    ok: commandSucceeded(version) && commandSucceeded(auth),
    executable,
    version: version.stdout.trim() || version.stderr.trim(),
    auth: auth.stdout.trim() || auth.stderr.trim(),
    ...(commandSucceeded(version) && commandSucceeded(auth)
      ? {}
      : {
          error:
            `${version.stderr || auth.stderr || 'CLI is not installed or authenticated.'}`.trim(),
        }),
  };
}

function quoteCmd(value: string): string {
  return `"${value.replace(/"/gu, '\\"')}"`;
}

function runCliCommand(executable: string, args: readonly string[]): Promise<ProcessResult> {
  if (process.platform !== 'win32' || !/\.(cmd|bat)$/iu.test(executable))
    return runProcess(executable, args, { timeoutMs: 30_000 });
  return runProcess(
    'cmd.exe',
    ['/d', '/s', '/c', [quoteCmd(executable), ...args.map(quoteCmd)].join(' ')],
    { timeoutMs: 30_000 },
  );
}

export async function preparePreflight(options: BenchmarkOptions): Promise<PreflightContext> {
  const task = readManifest(options.taskPath);
  const record = await fetchSweTask(task);
  const runId = `smoke-${new Date().toISOString().replace(/[:.]/gu, '-')}`;
  const runDir = path.resolve(options.outputRoot, runId);
  fs.mkdirSync(runDir, { recursive: true });
  const checks: Record<string, unknown> = {};
  await checkToolVersions(checks);
  const evaluatorExecutable = await checkEvaluator(options, checks);
  let llamaModels: unknown;
  let llamaProps: unknown;
  let model = options.model ?? task.model ?? '';
  let effectiveBaseUrl = options.baseUrl;
  if (options.arms.some((arm) => arm.startsWith('qwen'))) {
    const served = await checkQwenEndpoint(options, model, checks);
    llamaModels = served.llamaModels;
    llamaProps = served.llamaProps;
    model = served.model;
    effectiveBaseUrl = served.baseUrl;
  }
  const cliExecutables = await checkCliArms(options, checks);
  const workspaces = await bootstrapArmWorkspaces(options, task, record, runDir, model);
  const preflight = {
    version: 1,
    dry_run: options.dryRun,
    task: publicTaskRecord(record),
    dataset: task.dataset,
    split: task.split,
    revision: task.revision,
    checks,
    arms: options.arms,
    run_id: runId,
    run_dir: runDir,
  };
  fs.writeFileSync(path.join(runDir, 'preflight.json'), JSON.stringify(preflight, null, 2), 'utf8');
  return {
    options:
      effectiveBaseUrl === options.baseUrl ? options : { ...options, baseUrl: effectiveBaseUrl },
    task,
    record,
    runId,
    runDir,
    model,
    llamaModels,
    llamaProps,
    cliExecutables,
    evaluatorExecutable,
    workspaces,
    checks,
  };
}

/** Git and Docker: the two programs every run needs before it bootstraps a
 *  workspace or starts a container. Both are recorded whether or not they
 *  answer, because the run directory is what a reader scores afterwards. */
async function checkToolVersions(checks: Record<string, unknown>): Promise<void> {
  const git = await runProcess('git', ['--version'], { timeoutMs: 30_000 });
  checks.git = { ok: commandSucceeded(git), output: git.stdout.trim() || git.stderr.trim() };
  const docker = await runProcess('docker', ['--version'], { timeoutMs: 30_000 });
  checks.docker = {
    ok: commandSucceeded(docker),
    output: docker.stdout.trim() || docker.stderr.trim(),
  };
  if (!commandSucceeded(git)) throw new Error('Git is required for isolated SWE workspaces.');
  if (!commandSucceeded(docker))
    throw new Error('Docker is required for the official SWE evaluator.');
}

/** The official SWE-bench evaluator, resolved and probed, and the executable the
 *  runner will call. The current official CLI exposes commands/help but not a
 *  --version option, so its stable top-level help probe is what says whether it
 *  is there at all. */
async function checkEvaluator(
  options: BenchmarkOptions,
  checks: Record<string, unknown>,
): Promise<string> {
  let evaluatorExecutable: string;
  try {
    evaluatorExecutable = await resolveCliExecutable(options.evaluatorExecutable, 'claude');
  } catch {
    throw new Error(
      `Official SWE-bench evaluator was not found at ${options.evaluatorExecutable}; install the official swebench package or pass --evaluator.`,
    );
  }
  const evaluator = await runCliCommand(evaluatorExecutable, ['--help']);
  checks.evaluator = {
    executable: evaluatorExecutable,
    ok: commandSucceeded(evaluator),
    output: evaluator.stdout.trim() || evaluator.stderr.trim(),
  };
  if (!commandSucceeded(evaluator))
    throw new Error(
      `Official SWE-bench evaluator was not found at ${evaluatorExecutable}; install the official swebench package or pass --evaluator.`,
    );
  return evaluatorExecutable;
}

/** What the qwen arms will be served: the endpoint's own answer when llama-server
 *  is already up, or a deferral when only the Forge control server is reachable
 *  and the runner can load the model itself in its own phases. */
async function checkQwenEndpoint(
  options: BenchmarkOptions,
  model: string,
  checks: Record<string, unknown>,
): Promise<{
  llamaModels: unknown;
  llamaProps: unknown;
  model: string;
  baseUrl: string;
}> {
  try {
    const facts = await inspectQwenEndpoint(options.baseUrl, model || undefined);
    checks.llama_models = facts.modelsCheck;
    checks.llama_props = facts.propsCheck;
    return {
      llamaModels: facts.models,
      llamaProps: facts.props,
      model: facts.model,
      baseUrl: facts.baseUrl,
    };
  } catch (error) {
    const control = await inspectQwenControlServer(options.forgeConfigPath);
    checks.llama_control = control;
    if (!control.health.ok || !control.models.ok)
      throw new Error(
        `llama-server is unavailable at ${options.baseUrl}, and Forge control server preflight failed: ${String(error)}`,
      );
    checks.llama_server_deferred = { reason: 'runner will load Forge and minimal phases' };
    return { llamaModels: undefined, llamaProps: undefined, model, baseUrl: options.baseUrl };
  }
}

/** The CLI arms' executables, each checked for authentication before the run is
 *  allowed to depend on it. */
async function checkCliArms(
  options: BenchmarkOptions,
  checks: Record<string, unknown>,
): Promise<Partial<Record<'claude' | 'codex', string>>> {
  const cliExecutables: Partial<Record<'claude' | 'codex', string>> = {};
  for (const cli of ['claude', 'codex'] as const) {
    if (!options.arms.includes(cli === 'claude' ? 'claude-code' : 'codex')) continue;
    const configured = cliFromConfig(options.forgeConfigPath, cli) ?? cli;
    const executable = await resolveCliExecutable(configured, cli);
    const check = await executableCheck(executable, cli);
    checks[cli] = check;
    if (!check.ok)
      throw new Error(`${cli} preflight failed: ${check.error ?? 'not authenticated'}`);
    cliExecutables[cli] = executable;
  }
  return cliExecutables;
}

/** One isolated workspace per arm, bootstrapped from the fetched task record. */
async function bootstrapArmWorkspaces(
  options: BenchmarkOptions,
  task: BenchmarkTask,
  record: SweTaskRecord,
  runDir: string,
  model: string,
): Promise<Partial<Record<BenchmarkArm, string>>> {
  const workspaces: Partial<Record<BenchmarkArm, string>> = {};
  for (const arm of options.arms) {
    const armDir = path.join(runDir, arm);
    const workspace = path.join(armDir, 'workspace');
    fs.mkdirSync(armDir, { recursive: true });
    const prepared = await bootstrapWorkspace(record, workspace);
    workspaces[arm] = workspace;
    fs.writeFileSync(
      path.join(armDir, 'manifest.json'),
      JSON.stringify(
        armManifest({
          arm,
          task,
          record,
          baseUrl: options.baseUrl,
          model,
          head: prepared.head,
        }),
        null,
        2,
      ),
      'utf8',
    );
  }
  return workspaces;
}

/** What this arm was given: the task it solves, the endpoint and model it was
 *  pointed at, and the commit its workspace was prepared on. */
function armManifest(input: {
  arm: BenchmarkArm;
  task: BenchmarkTask;
  record: SweTaskRecord;
  baseUrl: string;
  model: string;
  head: string;
}): Record<string, unknown> {
  return {
    version: 1,
    arm: input.arm,
    task: publicTaskRecord(input.record),
    dataset: input.task.dataset,
    split: input.task.split,
    revision: input.task.revision,
    timeout_minutes: input.task.timeout_minutes,
    base_url: input.baseUrl,
    model: input.model || undefined,
    tool_allowlist: BENCHMARK_TOOL_NAMES,
    prepared_head: input.head,
  };
}
