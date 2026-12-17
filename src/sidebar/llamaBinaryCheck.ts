/**
 * Pure checks for "the llama-server Forge was pointed at is the wrong llama.cpp
 * executable": the name a browsed file carries, and the flags its `--help`
 * answers with. Kept out of `FirstRunWizard.ts` (the `wizardExtras.ts` /
 * `trustSwitches.ts` precedent) so that file stays under eslint's `max-lines`,
 * and written against an injected sibling probe so the logic is testable
 * without a disk.
 */

/** llama.cpp executables that are NOT the server. A match means
 *  `llama_server.binary` points at a tool from the same build that cannot
 *  serve a chat: `llama.exe` exits 0 on `--version` just like the server. */
const NON_SERVER_BASENAMES = new Set([
  'llama',
  'llama.exe',
  'llama-cli',
  'llama-cli.exe',
  'llama-run',
  'llama-run.exe',
  'llama-bench',
  'llama-bench.exe',
  'llama-quantize',
  'llama-quantize.exe',
]);

/** The file name of a path, read off the last `/` or `\` so a Windows path
 *  still names the file on a POSIX runner. A path with no separator is its own
 *  base name. */
function basename(binaryPath: string): string {
  const separator = Math.max(binaryPath.lastIndexOf('/'), binaryPath.lastIndexOf('\\'));
  return separator < 0 ? binaryPath : binaryPath.slice(separator + 1);
}

/** The folder part of a path, up to and including the last separator, so a
 *  candidate keeps the path's own separator. A bare name has no folder, so the
 *  candidate stays bare too. */
function folderOf(binaryPath: string): string {
  const separator = Math.max(binaryPath.lastIndexOf('/'), binaryPath.lastIndexOf('\\'));
  return separator < 0 ? '' : binaryPath.slice(0, separator + 1);
}

/** Sibling candidates in the order the picked extension prefers: a `.exe` pick
 *  tries `llama-server.exe` first, an extensionless pick tries `llama-server`
 *  first, and the other one is the fallback. */
function siblingCandidates(base: string): string[] {
  return base.toLowerCase().endsWith('.exe')
    ? ['llama-server.exe', 'llama-server']
    : ['llama-server', 'llama-server.exe'];
}

/**
 * A hint when the picked path is a known non-server llama.cpp executable.
 * `siblingExists` is the disk probe, injected so this stays pure: the first
 * candidate it accepts becomes `siblingPath`, the folder beside the pick.
 * Returns `null` for the real server and for any custom fork name.
 */
export function wrongLlamaBinaryHint(
  binaryPath: string,
  siblingExists: (candidatePath: string) => boolean,
): { message: string; siblingPath?: string } | null {
  const base = basename(binaryPath);
  if (!NON_SERVER_BASENAMES.has(base.toLowerCase())) return null;
  let siblingPath: string | undefined;
  for (const candidate of siblingCandidates(base)) {
    const full = folderOf(binaryPath) + candidate;
    if (siblingExists(full)) {
      siblingPath = full;
      break;
    }
  }
  const message = siblingPath
    ? `${base} is not llama-server — Forge runs the standalone llama-server executable. ` +
      `A llama-server was found beside it at ${siblingPath}.`
    : `${base} is not llama-server — Forge runs the standalone llama-server executable, ` +
      `but none was found beside it.`;
  return { message, ...(siblingPath ? { siblingPath } : {}) };
}

/** The server's own flags as whole tokens: a fork's longer `--host-only` or
 *  `--port-mcast` must not pass for `--host` / `--port`. */
const HOST_FLAG = /(?:^|[\s,([])--host(?=$|[\s,=)\]])/;
const PORT_FLAG = /(?:^|[\s,([])--port(?=$|[\s,=)\]])/;

/**
 * The verdict on a `<binary> --help` run: the server answers with its own
 * `--host` and `--port` flags, a tool binary does not. Returns the reason a
 * binary is not the server, or `null` when it looks like one.
 */
export function checkLlamaServerHelp(helpText: string, binaryPath: string): string | null {
  if (HOST_FLAG.test(helpText) && PORT_FLAG.test(helpText)) return null;
  return (
    `${basename(binaryPath)} does not look like llama-server (missing --host/--port in --help). ` +
    'Pick llama-server.exe (or llama-server on Linux/macOS), not llama.exe or llama-cli.'
  );
}

/** One command run's outcome — the shape `runCommand` resolves with. */
type BinaryExecResult = { code: number | null; stdout: string; stderr: string };

const BINARY_CHECK_TIMEOUT_MS = 15_000;

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** The user-facing detail of a non-zero exit, capped like the wizard's toast. */
function exitDetail(result: BinaryExecResult): string {
  const detail = result.stderr.trim() || result.stdout.trim() || `exit code ${result.code}`;
  return detail.slice(0, 200);
}

/**
 * Issue #4: `llama.exe` and `llama-cli.exe` also exit 0 on `--version`, so the
 * version alone cannot tell a server from a tool. Runs both probes through an
 * injected `exec` (the wizard passes the real `runCommand`) so the sequence is
 * testable without spawning anything: version first, then the server's own
 * `--host` / `--port` flags in `--help`.
 */
export async function verifyLlamaServerBinary(
  binary: string,
  exec: (cmd: string, args: string[], timeoutMs: number) => Promise<BinaryExecResult>,
): Promise<{ ok: true; check: string } | { ok: false; reason: string }> {
  let version;
  try {
    version = await exec(binary, ['--version'], BINARY_CHECK_TIMEOUT_MS);
  } catch (error) {
    return { ok: false, reason: errorText(error) };
  }
  if (version.code !== 0) return { ok: false, reason: exitDetail(version) };
  let help;
  try {
    help = await exec(binary, ['--help'], BINARY_CHECK_TIMEOUT_MS);
  } catch (error) {
    return { ok: false, reason: errorText(error) };
  }
  if (help.code !== 0) return { ok: false, reason: exitDetail(help) };
  const helpProblem = checkLlamaServerHelp(`${help.stdout}\n${help.stderr}`, binary);
  if (helpProblem) return { ok: false, reason: helpProblem };
  return { ok: true, check: 'llama-server answers --version and --help' };
}
