/**
 * The plan's replicate rule (docs/plans/MEDIA_SHIPPED_PLAN.md §1, "Replicate
 * from an MP3"): with `replicate: true` the caption and, for `lyrics: analysis`,
 * the lyric text come from THIS run's analysis files. ACE preserves the caption
 * apart from its reported limit; SA3 removes vocal sentences and reports them.
 * Nothing may be paraphrased, and the lyric extraction fails closed: Music
 * Flamingo's own analysis says it does not transcribe lyrics, so a run that
 * produced no lyric text ends the chain instead of inventing some.
 */
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { removeTreeWhenFree } from '../support/removeTempTree';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({
  workspace: { workspaceFolders: undefined },
  window: {
    createOutputChannel: () => ({ appendLine: () => {}, show: () => {}, dispose: () => {} }),
  },
}));

import type { MediaConfig } from '../../src/config/mediaSchema';
import { MediaConfigSchema } from '../../src/config/mediaSchema';
import { mediaOutcomeNotice } from '../../src/tools/media/mediaManifest';
import { acquireMediaGpuLease } from '../../src/media/mediaGpuLease';
import { makeGenerateMusicTool } from '../../src/tools/media/generateMusicTool';
import {
  BackgroundExecutionManager,
  type BackgroundExecutionCompletion,
} from '../../src/tools/BackgroundExecutionManager';
import type { RegisteredTool, ToolHandlerContext } from '../../src/tools/ToolRegistry';
import { testConfig } from '../support/configFixture';
import { defaultProbeDuration } from '../../src/tools/media/mediaToolDeps';
import type { FfmpegTools } from '../../src/tools/ffmpegLocate';
import type { RunFfmpeg } from '../../src/tools/videoExtract';
import {
  flamingoCaption,
  resolveSuppliedLyrics,
  writeLyricsFile,
} from '../../src/tools/media/mediaLyrics';

let root: string;
/** One entry per `toolFor` the current test built; each resolves once every
 * lease `transfer` that test's render chain started has settled. `afterEach`
 * drains this before it removes `root`. */
const chainSettleWaits: Array<() => Promise<void>> = [];
const TOOL_CONTEXT: ToolHandlerContext = {
  beforeMutate: () => undefined,
  conversationId: 'conversation-1',
};
beforeEach(async () => {
  chainSettleWaits.length = 0;
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-media-replicate-'));
});
afterEach(async () => {
  // The render chain is detached, so it can still be writing into the run
  // folder as the test ends: `waitForStages` resolves inside the mocked
  // `background.start`, and `spawnStage` then carries on into
  // `lookupProcessStartTime` and `lease.transfer`, whose `replaceLease` makes a
  // temp file next to `lease.json` — inside `root` — and renames it over. So
  // wait for every transfer a started stage began before removing `root`,
  // rather than racing it; the shared helper still waits until the folder can
  // go, which is what the suite's temp-leak guard checks.
  // real fs: a bounded poll until the tree is removable.
  for (const settled of chainSettleWaits.splice(0)) await settled();
  await removeTreeWhenFree(root);
});

async function writeFileFixture(candidate: string, contents: string): Promise<string> {
  await fs.mkdir(path.dirname(candidate), { recursive: true });
  await fs.writeFile(candidate, contents, 'utf8');
  return candidate;
}

async function configuredMedia(): Promise<MediaConfig> {
  const comfyPython = await writeFileFixture(
    path.join(root, 'comfyui', '.venv', 'Scripts', 'python.exe'),
    'fixture',
  );
  await writeFileFixture(path.join(root, 'comfyui', 'main.py'), 'fixture');
  const stableCheckpoint = await writeFileFixture(
    path.join(root, 'comfyui', 'models', 'checkpoints', 'stable_audio_3_medium.safetensors'),
    'fixture',
  );
  const stableEncoder = await writeFileFixture(
    path.join(root, 'comfyui', 'models', 'text_encoders', 't5gemma.safetensors'),
    'fixture',
  );
  const acePython = await writeFileFixture(
    path.join(root, 'ACE-Step-1.5', '.venv', 'Scripts', 'python.exe'),
    'fixture',
  );
  void acePython;
  await fs.mkdir(path.join(root, 'ace-checkpoints'), { recursive: true });
  const launcher = await writeFileFixture(path.join(root, 'flamingo', 'Start-DLT.ps1'), 'fixture');
  await writeFileFixture(path.join(root, 'flamingo', '.venv', 'Scripts', 'python.exe'), 'fixture');
  return MediaConfigSchema.parse({
    enabled: true,
    comfyui: { root: path.join(root, 'comfyui'), python: comfyPython },
    music: {
      analyzer: { kind: 'flamingo_dlt', launcher },
      engines: [
        {
          id: 'ace_step',
          kind: 'ace_standalone',
          root: path.join(root, 'ACE-Step-1.5'),
          checkpoints: path.join(root, 'ace-checkpoints'),
          cuda_devices: [2],
        },
        {
          id: 'stable_audio',
          kind: 'comfyui_sa3',
          checkpoint: stableCheckpoint,
          text_encoder: stableEncoder,
          cuda_devices: [2],
        },
      ],
    },
  });
}

