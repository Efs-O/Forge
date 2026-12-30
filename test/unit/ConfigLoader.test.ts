import * as fs from 'fs';
import { GLOBAL_CONFIG_TRUST } from '../../src/config/workspaceConfigTrustRecord';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, resolveExplicitConfigPath } from '../../src/config/ConfigLoader';

const showWarningMessage = vi.fn();
const loggedLines: string[] = [];
const openedDocuments: string[] = [];

vi.mock('vscode', () => ({
  workspace: {
    openTextDocument: async (uri: { fsPath: string }) => {
      openedDocuments.push(uri.fsPath);
      return { uri };
    },
  },
  Uri: { file: (fsPath: string) => ({ fsPath }) },
  window: {
    showWarningMessage: (...args: unknown[]) => showWarningMessage(...args),
    showTextDocument: async (document: { uri?: { fsPath?: string } }) => document,
    // `ConfigLoader` logs the same lines the toast shows, so the real logger
    // module loads: its constructor wants an output channel.
    createOutputChannel: () => ({
      appendLine: (line: string) => loggedLines.push(line),
      clear: () => undefined,
      show: () => undefined,
      dispose: () => undefined,
    }),
  },
}));

const tempDirs: string[] = [];

function mkTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-config-'));
  tempDirs.push(dir);
  return dir;
}

