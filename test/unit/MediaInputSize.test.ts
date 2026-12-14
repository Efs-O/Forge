/**
 * The still-shape read a video run makes of its own input (F-11, 2026-12-14): a
 * 1024x1024 card animated into a 1344x768 clip came back reframed with no word
 * about it. Nothing in Forge resizes the still — the engine reconciles the two —
 * so the tool cannot promise a framing; it can measure both sizes and say what
 * the shipped graph will do with them.
 */
import { describe, expect, it } from 'vitest';
import { aspectMismatchNote, probePictureSize } from '../../src/tools/media/mediaInputSize';
import type { RunFfmpeg } from '../../src/tools/videoExtract';

const TOOLS = { ffmpeg: '/bin/ffmpeg', ffprobe: '/bin/ffprobe' };

function probeRun(stdout: string, code = 0): RunFfmpeg {
  return async () => ({ code, stdout, stderr: '' });
}

describe('probePictureSize', () => {
  it('reads the picture size and asks ffprobe for the video stream alone', async () => {
    const calls: { bin: string; argv: string[] }[] = [];
    const run: RunFfmpeg = async (bin, argv) => {
      calls.push({ bin, argv });
      // `-select_streams v:0` means ffprobe answers with the one video stream,
      // audio and all: this is what the real probe hands back for a clip file.
      return {
        code: 0,
        stdout: JSON.stringify({ streams: [{ codec_type: 'video', width: 1024, height: 1024 }] }),
        stderr: '',
      };
    };
    expect(await probePictureSize(TOOLS, '/run/input/source-still.png', run)).toEqual({
      width: 1024,
      height: 1024,
    });
    expect(calls[0].bin).toBe('/bin/ffprobe');
    expect(calls[0].argv).toContain('v:0');
    expect(calls[0].argv).toContain('stream=width,height');
  });

  for (const [name, stdout, code] of [
    ['a non-zero exit', '{"streams":[]}', 1],
    ['unparseable output', 'not json', 0],
    ['no streams', '{"streams":[]}', 0],
    ['a stream without a size', '{"streams":[{"codec_type":"video"}]}', 0],
  ] as const) {
    it(`answers undefined for ${name}, not an error`, async () => {
      // A still this could not measure is not a reason to refuse a render the
      // engine would have accepted: the probe only ever feeds a warning.
      expect(
        await probePictureSize(TOOLS, '/run/input/source-still.png', probeRun(stdout, code)),
      ).toBeUndefined();
    });
  }

  it('answers undefined for an empty path without spawning anything', async () => {
    let spawned = 0;
    const run: RunFfmpeg = async () => {
      spawned += 1;
      return { code: 0, stdout: '{}', stderr: '' };
    };
    expect(await probePictureSize(TOOLS, '   ', run)).toBeUndefined();
    expect(spawned).toBe(0);
  });

  it('swallows a probe that throws', async () => {
    const run: RunFfmpeg = async () => {
      throw new Error('ffprobe is not on this machine');
    };
    expect(await probePictureSize(TOOLS, '/run/input/source-still.png', run)).toBeUndefined();
  });
});

describe('aspectMismatchNote', () => {
  const LTX =
    'the shipped graph scales your still so its longer side is 1536 px (lanczos, aspect kept) and generates the clip at 1344x768';

  it('says nothing when the still is already the clip', () => {
    expect(
      aspectMismatchNote({ width: 1344, height: 768 }, { width: 1344, height: 768 }, LTX),
    ).toBeUndefined();
  });

  it('names both sizes and what reconciles them when the shapes differ', () => {
    const note = aspectMismatchNote(
      { width: 1024, height: 1024 },
      { width: 1344, height: 768 },
      LTX,
    );
    expect(note).toContain('Aspect mismatch: the still is 1024x1024 and the clip is 1344x768');
    expect(note).toContain('Nothing in Forge cropped or padded your still');
    expect(note).toContain('scales your still so its longer side is 1536 px');
    expect(note).toContain('the framing in the clip will not be the framing in the still');
    expect(note).toContain(
      'Pass a still with the clip’s shape, or set width/height to the still’s',
    );
  });

  it('says a same-shape difference is only a scale, not a reframe', () => {
    const note = aspectMismatchNote(
      { width: 1024, height: 512 },
      { width: 1344, height: 672 },
      LTX,
    );
    expect(note).toContain('the same shape, so the engine scales it to fill the clip');
    expect(note).not.toContain('Aspect mismatch');
  });
});
