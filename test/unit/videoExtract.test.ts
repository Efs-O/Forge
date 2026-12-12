import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ExecCommandError } from '../../src/util/processSpawn';
import {
  computeScale,
  resolveWindow,
  extractFrames,
  FfmpegMissingError,
  frameArgv,
  frameCountFor,
  frameTimes,
  MAX_VIDEO_FRAMES_BYTES,
  probeMediaDuration,
  probeVideo,
  resolveFfmpeg,
  tailOf,
  type FfmpegTools,
  type RunFfmpeg,
  type VideoOptions,
  type VideoProbe,
} from '../../src/tools/videoExtract';
import { defaultProbeDuration } from '../../src/tools/media/mediaToolDeps';

const EXE = process.platform === 'win32' ? '.exe' : '';
const tempDirs: string[] = [];

function makeFakeInstall(options: { ffprobe?: boolean } = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-ffmpeg-'));
  tempDirs.push(dir);
  fs.writeFileSync(path.join(dir, `ffmpeg${EXE}`), '');
  if (options.ffprobe !== false) fs.writeFileSync(path.join(dir, `ffprobe${EXE}`), '');
  return dir;
}

/** Records every invocation so tests can assert on argv, the real contract. */
function fakeRunner(
  reply: { code?: number; stdout?: string; stderr?: string } = {},
): RunFfmpeg & { calls: { bin: string; argv: string[] }[] } {
  const calls: { bin: string; argv: string[] }[] = [];
  const runner: RunFfmpeg = async (bin, argv, _opts) => {
    calls.push({ bin, argv });
    return { code: reply.code ?? 0, stdout: reply.stdout ?? '', stderr: reply.stderr ?? '' };
  };
  return Object.assign(runner, { calls });
}

