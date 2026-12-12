/**
 * Phase 3 acceptance: "`generate_music` routes by `lyrics`: user and agent go
 * to ACE-Step, none goes to Stable Audio 3. `stable_audio` with lyrics is
 * refused and the refusal names the alternative. `lyrics_path` is required for
 * user/agent and refused for none. A unit test covers each row."
 * (docs/plans/MEDIA_SHIPPED_PLAN.md, Acceptance criteria).
 *
 * The engines are configured against real files in a temp folder so the shared
 * `checkMediaSetup` verdict is the real one; only the render process is faked,
 * so nothing here starts ComfyUI, a GPU job or a network call.
 */
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { removeTreeWhenFree } from '../support/removeTempTree';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({
  workspace: { workspaceFolders: undefined },
  window: {
    createOutputChannel: () => ({
      appendLine: () => {},
      show: () => {},
      dispose: () => {},
    }),
  },
}));

import type { ForgeConfig, MediaConfig } from '../../src/config/types';
import { MediaConfigSchema } from '../../src/config/mediaSchema';
import { makeGenerateMusicTool } from '../../src/tools/media/generateMusicTool';
import type { MediaRenderDeps } from '../../src/tools/media/mediaRenderRunner';
import type { MediaToolDeps } from '../../src/tools/media/mediaToolDeps';
import {
  BackgroundExecutionManager,
  type BackgroundExecutionCompletion,
} from '../../src/tools/BackgroundExecutionManager';
import type { RegisteredTool, ToolHandlerContext } from '../../src/tools/ToolRegistry';

const TOOLS = { ffmpeg: '/bin/ffmpeg', ffprobe: '/bin/ffprobe' };

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-media-music-'));
});
afterEach(async () => {
  // The render chain is detached, so it can still be writing into the run
  // folder as the test ends: the shared helper waits until the folder can go
  // instead of racing it, which is what the suite's temp-leak guard checks.
  // real fs: a bounded poll until the tree is removable.
  await removeTreeWhenFree(root);
});

/** A configured media block whose every required path really exists. */
async function configuredMedia(): Promise<MediaConfig> {
  const comfyRoot = path.join(root, 'comfyui');
  const aceRoot = path.join(root, 'ACE-Step-1.5');
  const acePython = path.join(aceRoot, '.venv', 'Scripts', 'python.exe');
  const analyzerLauncher = path.join(root, 'flamingo', 'Start-DLT.ps1');
  const analyzerPython = path.join(root, 'flamingo', '.venv', 'Scripts', 'python.exe');
  await fs.mkdir(path.join(root, 'ace-checkpoints'), { recursive: true });
  for (const file of [
    path.join(comfyRoot, 'main.py'),
    path.join(comfyRoot, '.venv', 'Scripts', 'python.exe'),
    path.join(comfyRoot, 'models', 'checkpoints', 'stable_audio_3_medium.safetensors'),
    path.join(comfyRoot, 'models', 'text_encoders', 't5gemma.safetensors'),
    acePython,
    analyzerLauncher,
    analyzerPython,
  ]) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, 'fixture', 'utf8');
  }
  return MediaConfigSchema.parse({
    enabled: true,
    output_dir: 'media',
    comfyui: { root: comfyRoot, python: path.join(comfyRoot, '.venv', 'Scripts', 'python.exe') },
    music: {
      analyzer: { kind: 'flamingo_dlt', launcher: analyzerLauncher },
      engines: [
        {
          id: 'ace_step',
          kind: 'ace_standalone',
          root: aceRoot,
          checkpoints: path.join(root, 'ace-checkpoints'),
          cuda_devices: [2],
        },
        {
          id: 'stable_audio',
          kind: 'comfyui_sa3',
          checkpoint: path.join(
            comfyRoot,
            'models',
            'checkpoints',
            'stable_audio_3_medium.safetensors',
          ),
          text_encoder: path.join(comfyRoot, 'models', 'text_encoders', 't5gemma.safetensors'),
          cuda_devices: [2],
        },
      ],
    },
  });
}

interface Started {
  command: string;
  args: readonly string[];
  env?: NodeJS.ProcessEnv;
  notifyConversationId?: string;
}

