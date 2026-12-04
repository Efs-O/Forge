import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { CLIENT_SCRIPT } from '../../src/agentMesh/bus/busContent';
import { TEST_BASH } from '../support/bash';

const roots: string[] = [];
const session = '00000000-0000-4000-8000-000000000001';
const exchange = '00000000-0000-4000-8000-000000000002';
const digest = 'a'.repeat(64);
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

interface FixtureWindow {
  port: number;
  match: number;
  holds: boolean;
  status: number;
}
function run(
  args: string[],
  input = 'owner task\nwith "quotes"',
  fail = false,
  wsl = false,
  windows?: FixtureWindow[],
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-bridge-cli-'));
  roots.push(root);
  fs.writeFileSync(path.join(root, 'forge.sh'), CLIENT_SCRIPT);
  fs.writeFileSync(
    path.join(root, 'endpoint.json'),
    JSON.stringify(
      {
        url: 'http://127.0.0.1:18799',
        token: 'fixture-token',
      },
      null,
      2,
    ),
  );
  if (windows) {
    fs.mkdirSync(path.join(root, 'endpoints'));
    windows.forEach((window, index) =>
      fs.writeFileSync(
        path.join(root, 'endpoints', `${index}.json`),
        JSON.stringify({ url: `http://127.0.0.1:${window.port}`, token: 'fixture-token' }, null, 2),
      ),
    );
  }
  const fixtures = windows ?? [{ port: 18799, match: 1, holds: false, status: 200 }];
  const discovery = fixtures
    .map(
      (window) => `
      *:${window.port}/agent/holds-link) printf '%s' '{"holdsLink":${window.holds},"cwdMatch":${window.match}}'; return 0;;
      *:${window.port}/agent/peer/who) printf '%s\\n%s' '{"pair_id":"pair","targets":[],"owner_window_id":"remote-owner"}' '${window.status}'; return ${window.status === 200 ? 0 : 22};;
  `,
    )
    .join('');
  const envFile = path.join(root, 'env.sh');
  fs.writeFileSync(
    envFile,
    `record_curl() {
    printf '%s\\n' "$@" >> "$BRIDGE_TEST_ROOT/args"
    local url="\${!#}"
    case "$url" in ${discovery} esac
    for arg in "$@"; do
      case "$arg" in text@*) local prompt="\${arg#text@}"; cat "\${prompt#WIN:}" > "$BRIDGE_TEST_ROOT/prompt";; esac
    done
    printf '%s\\n' '{"exchange_id":"${exchange}","admission":{"kind":"pending"}}'
    return ${fail ? 28 : 0}
  }
  curl() { record_curl "$@"; }
  curl.exe() { record_curl "$@"; }
  wslpath() { printf 'WIN:%s' "$2"; }
`,
  );
  if (!TEST_BASH) throw new Error('Git Bash is required for this test on Windows.');
  const result = spawnSync(TEST_BASH, [path.join(root, 'forge.sh'), ...args], {
    input,
    encoding: 'utf8',
    timeout: 10_000,
    env: {
      ...process.env,
      BASH_ENV: envFile,
      BRIDGE_TEST_ROOT: root,
      CODEX_SESSION_ID: session,
      WSL_DISTRO_NAME: wsl ? 'Fixture' : '',
    },
  });
  return {
    ...result,
    args: fs.existsSync(path.join(root, 'args'))
      ? fs.readFileSync(path.join(root, 'args'), 'utf8')
      : '',
    prompt: fs.existsSync(path.join(root, 'prompt'))
      ? fs.readFileSync(path.join(root, 'prompt'), 'utf8')
      : '',
  };
}