const TOOLS: FfmpegTools = { ffmpeg: '/fake/ffmpeg', ffprobe: '/fake/ffprobe' };

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('resolveFfmpeg', () => {
  it('prefers an explicitly configured path over PATH', () => {
    const configured = makeFakeInstall();
    const onPath = makeFakeInstall();
    const previous = process.env['PATH'];
    process.env['PATH'] = onPath;
    try {
      const resolved = resolveFfmpeg(path.join(configured, `ffmpeg${EXE}`));
      expect(resolved.ffmpeg).toBe(path.join(configured, `ffmpeg${EXE}`));
      expect(resolved.ffprobe).toBe(path.join(configured, `ffprobe${EXE}`));
    } finally {
      process.env['PATH'] = previous;
    }
  });

  it('falls back to PATH when no path is configured', () => {
    const dir = makeFakeInstall();
    const previous = process.env['PATH'];
    process.env['PATH'] = dir;
    try {
      expect(resolveFfmpeg().ffmpeg).toBe(path.join(dir, `ffmpeg${EXE}`));
      expect(resolveFfmpeg('').ffmpeg).toBe(path.join(dir, `ffmpeg${EXE}`));
    } finally {
      process.env['PATH'] = previous;
    }
  });

  it('rejects a configured path that does not exist', () => {
    expect(() => resolveFfmpeg(path.join(os.tmpdir(), 'forge-no-such-ffmpeg'))).toThrow(
      FfmpegMissingError,
    );
  });

  it('rejects an ffmpeg with no ffprobe beside it', () => {
    const dir = makeFakeInstall({ ffprobe: false });
    expect(() => resolveFfmpeg(path.join(dir, `ffmpeg${EXE}`))).toThrow(FfmpegMissingError);
  });

  it('skips a PATH entry whose ffmpeg has no sibling ffprobe', () => {
    const broken = makeFakeInstall({ ffprobe: false });
    const good = makeFakeInstall();
    const previous = process.env['PATH'];
    process.env['PATH'] = [broken, good].join(path.delimiter);
    try {
      expect(resolveFfmpeg().ffmpeg).toBe(path.join(good, `ffmpeg${EXE}`));
    } finally {
      process.env['PATH'] = previous;
    }
  });

  it('throws the typed error when ffmpeg is nowhere, and names the fix', () => {
    const previous = process.env['PATH'];
    const previousLocal = process.env['LOCALAPPDATA'];
    process.env['PATH'] = path.join(os.tmpdir(), 'forge-empty-path-dir');
    process.env['LOCALAPPDATA'] = path.join(os.tmpdir(), 'forge-empty-localappdata');
    try {
      expect(() => resolveFfmpeg()).toThrow(FfmpegMissingError);
      expect(() => resolveFfmpeg()).toThrow(/video\.ffmpeg_path/);
    } finally {
      process.env['PATH'] = previous;
      if (previousLocal === undefined) delete process.env['LOCALAPPDATA'];
      else process.env['LOCALAPPDATA'] = previousLocal;
    }
  });

  it('resolves a bare configured command name through PATH, the media.ffmpeg default', () => {
    const dir = makeFakeInstall();
    const previous = process.env['PATH'];
    process.env['PATH'] = dir;
    try {
      const resolved = resolveFfmpeg('ffmpeg', 'media.ffmpeg');
      expect(resolved.ffmpeg).toBe(path.join(dir, `ffmpeg${EXE}`));
      expect(resolved.ffprobe).toBe(path.join(dir, `ffprobe${EXE}`));
    } finally {
      process.env['PATH'] = previous;
    }
  });

  it.runIf(process.platform === 'win32')(
    'uses a bare configured name ending in .exe as-is on Windows',
    () => {
      const dir = makeFakeInstall();
      const previous = process.env['PATH'];
      process.env['PATH'] = dir;
      try {
        expect(resolveFfmpeg('ffmpeg.exe', 'media.ffmpeg').ffmpeg).toBe(
          path.join(dir, 'ffmpeg.exe'),
        );
      } finally {
        process.env['PATH'] = previous;
      }
    },
  );

  it('refuses a bare configured command name that is nowhere, naming the key and PATH', () => {
    const previous = process.env['PATH'];
    const previousLocal = process.env['LOCALAPPDATA'];
    process.env['PATH'] = path.join(os.tmpdir(), 'forge-empty-path-dir');
    process.env['LOCALAPPDATA'] = path.join(os.tmpdir(), 'forge-empty-localappdata');
    try {
      expect(() => resolveFfmpeg('ffmpeg', 'media.ffmpeg')).toThrow(FfmpegMissingError);
      expect(() => resolveFfmpeg('ffmpeg', 'media.ffmpeg')).toThrow(
        /Configured media\.ffmpeg "ffmpeg" was not found: searched PATH/,
      );
    } finally {
      process.env['PATH'] = previous;
      if (previousLocal === undefined) delete process.env['LOCALAPPDATA'];
      else process.env['LOCALAPPDATA'] = previousLocal;
    }
  });

  it('names the config key it was given in the missing-file detail, and ffmpeg path when given none', () => {
    const missing = path.join(os.tmpdir(), 'forge-no-such-ffmpeg-bin');
    expect(() => resolveFfmpeg(missing, 'media.ffmpeg')).toThrow(
      `Configured media.ffmpeg does not exist: ${missing}.`,
    );
    expect(() => resolveFfmpeg(missing)).toThrow(/Configured ffmpeg path does not exist: /);
  });
});

