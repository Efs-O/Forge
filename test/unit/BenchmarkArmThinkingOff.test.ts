import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runQwenMinimal, type ArmCallbacks } from '../../src/benchmark/arms';
import { createBenchmarkToolHost } from '../../src/benchmark/toolHost';
import type { ModelConfig } from '../../src/config/types';

const tempDirs: string[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  for (const directory of tempDirs.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

const silentCallbacks: ArmCallbacks = {
  event: () => undefined,
  stdout: () => undefined,
  stderr: () => undefined,
};

/** Runs one minimal-arm turn against a stub server and returns the request body it sent. */
async function sentBody(requestModel: ModelConfig): Promise<unknown> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-arm-thinking-'));
  tempDirs.push(root);
  const bodies: unknown[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      const reply = { choices: [{ message: { role: 'assistant', content: 'done' } }] };
      return new Response(JSON.stringify(reply), { status: 200 });
    }),
  );
  const result = await runQwenMinimal(
    'http://127.0.0.1:8092',
    'qwen',
    'fix the bug',
    createBenchmarkToolHost(root),
    new AbortController().signal,
    silentCallbacks,
    requestModel,
  );
  expect(result.status).toBe('completed');
  return bodies[0];
}

describe('benchmark minimal arm thinking settings', () => {
  it('sends no reasoning_effort when thinking is off (Strata 400s the pair)', async () => {
    const body = await sentBody({
      name: 'qwen',
      provider: 'openai-compatible',
      think: false,
      reasoning_effort: 'xhigh',
    });
    expect(body).toMatchObject({
      stream: false,
      chat_template_kwargs: { enable_thinking: false },
    });
    expect(JSON.stringify(body)).not.toContain('reasoning_effort');
  });

  it('sends no reasoning_effort when think is unset and the level is none (Strata 400s enable_thinking:true with none)', async () => {
    const body = await sentBody({
      name: 'qwen',
      provider: 'openai-compatible',
      reasoning_effort: 'none',
    });
    expect(body).toMatchObject({
      stream: false,
      chat_template_kwargs: { enable_thinking: false },
    });
    expect(JSON.stringify(body)).not.toContain('reasoning_effort');
  });

  it('keeps the configured reasoning level when thinking is on', async () => {
    const body = await sentBody({
      name: 'qwen',
      provider: 'llama.cpp',
      think: true,
      reasoning_effort: 'high',
    });
    expect(body).toMatchObject({
      chat_template_kwargs: { enable_thinking: true, reasoning_effort: 'high' },
    });
  });
});
