// Runs a command while holding a machine-wide lock, so only one full CI runs at
// a time. Two at once, beside the local model engine, ran this machine out of
// memory on 2026-10-30 (spawn ENOMEM) and killed the engine. Every agent and
// worktree on the machine runs as one user, so they all share os.tmpdir().
// Usage: node scripts/ci-lock.mjs [--ci-pass] <command...>
// `--ci-pass` (only for `npm run ci:steps`) also records the CI pass when that command exits 0.
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { constants as osConstants, setPriority, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CI_PASS_COMMAND, recordGreenRun, treeHashOfWorkingTree } from './record-ci-pass.mjs';

export const POLL_MS = 5_000;
export const NOTICE_EVERY_MS = 5 * 60_000;
export const WAIT_LIMIT_MS = 45 * 60_000;
export const MAX_AGE_MS = 3 * 60 * 60_000;
export const UNREADABLE_GRACE_MS = 10_000;
export const EXIT_WAIT_TIMED_OUT = 75;
/** How close two OS start-time readings of the SAME live process may be and
 *  still count as that process. Mirrors START_TIME_TOLERANCE_MS in
 *  src/agentMesh/state/hostIdentity.ts: Windows reports ~15 ms jitter, a
 *  recycled pid is seconds to hours later. */
export const START_TIME_TOLERANCE_MS = 2_000;

export function lockPath(env = process.env) {
  return env.FORGE_CI_LOCK_PATH || join(tmpdir(), 'forge-ci.lock');
}

/** Why this run takes no lock, or null when it must take one. */
export function skipReason(env = process.env) {
  if (env.GITHUB_ACTIONS === 'true') return 'GitHub Actions runs one job per runner';
  if (env.FORGE_CI_LOCK_HELD) return 'a parent run already holds the lock';
  return null;
}

/** True when a process with this pid exists (EPERM means it exists but is not ours). */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/** The epoch ms of a `ps -o lstart=` line, or undefined when there is nothing to
 *  read. `ps` prints local time and `Date.parse` reads a bare date line as local
 *  time, so the two agree on any machine. Exported because the parse, not the
 *  spawn, is where a wrong answer would hide, and a Windows or Linux test can
 *  hand it the exact bytes `ps` writes. */
export function parseDarwinStartMs(output) {
  const text = String(output).trim();
  const ms = Date.parse(text);
  return text !== '' && Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

/** The OS start time (epoch ms) of `pid`, or undefined when it cannot be read.
 *  Windows asks PowerShell, Linux reads /proc, macOS asks `ps -o lstart=`
 *  (BL-102: with no probe here a recycled pid held the lock for the whole
 *  45-minute bound). Any other platform reports undefined, which callers treat
 *  as "unprovable death" (kept alive). */
export function processStartMs(pid) {
  if (!pidAlive(pid)) return undefined;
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
        // stderr ignored: a process that exited between the liveness check and
        // this query makes PowerShell print a cast error into the CI's own output.
        {
          timeout: 5_000,
          encoding: 'utf8',
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      );
      const ms = Number(out.trim());
      return Number.isFinite(ms) && ms > 0 ? ms : undefined;
    }
    if (process.platform === 'darwin') {
      // `ps` prints the start time as a date line and nothing at all for a pid
      // that is gone. LC_ALL=C pins the wording to the English form the parse
      // reads, so the probe does not depend on the machine's locale.
      const out = execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
        timeout: 5_000,
        encoding: 'utf8',
        env: { ...process.env, LC_ALL: 'C' },
      });
      return parseDarwinStartMs(out);
    }
    if (process.platform !== 'linux') return undefined;
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    if (close < 0) return undefined;
    const starttimeTicks = Number(
      stat
        .slice(close + 1)
        .trim()
        .split(/\s+/)[19],
    );
    if (!Number.isFinite(starttimeTicks)) return undefined;
    const btimeLine = readFileSync('/proc/stat', 'utf8')
      .split('\n')
      .find((line) => line.startsWith('btime '));
    if (!btimeLine) return undefined;
    return Number(btimeLine.split(/\s+/)[1]) * 1000 + (starttimeTicks * 1000) / 100;
  } catch {
    return undefined;
  }
}

