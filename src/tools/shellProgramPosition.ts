/**
 * Which program each shell segment actually runs, and whose exit status the
 * shell would report for a command line.
 *
 * Two guards need this answer and they must not disagree: the CI-lock wait
 * decides whether a command is heavy (`shellCiWait.ts`), and stop check S1
 * decides whether a declared gate ran AND whether the exit code it was handed
 * belongs to that gate (`stopChecks.ts`). Both need THE PROGRAM, not "the word
 * appears somewhere in the command": `rg -n vitest src` and
 * `git commit -m "run vitest first"` read the word and run no gate, and counting
 * them would make a read-only search wait on someone else's build lock.
 *
 * A command is split on the shell's control operators first, because
 * `npm run ci && npx vitest run` is two commands and the second one is heavy.
 * The split is quote-aware (`rg -n "vitest|tsc" src` is one segment, BL-099),
 * and every operator is kept on the part it ended, because the shape of the
 * chain decides whether a segment's own exit status survives to the shell's
 * answer (BL-098). Inside a segment, words that only ever introduce a program
 * (`npx`, `time`) and leading flags are skipped, and the program is reduced to
 * its basename, so `./node_modules/.bin/vitest` answers `vitest`: the guard is
 * about which program runs, not which path spelled it. A `ci-lock.mjs` wrapper
 * (`node scripts/ci-lock.mjs <gate>`) is unwrapped for GATE MATCHING only —
 * the lock script already waited for the lock itself, so the heavy check must
 * not unwrap it and wait twice.
 */

import { chainRefused } from './shellStatusRefusals';
import { type CommandPart, commandParts } from './shellCommandParts';
import { basenameOf, partProgram, type SegmentProgram, tokensProgram } from './shellSegmentProgram';
import {
  echoTailReachesOutput,
  isFileRedirect,
  lastPrintedStatus,
  printedGateStatus,
  savedStatusVariable,
  scanSavedStatus,
  statusEchoPart,
} from './shellPrintedStatus';

/** This repo's CI-lock wrapper: `node scripts/ci-lock.mjs <gate>` runs `<gate>`
 *  under the lock, and `./scripts/ci-lock.mjs <gate>` runs it through its
 *  shebang. For GATE MATCHING the inner command is the program that ran the
 *  gate; `segmentPrograms()` must NOT unwrap it — a command already wrapped in
 *  the lock waited for the lock itself, and a second wait would serialize the
 *  CI behind itself (`shellCiWait.ts`). */
const CI_LOCK_BASENAME = 'ci-lock.mjs';

/** Whether a word points at the CI-lock wrapper, by its basename. */
function isCiLockScript(token: string): boolean {
  return basenameOf(token) === CI_LOCK_BASENAME;
}

/** The program of a segment for GATE MATCHING: the CI-lock wrapper is peeled
 *  off so the gate inside it is what matched. */
function gatePartProgram(part: CommandPart): SegmentProgram | undefined {
  const program = partProgram(part);
  if (program === undefined) return undefined;
  if (program.program === 'node' && program.args.length >= 2 && isCiLockScript(program.args[0])) {
    return tokensProgram(program.args.slice(1));
  }
  // Run through its shebang: the wrapper IS the program, the gate follows.
  if (program.program === CI_LOCK_BASENAME) return tokensProgram(program.args);
  return program;
}

/** The program a gate DECLARATION runs, unwrapped exactly like the command
 *  side, so a lane may declare the gate as `node scripts/ci-lock.mjs npm run
 *  ci` and a bare `npm run ci` still satisfies it. */
function wantedGateProgram(gate: string): SegmentProgram | undefined {
  for (const part of commandParts(gate)) {
    const program = gatePartProgram(part);
    if (program !== undefined) return program;
  }
  return undefined;
}

/** The program of each command in `command`, in order; commands that run no
 *  program are skipped. */
export function segmentPrograms(command: string): SegmentProgram[] {
  const found: SegmentProgram[] = [];
  for (const part of commandParts(command)) {
    const program = partProgram(part);
    if (program !== undefined) found.push(program);
  }
  return found;
}

