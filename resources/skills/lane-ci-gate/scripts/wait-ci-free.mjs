// Lanes: block (without model work) until no gate holds the machine CI lock.
// Usage: node "<this skill folder>/scripts/wait-ci-free.mjs" [maxMinutes=9] [--lock <path>] [--grace-ms <n>]
//
// Forge's shell tool tells the child how it runs: FORGE_SHELL_BACKGROUND=1 for a
// detached run, FORGE_SHELL_TIMEOUT_MS for the call's kill timer.
// - Background: the chat was not holding (a wait run detached returns at once and
//   the chat keeps working), so the script prints NOT HOLDING and exits without
//   waiting; the chat runs it again in the foreground.
// - Foreground with a shell timeout: the wait stops 15 s before that timeout, so
//   it prints its own STILL HELD line instead of being killed by the shell.
// Without either variable (a plain terminal, or Claude Code) it waits as before.
//
// The default stays under the 10-minute foreground limit of Forge's shell tool
// (600,000 ms): a longer shell timeout makes the tool run the wait in the
// background and return at once, so the chat would keep working instead of
// holding. When the lock is still held at the limit it says so and the chat
// calls this again.
//
// A steer arrives before the steering chat's gate takes the lock, so a free
// lock at the start is not trusted: wait up to the grace period (90 s, or
// --grace-ms for tests, never longer than the limit) for it to appear.
//
// The lock path comes from --lock, then FORGE_CI_LOCK_PATH, then the OS temp
// folder, so a repo whose CI lock script writes it elsewhere can be waited on
// too.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const NOT_HOLDING =
  'NOT HOLDING: this wait ran in the background, so you were not on hold. Run it again now ' +
  'as a foreground call with shell timeout 600000 and no run_in_background, and do no other work first.';

if (process.env.FORGE_SHELL_BACKGROUND === '1') {
  console.log(NOT_HOLDING);
  process.exit(0);
}

const args = process.argv.slice(2);
let lockArg;
let graceArg;
const positional = [];
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === '--lock') {
    lockArg = args[index + 1];
    index += 1;
    continue;
  }
  if (args[index] === '--grace-ms') {
    graceArg = Number(args[index + 1]);
    index += 1;
    continue;
  }
  positional.push(args[index]);
}

const lockPath =
  (typeof lockArg === 'string' && lockArg.trim()) ||
  process.env.FORGE_CI_LOCK_PATH ||
  join(tmpdir(), 'forge-ci.lock');
// A non-numeric limit would compare false forever, so it falls back to the default.
const maxMinutes = Number(positional[0] ?? 9);
let maxMs = (Number.isFinite(maxMinutes) ? maxMinutes : 9) * 60_000;
// The shell's kill timer ends the call, so stop 15 s before it, with a 5 s floor.
const shellTimeout = Number(process.env.FORGE_SHELL_TIMEOUT_MS);
if (Number.isFinite(shellTimeout) && shellTimeout > 0)
  maxMs = Math.min(maxMs, Math.max(5_000, shellTimeout - 15_000));
const GRACE_MS = 90_000;
const graceMs = Math.min(Number.isFinite(graceArg) && graceArg >= 0 ? graceArg : GRACE_MS, maxMs);
const graceSeconds = Number((graceMs / 1000).toFixed(1));
const start = Date.now();

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/** The OS start time (epoch ms) of `pid`, or undefined when it cannot be read. */
function startMs(pid) {
  try {
    if (process.platform === 'win32') {
      const out = execFileSync(
        'powershell',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `([DateTimeOffset](Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CreationDate).ToUnixTimeMilliseconds()`,
        ],
        {
          encoding: 'utf8',
          timeout: 5_000,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      );
      const ms = Number(out.trim());
      return Number.isFinite(ms) && ms > 0 ? ms : undefined;
    }
    if (process.platform === 'darwin') {
      // `ps` prints the start time in the ctime form ("Tue Dec 15 10:20:30 2026"),
      // which `new Date` parses back to the local epoch; an unreadable pid or an
      // unparseable string gives undefined, and undefined keeps the lock held.
      const out = execFileSync(
        'ps',
        ['-p', String(pid), '-o', 'lstart='],
        {
          encoding: 'utf8',
          timeout: 5_000,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      );
      const ms = new Date(out.trim()).getTime();
      return Number.isFinite(ms) && ms > 0 ? ms : undefined;
    }
    if (process.platform !== 'linux') return undefined;
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    if (close < 0) return undefined;
    const ticks = Number(
      stat
        .slice(close + 1)
        .trim()
        .split(/\s+/)[19],
    );
    const btime = readFileSync('/proc/stat', 'utf8')
      .split('\n')
      .find((line) => line.startsWith('btime '));
    if (!Number.isFinite(ticks) || !btime) return undefined;
    return Number(btime.split(/\s+/)[1]) * 1000 + (ticks * 1000) / 100;
  } catch {
    return undefined;
  }
}

// One answer per (pid, recorded start): the poll runs every 3 s, a probe spawns.
const recycledCache = new Map();

/** True when `pid` is alive and is still the process the lock recorded. A
 *  number another process inherited (its start time differs from `recorded`)
 *  is not the run; an unrecorded or unreadable start time keeps it. */
function stillRuns(pid, recorded) {
  if (!pidAlive(pid)) return false;
  if (!(Number.isFinite(recorded) && recorded > 0)) return true;
  const key = `${pid}:${recorded}`;
  if (!recycledCache.has(key)) {
    const live = startMs(pid);
    recycledCache.set(key, live !== undefined && Math.abs(live - recorded) > 2_000);
  }
  return !recycledCache.get(key);
}

/** The live lock record, or null when there is none or its processes exited. */
function liveLock() {
  let rec;
  try {
    rec = JSON.parse(readFileSync(lockPath, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    return { cwd: '?', note: 'a run whose lock file is being written' };
  }
  // Both numbers can be recycled: on 2026-12-14 a dead run's childPid belonged
  // to the shell of the next run, and every wait read the lock as held.
  if (!stillRuns(rec.pid, rec.startedAt) && !stillRuns(rec.childPid, rec.childStartedAt))
    return null;
  return rec;
}

function describe(rec) {
  return rec.note ?? `the run in ${rec.cwd ?? '?'} (pid ${rec.pid ?? '?'})`;
}

const minutes = () => Math.round((Date.now() - start) / 60_000);
let seen = false;

function check() {
  const rec = liveLock();
  if (rec) {
    if (!seen) console.log(`waiting: the CI lock is held by ${describe(rec)}`);
    seen = true;
    if (Date.now() - start > maxMs) {
      console.log(
        `STILL HELD after ${minutes()} min by ${describe(rec)}: you are still on hold. ` +
          'Run this same command again as your next tool call.',
      );
      process.exit(0);
    }
    return;
  }
  if (seen) {
    console.log(`ci lock free after ${minutes()} min: go ahead`);
    process.exit(0);
  }
  if (Date.now() - start > graceMs) {
    console.log(`ci lock free (no gate took it within ${graceSeconds} s): go ahead`);
    process.exit(0);
  }
}

check();
setInterval(check, 3_000);
