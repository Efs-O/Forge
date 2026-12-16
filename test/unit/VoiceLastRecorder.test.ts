import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceLastRecorder } from '../../src/voice/VoiceLastRecorder';
import { getLogger } from '../../src/util/logger';

/**
 * The insurance copy (VOICE_FIXES_BATCH_PLAN item 1 + Claude review fixes 1
 * and 4): concurrent keeps leave a complete pair from ONE run, and a source
 * file that was never created keeps nothing silently.
 */

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-voice-last-unit-'));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

async function sourceFile(name: string, content: string): Promise<string> {
  const file = path.join(dir, name);
  await fs.writeFile(file, content);
  return file;
}

describe('VoiceLastRecorder', () => {
  /**
   * The blocker: two dictations finishing at once used to write the SAME temp
   * names, so the kept pair could mix two runs (or fail on Windows). Each call
   * now gets its own temp suffix, and the instance serializes its keeps, so
   * the final pair is complete and from a single run.
   */
  it('two concurrent keeps leave a complete pair from one run', async () => {
    const recorder = new VoiceLastRecorder(dir);
    const a = await sourceFile('a.wav', 'AAAA-run-one');
    const b = await sourceFile('b.wav', 'BBBB-run-two');
    await Promise.all([
      recorder.keep(a, { transcript: 'run-one', audio_ms: 10 }),
      recorder.keep(b, { transcript: 'run-two', audio_ms: 20 }),
    ]);
    const kept = await fs.readFile(path.join(dir, 'record.wav'), 'utf8');
    const meta = JSON.parse(await fs.readFile(path.join(dir, 'last.json'), 'utf8')) as {
      transcript: string;
      audio_ms: number;
    };
    // Both files are COMPLETE (never a torn mix), and they belong to the SAME
    // run: the transcript and the audio bytes agree on which keep won.
    if (kept === 'AAAA-run-one') {
      expect(meta).toMatchObject({ transcript: 'run-one', audio_ms: 10 });
    } else {
      expect(kept).toBe('BBBB-run-two');
      expect(meta).toMatchObject({ transcript: 'run-two', audio_ms: 20 });
    }
    // No temp files survive: exactly the pair remains.
    expect((await fs.readdir(dir)).sort()).toEqual(['a.wav', 'b.wav', 'last.json', 'record.wav']);
  });

  /**
   * Finding 1 + 2 (Claude revalidation): the sidebar and the Telegram bridge
   * each own an INSTANCE, so serialization must be shared by every recorder
   * pointing at one directory — and the per-call temp names must still keep
   * two instances from writing the same temp file. ONE recorder would pass on
   * serialization alone, so this test uses TWO.
   */
  it('two recorder instances on one dir leave a complete pair from one run', async () => {
    const a = await sourceFile('a.wav', 'AAAA-run-one');
    const b = await sourceFile('b.wav', 'BBBB-run-two');
    const sidebarLike = new VoiceLastRecorder(dir);
    const bridgeLike = new VoiceLastRecorder(dir);
    await Promise.all([
      sidebarLike.keep(a, { transcript: 'run-one', audio_ms: 10 }),
      bridgeLike.keep(b, { transcript: 'run-two', audio_ms: 20 }),
    ]);
    const kept = await fs.readFile(path.join(dir, 'record.wav'), 'utf8');
    const meta = JSON.parse(await fs.readFile(path.join(dir, 'last.json'), 'utf8')) as {
      transcript: string;
      audio_ms: number;
    };
    // Audio and JSON come from the SAME run: the markers agree.
    if (kept === 'AAAA-run-one') {
      expect(meta).toMatchObject({ transcript: 'run-one', audio_ms: 10 });
    } else {
      expect(kept).toBe('BBBB-run-two');
      expect(meta).toMatchObject({ transcript: 'run-two', audio_ms: 20 });
    }
    // No .tmp file survives from either instance.
    expect((await fs.readdir(dir)).sort()).toEqual(['a.wav', 'b.wav', 'last.json', 'record.wav']);
  });

  it('a source file that was never created keeps nothing, silently', async () => {
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
    const recorder = new VoiceLastRecorder(dir);
    // A tap so short that ffmpeg never wrote its target: the path does not exist.
    await recorder.keep(path.join(dir, 'never-written.wav'), { outcome: 'rejected' });
    expect(warn).not.toHaveBeenCalled();
    await expect(fs.access(path.join(dir, 'record.wav'))).rejects.toThrow();
    await expect(fs.access(path.join(dir, 'last.json'))).rejects.toThrow();
    warn.mockRestore();
  });
});
