/** User-scope Claude Code and Codex MCP registrations owned by Forge. */
import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { z } from 'zod';
import { buildCliProcessInvocation, buildCliSpawnEnvironment } from '../../cliAgents/cliInvocation';
import { resolveCliExecutable } from '../../cliAgents/resolveCliExecutable';
import { writeFileAtomicSync } from '../../util/atomicWrite';
import { parseJson } from '../../util/jsonInput';
import { describeError, errorMessage } from '../../util/describeError';
import { errorCode } from '../../util/errorCode';

const execFileAsync = promisify(childProcess.execFile);
const SERVER_NAME = 'forge-mesh';
const MarkerSchema = z.object({
  version: z.literal(1),
  entries: z.array(
    z.object({
      cli: z.enum(['claude', 'codex']),
      configPath: z.string(),
      name: z.literal(SERVER_NAME),
      command: z.literal('node'),
      args: z.tuple([z.string()]),
      approvalMode: z.literal('approve').optional(),
    }),
  ),
});
type Registration = z.infer<typeof MarkerSchema>['entries'][number];

export interface AgentMcpRegistrationDeps {
  resolve?: (cli: 'claude' | 'codex') => Promise<string | undefined>;
  run?: (executable: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;
  log?: (message: string) => void;
}

export function registrationMarkerPath(home: string): string {
  return path.join(home, '.forge', 'agent-bus', 'mcp-registrations.json');
}

/** The marker's entries, or none. A missing marker is the normal case (nothing
 *  has been registered); a corrupt one is said through `log` rather than to the
 *  output channel, because this module ships in the `vscode:uninstall` bundle,
 *  which has no `vscode` module and so no logger. */
function readMarker(file: string, log: (message: string) => void): Registration[] {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') {
      log(`could not read ${file}: ${describeError(error)}; treated as no registrations`);
    }
    return [];
  }
  const json = parseJson(raw);
  if (!json.ok) {
    log(
      `registration marker at ${file} is not valid JSON: ${describeError(json.error)}; treated as no registrations`,
    );
    return [];
  }
  const parsed = MarkerSchema.safeParse(json.value);
  if (!parsed.success) {
    log(`registration marker at ${file} is not a registration marker; treated as no registrations`);
    return [];
  }
  return parsed.data.entries;
}

function writeMarker(file: string, entries: Registration[]): void {
  if (!entries.length) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomicSync(file, `${JSON.stringify({ version: 1, entries }, null, 2)}\n`);
}

function entryFor(cli: Registration['cli'], home: string, serverPath: string): Registration {
  const cliServerPath = serverPath.replaceAll('\\', '/');
  return {
    cli,
    configPath:
      cli === 'claude' ? path.join(home, '.claude.json') : path.join(home, '.codex', 'config.toml'),
    name: SERVER_NAME,
    command: 'node',
    args: [cliServerPath],
    ...(cli === 'codex' ? { approvalMode: 'approve' as const } : {}),
  };
}

function sameRegistration(left: Registration, right: Registration): boolean {
  return (
    left.cli === right.cli &&
    left.configPath === right.configPath &&
    left.name === right.name &&
    left.command === right.command &&
    left.approvalMode === right.approvalMode &&
    JSON.stringify(left.args) === JSON.stringify(right.args)
  );
}

function codexEntryPresent(config: string): boolean {
  return /^\[mcp_servers\.forge-mesh\]\s*$/mu.test(config);
}

