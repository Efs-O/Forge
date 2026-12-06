// Lanes: block (without model work) until no gate holds the machine CI lock.
// Usage: node "<this skill folder>/scripts/wait-ci-free.mjs" [maxMinutes=9] [--lock <path>]
//
// The default stays under the 10-minute foreground limit of Forge's shell tool
// (600,000 ms): a longer shell timeout makes the tool run the wait in the
// background and return at once, so the chat would keep working instead of
// holding. When the lock is still held at the limit it says so and the chat
// calls this again.
//
// A steer arrives before the steering chat's gate takes the lock, so a free
// lock at the start is not trusted: wait up to GRACE_MS for it to appear.
//
// The lock path comes from --lock, then FORGE_CI_LOCK_PATH, then the OS temp
// folder, so a repo whose CI lock script writes it elsewhere can be waited on
// too.
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
let lockArg;
const positional = [];
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === '--lock') {
    lockArg = args[index + 1];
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
const maxMs = (Number.isFinite(maxMinutes) ? maxMinutes : 9) * 60_000;
const GRACE_MS = 90_000;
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

/** The live lock record, or null when there is none or its processes exited. */
function liveLock() {
  let rec;
  try {
    rec = JSON.parse(readFileSync(lockPath, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    return { cwd: '?', note: 'a run whose lock file is being written' };
  }
  if (!pidAlive(rec.pid) && !pidAlive(rec.childPid)) return null;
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
  if (Date.now() - start > GRACE_MS) {
    console.log('ci lock free (no gate took it within 90 s): go ahead');
    process.exit(0);
  }
}

check();
setInterval(check, 3_000);