/**
 * Whether the exit code the shell reports for `parts` is the one `index`
 * produced (BL-098).
 *
 * A command reached only because something else failed (`||` on its left) may
 * never have run, so a 0 says nothing about it. After the command, only `&&`
 * keeps its status: `&&` short-circuits, so a 0 for the whole line can only
 * mean every `&&`-joined command, this one included, returned 0. Anything else
 * that follows replaces the answer — `npx vitest run 2>&1 | tail -20` reports
 * `tail`'s code, `npm run ci > log; echo done` reports `echo`'s, and a trailing
 * `&` backgrounds the command so the shell exits 0 on starting it.
 */
function exitStatusIsReported(parts: CommandPart[], index: number): boolean {
  if (index > 0 && parts[index - 1].sep === '||') return false;
  for (let at = index; at < parts.length; at += 1) {
    if (at === parts.length - 1) return parts[at].sep === '';
    if (parts[at].sep !== '&&') return false;
  }
  return false;
}

/**
 * Whether `command` ran `gate` (the program, and, when the gate names them, the
 * leading arguments — a `ci-lock.mjs` wrapper is peeled off both sides) AND its
 * own exit status reached the evidence: either the shell reported it for the
 * whole line, or a segment PRINTED it into the output and printed 0 — a
 * trailing `; echo "exit: $?"`, or a status saved into a variable (`tc=$?`)
 * that a later `echo`/`printf` prints.
 *
 * Any matching command counts, so `npx vitest run | tail -20; npx vitest run`
 * passes on its second, unmasked run rather than failing on the piped first.
 */
export function commandRanGateWithVisibleExit(
  command: string,
  gate: string,
  output?: string,
): boolean {
  const parts = commandParts(command);
  const wanted = wantedGateProgram(gate);
  if (wanted === undefined || chainRefused(command, parts)) return false;
  return parts.some((part, index) => {
    const running = gatePartProgram(part);
    if (running === undefined || running.program !== wanted.program) return false;
    if (!wanted.args.every((arg, position) => running.args[position] === arg)) return false;
    if (exitStatusIsReported(parts, index)) return true;
    return printedGateStatus(parts, index, output) === 0;
  });
}

/** Whether `command` ran `gate` at all — the program position, with no view on
 *  whose exit status the evidence carries. The stop checks use it to tell "the
 *  gate never ran" from "the gate ran but did not count". */
export function commandRunsGate(command: string, gate: string): boolean {
  const parts = commandParts(command);
  const wanted = wantedGateProgram(gate);
  if (wanted === undefined) return false;
  return parts.some((part) => {
    const running = gatePartProgram(part);
    if (running === undefined || running.program !== wanted.program) return false;
    return wanted.args.every((arg, position) => running.args[position] === arg);
  });
}

/** The index of the LAST segment that runs `gate`, or -1 when none does. */
function lastGateIndex(parts: CommandPart[], wanted: SegmentProgram): number {
  let index = -1;
  for (let at = 0; at < parts.length; at += 1) {
    const running = gatePartProgram(parts[at]);
    if (running === undefined || running.program !== wanted.program) continue;
    if (!wanted.args.every((arg, position) => running.args[position] === arg)) continue;
    index = at;
  }
  return index;
}

/** The program that ends the mask: the last stage of the pipe chain that starts
 *  at the segment after `index` (`; echo "exit: $?" | tail -1` masks with
 *  `tail`, not `echo`). */
function maskingProgram(parts: CommandPart[], index: number): string | undefined {
  const after = parts[index + 1];
  if (after === undefined) return undefined;
  const afterProgram = partProgram(after);
  if (afterProgram === undefined) return undefined;
  let last = afterProgram.program;
  for (let at = index + 1; at + 1 < parts.length; at += 1) {
    if (parts[at].sep !== '|') break;
    const next = partProgram(parts[at + 1]);
    if (next === undefined) break;
    last = next.program;
  }
  return last;
}

/**
 * Why the best run of `gate` in `command` did not count, in the fixed words the
 * stop checks publish — or undefined when the gate never ran in it, or when it
 * ran with its own status reported and still failed (that is a red run, not a
 * masked one).
 */