function codexEntryMatches(config: string, entry: Registration): boolean {
  const section = config.match(
    /^\[mcp_servers\.forge-mesh\]\s*\r?\n([\s\S]*?)(?=^\[|(?![\s\S]))/mu,
  )?.[1];
  if (!section) return false;
  const command = section.match(/^command\s*=\s*(["'])(.*?)\1\s*$/mu)?.[2];
  const args = section.match(/^args\s*=\s*\[\s*(["'])(.*?)\1\s*\]\s*$/mu)?.[2];
  return (
    command === entry.command &&
    args === entry.args[0] &&
    ['forge_ask', 'forge_check'].every((tool) =>
      new RegExp(
        `^\\[mcp_servers\\.forge-mesh\\.tools\\.${tool}\\]\\s*\\r?\\napproval_mode\\s*=\\s*["']approve["']\\s*$`,
        'mu',
      ).test(config),
    )
  );
}

function approvalSections(): string {
  return ['forge_ask', 'forge_check']
    .map((tool) => `[mcp_servers.forge-mesh.tools.${tool}]\napproval_mode = "approve"`)
    .join('\n\n');
}

function appendApprovalSections(configPath: string): void {
  const current = fs.readFileSync(configPath, 'utf8');
  const askPresent = current.includes('[mcp_servers.forge-mesh.tools.forge_ask]');
  const checkPresent = current.includes('[mcp_servers.forge-mesh.tools.forge_check]');
  if (askPresent && checkPresent) return;
  if (askPresent || checkPresent) {
    throw new Error('Codex MCP approval config is partial; left it unchanged.');
  }
  const next = `${current}${current.endsWith('\n') || current.length === 0 ? '' : '\n'}\n${approvalSections()}\n`;
  // Codex itself parsed the existing file during `mcp add`; validate that the
  // newly appended table names and values are the exact managed entries.
  if (!next.includes('approval_mode = "approve"'))
    throw new Error('Codex approval config was not written.');
  const mode = fs.statSync(configPath).mode & 0o777;
  writeFileAtomicSync(configPath, next, { mode });
}

async function defaultResolve(cli: 'claude' | 'codex'): Promise<string | undefined> {
  try {
    return await resolveCliExecutable(cli, cli);
  } catch {
    return undefined;
  }
}

async function defaultRun(
  executable: string,
  args: string[],
): Promise<{ stdout: string; stderr: string }> {
  // An npm `.cmd` shim cannot be run by execFile on Windows (spawn EINVAL), so
  // build the argv the way every other CLI spawn does: the shim's node target
  // directly, or an escaped cmd.exe line.
  const invocation = await buildCliProcessInvocation({ executable, args, cwd: os.homedir() });
  const result = await execFileAsync(invocation.file, invocation.args, {
    cwd: os.homedir(),
    env: buildCliSpawnEnvironment(process.env, {}, invocation.refreshedPath),
    windowsHide: true,
    maxBuffer: 1024 * 1024,
    ...(invocation.windowsCmdWrapped ? { windowsVerbatimArguments: true } : {}),
  });
  return { stdout: result.stdout, stderr: result.stderr };
}

async function reconcileClaude(
  entry: Registration,
  executable: string,
  enabled: boolean,
  prior: Registration | undefined,
  run: NonNullable<AgentMcpRegistrationDeps['run']>,
  log: (message: string) => void,
): Promise<boolean> {
  let current: { stdout: string; stderr: string } | undefined;
  try {
    current = await run(executable, ['mcp', 'get', SERVER_NAME]);
  } catch {
    current = undefined;
  }
  const matches = Boolean(
    current &&
    prior &&
    sameRegistration(prior, entry) &&
    current.stdout.includes(entry.args[0]) &&
    /\bnode\b/u.test(current.stdout),
  );
  if (!enabled) {
    if (!matches) return false;
    await run(executable, ['mcp', 'remove', '--scope', 'user', SERVER_NAME]);
    return false;
  }
  if (current) {
    if (!matches)
      log('Claude Code already has a user MCP entry named forge-mesh; left it unchanged.');
    return matches;
  }
  await run(executable, [
    'mcp',
    'add',
    '--scope',
    'user',
    SERVER_NAME,
    '--',
    'node',
    entry.args[0],
  ]);
  return true;
}

async function reconcileCodex(
  entry: Registration,
  executable: string,
  enabled: boolean,
  prior: Registration | undefined,
  run: NonNullable<AgentMcpRegistrationDeps['run']>,
  log: (message: string) => void,
): Promise<boolean> {
  let config = '';
  try {
    config = fs.readFileSync(entry.configPath, 'utf8');
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
  const present = codexEntryPresent(config);
  const matches = Boolean(
    present && prior && sameRegistration(prior, entry) && codexEntryMatches(config, entry),
  );
  if (!enabled) {
    if (!matches) return false;
    await run(executable, ['mcp', 'remove', SERVER_NAME]);
    const after = fs.existsSync(entry.configPath) ? fs.readFileSync(entry.configPath, 'utf8') : '';
    const cleaned = after.replace(
      /^\[mcp_servers\.forge-mesh\.tools\.forge_(?:ask|check)\]\r?\napproval_mode\s*=\s*["']approve["']\r?\n?/gmu,
      '',
    );
    if (cleaned !== after) {
      const mode = fs.statSync(entry.configPath).mode & 0o777;
      writeFileAtomicSync(entry.configPath, cleaned, { mode });
    }
    return false;
  }
  if (present && !matches) {
    log('Codex already has a user MCP entry named forge-mesh; left it unchanged.');
    return false;
  }
  if (matches) return true;
  await run(executable, ['mcp', 'add', SERVER_NAME, '--', 'node', entry.args[0]]);
  appendApprovalSections(entry.configPath);
  return true;
}

/** Install or remove only registrations whose marker and current value agree. */
export async function reconcileAgentMcpRegistrations(
  home: string,
  serverPath: string,
  enabled: boolean,
  deps: AgentMcpRegistrationDeps = {},
): Promise<void> {
  const marker = registrationMarkerPath(home);
  const log = deps.log ?? (() => undefined);
  const previous = readMarker(marker, log);
  const resolve = deps.resolve ?? defaultResolve;
  const run = deps.run ?? defaultRun;
  const next: Registration[] = [];
  for (const cli of ['claude', 'codex'] as const) {
    const prior = previous.find((item) => item.cli === cli && item.name === SERVER_NAME);
    if (!enabled && !prior) continue;
    const executable = await resolve(cli);
    if (!executable) {
      if (prior) next.push(prior);
      continue;
    }
    const entry = entryFor(cli, home, serverPath);
    try {
      const managed =
        cli === 'claude'
          ? await reconcileClaude(entry, executable, enabled, prior, run, log)
          : await reconcileCodex(entry, executable, enabled, prior, run, log);
      if (enabled && managed) next.push(entry);
    } catch (error) {
      log(`${cli} MCP registration failed: ${errorMessage(error)}`);
      if (prior && sameRegistration(prior, entry)) next.push(prior);
    }
  }
  writeMarker(marker, next);
}