function toolFor(
  media: MediaConfig,
  workspaceRoot: string,
  starts: Started[],
  onStart?: (id: string) => void,
  gpuProbe?: NonNullable<MediaToolDeps['gpuProbe']>,
  options: {
    /** Stands in for ffprobe reading the source's length. */
    probeDuration?: NonNullable<MediaToolDeps['probeDuration']>;
    /** Replaces the fake `background.start` whole, for a start that throws. */
    start?: BackgroundExecutionManager['start'];
  } = {},
): { tool: RegisteredTool; release: () => void } {
  const gates: Array<() => void> = [];
  const background = new BackgroundExecutionManager();
  vi.spyOn(background, 'start').mockImplementation(
    options.start ??
      ((spec) => {
        starts.push({
          command: spec.command,
          args: spec.args,
          ...(spec.env ? { env: spec.env } : {}),
          ...(spec.notifyConversationId ? { notifyConversationId: spec.notifyConversationId } : {}),
        });
        gates.push(() => undefined);
        const pid = 900 + starts.length;
        // The real manager calls this as soon as its child exists, so the fake does
        // too: it is what tells the tool the run folder is no longer its own.
        spec.onSpawned?.(pid);
        return {
          id: `exec-${starts.length}`,
          status: 'running',
          pid,
          startedAt: Date.now(),
        };
      }),
  );
  vi.spyOn(background, 'waitFinished').mockImplementation(
    (id) =>
      new Promise<BackgroundExecutionCompletion>((resolve) => {
        gates[gates.length - 1] = () =>
          resolve({
            id,
            status: 'completed',
            exitCode: 0,
            error: undefined,
            pid: 900,
            startedAt: 0,
            finishedAt: 0,
          });
      }),
  );
  void onStart;
  const deps: MediaToolDeps = {
    getConfig: () =>
      ({
        active_model: 'primary',
        llama_server: { binary: 'llama-server' },
        models: [{ name: 'primary', gguf_path: '/p.gguf' }],
        media,
      }) as ForgeConfig,
    adaptersDir: path.join(root, 'resources', 'media'),
    workspaceRoot,
    lifecycle: {
      loadedModels: () => [{ name: 'strata', gpus: [0, 1] }],
      isBusy: () => false,
      unloadModel: async () => ({ unloaded: true }),
    },
    leasePath: path.join(root, 'lease.json'),
    leasePid: 10,
    leaseProcessStartTime: 1000,
    lookupProcessStartTime: async () => 1000,
    background,
    gpuProbe:
      gpuProbe ??
      (async () =>
        [0, 1, 2].map((index) => ({
          index,
          name: `test-gpu-${index}`,
          memoryUsedMb: 0,
          memoryTotalMb: 16_000,
          utilizationPercent: 0,
          temperatureC: 30,
        }))),
    ffmpegTools: TOOLS,
    log: () => {},
    ...(options.probeDuration ? { probeDuration: options.probeDuration } : {}),
  };
  void (null as unknown as MediaRenderDeps);
  return {
    tool: makeGenerateMusicTool(deps),
    release: () => {
      gates.shift()?.();
    },
  };
}

const CONTEXT: ToolHandlerContext = { beforeMutate: () => {}, conversationId: 'conversation-1' };

async function jobOf(starts: Started[], index: number): Promise<Record<string, unknown>> {
  return JSON.parse(await fs.readFile(starts[index].args[1], 'utf8')) as Record<string, unknown>;
}