/** The lock record, null when there is no lock, or 'unreadable'. */
export function readLock(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    return 'unreadable';
  }
  try {
    const lock = JSON.parse(text);
    return lock && typeof lock.token === 'string' ? lock : 'unreadable';
  } catch {
    return 'unreadable';
  }
}

/** True while the recorded child may still be the run's command: alive, and not
 *  a recycled number whose OS start time differs from `childStartedAt`. An
 *  unreadable or unrecorded start time keeps the child alive. */
export function childStillRuns(lock, alive = pidAlive, processStart = processStartMs) {
  if (!alive(lock.childPid)) return false;
  const recorded = lock.childStartedAt;
  if (!(Number.isFinite(recorded) && recorded > 0)) return true;
  const live = processStart(lock.childPid);
  return live === undefined || Math.abs(live - recorded) <= START_TIME_TOLERANCE_MS;
}

/** Why a lock may be taken over, or null while its run may still be going.
 *  A holder pid that is alive but whose OS process start time no longer matches
 *  the recorded one (`startedAt`, epoch ms) is a RECYCLED pid: some other
 *  process took its number, so the run that wrote this lock is gone. An
 *  unreadable start time is unprovable death and keeps the lock alive. */
export function staleReason(
  lock,
  { now, alive = pidAlive, mtimeMs, processStart = processStartMs },
) {
  if (lock === 'unreadable') {
    return now - mtimeMs > UNREADABLE_GRACE_MS ? 'the lock file is unreadable' : null;
  }
  const age = now - Date.parse(lock.started);
  if (!(age < MAX_AGE_MS)) return `the lock is older than ${MAX_AGE_MS / 3_600_000} h`;
  // The child's number can be recycled too. On 2026-12-14 a dead run's childPid
  // had been handed to the bash that started the NEXT run, so that run waited on
  // its own parent and never started. `childStartedAt` tells the two apart; a
  // record without it is judged by liveness alone, as before.
  const childAlive = childStillRuns(lock, alive, processStart);
  if (!alive(lock.pid) && !childAlive) return `its processes (pid ${lock.pid}) have exited`;
  // A live child with a dead parent is an orphaned command still working, so it
  // keeps the lock.
  const recorded = lock.startedAt;
  if (alive(lock.pid) && Number.isFinite(recorded) && recorded > 0) {
    const live = processStart(lock.pid);
    if (live !== undefined && Math.abs(live - recorded) > START_TIME_TOLERANCE_MS) {
      // A live childPid means the run is still working even though the process
      // that wrote this record is gone. Taking the lock over then runs two
      // suites at once — the out-of-memory this lock exists to prevent — so a
      // recycled writer with a live child keeps the lock. `shellCiWait.ts` and
      // the wait wrapper answer the same record the same way.
      if (childAlive) return null;
      return `pid ${lock.pid} was recycled (started ${new Date(recorded).toISOString()}, now ${new Date(live).toISOString()})`;
    }
  }
  return null;
}

