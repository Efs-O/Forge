// Keeper stand-in for the Windows job keeper, so the line protocol is testable
// on Linux and macOS where GitHub CI runs: it records every command line it is
// given and never touches Win32. Set FORGE_JOB_KEEPER_CMD to this file and
// FORGE_JOB_KEEPER_LOG to the file to append each line to.
//
// FORGE_JOB_KEEPER_REFUSE_ASSIGN=all (or a comma-separated token list) makes a
// `job <token> <pid>` command answer with the same refusal the real keeper
// prints when AssignProcessToJobObject fails (BL-104), optionally delayed by
// FORGE_JOB_KEEPER_REFUSE_DELAY_MS so a test can land the refusal inside a
// window the host controls. The host must forget the token on that line: the
// job was never created, so `kill` and `release` would find nothing.
const fs = require('fs');
const readline = require('readline');

const log = process.env.FORGE_JOB_KEEPER_LOG;
// The real keeper prints `ready` once it can create a job, and
// warmWindowsJobKeeper waits for exactly that line, so the fake behaves the same.
// FORGE_JOB_KEEPER_READY_DELAY_MS moves that line later, which is how a test
// gets a keeper that outlives its own retirement and writes after being
// replaced — the one line the caller must ignore.
const readyDelay = Number(process.env.FORGE_JOB_KEEPER_READY_DELAY_MS);
if (Number.isFinite(readyDelay) && readyDelay > 0) {
  setTimeout(() => process.stdout.write('ready\n'), readyDelay);
} else {
  process.stdout.write('ready\n');
}
const rl = readline.createInterface({ input: process.stdin });
const refuseAssign = process.env.FORGE_JOB_KEEPER_REFUSE_ASSIGN;
const refuseDelay = Number(process.env.FORGE_JOB_KEEPER_REFUSE_DELAY_MS);
rl.on('line', (line) => {
  if (log) fs.appendFileSync(log, `${line}\n`);
  if (!refuseAssign) return;
  const parts = line.trim().split(' ');
  if (parts[0] !== 'job' || parts.length !== 3) return;
  const refused = refuseAssign === 'all' || refuseAssign.split(',').includes(parts[1]);
  if (!refused) return;
  // The real script prints this exact shape when the assignment fails
  // (windowsJobKeeperScript.ts, Create): the job handle is closed and the token
  // is never stored, so every later `kill`/`release` for it finds nothing.
  const reply = `err ${parts[1]} assign=5 rights=0x1F0FFF\n`;
  if (Number.isFinite(refuseDelay) && refuseDelay > 0) {
    setTimeout(() => process.stdout.write(reply), refuseDelay);
  } else {
    process.stdout.write(reply);
  }
});
// A closed stdin means the module is finished with this keeper: leave, but give
// a delayed `ready` above one second to land first, so the late line the caller
// has to ignore really arrives, and no retired keeper outlives its test.
rl.on('close', () => setTimeout(() => process.exit(0), 1_000));