describe('cross-machine CLI uses only the authenticated local bridge API', () => {
  it('sends exact prompt bytes with source identity and no proof/model inputs', () => {
    const result = run(['say', 'codex', '--machine', 'laptop', '--new']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.args).toContain('http://127.0.0.1:18799/agent/peer/send');
    expect(result.args).toContain(`sessionId=${session}`);
    expect(result.args).toContain('kind=codex');
    expect(result.args).toContain('machine=laptop');
    expect(result.args).toContain('target=forge');
    expect(result.prompt).toBe('owner task\nwith "quotes"');
    expect(result.stderr).toContain('acceptance is not completion');
    expect(result.args).not.toContain('proof');
  });
  it('addresses only a returned bridge conversation or a new configured Codex task', () => {
    const follow = run(['send', 'codex', 'forge', '--machine', 'desktop', '--to', exchange]);
    expect(follow.status, follow.stderr).toBe(0);
    expect(follow.args).toContain(`conversation_id=${exchange}`);
    const codex = run(['say', 'codex', '--machine', 'laptop', '--target', 'codex']);
    expect(codex.status, codex.stderr).toBe(0);
    expect(codex.args).toContain('target=codex');
  });
  it('translates WSL text@files for Windows curl without changing prompt bytes', () => {
    const input = 'Line one\r\nUnicode 🔧 and "quotes"\t\nlast\n\n';
    const result = run(['say', 'codex', '--machine', 'laptop', '--new'], input, false, true);
    expect(result.status, result.stderr).toBe(0);
    expect(result.args).toContain('text@WIN:/');
    expect(result.prompt).toBe(input);
    expect(result.args).toContain(`sessionId=${session}`);
  });
  it('reads before digest-bound acknowledgement through separate local routes', () => {
    const read = run(['read-verdict', 'codex', exchange, '--machine', 'laptop']);
    expect(read.status, read.stderr).toBe(0);
    expect(read.args).toContain('/agent/peer/verdict');
    expect(read.args).toContain(`id=${exchange}`);
    const ack = run(['ack-verdict', 'codex', exchange, '--machine', 'laptop', '--sha256', digest]);
    expect(ack.status, ack.stderr).toBe(0);
    expect(ack.args).toContain('/agent/peer/ack');
    expect(ack.args).toContain(`sha256=${digest}`);
  });
  it('supports explicit read-only peer discovery', () => {
    const result = run(['who', '--machine', 'desktop']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.args).toContain('/agent/peer/who');
    expect(result.args).not.toContain('sessionId=');
  });
  it('selects the bound owner instead of a linked nonowner and posts only once', () => {
    const result = run(['say', 'codex', '--machine', 'laptop', '--new'], 'task', false, false, [
      { port: 18800, match: 10, holds: true, status: 409 },
      { port: 18801, match: 10, holds: false, status: 200 },
    ]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.args).toContain('http://127.0.0.1:18801/agent/peer/send');
    expect(result.args).not.toContain('http://127.0.0.1:18800/agent/peer/send');
    expect(result.args.match(/\/agent\/peer\/send/gu)).toHaveLength(1);
    expect(result.args.indexOf('/agent/peer/who')).toBeLessThan(
      result.args.indexOf('/agent/peer/send'),
    );
  });
  it('rejects ambiguous matching owners without posting any work', () => {
    const result = run(['say', 'codex', '--machine', 'laptop'], 'task', false, false, [
      { port: 18800, match: 10, holds: false, status: 200 },
      { port: 18801, match: 10, holds: true, status: 200 },
    ]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('more than one matching local window');
    expect(result.args).not.toContain('/agent/peer/send');
  });
  it('excludes an unrelated owner and refuses no matching owner without a focused-window fallback', () => {
    const result = run(['say', 'codex', '--machine', 'laptop'], 'task', false, false, [
      { port: 18800, match: 0, holds: false, status: 200 },
      { port: 18801, match: 10, holds: true, status: 409 },
    ]);
    expect(result.status).toBe(1);
    expect(result.args).not.toContain('http://127.0.0.1:18800/agent/peer/who');
    expect(result.args).not.toContain('/agent/peer/send');
  });
  it.each([
    ['stop', 'codex', '--machine', 'laptop'],
    ['say', 'codex', '--machine', 'internet'],
    ['say', 'codex', '--machine', 'laptop', '--model', 'arbitrary'],
    ['say', 'codex', '--machine', 'laptop', '--target', 'codex', '--target', 'forge'],
    ['say', 'codex', '--machine', 'laptop', '-', '-'],
    ['say', 'codex', '--machine', 'laptop', '--new', '--to', exchange],
    ['say', 'codex', '--machine', 'laptop', '--target', 'codex', '--to', exchange],
    ['ack-verdict', 'codex', exchange, '--machine', 'laptop'],
    ['read-verdict', 'codex', '../unsafe', '--machine', 'laptop'],
  ])('refuses unsupported/ambiguous arguments before contacting Forge: %j', (...args) => {
    const result = run(args);
    expect(result.status).toBe(2);
    expect(result.args).toBe('');
  });
  it('does not retry an uncertain operation', () => {
    const result = run(['say', 'codex', '--machine', 'laptop'], 'task', true);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('do not resend work automatically');
    expect(result.args.match(/\/agent\/peer\/send/gu)).toHaveLength(1);
  });
});
