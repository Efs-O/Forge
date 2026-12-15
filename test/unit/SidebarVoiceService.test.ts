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
import {
  PRIVACY_BLOCK_MESSAGE,
  enumerateAudioDevices,
  parseAudioDevices,
} from '../../src/sidebar/voice/SidebarVoiceRecorder';
import { FfmpegMissingError } from '../../src/tools/ffmpegLocate';
import { registerSidebarCommands } from '../../src/vscode/sidebarCommands';
import { FakeWhisperRunner } from '../support/FakeWhisperRunner';
import { testConfig } from '../support/configFixture';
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
  readonly stdin = {
    write: (data: string): boolean => {
      this.writes.push(data);
      if (data.includes('q') && !this.ignoreQ) {
        this.exitCode = 0;
        this.emit('close', 0);
      }
      return true;
    },
    end: (): undefined => undefined,
  };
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
}

let baseDir: string;

function harness(config: ForgeConfig, extra: Partial<SidebarVoiceServiceOptions> = {}): Harness {
  const posts: HostToWebview[] = [];
  const auditRows: VoiceAuditEvent[] = [];
  const runner = new FakeWhisperRunner({ kind: 'text', text: 'restart the backend' });
  const children: FakeChild[] = [];
  const spawnArgs: string[][] = [];
  const enumerateDevices = vi.fn(async () => ['Microphone (BY-V)']);
  const service = new SidebarVoiceService({
    getConfig: () => config,
    post: (msg) => {
      posts.push(msg);
    },
    activeConversationId: () => 'c1',
    shared: {
      resolve: async () => ({
        runner,
        withActivity: async (op: () => Promise<unknown>) => await op(),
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
    ...extra,
  });
  return { service, posts, auditRows, runner, children, spawnArgs, enumerateDevices };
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

beforeEach(async () => {
  vi.useFakeTimers();
  registered.clear();
  baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-voice-test-'));
});

afterEach(async () => {
  vi.useRealTimers();
  await fs.rm(baseDir, { recursive: true, force: true });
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

describe('AC15: quick-press cancellation', () => {
  it('voiceStop while the child is still starting aborts cleanly', async () => {
    const h = harness(voiceConfig());
    await h.service.voiceStart('c1');
    // The child has not exited; the press lands well under the quick-press bound.
    await vi.advanceTimersByTimeAsync(100);
    await h.service.voiceStop('c1');
    expect(h.children[0]!.killed).toBe(true);
    expect(h.children[0]!.writes).toEqual([]);
    expect(h.runner.calls).toHaveLength(0);
    expect(states(h.posts)).toEqual([
      { conversationId: 'c1', state: 'recording' },
      { conversationId: 'c1', state: 'idle' },
    ]);
    await vi.waitFor(() => expect(fs.readdir(baseDir)).resolves.toEqual([]));
  });

  it('a hold press under ~300 ms never reaches whisper', async () => {
    const h = harness(voiceConfig());
    await h.service.voiceStart('c1');
    await vi.advanceTimersByTimeAsync(299);
    await h.service.voiceStop('c1');
    expect(h.runner.calls).toHaveLength(0);
    expect(h.children[0]!.writes).toEqual([]);
    // A press over the bound does reach whisper.
    const second = harness(voiceConfig());
    await second.service.voiceStart('c1');
    await vi.advanceTimersByTimeAsync(300);
    await second.service.voiceStop('c1');
    await vi.waitFor(() => expect(second.runner.calls).toHaveLength(1));
  });
});

describe('AC13: toggleDictation always toggles, in both modes', () => {
  for (const mode of ['hold', 'tap'] as const) {
    it(`toggles the visible conversation in ${mode} mode`, async () => {
      const config = voiceConfig();
      (config.voice as { input?: Record<string, unknown> }).input = { mode };
      const h = harness(config);
      h.service.toggle();
      await vi.waitFor(() => expect(states(h.posts).at(-1)?.state).toBe('recording'));
      expect(h.service.isRecording('c1')).toBe(true);
      await vi.advanceTimersByTimeAsync(1_000);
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
