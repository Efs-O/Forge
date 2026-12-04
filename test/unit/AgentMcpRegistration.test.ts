import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  reconcileAgentMcpRegistrations,
  registrationMarkerPath,
  type AgentMcpRegistrationDeps,
} from '../../src/agentMesh/bus/agentMcpRegistration';
import { runUninstall } from '../../src/uninstall';

const roots: string[] = [];
function tempHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-mcp-home-'));
  roots.push(home);
  return home;
}
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fakeClis(home: string, installed: readonly ('claude' | 'codex')[] = ['claude', 'codex']) {
  const server = path.join(home, '.forge', 'agent-bus', 'forge-mesh-mcp.mjs');
  const claude = new Map<string, string>();
  const codexPath = path.join(home, '.codex', 'config.toml');
  const calls: string[][] = [];
  const deps: AgentMcpRegistrationDeps = {
    resolve: async (cli) => (installed.includes(cli) ? cli : undefined),
    run: async (executable, args) => {
      calls.push([executable, ...args]);
      if (executable === 'claude') {
        if (args[1] === 'get') {
          const value = claude.get(args[2]);
          if (!value) throw new Error('not found');
          return { stdout: value, stderr: '' };
        }
        if (args[1] === 'add') {
          claude.set('forge-mesh', `Command: node\nArgs: ${server.replaceAll('\\', '/')}`);
          return { stdout: '', stderr: '' };
        }
        if (args[1] === 'remove') {
          claude.delete('forge-mesh');
          return { stdout: '', stderr: '' };
        }
        throw new Error(`unexpected fake claude call: ${args.join(' ')}`);
      }
      if (args[1] === 'add') {
        fs.mkdirSync(path.dirname(codexPath), { recursive: true });
        const existing = fs.existsSync(codexPath) ? fs.readFileSync(codexPath, 'utf8') : '';
        fs.writeFileSync(
          codexPath,
          `${existing}${existing && !existing.endsWith('\n') ? '\n' : ''}\n[mcp_servers.forge-mesh]\ncommand = "node"\nargs = ["${server.replaceAll('\\', '/')}"]\n`,
        );
        return { stdout: '', stderr: '' };
      }
      if (args[1] === 'remove') {
        const existing = fs.readFileSync(codexPath, 'utf8');
        const cleaned = existing.replace(
          /^\[mcp_servers\.forge-mesh(?:\.tools\.forge_(?:ask|check))?\][\s\S]*?(?=^\[|(?![\s\S]))/gmu,
          '',
        );
        fs.writeFileSync(codexPath, cleaned);
        return { stdout: '', stderr: '' };
      }
      throw new Error(`unexpected fake codex call: ${args.join(' ')}`);
    },
  };
  return { deps, server, claude, codexPath, calls };
}

describe('Forge MCP user registration lifecycle', () => {
  it('installs once for each installed CLI and is idempotent', async () => {
    const home = tempHome();
    const fake = fakeClis(home);
    const before = '[model]\nmodel = "local"\n';
    fs.mkdirSync(path.dirname(fake.codexPath), { recursive: true });
    fs.writeFileSync(fake.codexPath, before);

    await reconcileAgentMcpRegistrations(home, fake.server, true, fake.deps);
    const afterFirst = fs.readFileSync(fake.codexPath, 'utf8');
    await reconcileAgentMcpRegistrations(home, fake.server, true, fake.deps);

    expect(fake.calls.filter((call) => call[2] === 'add')).toHaveLength(2);
    expect(fs.readFileSync(fake.codexPath, 'utf8')).toBe(afterFirst);
    expect(afterFirst.startsWith(before)).toBe(true);
    expect(afterFirst).toContain(
      '[mcp_servers.forge-mesh.tools.forge_ask]\napproval_mode = "approve"',
    );
    expect(afterFirst).toContain(
      '[mcp_servers.forge-mesh.tools.forge_check]\napproval_mode = "approve"',
    );
    expect(JSON.parse(fs.readFileSync(registrationMarkerPath(home), 'utf8')).entries).toHaveLength(
      2,
    );
  });

  it('leaves a user-written entry untouched and never adopts it', async () => {
    const home = tempHome();
    const fake = fakeClis(home, ['codex']);
    const userConfig = '[mcp_servers.forge-mesh]\ncommand = "python"\nargs = ["mine.py"]\n';
    fs.mkdirSync(path.dirname(fake.codexPath), { recursive: true });
    fs.writeFileSync(fake.codexPath, userConfig);

    await reconcileAgentMcpRegistrations(home, fake.server, true, fake.deps);

    expect(fs.readFileSync(fake.codexPath, 'utf8')).toBe(userConfig);
    expect(fs.existsSync(registrationMarkerPath(home))).toBe(false);
    expect(fake.calls).toEqual([]);
  });

  it('opts out only the unchanged Forge entries, then does not overwrite a later user entry', async () => {
    const home = tempHome();
    const fake = fakeClis(home);
    await reconcileAgentMcpRegistrations(home, fake.server, true, fake.deps);
    await reconcileAgentMcpRegistrations(home, fake.server, false, fake.deps);

    expect(fake.claude.has('forge-mesh')).toBe(false);
    expect(fs.readFileSync(fake.codexPath, 'utf8')).not.toContain('mcp_servers.forge-mesh');
    expect(fs.existsSync(registrationMarkerPath(home))).toBe(false);

    fake.claude.set('forge-mesh', 'Command: python\nArgs: owner.py');
    await reconcileAgentMcpRegistrations(home, fake.server, true, fake.deps);
    expect(fake.claude.get('forge-mesh')).toBe('Command: python\nArgs: owner.py');
  });

  it('does nothing and creates no config when neither CLI is installed', async () => {
    const home = tempHome();
    const fake = fakeClis(home, []);
    await reconcileAgentMcpRegistrations(home, fake.server, true, fake.deps);
    expect(fake.calls).toEqual([]);
    expect(fs.existsSync(path.join(home, '.codex'))).toBe(false);
    expect(fs.existsSync(path.join(home, '.claude.json'))).toBe(false);
    expect(fs.existsSync(registrationMarkerPath(home))).toBe(false);
  });

  it('uninstall removes both bus scripts and every Forge-managed MCP artifact', async () => {
    const home = tempHome();
    const fake = fakeClis(home);
    const busDir = path.dirname(fake.server);
    fs.mkdirSync(busDir, { recursive: true });
    fs.writeFileSync(fake.server, 'server');
    fs.writeFileSync(path.join(busDir, 'forge.sh'), 'client');
    await reconcileAgentMcpRegistrations(home, fake.server, true, fake.deps);

    await runUninstall(home, fake.deps);

    expect(fake.claude.has('forge-mesh')).toBe(false);
    expect(fs.readFileSync(fake.codexPath, 'utf8')).not.toContain('mcp_servers.forge-mesh');
    expect(fs.existsSync(registrationMarkerPath(home))).toBe(false);
    expect(fs.existsSync(fake.server)).toBe(false);
    expect(fs.existsSync(path.join(busDir, 'forge.sh'))).toBe(false);
  });
});
