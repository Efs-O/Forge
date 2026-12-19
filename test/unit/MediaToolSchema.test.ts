import { createTestToolRegistry } from '../support/testToolRegistry';
/**
 * Phase 3 acceptance: "`generate_video` / `generate_music` have strict schemas
 * with no blob arg, run in the background, take and always release the lease
 * ..., and unload only overlapping entries through `unloadModel`"
 * (docs/plans/MEDIA_SHIPPED_PLAN.md, Acceptance criteria), and "`media.enabled:
 * false` (default) registers no media tool".
 *
 * The schema half is asserted here: every argument is a named, bounded scalar;
 * nothing accepts a free-form object; and the tools appear only while a config
 * turns media on.
 */
import { describe, expect, it } from 'vitest';
import type * as vscode from 'vscode';
import type { ForgeConfig } from '../../src/config/types';
import type { IndexManager } from '../../src/search/IndexManager';
import { UserQuestionService } from '../../src/sidebar/UserQuestionService';
import { UserNotificationService } from '../../src/sidebar/UserNotificationService';
import { registerAllTools } from '../../src/tools/registerAllTools';
import { numericRangeText } from '../../src/tools/toolArgumentTypes';
import { ToolRegistry } from '../../src/tools/ToolRegistry';
import {
  exfilTaintTestStore,
  lazyGroupForTool,
  lazyToolGroupTestState,
  resetLazyToolGroups,
} from '../support/stateStores';
import { makeGenerateMusicTool } from '../../src/tools/media/generateMusicTool';
import { makeGenerateVideoTool } from '../../src/tools/media/generateVideoTool';
import {
  defaultVideoEngineMessage,
  resolveVideoEngine,
} from '../../src/tools/media/mediaEngineSetup';
import type { MediaToolDeps } from '../../src/tools/media/mediaToolDeps';
import { MediaConfigSchema } from '../../src/config/mediaSchema';
import { testConfig } from '../support/configFixture';

const DEPS: MediaToolDeps = {
  getConfig: () =>
    testConfig({
      active_model: 'primary',
      llama_server: { binary: 'llama-server' },
      models: [{ name: 'primary', gguf_path: '/p.gguf' }],
      media: MediaConfigSchema.parse({ enabled: true, output_dir: 'media' }),
    }),
  adaptersDir: '/ext/resources/media',
  lifecycle: {
    loadedModels: () => [],
    isBusy: () => false,
    unloadModel: async () => ({ unloaded: true }),
  },
};

function parametersOf(name: string): Record<string, unknown> {
  const tool =
    name === 'generate_video' ? makeGenerateVideoTool(DEPS) : makeGenerateMusicTool(DEPS);
  return tool.definition.function.parameters;
}

