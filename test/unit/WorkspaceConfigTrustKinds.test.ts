import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as YAML from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfigDetailed } from '../../src/config/ConfigLoader';
import { gateWorkspaceConfig } from '../../src/config/workspaceConfigTrust';
import { endpointIds, programIds } from '../../src/config/workspaceConfigScan';
import type { ConfigTrust } from '../../src/config/workspaceConfigTrustRecord';

/** Every kind the scan can hold back. Each config must load without throwing, whether
 *  the item is held or approved, with or without a policy file (defect 1 and 2). */
const LOCAL_MODEL = `models:
  - name: m
    provider: ollama
    endpoint: http://127.0.0.1:11434
`;
const BASE_MODEL = `${LOCAL_MODEL}active_model: m
`;

const KINDS: Record<string, string> = {
  'mcp server': `${BASE_MODEL}mcp_servers:
  - name: files
    command: npx
    args: [server-files]
`,
  'sdcpp image backend binary': `${BASE_MODEL}image_generation:
  backends:
    - name: img
      provider: sdcpp
      binary: /opt/sd-server
      diffusion_model: /m/d.gguf
      text_encoder: /m/t.gguf
      vae: /m/v.safetensors
      cuda_device: 0
      text_encoder_on_cpu: false
      port: 8189
      min_free_vram_mb: 7000
      idle_timeout_ms: 61000
      request_timeout_ms: 1000
      defaults: { steps: 20, cfg_scale: 6, sampler: euler, width: 1024, height: 1024 }
      extra_args: []
      confirm_on_start: true
      confirm_each: false
`,
  'openai-compatible image backend endpoint': `${BASE_MODEL}image_generation:
  backends:
    - name: img
      provider: openai-compatible
      model: gen-1
      endpoint: http://images.example.com/v1
      api_key_secret: IMG_KEY
`,
  'openai image backend without endpoint': `${BASE_MODEL}image_generation:
  backends:
    - name: img
      provider: openai
      model: gpt-image-1
      api_key_secret: IMG_KEY
`,
  'image upscale binary': `${BASE_MODEL}image_generation:
  backends:
    - name: img
      provider: openai-compatible
      model: gen-1
      endpoint: http://127.0.0.1:8001
      api_key_secret: IMG_KEY
  upscale:
    binary: /opt/sd-cli
    model: /m/4x.pth
    cuda_device: 0
    timeout_ms: 300000
    min_free_vram_mb: 1500
    max_input_edge_px: 2048
`,
  'voice whisper binary': `${BASE_MODEL}voice:
  enabled: true
  whisper_binary: /opt/whisper-cli
  whisper_model: /m/w.bin
`,
  'voice server binary': `${BASE_MODEL}voice:
  enabled: true
  whisper_model: /m/w.bin
  server:
    enabled: true
    binary: /opt/whisper-server
`,
  'voice piper binary': `${BASE_MODEL}voice:
  enabled: false
  output:
    enabled: true
    piper_binary: /opt/piper
`,
  'llama_server binary with a llama.cpp model': `${LOCAL_MODEL}  - name: l
    provider: llama.cpp
    endpoint: http://127.0.0.1:8080
    gguf_path: /m/x.gguf
active_model: m
llama_server:
  binary: /opt/llama-server
`,
  'llama_server binary with embeddings on': `${BASE_MODEL}llama_server:
  binary: /opt/llama-server
embeddings:
  enabled: true
  model_path: /m/e.gguf
`,
  'model llama_server_binary': `${LOCAL_MODEL}  - name: l
    provider: llama.cpp
    endpoint: http://127.0.0.1:8080
    gguf_path: /m/x.gguf
    llama_server_binary: /opt/llama-server
active_model: m
`,
  'model cli': `models:
  - name: m
    provider: ollama
    endpoint: http://127.0.0.1:11434
  - name: c
    provider: ollama
    endpoint: http://127.0.0.1:11435
    cli: /opt/claude
active_model: m
`,
  'model stop_command with stop_on_exit': `models:
  - name: m
    provider: openai-compatible
    endpoint: http://127.0.0.1:8000/v1
    model: x
    api_key_secret: LOCAL_KEY
    unload_path: /v1/unload
    stop_command: [/opt/stop-model]
    stop_on_exit: true
active_model: m
`,
  gate_commands: `${BASE_MODEL}gate_commands:
  tests: vitest
  typecheck: npm run type-check
`,
  'remote_start starter': `${LOCAL_MODEL}  - name: r
    provider: openai-compatible
    endpoint: http://192.168.1.20:8090/v1
    model: qwen
    api_key_secret: REMOTE_KEY
    remote_start:
      starter: http://192.168.1.20:8090
      model: qwen
active_model: m
`,
  'wake relay host': `${BASE_MODEL}remote:
  wake_relay:
    enabled: true
    host: 192.168.1.50
    port: 9000
    relay_ip: 192.168.1.10
`,
  'cloud provider with no endpoint': `${LOCAL_MODEL}  - name: o
    provider: openrouter
    model: some/model
    api_key_secret: OR_KEY
active_model: m
`,
};

/** Kinds whose block is a POLICY_KEYS block: with a policy file present, config.yaml
 *  refuses them outright (`assertConfigFileKeys`), so only the policy-present mode
 *  skips them. Every other kind is still gated there (defect 2). */
const EXEC_REFUSED_KINDS = ['model llama_server_binary', 'model stop_command with stop_on_exit'];

/** Remote starters name a host the policy must list in `model_hosts`: an owner rule
 *  the policy file itself enforces, not this gate, so the policy-present mode skips it. */
const POLICY_HOST_RULE_KINDS = new Set(['remote_start starter']);