interface StartedStage {
  jobFile: string;
  command: string;
}

function toolFor(
  media: MediaConfig,
  started: StartedStage[],
  logs: string[],
  /** Overrides the source-duration probe; the default answers 30 without touching ffprobe. */
  probeDuration?: (file: string, tools: FfmpegTools) => Promise<number | undefined>,
): {
  handler: RegisteredTool['handler'];
  finish: (index: number) => void;
  waitForStages: (count: number) => Promise<void>;
  waitForLog: (fragment: string) => Promise<void>;
  waitForLeaseRelease: () => Promise<void>;
} {
  const gates: Array<() => void> = [];
  const stageWaiters = new Map<number, Array<() => void>>();
  const logWaiters: Array<{ fragment: string; resolve: () => void }> = [];
  // Every started stage ends in exactly one `lease.transfer`: `spawnStage`
  // looks up the child's start time and hands the lease over to it. So the
  // transfers to wait for are counted against `started.length` — a wait begun
  // before the first transfer is called cannot resolve early, and a test that
  // starts no stage resolves at once. A rejected transfer counts as settled
  // too, because `spawnStage` logs a failed handover and carries on.
  let transfersSettled = 0;
  const transferWaiters: Array<() => void> = [];
  const settleTransfers = () => {
    if (transfersSettled >= started.length) {
      for (const resolve of transferWaiters.splice(0)) resolve();
    }
  };
  let resolveLeaseRelease: () => void = () => {};
  const leaseReleased = new Promise<void>((resolve) => {
    resolveLeaseRelease = resolve;
  });
  const background = new BackgroundExecutionManager();
  vi.spyOn(background, 'start').mockImplementation(async (spec) => {
    const jobFile = spec.args[1];
    if (!jobFile) throw new Error('expected a media job file argument');
    started.push({ jobFile, command: spec.command });
    for (const [count, waiters] of stageWaiters) {
      if (started.length >= count) {
        stageWaiters.delete(count);
        for (const resolve of waiters) resolve();
      }
    }
    gates.push(() => undefined);
    return {
      id: `exec-${started.length}`,
      status: 'running',
      pid: 700 + started.length,
      startedAt: Date.now(),
    };
  });
  vi.spyOn(background, 'waitFinished').mockImplementation(
    (id) =>
      new Promise<BackgroundExecutionCompletion>((resolve) => {
        gates[gates.length - 1] = () =>
          resolve({
            id,
            status: 'completed',
            exitCode: 0,
            error: undefined,
            pid: 700,
            startedAt: 0,
            finishedAt: 0,
          });
      }),
  );
  const tool = makeGenerateMusicTool({
    getConfig: () =>
      testConfig({
        active_model: 'primary',
        llama_server: { binary: 'llama-server' },
        models: [{ name: 'primary', gguf_path: '/p.gguf' }],
        media,
      }),
    adaptersDir: path.join(root, 'resources', 'media'),
    workspaceRoot: root,
    lifecycle: {
      loadedModels: () => [],
      isBusy: () => false,
      unloadModel: async () => ({ unloaded: true }),
    },
    leasePath: path.join(root, 'lease.json'),
    leasePid: 10,
    leaseProcessStartTime: 1000,
    lookupProcessStartTime: async () => 1000,
    acquireLease: async (owner, gpu, deps) => {
      const lease = await acquireMediaGpuLease(owner, gpu, deps);
      return {
        get record() {
          return lease.record;
        },
        // The handover is the detached write that can outlive the test: it
        // writes a temp file into `root` and renames it over `lease.json`.
        // Record it, and settle the wait whether it lands or fails, while
        // handing the caller the original promise so a failed handover still
        // reaches `spawnStage`'s own log line.
        transfer: async (pid: number, processStartTime: number): Promise<void> => {
          const handed = lease.transfer(pid, processStartTime);
          void handed.then(
            () => {
              transfersSettled += 1;
              settleTransfers();
            },
            () => {
              transfersSettled += 1;
              settleTransfers();
            },
          );
          return handed;
        },
        release: async () => {
          await lease.release();
          resolveLeaseRelease();
        },
      };
    },
    background,
    gpuProbe: async () =>
      [0, 1, 2].map((index) => ({
        index,
        name: `test-gpu-${index}`,
        memoryUsedMb: 0,
        memoryTotalMb: 16_000,
        utilizationPercent: 0,
        temperatureC: 30,
      })),
    ffmpegTools: { ffmpeg: '/bin/ffmpeg', ffprobe: '/bin/ffprobe' },
    // The source duration is a metadata read; a unit test answers it directly.
    probeDuration: probeDuration ?? (async () => 30),
    log: (line) => {
      logs.push(line);
      for (let index = logWaiters.length - 1; index >= 0; index -= 1) {
        if (line.includes(logWaiters[index].fragment)) {
          logWaiters[index].resolve();
          logWaiters.splice(index, 1);
        }
      }
    },
  });
  // `afterEach` waits on this before it removes `root`: every lease handover a
  // started stage began has settled, so nothing is still writing into the
  // folder. A stage whose transfer was never reached cannot be waited on, and
  // that cannot happen here: the fake `background.start` always answers with a
  // pid and `lookupProcessStartTime` always answers with a start time.
  chainSettleWaits.push(() =>
    transfersSettled >= started.length
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          transferWaiters.push(resolve);
        }),
  );
  return {
    handler: tool.handler,
    waitForStages: (count) => {
      if (started.length >= count) return Promise.resolve();
      return new Promise((resolve) => {
        const waiters = stageWaiters.get(count) ?? [];
        waiters.push(resolve);
        stageWaiters.set(count, waiters);
      });
    },
    waitForLog: (fragment) => {
      if (logs.some((line) => line.includes(fragment))) return Promise.resolve();
      return new Promise((resolve) => logWaiters.push({ fragment, resolve }));
    },
    waitForLeaseRelease: () => leaseReleased,
    finish: (index) => {
      gates[index]?.();
    },
  };
}