describe('probeVideo', () => {
  const videoAndAudio = JSON.stringify({
    streams: [
      { codec_type: 'video', width: 1920, height: 1088, duration: '5.041000' },
      { codec_type: 'audio' },
    ],
    format: { duration: '5.045000' },
  });

  it('asks ffprobe for JSON, not a stderr banner', async () => {
    const run = fakeRunner({ stdout: videoAndAudio });
    await probeVideo(TOOLS, '/clips/ss01.mp4', undefined, run);
    expect(run.calls).toHaveLength(1);
    expect(run.calls[0]?.bin).toBe('/fake/ffprobe');
    expect(run.calls[0]?.argv).toContain('-of');
    expect(run.calls[0]?.argv).toContain('json');
    expect(run.calls[0]?.argv.at(-1)).toBe('/clips/ss01.mp4');
  });

  it('reads dimensions, duration and audio presence in one call', async () => {
    const probe = await probeVideo(
      TOOLS,
      '/clips/ss01.mp4',
      undefined,
      fakeRunner({ stdout: videoAndAudio }),
    );
    expect(probe).toEqual({
      durationSeconds: 5.045,
      width: 1920,
      height: 1088,
      hasAudio: true,
    });
  });

  it('reports hasAudio false when the container carries no audio stream', async () => {
    const stdout = JSON.stringify({
      streams: [{ codec_type: 'video', width: 640, height: 360 }],
      format: { duration: '3.900000' },
    });
    const probe = await probeVideo(TOOLS, '/clips/mute.mp4', undefined, fakeRunner({ stdout }));
    expect(probe.hasAudio).toBe(false);
    expect(probe.durationSeconds).toBeCloseTo(3.9);
  });

  it('prefers container duration, which MP4 streams routinely omit', async () => {
    const stdout = JSON.stringify({
      streams: [{ codec_type: 'video', width: 640, height: 360 }],
      format: { duration: '7.200000' },
    });
    const probe = await probeVideo(TOOLS, '/clips/a.mp4', undefined, fakeRunner({ stdout }));
    expect(probe.durationSeconds).toBeCloseTo(7.2);
  });

  it('falls back to stream duration when the container has none', async () => {
    const stdout = JSON.stringify({
      streams: [{ codec_type: 'video', width: 640, height: 360, duration: '2.500000' }],
      format: {},
    });
    const probe = await probeVideo(TOOLS, '/clips/a.mkv', undefined, fakeRunner({ stdout }));
    expect(probe.durationSeconds).toBeCloseTo(2.5);
  });

  it('refuses a file with no video stream and points at view_image', async () => {
    const stdout = JSON.stringify({
      streams: [{ codec_type: 'audio' }],
      format: { duration: '5.0' },
    });
    await expect(
      probeVideo(TOOLS, '/clips/a.wav', undefined, fakeRunner({ stdout })),
    ).rejects.toThrow(/view_image/);
  });

  it('surfaces a non-zero ffprobe exit rather than swallowing it', async () => {
    const run = fakeRunner({ code: 1, stderr: 'Invalid data found when processing input' });
    await expect(probeVideo(TOOLS, '/clips/notes.txt', undefined, run)).rejects.toThrow(
      /Invalid data found/,
    );
  });

  it('rejects unparseable ffprobe output instead of guessing', async () => {
    await expect(
      probeVideo(TOOLS, '/clips/a.mp4', undefined, fakeRunner({ stdout: 'not json' })),
    ).rejects.toThrow(/not JSON/);
  });

  it('rejects a clip whose duration cannot be determined', async () => {
    const stdout = JSON.stringify({
      streams: [{ codec_type: 'video', width: 640, height: 360 }],
      format: {},
    });
    await expect(
      probeVideo(TOOLS, '/clips/trunc.mp4', undefined, fakeRunner({ stdout })),
    ).rejects.toThrow(/duration/);
  });
});

/** Real ffprobe answer for an audio-only MP3, captured on this PC with probeVideo's argv. */
const REAL_MP3_JSON = JSON.stringify({
  programs: [],
  stream_groups: [],
  streams: [{ codec_type: 'audio', duration: '334.725805' }],
  format: { duration: '334.725805' },
});

/**
 * `toThrow(new Error(text))` compares the whole message, not a fragment, so
 * each pin below is the complete text a `view_video` user sees. Added before
 * the `probeMediaDuration` refactor; they must pass before and after it.
 */
describe('probeVideo message texts are pinned', () => {
  it('the Error form compares whole messages, so these pins are full-string', async () => {
    const longer = probeVideo(
      TOOLS,
      '/clips/a.mp4',
      undefined,
      fakeRunner({ stdout: 'not json', code: 0 }),
    );
    await expect(longer).rejects.toThrow(
      new Error('view_video: ffprobe returned output that is not JSON for a.mp4.'),
    );
    await expect(
      probeVideo(TOOLS, '/clips/a.mp4', undefined, fakeRunner({ stdout: 'not json' })),
    ).rejects.not.toThrow(new Error('view_video: ffprobe returned output that is not JSON.'));
  });

  it('refuses an audio-only file with the exact no-video-stream text', async () => {
    await expect(
      probeVideo(TOOLS, '/music/song.mp3', undefined, fakeRunner({ stdout: REAL_MP3_JSON })),
    ).rejects.toThrow(
      new Error('view_video: song.mp3 contains no video stream. Use view_image for still images.'),
    );
  });

  it('reports a non-zero ffprobe exit with the exact unreadable-file text', async () => {
    await expect(
      probeVideo(
        TOOLS,
        '/clips/notes.txt',
        undefined,
        fakeRunner({ code: 1, stderr: 'Invalid data found when processing input' }),
      ),
    ).rejects.toThrow(
      new Error(
        'view_video: ffprobe could not read notes.txt — it may not be a video file. Invalid data found when processing input',
      ),
    );
  });

  it('reports non-JSON ffprobe output with the exact not-JSON text', async () => {
    await expect(
      probeVideo(TOOLS, '/clips/a.mp4', undefined, fakeRunner({ stdout: 'not json' })),
    ).rejects.toThrow(new Error('view_video: ffprobe returned output that is not JSON for a.mp4.'));
  });

  it('refuses an empty path with the exact missing-path text', async () => {
    await expect(probeVideo(TOOLS, '   ', undefined, fakeRunner())).rejects.toThrow(
      new Error('view_video: probeVideo requires a file path.'),
    );
  });
});

