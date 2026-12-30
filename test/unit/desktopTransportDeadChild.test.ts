/**
 * A driver child that is not there when the request is written (BL-096), and one
 * whose start races a dispose (BL-097). Both use a fake child — the transport's
 * `spawn` is protected so a test can hand it one — so no PowerShell is involved.
 */
import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { PowerShellTransport } from '../../src/tools/desktop/PowerShellTransport';

/** A child that answers every request with an ok line, and can die or be killed on demand. */
class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killed = false;

  constructor() {
    super();
    this.stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (!line.trim()) continue;
        const request = JSON.parse(line) as { id: number };
        this.stdout.write(`${JSON.stringify({ id: request.id, ok: true, windows: [] })}\n`);
      }
    });
  }

  /** The child dying on its own (a crash, or PowerShell rejecting the script). */
  die(code: number): void {
    process.nextTick(() => this.emit('exit', code));
  }

  kill(): boolean {
    this.killed = true;
    process.nextTick(() => this.emit('exit', null));
    return true;
  }
}

/**
 * Hands the transport a fake child. `holdSpawn` keeps the OS "it started" event
 * back, which is the window a dispose can land in: the child exists, `this.child`
 * has not been assigned yet.
 */
class InjectedTransport extends PowerShellTransport {
  readonly fake = new FakeChild();
  holdSpawn = false;
  /** Every release-all one-shot child the transport spawned, in order, with its args. */
  readonly oneShots: { killed: boolean; args: string[] }[] = [];
  private markCalled: () => void = () => {};
  private release: () => void = () => {};
  /** Resolves once the transport has called `spawn()`. */
  readonly spawnCalled = new Promise<void>((resolve) => {
    this.markCalled = resolve;
  });
  private readonly spawnHeld = new Promise<void>((resolve) => {
    this.release = resolve;
  });

  protected override spawn(_executable: string, args: string[]): ChildProcess {
    // The release-all one-shot is a separate short-lived child: answer it with an
    // immediate exit so dispose() does not sit on its 2 s backstop timeout.
    if (args.includes('-ReleaseAll')) {
      const oneShot = new EventEmitter();
      const tracked = { killed: false, args };
      this.oneShots.push(tracked);
      (oneShot as unknown as { kill: () => boolean }).kill = () => {
        tracked.killed = true;
        return true;
      };
      process.nextTick(() => oneShot.emit('exit', 0));
      return oneShot as unknown as ChildProcess;
    }
    this.markCalled();
    const fake = this.fake;
    if (this.holdSpawn) {
      void this.spawnHeld.then(() => process.nextTick(() => fake.emit('spawn')));
    } else {
      process.nextTick(() => fake.emit('spawn'));
    }
    return fake as unknown as ChildProcess;
  }