const ANALYSIS_TEXT =
  'A slow, aching ballad in a minor key: fingerpicked acoustic guitar over a ' +
  'warm synth pad, brushed snare on the fourth beat, a breathy vocal double on ' +
  'the chorus line, tempo 74 bpm, key F# minor, structure verse-chorus-verse-outro, ' +
  'the last chorus delaying the downbeat by an eighth.';

async function jobAt(started: StartedStage[], index: number): Promise<Record<string, unknown>> {
  return JSON.parse(await fs.readFile(started[index].jobFile, 'utf8')) as Record<string, unknown>;
}

async function runDirOf(started: StartedStage[], index: number): Promise<string> {
  return path.dirname(started[index].jobFile);
}

describe('generate_music: replicate copies the analysis, it does not paraphrase', () => {
  it('starts the analysis stage first and the render stage from its files', async () => {
    const media = await configuredMedia();
    const started: StartedStage[] = [];
    const logs: string[] = [];
    const { handler, finish, waitForStages } = toolFor(media, started, logs);
    const source = await writeFileFixture(path.join(root, 'source.mp3'), 'fake mp3 bytes');
    const sung = await writeFileFixture(
      path.join(root, 'words.txt'),
      'A chorus written by the agent.',
    );
    void sung;
    const text = (await handler(
      { lyrics: 'agent', lyrics_path: sung, replicate: true, source_audio_path: source },
      TOOL_CONTEXT,
    )) as string;
    expect(text).toContain('analysis stage started');
    const analysisJob = await jobAt(started, 0);
    expect(analysisJob.engine).toBe('flamingo_dlt');
    const copiedSource = (analysisJob.inputs as Record<string, string>).source_audio_path as string;
    expect(path.basename(copiedSource)).toBe('source-audio.mp3');
    expect(await fs.readFile(copiedSource, 'utf8')).toBe('fake mp3 bytes');
    expect(path.basename(started[0].jobFile)).toBe('job.analyze.json');

    const runDir = await runDirOf(started, 0);
    await writeFileFixture(
      path.join(runDir, 'output', 'analysis.json'),
      JSON.stringify({
        schema_version: 1,
        engine: 'flamingo_dlt',
        raw_text: ANALYSIS_TEXT,
        raw_records: [],
        fields: { tempo_bpm: 74, key: 'F# minor' },
        warnings: ['BPM and key values from Music Flamingo are estimates.'],
      }),
    );
    await writeFileFixture(
      path.join(runDir, 'manifest.json'),
      JSON.stringify({
        run_id: path.basename(runDir),
        engine: 'flamingo_dlt',
        status: 'completed',
      }),
    );
    finish(0);
    await waitForStages(2);
    const renderJob = await jobAt(started, 1);
    expect(renderJob.engine).toBe('ace_step');
    // Byte for byte: the caption is the analysis text itself, not a summary.
    expect(renderJob.prompt).toBe(ANALYSIS_TEXT);
    expect(path.basename(started[1].jobFile)).toBe('job.json');
    const notes = await fs.readFile(path.join(runDir, 'render-notes.txt'), 'utf8');
    expect(notes).toContain('Flamingo description, copied verbatim');
    expect(notes).toContain('estimates');
  });

  it('trims a too-long description to the engine limit and reports the cut', async () => {
    const media = await configuredMedia();
    const started: StartedStage[] = [];
    const long = `${'A'.repeat(500)}${'B'.repeat(120)}`;
    const { handler, finish, waitForStages } = toolFor(media, started, []);
    const source = await writeFileFixture(path.join(root, 'long.mp3'), 'fake mp3 bytes');
    const words = await writeFileFixture(path.join(root, 'words2.txt'), 'Second set of words.');
    await handler(
      { lyrics: 'agent', lyrics_path: words, replicate: true, source_audio_path: source },
      TOOL_CONTEXT,
    );
    const runDir = await runDirOf(started, 0);
    await writeFileFixture(
      path.join(runDir, 'output', 'analysis.json'),
      JSON.stringify({
        engine: 'flamingo_dlt',
        raw_text: long,
        raw_records: [],
        fields: {},
        warnings: [],
      }),
    );
    await writeFileFixture(
      path.join(runDir, 'manifest.json'),
      JSON.stringify({ run_id: path.basename(runDir), status: 'completed' }),
    );
    finish(0);
    await waitForStages(2);
    const renderJob = await jobAt(started, 1);
    expect((renderJob.prompt as string).length).toBe(512);
    const notes = await fs.readFile(path.join(runDir, 'render-notes.txt'), 'utf8');
    expect(notes).toContain("over the engine's 512");
    expect(notes).toContain('BBBB');
  });

  it('copies an OGG voice source into the run input folder for analysis', async () => {
    const media = await configuredMedia();
    const started: StartedStage[] = [];
    const { handler } = toolFor(media, started, []);
    const source = await writeFileFixture(path.join(root, 'voice.ogg'), 'fake ogg bytes');
    await handler(
      {
        lyrics: 'agent',
        lyrics_path: await writeFileFixture(path.join(root, 'voice-lyrics.txt'), 'Words.'),
        replicate: true,
        source_audio_path: source,
      },
      TOOL_CONTEXT,
    );
    const analysisJob = await jobAt(started, 0);
    const copiedSource = (analysisJob.inputs as Record<string, string>).source_audio_path as string;
    expect(copiedSource).toContain(path.join('input', 'source-audio.ogg'));
    expect(await fs.readFile(copiedSource, 'utf8')).toBe('fake ogg bytes');
  });

  it('writes Flamingo\u2019s lyric text verbatim when the analysis has any', async () => {
    const media = await configuredMedia();
    const started: StartedStage[] = [];
    const { handler, finish, waitForStages } = toolFor(media, started, []);
    const source = await writeFileFixture(path.join(root, 'song.mp3'), 'fake mp3 bytes');
    const lyricsPath = path.join(root, 'chosen-lyrics.txt');
    await handler(
      { lyrics: 'analysis', lyrics_path: lyricsPath, replicate: true, source_audio_path: source },
      TOOL_CONTEXT,
    );
    const runDir = await runDirOf(started, 0);
    await writeFileFixture(
      path.join(runDir, 'output', 'analysis.json'),
      JSON.stringify({
        engine: 'flamingo_dlt',
        raw_text: `A minor-key ballad. Lyrics: ${'first line\nsecond line'}`,
        raw_records: [],
        fields: { lyrics: 'first line\nsecond line' },
        warnings: [],
      }),
    );
    await writeFileFixture(
      path.join(runDir, 'manifest.json'),
      JSON.stringify({ run_id: path.basename(runDir), status: 'completed' }),
    );
    finish(0);
    await waitForStages(2);
    const renderJob = await jobAt(started, 1);
    const sung = (renderJob.inputs as Record<string, string>).lyrics_path;
    expect(await fs.readFile(sung, 'utf8')).toContain('first line\nsecond line');
    const notes = await fs.readFile(path.join(runDir, 'render-notes.txt'), 'utf8');
    expect(notes).toContain('unverified');
  });

  it('fails closed when the analysis returned no lyric text, rendering nothing', async () => {
    const media = await configuredMedia();
    const started: StartedStage[] = [];
    const logs: string[] = [];
    const { handler, finish, waitForLog, waitForLeaseRelease } = toolFor(media, started, logs);
    const source = await writeFileFixture(path.join(root, 'instrumental.mp3'), 'fake mp3 bytes');
    await handler(
      {
        lyrics: 'analysis',
        lyrics_path: path.join(root, 'lyrics.txt'),
        style: 'A cover of the source.',
        source_audio_path: source,
      },
      TOOL_CONTEXT,
    );
    const runDir = await runDirOf(started, 0);
    await writeFileFixture(
      path.join(runDir, 'output', 'analysis.json'),
      JSON.stringify({
        engine: 'flamingo_dlt',
        raw_text: 'A string swell over rain.',
        fields: {},
        warnings: [],
      }),
    );
    await writeFileFixture(
      path.join(runDir, 'manifest.json'),
      JSON.stringify({ run_id: path.basename(runDir), status: 'completed' }),
    );
    finish(0);
    await waitForLog('was not started');
    await waitForLeaseRelease();
    expect(started).toHaveLength(1);
    expect(logs.join(' ')).toContain('was not started');
    expect(logs.join(' ')).toContain('returned no lyric text');
    await expect(fs.readFile(path.join(root, 'lease.json'), 'utf8')).rejects.toThrow(/ENOENT/);
  });

  it('keeps the whitespace of Flamingo text and of its lyric text unchanged', async () => {
    const media = await configuredMedia();
    const started: StartedStage[] = [];
    const { handler, finish, waitForStages } = toolFor(media, started, []);
    const source = await writeFileFixture(path.join(root, 'keep.mp3'), 'fake mp3 bytes');
    await handler(
      {
        lyrics: 'analysis',
        lyrics_path: path.join(root, 'lyrics.txt'),
        replicate: true,
        source_audio_path: source,
      },
      TOOL_CONTEXT,
    );
    const runDir = await runDirOf(started, 0);
    // Leading spaces, a blank line and a trailing newline: all of it is the
    // analysis text, so all of it must survive into what the engine is given.
    const rawText =
      '  A minor-key ballad, breathy vocal on the chorus.\n\nLyrics: first line\nsecond line\n\n';
    await writeFileFixture(
      path.join(runDir, 'output', 'analysis.json'),
      JSON.stringify({
        engine: 'flamingo_dlt',
        raw_text: rawText,
        raw_records: [],
        fields: {},
        warnings: [],
      }),
    );
    await writeFileFixture(
      path.join(runDir, 'manifest.json'),
      JSON.stringify({ run_id: path.basename(runDir), status: 'completed' }),
    );
    finish(0);
    await waitForStages(2);
    const renderJob = await jobAt(started, 1);
    expect(renderJob.prompt).toBe(rawText);
    const sung = (renderJob.inputs as Record<string, string>).lyrics_path;
    expect(await fs.readFile(sung, 'utf8')).toBe('first line\nsecond line');
  });
  it('removes only vocal sentences for SA3 and reports them in the manifest notice', async () => {
    const media = await configuredMedia();
    const started: StartedStage[] = [];
    const { handler, finish, waitForStages } = toolFor(media, started, []);
    const source = await writeFileFixture(path.join(root, 'instrumental.mp3'), 'fake mp3 bytes');
    await handler({ lyrics: 'none', replicate: true, source_audio_path: source }, TOOL_CONTEXT);
    const runDir = await runDirOf(started, 0);
    const rawText =
      '  A soft piano motif carries the first verse.\n' +
      'A breathy singer sings “stay close to me.”\n' +
      'The low strings lift into a warm crescendo.';
    await writeFileFixture(
      path.join(runDir, 'output', 'analysis.json'),
      JSON.stringify({ engine: 'flamingo_dlt', raw_text: rawText, fields: {}, warnings: [] }),
    );
    await writeFileFixture(
      path.join(runDir, 'manifest.json'),
      JSON.stringify({ run_id: path.basename(runDir), status: 'completed' }),
    );
    finish(0);
    await waitForStages(2);
    const renderJob = await jobAt(started, 1);
    const expectedKept =
      '  A soft piano motif carries the first verse.\n' +
      'The low strings lift into a warm crescendo.';
    expect(renderJob.engine).toBe('stable_audio');
    expect(renderJob.prompt).toBe(`${expectedKept} instrumental music throughout`);
    const reports = renderJob.tool_reports as string[];
    expect(reports).toContain(
      'Stable Audio 3 has no hard prompt length limit; the caption was not trimmed.',
    );
    expect(
      reports.some((report) => report.includes('A breathy singer sings “stay close to me.”')),
    ).toBe(true);
    await writeFileFixture(
      path.join(runDir, 'manifest.json'),
      JSON.stringify({
        run_id: path.basename(runDir),
        engine: 'stable_audio',
        status: 'completed',
        tool_reports: reports,
      }),
    );
    const notice = await mediaOutcomeNotice(runDir);
    expect(notice.lines.filter((line) => line.includes('A breathy singer sings'))).toHaveLength(1);
  });
});

