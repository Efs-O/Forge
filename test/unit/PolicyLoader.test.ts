import { GLOBAL_CONFIG_TRUST } from '../../src/config/workspaceConfigTrustRecord';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/config/ConfigLoader';
import {
  defaultPolicyPath,
  policyFileHasContent,
  readYamlMapFile,
} from '../../src/config/PolicyLoader';

const showWarningMessage = vi.fn();

vi.mock('vscode', () => ({
  workspace: { openTextDocument: async (uri: { fsPath: string }) => ({ uri }) },
  Uri: { file: (fsPath: string) => ({ fsPath }) },
  window: {
    showWarningMessage: (...args: unknown[]) => showWarningMessage(...args),
    showTextDocument: async (document: { uri?: { fsPath?: string } }) => document,
    createOutputChannel: () => ({
      appendLine: () => undefined,
      clear: () => undefined,
      show: () => undefined,
      dispose: () => undefined,
    }),
  },
}));

const tempDirs: string[] = [];

function mkDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-policy-'));
  tempDirs.push(dir);
  return dir;
}

/** A config.yaml + policy.yaml pair in two temp dirs (the policy file is
 *  machine-wide, so it does not sit beside the fixture config). */
function pair(configText: string, policyText?: string): { configDir: string; policyPath: string } {
  const configDir = mkDir();
  fs.writeFileSync(path.join(configDir, 'config.yaml'), configText, 'utf8');
  const home = mkDir();
  const policyPath = defaultPolicyPath(home);
  fs.mkdirSync(path.join(home, '.forge'), { recursive: true });
  if (policyText !== undefined) fs.writeFileSync(policyPath, policyText, 'utf8');
  return { configDir, policyPath };
}

const BASE_CONFIG = `active_model: z-cloud
models:
  - name: z-cloud
    provider: ollama
    endpoint: http://127.0.0.1:11434
`;