  /** The OS reports the child started; `start()` resumes from its await. */
  releaseSpawn(): void {
    this.release();
  }
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('PowerShellTransport with a child that vanishes', () => {
  it('answers a request while the child is alive', async () => {
    const t = new InjectedTransport(undefined, 300);
    try {
      const r = await t.send({ op: 'list_windows' });
      expect(r['ok']).toBe(true);
    } finally {
      await t.dispose();
    }
  });

  it('rejects at once with the exit reason when the child is gone before the write', async () => {
    const t = new InjectedTransport(undefined, 300);
    try {
      await t.send({ op: 'list_windows' });
      // The child dies with nothing pending: the exit handler clears this.child
      // and fails an empty map, so nothing here rejects the next request.
      t.fake.die(3);
      await settle();
      // The state BL-096 is about: a start promise that resolved while the child
      // was already gone, so ensureStarted() returns and there is no child.
      (t as unknown as { startPromise: Promise<void> | undefined }).startPromise =
        Promise.resolve();
      await expect(t.send({ op: 'click' })).rejects.toThrow(/code 3.*was never sent/s);
    } finally {
      await t.dispose();
    }
  });

  it('does not wait the request timeout for a child that is not there', async () => {
    // A wide gap on purpose: the point is "not the timeout path", so the margin
    // must survive a loaded CI box (BL-096 review, 2026-12-13).
    const t = new InjectedTransport(undefined, 5_000);
    try {
      await t.send({ op: 'list_windows' });
      t.fake.die(7);
      await settle();
      (t as unknown as { startPromise: Promise<void> | undefined }).startPromise =
        Promise.resolve();
      const started = Date.now();
      await expect(t.send({ op: 'click' })).rejects.toThrow(/was never sent/);
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      await t.dispose();
    }
  });

  it('cancels the release-all backstop once the one-shot has exited', async () => {
    const t = new InjectedTransport(undefined, 300);
    await t.send({ op: 'list_windows' });
    t.fake.die(4); // no child left, so dispose() takes the release-all path
    await settle();
    await t.dispose();
    expect(t.oneShots.length).toBeGreaterThan(0);
    // The 2 s backstop must not outlive the child it guards: an old build killed
    // the one-shot again when it fired, at a child that had already exited.
    await new Promise((resolve) => setTimeout(resolve, 2_100));
    expect(t.oneShots.every((one) => !one.killed)).toBe(true);
  });
});

describe('PowerShellTransport start racing a dispose', () => {
  it('kills the child instead of adopting one nothing can reach', async () => {
    const t = new InjectedTransport(undefined, 300);
    t.holdSpawn = true;
    const first = t.send({ op: 'list_windows' });
    await t.spawnCalled; // the child exists; this.child is still unassigned
    await t.dispose(); // dispose() captured no child, so it killed nothing
    t.releaseSpawn(); // the OS now reports it started: start() resumes
    await expect(first).rejects.toThrow(/disposed/);
    // The orphan is the bug: without the check in start() the child is adopted
    // and lives on, because every later call refuses with "is disposed".
    expect(t.fake.killed).toBe(true);
    expect((t as unknown as { child: unknown }).child).toBeUndefined();
    await expect(t.send({ op: 'list_windows' })).rejects.toThrow(/disposed/);
  });

  it('refuses a request when dispose lands while its start await is in flight', async () => {
    const t = new InjectedTransport(undefined, 300);
    await t.send({ op: 'list_windows' }); // a live child, startPromise resolved
    // The window the check in send() is for: the request is still parked on the
    // start promise when dispose() lands, so ensureStarted() cannot see it.
    (t as unknown as { startPromise: Promise<void> | undefined }).startPromise = new Promise(
      (resolve) => setTimeout(resolve, 10),
    );
    const inflight = t.send({ op: 'click' });
    await settle();
    (t as unknown as { disposed: boolean }).disposed = true;
    await expect(inflight).rejects.toThrow(/disposed/);
    expect(t.fake.killed).toBe(false); // refusing does not kill; dispose owns that
    // The flag above is the test's own state; clear it so dispose() can run its
    // real teardown (including removing the temp script directory).
    (t as unknown as { disposed: boolean }).disposed = false;
    await t.dispose();
    expect(t.fake.killed).toBe(true);
  });
});

describe('PowerShellTransport held-input release (R4)', () => {
  it('never releases on a normal start or an acked dispose', async () => {
    const t = new InjectedTransport(undefined, 300);
    await t.send({ op: 'list_windows' });
    // A normal start releases nothing: it could release a key the user holds.
    expect(t.oneShots.length).toBe(0);
    await t.dispose(); // acked dispose: the driver released itself
    expect(t.oneShots.length).toBe(0);
  });

  it('releases held keys when the child dies, naming them for the one-shot', async () => {
    const t = new InjectedTransport(undefined, 300);
    try {
      await t.send({ op: 'list_windows' });
      await t.send({ op: 'key_down', keys: ['grave', 'ctrl'] });
      t.fake.die(1);
      await settle();
      expect(t.oneShots.length).toBe(1);
      const args = t.oneShots[0].args;
      expect(args).toContain('-HeldKeys');
      expect(args[args.indexOf('-HeldKeys') + 1]).toBe('grave ctrl');
    } finally {
      await t.dispose();
    }
  });

  it('releases a held button when the child dies', async () => {
    const t = new InjectedTransport(undefined, 300);
    try {
      await t.send({ op: 'mouse_down', button: 'left' });
      t.fake.die(2);
      await settle();
      expect(t.oneShots.length).toBe(1);
    } finally {
      await t.dispose();
    }
  });

  it('does not release when the child dies with nothing held', async () => {
    const t = new InjectedTransport(undefined, 300);
    try {
      await t.send({ op: 'key_down', keys: ['a'] });
      await t.send({ op: 'key_up', keys: ['a'] });
      await t.send({ op: 'mouse_down', button: 'left' });
      await t.send({ op: 'mouse_up', button: 'left' });
      t.fake.die(3);
      await settle();
      expect(t.oneShots.length).toBe(0);
    } finally {
      await t.dispose();
    }
  });

  it('release_all clears the held state so a later crash releases nothing', async () => {
    const t = new InjectedTransport(undefined, 300);
    try {
      await t.send({ op: 'key_down', keys: ['a'] });
      await t.send({ op: 'release_all' });
      t.fake.die(4);
      await settle();
      expect(t.oneShots.length).toBe(0);
    } finally {
      await t.dispose();
    }
  });
});