describe('generate_music: an audio-only source gets its length from ffprobe', () => {
  it('probes without the video rule and names the source-derived length in the result', async () => {
    const media = await configuredMedia();
    const started: StartedStage[] = [];
    // The real ffprobe answer for an audio-only MP3, captured on this PC with
    // the probe's own argv. It carries no video stream, which is exactly what
    // the old video-only probe refused with a view_video error.
    const mp3Run: RunFfmpeg = async () => ({
      code: 0,
      stdout: JSON.stringify({
        programs: [],
        stream_groups: [],
        streams: [{ codec_type: 'audio', duration: '334.725805' }],
        format: { duration: '334.725805' },
      }),
      stderr: '',
    });
    const { handler } = toolFor(media, started, [], (file, tools) =>
      defaultProbeDuration(file, tools, mp3Run),
    );
    const source = await writeFileFixture(path.join(root, 'honey-bee.mp3'), 'fake mp3 bytes');
    const sung = await writeFileFixture(path.join(root, 'honey-words.txt'), 'Sung words.');
    const text = (await handler(
      { lyrics: 'agent', lyrics_path: sung, replicate: true, source_audio_path: source },
      TOOL_CONTEXT,
    )) as string;
    expect(text).toContain('length taken from the source (335 s)');
    expect(text).not.toContain('view_video');
    // The same point the fixed-30 tests reach: the analysis stage is started
    // by the time the tool answers.
    expect(path.basename(started[0].jobFile)).toBe('job.analyze.json');
  });
});

