/**
 * Sidebar dictation, host side (SIDEBAR_VOICE_INPUT_PLAN.md AC1-6, AC8,
 * AC10-13, AC15). Fake ffmpeg child, fake runner, fake timers only — no
 * sleeps, no model, no GPU, no network.
 */
import { EventEmitter } from 'events';
import * as fsSync from 'fs';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { removeTreeWhenFree } from '../support/removeTempTree';

const registered = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());
vi.mock('../../src/monitor/MonitorPanel', () => ({ MonitorPanel: { createOrShow: vi.fn() } }));
vi.mock('../../src/sidebar/modelManager/ModelManagerPanel', () => ({
  ModelManagerPanel: { createOrShow: vi.fn() },
}));
// The shared vscode stub has no command registry, and the AC13 command test
// needs to run a registered handler back.
vi.mock('vscode', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vscode')>();
  return {
    ...actual,
    commands: {
      ...actual.commands,
      registerCommand: (name: string, handler: (...args: unknown[]) => unknown) => {
        registered.set(name, handler);
        return { dispose: () => undefined };
      },
    },
  };
});

import {
  SidebarVoiceService,
  type SidebarVoiceServiceOptions,
} from '../../src/sidebar/voice/SidebarVoiceService';
import { SharedWhisperRunnerService } from '../../src/voice/SharedWhisperRunner';
import {
  PRIVACY_BLOCK_MESSAGE,
  enumerateAudioDevices,
  parseAudioDevices,
} from '../../src/sidebar/voice/SidebarVoiceRecorder';
import { FfmpegMissingError } from '../../src/tools/ffmpegLocate';
import { registerSidebarCommands } from '../../src/vscode/sidebarCommands';
import { FakeWhisperRunner } from '../support/FakeWhisperRunner';
import { testConfig } from '../support/configFixture';
import { passthroughNormalize } from '../support/voiceNormalize';
import { silentPcmWav } from '../support/silentPcmWav';
import { getLogger } from '../../src/util/logger';
import type { ForgeConfig } from '../../src/config/types';
import type { HostToWebview } from '../../src/sidebar/messageBridge';
import type { VoiceAuditEvent } from '../../src/voice/VoiceAudit';
import type { ChildProcess } from 'child_process';

/** A dshow child stand-in: `q` exits it unless `ignoreQ`, and it writes its target. */
class FakeChild extends EventEmitter {
  readonly writes: string[] = [];
  readonly stderr = Object.assign(new EventEmitter(), { setEncoding: () => undefined });
  readonly stdout = Object.assign(new EventEmitter(), { setEncoding: () => undefined });
  exitCode: number | null = null;
  killed = false;
  ignoreQ = false;
  // An EventEmitter so the recorder's stdin 'error' listener (FIX-7) has a home.
  readonly stdin = Object.assign(new EventEmitter(), {
    write: (data: string): boolean => {
      this.writes.push(data);
      if (data.includes('q') && !this.ignoreQ) {
        this.exitCode = 0;
        this.emit('close', 0);
      }
      return true;
    },
    end: (): undefined => undefined,
  });
  constructor(targetPath: string) {
    super();
    fsSync.writeFileSync(targetPath, 'RIFFfake');
  }
  kill(): boolean {
    this.killed = true;
    queueMicrotask(() => this.emit('close', null));
    return true;
  }
}

function voiceConfig(overrides: Record<string, unknown> = {}): ForgeConfig {
  return testConfig({
    voice: {
      enabled: true,
      whisper_model: 'model.bin',
      whisper_binary: 'whisper-cli.exe',
      language: 'auto',
      bias_prompt: '',
      trim_silence: true,
      ...overrides,
    },
  });
}

interface Harness {
  service: SidebarVoiceService;
  posts: HostToWebview[];
  auditRows: VoiceAuditEvent[];
  runner: FakeWhisperRunner;
  children: FakeChild[];
  spawnArgs: string[][];
  enumerateDevices: ReturnType<typeof vi.fn>;
  activityCalls: () => number;
}

let baseDir: string;
/** The voice-last insurance dir; the owner's real ~/.forge/voice-last stays untouched. */
let lastDir: string;