/** Real ffprobe answer for a 2-second FLAC sine, captured on this PC with probeVideo's argv. */
const REAL_FLAC_JSON = JSON.stringify({
  programs: [],
  stream_groups: [],
  streams: [{ codec_type: 'audio', duration: '2.000000' }],
  format: { duration: '2.000000' },
});

describe('probeMediaDuration and defaultProbeDuration', () => {
  it('reads an audio-only mp3 length that probeVideo refuses (acceptance 1)', async () => {
    expect(
      await defaultProbeDuration('/music/song.mp3', TOOLS, fakeRunner({ stdout: REAL_MP3_JSON })),
    ).toBe(334.725805);
  });

  it('reads an audio-only flac length (acceptance 2)', async () => {
    expect(
      await defaultProbeDuration('/music/sine.flac', TOOLS, fakeRunner({ stdout: REAL_FLAC_JSON })),
    ).toBe(2);
  });

  it('falls back to the audio stream duration when the container reports none (acceptance 3)', async () => {
    const stdout = JSON.stringify({
      programs: [],
      stream_groups: [],
      streams: [{ codec_type: 'audio', duration: '12.500000' }],
      format: {},
    });
    expect(await probeMediaDuration(TOOLS, '/music/a.wav', fakeRunner({ stdout }))).toBe(12.5);
  });

  it('answers undefined, not an error, when nothing reports a duration (acceptance 3)', async () => {
    const stdout = JSON.stringify({
      programs: [],
      stream_groups: [],
      streams: [{ codec_type: 'audio' }, { codec_type: 'audio', duration: 'N/A' }],
      format: {},
    });
    expect(
      await probeMediaDuration(TOOLS, '/music/live.ogg', fakeRunner({ stdout })),
    ).toBeUndefined();
  });

  it('treats zero and negative durations as absent (acceptance 3)', async () => {
    const stdout = JSON.stringify({
      programs: [],
      stream_groups: [],
      streams: [
        { codec_type: 'audio', duration: '0.000000' },
        { codec_type: 'audio', duration: '-1' },
      ],
      format: {},
    });
    expect(await probeMediaDuration(TOOLS, '/music/a.aac', fakeRunner({ stdout }))).toBeUndefined();
  });

  it('prefers the audio stream over a leading cover-art video stream (acceptance 3b)', async () => {
    const stdout = JSON.stringify({
      programs: [],
      stream_groups: [],
      streams: [
        { codec_type: 'video', width: 360, height: 360, duration: '0.04' },
        { codec_type: 'audio', duration: '26.35' },
      ],
      format: {},
    });
    expect(await probeMediaDuration(TOOLS, '/music/cover.mp3', fakeRunner({ stdout }))).toBe(26.35);
  });

  it('takes the longest stream duration when no audio stream has one', async () => {
    const stdout = JSON.stringify({
      programs: [],
      stream_groups: [],
      streams: [
        { codec_type: 'video', width: 1920, height: 1080, duration: '30.000000' },
        { codec_type: 'audio', duration: 'N/A' },
      ],
      format: {},
    });
    expect(await probeMediaDuration(TOOLS, '/clips/a.mp4', fakeRunner({ stdout }))).toBe(30);
  });

  it('surfaces a non-zero ffprobe exit with its own text, naming the file and stderr tail (acceptance 4)', async () => {
    await expect(
      probeMediaDuration(
        TOOLS,
        '/music/song.mp3',
        fakeRunner({ code: 1, stderr: 'Invalid data found when processing input' }),
      ),
    ).rejects.toThrow(
      new Error(
        'media: ffprobe could not read song.mp3 — it may not be an audio or video file. Invalid data found when processing input',
      ),
    );
  });

  it('rejects unparseable ffprobe output with its own text (acceptance 4)', async () => {
    await expect(
      probeMediaDuration(TOOLS, '/music/song.mp3', fakeRunner({ stdout: 'not json' })),
    ).rejects.toThrow(new Error('media: ffprobe returned output that is not JSON for song.mp3.'));
  });

  it('requires a file path, with its own text', async () => {
    await expect(probeMediaDuration(TOOLS, '  ')).rejects.toThrow(
      new Error('media: a file path is required to read its duration.'),
    );
  });

  it('asks ffprobe the same argv probeVideo asks, so both read the same fields', async () => {
    const run = fakeRunner({ stdout: REAL_MP3_JSON });
    await probeMediaDuration(TOOLS, '/music/song.mp3', run);
    const videoRun = fakeRunner({ stdout: REAL_MP3_JSON });
    await expect(probeVideo(TOOLS, '/music/song.mp3', undefined, videoRun)).rejects.toThrow(Error);
    expect(run.calls[0]?.argv).toEqual(videoRun.calls[0]?.argv);
  });

  it('maps a missing ffprobe to the same FfmpegMissingError probeVideo throws', async () => {
    const missing: RunFfmpeg = async () => {
      throw new ExecCommandError('missing_executable', '/fake/ffprobe', 'no such file');
    };
    const [fromDuration, fromVideo] = await Promise.all([
      probeMediaDuration(TOOLS, '/music/song.mp3', missing).catch((error: unknown) => error),
      probeVideo(TOOLS, '/clips/a.mp4', undefined, missing).catch((error: unknown) => error),
    ]);
    expect(fromDuration).toBeInstanceOf(FfmpegMissingError);
    expect(String(fromDuration)).toBe(String(fromVideo));
  });
});

