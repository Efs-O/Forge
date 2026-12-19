import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/vscode/editorContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/vscode/editorContext')>();
  return {
    ...actual,
    activeSelectionBlock: () => ({
      filePath: 'src/app.ts',
      language: 'ts',
      text: 'const x = 1;',
      truncated: false,
    }),
    activeFileBlock: () => undefined,
  };
});

vi.mock('../../src/vscode/scratchDocuments', () => ({
  openMarkdownScratch: vi.fn(async () => {}),
}));

import { draftScratch } from '../../src/vscode/commandHelpers';
import type { NativeCommandDeps } from '../../src/vscode/commandDeps';
import { testConfig } from '../support/configFixture';

describe('draftScratch status bar model', () => {
  it('uses the focused conversation model instead of global config.active_model', async () => {
    const statusCalls: Array<{ kind: 'generating' | 'ready'; model: string | null | undefined }> =
      [];
    const config = testConfig({
      active_model: 'default-model',
      models: [
        { name: 'default-model', provider: 'llama.cpp', gguf_path: '/default.gguf' },
        { name: 'pinned-model', provider: 'openrouter' },
      ],
    });
    const deps = {
      backend: { isAnyReady: () => true },
      sidebar: {
        activeConversation: () => ({ id: 'tab-1', active_model: 'pinned-model' }),
        runPromptToMarkdown: vi.fn(async () => 'Summary'),
      },
      statusBar: {
        setGenerating: (model?: string | null) => statusCalls.push({ kind: 'generating', model }),
        setReady: (model?: string | null) => statusCalls.push({ kind: 'ready', model }),
        setError: vi.fn(),
      },
      getConfig: () => config,
    } as unknown as NativeCommandDeps;

    await draftScratch(deps, 'Summarize');

    expect(statusCalls).toEqual([
      { kind: 'generating', model: 'pinned-model' },
      { kind: 'ready', model: 'pinned-model' },
    ]);
  });

  it('falls back to config.active_model when the focused conversation has no override', async () => {
    const statusCalls: Array<{ kind: 'generating' | 'ready'; model: string | null | undefined }> =
      [];
    const config = testConfig({
      active_model: 'default-model',
      models: [{ name: 'default-model', provider: 'llama.cpp', gguf_path: '/default.gguf' }],
    });
    const deps = {
      backend: { isAnyReady: () => true },
      sidebar: {
        activeConversation: () => ({ id: 'tab-1' }),
        runPromptToMarkdown: vi.fn(async () => 'Summary'),
      },
      statusBar: {
        setGenerating: (model?: string | null) => statusCalls.push({ kind: 'generating', model }),
        setReady: (model?: string | null) => statusCalls.push({ kind: 'ready', model }),
        setError: vi.fn(),
      },
      getConfig: () => config,
    } as unknown as NativeCommandDeps;

    await draftScratch(deps, 'Summarize');

    expect(statusCalls).toEqual([
      { kind: 'generating', model: 'default-model' },
      { kind: 'ready', model: 'default-model' },
    ]);
  });
});