describe('generate_music: what the analysis supplies for tempo and key', () => {
  /** A finished analysis, with the fields the render stage reads. */
  async function finishAnalysis(
    runDir: string,
    fields: Record<string, unknown>,
    rawText = 'A minor-key ballad, fingerpicked guitar.',
  ): Promise<void> {
    await writeFileFixture(
      path.join(runDir, 'output', 'analysis.json'),
      JSON.stringify({
        schema_version: 1,
        engine: 'flamingo_dlt',
        raw_text: rawText,
        raw_records: [],
        fields,
        warnings: [],
      }),
    );
    await writeFileFixture(
      path.join(runDir, 'manifest.json'),
      JSON.stringify({ run_id: path.basename(runDir), status: 'completed' }),
    );
  }

  it('rounds a fractional analysed tempo and normalises the analysed key, and never reads structure as a time signature', async () => {
    const media = await configuredMedia();
    const started: StartedStage[] = [];
    const { handler, finish, waitForStages } = toolFor(media, started, []);
    const source = await writeFileFixture(path.join(root, 'round.mp3'), 'fake mp3 bytes');
    const sung = await writeFileFixture(path.join(root, 'round-words.txt'), 'Words.');
    await handler(
      { lyrics: 'agent', lyrics_path: sung, replicate: true, source_audio_path: source },
      TOOL_CONTEXT,
    );
    const runDir = await runDirOf(started, 0);
    await finishAnalysis(runDir, {
      tempo_bpm: 74.5,
      key: 'f#MINOR',
      structure: 'verse-chorus-verse-outro',
    });
    finish(0);
    await waitForStages(2);
    const ace = (await jobAt(started, 1)).ace as Record<string, unknown>;
    expect(ace.bpm).toBe(75);
    expect(ace.keyscale).toBe('F# minor');
    expect(ace.timesignature).toBe('');
    const notes = await fs.readFile(path.join(runDir, 'render-notes.txt'), 'utf8');
    expect(notes).toContain(
      'Tempo 75 BPM: from this run’s Music Flamingo analysis, which reports estimates.',
    );
    expect(notes).toContain(
      'Key F# minor: from this run’s Music Flamingo analysis, which reports estimates.',
    );
    expect(notes).toContain('Time signature: automatic, nothing was given.');
  });

  it('drops an analysed tempo outside 30-300, names it in the notes, and renders anyway', async () => {
    const media = await configuredMedia();
    const started: StartedStage[] = [];
    const { handler, finish, waitForStages } = toolFor(media, started, []);
    const source = await writeFileFixture(path.join(root, 'far.mp3'), 'fake mp3 bytes');
    const sung = await writeFileFixture(path.join(root, 'far-words.txt'), 'Words.');
    await handler(
      { lyrics: 'agent', lyrics_path: sung, replicate: true, source_audio_path: source },
      TOOL_CONTEXT,
    );
    const runDir = await runDirOf(started, 0);
    await finishAnalysis(runDir, { tempo_bpm: 400 });
    finish(0);
    await waitForStages(2);
    const ace = (await jobAt(started, 1)).ace as Record<string, unknown>;
    expect(ace.bpm).toBeNull();
    const notes = await fs.readFile(path.join(runDir, 'render-notes.txt'), 'utf8');
    expect(notes).toContain(
      'Tempo: automatic; the analysed 400 BPM is outside 30-300 and was ignored.',
    );
    expect(notes).not.toContain('Tempo: automatic, nothing was given.');
  });

  it('names an analysed key the parser cannot read instead of calling it nothing was given', async () => {
    const media = await configuredMedia();
    const started: StartedStage[] = [];
    const { handler, finish, waitForStages } = toolFor(media, started, []);
    const source = await writeFileFixture(path.join(root, 'badkey.mp3'), 'fake mp3 bytes');
    const sung = await writeFileFixture(path.join(root, 'badkey-words.txt'), 'Words.');
    await handler(
      { lyrics: 'agent', lyrics_path: sung, replicate: true, source_audio_path: source },
      TOOL_CONTEXT,
    );
    const runDir = await runDirOf(started, 0);
    await finishAnalysis(runDir, { tempo_bpm: 96, key: 'H major' });
    finish(0);
    await waitForStages(2);
    const ace = (await jobAt(started, 1)).ace as Record<string, unknown>;
    expect(ace.bpm).toBe(96);
    expect(ace.keyscale).toBe('');
    const notes = await fs.readFile(path.join(runDir, 'render-notes.txt'), 'utf8');
    expect(notes).toContain(
      'Key: automatic; the analysed key "H major" is not a note letter A-G, an optional # or b, ' +
        'then the word major or minor, and was ignored.',
    );
  });

  it('an explicit argument beats the analysis for the same field', async () => {
    const media = await configuredMedia();
    const started: StartedStage[] = [];
    const { handler, finish, waitForStages } = toolFor(media, started, []);
    const source = await writeFileFixture(path.join(root, 'override.mp3'), 'fake mp3 bytes');
    const sung = await writeFileFixture(path.join(root, 'override-words.txt'), 'Words.');
    await handler(
      {
        lyrics: 'agent',
        lyrics_path: sung,
        replicate: true,
        source_audio_path: source,
        bpm: 136,
        key: 'D major',
        time_signature: '6',
      },
      TOOL_CONTEXT,
    );
    const runDir = await runDirOf(started, 0);
    await finishAnalysis(runDir, { tempo_bpm: 74.5, key: 'f#minor' });
    finish(0);
    await waitForStages(2);
    const ace = (await jobAt(started, 1)).ace as Record<string, unknown>;
    expect(ace.bpm).toBe(136);
    expect(ace.keyscale).toBe('D major');
    expect(ace.timesignature).toBe('6');
    const notes = await fs.readFile(path.join(runDir, 'render-notes.txt'), 'utf8');
    expect(notes).toContain('Tempo 136 BPM: from the bpm argument.');
    expect(notes).toContain('Key D major: from the key argument.');
    expect(notes).toContain('Time signature 6/8: from the time_signature argument.');
  });

  it('adds the tempo sentence after the instrumental note of a replicated Stable Audio caption', async () => {
    const media = await configuredMedia();
    const started: StartedStage[] = [];
    const { handler, finish, waitForStages } = toolFor(media, started, []);
    const source = await writeFileFixture(path.join(root, 'sa3-tempo.mp3'), 'fake mp3 bytes');
    await handler(
      { lyrics: 'none', replicate: true, source_audio_path: source, bpm: 136, key: 'C minor' },
      TOOL_CONTEXT,
    );
    const runDir = await runDirOf(started, 0);
    const rawText =
      '  A soft piano motif carries the first verse.\n' +
      'A breathy singer sings “stay close to me.”\n' +
      'The low strings lift into a warm crescendo.';
    await finishAnalysis(runDir, {}, rawText);
    finish(0);
    await waitForStages(2);
    const renderJob = await jobAt(started, 1);
    const expectedKept =
      '  A soft piano motif carries the first verse.\n' +
      'The low strings lift into a warm crescendo.';
    expect(renderJob.engine).toBe('stable_audio');
    expect(renderJob.prompt).toBe(
      `${expectedKept} instrumental music throughout 136 BPM, C minor.`,
    );
    const reports = renderJob.tool_reports as string[];
    expect(
      reports.some(
        (report) =>
          report.includes('136 BPM, C minor.') && report.includes('no dedicated settings'),
      ),
    ).toBe(true);
  });

  it('appends the analysed tempo and key to a Stable Audio prompt when no argument was given', async () => {
    const media = await configuredMedia();
    const started: StartedStage[] = [];
    const { handler, finish, waitForStages } = toolFor(media, started, []);
    const source = await writeFileFixture(path.join(root, 'sa3-analysis.mp3'), 'fake mp3 bytes');
    await handler({ lyrics: 'none', replicate: true, source_audio_path: source }, TOOL_CONTEXT);
    const runDir = await runDirOf(started, 0);
    await finishAnalysis(runDir, { tempo_bpm: 74.5, key: 'f#minor' }, 'A soft piano motif.');
    finish(0);
    await waitForStages(2);
    const renderJob = await jobAt(started, 1);
    expect(renderJob.engine).toBe('stable_audio');
    expect(renderJob.prompt).toBe(
      'A soft piano motif. instrumental music throughout 75 BPM, F# minor.',
    );
    const reports = renderJob.tool_reports as string[];
    expect(
      reports.some(
        (report) =>
          report.includes('75 BPM, F# minor.') && report.includes('no dedicated settings'),
      ),
    ).toBe(true);
  });

  it('writes an asked-for time signature as a meter, after the analysed values', async () => {
    const media = await configuredMedia();
    const started: StartedStage[] = [];
    const { handler, finish, waitForStages } = toolFor(media, started, []);
    const source = await writeFileFixture(path.join(root, 'sa3-meter.mp3'), 'fake mp3 bytes');
    await handler(
      { lyrics: 'none', replicate: true, source_audio_path: source, time_signature: '3' },
      TOOL_CONTEXT,
    );
    const runDir = await runDirOf(started, 0);
    await finishAnalysis(runDir, { tempo_bpm: 74.5, key: 'f#minor' }, 'A soft piano motif.');
    finish(0);
    await waitForStages(2);
    const renderJob = await jobAt(started, 1);
    expect(renderJob.prompt).toBe(
      'A soft piano motif. instrumental music throughout 75 BPM, F# minor, 3/4.',
    );
  });

  it('names the argument and the analysis in the immediate result when a source is being analysed', async () => {
    const media = await configuredMedia();
    const started: StartedStage[] = [];
    const { handler } = toolFor(media, started, []);
    const source = await writeFileFixture(path.join(root, 'result-line.mp3'), 'fake mp3 bytes');
    const text = (await handler(
      { lyrics: 'none', style: 'Ambient bed.', source_audio_path: source, bpm: 136 },
      TOOL_CONTEXT,
    )) as string;
    expect(text.split('\n')).toContain(
      'Tempo and key from your arguments: bpm 136; anything else comes from this run’s analysis, ' +
        'or the engine decides.',
    );
    expect(path.basename(started[0].jobFile)).toBe('job.analyze.json');
  });
});