describe('tailOf', () => {
  it('returns short stderr unchanged', () => {
    expect(tailOf('  boom  ')).toBe('boom');
  });

  it('keeps the tail, which is where ffmpeg puts the actual error', () => {
    const long = `${'x'.repeat(500)}THE-REAL-ERROR`;
    const tail = tailOf(long, 100);
    expect(tail).toContain('THE-REAL-ERROR');
    expect(tail.length).toBeLessThanOrEqual(101);
  });
});

describe('frameCountFor', () => {
  it.each([
    { duration: 2, ceiling: 26, requested: undefined, expected: 4 },
    { duration: 4, ceiling: 26, requested: undefined, expected: 4 },
    { duration: 7, ceiling: 26, requested: undefined, expected: 7 },
    { duration: 30, ceiling: 26, requested: undefined, expected: 10 },
    { duration: 120, ceiling: 26, requested: undefined, expected: 10 },
    { duration: 30, ceiling: 6, requested: undefined, expected: 6 },
    { duration: 30, ceiling: 26, requested: 20, expected: 20 },
  ])(
    'selects $expected frames for a $duration-second clip with ceiling $ceiling and request $requested',
    ({ duration, ceiling, requested, expected }) => {
      expect(frameCountFor(duration, ceiling, requested)).toBe(expected);
    },
  );

  it('keeps the existing three-frame floor for clips of one second or less', () => {
    expect(frameCountFor(1, 8)).toBe(3);
    expect(frameCountFor(0.4, 8)).toBe(3);
  });

  it('honours the cap, including a cap below the minimum', () => {
    expect(frameCountFor(300, 8)).toBe(8);
    expect(frameCountFor(300, 2)).toBe(2);
    expect(frameCountFor(1, 1)).toBe(1);
  });

  // A caller's explicit count wins over the default duration-based count.
  it('honours explicit requests over the duration heuristic', () => {
    expect(frameCountFor(7, 8)).toBe(7);
    expect(frameCountFor(7, 8, 6)).toBe(6);
    expect(frameCountFor(7, 8, 8)).toBe(8);
    expect(frameCountFor(2, 8, 8)).toBe(8);
    expect(frameCountFor(9, 8, 2)).toBe(2);
  });

  it('still refuses to exceed the configured ceiling', () => {
    expect(frameCountFor(11, 8, 40)).toBe(8);
    expect(frameCountFor(11, 3, 10)).toBe(3);
  });
});