describe('policy.yaml beside config.yaml (phase 2 loads it, phase 3 enforces it)', () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
    showWarningMessage.mockClear();
  });

  it('the stubbed default keeps a unit test out of the real policy file', () => {
    // `test/support/tempGuard.setup.ts` stubs `defaultPolicyPath` for every test
    // file, because the policy file is machine-wide: without the stub, a test
    // that calls `loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST })` with no `policyPath` would read whatever the
    // owner has in `~/.forge/policy.yaml` after running the migration, and every
    // config test would start testing their permissions instead of the fixture's.
    // If the stub stops applying, this fails out loud rather than quietly.
    const fallback = defaultPolicyPath();
    expect(path.basename(fallback)).toBe('policy.yaml');
    expect(fallback.startsWith(os.tmpdir())).toBe(true);
    expect(fallback).not.toBe(defaultPolicyPath(os.homedir()));
  });

  // `readYamlMapFile` parses with the `yaml` package, the one parser the rest of
  // the codebase uses, rather than a second one (`js-yaml`) kept only for this
  // file. The two parsers agree on every value a policy file can hold; they
  // differ in exactly two places a policy file can land, and both are pinned
  // here so a future swap stays honest about what it changed.
  it('reads an empty policy file as an existing empty map, not as absent', () => {
    // An empty string is `undefined` under js-yaml and `null` under yaml. The
    // loader has always absorbed both into `{ exists: true, raw: {} }`, and the
    // distinction that matters is the one the migration depends on: an empty
    // file exists, and overwriting it is safe, while a file with content is not.
    const { policyPath } = pair(BASE_CONFIG, '');
    const state = readYamlMapFile(policyPath);
    expect(state.exists).toBe(true);
    expect(state.raw).toEqual({});
    expect(policyFileHasContent(state)).toBe(false);
  });

  it('names the file when the YAML does not parse, not the parser', () => {
    // A duplicate key is refused by both parsers, but each words its own message
    // differently. The wrapped error the owner reads has to name the file they
    // can go and fix; pinning the parser's wording here would only re-pin a
    // dependency's phrasing and break on any bump.
    const { policyPath } = pair(
      BASE_CONFIG,
      'permissions:\n  approval_timeout_minutes: 10\n  approval_timeout_minutes: 20\n',
    );
    let message = '';
    try {
      readYamlMapFile(policyPath);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('policy.yaml parse failed');
    // The owner gets the offending key and where it sits, which is what makes a
    // parse failure actionable; nothing here names the parser library, so the
    // message survives any swap or bump of the YAML dependency.
    expect(message).toContain('approval_timeout_minutes');
    expect(message).toContain('line 3');
    expect(message).not.toContain('js-yaml');
  });

  it('loads a policy key that lives only in policy.yaml', () => {
    const { configDir, policyPath } = pair(
      BASE_CONFIG,
      `# The owner's permissions, not the agent's.
permissions:
  fs:
    write: true
    read: true
`,
    );
    const config = loadConfig(configDir, { trust: GLOBAL_CONFIG_TRUST, policyPath });
    expect(config.permissions?.fs?.write).toBe(true);
  });

  // `docs/plans/CLANKER_NEW_CHATS_DEFAULT_PLAN.md`: the switch that opens every chat
  // the owner starts in Clanker is an approval policy key, so it lives only in the
  // owner's file. This is the CI row of that plan's ledger.
  it('loads approvals.clanker_new_chats from policy.yaml', () => {
    const { configDir, policyPath } = pair(BASE_CONFIG, 'approvals:\n  clanker_new_chats: true\n');
    expect(
      loadConfig(configDir, { trust: GLOBAL_CONFIG_TRUST, policyPath }).approvals
        ?.clanker_new_chats,
    ).toBe(true);
  });

  it('reads an absent approvals.clanker_new_chats as off, not as on', () => {
    const { configDir, policyPath } = pair(BASE_CONFIG, 'approvals:\n  always: []\n');
    expect(
      loadConfig(configDir, { trust: GLOBAL_CONFIG_TRUST, policyPath }).approvals
        ?.clanker_new_chats,
    ).toBeUndefined();
  });

  it('refuses an approvals.clanker_new_chats that is not a real boolean', () => {
    const { configDir, policyPath } = pair(
      BASE_CONFIG,
      'approvals:\n  clanker_new_chats: yes please\n',
    );
    expect(() => loadConfig(configDir, { trust: GLOBAL_CONFIG_TRUST, policyPath })).toThrow();
  });

  it('refuses approvals in config.yaml once policy.yaml exists', () => {
    const { configDir, policyPath } = pair(
      `${BASE_CONFIG}approvals:\n  clanker_new_chats: true\n`,
      'permissions:\n  fs:\n    write: true\n',
    );
    expect(() => loadConfig(configDir, { trust: GLOBAL_CONFIG_TRUST, policyPath })).toThrow(
      'config.yaml holds',
    );
  });

  it('rejects agent_bridge in config even before policy migration', () => {
    const { configDir, policyPath } = pair(
      `${BASE_CONFIG}\nagent_bridge: { enabled: false }\n`,
      '',
    );
    fs.unlinkSync(policyPath);
    expect(() => loadConfig(configDir, { trust: GLOBAL_CONFIG_TRUST, policyPath })).toThrow(
      'agent_bridge belongs only in policy.yaml',
    );
  });

  it('accepts disabled agent bridge in the owner policy only', () => {
    const { configDir, policyPath } = pair(BASE_CONFIG, 'agent_bridge: { enabled: false }\n');
    expect(
      loadConfig(configDir, { trust: GLOBAL_CONFIG_TRUST, policyPath }).agent_bridge?.enabled,
    ).toBe(false);
  });

  it.each([8799, 18888])('rejects the bridge listener on control port %i', (port) => {
    const control = port === 8799 ? '' : `control_server: { port: ${port} }\n`;
    const { configDir, policyPath } = pair(
      BASE_CONFIG,
      `${control}agent_bridge: { enabled: false, port: ${port} }\n`,
    );
    expect(() => loadConfig(configDir, { trust: GLOBAL_CONFIG_TRUST, policyPath })).toThrow(
      'control-server port',
    );
  });

  it('refuses a leftover clanker policy key with the removed-key error', () => {
    const { configDir, policyPath } = pair(BASE_CONFIG, 'clanker: {}\n');
    const accepted =
      'permissions, approvals, fetch, exec, browser, search, image_search, agent_bus, agent_bridge, control_server, cloud_relay, model_starter, remote, jobs, mcp_servers, extra_file_roots, templates_dir, llama_server, ollama, image_generation, voice, engines, model_hosts';
    expect(() => loadConfig(configDir, { trust: GLOBAL_CONFIG_TRUST, policyPath })).toThrow(
      `Forge: policy.yaml has "clanker", which policy.yaml accepts only: ${accepted} (${policyPath}).`,
    );
  });

  // Plan §3.1: `agent_links` has no security surface, so `config.yaml` is its
  // canonical home — but an owner whose policy.yaml still holds it must not have
  // their chat stopped by an upgrade. The grace lasts until 0.18.0.
  it('loads agent_links from policy.yaml with a deprecation warning, not a refusal', () => {
    const notice: string[] = [];
    const write = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      notice.push(String(chunk));
      return true;
    });
    try {
      const { configDir, policyPath } = pair(
        BASE_CONFIG,
        'agent_links:\n  headless_timeout_ms: 600000\n',
      );
      const config = loadConfig(configDir, { trust: GLOBAL_CONFIG_TRUST, policyPath });
      expect(config.agent_links.headless_timeout_ms).toBe(600000);
      const text = notice.join('');
      expect(text).toContain('agent_links');
      expect(text).toContain('config.yaml');
      expect(text).toContain('0.18.0');
      expect(text).toContain(policyPath);
    } finally {
      write.mockRestore();
    }
  });

  it('refuses agent_links in both files, like every other shared key', () => {
    const { configDir, policyPath } = pair(
      `${BASE_CONFIG}agent_links:\n  open_panel: never\n`,
      'agent_links:\n  open_panel: every_ask\n',
    );
    expect(() => loadConfig(configDir, { trust: GLOBAL_CONFIG_TRUST, policyPath })).toThrow(
      /"agent_links" in both config\.yaml/,
    );
  });

  it('accepts agent_links in config.yaml while policy.yaml exists and holds none', () => {
    // The new home. `assertConfigFileKeys` no longer counts the key as a policy
    // block, so an empty policy file does not push it back out of config.yaml.
    const { configDir, policyPath } = pair(
      `${BASE_CONFIG}agent_links:\n  open_panel: never\n`,
      '# the owner made this file, and it is empty\n',
    );
    expect(
      loadConfig(configDir, { trust: GLOBAL_CONFIG_TRUST, policyPath }).agent_links.open_panel,
    ).toBe('never');
  });

  it('still accepts a policy key from config.yaml while there is no policy file', () => {
    // The un-migrated state has to keep loading, or a fresh install cannot start and
    // an owner who has not run the command yet finds Forge refusing to read their
    // config at all. `pair` with no policy text creates the folder but not the file.
    const { configDir, policyPath } = pair(
      `${BASE_CONFIG}permissions:\n  fs:\n    write: true\n`,
      undefined,
    );
    const config = loadConfig(configDir, { trust: GLOBAL_CONFIG_TRUST, policyPath });
    expect(config.permissions?.fs?.write).toBe(true);
    expect(fs.existsSync(policyPath)).toBe(false);
  });

  it('refuses a policy key in config.yaml once the policy file exists, naming both', () => {
    // The same config that loaded a moment ago now fails, and the difference is the
    // other file — which is exactly what an owner needs to see, because the key was
    // not in the wrong place until the split happened.
    const { configDir, policyPath } = pair(
      `${BASE_CONFIG}permissions:\n  fs:\n    write: true\n`,
      '# the owner made this file by hand, and it is empty\n',
    );
    expect(() => loadConfig(configDir, { trust: GLOBAL_CONFIG_TRUST, policyPath })).toThrow(
      /config\.yaml holds 1 policy key/,
    );
    try {
      loadConfig(configDir, { trust: GLOBAL_CONFIG_TRUST, policyPath });
      throw new Error('expected loadConfig to throw');
    } catch (err) {
      const message = (err as Error).message;
      expect(message).toContain('permissions');
      expect(message).toContain(policyPath);
      expect(message).toContain('Move security settings to policy.yaml');
      expect(message).toContain(configDir);
    }
  });

  it('refuses a program-named field outside models once the policy file exists', () => {
    // The rule is by name, not by location, so a later phase that adds
    // `video.ffmpeg_binary` to config.yaml is refused by the same check that
    // refuses a model's `start_command` — nobody has to remember to add the name.
    const { configDir, policyPath } = pair(
      `${BASE_CONFIG}video:\n  ffmpeg_binary: V:/Tools/ffmpeg.exe\n`,
      '# empty policy\n',
    );
    expect(() => loadConfig(configDir, { trust: GLOBAL_CONFIG_TRUST, policyPath })).toThrow(
      /video\.ffmpeg_binary/,
    );
  });

  it('lets a policy block keep its own program names in config.yaml before the move', () => {
    // `llama_server.binary` has always lived in config.yaml. Before the owner
    // migrates it is still the only place it can live, and refusing it here would
    // make every un-migrated install fail to load for a field that is not new.
    const { configDir, policyPath } = pair(
      `${BASE_CONFIG}llama_server:\n  binary: llama-server\n`,
      undefined,
    );
    const config = loadConfig(configDir, { trust: GLOBAL_CONFIG_TRUST, policyPath });
    expect(config.llama_server.binary).toBe('llama-server');
  });

  it('refuses a model endpoint on a host that is not in model_hosts', () => {
    const { configDir, policyPath } = pair(
      `active_model: tail\nmodels:\n  - name: tail\n    provider: openai-compatible\n    endpoint: http://100.64.0.10:8080\n`,
      '# empty policy\n',
    );
    try {
      loadConfig(configDir, { trust: GLOBAL_CONFIG_TRUST, policyPath });
      throw new Error('expected loadConfig to throw');
    } catch (err) {
      const message = (err as Error).message;
      expect(message).toContain('model "tail"');
      expect(message).toContain('100.64.0.10');
      expect(message).toContain('model_hosts');
      expect(message).toContain('Move security settings to policy.yaml');
    }
  });

  it('allows that host once model_hosts names it, and never asks about loopback', () => {
    const { configDir, policyPath } = pair(
      `active_model: tail\nmodels:\n  - name: tail\n    provider: openai-compatible\n    endpoint: http://100.64.0.10:8080\n`,
      'model_hosts:\n  - 100.64.0.10\n',
    );
    const config = loadConfig(configDir, { trust: GLOBAL_CONFIG_TRUST, policyPath });
    expect(config.model_hosts).toEqual(['100.64.0.10']);
    // 127.0.0.0/8 whole, not only 127.0.0.1: a server on 127.0.0.2 reaches nothing
    // an agent could leak to, and asking about it would be a wall with no door.
    const elsewhere = pair(
      `active_model: other\nmodels:\n  - name: other\n    provider: openai-compatible\n    endpoint: http://127.0.0.2:8085\n`,
      '# empty policy\n',
    );
    expect(
      loadConfig(elsewhere.configDir, {
        trust: GLOBAL_CONFIG_TRUST,
        policyPath: elsewhere.policyPath,
      }).models[0]?.name,
    ).toBe('other');
  });

  it('refuses a key that is in both files, naming the key and both paths', () => {
    const { configDir, policyPath } = pair(
      `${BASE_CONFIG}permissions:\n  fs:\n    write: true\n`,
      `permissions:\n  fs:\n    write: true\n`,
    );
    expect(() => loadConfig(configDir, { trust: GLOBAL_CONFIG_TRUST, policyPath })).toThrow(
      new RegExp(`"permissions" in both[\\s\\S]*${path.basename(policyPath)}`),
    );
    try {
      loadConfig(configDir, { trust: GLOBAL_CONFIG_TRUST, policyPath });
    } catch (err) {
      const message = (err as Error).message;
      expect(message).toContain(path.join(path.dirname(policyPath), 'policy.yaml'));
      expect(message).toContain(path.join(configDir, 'config.yaml'));
      expect(message).toContain('Move security settings to policy.yaml');
      expect(message).toContain('does not merge');
    }
  });

  it('refuses a config.yaml-only key pasted into policy.yaml', () => {
    const { configDir, policyPath } = pair(BASE_CONFIG, 'active_model: z-cloud\n');
    expect(() => loadConfig(configDir, { trust: GLOBAL_CONFIG_TRUST, policyPath })).toThrow(
      /belongs in config\.yaml/,
    );
  });

  it('lists what policy.yaml accepts when the key is not recognised at all', () => {
    const { configDir, policyPath } = pair(BASE_CONFIG, 'wibble: 1\n');
    try {
      loadConfig(configDir, { trust: GLOBAL_CONFIG_TRUST, policyPath });
      throw new Error('expected loadConfig to throw');
    } catch (err) {
      const message = (err as Error).message;
      expect(message).toContain('policy.yaml accepts only');
      expect(message).toContain('model_hosts');
      expect(message).toContain('engines');
    }
  });

  it('names policy.yaml, not config.yaml, when the bad value is in the policy file', () => {
    const { configDir, policyPath } = pair(
      BASE_CONFIG,
      'permissions:\n  approval_timeout_minutes: soon\n',
    );
    try {
      loadConfig(configDir, { trust: GLOBAL_CONFIG_TRUST, policyPath });
      throw new Error('expected loadConfig to throw');
    } catch (err) {
      const message = (err as Error).message;
      expect(message).toContain('policy.yaml');
      expect(message).toContain('approval_timeout_minutes');
      // The line that names the file names the POLICY file: an owner told
      // "config.yaml is invalid" goes looking in the wrong file first.
      expect(message.split('\n')[1]).toContain('policy.yaml: permissions');
      expect(message.split('\n')[1]).not.toContain('config.yaml');
      expect(message).toContain(policyPath);
    }
  });

  it('refuses a permissions key Forge removed, by name, from the policy file', () => {
    // Zod drops unknown keys by default, so a deleted key left in the owner's
    // file would sit there doing nothing while still reading as if it configured
    // something. `permissionsSchema.ts` carries unknown keys to its refine for
    // exactly this, and `permissions` is read from both files, so one refusal
    // covers config.yaml and policy.yaml.
    const { configDir, policyPath } = pair(
      BASE_CONFIG,
      'permissions:\n  approval_stand_in:\n    model: keep\n',
    );
    try {
      loadConfig(configDir, { trust: GLOBAL_CONFIG_TRUST, policyPath });
      throw new Error('expected loadConfig to throw');
    } catch (err) {
      const message = (err as Error).message;
      expect(message).toContain(
        'permissions.approval_stand_in was removed in Forge 0.17.117 (the approval stand-in no longer exists). Delete it from policy.yaml.',
      );
      expect(message).toContain(policyPath);
    }
  });

  it('does not treat x_shared in both files as a duplicate key', () => {
    const { configDir, policyPath } = pair(
      `x_shared:\n  &ctx 131072\n${BASE_CONFIG}`,
      'x_shared:\n  &pctx true\n',
    );
    expect(() => loadConfig(configDir, { trust: GLOBAL_CONFIG_TRUST, policyPath })).not.toThrow();
  });

  it('refuses an unknown engine at load, naming the model and the engine', () => {
    const { configDir, policyPath } = pair(
      `active_model: strata
models:
  - name: strata
    provider: openai-compatible
    endpoint: http://127.0.0.1:8081
    engine: strata-8090
`,
      `engines:
  other-engine:
    unload_path: /unload
`,
    );
    expect(() => loadConfig(configDir, { trust: GLOBAL_CONFIG_TRUST, policyPath })).toThrow(
      /model "strata" names engine "strata-8090"/,
    );
  });

  it('warns about model-level exec fields while there is no policy file', () => {
    // The un-migrated state keeps the old shape working: the field is still there,
    // still used, and only warned about — refusing it here would stop every install
    // that has not run the migration from starting its servers at all.
    const { configDir, policyPath } = pair(
      `active_model: strata
groups:
  strata-8090:
    provider: openai-compatible
    endpoint: http://127.0.0.1:8081
models:
  - name: strata
    provider: openai-compatible
    endpoint: http://127.0.0.1:8081
    group: strata-8090
    start_command: ['python', 'N:/Strata/start_strata.py', '--config', 'x', 'solo']
    unload_path: /unload
`,
      undefined,
    );
    const config = loadConfig(configDir, { trust: GLOBAL_CONFIG_TRUST, policyPath });
    expect(config.models[0]?.start_command).toBeDefined();
    const warning = String(showWarningMessage.mock.calls[0]?.[0] ?? '');
    expect(warning).toContain('engine "strata-8090"');
    expect(warning).toContain('Move security settings to policy.yaml');
  });

  it('refuses a model-level exec field in config.yaml once the policy file exists', () => {
    // The acceptance criterion the plan names: adding `start_command` to a
    // config.yaml model now fails the load, and says where it belongs. From phase 3
    // an agent can edit config.yaml, and a model that could name its own
    // `start_command` would let that agent point Forge at any program on this
    // machine — which is why the engine lives in the owner's file.
    const { configDir, policyPath } = pair(
      `active_model: strata
models:
  - name: strata
    provider: openai-compatible
    endpoint: http://127.0.0.1:8081
    start_command: ['python', 'N:/Strata/start_strata.py']
    stop_command: ['python', 'N:/Strata/stop_strata.py']
    unload_path: /unload
    stop_on_exit: true
`,
      '# the owner made this file by hand\n',
    );
    try {
      loadConfig(configDir, { trust: GLOBAL_CONFIG_TRUST, policyPath });
      throw new Error('expected loadConfig to throw');
    } catch (err) {
      const message = (err as Error).message;
      expect(message).toContain('model "strata"');
      expect(message).toContain('start_command');
      expect(message).toContain('unload_path');
      expect(message).toContain(policyPath);
      expect(message).toContain('Move security settings to policy.yaml');
      expect(message).toContain(configDir);
    }
  });

  it('accepts the same model when its programs live in an engine', () => {
    // The state the migration produces: the model says `engine:`, the engine names
    // the programs, and the load succeeds with the same resolved server.
    const { configDir, policyPath } = pair(
      `active_model: strata
models:
  - name: strata
    provider: openai-compatible
    endpoint: http://127.0.0.1:8081
    engine: strata-8090
    stop_on_exit: true
`,
      `engines:
  strata-8090:
    start_command: ['python', 'N:/Strata/start_strata.py']
    stop_command: ['python', 'N:/Strata/stop_strata.py']
    unload_path: /unload
`,
    );
    const config = loadConfig(configDir, { trust: GLOBAL_CONFIG_TRUST, policyPath });
    expect(config.models[0]?.engine).toBe('strata-8090');
  });

  it('keeps memories.index_max_lines in config.yaml only and rejects invalid values', () => {
    const baseConfig = `active_model: strata
models:
  - name: strata
    provider: ollama
    endpoint: http://127.0.0.1:11434
`;
    const { configDir: okDir, policyPath: okPolicy } = pair(
      `${baseConfig}memories:\n  index_max_lines: 12\n`,
      '',
    );
    expect(
      loadConfig(okDir, { trust: GLOBAL_CONFIG_TRUST, policyPath: okPolicy }).memories
        ?.index_max_lines,
    ).toBe(12);

    const { configDir: badDir, policyPath: badPolicy } = pair(
      `${baseConfig}memories:\n  index_max_lines: 0\n`,
      '',
    );
    expect(() => loadConfig(badDir, { trust: GLOBAL_CONFIG_TRUST, policyPath: badPolicy })).toThrow(
      /index_max_lines/i,
    );

    const { configDir: policyOnlyDir, policyPath: policyOnlyPath } = pair(
      baseConfig,
      'memories:\n  index_max_lines: 12\n',
    );
    expect(() =>
      loadConfig(policyOnlyDir, { trust: GLOBAL_CONFIG_TRUST, policyPath: policyOnlyPath }),
    ).toThrow(/memories/);

    const { configDir: bothDir, policyPath: bothPath } = pair(
      `${baseConfig}memories:\n  index_max_lines: 12\n`,
      'memories:\n  index_max_lines: 12\n',
    );
    expect(() => loadConfig(bothDir, { trust: GLOBAL_CONFIG_TRUST, policyPath: bothPath })).toThrow(
      /memories/,
    );
  });
});
