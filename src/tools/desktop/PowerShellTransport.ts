/** Spawns the fixed desktop driver script and exchanges id-correlated JSON lines without script interpolation; disposal releases held inputs before child exit. */
import { spawn, type ChildProcess } from 'child_process';
import { randomBytes } from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as readline from 'readline';
import { errorMessage } from '../../util/describeError';
import { errorCode } from '../../util/errorCode';
import driverScript from './desktopDriver.ps1';
import { isJsonObject, parseJson } from '../../util/jsonInput';
import { logDetachedRejection } from '../../util/detachedPromise';

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** The minimal driver<->process contract. Tests inject a fake. */
export interface DesktopTransport {
  send(op: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** Release-all, wait for the ack, kill the child, one-shot backstop. */
  dispose(): Promise<void>;
}

/** No driver op legitimately takes this long; a hung request fails instead of the turn. */
const REQUEST_TIMEOUT_MS = 60_000;
const STDERR_TAIL_CHARS = 2000;

export class PowerShellTransport implements DesktopTransport {
  private child: ChildProcess | undefined;
  /** The executable that actually started (pwsh, or the 5.1 fallback). */
  private executable = 'pwsh';
  private scriptPath: string | undefined;
  private stderrTail = '';
  private counter = 0;
  private disposed = false;
  private readonly pending = new Map<
    number,
    { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }
  >();
  private startPromise: Promise<void> | undefined;
  private exitPromise: Promise<void> = Promise.resolve();
  /** Why the last child died, so a request that finds no child names that instead of timing out. */
  private lastExitError: Error | undefined;

  constructor(
    private readonly scriptSource: string = driverScript,
    private readonly requestTimeoutMs: number = REQUEST_TIMEOUT_MS,
    /**
     * Test-only pin for the engine, so the Windows PowerShell 5.1 fallback can be
     * exercised on a host where `pwsh` IS installed (the stdin encoding differs
     * per engine, per report §3.10). Production leaves it undefined and gets
     * pwsh-with-5.1-fallback. `undefined` means "prefer pwsh, fall back to 5.1".
     */
    private readonly preferredExecutable: 'pwsh' | 'powershell' | undefined = undefined,
  ) {}

  /**
   * Which engine is actually serving requests. The UTF-8 stdin boundary behaves
   * differently per engine, so a caller (or a test report) must be able to name
   * the one that ran rather than assume pwsh.
   */
  get driverExecutable(): string {
    return this.executable;
  }

  private async ensureStarted(): Promise<void> {
    if (this.disposed) throw new Error('desktop driver is disposed');
    // A crashed/killed child clears startPromise in its exit handler, so the
    // next request respawns instead of the singleton staying dead until reload.
    if (!this.startPromise) {
      this.startPromise = this.start().catch((err: unknown) => {
        this.startPromise = undefined;
        throw err;
      });
    }
    await this.startPromise;
  }

  private args(extra: string[] = []): string[] {
    if (!this.scriptPath) {
      throw new Error('desktop driver script path is not initialized');
    }
    return [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      this.scriptPath,
      ...extra,
    ];
  }

  private async start(): Promise<void> {
    if (!this.scriptPath) {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-desktop-'));
      this.scriptPath = path.join(dir, `driver-${randomBytes(4).toString('hex')}.ps1`);
      await fs.writeFile(this.scriptPath, this.scriptSource, 'utf8');
    }
    // A dispose() that ran while the script was being written has already deleted
    // the temp dir and captured no child to kill, so a driver spawned now would
    // be an orphan nothing can reach (BL-097).
    if (this.disposed) {
      await this.cleanup();
      throw new Error('desktop driver is disposed');
    }
    let child: ChildProcess;
    if (this.preferredExecutable === 'powershell') {
      // Pinned to the 5.1 fallback: no pwsh attempt, and no silent substitution
      // if 5.1 is missing — a test that asked for 5.1 must fail, not quietly
      // measure pwsh instead.
      child = await this.spawnStarted('powershell', this.args());
      this.executable = 'powershell';
    } else {
      try {
        child = await this.spawnStarted('pwsh', this.args());
        this.executable = 'pwsh';
      } catch (err) {
        // `pwsh` (PowerShell 7) absent -> fall back to Windows PowerShell 5.1.
        if (errorCode(err) !== 'ENOENT') {
          throw new Error(`desktop driver spawn failed: ${errorMessage(err)}`);
        }
        if (this.disposed) {
          // dispose() ran during the pwsh attempt: a second driver spawned now
          // would be one it never saw, and args() may already be gone.
          throw new Error('desktop driver is disposed');
        }
        child = await this.spawnStarted('powershell', this.args());
        this.executable = 'powershell';
      }
    }
    if (this.disposed) {
      // Same race one await later: dispose() saw no child, so it killed nothing.
      // Kill the child we just started and refuse to adopt it.
      child.kill();
      await this.cleanup();
      throw new Error('desktop driver is disposed');
    }
    this.child = child;
    this.stderrTail = '';
    this.lastExitError = undefined;
    child.stderr?.on('data', (chunk: Buffer) => {
      // Drain stderr (an undrained pipe blocks the driver) and keep the tail
      // so an exit names the PowerShell error instead of a bare "exited".
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-STDERR_TAIL_CHARS);
    });
    this.exitPromise = new Promise((resolve) => {
      child.on('exit', (code) => {
        const tail = this.stderrTail.trim();
        const err = new Error(
          `desktop driver process exited (code ${code})${tail ? `: ${tail}` : ''}`,
        );
        if (this.child === child) {
          this.child = undefined;
          this.startPromise = undefined;
          // Only the child that is still "the" driver may set the reason a later
          // request reads; a superseded child's late exit must not overwrite it.
          this.lastExitError = err;
        }
        this.failAll(err);
        resolve();
      });
    });
    child.on('error', (err) => this.failAll(new Error(`desktop driver error: ${err.message}`)));
    // Writing to a child that just exited raises EPIPE on stdin; unhandled, that
    // is an uncaught exception in the extension host. The exit handler reports it.
    child.stdin?.on('error', (err) =>
      this.failAll(new Error(`desktop driver stdin closed: ${err.message}`)),
    );
    if (child.stdout) {
      readline
        .createInterface({ input: child.stdout, crlfDelay: Infinity })
        .on('line', (line) => this.handleLine(line));
    }
  }

