import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import type { BenchmarkArm, BenchmarkRunResult } from './contracts';
import type { AgentExecution } from './arms';
import { BENCHMARK_TOOL_NAMES } from './toolHost';
import { runProcess } from './process';
import type { PreflightContext } from './preflight';
import type { QwenServerHandle } from './qwenServerLifecycle';
import { parseJsonValue } from '../util/jsonInput';
import { describeError } from '../util/describeError';
import { getLogger } from '../util/logger';

/** Everything the runtime record is written from: the arm, what it did, and when
 *  it started and finished. */
export interface ArmFacts {
  context: PreflightContext;
  arm: BenchmarkArm;
  server?: QwenServerHandle | undefined;
  execution: AgentExecution;
  status: BenchmarkRunResult['status'];
  started: Date;
  completed: Date;
  slotContext: number | undefined;
  peakPromptTokens: number;
}

/**
 * Forge's own version, from the package.json the benchmark runs against. A
 * missing or unreadable file is a run-provenance defect, so it says so rather
 * than recording `undefined` next to a real commit.
 */
function readForgePackageVersion(file: string): string {
  const checked = z
    .object({ version: z.string() })
    .safeParse(parseJsonValue(fs.readFileSync(file, 'utf8')));
  if (!checked.success)
    throw new Error(`Cannot read Forge's version from ${file}: ${checked.error.message}`);
  return checked.data.version;
}

/** The commit the benchmark ran from, or nothing when git cannot answer. */
async function readForgeCommit(): Promise<string | undefined> {
  return runProcess('git', ['rev-parse', 'HEAD'], { cwd: process.cwd(), timeoutMs: 30_000 })
    .then((r) => r.stdout.trim())
    .catch((error) => {
      getLogger().warn(`forge-bench: reading the run's git commit failed: ${describeError(error)}`);
      return undefined;
    });
}

/** Everything the report needs about the machine, the task and the model, as the
 *  arm left it. Written verbatim to `runtime.json`. */
export async function runtimeRecord(facts: ArmFacts): Promise<Record<string, unknown>> {
  return {
    version: 1,
    arm: facts.arm,
    status: facts.status,
    started_at: facts.started.toISOString(),
    completed_at: facts.completed.toISOString(),
    runtime_ms: facts.completed.getTime() - facts.started.getTime(),
    forge_commit: await readForgeCommit(),
    forge_version: readForgePackageVersion(path.resolve(process.cwd(), 'package.json')),
    os: { platform: process.platform, release: process.release, arch: process.arch },
    task: {
      instance_id: facts.context.task.instance_id,
      base_commit: facts.context.record.base_commit,
      timeout_minutes: facts.context.task.timeout_minutes,
    },
    model: modelRecord(facts),
    cli: cliRecord(facts),
    agent: { status: facts.execution.status, error: facts.execution.error },
    context: contextRecord(facts),
  };
}

/** What the Qwen arms were served with: endpoint, sampling, thinking, the system
 *  prompt they actually got, and the server's own report. Absent for a CLI arm. */
function modelRecord(facts: ArmFacts): Record<string, unknown> | undefined {
  const server = facts.server;
  if (!facts.arm.startsWith('qwen')) return undefined;
  return {
    endpoint: server?.endpoint ?? facts.context.options.baseUrl,
    id: server?.facts.model ?? facts.context.model,
    sampling: server?.requestModel?.sampling,
    thinking: thinkingRecord(server?.requestModel),
    system_prompt: systemPromptRecord(facts.arm, server?.requestModel),
    tool_allowlist: BENCHMARK_TOOL_NAMES,
    models: server?.facts.models ?? facts.context.llamaModels,
    props: server?.facts.props ?? facts.context.llamaProps,
    server_phase: server?.phase,
  };
}

/** Whether the arm was served a thinking model, and at what effort. */
function thinkingRecord(
  requestModel: QwenServerHandle['requestModel'] | undefined,
): Record<string, unknown> {
  return {
    enabled: requestModel?.think !== false,
    reasoning_effort: requestModel?.reasoning_effort ?? 'low',
  };
}

/** How the arm was told who it is: Forge's template plus the configured system
 *  prompt for qwen-forge, the chat template's default for the others. */
function systemPromptRecord(
  arm: BenchmarkArm,
  requestModel: QwenServerHandle['requestModel'] | undefined,
): Record<string, unknown> {
  if (arm !== 'qwen-forge')
    return { source: 'Qwen chat-template default; no explicit system message' };
  return {
    source: 'Forge template plus resolved config system_prompt',
    configured: requestModel?.system_prompt,
    mode: requestModel?.system_prompt_mode ?? 'append',
  };
}

/** The CLI arm's session id, its own status line, and the preflight that admitted
 *  it. Absent for a Qwen arm. */
function cliRecord(facts: ArmFacts): Record<string, unknown> | undefined {
  const arm = facts.arm;
  if (arm !== 'claude-code' && arm !== 'codex') return undefined;
  return {
    session_id: facts.execution.sessionId,
    status: facts.execution.cliStatus,
    preflight: facts.context.checks[arm === 'claude-code' ? 'claude' : 'codex'],
  };
}

/** How close the Qwen arms came to the slot window, and the fact that they cannot
 *  compact. Absent for a CLI arm. */
function contextRecord(facts: ArmFacts): Record<string, unknown> | undefined {
  if (!facts.arm.startsWith('qwen')) return undefined;
  return {
    slot_window: facts.slotContext,
    peak_prompt_tokens: facts.peakPromptTokens,
    peak_fraction:
      facts.slotContext && facts.peakPromptTokens
        ? facts.peakPromptTokens / facts.slotContext
        : undefined,
    compaction: 'none — the benchmark arms run the raw tool loop, which does not compact',
  };
}