function harness(config: ForgeConfig, extra: Partial<SidebarVoiceServiceOptions> = {}): Harness {
  const posts: HostToWebview[] = [];
  const auditRows: VoiceAuditEvent[] = [];
  const runner = new FakeWhisperRunner({ kind: 'text', text: 'restart the backend' });
  const children: FakeChild[] = [];
  const spawnArgs: string[][] = [];
  const enumerateDevices = vi.fn(async () => ['Microphone (BY-V)']);
  let activityCalls = 0;
  const service = new SidebarVoiceService({
    getConfig: () => config,
    post: (msg) => {
      posts.push(msg);
    },
    activeConversationId: () => 'c1',
    shared: {
      resolve: async () => ({
        runner,
        withActivity: async (op: () => Promise<unknown>) => {
          activityCalls += 1;
          return await op();
        },
      }),
    } as never,
    auditSink: { write: (event) => auditRows.push(event) },
    normalize: async (operation, source) => {
      const target = operation.reserve('normalized.wav');
      await fs.writeFile(target, `normalized from ${source.path}`);
      return await operation.adopt(target, 'audio/wav');
    },
    resolveFfmpegFn: () => ({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' }),
    spawnFn: ((_binary: string, args: string[]) => {
      spawnArgs.push(args);
      const child = new FakeChild(args[args.length - 1] ?? 'record.wav');
      children.push(child);
      return child as unknown as ChildProcess;
    }) as never,
    enumerateDevicesFn: enumerateDevices as never,
    operationBaseDir: baseDir,
    voiceLastDir: lastDir,
    ...extra,
  });
  return {
    service,
    posts,
    auditRows,
    runner,
    children,
    spawnArgs,
    enumerateDevices,
    activityCalls: () => activityCalls,
  };
}

/** The voiceState posts, oldest first. */
function states(
  posts: HostToWebview[],
): Array<{ conversationId: string; state: string; error?: string }> {
  return posts
    .filter(
      (msg): msg is Extract<HostToWebview, { type: 'voiceState' }> => msg.type === 'voiceState',
    )
    .map((msg) => ({
      conversationId: msg.conversationId,
      state: msg.state,
      ...(msg.error ? { error: msg.error } : {}),
    }));
}

// FIX-1 (validator HIGH-1): voiceEnabledFor is win32-only, so every host voice
// test pins the platform — the 3-OS CI matrix must not change the verdict.
const realPlatform = process.platform;

beforeEach(async () => {
  vi.useFakeTimers();
  registered.clear();
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-voice-test-'));
  lastDir = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-voice-last-'));
});

afterEach(async () => {
  vi.useRealTimers();
  Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
  // On a loaded runner the transcript child can still list a recording
  // directory as its working directory when teardown runs; Windows answers
  // EPERM, and the single throw used to skip the second directory too, so the
  // temp guard reported four leaked entries. Poll until the handles are gone.
  await Promise.all([removeTreeWhenFree(baseDir), removeTreeWhenFree(lastDir)]);
});

describe('AC1: a start/stop pair produces one transcript and one terminal audit row', () => {
  it('posts voiceTranscript for the conversation, removes the operation dir, audits admitted', async () => {
    const h = harness(voiceConfig());
    await h.service.voiceStart('c1');
    expect(states(h.posts)).toEqual([{ conversationId: 'c1', state: 'recording' }]);
    await vi.advanceTimersByTimeAsync(1_000);
    await h.service.voiceStop('c1');
    await vi.waitFor(() =>
      expect(h.posts.filter((msg) => msg.type === 'voiceTranscript')).toHaveLength(1),
    );
    const transcript = h.posts.find((msg) => msg.type === 'voiceTranscript');
    expect(transcript).toMatchObject({
      type: 'voiceTranscript',
      conversationId: 'c1',
      text: 'restart the backend',
    });
    // FIX-11: the sidebar path wraps normalize+transcribe in withActivity.
    expect(h.activityCalls()).toBe(1);
    expect(states(h.posts).at(-1)).toMatchObject({ conversationId: 'c1', state: 'idle' });
    // The terminal audit row: started, then admitted — never neither (Claude MEDIUM-4).
    expect(h.auditRows.map((row) => row.type)).toEqual([
      'voice_ingress_started',
      'voice_prompt_admitted',
    ]);
    expect(h.auditRows[0]).toMatchObject({ surface: 'sidebar' });
    // The operation dir is gone.
    await vi.waitFor(() => expect(fs.readdir(baseDir)).resolves.toEqual([]));
  });
});

describe('AC2: graceful stop writes q; only a wedged child is killed', () => {
  it('the child received q\\n before it exited, and nothing was killed', async () => {
    const h = harness(voiceConfig());
    await h.service.voiceStart('c1');
    await vi.advanceTimersByTimeAsync(1_000);
    await h.service.voiceStop('c1');
    expect(h.children[0]?.writes).toEqual(['q\n']);
    expect(h.children[0]?.killed).toBe(false);
    await vi.waitFor(() =>
      expect(h.posts.some((msg) => msg.type === 'voiceTranscript')).toBe(true),
    );
  });

  it('a child that ignores q is killed after the ~3 s deadline with a voiceState error', async () => {
    const h = harness(voiceConfig());
    await h.service.voiceStart('c1');
    await vi.advanceTimersByTimeAsync(1_000);
    h.children[0]!.ignoreQ = true;
    const stopping = h.service.voiceStop('c1');
    await vi.advanceTimersByTimeAsync(3_000);
    await stopping;
    expect(h.children[0]!.writes).toEqual(['q\n']);
    expect(h.children[0]!.killed).toBe(true);
    const last = states(h.posts).at(-1);
    expect(last).toMatchObject({ conversationId: 'c1', state: 'idle' });
    expect(last?.error).toContain('killed');
    // Nothing reached whisper.
    expect(h.runner.calls).toHaveLength(0);
  });
});

describe('AC3: two conversations, a rejected second start, an idempotent stop', () => {
  it('simultaneous recordings keep separate state and transcripts', async () => {
    const h = harness(voiceConfig());
    h.runner.enqueue({ kind: 'text', text: 'alpha' }, { kind: 'text', text: 'beta' });
    await h.service.voiceStart('c1');
    await h.service.voiceStart('c2');
    expect(states(h.posts)).toEqual([
      { conversationId: 'c1', state: 'recording' },
      { conversationId: 'c2', state: 'recording' },
    ]);
    // A second start for a recording conversation is refused with an error.
    await h.service.voiceStart('c1');
    expect(states(h.posts).at(-1)?.error).toContain('Already recording');
    expect(h.children).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1_000);
    await h.service.voiceStop('c1');
    // Both recordings ran simultaneously; settle the first transcript before
    // stopping the second so the shared fake runner's queue order is deterministic.
    await vi.waitFor(() =>
      expect(h.posts.filter((msg) => msg.type === 'voiceTranscript')).toHaveLength(1),
    );
    await h.service.voiceStop('c2');
    await vi.waitFor(() =>
      expect(h.posts.filter((msg) => msg.type === 'voiceTranscript')).toHaveLength(2),
    );
    const transcripts = h.posts.filter((msg) => msg.type === 'voiceTranscript');
    expect(transcripts).toEqual([
      expect.objectContaining({ conversationId: 'c1', text: 'alpha' }),
      expect.objectContaining({ conversationId: 'c2', text: 'beta' }),
    ]);
  });

  it('voiceStop for a conversation that is not recording is an idempotent no-op posting idle', async () => {
    const h = harness(voiceConfig());
    await h.service.voiceStop('c9');
    expect(states(h.posts)).toEqual([{ conversationId: 'c9', state: 'idle' }]);
    expect(h.posts.filter((msg) => msg.type === 'voiceTranscript')).toHaveLength(0);
    // And after an error, the same: stopping again is still a no-op.
    await h.service.voiceStart('c1');
    await vi.advanceTimersByTimeAsync(1_000);
    h.children[0]!.ignoreQ = true;
    const stopping = h.service.voiceStop('c1');
    await vi.advanceTimersByTimeAsync(3_000);
    await stopping;
    await h.service.voiceStop('c1');
    expect(states(h.posts).at(-1)).toMatchObject({ conversationId: 'c1', state: 'idle' });
    expect(h.posts.filter((msg) => msg.type === 'voiceTranscript')).toHaveLength(0);
  });
});

describe('AC4: max_seconds auto-stops at exactly the limit', () => {
  it('fires at N, not before N', async () => {
    const config = voiceConfig();
    (config.voice as { input?: Record<string, unknown> }).input = { max_seconds: 2 };
    const h = harness(config);
    await h.service.voiceStart('c1');
    await vi.advanceTimersByTimeAsync(1_999);
    // One millisecond short of the limit: still recording, nothing written.
    expect(h.children[0]?.writes).toEqual([]);
    expect(h.posts.filter((msg) => msg.type === 'voiceTranscript')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    // The limit itself fires the auto-stop: q went to the child.
    expect(h.children[0]?.writes).toEqual(['q\n']);
    await vi.waitFor(() =>
      expect(h.posts.filter((msg) => msg.type === 'voiceTranscript')).toHaveLength(1),
    );
  });
});

describe('AC5: device selection', () => {
  it('voice.input.device overrides enumeration', async () => {
    const config = voiceConfig();
    (config.voice as { input?: Record<string, unknown> }).input = { device: 'Mic (BY-V)' };
    const h = harness(config);
    await h.service.voiceStart('c1');
    expect(h.enumerateDevices).not.toHaveBeenCalled();
    expect(h.spawnArgs.at(-1)).toContain('audio=Mic (BY-V)');
  });

  it('without an override the first parsed audio device is used', async () => {
    const h = harness(voiceConfig());
    await h.service.voiceStart('c1');
    expect(h.enumerateDevices).toHaveBeenCalledTimes(1);
    expect(h.spawnArgs.at(-1)).toContain('audio=Microphone (BY-V)');
  });

  it('a parse failure yields a clear error, not a crash', async () => {
    const h = harness(voiceConfig(), {
      enumerateDevicesFn: (async () => []) as never,
    });
    await h.service.voiceStart('c1');
    expect(h.children).toHaveLength(0);
    const last = states(h.posts).at(-1);
    expect(last).toMatchObject({ conversationId: 'c1', state: 'idle' });
    expect(last?.error).toContain('No audio capture device');
  });

  it('parseAudioDevices accepts the (audio) tag and the header form, ignores the exit code', () => {
    const tagged = [
      '[dshow @ 000001d2b8d2c460] "Microphone (BY-V)" (audio)',
      '[dshow @ 000001d2b8d2c460] "Integrated Camera" (video)',
    ].join('\n');
    expect(parseAudioDevices(tagged)).toEqual(['Microphone (BY-V)']);
    const header = [
      'DirectShow audio devices',
      '  "Microphone (Realtek)", interface=',
      '  "Line (Realtek)", interface=',
      'DirectShow video devices',
      '  "Integrated Camera"',
    ].join('\n');
    expect(parseAudioDevices(header)).toEqual(['Microphone (Realtek)', 'Line (Realtek)']);
    expect(parseAudioDevices('garbage\nwithout any listing')).toEqual([]);
  });

  it('enumerateAudioDevices ignores a non-zero exit and parses stderr', async () => {
    const child = new FakeChild(path.join(baseDir, 'dummy'));
    const spawn = vi.fn(() => {
      queueMicrotask(() => {
        child.stderr.emit('data', '[dshow] "Microphone (BY-V)" (audio)\n[dshow] "Cam" (video)\n');
        child.exitCode = 1;
        child.emit('close', 1);
      });
      return child as unknown as ChildProcess;
    });
    const devices = await enumerateAudioDevices(
      undefined,
      () => ({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' }),
      spawn as never,
    );
    expect(devices).toEqual(['Microphone (BY-V)']);
  });
});

describe('AC8: error messages reach the UI and clear the recording state', () => {
  it('a missing ffmpeg names the fix', async () => {
    const h = harness(voiceConfig(), {
      resolveFfmpegFn: (() => {
        throw new FfmpegMissingError('Searched PATH.');
      }) as never,
    });
    await h.service.voiceStart('c1');
    const last = states(h.posts).at(-1);
    expect(last).toMatchObject({ conversationId: 'c1', state: 'idle' });
    expect(last?.error).toContain('ffmpeg');
  });

  it('the Windows privacy block maps to its own text', async () => {
    const children: FakeChild[] = [];
    const h = harness(voiceConfig(), {
      spawnFn: ((_binary: string, args: string[]) => {
        const child = new FakeChild(args[args.length - 1] ?? 'record.wav');
        children.push(child);
        queueMicrotask(() => {
          child.stderr.emit('data', 'Could not run graph (I/O error)');
          child.exitCode = 1;
          child.emit('close', 1);
        });
        return child as unknown as ChildProcess;
      }) as never,
    });
    await h.service.voiceStart('c1');
    await vi.waitFor(() => expect(states(h.posts).at(-1)?.error).toBeDefined());
    expect(states(h.posts).at(-1)).toMatchObject({
      conversationId: 'c1',
      state: 'idle',
      error: PRIVACY_BLOCK_MESSAGE,
    });
    expect(h.service.isRecording('c1')).toBe(false);
    expect(children[0]?.killed).toBe(false);
  });
});

describe('AC10: cancellation', () => {
  it('one AbortController per recording; dispose kills every child and disposes every operation', async () => {
    const h = harness(voiceConfig());
    await h.service.voiceStart('c1');
    await h.service.voiceStart('c2');
    expect(h.children).toHaveLength(2);
    // Dispose kills every child without writing q, and disposes every operation.
    h.service.dispose();
    expect(h.children.every((child) => child.killed)).toBe(true);
    expect(h.children.every((child) => child.writes.length === 0)).toBe(true);
    await vi.waitFor(() => expect(fs.readdir(baseDir)).resolves.toEqual([]));
  });

  it('a mid-transcription abort cancels whisper and posts idle, not an error', async () => {
    const h = harness(voiceConfig());
    h.runner.enqueue({ kind: 'hang' });
    await h.service.voiceStart('c1');
    await vi.advanceTimersByTimeAsync(1_000);
    await h.service.voiceStop('c1');
    await vi.waitFor(() => expect(h.runner.calls).toHaveLength(1));
    expect(states(h.posts).at(-1)).toMatchObject({ state: 'transcribing' });
    h.service.dispose();
    await vi.waitFor(() =>
      expect(
        h.posts.filter((msg) => msg.type === 'voiceState' && msg.state === 'idle'),
      ).toHaveLength(1),
    );
    expect(states(h.posts).every((row) => row.error === undefined)).toBe(true);
    expect(h.auditRows.map((row) => row.type)).toEqual([
      'voice_ingress_started',
      'voice_ingress_rejected',
    ]);
    expect(h.auditRows[1]).toMatchObject({ reason: 'cancelled' });
  });

  it('the stop path writes q before any kill, per recording', async () => {
    const h = harness(voiceConfig());
    await h.service.voiceStart('c1');
    await vi.advanceTimersByTimeAsync(1_000);
    const child = h.children[0]!;
    child.ignoreQ = true;
    const stopping = h.service.voiceStop('c1');
    await vi.advanceTimersByTimeAsync(2_999);
    expect(child.killed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    expect(child.writes[0]).toBe('q\n');
    expect(child.killed).toBe(true);
  });
});

describe('Minimum-clip guard (VOICE_FIXES_BATCH_PLAN item 3)', () => {
  it('a stop at 999 ms never calls whisper: friendly message, idle, started+too_short pair, clip kept', async () => {
    const h = harness(voiceConfig());
    await h.service.voiceStart('c1');
    // The child has not exited; the press lands one millisecond under the guard.
    await vi.advanceTimersByTimeAsync(999);
    await h.service.voiceStop('c1');
    expect(h.runner.calls).toHaveLength(0);
    expect(h.children[0]!.killed).toBe(true);
    expect(h.children[0]!.writes).toEqual([]);
    const last = states(h.posts).at(-1);
    expect(last).toMatchObject({
      conversationId: 'c1',
      state: 'idle',
      error: 'Too short to transcribe — speak a little longer.',
    });
    // The guard emits the started row itself, so the pair stays complete (Forge F2).
    expect(h.auditRows.map((row) => row.type)).toEqual([
      'voice_ingress_started',
      'voice_ingress_rejected',
    ]);
    expect(h.auditRows[1]).toMatchObject({ reason: 'too_short' });
    // The insurance copy kept the SOURCE clip: the WAV header was never finalized.
    const meta = JSON.parse(await fs.readFile(path.join(lastDir, 'last.json'), 'utf8')) as {
      outcome: string;
      reason: string;
      normalized: boolean;
      audio_ms: number;
    };
    // audio_ms pins fix 2: the duration is read once at the stop, not again
    // after abort(), so 999 ms is logged as 999 ms.
    expect(meta).toMatchObject({
      outcome: 'rejected',
      reason: 'too_short',
      normalized: false,
      audio_ms: 999,
    });
    expect((await fs.stat(path.join(lastDir, 'record.wav'))).size).toBeGreaterThan(0);
    await vi.waitFor(() => expect(fs.readdir(baseDir)).resolves.toEqual([]));
  });

  it('a stop at 1000 ms and above runs the normal path', async () => {
    const h = harness(voiceConfig());
    await h.service.voiceStart('c1');
    await vi.advanceTimersByTimeAsync(1_000);
    await h.service.voiceStop('c1');
    // Transcription is detached: wait for the runner call AND for the run to
    // settle, so its insurance copy lands before afterEach deletes lastDir.
    await vi.waitFor(() => expect(h.runner.calls).toHaveLength(1));
    await vi.waitFor(() =>
      expect(h.posts.filter((msg) => msg.type === 'voiceTranscript')).toHaveLength(1),
    );
  });

  /**
   * Claude review fix 3: the insurance copy and audit rows run BEFORE the idle
   * post. A new press on the same chat during that window has already posted
   * `recording`; the stale stop's idle must not clobber it.
   */
  it('a new press during the too-short copy keeps its recording state; the stale idle is dropped', async () => {
    const h = harness(voiceConfig());
    await h.service.voiceStart('c1');
    await vi.advanceTimersByTimeAsync(999);
    // The guard path suspends on the insurance copy; do not await it yet.
    const stopping = h.service.voiceStop('c1');
    // A new press lands on the same chat while the copy is in flight.
    await h.service.voiceStart('c1');
    await stopping;
    const voiceStates = states(h.posts).filter((msg) => msg.conversationId === 'c1');
    expect(voiceStates.map((msg) => msg.state)).toEqual(['recording', 'recording']);
    expect(h.service.isRecording('c1')).toBe(true);
    // Settle the new recording so its insurance copy lands before afterEach.
    await vi.advanceTimersByTimeAsync(1_000);
    await h.service.voiceStop('c1');
    await vi.waitFor(() =>
      expect(h.posts.filter((msg) => msg.type === 'voiceTranscript')).toHaveLength(1),
    );
  });
});

describe('Recording insurance (VOICE_FIXES_BATCH_PLAN item 1)', () => {
  /**
   * A harness whose recorder writes a real 2-second silent WAV (16 kHz mono
   * s16: 44-byte header + 32 bytes per ms) and whose normalization passes it
   * straight through, so the kept file's size is exactly checkable.
   */
  function wavHarness(): Harness {
    return harness(voiceConfig(), {
      normalize: passthroughNormalize,
      spawnFn: ((_binary: string, args: string[]) => {
        const target = args[args.length - 1] ?? 'record.wav';
        const child = new FakeChild(target);
        // FakeChild stamped 'RIFFfake'; the real fixture replaces it.
        fsSync.writeFileSync(target, silentPcmWav({ durationSeconds: 2 }));
        return child as unknown as ChildProcess;
      }) as never,
    });
  }

  it('an admitted dictation keeps a record.wav sized audio_ms × 32 + header and a parsable last.json', async () => {
    const h = wavHarness();
    await h.service.voiceStart('c1');
    await vi.advanceTimersByTimeAsync(2_000);
    await h.service.voiceStop('c1');
    await vi.waitFor(() =>
      expect(h.posts.filter((msg) => msg.type === 'voiceTranscript')).toHaveLength(1),
    );
    const stat = await fs.stat(path.join(lastDir, 'record.wav'));
    expect(stat.size).toBe(44 + 2_000 * 32);
    const meta = JSON.parse(await fs.readFile(path.join(lastDir, 'last.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    expect(meta).toMatchObject({
      audio_ms: 2_000,
      backend: 'fake',
      model: 'fake',
      language: 'auto',
      surface: 'sidebar',
      outcome: 'admitted',
      transcript: 'restart the backend',
      normalized: true,
    });
    expect(typeof meta.ts_ms).toBe('number');
  });

  it('a second dictation overwrites both files; the folder holds exactly two', async () => {
    const h = harness(voiceConfig());
    for (let i = 0; i < 2; i += 1) {
      await h.service.voiceStart('c1');
      await vi.advanceTimersByTimeAsync(1_000);
      await h.service.voiceStop('c1');
      await vi.waitFor(() =>
        expect(h.posts.filter((msg) => msg.type === 'voiceTranscript')).toHaveLength(i + 1),
      );
    }
    expect((await fs.readdir(lastDir)).sort()).toEqual(['last.json', 'record.wav']);
  });

  it('an unwritable voice-last dir never fails the dictation: warning logged, transcript flows', async () => {
    // Point the insurance dir at a FILE: mkdir fails on every outcome.
    const blocker = path.join(lastDir, 'not-a-dir');
    await fs.writeFile(blocker, 'x');
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
    const h = harness(voiceConfig(), { voiceLastDir: blocker });
    await h.service.voiceStart('c1');
    await vi.advanceTimersByTimeAsync(1_000);
    await h.service.voiceStop('c1');
    await vi.waitFor(() =>
      expect(h.posts.filter((msg) => msg.type === 'voiceTranscript')).toHaveLength(1),
    );
    expect(states(h.posts).at(-1)).toMatchObject({ state: 'idle' });
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('HTTP-400 UX (VOICE_FIXES_BATCH_PLAN item 3)', () => {
  async function runFailing(message: string): Promise<Harness> {
    const h = harness(voiceConfig());
    h.runner.enqueue({ kind: 'fail', message });
    await h.service.voiceStart('c1');
    await vi.advanceTimersByTimeAsync(1_000);
    await h.service.voiceStop('c1');
    await vi.waitFor(() => expect(states(h.posts).at(-1)?.error).toBeDefined());
    return h;
  }

  it('an stt_failed whose detail contains HTTP 400 anywhere renders the friendly line', async () => {
    // The status sits on the FIRST line: the old last-line trim would miss it.
    const h = await runFailing('HTTP 400 from whisper-server\nInvalid request body');
    const last = states(h.posts).at(-1);
    expect(last).toMatchObject({
      conversationId: 'c1',
      state: 'idle',
      error: 'Could not transcribe that clip — please try again',
    });
    expect(last?.error).not.toContain('HTTP');
    expect(last?.error).not.toContain('Invalid request');
    // The insurance copy still ran: the normalized WAV whisper heard is kept.
    const meta = JSON.parse(await fs.readFile(path.join(lastDir, 'last.json'), 'utf8')) as {
      outcome: string;
      reason: string;
      normalized: boolean;
    };
    expect(meta).toMatchObject({ outcome: 'rejected', reason: 'stt_failed', normalized: true });
    expect(await fs.readFile(path.join(lastDir, 'record.wav'), 'utf8')).toContain(
      'normalized from',
    );
  });

  it('a 500 or timeout keeps its cause detail line', async () => {
    const h = await runFailing('whisper-server HTTP 500: boom');
    const last = states(h.posts).at(-1);
    expect(last?.error).toContain('HTTP 500');
    expect(last?.error).not.toContain('please try again');
  });
});

describe('AC13: toggleDictation always toggles, in both modes', () => {
  for (const mode of ['hold', 'tap'] as const) {
    it(`toggles the visible conversation in ${mode} mode`, async () => {
      const config = voiceConfig();
      (config.voice as { input?: Record<string, unknown> }).input = { mode };
      const h = harness(config);
      h.service.toggle();
      // Wait for the child to spawn (so startedAt is set and recorder is in the
      // map) before advancing past the 1000 ms minimum-clip guard.
      await vi.waitFor(() => expect(h.children).toHaveLength(1));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.service.isRecording('c1')).toBe(true);
      h.service.toggle();
      await vi.waitFor(() =>
        expect(h.posts.filter((msg) => msg.type === 'voiceTranscript')).toHaveLength(1),
      );
      expect(h.service.isRecording('c1')).toBe(false);
    });
  }

  it('the palette command runs the provider toggle and is contributed with its description', async () => {
    const toggle = vi.fn();
    registerSidebarCommands(
      {
        extensionUri: { fsPath: 'extension' },
        subscriptions: [] as Array<{ dispose(): void }>,
      } as never,
      {
        pool: {} as never,
        sidebar: { toggleDictation: toggle, activeConversation: () => ({ id: 'c1' }) } as never,
        getConfig: () => testConfig(),
        getConfigPath: () => 'config.yaml',
        getStats: () => ({}) as never,
        getFreshStats: () => ({}) as never,
        getSecret: async () => undefined,
      },
    );
    registered.get('forge.toggleDictation')?.();
    expect(toggle).toHaveBeenCalledTimes(1);
    const pkg = JSON.parse(
      await fs.readFile(path.resolve(__dirname, '../../package.json'), 'utf8'),
    ) as { contributes: { commands: Array<{ command: string; title: string }> } };
    const entry = pkg.contributes.commands.find((cmd) => cmd.command === 'forge.toggleDictation');
    expect(entry?.title).toBe('Forge: Toggle Dictation');
    const doc = await fs.readFile(path.resolve(__dirname, '../../docs/COMMANDS.md'), 'utf8');
    expect(doc).toContain('Forge: Toggle Dictation');
    expect(doc).toContain('key-up');
  });
});

describe('FIX-1: platform independence (validator HIGH-1)', () => {
  it('off Windows the flag is false and voiceStart bails with an idle error (AC9)', async () => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    const h = harness(voiceConfig());
    await h.service.voiceStart('c1');
    expect(h.children).toHaveLength(0);
    expect(h.enumerateDevices).not.toHaveBeenCalled();
    expect(states(h.posts)).toEqual([
      {
        conversationId: 'c1',
        state: 'idle',
        error: 'Voice input is not available in this window.',
      },
    ]);
    expect(h.service.isRecording('c1')).toBe(false);
  });
});

describe('FIX-2: the start gap', () => {
  /** A harness whose device enumeration holds until the test releases it. */
  function deferredHarness(): { h: Harness; release: () => void } {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = harness(voiceConfig(), {
      enumerateDevicesFn: (async () => {
        await gate;
        return ['Microphone (BY-V)'];
      }) as never,
    });
    return { h, release };
  }

  it('a stop during a pending start cancels it: no orphan child, no transcript, idle', async () => {
    const { h, release } = deferredHarness();
    const starting = h.service.voiceStart('c1');
    // The press is live from the moment the start begins — the ring shows.
    expect(h.service.isRecording('c1')).toBe(true);
    await h.service.voiceStop('c1');
    release();
    await starting;
    expect(h.children).toHaveLength(0);
    expect(h.runner.calls).toHaveLength(0);
    expect(states(h.posts)).toEqual([
      { conversationId: 'c1', state: 'recording' },
      { conversationId: 'c1', state: 'idle' },
    ]);
    await vi.waitFor(() => expect(fs.readdir(baseDir)).resolves.toEqual([]));
  });

  it('a double start is rejected with the current state and the error; only ONE child spawns', async () => {
    const { h, release } = deferredHarness();
    const starting = h.service.voiceStart('c1');
    await h.service.voiceStart('c1');
    // Validator LOW-1: the rejection carries the CURRENT state, not bare idle.
    expect(states(h.posts).at(-1)).toMatchObject({ conversationId: 'c1', state: 'recording' });
    expect(states(h.posts).at(-1)?.error).toContain('Already recording');
    release();
    await starting;
    // The overwritten-recorder leak is gone: exactly ONE child ever spawned.
    expect(h.children).toHaveLength(1);
    expect(h.service.isRecording('c1')).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    await h.service.voiceStop('c1');
    await vi.waitFor(() =>
      expect(h.posts.filter((msg) => msg.type === 'voiceTranscript')).toHaveLength(1),
    );
  });

  it('a start while the previous transcription is in flight posts transcribing with the error', async () => {
    const h = harness(voiceConfig());
    h.runner.enqueue({ kind: 'hang' });
    await h.service.voiceStart('c1');
    await vi.advanceTimersByTimeAsync(1_000);
    await h.service.voiceStop('c1');
    await vi.waitFor(() => expect(h.runner.calls).toHaveLength(1));
    expect(states(h.posts).at(-1)).toMatchObject({ state: 'transcribing' });
    await h.service.voiceStart('c1');
    expect(states(h.posts).at(-1)).toMatchObject({
      conversationId: 'c1',
      state: 'transcribing',
    });
    expect(states(h.posts).at(-1)?.error).toContain('Already');
    h.service.dispose();
    // Let the cancelled run settle so its insurance copy lands before
    // afterEach deletes lastDir.
    await vi.waitFor(() =>
      expect(
        h.posts.filter((msg) => msg.type === 'voiceState' && msg.state === 'idle'),
      ).toHaveLength(1),
    );
  });
});

describe('FIX-E: the stop that lands while the child is spawning', () => {
  it('a stop after the child exists but before the start settles kills it: no orphan, no transcript, idle', async () => {
    // The spawn is the last await-free stretch of the recorder start: the stop
    // lands once the child exists, before voiceStart resumes past it — the
    // post-spawn recheck (kill + operation dispose) is the path under test.
    const h = harness(voiceConfig(), {
      spawnFn: ((_binary: string, args: string[]) => {
        const child = new FakeChild(args[args.length - 1] ?? 'record.wav');
        h.children.push(child);
        queueMicrotask(() => {
          void h.service.voiceStop('c1');
        });
        return child as unknown as ChildProcess;
      }) as never,
    });
    await h.service.voiceStart('c1');
    expect(h.children).toHaveLength(1);
    expect(h.children[0]!.killed).toBe(true);
    expect(h.children[0]!.writes).toEqual([]);
    expect(h.runner.calls).toHaveLength(0);
    expect(states(h.posts)).toEqual([
      { conversationId: 'c1', state: 'recording' },
      { conversationId: 'c1', state: 'idle' },
    ]);
    await vi.waitFor(() => expect(fs.readdir(baseDir)).resolves.toEqual([]));
  });
});

describe('FIX-5: no early idle while transcribing', () => {
  it('a stop during an in-flight transcription keeps the ring; dispose settles it', async () => {
    const h = harness(voiceConfig());
    h.runner.enqueue({ kind: 'hang' });
    await h.service.voiceStart('c1');
    await vi.advanceTimersByTimeAsync(1_000);
    await h.service.voiceStop('c1'); // auto-stop mid-hold
    await vi.waitFor(() => expect(h.runner.calls).toHaveLength(1));
    await h.service.voiceStop('c1'); // release mid-transcription
    expect(states(h.posts).filter((msg) => msg.state === 'idle')).toHaveLength(0);
    expect(states(h.posts).at(-1)).toMatchObject({ state: 'transcribing' });
    h.service.dispose();
    await vi.waitFor(() =>
      expect(states(h.posts).filter((msg) => msg.state === 'idle')).toHaveLength(1),
    );
    expect(states(h.posts).at(-1)?.error).toBeUndefined();
  });
});

describe('FIX-6: the device cache', () => {
  it('an empty device list is not cached: a mic plugged in later is found', async () => {
    let devices: string[] = [];
    const h = harness(voiceConfig(), {
      enumerateDevicesFn: (async () => devices) as never,
    });
    await h.service.voiceStart('c1');
    expect(states(h.posts).at(-1)?.error).toContain('No audio capture device');
    devices = ['Microphone (BY-V)'];
    await h.service.voiceStart('c1');
    expect(h.children).toHaveLength(1);
    expect(h.spawnArgs.at(-1)).toContain('audio=Microphone (BY-V)');
  });
});

describe('FIX-7: the stdin EPIPE listener', () => {
  it('a stream error on stdin during the q write is swallowed, not unhandled', async () => {
    const h = harness(voiceConfig());
    await h.service.voiceStart('c1');
    await vi.advanceTimersByTimeAsync(1_000);
    const child = h.children[0]!;
    child.ignoreQ = true;
    const stopping = h.service.voiceStop('c1');
    // The write landed and the child then exits: the racing write surfaces as
    // a stream 'error' event. Without the recorder's listener this emit throws.
    child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    await vi.advanceTimersByTimeAsync(3_000);
    await stopping;
    expect(child.writes).toEqual(['q\n']);
    expect(child.killed).toBe(true);
  });
});

describe('FIX-10: the auto-send word gate', () => {
  function autoSendConfig(autoSend: boolean): ForgeConfig {
    const config = voiceConfig();
    (config.voice as { input?: Record<string, unknown> }).input = { auto_send: autoSend };
    return config;
  }

  async function runOnce(h: Harness, text: string): Promise<{ autoSend?: boolean }> {
    h.runner.enqueue({ kind: 'text', text });
    await h.service.voiceStart('c1');
    await vi.advanceTimersByTimeAsync(1_000);
    await h.service.voiceStop('c1');
    await vi.waitFor(() =>
      expect(h.posts.filter((msg) => msg.type === 'voiceTranscript')).toHaveLength(1),
    );
    const transcript = h.posts.find((msg) => msg.type === 'voiceTranscript') as {
      text: string;
      autoSend?: boolean;
    };
    expect(transcript.text).toBe(text);
    return { ...(transcript.autoSend === undefined ? {} : { autoSend: transcript.autoSend }) };
  }

  it('auto_send with 2 words posts the transcript but does not submit', async () => {
    const result = await runOnce(harness(autoSendConfig(true)), 'restart backend');
    expect(result.autoSend).toBeUndefined();
  });

  it('auto_send with 3 words submits', async () => {
    const result = await runOnce(harness(autoSendConfig(true)), 'restart the backend');
    expect(result.autoSend).toBe(true);
  });

  it('auto_send off with 3+ words does not submit', async () => {
    const result = await runOnce(harness(autoSendConfig(false)), 'restart the backend now');
    expect(result.autoSend).toBeUndefined();
  });
});

describe('FIX-11: the extension-level confirmer default (AC11)', () => {
  it('resolve with NO explicit confirmer uses the modal default', async () => {
    const serverOptions: Array<Record<string, unknown>> = [];
    const shared = new SharedWhisperRunnerService({
      probeFn: async () => false,
      createServer: (options) => {
        serverOptions.push(options as unknown as Record<string, unknown>);
        return {
          start: async () => undefined,
          baseUrl: () => 'http://127.0.0.1:8092',
          withActivity: async (op: () => Promise<unknown>) => await op(),
          dispose: async () => undefined,
        } as never;
      },
    });
    const config = voiceConfig();
    config.voice!.server = {
      enabled: true,
      binary: 'whisper-server.exe',
      port: 8092,
      idle_timeout_ms: 600_000,
      confirm_on_start: true,
      max_context: 0,
    };
    const h = harness(config, { shared });
    const spy = vi.spyOn(vscode.window, 'showWarningMessage');
    spy.mockImplementation((async () => 'Start Whisper server') as never);
    await h.service.voiceStart('c1');
    await vi.advanceTimersByTimeAsync(1_000);
    await h.service.voiceStop('c1');
    await vi.waitFor(() => expect(serverOptions).toHaveLength(1));
    const confirmer = serverOptions[0]!['confirmStart'] as (detail: string) => Promise<boolean>;
    expect(typeof confirmer).toBe('function');
    expect(await confirmer('start the server?')).toBe(true);
    expect(spy).toHaveBeenCalledWith('start the server?', { modal: true }, 'Start Whisper server');
    spy.mockRestore();
    // Let the detached transcription settle so its insurance copy lands
    // before afterEach deletes lastDir. The resolved runner is the REAL
    // WhisperServerRunner fetching port 8092, so the outcome may be admitted
    // or rejected — both paths post idle AFTER `run` returns, which is after
    // the finally's keep().
    await vi.waitFor(() =>
      expect(states(h.posts).filter((msg) => msg.state === 'idle')).toHaveLength(1),
    );
  });
});