  /** Spawn and wait until the OS reports it started (or failed to, e.g. ENOENT). */
  private spawnStarted(executable: string, args: string[]): Promise<ChildProcess> {
    return new Promise((resolve, reject) => {
      const child = this.spawn(executable, args);
      child.once('spawn', () => resolve(child));
      child.once('error', reject);
    });
  }

  protected spawn(executable: string, args: string[]): ChildProcess {
    return spawn(executable, args, {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  }

  private handleLine(line: string): void {
    if (!line.trim()) return;
    const response = parseJson(line);
    if (!response.ok || !isJsonObject(response.value)) {
      // Non-JSON stdout (a stray Write-Host) is not a response; the request it
      // might belong to is still bounded by the per-request timeout.
      return;
    }
    const parsed = response.value;
    const id = typeof parsed['id'] === 'number' ? parsed['id'] : -1;
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    if (parsed['ok'] === false) {
      entry.reject(
        new Error(
          str(parsed['reason']) || str(parsed['error']) || 'desktop driver refused the operation',
        ),
      );
    } else {
      entry.resolve(parsed);
    }
  }

  async send(op: Record<string, unknown>): Promise<Record<string, unknown>> {
    await this.ensureStarted();
    // dispose() can land while the start above is awaited, and it captured no
    // child to kill (BL-097): refuse instead of writing to a driver the host
    // already let go. dispose()'s own request runs before disposed is set.
    if (this.disposed) throw new Error('desktop driver is disposed');
    // The child can be gone by the time this await resumes: the exit handler
    // clears `this.child` and fails everything pending, but this request is not
    // in that map yet. An optional-chain write to a child that is not there is a
    // silent no-op, so the call would sit out the whole timeout and report a
    // timeout instead of the exit that already killed the driver (BL-096).
    const stdin = this.child?.stdin;
    if (!stdin) {
      throw new Error(
        this.lastExitError
          ? `${this.lastExitError.message} (op "${String(op.op)}" was never sent)`
          : `desktop driver is not running; op "${String(op.op)}" was never sent`,
      );
    }
    const id = ++this.counter;
    const line = JSON.stringify({ ...op, id });
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(
          new Error(
            `desktop driver: "${String(op.op)}" timed out after ${this.requestTimeoutMs} ms`,
          ),
        );
        // A hung driver's state (held button, attached input) is unknown: kill it
        // and release everything; the next request respawns a clean driver.
        this.child?.kill();
        logDetachedRejection(this.oneShotReleaseAll(), 'tools: release all desktop locks');
      }, this.requestTimeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      stdin.write(`${line}\n`, (err) => {
        const entry = this.pending.get(id);
        if (err && entry) {
          this.pending.delete(id);
          entry.reject(new Error(`desktop driver write failed: ${err.message}`));
        }
      });
    });
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    const child = this.child;
    let acked = false;
    if (child) {
      try {
        await Promise.race([
          this.send({ op: 'dispose' }),
          new Promise<never>((_, rej) =>
            setTimeout(() => rej(new Error('dispose ack timeout')), 500),
          ),
        ]);
        acked = true;
      } catch {
        acked = false; // no ack: the one-shot below releases instead
      }
    }
    this.disposed = true;
    if (child) {
      child.kill();
      await Promise.race([this.exitPromise, new Promise((r) => setTimeout(r, 500))]);
    }
    if (!acked) await this.oneShotReleaseAll();
    this.failAll(new Error('desktop driver disposed'));
    await this.cleanup();
  }

  private async oneShotReleaseAll(): Promise<void> {
    if (!this.scriptPath) return;
    await new Promise<void>((resolve) => {
      const oneShot = this.spawn(this.executable, this.args(['-ReleaseAll']));
      // A hung one-shot is killed, not left behind holding its own console. The
      // timer is cleared once the child is gone, so it cannot fire at a child
      // that already exited.
      const hung = setTimeout(() => (oneShot.kill(), resolve()), 2000);
      const done = (): void => {
        clearTimeout(hung);
        resolve();
      };
      oneShot.on('error', done);
      oneShot.on('exit', done);
    });
  }

  private async cleanup(): Promise<void> {
    if (this.scriptPath) {
      const dir = path.dirname(this.scriptPath);
      this.scriptPath = undefined;
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  private failAll(err: Error): void {
    for (const entry of this.pending.values()) entry.reject(err);
    this.pending.clear();
  }
}