/** Every run folder under the configured `media.output_dir/music`, so a leaked one shows as a name. */
async function musicRunFolders(): Promise<string[]> {
  try {
    return await fs.readdir(path.join(root, 'media', 'music'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

describe('generate_music: the lyrics choice routes the engine', () => {
  it('sends user lyrics to ACE-Step with the file it names', async () => {
    const media = await configuredMedia();
    const lyricsPath = path.join(root, 'lyrics.txt');
    await fs.writeFile(lyricsPath, 'One two three, four five six.', 'utf8');
    const starts: Started[] = [];
    const { tool } = toolFor(media, root, starts);
    const text = (await tool.handler(
      { lyrics: 'user', lyrics_path: lyricsPath, style: 'Indie folk with piano.' },
      CONTEXT,
    )) as string;
    expect(text).toContain('render started');
    const job = await jobOf(starts, 0);
    expect(job.engine).toBe('ace_step');
    expect(job.prompt).toBe('Indie folk with piano.');
    const sung = (job.inputs as Record<string, string>).lyrics_path;
    expect(sung).toContain('lyrics.txt');
    expect(await fs.readFile(sung, 'utf8')).toContain('One two three, four five six.');
  });

  it('sends agent lyrics to ACE-Step too, reading the approved file unchanged', async () => {
    const media = await configuredMedia();
    const lyricsPath = path.join(root, 'agent-lyrics.txt');
    await fs.writeFile(lyricsPath, 'Written by the agent, approved by the user.', 'utf8');
    const starts: Started[] = [];
    const { tool } = toolFor(media, root, starts);
    await tool.handler(
      { lyrics: 'agent', lyrics_path: lyricsPath, style: 'Synth pop, midtempo.' },
      CONTEXT,
    );
    const job = await jobOf(starts, 0);
    expect(job.engine).toBe('ace_step');
    const sung = (job.inputs as Record<string, string>).lyrics_path;
    expect(await fs.readFile(sung, 'utf8')).toContain('Written by the agent');
  });

  it('routes an instrumental to Stable Audio 3 post-trained, with no lyrics file', async () => {
    const media = await configuredMedia();
    const starts: Started[] = [];
    const { tool } = toolFor(media, root, starts);
    const text = (await tool.handler(
      { lyrics: 'none', style: 'Orchestral swell.' },
      CONTEXT,
    )) as string;
    const job = await jobOf(starts, 0);
    expect(job.engine).toBe('stable_audio');
    expect(job.inputs).toBeUndefined();
    expect(text).toContain('none: instrumental');
  });

  it('allows SA3 prompts beyond ACE’s caption ceiling and refuses them for ACE', async () => {
    const media = await configuredMedia();
    const starts: Started[] = [];
    const { tool } = toolFor(media, root, starts);
    const longStyle = 'S'.repeat(513);
    const lyricsPath = path.join(root, 'long-style-lyrics.txt');
    await fs.writeFile(lyricsPath, 'A short lyric.', 'utf8');
    await expect(
      tool.handler({ lyrics: 'agent', lyrics_path: lyricsPath, style: longStyle }, CONTEXT),
    ).rejects.toThrow(/ACE-Step's 512-character caption limit/);
    expect(starts).toHaveLength(0);

    await tool.handler({ lyrics: 'none', style: longStyle, analyze: false }, CONTEXT);
    const job = await jobOf(starts, 0);
    expect(job.engine).toBe('stable_audio');
    expect(job.prompt).toBe(longStyle);
  });

  it('refuses a music render below the configured VRAM minimum before taking a lease', async () => {
    const media = await configuredMedia();
    const starts: Started[] = [];
    const { tool } = toolFor(media, root, starts, undefined, async () => [
      {
        index: 2,
        name: 'RTX test',
        memoryUsedMb: 6_000,
        memoryTotalMb: 16_000,
        utilizationPercent: 0,
        temperatureC: 30,
      },
    ]);
    await expect(
      tool.handler({ lyrics: 'none', style: 'Quiet piano.', analyze: false }, CONTEXT),
    ).rejects.toThrow(/only 10[.,]000 MB free.*11[.,]000 MB is required/);
    expect(starts).toHaveLength(0);
    // The gate now runs before any folder is made, so a refused engine says
    // nothing about the workspace beyond the refusal itself.
    expect(await musicRunFolders()).toEqual([]);
    await expect(fs.readFile(path.join(root, 'lease.json'), 'utf8')).rejects.toThrow(/ENOENT/);
  });

  it('refuses stable_audio with lyrics and names the alternative', async () => {
    const media = await configuredMedia();
    const lyricsPath = path.join(root, 'lyrics.txt');
    await fs.writeFile(lyricsPath, 'Words.', 'utf8');
    const starts: Started[] = [];
    const { tool } = toolFor(media, root, starts);
    await expect(
      tool.handler(
        { lyrics: 'user', lyrics_path: lyricsPath, style: 'Folk.', engine: 'stable_audio' },
        CONTEXT,
      ),
    ).rejects.toThrow(/cannot sing.*ace_step.*lyrics: none/);
    expect(starts).toHaveLength(0);
  });

  it('allows ace_step with lyrics none, writing the instrumental marker itself', async () => {
    const media = await configuredMedia();
    const starts: Started[] = [];
    const { tool } = toolFor(media, root, starts);
    await tool.handler({ lyrics: 'none', style: 'Film score.', engine: 'ace_step' }, CONTEXT);
    const job = await jobOf(starts, 0);
    expect(job.engine).toBe('ace_step');
    const lyricsFile = (job.inputs as Record<string, string>).lyrics_path;
    expect(lyricsFile).toContain(path.join('input', 'lyrics.txt'));
    expect(await fs.readFile(lyricsFile, 'utf8')).toContain('[Instrumental]');
  });

  it('requires lyrics_path for a sung mode and refuses it for none', async () => {
    const media = await configuredMedia();
    const { tool } = toolFor(media, root, []);
    await expect(tool.handler({ lyrics: 'user', style: 'Folk.' }, CONTEXT)).rejects.toThrow(
      /lyrics_path is required when lyrics is "user"/,
    );
    await expect(
      tool.handler(
        { lyrics: 'none', style: 'Folk.', lyrics_path: path.join(root, 'x.txt') },
        CONTEXT,
      ),
    ).rejects.toThrow(/lyrics_path is refused when lyrics is "none"/);
  });

  it('refuses a style sent with replicate: true and a replicate with no MP3', async () => {
    const media = await configuredMedia();
    const { tool } = toolFor(media, root, []);
    await expect(
      tool.handler({ lyrics: 'none', style: 'Folk.', replicate: true }, CONTEXT),
    ).rejects.toThrow(/style must be omitted/);
    await expect(tool.handler({ lyrics: 'none', replicate: true }, CONTEXT)).rejects.toThrow(
      /needs source_audio_path/,
    );
  });

  it('refuses replicate and analysis lyrics without a real analysis of an MP3', async () => {
    const media = await configuredMedia();
    const starts: Started[] = [];
    const { tool } = toolFor(media, root, starts);
    const lyricsPath = path.join(root, 'lyrics.txt');
    await fs.writeFile(lyricsPath, 'Words.', 'utf8');
    const source = path.join(root, 'source.mp3');
    await fs.writeFile(source, 'fake mp3 bytes', 'utf8');
    // replicate with the MP3 present but analyze switched off: a refusal, not
    // a style-less render.
    await expect(
      tool.handler(
        { lyrics: 'none', replicate: true, source_audio_path: source, analyze: false },
        CONTEXT,
      ),
    ).rejects.toThrow(/replicate: true with analyze: false has nothing to copy/);
    // lyrics: analysis with no MP3 at all.
    await expect(
      tool.handler({ lyrics: 'analysis', lyrics_path: lyricsPath, style: 'Folk.' }, CONTEXT),
    ).rejects.toThrow(/lyrics: "analysis" copies lyric text out of this run/);
    // lyrics: analysis with the MP3 but analyze switched off.
    await expect(
      tool.handler(
        {
          lyrics: 'analysis',
          lyrics_path: lyricsPath,
          style: 'Folk.',
          source_audio_path: source,
          analyze: false,
        },
        CONTEXT,
      ),
    ).rejects.toThrow(/lyrics: "analysis" copies lyric text out of this run/);
    expect(starts).toHaveLength(0);
  });

  it('answers a missing engine field with the setup message naming the key and path', async () => {
    const media = await configuredMedia();
    const broken = MediaConfigSchema.parse({
      ...media,
      music: {
        ...media.music,
        engines: [
          {
            id: 'ace_step',
            kind: 'ace_standalone',
            root: path.join(root, 'missing-ace'),
            checkpoints: path.join(root, 'missing-checkpoints'),
            cuda_devices: [2],
          },
          media.music.engines[1],
        ],
      },
    });
    const starts: Started[] = [];
    const { tool } = toolFor(broken, root, starts);
    const lyricsPath = path.join(root, 'lyrics.txt');
    await fs.writeFile(lyricsPath, 'Words.', 'utf8');
    await expect(
      tool.handler({ lyrics: 'user', lyrics_path: lyricsPath, style: 'Folk.' }, CONTEXT),
    ).rejects.toThrow(
      /music engine "ace_step" is not usable yet[\s\S]*media\.music\.engines\[0\]\.checkpoints/,
    );
    expect(starts).toHaveLength(0);
  });

  it('caps a Stable Audio duration at the engine max_seconds and says so', async () => {
    const media = await configuredMedia();
    const starts: Started[] = [];
    const { tool } = toolFor(media, root, starts);
    const text = (await tool.handler(
      { lyrics: 'none', style: 'Ambient bed.', seconds: 600 },
      CONTEXT,
    )) as string;
    expect(text).toContain("capped at the engine's max_seconds of 380s");
    const job = await jobOf(starts, 0);
    expect(job.seconds).toBe(380);
  });
});

describe('generate_music: tempo, key and time signature are real settings', () => {
  it('writes the arguments into the engine block, normalising the key, and names them in the result', async () => {
    const media = await configuredMedia();
    const lyricsPath = path.join(root, 'tempo-lyrics.txt');
    await fs.writeFile(lyricsPath, 'One two three.', 'utf8');
    const starts: Started[] = [];
    const { tool } = toolFor(media, root, starts);
    const text = (await tool.handler(
      {
        lyrics: 'agent',
        lyrics_path: lyricsPath,
        style: 'Dark cinematic techno.',
        bpm: 136,
        key: 'c minor',
        time_signature: '4',
      },
      CONTEXT,
    )) as string;
    const job = await jobOf(starts, 0);
    const ace = job.ace as Record<string, unknown>;
    expect(ace.bpm).toBe(136);
    expect(ace.keyscale).toBe('C minor');
    expect(ace.timesignature).toBe('4');
    expect(text).toContain('bpm 136');
    expect(text).toContain('key "C minor"');
    expect(text).toContain('time_signature "4"');
    const notes = await fs.readFile(
      path.join(path.dirname(starts[0].args[1]), 'render-notes.txt'),
      'utf8',
    );
    expect(notes).toContain('Tempo 136 BPM: from the bpm argument.');
    expect(notes).toContain('Key C minor: from the key argument.');
    expect(notes).toContain('Time signature 4/4: from the time_signature argument.');
  });

  it('sends automatic values, and says so in the notes, when nothing names a tempo or key', async () => {
    const media = await configuredMedia();
    const starts: Started[] = [];
    const { tool } = toolFor(media, root, starts);
    const text = (await tool.handler(
      { lyrics: 'none', style: 'Film score.', engine: 'ace_step' },
      CONTEXT,
    )) as string;
    const job = await jobOf(starts, 0);
    const ace = job.ace as Record<string, unknown>;
    expect(ace.bpm).toBeNull();
    expect(ace.keyscale).toBe('');
    expect(ace.timesignature).toBe('');
    expect(text).not.toContain('Tempo and key from your arguments');
    const notes = await fs.readFile(
      path.join(path.dirname(starts[0].args[1]), 'render-notes.txt'),
      'utf8',
    );
    expect(notes).toContain('Tempo: automatic, nothing was given.');
    expect(notes).toContain('Key: automatic, nothing was given.');
    expect(notes).toContain('Time signature: automatic, nothing was given.');
  });

  it('refuses a tempo or key outside the allowed range and form', async () => {
    const media = await configuredMedia();
    const lyricsPath = path.join(root, 'refuse-lyrics.txt');
    await fs.writeFile(lyricsPath, 'Words.', 'utf8');
    const starts: Started[] = [];
    const { tool } = toolFor(media, root, starts);
    const base = { lyrics: 'user' as const, lyrics_path: lyricsPath, style: 'Folk.' };
    await expect(tool.handler({ ...base, bpm: 10 }, CONTEXT)).rejects.toThrow(
      /"bpm" must be at least 30/,
    );
    await expect(tool.handler({ ...base, bpm: 136.5 }, CONTEXT)).rejects.toThrow(
      /"bpm" must be a whole number/,
    );
    await expect(tool.handler({ ...base, key: 'H major' }, CONTEXT)).rejects.toThrow(
      /"key" must be a note letter A-G/,
    );
    await expect(tool.handler({ ...base, key: 'Am' }, CONTEXT)).rejects.toThrow(/"Am" is refused/);
    await expect(tool.handler({ ...base, time_signature: '5' }, CONTEXT)).rejects.toThrow(
      /"time_signature" must be one of 2, 3, 4, 6/,
    );
    expect(starts).toHaveLength(0);
  });

  it('writes tempo and key into the end of a Stable Audio prompt, and reports why', async () => {
    const media = await configuredMedia();
    const starts: Started[] = [];
    const { tool } = toolFor(media, root, starts);
    await tool.handler(
      { lyrics: 'none', style: 'Orchestral swell.', bpm: 136, key: 'C minor' },
      CONTEXT,
    );
    const job = await jobOf(starts, 0);
    expect(job.engine).toBe('stable_audio');
    expect(job.prompt).toBe('Orchestral swell. 136 BPM, C minor.');
    const reports = job.tool_reports as string[];
    expect(
      reports.some(
        (report) =>
          report.includes('136 BPM, C minor.') && report.includes('no dedicated settings'),
      ),
    ).toBe(true);
    expect(reports.some((report) => report.includes('Tempo 136 BPM: from the bpm argument.'))).toBe(
      true,
    );
  });
});

describe('generate_music: a call that fails setup leaves no run folder behind', () => {
  it('refuses a source whose length cannot be read, with no folder and no copy', async () => {
    const media = await configuredMedia();
    const starts: Started[] = [];
    const source = path.join(root, 'unreadable.mp3');
    await fs.writeFile(source, 'not really audio', 'utf8');
    const { tool } = toolFor(media, root, starts, undefined, undefined, {
      probeDuration: async () => {
        throw new Error(
          'media: ffprobe could not read unreadable.mp3 — it may not be an audio or video file.',
        );
      },
    });
    await expect(
      tool.handler(
        { lyrics: 'none', style: 'Quiet piano.', source_audio_path: source, analyze: false },
        CONTEXT,
      ),
    ).rejects.toThrow(/ffprobe could not read unreadable\.mp3/);
    expect(starts).toHaveLength(0);
    expect(await musicRunFolders()).toEqual([]);
  });

  it('refuses a lyrics file that is not there, with no folder left', async () => {
    const media = await configuredMedia();
    const starts: Started[] = [];
    const { tool } = toolFor(media, root, starts);
    await expect(
      tool.handler(
        { lyrics: 'user', lyrics_path: path.join(root, 'absent-lyrics.txt'), style: 'Folk.' },
        CONTEXT,
      ),
    ).rejects.toThrow(/lyrics_path/);
    expect(starts).toHaveLength(0);
    expect(await musicRunFolders()).toEqual([]);
  });

  it('removes the folder it made when the render manager refuses before spawning', async () => {
    const media = await configuredMedia();
    const starts: Started[] = [];
    const { tool } = toolFor(media, root, starts, undefined, undefined, {
      start: () => {
        throw new Error('the background manager refused the render before spawning');
      },
    });
    await expect(
      tool.handler({ lyrics: 'none', style: 'Quiet piano.', analyze: false }, CONTEXT),
    ).rejects.toThrow(/refused the render before spawning/);
    // No child was ever made, so the hand-off stays false and the folder this call
    // created goes with the refusal.
    expect(await musicRunFolders()).toEqual([]);
  });

  it('keeps the folder when the render manager throws after the child was spawned', async () => {
    const media = await configuredMedia();
    const starts: Started[] = [];
    const { tool } = toolFor(media, root, starts, undefined, undefined, {
      start: (spec) => {
        // The real shape of the race: a child exists, the manager then refuses to
        // record it, and its own cleanup kill reports nothing, so this folder may
        // still be getting written by a process that is alive.
        spec.onSpawned?.(1234);
        throw new Error('the background manager refused to record the child');
      },
    });
    await expect(
      tool.handler({ lyrics: 'none', style: 'Quiet piano.', analyze: false }, CONTEXT),
    ).rejects.toThrow(/refused to record the child/);
    // Deleting it here would take the folder out from under a live child, so the
    // run folder stays, refusal message or not.
    expect(await musicRunFolders()).toHaveLength(1);
  });

  it('copies a good source into the run folder and still takes its length from it', async () => {
    const media = await configuredMedia();
    const starts: Started[] = [];
    const probed: string[] = [];
    const source = path.join(root, 'song.mp3');
    await fs.writeFile(source, 'fake mp3 bytes', 'utf8');
    const { tool } = toolFor(media, root, starts, undefined, undefined, {
      probeDuration: async (file) => {
        probed.push(file);
        return 210;
      },
    });
    const text = (await tool.handler(
      { lyrics: 'none', style: 'Ambient bed.', source_audio_path: source, analyze: false },
      CONTEXT,
    )) as string;
    expect(text).toContain('length taken from the source (210 s)');
    // The length is read from the workspace source, which the plain copy measures
    // identically; the copy is what the job and the run folder carry. The resolved
    // path may come back in Windows' 8.3 short form, so compare on shape, not text.
    expect(probed).toHaveLength(1);
    expect(path.basename(probed[0] ?? '')).toBe('song.mp3');
    expect(probed[0]?.includes(path.join('input', 'source-audio'))).toBe(false);
    const [runId] = await musicRunFolders();
    expect(runId).toBeDefined();
    const copy = path.join(root, 'media', 'music', runId as string, 'input', 'source-audio.mp3');
    expect(await fs.readFile(copy, 'utf8')).toBe('fake mp3 bytes');
    // What the run reports and records is the copy, not the original.
    expect(text).toContain('source-audio.mp3');
  });
});