/** Create the lock if nobody holds it. Returns null on success, else what holds it. */
export function tryAcquire(path, record) {
  try {
    writeFileSync(path, JSON.stringify(record), { flag: 'wx' });
    return null;
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
  return readLock(path) ?? 'gone';
}

/** Delete the lock only if it still holds this run's token. */
export function release(path, token) {
  const lock = readLock(path);
  if (lock && lock !== 'unreadable' && lock.token === token) {
    try {
      unlinkSync(path);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
}

/** Remove a stale lock, unless another waiter replaced it since it was judged. */
function removeIfSame(path, judged) {
  const now = readLock(path);
  const same =
    judged === 'unreadable'
      ? now === 'unreadable'
      : now !== 'unreadable' && now?.token === judged.token;
  if (!same) return;
  try {
    unlinkSync(path);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

function mtimeOf(path) {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return Date.now();
  }
}

function describe(lock, now) {
  if (lock === 'unreadable') return 'a CI run whose lock file is still being written';
  const minutes = Math.round((now - Date.parse(lock.started)) / 60_000);
  return `the CI run in ${lock.cwd} (pid ${lock.pid}, started ${minutes} min ago)`;
}

/** Wait for the lock. Resolves true once held, false when the wait limit passed. */
export async function acquire(path, record, opts = {}) {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const log = opts.log ?? console.log;
  const alive = opts.alive ?? pidAlive;
  const waitLimit = opts.waitLimitMs ?? WAIT_LIMIT_MS;
  const begun = now();
  let lastNotice = -Infinity;
  for (;;) {
    const holder = tryAcquire(path, record);
    if (holder === null) return true;
    if (holder === 'gone') continue;
    const stale = staleReason(holder, { now: now(), alive, mtimeMs: mtimeOf(path) });
    if (stale) {
      log(`ci-lock: taking over a stale lock (${stale}).`);
      removeIfSame(path, holder);
      continue;
    }
    if (now() - begun >= waitLimit) {
      log(
        `ci-lock: gave up after ${Math.round(waitLimit / 60_000)} min waiting for ${describe(holder, now())}.` +
          ` If that run is gone, delete ${path} and run again.`,
      );
      return false;
    }
    if (now() - lastNotice >= NOTICE_EVERY_MS) {
      log(
        `ci-lock: waiting for ${describe(holder, now())}. Two full CI runs at once run this machine out of memory.`,
      );
      lastNotice = now();
    }
    await sleep(opts.pollMs ?? POLL_MS);
  }
}

function recordChildPid(path, record, childPid) {
  const tmp = `${path}.${record.token}.tmp`;
  // The child's own start time, so a later waiter can tell this child from a
  // process that inherits its number after it exits (see `childStillRuns`).
  const childStartedAt = processStartMs(childPid);
  writeFileSync(tmp, JSON.stringify({ ...record, childPid, childStartedAt }));
  try {
    renameSync(tmp, path);
  } catch (err) {
    // A waiter reading the file can block the rename on Windows; the holder pid
    // still keeps the lock alive, so report it and carry on.
    console.log(`ci-lock: could not record the child pid (${err.code}); the lock still holds.`);
    try {
      unlinkSync(tmp);
    } catch {
      /* the tmp file is never read */
    }
  }
}

/** Characters that make cmd.exe read one argument as several words or as its
 *  own syntax: whitespace splits, and & | < > ^ are its operators. An
 *  argument holding one of these, or a double quote, must be wrapped or the
 *  shell re-splits it before the child ever sees it: `-t "keeps a file saved"`
 *  ran the whole suite with "a", "file" and "saved" as file filters. */
const WIN32_NEEDS_QUOTES = /[\s&|<>^"]/;
/** Characters cmd.exe acts on even inside double quotes: %VAR% expansion and
 *  line splitting at CR/LF. Quoting cannot protect them. */
const WIN32_UNQUOTABLE = /[%\r\n]/;
/** The words /bin/sh passes through untouched, so the everyday call sites
 *  (`npm run ci:steps`, bare test paths) stay byte-identical. */
const POSIX_BARE_SAFE = /^[A-Za-z0-9_@%+=:,./-]+$/;

/** Quote one argv entry for the shell that `spawn(..., { shell: true })` runs,
 *  so the child receives exactly this entry — spaces and quotes included. The
 *  everyday words stay bare, and the joined command stays human-readable: the
 *  lock file records the same string the shell ran.
 *  @param {string} arg
 *  @param {string} [platform] Anything but `win32` takes the `/bin/sh` rules.
 *  @returns {string} */
export function quoteArg(arg, platform = process.platform) {
  if (platform !== 'win32') {
    if (arg === '') return "''";
    if (POSIX_BARE_SAFE.test(arg)) return arg;
    // Single quotes protect everything but the quote itself: close it, write
    // an escaped one, reopen — the `'\''` form.
    return `'${arg.replace(/'/g, "'\\''")}'`;
  }
  if (WIN32_UNQUOTABLE.test(arg)) {
    throw new Error(
      `ci-lock: cannot pass argument ${JSON.stringify(arg)} on win32: ` +
        'cmd expands %VAR% / splits at newlines; pass it through an env var or a file instead',
    );
  }
  if (arg === '') return '""';
  if (!WIN32_NEEDS_QUOTES.test(arg)) return arg;
  // The child parses the text cmd hands it with the Windows rules: a backslash
  // run doubles only before a quote, and \" is one quote. Doubling every
  // backslash would hand `N:\vs code apps` its slashes back doubled.
  const escaped = arg.replace(/\\+(?=["]|$)/g, (m) => m + m).replace(/"/g, '\\"');
  // cmd scans that text with its own quote state — it toggles on every quote
  // character and knows nothing of backslashes — so an operator sitting
  // outside that state would still split or redirect. `^` escapes there and
  // is literal inside quotes, exactly where each one lands.
  let inQuotes = true; // our own opening quote put cmd inside
  let out = '';
  for (const ch of escaped) {
    if (ch === '"') {
      inQuotes = !inQuotes;
      out += ch;
    } else if (!inQuotes && '&|<>^'.includes(ch)) {
      out += `^${ch}`;
    } else {
      out += ch;
    }
  }
  return `"${out}"`;
}

/** Runs this process, and so every step it spawns (children inherit the
 *  priority class), below normal priority: the same steps run, but the desktop
 *  and the local model servers stay responsive. A full run at normal priority
 *  froze the PC on 2026-12-24. */
function lowerPriority() {
  try {
    setPriority(0, osConstants.priority.PRIORITY_BELOW_NORMAL);
  } catch (err) {
    console.log(`ci-lock: could not lower the run's priority (${err.message}); it runs at normal priority.`);
  }
}

async function main(argv) {
  lowerPriority();
  // `--ci-pass` is the only way a green run is recorded, and only for the full chain: the
  // recorder is called from this process, after the chain's own exit 0, never from a step.
  const ciPass = argv[0] === '--ci-pass';
  const words = ciPass ? argv.slice(1) : argv;
  // Every entry is one argument, quoted for the shell `shell: true` runs: an
  // argument holding spaces arrives whole instead of being split again.
  let command;
  try {
    command = words.map((arg) => quoteArg(arg)).join(' ');
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  if (!command) {
    console.error('usage: node scripts/ci-lock.mjs [--ci-pass] <command...>');
    process.exit(2);
  }
  if (ciPass && command !== CI_PASS_COMMAND) {
    console.error(
      `ci-lock: --ci-pass records a pass only for \`${CI_PASS_COMMAND}\`, not for ${JSON.stringify(command)}; nothing was run.`,
    );
    process.exit(2);
  }
  const path = lockPath();
  const skip = skipReason();
  const token = randomUUID();
  if (!skip) {
    const record = {
      pid: process.pid,
      childPid: null,
      token,
      cwd: process.cwd(),
      command,
      started: new Date().toISOString(),
      // The OS start time of THIS process (epoch ms), so a later holder can tell
      // a live writer from a recycled pid. Absent when it cannot be read (macOS),
      // which staleReason treats as unprovable and keeps the lock alive.
      startedAt: processStartMs(process.pid),
    };
    if (!(await acquire(path, record))) process.exit(EXIT_WAIT_TIMED_OUT);
    process.on('exit', () => release(path, token));
    // The proof has to name the tree the suite started reading, not whatever the
    // last agent left behind minutes later: this worktree is shared, and a second
    // lane edits while CI runs. It is kept in this process only, so nothing is
    // written to disk and no state has to be cleaned up.
    let startTree;
    try {
      startTree = treeHashOfWorkingTree();
    } catch (err) {
      console.log(
        `ci-lock: could not hash the working tree (${err.message}); no CI pass will be recorded for this run.`,
      );
    }
    const child = spawn(command, {
      shell: true,
      stdio: 'inherit',
      env: { ...process.env, FORGE_CI_LOCK_HELD: token },
    });
    if (child.pid) recordChildPid(path, record, child.pid);
    return forward(child, ciPass ? (code) => finishCiPass(code, startTree) : undefined);
  }
  if (ciPass) {
    console.log(
      'ci-lock: no lock was taken here (a parent run holds it, or this is GitHub Actions), so no CI pass is recorded.',
    );
  }
  forward(spawn(command, { shell: true, stdio: 'inherit' }));
}

/** The exit code of a `--ci-pass` run. A green chain is recorded here, by the process that held
 *  the lock; a red or interrupted chain is passed through and leaves no marker. */
function finishCiPass(code, startTree) {
  if (code !== 0) return code ?? 1;
  try {
    recordGreenRun({ cwd: process.cwd(), startTree });
    return 0;
  } catch (err) {
    console.error(
      `ci-pass: could not record the pass (${err.message}); the suite passed, but no CI pass is recorded.`,
    );
    return 1;
  }
}

function forward(child, finish = (code) => code ?? 1) {
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
  child.on('error', (err) => {
    console.error(`ci-lock: could not start the command: ${err.message}`);
    process.exit(1);
  });
  child.on('exit', (code) => process.exit(finish(code)));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await main(process.argv.slice(2));
}