describe('frameTimes', () => {
  it('samples slice centres, not boundaries', () => {
    expect(frameTimes(0, 10, 4)).toEqual([1.25, 3.75, 6.25, 8.75]);
  });

  it('never lands on the very first or very last instant', () => {
    const times = frameTimes(0, 6, 3);
    expect(times[0]).toBeGreaterThan(0);
    expect(times.at(-1)).toBeLessThan(6);
  });

  it('clamps against the end guard on a clip shorter than the guard', () => {
    for (const time of frameTimes(0, 0.1, 3)) {
      expect(time).toBeGreaterThanOrEqual(0);
      expect(time).toBeLessThanOrEqual(0.1);
    }
  });

  it('returns times in ascending order', () => {
    const times = frameTimes(0, 11, 5);
    expect([...times].sort((a, b) => a - b)).toEqual(times);
  });
});

describe('computeScale', () => {
  it('leaves a source that already fits alone', () => {
    expect(computeScale(568, 320, 640)).toBeUndefined();
    expect(computeScale(640, 360, 640)).toBeUndefined();
  });

  it('fits the longest edge to the cap, preserving aspect', () => {
    expect(computeScale(1920, 1088, 640)).toEqual({ width: 640, height: 362 });
  });

  it('scales portrait video by its height', () => {
    expect(computeScale(1080, 1920, 640)).toEqual({ width: 360, height: 640 });
  });

  it('produces even dimensions', () => {
    const scaled = computeScale(1920, 1088, 384);
    expect(scaled?.width ?? 0).toBe(384);
    expect((scaled?.height ?? 1) % 2).toBe(0);
  });
});

const OPTIONS: VideoOptions = {
  maxFrames: 8,
  frameMaxDimension: 640,
  frameQuality: 3,
  maxDurationSeconds: 30,
};

const PROBE_HD: VideoProbe = {
  durationSeconds: 5,
  width: 1920,
  height: 1088,
  hasAudio: true,
};

describe('frameArgv', () => {
  it('seeks before the input so ffmpeg jumps instead of decoding forward', () => {
    const argv = frameArgv('/clips/a.mp4', 1.25, '/tmp/f.jpg', PROBE_HD, OPTIONS);
    expect(argv.indexOf('-ss')).toBeLessThan(argv.indexOf('-i'));
    expect(argv[argv.indexOf('-ss') + 1]).toBe('1.250');
  });

  it('never inherits stdin, the shape behind the upstream Windows hang', () => {
    expect(frameArgv('/clips/a.mp4', 1, '/tmp/f.jpg', PROBE_HD, OPTIONS)).toContain('-nostdin');
  });

  it('passes the configured quality and writes a single frame', () => {
    const argv = frameArgv('/clips/a.mp4', 1, '/tmp/f.jpg', PROBE_HD, {
      ...OPTIONS,
      frameQuality: 5,
    });
    expect(argv[argv.indexOf('-q:v') + 1]).toBe('5');
    expect(argv[argv.indexOf('-frames:v') + 1]).toBe('1');
    expect(argv.at(-1)).toBe('/tmp/f.jpg');
  });

  it('downscales to the configured dimension', () => {
    const argv = frameArgv('/clips/a.mp4', 1, '/tmp/f.jpg', PROBE_HD, OPTIONS);
    expect(argv[argv.indexOf('-vf') + 1]).toBe('scale=640:362:flags=lanczos');
  });

  it('omits the scale filter entirely when the source already fits', () => {
    const small: VideoProbe = { durationSeconds: 4, width: 568, height: 320, hasAudio: false };
    expect(frameArgv('/clips/a.mp4', 1, '/tmp/f.jpg', small, OPTIONS)).not.toContain('-vf');
  });
});

/** Runner that also writes the JPEG ffmpeg would have written. */
function fakeFrameRunner(
  bytes = Buffer.from([0xff, 0xd8, 0xff, 0xdb]),
): RunFfmpeg & { calls: { bin: string; argv: string[] }[] } {
  const calls: { bin: string; argv: string[] }[] = [];
  const runner: RunFfmpeg = async (bin, argv, _opts) => {
    calls.push({ bin, argv });
    fs.writeFileSync(String(argv.at(-1)), bytes);
    return { code: 0, stdout: '', stderr: '' };
  };
  return Object.assign(runner, { calls });
}

