// Per-test-file half of the temp guard (docs/plans/TEMP_LEAK_PLAN.md). Runs before
// each test file is imported: the file gets its own temp folder, and after its
// own hooks have run, anything it left there fails it, naming the file.
import * as fs from 'fs';
import * as path from 'path';
import { afterAll, inject, vi } from 'vitest';

const TEMP_VARS = process.platform === 'win32' ? ['TEMP', 'TMP'] : ['TMPDIR'];
const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
// Left by programs the tests start, not by Forge code: Node's shared compile
// cache (from a node child process), and Chrome's url-fetcher scratch folder
// (prefixed with the app id on Linux: `com.google.Chrome.chrome_…`). `.dotnet`
// is the .NET runtime's named-mutex store, which pwsh creates in TMPDIR on macOS
// on its first run in a fresh home and never removes (macos-latest CI, 2026-11-26).
// Windows PowerShell itself writes `__PSScriptPolicyTest_*.ps1`
// (or `.psm1`) while checking
// the machine execution policy at process startup. A test that starts the job
// keeper cannot observe or await that internal startup scratch: the keeper is
// a separate, deliberately long-lived child and does not expose that check.
const NOT_OURS = [
  /^node-compile-cache$/u,
  /^([\w.]+\.)?chrome_.*url_fetcher/u,
  /^\.dotnet$/u,
  /^__PSScriptPolicyTest_.*\.psm?1$/iu,
];

const fileDir = fs.mkdtempSync(path.join(inject('tempGuardRunDir'), 'file-'));
const savedTempVars = TEMP_VARS.map((name) => [name, process.env[name]] as const);
for (const name of TEMP_VARS) process.env[name] = fileDir;

// The home folder, same idea: tests used to write the OWNER's real `~/.forge`.
// `SessionLogger`, `BackgroundRegistry`, `memoryStore`, skill discovery and
// `windowsJobKeeper` all call `os.homedir()`, and on the Linux clone (2026-11-25)
// one run created `background-execs`, `job-keeper`, `memories`, `sessions` and
// `skills` there; Windows had the same writes, hidden because the folders already
// existed. `os.homedir()` reads `USERPROFILE` on Windows and `HOME` elsewhere, so
// both point at a throwaway folder. It is a SIBLING of `fileDir`, not inside it:
// a file a test leaves in the fake home must not be reported as a temp leak.
const homeDir = fs.mkdtempSync(path.join(inject('tempGuardRunDir'), 'home-'));
// Windows resolves LocalAppData and AppData under USERPROFILE and answers '' when
// the folder is missing. Under a bare fake home PowerShell then wrote its module
// cache relative to its cwd (a `Microsoft/` folder in the repo root) and system
// Chrome never finished launching; with these two folders both behave (measured
// 2026-11-26: Chrome 324 ms, against a hang).
if (process.platform === 'win32') {
  fs.mkdirSync(path.join(homeDir, 'AppData', 'Local'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, 'AppData', 'Roaming'), { recursive: true });
}
const HOME_VARS = process.platform === 'win32' ? ['USERPROFILE', 'HOME'] : ['HOME'];
const savedHomeVars = HOME_VARS.map((name) => [name, process.env[name]] as const);
for (const name of HOME_VARS) process.env[name] = homeDir;

// The policy file is machine-wide, so a test that calls `loadConfig(dir, { trust: GLOBAL_CONFIG_TRUST })` or
// `updateConfigFile()` with no `policyPath` would otherwise read the OWNER's
// `~/.forge/policy.yaml` — and once they have run `Forge: Move security settings
// to policy.yaml`, every unit test would be testing their permissions block
// instead of the fixture's. Stub the default to a path in this file's own temp
// folder that no test creates; an explicit `home` argument still wins, so a test
// that names a fixture home gets that home.
//
// It is stubbed here rather than read from an environment variable in `src/`,
// because an agent's own shell can set one: `setx FORGE_POLICY_PATH
// <workspace>\p.yaml` would make the next VS Code start load its permissions,
// host list and engines from a file the agent can write — the very thing phase
// 3's lock is for. `test/unit/ExecFieldReads.test.ts` fails if `src/` starts
// reading such a variable again.
vi.mock('../../src/config/PolicyLoader', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/config/PolicyLoader')>();
  return {
    ...actual,
    default: actual,
    defaultPolicyPath: (home?: string) =>
      home
        ? path.join(home, '.forge', actual.POLICY_FILENAME)
        : path.join(fileDir, actual.POLICY_FILENAME),
  };
});

// Registered before the test file's own hooks, so with vitest's default `stack`
// hook order it runs after them: the file's cleanup has had its chance.
// eslint-disable-next-line no-empty-pattern -- vitest refuses a hook's first argument unless it is an object pattern, and only the suite is used.
afterAll(({}, suite) => {
  const testFile = path.relative(REPO_ROOT, suite.file.filepath).split(path.sep).join('/');
  const left = fs.readdirSync(fileDir).filter((name) => !NOT_OURS.some((re) => re.test(name)));
  // Gone in the run folder's teardown if a child still holds it now.
  // A child the test started (Node's compile cache, Chrome's url-fetcher scratch)
  // can hold a file here for seconds when the suite is loaded, and Windows
  // answers EPERM until it lets go; the run folder's teardown takes whatever is
  // still held then. 5 s of retries, so a held file is not read as a leak.
  try {
    fs.rmSync(fileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EBUSY' && code !== 'EPERM') throw error;
    // A child the test started can still hold a file here (StopExecutionNote's
    // node child or its job keeper, holder not identified). The run folder's
    // teardown takes it once that child is gone; naming it as a leak would
    // fail a green test.
  } finally {
    for (const [name, value] of savedTempVars) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    for (const [name, value] of savedHomeVars) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    // Files the test left in the fake home go with it, but a child the test
    // started can still be holding it when this runs: a CLI driver spawns with
    // `cwd: os.homedir()` (src/agentMesh/bus/codexDelivery.ts), and
    // Windows refuses to remove a folder any process keeps as its working
    // directory. EBUSY/EPERM means "someone else has it", not "this test
    // failed": nothing in the fake home is ever checked for leaks, and the run
    // folder's teardown takes the folder once that child is gone. Any other
    // error is a real fault in the guard, so it goes up.
    try {
      fs.rmSync(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // eslint-disable-next-line no-unsafe-finally -- a real fault in the guard must go up even over an earlier error.
      if (code !== 'EBUSY' && code !== 'EPERM') throw error;
    }
  }

  if (left.length > 0) {
    throw new Error(
      `temp leak: ${testFile} left ${left.length} entr${left.length === 1 ? 'y' : 'ies'} in os.tmpdir(): ` +
        `${left.slice(0, 5).join(', ')}${left.length > 5 ? ', …' : ''}. Remove what the test creates ` +
        '(finally / afterEach), or give it a test-owned directory.',
    );
  }
});