export function gateMissCause(
  command: string,
  gate: string,
  output: string | undefined,
): string | undefined {
  const parts = commandParts(command);
  const wanted = wantedGateProgram(gate);
  if (wanted === undefined) return undefined;
  const index = lastGateIndex(parts, wanted);
  if (index < 0) return undefined;
  if (index > 0 && parts[index - 1].sep === '||') {
    return ` \`${gate}\` follows \`||\`, so it runs only when the command before it fails.`;
  }
  const echoCause = statusEchoMissCause(parts, index, gate, output);
  if (echoCause !== undefined) return echoCause;
  // A status echo whose tail never reaches output is the mask's neighbour, not
  // the mask: `npm run ci; echo "exit: $?"; git status` is masked by `git`.
  const echoPart = statusEchoPart(parts, index);
  const maskedAt =
    echoPart !== undefined && !echoTailReachesOutput(parts, index + 1, echoPart)
      ? index + 1
      : index;
  const masking = maskingProgram(parts, maskedAt);
  if (masking === undefined) return undefined;
  return ` \`${masking}\` after \`${gate}\` sets the exit code the shell reports: end the line with the gate, or print its status with \`echo "exit: $?"\` with no redirect.`;
}

/** The cause when a status echo follows the gate: the direct `$?` shape keeps
 *  its old causes and stays silent when it printed no readable status, but the
 *  saved-variable shape never stays silent — it names the taint, the pipe, the
 *  redirect, the unprintable pattern, the missing line, or the printed status.
 *  Undefined only when neither shape holds; the caller then names the program
 *  that masks the gate instead. */
function statusEchoMissCause(
  parts: CommandPart[],
  index: number,
  gate: string,
  output: string | undefined,
): string | undefined {
  const echoPart = statusEchoPart(parts, index);
  if (echoPart !== undefined) {
    if (echoPart.tokens.some(isFileRedirect)) {
      return ` The \`echo $?\` after \`${gate}\` writes to a file, so its status is not in the output: print it to the output, or end the line with the gate.`;
    }
    if (!echoTailReachesOutput(parts, index + 1, echoPart)) return undefined;
    const status = printedGateStatus(parts, index, output);
    if (status === undefined) return undefined;
    return ` \`${gate}\` printed exit ${status}: it failed.`;
  }
  const varName = savedStatusVariable(parts, index);
  if (varName === undefined) return undefined;
  return savedEchoMissCause(parts, index, gate, varName, output);
}

/** The saved-variable miss causes, in the fixed words the stop checks publish. */
function savedEchoMissCause(
  parts: CommandPart[],
  index: number,
  gate: string,
  varName: string,
  output: string | undefined,
): string | undefined {
  const scan = scanSavedStatus(parts, index, varName);
  if (scan.kind === 'tainted') {
    return ` The status saved in \`$${varName}\` after \`${gate}\` is overwritten or unset before an \`echo\` prints it, so it never reaches the output: print it first, or end the line with the gate.`;
  }
  if (scan.kind === 'unprinted') {
    return ` The status saved in \`$${varName}\` after \`${gate}\` is never printed by an \`echo\` or \`printf\`, so it is not in the output: print it with \`echo "exit: $${varName}"\` and no pipe or redirect.`;
  }
  const { echoPart, echoIndex, pattern } = scan;
  if (echoPart.tokens.some(isFileRedirect)) {
    return ` The \`echo "$${varName}"\` after \`${gate}\` writes to a file, so its status is not in the output: print it to the output, or end the line with the gate.`;
  }
  if (!echoTailReachesOutput(parts, echoIndex, echoPart)) {
    const masking = maskingProgram(parts, echoIndex);
    if (masking === undefined) {
      return ` The saved-status \`echo\` after \`${gate}\` is piped or backgrounded, so its status does not reach the output: end the line with the gate, or print the status with no pipe.`;
    }
    return ` \`${masking}\` after the saved-status \`echo\` follows \`${gate}\` and sets the exit code the shell reports: end the line with the gate, or print the status with no pipe.`;
  }
  if (pattern === undefined) {
    return ` The segment after \`${gate}\` prints \`$${varName}\` in a way that cannot carry a number: print it with \`echo "exit: $${varName}"\` and no redirect.`;
  }
  const status = lastPrintedStatus(pattern, output ?? '');
  if (status === undefined) {
    return ` The \`echo "$${varName}"\` after \`${gate}\` printed the saved status, but no line carrying it is in the recorded output.`;
  }
  return ` \`${gate}\` printed exit ${status}: it failed.`;
}