describe('extractFrames', () => {
  it('returns ordered frames with their timestamps', async () => {
    const result = await extractFrames(
      TOOLS,
      '/clips/a.mp4',
      PROBE_HD,
      OPTIONS,
      undefined,
      fakeFrameRunner(),
    );
    expect(result.frames).toHaveLength(5);
    expect(result.frames.map((frame) => frame.timeSeconds)).toEqual(frameTimes(0, 5, 5));
    expect(result.frames[0]?.jpegBase64).toBe(
      Buffer.from([0xff, 0xd8, 0xff, 0xdb]).toString('base64'),
    );
    expect(result.probe).toBe(PROBE_HD);
  });

  it('honours a lowered max_frames', async () => {
    const probe: VideoProbe = { ...PROBE_HD, durationSeconds: 30 };
    const result = await extractFrames(
      TOOLS,
      '/clips/a.mp4',
      probe,
      { ...OPTIONS, maxFrames: 2 },
      undefined,
      fakeFrameRunner(),
    );
    expect(result.frames).toHaveLength(2);
  });

  it('removes the temp directory after success', async () => {
    const run = fakeFrameRunner();
    await extractFrames(TOOLS, '/clips/a.mp4', PROBE_HD, OPTIONS, undefined, run);
    const dir = path.dirname(String(run.calls[0]?.argv.at(-1)));
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('removes the temp directory after failure too', async () => {
    let dir = '';
    const run: RunFfmpeg = async (_bin, argv) => {
      dir = path.dirname(String(argv.at(-1)));
      return { code: 1, stdout: '', stderr: 'decoder blew up' };
    };
    await expect(
      extractFrames(TOOLS, '/clips/a.mp4', PROBE_HD, OPTIONS, undefined, run),
    ).rejects.toThrow(/decoder blew up/);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('rejects a clip longer than the configured limit, and says how to change it', async () => {
    const probe: VideoProbe = { ...PROBE_HD, durationSeconds: 120 };
    await expect(
      extractFrames(TOOLS, '/clips/long.mp4', probe, OPTIONS, undefined, fakeFrameRunner()),
    ).rejects.toThrow(/max_duration_seconds/);
  });

  it('propagates the abort signal to every ffmpeg call', async () => {
    const seen: (AbortSignal | undefined)[] = [];
    const controller = new AbortController();
    const run: RunFfmpeg = async (_bin, argv, opts) => {
      seen.push(opts.signal);
      fs.writeFileSync(String(argv.at(-1)), Buffer.from([0xff, 0xd8]));
      return { code: 0, stdout: '', stderr: '' };
    };
    await extractFrames(TOOLS, '/clips/a.mp4', PROBE_HD, OPTIONS, controller.signal, run);
    expect(seen).toHaveLength(5);
    expect(seen.every((signal) => signal === controller.signal)).toBe(true);
  });

  it('fails loudly rather than returning a truncated frame set', async () => {
    const huge = Buffer.alloc(MAX_VIDEO_FRAMES_BYTES + 1);
    await expect(
      extractFrames(TOOLS, '/clips/a.mp4', PROBE_HD, OPTIONS, undefined, fakeFrameRunner(huge)),
    ).rejects.toThrow(/frame_max_dimension/);
  });

  it('reports a silent ffmpeg that exits zero without writing a frame', async () => {
    const run: RunFfmpeg = async () => ({ code: 0, stdout: '', stderr: '' });
    await expect(
      extractFrames(TOOLS, '/clips/a.mp4', PROBE_HD, OPTIONS, undefined, run),
    ).rejects.toThrow(/wrote no frame/);
  });
});

const FULL_PROBE: VideoProbe = {
  durationSeconds: 11,
  width: 1920,
  height: 1088,
  hasAudio: true,
};

const BASE: VideoOptions = {
  maxFrames: 26,
  frameMaxDimension: 640,
  frameQuality: 3,
  maxDurationSeconds: 30,
};

describe('resolveWindow', () => {
  it('defaults to the whole clip and reports it as unwindowed', () => {
    expect(resolveWindow(FULL_PROBE, BASE)).toEqual({
      startSeconds: 0,
      endSeconds: 11,
      isWindowed: false,
    });
  });

  it('honours a requested slice', () => {
    expect(resolveWindow(FULL_PROBE, { ...BASE, startSeconds: 8, endSeconds: 11 })).toEqual({
      startSeconds: 8,
      endSeconds: 11,
      isWindowed: true,
    });
  });

  it('treats a start alone as "from here to the end"', () => {
    expect(resolveWindow(FULL_PROBE, { ...BASE, startSeconds: 4 })).toMatchObject({
      startSeconds: 4,
      endSeconds: 11,
      isWindowed: true,
    });
  });

  it('clamps an end past the clip rather than failing the call', () => {
    expect(resolveWindow(FULL_PROBE, { ...BASE, startSeconds: 8, endSeconds: 999 })).toEqual({
      startSeconds: 8,
      endSeconds: 11,
      isWindowed: true,
    });
  });

  it('rejects a start past the end of the clip, naming the real length', () => {
    expect(() => resolveWindow(FULL_PROBE, { ...BASE, startSeconds: 30 })).toThrow(/11\.0s/);
  });

  it('rejects an inverted or empty window', () => {
    expect(() => resolveWindow(FULL_PROBE, { ...BASE, startSeconds: 8, endSeconds: 4 })).toThrow(
      /must be greater than/,
    );
    expect(() => resolveWindow(FULL_PROBE, { ...BASE, startSeconds: 5, endSeconds: 5 })).toThrow(
      /must be greater than/,
    );
  });

  it('rejects a negative start', () => {
    expect(() => resolveWindow(FULL_PROBE, { ...BASE, startSeconds: -1 })).toThrow(/negative/);
  });
});

describe('frameTimes with a window', () => {
  it('samples only inside the window', () => {
    for (const time of frameTimes(8, 11, 4)) {
      expect(time).toBeGreaterThanOrEqual(8);
      expect(time).toBeLessThanOrEqual(11);
    }
  });

  it('spreads centres across the window, not the clip', () => {
    expect(frameTimes(8, 12, 4)).toEqual([8.5, 9.5, 10.5, 11.5]);
  });
});

describe('windowed extraction', () => {
  it('concentrates frames on the requested slice', async () => {
    const run = fakeFrameRunner();
    const result = await extractFrames(
      TOOLS,
      '/clips/a.mp4',
      FULL_PROBE,
      { ...BASE, startSeconds: 8, endSeconds: 11, requestedFrames: 4 },
      undefined,
      run,
    );
    expect(result.frames).toHaveLength(4);
    for (const frame of result.frames) {
      expect(frame.timeSeconds).toBeGreaterThanOrEqual(8);
      expect(frame.timeSeconds).toBeLessThanOrEqual(11);
    }
  });

  it('measures the duration limit against the window, so a window unlocks a long clip', async () => {
    const longClip: VideoProbe = { ...FULL_PROBE, durationSeconds: 600 };
    await expect(
      extractFrames(TOOLS, '/clips/long.mp4', longClip, BASE, undefined, fakeFrameRunner()),
    ).rejects.toThrow(/exceeds the 30s limit/);

    const windowed = await extractFrames(
      TOOLS,
      '/clips/long.mp4',
      longClip,
      { ...BASE, startSeconds: 100, endSeconds: 110 },
      undefined,
      fakeFrameRunner(),
    );
    expect(windowed.frames.length).toBeGreaterThan(0);
  });

  it('tells the caller to narrow the window when the limit bites', async () => {
    const longClip: VideoProbe = { ...FULL_PROBE, durationSeconds: 600 };
    await expect(
      extractFrames(TOOLS, '/clips/long.mp4', longClip, BASE, undefined, fakeFrameRunner()),
    ).rejects.toThrow(/start_seconds\/end_seconds/);
  });

  it('derives the default frame count from the window, not the clip', async () => {
    const longClip: VideoProbe = { ...FULL_PROBE, durationSeconds: 600 };
    const result = await extractFrames(
      TOOLS,
      '/clips/long.mp4',
      longClip,
      { ...BASE, startSeconds: 0, endSeconds: 25 },
      undefined,
      fakeFrameRunner(),
    );
    expect(result.frames).toHaveLength(10); // The one-per-second default reaches its 10-frame limit.
  });
});

describe('frame_max_dimension reaches ffmpeg', () => {
  it('scales to a raised per-call dimension', () => {
    const argv = frameArgv('/clips/a.mp4', 1, '/tmp/f.jpg', FULL_PROBE, {
      ...BASE,
      frameMaxDimension: 1024,
    });
    expect(argv[argv.indexOf('-vf') + 1]).toBe('scale=1024:580:flags=lanczos');
  });
});
