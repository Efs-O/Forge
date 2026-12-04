import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { MediaConfigSchema, type MediaConfig } from '../../src/config/mediaSchema';
import type { ForgeConfig } from '../../src/config/types';
import {
  makeGenerateImageTool,
  type GenerateImageDeps,
} from '../../src/tools/imageGeneration/generateImageTool';
import { makeGenerateMusicTool } from '../../src/tools/media/generateMusicTool';
import { resolveMusicEngineForLyrics } from '../../src/tools/media/mediaEngineSetup';
import { makeGenerateVideoTool } from '../../src/tools/media/generateVideoTool';
import type { MediaToolDeps } from '../../src/tools/media/mediaToolDeps';

const root = path.resolve(__dirname, '..', '..');
const bannedName =
  /(?<![\p{L}_])(?:LTX|ltx25|MiniMax|H3|ACE|ace_step|ace_standalone|Stable Audio|stable_audio|comfyui_sa3|Flamingo|flamingo_dlt|Qwen)(?![\p{L}_])/giu;
const mediaDeps: MediaToolDeps = {
  getConfig: () => ({ media: { enabled: true, output_dir: 'media' } }) as ForgeConfig,
  adaptersDir: '/ext/resources/media',
  lifecycle: {
    loadedModels: () => [],
    isBusy: () => false,
    unloadModel: async () => ({ unloaded: true }),
  },
};
const imageDeps = {
  getConfig: () => ({}) as ForgeConfig,
  secrets: undefined,
  notifications: undefined,
} as unknown as GenerateImageDeps;

function descriptionOf(definition: object): string {
  return JSON.stringify(definition);
}

function engineDescription(
  tool: ReturnType<typeof makeGenerateVideoTool> | ReturnType<typeof makeGenerateMusicTool>,
): string {
  const described = tool.describe!();
  const properties = described.function.parameters.properties as Record<
    string,
    { description: string }
  >;
  return properties.engine.description;
}

function configuredMedia(value: Record<string, unknown>): MediaConfig {
  return MediaConfigSchema.parse({ enabled: true, ...value });
}

describe('media tool text stays engine-neutral', () => {
  it('keeps banned engine names out of tool descriptions and shipped skills', () => {
    const descriptions = [
      descriptionOf(makeGenerateImageTool(imageDeps).definition),
      descriptionOf(makeGenerateVideoTool(mediaDeps).definition),
      descriptionOf(makeGenerateMusicTool(mediaDeps).definition),
      fs.readFileSync(path.join(root, 'resources', 'skills', 'video-clip', 'SKILL.md'), 'utf8'),
      fs.readFileSync(path.join(root, 'resources', 'skills', 'music-track', 'SKILL.md'), 'utf8'),
    ];
    for (const text of descriptions) expect(text.match(bannedName)).toBeNull();
  });

  it('sets video engine.description for every configured/default case', () => {
    const noEngines = configuredMedia({});
    const defaultEngine = configuredMedia({
      video: { engines: [{ id: 'vocal-a', kind: 'ltx25' }] },
    });
    const noDefault = configuredMedia({
      video: { engines: [{ id: 'vocal-a', kind: 'comfyui_workflow', workflow: 'h3.json' }] },
    });
    const toolFor = (media: MediaConfig) =>
      makeGenerateVideoTool({
        ...mediaDeps,
        getConfig: () => ({ media }) as ForgeConfig,
      });
    expect(engineDescription(toolFor(noEngines))).toBe(
      'A configured media.video.engines id. Omit it for the default engine.',
    );
    expect(engineDescription(toolFor(defaultEngine))).toBe(
      'A configured media.video.engines id. Omit it for the default engine, vocal-a.',
    );
    expect(engineDescription(toolFor(noDefault))).toBe(
      'A configured media.video.engines id. No default engine is configured, so name one.',
    );
  });

  it('sets music engine.description from the engines routed for each lyrics mode', () => {
    const noEngines = configuredMedia({});
    const configured = configuredMedia({
      music: {
        engines: [
          { id: 'vocal-a', kind: 'ace_standalone' },
          { id: 'inst-b', kind: 'comfyui_sa3' },
        ],
      },
    });
    const noWordsEngine = configuredMedia({
      music: { engines: [{ id: 'inst-b', kind: 'comfyui_sa3' }] },
    });
    const noInstrumentalEngine = configuredMedia({
      music: { engines: [{ id: 'vocal-a', kind: 'ace_standalone' }] },
    });
    const toolFor = (media: MediaConfig) =>
      makeGenerateMusicTool({
        ...mediaDeps,
        getConfig: () => ({ media }) as ForgeConfig,
      });
    const base =
      'Override the routed engine with a configured media.music.engines id. An engine that cannot sing refuses lyrics.';
    expect(engineDescription(toolFor(noEngines))).toBe(base);
    expect(engineDescription(toolFor(configured))).toBe(
      `${base} Words (lyrics user, agent or analysis) go to vocal-a. Lyrics none goes to inst-b.`,
    );
    expect(resolveMusicEngineForLyrics(configured, 'user')?.id).toBe('vocal-a');
    expect(resolveMusicEngineForLyrics(configured, 'none')?.id).toBe('inst-b');
    expect(engineDescription(toolFor(noWordsEngine))).toBe(
      `${base} No engine for words is configured. Lyrics none goes to inst-b.`,
    );
    expect(engineDescription(toolFor(noInstrumentalEngine))).toBe(
      `${base} Words (lyrics user, agent or analysis) go to vocal-a. No instrumental engine is configured.`,
    );
  });
});