describe('media tool schemas: strict, structured, no blob argument', () => {
  it('generate_video declares only bounded scalars and requires the prompt', () => {
    const schema = parametersOf('generate_video');
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(['prompt']);
    const properties = schema.properties as Record<string, Record<string, unknown>>;
    expect(Object.keys(properties).sort()).toEqual([
      'engine',
      'fps',
      'height',
      'image_path',
      'prompt',
      'seconds',
      'seed',
      'width',
    ]);
    expect(properties.prompt.type).toBe('string');
    expect(properties.prompt.maxLength).toBe(2_000);
    for (const [name, spec] of Object.entries(properties)) {
      expect(['object', 'array'], `${name} is a blob`).not.toContain(spec.type);
    }
  });

  it('generate_music requires the lyrics mode, bounds the caption, and refuses a blob', () => {
    const schema = parametersOf('generate_music');
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(['lyrics']);
    const properties = schema.properties as Record<string, Record<string, unknown>>;
    expect(Object.keys(properties).sort()).toEqual([
      'analyze',
      'bpm',
      'denoise',
      'engine',
      'eq',
      'init_audio_path',
      'key',
      'label',
      'lyrics',
      'lyrics_path',
      'mask_end_seconds',
      'mask_start_seconds',
      'replicate',
      'seconds',
      'seed',
      'source_audio_path',
      'style',
      'time_signature',
    ]);
    expect(properties.lyrics.enum).toEqual(['user', 'agent', 'analysis', 'none']);
    expect(properties.style.maxLength).toBe(2_000);
    expect(properties.bpm.type).toBe('integer');
    expect(properties.bpm.minimum).toBe(30);
    expect(properties.bpm.maximum).toBe(300);
    expect(properties.time_signature.enum).toEqual(['2', '3', '4', '6']);
    // The SA3 edit fields: label bounds the stem, denoise stays in (0, 1], the
    // mask bounds cannot go negative, and eq is a two-value enum (absent = off).
    expect(properties.label.maxLength).toBe(80);
    expect(properties.denoise.exclusiveMinimum).toBe(0);
    expect(properties.denoise.maximum).toBe(1);
    expect(numericRangeText(properties.denoise)).toBe('greater than 0 and at most 1');
    expect(properties.mask_start_seconds.minimum).toBe(0);
    expect(properties.mask_end_seconds.minimum).toBe(0);
    expect(properties.eq.enum).toEqual(['bright', 'warm']);
    for (const [name, spec] of Object.entries(properties)) {
      expect(['object', 'array'], `${name} is a blob`).not.toContain(spec.type);
    }
    // Lyric text is a path, never an inline blob.
    expect(properties.lyrics_path.type).toBe('string');
    expect(Object.keys(properties)).not.toContain('lyrics_text');
  });

  it('tells the model to pick tempo, key and time signature itself and to leave out what was not said', () => {
    const properties = parametersOf('generate_music').properties as Record<
      string,
      { description: string }
    >;
    for (const name of ['bpm', 'key', 'time_signature']) {
      const description = properties[name].description;
      expect(description, `${name} must say the model chooses`).toContain('Choose it yourself');
      expect(description, `${name} must forbid asking the user`).toContain('do not ask the user');
      expect(description, `${name} must allow omitting it`).toContain('Omit it when');
      expect(description, `${name} must beat the analysis`).toContain(
        'beats the analysed estimate',
      );
    }
    // The caption is where a model would otherwise hide a tempo it never sent.
    expect(properties.style.description).toContain('send bpm, key and time_signature for those');
    // 2026-12-12: the sentence used to claim a tempo or key written in the caption
    // "does not set the engine's own settings". That is true only of an engine that
    // has settings of its own; an instrumental engine's prompt IS this caption, so
    // the wording now says which arguments set them and what such an engine does.
    expect(properties.style.description).toContain('is description, not a setting');
    expect(properties.style.description).toContain(
      'an engine without settings of its own gets them appended to this caption',
    );
    expect(properties.style.description).not.toContain('does not set the engine');
  });

  it('offers only the configured engine ids when a conversation reads the schema', () => {
    const tool = makeGenerateMusicTool(DEPS);
    const described = tool.describe!();
    const properties = described.function.parameters.properties as Record<
      string,
      Record<string, unknown>
    >;
    expect(properties.engine.enum).toBeUndefined();
    const withEngines = makeGenerateMusicTool({
      ...DEPS,
      getConfig: () =>
        testConfig({
          ...DEPS.getConfig(),
          media: MediaConfigSchema.parse({
            enabled: true,
            output_dir: 'media',
            music: { engines: [{ id: 'ace_step', kind: 'ace_standalone' }] },
          }),
        }),
    });
    const describedWith = withEngines.describe!();
    const engineSpec = (
      describedWith.function.parameters.properties as Record<string, Record<string, unknown>>
    ).engine;
    expect(engineSpec.enum).toEqual(['ace_step']);
  });

  it('says what happens to the finished file when no chat is watching this turn', () => {
    // F-02's other half: both descriptions promised the file "is queued to the
    // remote chat watching this conversation … do not also send_file it", so a
    // conversation with nothing bound heard nothing and trusted the promise. The
    // wake now carries the truth in its own line, so the schema only has to say
    // where to look, and it uses the repo's one phrase for a bound chat.
    for (const [name, tool] of [
      ['generate_video', makeGenerateVideoTool(DEPS)],
      ['generate_music', makeGenerateMusicTool(DEPS)],
    ] as const) {
      const description = tool.definition.function.description;
      expect(description, name).toContain('remote chat watching this turn');
      expect(description, name).toContain('do not also send_file it');
      expect(description, name).toContain(
        'With no chat watching, the wake names the file on disk.',
      );
    }
  });

  it('registers both tools only while media.enabled is true', () => {
    const registry = registryFor({ enabled: true, output_dir: 'media' });
    expect(registry.names()).toContain('generate_video');
    expect(registry.names()).toContain('generate_music');
    const off = registryFor({ enabled: false, output_dir: 'media' });
    expect(off.names()).not.toContain('generate_video');
    expect(off.names()).not.toContain('generate_music');
    const absent = registryFor(undefined);
    expect(absent.names()).not.toContain('generate_music');
  });

  it('members the media lazy group, so a coding turn never pays their schemas', () => {
    resetLazyToolGroups();
    registryFor({ enabled: true, output_dir: 'media' });
    expect(lazyGroupForTool('generate_video')).toBe('media');
    expect(lazyGroupForTool('generate_music')).toBe('media');
    resetLazyToolGroups();
  });

  it('defaults to LTX even when H3 is listed first, and requires an explicit H3 id', () => {
    const both = MediaConfigSchema.parse({
      enabled: true,
      video: {
        engines: [
          { id: 'h3', kind: 'comfyui_workflow', workflow: 'h3.json' },
          { id: 'ltx25', kind: 'ltx25' },
        ],
      },
    });
    expect(resolveVideoEngine(both)?.id).toBe('ltx25');
    const h3Only = MediaConfigSchema.parse({
      enabled: true,
      video: { engines: [{ id: 'h3', kind: 'comfyui_workflow', workflow: 'h3.json' }] },
    });
    expect(resolveVideoEngine(h3Only)).toBeUndefined();
    expect(resolveVideoEngine(h3Only, 'h3')?.id).toBe('h3');
    expect(defaultVideoEngineMessage(h3Only, 'generate_video')).toContain('engine: "h3"');
  });
});

function configWith(media: Record<string, unknown> | undefined): ForgeConfig {
  return {
    active_model: 'primary',
    llama_server: { binary: 'llama-server' },
    models: [{ name: 'primary', gguf_path: '/p.gguf' }],
    ...(media ? { media } : {}),
  } as ForgeConfig;
}

function registryFor(media: Record<string, unknown> | undefined): ToolRegistry {
  const registry = createTestToolRegistry();
  const workspaceState = {
    get: () => undefined,
    update: async () => undefined,
  } as unknown as vscode.Memento;
  const secrets = { get: async () => undefined } as unknown as vscode.SecretStorage;
  const indexManager = {
    search: async () => [],
    searchWithStatus: async () => ({ status: 'ready' as const, hits: [] }),
    isEnabled: () => true,
  } as unknown as IndexManager;
  registerAllTools(registry, {
    exfilTaint: exfilTaintTestStore,
    lazyToolGroups: lazyToolGroupTestState,
    searchConfig: undefined,
    workspaceState,
    secrets,
    indexManager,
    questions: new UserQuestionService(),
    notifications: new UserNotificationService(),
    getConfig: () => configWith(media),
    mediaTools: { adaptersDir: '/ext/resources/media', lifecycle: DEPS.lifecycle },
  });
  return registry;
}
