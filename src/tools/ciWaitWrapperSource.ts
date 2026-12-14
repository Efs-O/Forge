/**
 * The CI-lock wait wrapper: the program text `shellCiWait.ts` runs with
 * `node -e` when a background job must own the wait for the CI lock. It is a
 * standalone script — a detached child cannot import the extension host — so it
 * re-implements the same lock read, the same liveness proof, and the same
 * 45-minute bound as `waitForCiLock` in `shellCiWait.ts`, in plain JavaScript.
 * Exit 75 is the refusal (the same code `ci-lock.mjs` uses), 124 a timeout.
 * Kept free of backticks and `${` so it can live in this template literal.
 */
export const CI_WAIT_WRAPPER_SOURCE = String.raw`
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const POLL_MS = 5000;
const TOLERANCE_MS = 2000;

function loadPayload() {
  try {
    const parsed = JSON.parse(process.env.FORGE_CI_WAIT_PAYLOAD || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (err) {
    return {};
  }
}
const payload = loadPayload();
if (!payload.command) {
  console.error('ci-wait: no command in FORGE_CI_WAIT_PAYLOAD; nothing ran.');
  process.exit(2);
}
const LIMIT_MS =
  typeof payload.limitMs === 'number' && payload.limitMs > 0 ? payload.limitMs : 45 * 60 * 1000;
const POLL =
  typeof payload.pollMs === 'number' && payload.pollMs > 0 ? payload.pollMs : POLL_MS;
const lockPath = process.env.FORGE_CI_LOCK_PATH || path.join(os.tmpdir(), 'forge-ci.lock');

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function readLock() {
  let text;
  try {
    text = fs.readFileSync(lockPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    return 'unreadable';
  }
  try {
    const lock = JSON.parse(text);
    return lock && typeof lock.token === 'string' ? lock : 'unreadable';
  } catch (err) {
    return 'unreadable';
  }
}

function startMs(pid) {
  try {
    if (process.platform === 'win32') {
      const out = execFileSync(
        'powershell',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '([DateTimeOffset](Get-CimInstance Win32_Process -Filter "ProcessId=' + pid + '").CreationDate).ToUnixTimeMilliseconds()',
        ],
        { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
      );
      const ms = Number(out.trim());
      return Number.isFinite(ms) && ms > 0 ? ms : undefined;
    }
    if (process.platform === 'darwin') {
      // macOS has no /proc: "ps -o lstart=" prints the start time as a date
      // line, and nothing at all for a pid that is gone. LC_ALL=C pins the
      // wording to the English form Date.parse reads (BL-102: with no probe
      // here a recycled pid held the lock for the whole 45-minute bound).
      const out = execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
        encoding: 'utf8',
        timeout: 5000,
        env: Object.assign({}, process.env, { LC_ALL: 'C' }),
      });
      const text = String(out).trim();
      const started = Date.parse(text);
      return text !== '' && Number.isFinite(started) && started > 0 ? started : undefined;
    }
    if (process.platform !== 'darwin') {
      const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
      const close = stat.lastIndexOf(')');
      if (close < 0) return undefined;
      const fields = stat.slice(close + 1).trim().split(/\s+/);
      const ticks = Number(fields[19]);
      if (!Number.isFinite(ticks)) return undefined;
      let btime;
      try {
        const line = fs
          .readFileSync('/proc/stat', 'utf8')
          .split('\n')
          .find((entry) => entry.startsWith('btime '));
        if (line) btime = Number(line.split(/\s+/)[1]);
      } catch (err) {
        /* /proc/stat unreadable */
      }
      // Without btime the ticks have no epoch to anchor to. A ticks-only
      // number would look like a recycled pid and free a lock that is really
      // held, so the start time is reported unknown, as ci-lock.mjs does.
      if (!Number.isFinite(btime)) return undefined;
      return btime * 1000 + (ticks * 1000) / 100;
    }
  } catch (err) {
    return undefined;
  }
  return undefined;
}

function holderLive(rec) {
  const pid = typeof rec.pid === 'number' ? rec.pid : undefined;
  const childPid = typeof rec.childPid === 'number' ? rec.childPid : undefined;
  let childAlive = childPid !== undefined && pidAlive(childPid);
  // A recycled child number is not the run: its start time no longer matches.
  if (childAlive && typeof rec.childStartedAt === 'number' && rec.childStartedAt > 0) {
    const childLive = startMs(childPid);
    if (childLive !== undefined && Math.abs(childLive - rec.childStartedAt) > TOLERANCE_MS) childAlive = false;
  }
  if (pid !== undefined && pidAlive(pid) && typeof rec.startedAt === 'number' && rec.startedAt > 0) {
    const live = startMs(pid);
    if (live !== undefined && Math.abs(live - rec.startedAt) > TOLERANCE_MS) return childAlive;
  }
  return (pid !== undefined && pidAlive(pid)) || childAlive;
}

function describeHolder(rec) {
  return (
    'pid ' + (rec.pid == null ? '?' : rec.pid) +
    ' ("' + (rec.command || 'unknown command') + '" in ' + (rec.cwd || '?') + ')'
  );
}

function killTree(child) {
  try {
    if (process.platform === 'win32' && child.pid) {
      execFileSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        timeout: 5000,
        windowsHide: true,
      });
      return;
    }
  } catch (err) {
    /* fall through to the direct kill */
  }
  try {
    child.kill('SIGKILL');
  } catch (err) {
    /* already gone */
  }
}

async function waitForLock() {
  const begun = Date.now();
  let announced = false;
  for (;;) {
    const rec = readLock();
    if (rec === null) return;
    if (rec === 'unreadable') {
      console.log('ci-wait: the CI lock file is unreadable; running without the wait.');
      return;
    }
    if (!(await holderLive(rec))) return;
    if (!announced) {
      console.log('ci-wait: waiting for the CI lock held by ' + describeHolder(rec) + '.');
      announced = true;
    }
    if (Date.now() - begun >= LIMIT_MS) {
      console.log(
        'ci-wait refused: waited ' + Math.round(LIMIT_MS / 60000) + ' min; the lock is still held by ' + describeHolder(rec) +
          '. Run "node resources/skills/lane-ci-gate/scripts/wait-ci-free.mjs", or wait for the ' +
          'holder to finish and run the command again. The command did not run.',
      );
      process.exit(75);
    }
    await new Promise((resolve) => setTimeout(resolve, POLL));
  }
}

async function main() {
  await waitForLock();
  const child = spawn(payload.command, payload.args || [], {
    stdio: 'inherit',
    windowsHide: true,
  });
  let timedOut = false;
  let timer;
  if (typeof payload.timeoutMs === 'number' && payload.timeoutMs > 0) {
    // The command's own timer starts only once it starts: the wait never eats
    // into it (plan Part 2).
    timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, payload.timeoutMs);
  }
  child.on('error', (err) => {
    if (timer) clearTimeout(timer);
    console.error('ci-wait: could not start the command: ' + err.message);
    process.exit(1);
  });
  child.on('exit', (code, signal) => {
    if (timer) clearTimeout(timer);
    if (timedOut) {
      console.log('timed out after ' + Math.round(payload.timeoutMs / 1000) + ' s; the command was killed.');
      process.exit(124);
    }
    process.exit(code == null ? (signal ? 1 : 0) : code);
  });
}

main();
`;