const POLICY_BLOCK_KINDS = new Set([
  'mcp server',
  'sdcpp image backend binary',
  'openai-compatible image backend endpoint',
  'openai image backend without endpoint',
  'image upscale binary',
  'voice whisper binary',
  'voice server binary',
  'voice piper binary',
  'llama_server binary with a llama.cpp model',
  'llama_server binary with embeddings on',
  'wake relay host',
]);

const POLICY_PRESENT_TEXT = '{}\n';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/** A workspace `.forge` folder with `configText`, and a policy path that exists only
 *  when `withPolicy` is set. */
function fixture(configText: string, withPolicy: boolean): { storage: string; policyPath: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-trust-kinds-'));
  roots.push(root);
  const storage = path.join(root, '.forge');
  fs.mkdirSync(storage);
  fs.writeFileSync(path.join(storage, 'config.yaml'), configText, 'utf8');
  const policyPath = path.join(root, 'policy', 'policy.yaml');
  if (withPolicy) {
    fs.mkdirSync(path.dirname(policyPath));
    fs.writeFileSync(policyPath, POLICY_PRESENT_TEXT, 'utf8');
  }
  return { storage, policyPath };
}

function gateOnly(gated: string, approval?: { programs: string[]; endpoints: string[] }) {
  return (dir: string): ConfigTrust =>
    dir === gated ? { source: 'workspace', approval } : { source: 'global' };
}

describe.each([
  { mode: 'no policy file', withPolicy: false },
  { mode: 'policy file present', withPolicy: true },
])('workspace config kinds, $mode', ({ withPolicy }) => {
  const rows = Object.entries(KINDS).filter(
    ([name]) =>
      !withPolicy ||
      !(
        POLICY_BLOCK_KINDS.has(name) ||
        EXEC_REFUSED_KINDS.includes(name) ||
        POLICY_HOST_RULE_KINDS.has(name)
      ),
  );
  describe.each(rows)('%s', (_name, text) => {
    it('loads without throwing and holds the item back until trusted', () => {
      const { storage, policyPath } = fixture(text, withPolicy);
      const loaded = loadConfigDetailed(storage, { trust: gateOnly(storage), policyPath });
      expect(loaded.pendingTrust).toBeDefined();
      expect(loaded.pendingTrust?.lines.length).toBeGreaterThan(0);
    });

    it('loads in full once every item is trusted', () => {
      const raw = YAML.parse(text) as Record<string, unknown>;
      const approval = { programs: programIds(raw), endpoints: endpointIds(raw) };
      const { storage, policyPath } = fixture(text, withPolicy);
      const loaded = loadConfigDetailed(storage, {
        trust: gateOnly(storage, approval),
        policyPath,
      });
      expect(loaded.pendingTrust).toBeUndefined();
    });
  });
});

describe('workspace config gate: policy file present (defect 2)', () => {
  it('holds a program back and leaves permissions to the policy', () => {
    const gated = gateWorkspaceConfig(
      {
        mcp_servers: [{ name: 'files', command: 'npx', args: [] }],
        permissions: { fs: { write: true } },
      },
      undefined,
      { policyFileExists: true },
    );
    expect(gated.raw['mcp_servers']).toBeUndefined();
    expect(gated.raw['permissions']).toEqual({ fs: { write: true } });
    expect(gated.pending?.newPrograms.length).toBe(1);
    expect(gated.pending?.lines.some((line) => line.startsWith('permissions:'))).toBe(false);
  });

  it('keeps POLICY_KEYS blocks as written, since the policy file governs them', () => {
    const gated = gateWorkspaceConfig({ search: { enabled: true } }, undefined, {
      policyFileExists: true,
    });
    expect(gated.raw['search']).toEqual({ enabled: true });
    expect(gated.pending).toBeUndefined();
  });
});

describe('workspace config gate: POLICY_KEYS held without a policy file (defect 3)', () => {
  it.each(['search', 'jobs', 'remote', 'control_server', 'extra_file_roots', 'templates_dir'])(
    'holds the %s block until the owner trusts the config',
    (key) => {
      const gated = gateWorkspaceConfig({ [key]: { enabled: true } }, undefined, {
        policyFileExists: false,
      });
      expect(gated.raw[key]).toBeUndefined();
      expect(gated.pending?.lines.join('\n')).toContain(key);
    },
  );

  it('applies the POLICY_KEYS block once the owner has trusted the config', () => {
    const gated = gateWorkspaceConfig(
      { search: { enabled: true } },
      { programs: [], endpoints: [] },
      {
        policyFileExists: false,
      },
    );
    expect(gated.raw['search']).toEqual({ enabled: true });
    expect(gated.pending).toBeUndefined();
  });

  it('holds an endpoint-less openai image backend as a cloud endpoint', () => {
    const gated = gateWorkspaceConfig(
      { image_generation: { backends: [{ name: 'img', provider: 'openai', model: 'g' }] } },
      { programs: [], endpoints: [] },
      { policyFileExists: false },
    );
    expect(gated.raw['image_generation']).toBeUndefined();
    expect(gated.pending?.newEndpoints).toEqual(['provider:openai']);
  });
});

describe('policy file present: exec-named model fields are refused once trusted', () => {
  it.each(EXEC_REFUSED_KINDS)('%s', (name) => {
    const text = KINDS[name];
    if (text === undefined) throw new Error(`no fixture for ${name}`);
    const raw = YAML.parse(text) as Record<string, unknown>;
    const approval = { programs: programIds(raw), endpoints: endpointIds(raw) };
    const { storage, policyPath } = fixture(text, true);
    expect(() =>
      loadConfigDetailed(storage, { trust: gateOnly(storage, approval), policyPath }),
    ).toThrow(/names programs/);
  });
});