describe('mediaLyrics: the text is copied, not rewritten', () => {
  it('uses ACE’s 512-character ceiling and leaves SA3 captions untrimmed', () => {
    const rawText = 'x'.repeat(520);
    const analysis = { rawText, fields: {}, warnings: [] };
    const ace = flamingoCaption(analysis, 'ace_standalone');
    expect(ace.text).toBe('x'.repeat(512));
    expect(ace.reports[0]).toContain("over the engine's 512");

    const sa3 = flamingoCaption(analysis, 'comfyui_sa3');
    expect(sa3.text).toBe(`${rawText} instrumental music throughout`);
    expect(sa3.reports).toContain(
      'Stable Audio 3 has no hard prompt length limit; the caption was not trimmed.',
    );
  });

  it('keeps leading spaces and a trailing newline of supplied lyrics', async () => {
    const file = await writeFileFixture(
      path.join(root, 'words-ws.txt'),
      '  One two three, four five six.\n\n',
    );
    const resolved = await resolveSuppliedLyrics(file, 'user', root);
    expect(resolved.text).toBe('  One two three, four five six.\n\n');
    expect(resolved.path).toBe(file); // nothing was cut, so the user's file is the path
    expect(resolved.reports).toEqual([]);
  });

  it('refuses lyrics that are only whitespace', async () => {
    const file = await writeFileFixture(path.join(root, 'blank.txt'), '  \n');
    await expect(resolveSuppliedLyrics(file, 'user', root)).rejects.toThrow(/is empty/);
  });

  it('writes the cut text out when supplied lyrics are over the ceiling', async () => {
    const file = await writeFileFixture(
      path.join(root, 'long-lyrics.txt'),
      `${'A'.repeat(4_096)}BBBB`,
    );
    const inputDir = path.join(root, 'run-input');
    await fs.mkdir(inputDir, { recursive: true });
    const resolved = await resolveSuppliedLyrics(file, 'user', inputDir);
    // The worker reads inputs.lyrics_path verbatim, so the cut has to be a file
    // (BL-094): the report says the tail was cut, and the engine must not get it.
    expect(resolved.path).toBe(path.join(inputDir, 'lyrics.trimmed.txt'));
    expect(resolved.text).toBe('A'.repeat(4_096));
    expect(await fs.readFile(resolved.path, 'utf8')).toBe('A'.repeat(4_096));
    expect(await fs.readFile(file, 'utf8')).toBe(`${'A'.repeat(4_096)}BBBB`);
    expect(resolved.reports[0]).toContain('the last 4 were cut');
    expect(resolved.reports[1]).toContain('was left unchanged');
  });

  it('cuts an over-limit lyric text and says how much was cut', async () => {
    const target = path.join(root, 'cut-lyrics.txt');
    const report = await writeLyricsFile(target, `${'A'.repeat(4_096)}BBBB`);
    expect(await fs.readFile(target, 'utf8')).toBe('A'.repeat(4_096));
    expect(report).toContain("was 4100 characters, over the engine's 4096");
    expect(report).toContain('the last 4 were cut');
  });
});