describe('loadConfig', () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves the model order from config.yaml', () => {
    const dir = mkTempDir();
    fs.writeFileSync(
      path.join(dir, 'config.yaml'),
      `active_model: z-cloud
llama_server:
  binary: llama-server
models:
  - name: z-cloud
    provider: ollama
    endpoint: http://127.0.0.1:11434
  - name: alpha-cloud
    provider: ollama
    endpoint: http://127.0.0.1:11434
  - name: local-gguf
    provider: llama.cpp
    gguf_path: C:/models/local.gguf
`,
      'utf8',
    );

    const config = loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST });
    expect(config.models.map((model) => model.name)).toEqual([
      'z-cloud',
      'alpha-cloud',
      'local-gguf',
    ]);
    expect(config.active_model).toBe('z-cloud');
  });

  it('loads a legacy search config without a fallback field', () => {
    const dir = mkTempDir();
    fs.writeFileSync(
      path.join(dir, 'config.yaml'),
      `active_model: local-gguf
llama_server:
  binary: llama-server
models:
  - name: local-gguf
    provider: llama.cpp
    gguf_path: C:/models/local.gguf
search:
  provider: tavily
  secret_key_name: forge.tavily.apiKey
  max_results: 5
`,
      'utf8',
    );

    const config = loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST });

    expect(config.search).toEqual({
      provider: 'tavily',
      secret_key_name: 'forge.tavily.apiKey',
      max_results: 5,
    });
  });

  it('loads DuckDuckGo and its optional keyed API fallback without a primary key name', () => {
    const dir = mkTempDir();
    fs.writeFileSync(
      path.join(dir, 'config.yaml'),
      `active_model: local-gguf
llama_server:
  binary: llama-server
models:
  - name: local-gguf
    provider: llama.cpp
    gguf_path: C:/models/local.gguf
search:
  provider: duckduckgo
  fallback: tavily
  max_results: 7
`,
      'utf8',
    );

    const config = loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST });

    expect(config.search).toEqual({ provider: 'duckduckgo', fallback: 'tavily', max_results: 7 });
  });

  it('refuses a config whose search provider is the removed Brave', () => {
    const dir = mkTempDir();
    fs.writeFileSync(
      path.join(dir, 'config.yaml'),
      `active_model: local-gguf
llama_server:
  binary: llama-server
models:
  - name: local-gguf
    provider: llama.cpp
    gguf_path: C:/models/local.gguf
search:
  provider: brave
  max_results: 5
`,
      'utf8',
    );

    expect(() => loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST })).toThrow(
      /search\.provider: Brave was removed from Forge on 2026-11-05\. Set search\.provider to "duckduckgo" \(no key\) or "tavily" \(needs a key\)\./u,
    );
  });

  it('refuses a config whose search fallback is the removed Brave', () => {
    const dir = mkTempDir();
    fs.writeFileSync(
      path.join(dir, 'config.yaml'),
      `active_model: local-gguf
llama_server:
  binary: llama-server
models:
  - name: local-gguf
    provider: llama.cpp
    gguf_path: C:/models/local.gguf
search:
  provider: duckduckgo
  fallback: brave
`,
      'utf8',
    );

    expect(() => loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST })).toThrow(
      /search\.fallback: Brave was removed from Forge on 2026-11-05\. Set search\.fallback to "tavily", or delete the line\./u,
    );
  });

  it('rejects eager tool groups outside the static native group list', () => {
    const dir = mkTempDir();
    fs.writeFileSync(
      path.join(dir, 'config.yaml'),
      `active_model: local
models:
  - name: local
    provider: ollama
    endpoint: http://127.0.0.1:11434
defaults:
  tool_groups:
    eager: [made_up]
`,
      'utf8',
    );

    expect(() => loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST })).toThrow(
      /Unknown native tool group "made_up".*agents/u,
    );
  });

  it('loads explicit image retention values and leaves omission disabled', () => {
    const dir = mkTempDir();
    fs.writeFileSync(
      path.join(dir, 'config.yaml'),
      `active_model: retention-zero
llama_server:
  binary: llama-server
models:
  - name: retention-zero
    provider: llama.cpp
    gguf_path: C:/models/zero.gguf
    image_retention_turns: 0
  - name: retention-four
    provider: llama.cpp
    gguf_path: C:/models/four.gguf
    image_retention_turns: 4
  - name: retention-disabled
    provider: llama.cpp
    gguf_path: C:/models/disabled.gguf
`,
      'utf8',
    );

    const config = loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST });
    expect(
      config.models.find((model) => model.name === 'retention-zero')?.image_retention_turns,
    ).toBe(0);
    expect(
      config.models.find((model) => model.name === 'retention-four')?.image_retention_turns,
    ).toBe(4);
    expect(
      config.models.find((model) => model.name === 'retention-disabled')?.image_retention_turns,
    ).toBeUndefined();
  });

  it.each([
    ['negative', '-1'],
    ['fractional', '1.5'],
    ['null', 'null'],
  ])('rejects a %s image_retention_turns value', (_label, value) => {
    const dir = mkTempDir();
    fs.writeFileSync(
      path.join(dir, 'config.yaml'),
      `active_model: invalid-retention
llama_server:
  binary: llama-server
models:
  - name: invalid-retention
    provider: llama.cpp
    gguf_path: C:/models/invalid.gguf
    image_retention_turns: ${value}
`,
      'utf8',
    );

    expect(() => loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST })).toThrow(/image_retention_turns/i);
  });

  it('rejects duplicate model names in config.yaml', () => {
    const dir = mkTempDir();
    fs.writeFileSync(
      path.join(dir, 'config.yaml'),
      `active_model: duplicate
llama_server:
  binary: llama-server
models:
  - name: duplicate
    provider: llama.cpp
    gguf_path: C:/models/local.gguf
  - name: duplicate
    provider: ollama
    endpoint: http://127.0.0.1:11434
`,
      'utf8',
    );

    expect(() => loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST })).toThrow(/duplicate model name/i);
  });

  it('allows no active model when config uses active_model: none', () => {
    const dir = mkTempDir();
    fs.writeFileSync(
      path.join(dir, 'config.yaml'),
      `active_model: none
llama_server:
  binary: llama-server
models:
  - name: local-gguf
    provider: llama.cpp
    gguf_path: C:/models/local.gguf
`,
      'utf8',
    );

    const config = loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST });
    expect(config.active_model).toBeNull();
    expect(config.models.map((model) => model.name)).toEqual(['local-gguf']);
  });

  it('loads optional embeddings config when enabled', () => {
    const dir = mkTempDir();
    fs.writeFileSync(
      path.join(dir, 'config.yaml'),
      `active_model: local-gguf
llama_server:
  binary: llama-server
models:
  - name: local-gguf
    provider: llama.cpp
    gguf_path: C:/models/local.gguf
embeddings:
  enabled: true
  model_path: C:/models/embedding.gguf
  port: 8091
  auto_index_on_search: true
  max_file_size_kb: 128
`,
      'utf8',
    );

    const config = loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST });
    expect(config.embeddings).toMatchObject({
      enabled: true,
      model_path: 'C:/models/embedding.gguf',
      port: 8091,
      auto_index_on_search: true,
      max_file_size_kb: 128,
    });
  });

  it('loads openai-compatible cloud models from config.yaml', () => {
    const dir = mkTempDir();
    fs.writeFileSync(
      path.join(dir, 'config.yaml'),
      `active_model: codex
models:
  - name: codex
    provider: openai
    api_key_secret: openai
  - name: claude-via-gateway
    provider: openai-compatible
    endpoint: https://gateway.example.com
    api_key_secret: gateway
`,
      'utf8',
    );

    const config = loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST });
    expect(config.models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'codex', provider: 'openai', api_key_secret: 'openai' }),
        expect.objectContaining({
          name: 'claude-via-gateway',
          provider: 'openai-compatible',
          endpoint: 'https://gateway.example.com',
          api_key_secret: 'gateway',
        }),
      ]),
    );
  });

  it('rejects openai-compatible models without endpoint', () => {
    const dir = mkTempDir();
    fs.writeFileSync(
      path.join(dir, 'config.yaml'),
      `active_model: bad
models:
  - name: bad
    provider: openai-compatible
    api_key_secret: gateway
`,
      'utf8',
    );

    expect(() => loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST })).toThrow(
      /endpoint is required for provider: openai-compatible/i,
    );
  });

  it('parses the F6 shape: defaults, profiles, spawn, aliases, mmproj_path', () => {
    const dir = mkTempDir();
    fs.writeFileSync(
      path.join(dir, 'config.yaml'),
      `active_model: gemma@main
llama_server:
  binary: llama-server
defaults:
  system_prompt: shared
  sampling: { temperature: 0.6 }
profiles:
  main: { think: true, reasoning_effort: medium }
  worker: { think: false, sampling: { stop: "<end_of_turn>" } }
models:
  - name: gemma
    provider: llama.cpp
    gguf_path: C:/models/gemma.gguf
    mmproj_path: C:/models/gemma-mmproj.gguf
    spawn:
      num_ctx: 32768
      n_parallel: 4
      type_k: q8_0
    spawn_profiles:
      long-context: { num_ctx: 131072 }
aliases:
  gemma-worker: gemma@worker
`,
      'utf8',
    );

    const config = loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST });
    expect(config.defaults?.system_prompt).toBe('shared');
    expect(Object.keys(config.profiles ?? {}).sort()).toEqual(['main', 'worker']);
    const gemma = config.models.find((m) => m.name === 'gemma');
    expect(gemma?.mmproj_path).toBe('C:/models/gemma-mmproj.gguf'); // survives parse
    expect(gemma?.spawn?.num_ctx).toBe(32768);
    expect(gemma?.spawn_profiles?.['long-context']?.num_ctx).toBe(131072);
    expect(config.aliases?.['gemma-worker']).toBe('gemma@worker');
  });

  it('accepts active_model carrying an @profile', () => {
    const dir = mkTempDir();
    fs.writeFileSync(
      path.join(dir, 'config.yaml'),
      `active_model: gemma@main
llama_server:
  binary: llama-server
profiles:
  main: { think: true }
models:
  - name: gemma
    provider: llama.cpp
    gguf_path: C:/models/gemma.gguf
`,
      'utf8',
    );
    const config = loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST });
    expect(config.active_model).toBe('gemma@main');
  });

  it('rejects active_model with an unknown @profile', () => {
    const dir = mkTempDir();
    fs.writeFileSync(
      path.join(dir, 'config.yaml'),
      `active_model: gemma@nope
llama_server:
  binary: llama-server
profiles:
  main: { think: true }
models:
  - name: gemma
    provider: llama.cpp
    gguf_path: C:/models/gemma.gguf
`,
      'utf8',
    );
    expect(() => loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST })).toThrow(
      /unknown profile "nope"/i,
    );
  });

  /** A removed model used to make this a hard error, which meant the whole
   *  config refused to load and every other config write failed with it. The
   *  alias is now reported, not fatal: see `ConfigResolver.test.ts` for what a
   *  user is told when they actually use it. */
  it('loads a config whose alias targets a removed model and names the path', () => {
    showWarningMessage.mockClear();
    const dir = mkTempDir();
    fs.writeFileSync(
      path.join(dir, 'config.yaml'),
      `active_model: gemma
llama_server:
  binary: llama-server
models:
  - name: gemma
    provider: llama.cpp
    gguf_path: C:/models/gemma.gguf
aliases:
  old: missing@main
`,
      'utf8',
    );

    const config = loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST });
    expect(config.active_model).toBe('gemma');
    expect(config.aliases?.['old']).toBe('missing@main');
    const warning = String(showWarningMessage.mock.calls[0]?.[0] ?? '');
    expect(warning).toContain('aliases.old');
    expect(warning).toContain('missing@main');
  });

  it('accepts a groups-based config and validates group references (F7)', () => {
    const dir = mkTempDir();
    fs.writeFileSync(
      path.join(dir, 'config.yaml'),
      `active_model: gemma
llama_server:
  binary: llama-server
groups:
  llamacpp-gemma:
    spawn: { n_batch: 512 }
    num_ctx: 32768
models:
  - name: gemma
    provider: llama.cpp
    gguf_path: C:/models/gemma.gguf
    group: llamacpp-gemma
`,
      'utf8',
    );
    const config = loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST });
    expect(Object.keys(config.groups ?? {})).toEqual(['llamacpp-gemma']);
    expect(config.models[0]?.group).toBe('llamacpp-gemma');
  });

  it('rejects a model referencing an unknown group', () => {
    const dir = mkTempDir();
    fs.writeFileSync(
      path.join(dir, 'config.yaml'),
      `active_model: gemma
llama_server:
  binary: llama-server
models:
  - name: gemma
    provider: llama.cpp
    gguf_path: C:/models/gemma.gguf
    group: missing-group
`,
      'utf8',
    );
    expect(() => loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST })).toThrow(
      /references unknown group "missing-group"/i,
    );
  });

  it('rejects a model referencing an unknown group via the groups array', () => {
    const dir = mkTempDir();
    fs.writeFileSync(
      path.join(dir, 'config.yaml'),
      `active_model: gemma
llama_server:
  binary: llama-server
groups:
  ok: { think: false }
models:
  - name: gemma
    provider: llama.cpp
    gguf_path: C:/models/gemma.gguf
    groups: [ok, nope]
`,
      'utf8',
    );
    expect(() => loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST })).toThrow(
      /references unknown group "nope"/i,
    );
  });

  it('rejects a short_name colliding with another configured model name', () => {
    const dir = mkTempDir();
    fs.writeFileSync(
      path.join(dir, 'config.yaml'),
      `active_model: gemma
llama_server:
  binary: llama-server
models:
  - name: gemma
    provider: llama.cpp
    gguf_path: C:/models/gemma.gguf
    short_name: qwen
  - name: qwen
    provider: llama.cpp
    gguf_path: C:/models/qwen.gguf
`,
      'utf8',
    );
    expect(() => loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST })).toThrow(
      /short_name "qwen".*collides with a configured model name/i,
    );
  });

  it('rejects a short_name colliding with an alias key', () => {
    const dir = mkTempDir();
    fs.writeFileSync(
      path.join(dir, 'config.yaml'),
      `active_model: gemma
llama_server:
  binary: llama-server
models:
  - name: gemma
    provider: llama.cpp
    gguf_path: C:/models/gemma.gguf
    short_name: worker
aliases:
  worker: gemma
`,
      'utf8',
    );
    expect(() => loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST })).toThrow(
      /short_name "worker".*collides with alias/i,
    );
  });

  it('rejects two models sharing the same short_name', () => {
    const dir = mkTempDir();
    fs.writeFileSync(
      path.join(dir, 'config.yaml'),
      `active_model: gemma-a
llama_server:
  binary: llama-server
models:
  - name: gemma-a
    provider: llama.cpp
    gguf_path: C:/models/a.gguf
    short_name: gemma4
  - name: gemma-b
    provider: llama.cpp
    gguf_path: C:/models/b.gguf
    short_name: gemma4
`,
      'utf8',
    );
    expect(() => loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST })).toThrow(
      /short_name "gemma4" is used by both "gemma-a" and "gemma-b"/i,
    );
  });

  it('accepts a unique short_name', () => {
    const dir = mkTempDir();
    fs.writeFileSync(
      path.join(dir, 'config.yaml'),
      `active_model: gemma-26b-a4b-it-iq3s
llama_server:
  binary: llama-server
models:
  - name: gemma-26b-a4b-it-iq3s
    provider: llama.cpp
    gguf_path: C:/models/gemma.gguf
    short_name: gemma4
`,
      'utf8',
    );
    const config = loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST });
    expect(config.models[0]?.short_name).toBe('gemma4');
  });

  /**
   * `permissions.agents.cloud_workers` was a valid key before worker dispatch
   * was removed. Anyone who set it must still be able to start Forge after
   * upgrading — a config that no longer boots is the worst possible upgrade.
   */
  it('still boots a config carrying the deprecated cloud_workers key', () => {
    showWarningMessage.mockClear();
    const dir = mkTempDir();
    fs.writeFileSync(
      path.join(dir, 'config.yaml'),
      `active_model: local-gguf
llama_server:
  binary: llama-server
permissions:
  agents:
    delegate: true
    cloud_workers: true
models:
  - name: local-gguf
    provider: llama.cpp
    gguf_path: C:/models/local.gguf
`,
      'utf8',
    );

    const config = loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST });
    expect(config.active_model).toBe('local-gguf');
    expect(config.permissions?.agents?.delegate).toBe(true);
    // This fixture also trips the suppressed-permissions warning: naming only
    // `agents` makes the schema defaults authoritative for every other group.
    const warnings = showWarningMessage.mock.calls.map((call) => String(call[0]));
    expect(warnings.some((text) => text.includes('cloud_workers'))).toBe(true);
  });

  /**
   * Adding one permissions group makes the schema defaults authoritative for
   * every other group, so capabilities go dark without ever being switched off.
   * The only symptom is a tool missing from the model's list — which reads as a
   * broken model rather than as config, and cost real turns twice.
   */
  it('warns which capabilities a partial permissions block switched off', () => {
    showWarningMessage.mockClear();
    const dir = mkTempDir();
    fs.writeFileSync(
      path.join(dir, 'config.yaml'),
      `active_model: local-gguf
llama_server:
  binary: llama-server
permissions:
  fs:
    delete: true
  exec:
    headless: true
    terminal: true
  git:
    write: true
models:
  - name: local-gguf
    provider: llama.cpp
    gguf_path: C:/models/local.gguf
`,
      'utf8',
    );

    loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST });
    const warnings = showWarningMessage.mock.calls.map((call) => String(call[0]));
    const suppressed = warnings.find((text) => text.includes('OFF by schema default'));
    expect(suppressed).toBeDefined();
    expect(suppressed).toContain('net.search');
    expect(suppressed).toContain('net.fetch');
    expect(suppressed).not.toContain('git.write');
  });

  it('says nothing when the deprecated key is absent', () => {
    showWarningMessage.mockClear();
    const dir = mkTempDir();
    fs.writeFileSync(
      path.join(dir, 'config.yaml'),
      `active_model: local-gguf
llama_server:
  binary: llama-server
models:
  - name: local-gguf
    provider: llama.cpp
    gguf_path: C:/models/local.gguf
`,
      'utf8',
    );

    loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST });
    expect(showWarningMessage).not.toHaveBeenCalled();
  });

  it('accepts active_model that is an alias key', () => {
    const dir = mkTempDir();
    fs.writeFileSync(
      path.join(dir, 'config.yaml'),
      `active_model: old-name
llama_server:
  binary: llama-server
profiles:
  worker: { think: false }
models:
  - name: gemma
    provider: llama.cpp
    gguf_path: C:/models/gemma.gguf
aliases:
  old-name: gemma@worker
`,
      'utf8',
    );
    const config = loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST });
    expect(config.active_model).toBe('old-name');
  });

  /**
   * The 2026-10-27 `llama-updates` failure: one model name left behind in
   * config.yaml made Forge refuse the WHOLE file, so the llama.cpp binary
   * switch, the Models panel and `/chatMode` all failed on a config the
   * installed build was happy with. A stale reference now loads, and the
   * warning says which paths are stale — this is the rule that a config must
   * never be silently repaired (`modelReferences.ts` is the owner of the set).
   */
  describe('leftover model references load with one warning', () => {
    function writeFixture(dir: string, body: string): string {
      const configPath = path.join(dir, 'config.yaml');
      fs.writeFileSync(
        configPath,
        `llama_server:
  binary: llama-server
models:
  - name: keep
    provider: llama.cpp
    gguf_path: C:/models/keep.gguf
  - name: keep-cloud
    provider: openrouter
    api_key_secret: test.ref
${body}`,
        'utf8',
      );
      return configPath;
    }

    it('loads a config whose laptop cloud list names a removed model', () => {
      showWarningMessage.mockClear();
      const dir = mkTempDir();
      const configPath = writeFixture(
        dir,
        `active_model: keep
cloud_relay:
  enabled: true
  port: 8797
  max_body_mb: 32
  models:
    - keep-cloud
    - gone-model
`,
      );

      const config = loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST });
      expect(config.models.map((model) => model.name)).toEqual(['keep', 'keep-cloud']);
      expect(config.active_model).toBe('keep');
      expect(config.cloud_relay?.models).toEqual(['keep-cloud', 'gone-model']);

      const call = showWarningMessage.mock.calls[0];
      const warning = String(call?.[0] ?? '');
      expect(warning).toContain('cloud_relay.models[1]');
      expect(warning).toContain('the laptop cloud list');
      expect(warning).toContain('"gone-model"');
      expect(call?.[1]).toBe('Open config.yaml');
      // The same lines belong in the output log, for a user who dismissed the toast.
      expect(loggedLines.join('\n')).toContain('cloud_relay.models[1]');
      expect(configPath).toBeTruthy();
    });

    it('loads a config whose jobs model was removed', () => {
      showWarningMessage.mockClear();
      const dir = mkTempDir();
      writeFixture(
        dir,
        `active_model: keep
jobs:
  enabled: true
  default_model: gone-jobs-model
`,
      );

      const config = loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST });
      expect(config.jobs?.default_model).toBe('gone-jobs-model');
      const warning = String(showWarningMessage.mock.calls[0]?.[0] ?? '');
      expect(warning).toContain('jobs.default_model');
      expect(warning).toContain('the jobs model');
    });

    /** `active_model: none` is already a supported state: the send path refuses
     *  with "Pick a model before sending" and the status bar shows no model, so
     *  a selection naming a removed model becomes exactly that, not a new state
     *  and not a guess at a replacement. */
    it('leaves no model active when the selection names a removed one', () => {
      showWarningMessage.mockClear();
      const dir = mkTempDir();
      writeFixture(
        dir,
        `active_model: gone-model
`,
      );

      const config = loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST });
      expect(config.active_model).toBeNull();
      const warning = String(showWarningMessage.mock.calls[0]?.[0] ?? '');
      expect(warning).toContain('active_model');
      expect(warning).toContain('"gone-model"');
    });

    it('lists every stale path in one warning', () => {
      showWarningMessage.mockClear();
      const dir = mkTempDir();
      writeFixture(
        dir,
        `active_model: gone-model
aliases:
  gone-alias: gone-model
cloud_relay:
  enabled: true
  port: 8797
  max_body_mb: 32
  models:
    - gone-model
jobs:
  enabled: true
  default_model: gone-jobs-model
`,
      );

      loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST });
      expect(showWarningMessage).toHaveBeenCalledTimes(1);
      const warning = String(showWarningMessage.mock.calls[0]?.[0] ?? '');
      for (const path of [
        'active_model',
        'aliases.gone-alias',
        'cloud_relay.models[0]',
        'jobs.default_model',
      ])
        expect(warning).toContain(path);
    });

    /** The watcher reloads on every save, so an unconditional toast would fire on
     *  each keystroke-to-disk. One warning per distinct set; a load that finds
     *  none clears the set, so a stale name added later warns again. */
    it('warns once per distinct set, not again on a hot reload', () => {
      showWarningMessage.mockClear();
      const dir = mkTempDir();
      const configPath = writeFixture(
        dir,
        `active_model: keep
cloud_relay:
  enabled: true
  port: 8797
  max_body_mb: 32
  models:
    - gone-model
`,
      );

      loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST });
      loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST });
      expect(showWarningMessage).toHaveBeenCalledTimes(1);

      // A clean load clears the set (the ledger's "cleared when a load finds
      // none" row), so the next regression is not swallowed.
      fs.writeFileSync(
        configPath,
        fs.readFileSync(configPath, 'utf8').replace('gone-model', 'keep-cloud'),
        'utf8',
      );
      loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST });
      expect(showWarningMessage).toHaveBeenCalledTimes(1);

      fs.writeFileSync(
        configPath,
        `${fs.readFileSync(configPath, 'utf8')}    - gone-model\n`,
        'utf8',
      );
      loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST });
      expect(showWarningMessage).toHaveBeenCalledTimes(2);
    });

    it('opens config.yaml when the button is picked', async () => {
      showWarningMessage.mockClear();
      openedDocuments.length = 0;
      const dir = mkTempDir();
      const configPath = writeFixture(
        dir,
        `active_model: keep
jobs:
  enabled: true
  default_model: gone-for-button-test
`,
      );
      showWarningMessage.mockResolvedValueOnce('Open config.yaml');

      loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST });
      // The bad config reaches the editor through an async warning path: wait
      // for the document to open rather than for the clock.
      await vi.waitFor(() => expect(openedDocuments).toEqual([configPath]));
    });
  });
});

describe('resolveExplicitConfigPath', () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('accepts absolute path to config.yaml file', () => {
    const dir = mkTempDir();
    const configPath = path.join(dir, 'config.yaml');
    fs.writeFileSync(configPath, 'active_model: a\nmodels:\n  - name: a\n', 'utf8');
    expect(resolveExplicitConfigPath(configPath)).toBe(configPath);
  });

  it('accepts absolute path to directory containing config.yaml', () => {
    const dir = mkTempDir();
    fs.writeFileSync(
      path.join(dir, 'config.yaml'),
      'active_model: a\nmodels:\n  - name: a\n',
      'utf8',
    );
    expect(resolveExplicitConfigPath(dir)).toBe(path.join(dir, 'config.yaml'));
  });

  it('returns null for wrong filename or missing path', () => {
    const dir = mkTempDir();
    fs.writeFileSync(path.join(dir, 'other.yaml'), 'x: 1\n', 'utf8');
    expect(resolveExplicitConfigPath(path.join(dir, 'other.yaml'))).toBeNull();
    expect(resolveExplicitConfigPath(path.join(dir, 'nope'))).toBeNull();
    expect(resolveExplicitConfigPath('')).toBeNull();
  });
});
