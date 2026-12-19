/**
 * The stop checks (plan §1C): two typed checks the loop runs once per turn, at
 * the seam between "the model stopped" and "the answer is published". Both are
 * inert unless the workspace declares its gate commands (`gate_commands` in
 * `.forge/config.yaml`), so a check never blocks a user on a rule they never
 * set.
 *
 * S1 — a gate ran if code changed. The turn mutated files under the declared
 * roots and no shell command it ran contains the declared gate token: a
 * test-only change needs the covering tests, a source change also needs the
 * type-check.
 *
 * S2 — no leftovers list. The final answer ends with a "left for later" /
 * "follow-ups" heading over a list; the plan says fix the items or drop the
 * list in this run.
 *
 * The retry budget is read OFF THE TRANSCRIPT, not counted by the loop: the
 * pattern in `brokenToolCallMarkup.ts` (walk back from the last tool result or
 * real user message), so a mid-turn compaction or a window reload cannot reset
 * it and let a third block through. One total cap for the run, value 2; the
 * third attempt publishes with a dated note naming what still fails.
 */
import { execFile } from 'node:child_process';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { ChatMessage } from '../llm/types';
import {
  commandRanGateWithVisibleExit,
  commandRunsGate,
  gateMissCause,
} from '../tools/shellProgramPosition';
import { errorMessage } from '../util/describeError';
import { getLogger } from '../util/logger';
import type { TurnEvidence } from './turnEvidence';

const execFileAsync = promisify(execFile);
const GIT_STATUS_TIMEOUT_MS = 10_000;
const GIT_STATUS_MAX_BUFFER = 16 * 1024 * 1024;

type ChangedPathReader = (
  workspaceRoot: string,
  relativePaths: readonly string[],
  signal: AbortSignal,
  /** The HEAD sha at turn start, when the loop captured one: a path this turn
   *  committed is clean in `git status` but did change code (BL-109). */
  turnStartHead?: string | undefined,
) => Promise<ReadonlySet<string>>;

/** The workspace's declaration of its gate commands (`gate_commands` config).
 *  Each gate takes one command or a list of them, because a workspace may let
 *  any of several commands satisfy it: `npx vitest run`, `npm run test`,
 *  `npm run check:changed` and `npm run ci` all run this repo's tests. */
export interface GateDeclaration {
  /** Command(s) that satisfy the test gate, e.g. `vitest` or `npm run ci`. */
  tests: string | readonly string[];
  /** Command(s) that satisfy the type-check gate, e.g. `npm run type-check`. */
  typecheck: string | readonly string[];
  /** Roots whose changes are source changes (type-check required). Default: `src`. */
  source_roots?: readonly string[] | undefined;
  /** Roots whose changes are test-only. Default: `test`. */
  test_roots?: readonly string[] | undefined;
}

/** A gate read as the list it always is inside the checks. */
function asList(gate: string | readonly string[]): readonly string[] {
  return typeof gate === 'string' ? [gate] : gate;
}

/** What the loop carries for the checks: the turn's evidence and the
 *  workspace's declaration. Absent declaration, or absent wiring: inert. */
export interface StopChecksWiring {
  evidence: TurnEvidence;
  declaration?: GateDeclaration | undefined;
  /** The workspace root. With it, a declared root like `src` is matched against
   *  the path relative to the workspace, so it means THIS workspace's `src` and
   *  not any folder called `src` anywhere on the disk. Without it an absolute
   *  path can only be matched by segment, which is the looser reading. */
  workspaceRoot?: string | undefined;
  /** The HEAD sha at turn start, captured when the wiring was built (BL-109).
   *  Without it a path the turn committed reads as unchanged and S1 stays
   *  silent. Absent, or stale after a mid-turn rebase, the checks degrade to
   *  the `git status` reading alone. */
  turnStartHead?: string | undefined;
}

/** Prefix of every block message, and what the budget counter walks for. */
export const STOP_CHECK_MARKER = 'Forge stop check:';

/** Blocks allowed for the whole run, across both checks (plan §1C). */
export const MAX_STOP_CHECK_BLOCKS = 2;

const DEFAULT_SOURCE_ROOTS = ['src'];
const DEFAULT_TEST_ROOTS = ['test'];

/** Appended to an S1 block whose only runs of the gate are background runs: a
 *  background run has no exit code in the turn's evidence, so it cannot satisfy
 *  a gate — and this repo tells lanes to run full CI that way, so the block
 *  names the fix rather than the rule alone. */
const FOREGROUND_HINT =
  ' Run it in the foreground and let it finish: a background run has no exit code to count.';

/** A heading that opens a leftovers section, markdown heading or bold line. */
const LEFTOVER_HEADING =
  /^\s*(?:#{1,6}\s*)?(?:\*\*)?\s*(leftovers?|left for later|follow-?ups?|remaining items?|to do later)\s*(?:\*\*)?\s*:?\s*$/iu;
/** A list item under such a heading. */
const LIST_ITEM = /^\s*(?:[-*•]|\d+[.)])\s+\S/;

export interface StopCheckInput {
  wiring: StopChecksWiring | undefined;
  messages: ChatMessage[];
  signal: AbortSignal;
  finishReason: string | null;
  assistantContent: string;
  assistantReasoning: string;
  /** Closes the streamed round's answer row before the loop asks again. */
  completeAnswer: (content: string, reasoning: string) => void;
  onMessagesChanged?: (() => void) | undefined;
  onToken?: ((text: string, createdAt?: number) => void) | undefined;
  /** Injectable for a deterministic dated note in tests. */
  today?: (() => string) | undefined;
  /** Injectable git-status reader for tests; defaults to `git status` in `workspaceRoot`. */
  readChangedPaths?: ChangedPathReader | undefined;
}

/** Runs both checks at the loop seam. `continue` pushes the reason message and
 *  asks the model again; `none` publishes the answer as it stands. */
export async function applyStopChecks(
  input: StopCheckInput,
): Promise<{ action: 'continue' } | { action: 'none' }> {
  const { wiring } = input;
  // Undeclared workspace: both checks are inert (plan Q2).
  if (!wiring || !wiring.declaration) return { action: 'none' };
  // Cancelled or aborted turns are not the model failing a rule. A provider
  // error never reaches this seam — the loop throws before it.
  if (input.signal.aborted || input.finishReason === 'cancelled') return { action: 'none' };
  const evidence = wiring.evidence;
  // Nothing mutated and no command ran: there is no work to gate.
  if (evidence.empty) return { action: 'none' };

  const survivingPaths = await narrowMutatedPaths(
    evidence.mutatedPaths,
    wiring.workspaceRoot,
    input.signal,
    input.readChangedPaths,
    wiring.turnStartHead,
  );
  if (input.signal.aborted) return { action: 'none' };

  const failures = [
    ...s1Failures(wiring.declaration, evidence, wiring.workspaceRoot, survivingPaths),
    ...s2Failures(input.assistantContent),
  ];
  if (failures.length === 0) return { action: 'none' };

  // One total cap for the run, read off the transcript: the third attempt
  // publishes with a dated note instead of blocking again.
  if (countStopCheckBlocks(input.messages) >= MAX_STOP_CHECK_BLOCKS) {
    publishBudgetNote(input, failures);
    return { action: 'none' };
  }

  input.completeAnswer(input.assistantContent, input.assistantReasoning);
  const remaining = MAX_STOP_CHECK_BLOCKS - countStopCheckBlocks(input.messages);
  // Internal and mid-turn, exactly as `nudgeBrokenToolCall` pushes its nudge:
  // otherwise this renders as something the owner typed and the Layer C finders
  // fold the turn context into it, changing the cached wire bytes behind it.
  input.messages.push({
    role: 'user',
    content:
      `${STOP_CHECK_MARKER} ${failures.map((failure) => `— ${failure}`).join(' ')}` +
      ` Fix every item and answer again (${remaining} retry left in this run).`,
    internal: true,
    midTurn: true,
  });
  input.onMessagesChanged?.();
  return { action: 'continue' };
}

/** The dated assistant line the third attempt publishes with. */
function publishBudgetNote(input: StopCheckInput, failures: readonly string[]): void {
  const today = (input.today ?? (() => new Date().toISOString().slice(0, 10)))();
  const note =
    `${STOP_CHECK_MARKER} the ${MAX_STOP_CHECK_BLOCKS}-retry budget for this run is used up ` +
    `(${today}); still failing: ${failures.map((failure) => `— ${failure}`).join(' ')}. ` +
    'Publishing the answer as it stands.';
  const createdAt = Date.now();
  input.messages.push({ role: 'assistant', content: note, createdAt });
  input.onMessagesChanged?.();
  input.onToken?.(`\n\n_${note}_`, createdAt);
}

/**
 * S1: a gate ran if code changed. Returns the failures, empty when the change
 * is outside the declared roots or every needed gate ran. A test-only change
 * demands the covering tests, not the full type-check (plan R4).
 */
export function s1Failures(
  declaration: GateDeclaration,
  evidence: TurnEvidence,
  workspaceRoot?: string,
  survivingPaths?: readonly string[],
): string[] {
  const sourceRoots = declaration.source_roots ?? DEFAULT_SOURCE_ROOTS;
  const testRoots = declaration.test_roots ?? DEFAULT_TEST_ROOTS;
  const paths = survivingPaths ?? [...evidence.mutatedPaths];
  const under = (filePath: string, roots: readonly string[]): boolean =>
    underRoot(filePath, roots, workspaceRoot);
  const inRootPaths = paths.filter(
    (filePath) => under(filePath, sourceRoots) || under(filePath, testRoots),
  );
  if (inRootPaths.length === 0) return [];
  const failures: string[] = [];
  // The gate must have RUN and PASSED, and the evidence must carry the gate's
  // own status. Program position, not a substring (`shellProgramPosition.ts`):
  // `rg -n vitest src` and `git commit -m "run vitest"` read the word and run
  // nothing. A red run is not evidence the change is good, and neither is a run
  // whose status the shell threw away: `npx vitest run 2>&1 | tail -20` reports
  // `tail`'s code and `npm run ci > log; echo done` reports `echo`'s, so a red
  // suite reads as a passing gate (BL-098). The exception (decided 2026-12-15):
  // when the gate ends with `;` and the very next segment is an `echo`/`printf`
  // printing `$?` to the output (no file redirect, at most one clean `| tee`),
  // the gate's own status IS in the evidence — printed in the output — and a
  // printed 0 counts. A red run is not evidence either.
  const ranGate = (gates: readonly string[]): boolean =>
    evidence.commandsRun.some(
      (run) =>
        run.exitCode === 0 &&
        gates.some((gate) => commandRanGateWithVisibleExit(run.command, gate, run.output)),
    );
  // One cause per failure text: the background hint only when every run of the
  // gate is a background run (no exit code to count); otherwise the fixed
  // cause of why the best run did not count, when there is one to name.
  const gateHint = (gates: readonly string[]): string => {
    const runs = evidence.commandsRun.filter((run) =>
      gates.some((gate) => commandRunsGate(run.command, gate)),
    );
    if (runs.length === 0) return '';
    if (runs.every((run) => run.exitCode === null)) return FOREGROUND_HINT;
    for (let at = runs.length - 1; at >= 0; at -= 1) {
      const run = runs[at];
      if (run.exitCode === null) continue;
      for (const gate of gates) {
        if (!commandRunsGate(run.command, gate)) continue;
        const cause = gateMissCause(run.command, gate, run.output);
        if (cause !== undefined) return cause;
      }
    }
    return '';
  };
  const testGates = asList(declaration.tests);
  if (!ranGate(testGates)) {
    failures.push(
      `S1: ${inRootPaths.length} file(s) changed but no test gate ran — a passing command (${testGates.join(', ')}) must run before the answer.${gateHint(testGates)}`,
    );
  }
  const sourceChanged = inRootPaths.some(
    (filePath) => under(filePath, sourceRoots) && !under(filePath, testRoots),
  );
  if (sourceChanged) {
    const typeGates = asList(declaration.typecheck);
    if (!ranGate(typeGates)) {
      failures.push(
        `S1: source files changed but no type-check ran — a passing command (${typeGates.join(', ')}) must run before the answer.${gateHint(typeGates)}`,
      );
    }
  }
  return failures;
}

/**
 * S2: the final text ends with a leftovers / follow-ups list. Only a heading
 * whose whole tail is the list counts: a mention mid-answer, or a list followed
 * by more prose, is the answer the user asked for.
 */
export function s2Failures(finalText: string): string[] {
  const heading = findLeftoverHeadingTail(finalText);
  if (heading === null) return [];
  return [
    `S2: the answer ends with a leftovers list ("${heading}"); fix the items or drop the list — a report never ends with work left for later.`,
  ];
}

/** The last leftover heading whose tail is nothing but its list, or null. */
function findLeftoverHeadingTail(text: string): string | null {
  const lines = text.split('\n');
  let heading = -1;
  for (let index = 0; index < lines.length; index++) {
    if (LEFTOVER_HEADING.test(lines[index])) heading = index;
  }
  if (heading < 0) return null;
  let items = 0;
  for (let index = heading + 1; index < lines.length; index++) {
    const line = lines[index].trim();
    if (!line) continue;
    if (!LIST_ITEM.test(line)) return null;
    items += 1;
  }
  if (items === 0) return null;
  return lines[heading].trim();
}

/** Whether `path` sits under one of `roots`. When the workspace root is known,
 *  an absolute path is made relative to it first and a path outside it is not
 *  under any declared root; a bare root (`src`) then matches from the start of
 *  that relative path, which is the whole point — a workspace that itself lives
 *  under a folder called `src` must not call every file a source file. */
function underRoot(path: string, roots: readonly string[], workspaceRoot?: string): boolean {
  const normalized = path.replace(/\\/g, '/').toLowerCase();
  const absolute = normalized.startsWith('/') || /^[a-z]:\//.test(normalized);
  let relative = normalized;
  if (workspaceRoot !== undefined && absolute) {
    const root = workspaceRoot.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    if (!root) return false;
    if (normalized === root) return false;
    if (!normalized.startsWith(`${root}/`)) return false;
    relative = normalized.slice(root.length + 1);
  }
  return roots.some((rawRoot) => {
    const r = rawRoot.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    if (!r) return false;
    const declaredAbsolute = r.startsWith('/') || /^[a-z]:\//.test(r);
    if (declaredAbsolute) return normalized === r || normalized.startsWith(`${r}/`);
    if (workspaceRoot !== undefined) return relative === r || relative.startsWith(`${r}/`);
    // No workspace root to anchor to — `ModelTurn` passes one whenever the chat
    // has a folder, so this is the fallback, not the usual path. Matching the
    // root as a path segment is the looser reading that never misses a change;
    // it can over-call on a workspace that itself lives under `src/`, which is
    // why the anchored reading above is preferred when the root is known.
    return `/${relative}/`.includes(`/${r}/`);
  });
}

/**
 * Blocks already sent for this run, read off the transcript. The boundary is a
 * REAL user message: a new one starts a new run. Assistant and tool rows do NOT
 * reset it, so the cap really is one per run — a block, a tool call, then a
 * second block still counts two, and the next answer publishes with the dated
 * note rather than being nagged again.
 */
export function countStopCheckBlocks(messages: readonly ChatMessage[]): number {
  let blocks = 0;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (!message) continue;
    if (message.role !== 'user') continue;
    if (typeof message.content === 'string' && message.content.startsWith(STOP_CHECK_MARKER))
      blocks += 1;
    else if (message.internal !== true) return blocks;
  }
  return blocks;
}

/**
 * Narrow `mutatedPaths` to the paths whose net change survives in git. A
 * gitignored scratch file or a file restored to HEAD is omitted by `git status`,
 * so S1 does not fire on a turn that left no code change. When git is
 * unavailable or `workspaceRoot` is not a git repo, logs a warning and keeps
 * all touched paths so today's behaviour holds.
 */
async function narrowMutatedPaths(
  mutatedPaths: ReadonlySet<string>,
  workspaceRoot: string | undefined,
  signal: AbortSignal,
  readChangedPaths: ChangedPathReader = readGitChangedPaths,
  turnStartHead?: string | undefined,
): Promise<readonly string[]> {
  const allPaths = [...mutatedPaths];
  if (!workspaceRoot || allPaths.length === 0) return allPaths;

  const root = workspaceRoot.replace(/[/\\]+$/, '');
  const inWorkspace: Array<{ original: string; relative: string }> = [];
  const outsideWorkspace: string[] = [];

  for (const touched of allPaths) {
    const resolved = path.isAbsolute(touched) ? touched : path.resolve(root, touched);
    const rel = path.relative(root, resolved);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      outsideWorkspace.push(touched);
    } else {
      inWorkspace.push({ original: touched, relative: rel.replace(/\\/g, '/') });
    }
  }

  if (inWorkspace.length === 0) return allPaths;

  let changed: ReadonlySet<string>;
  try {
    changed = await readChangedPaths(
      root,
      inWorkspace.map((entry) => entry.relative),
      signal,
      turnStartHead,
    );
  } catch (err) {
    if (signal.aborted) return allPaths;
    getLogger().warn(
      `stopChecks: git change read failed in "${root}", keeping all touched paths: ${errorMessage(err)}`,
    );
    return allPaths;
  }

  const normalizedChanged =
    process.platform === 'win32'
      ? new Set([...changed].map((entry) => entry.toLowerCase()))
      : changed;
  const surviving = inWorkspace
    .filter((entry) => {
      const key = process.platform === 'win32' ? entry.relative.toLowerCase() : entry.relative;
      return normalizedChanged.has(key);
    })
    .map((entry) => entry.original);
  return [...surviving, ...outsideWorkspace];
}

/** The HEAD sha at turn start, undefined without a repo or HEAD (BL-109). */
export async function readTurnStartHead(workspaceRoot: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
      cwd: workspaceRoot,
      timeout: GIT_STATUS_TIMEOUT_MS,
      windowsHide: true,
    });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

async function readGitChangedPaths(
  workspaceRoot: string,
  relativePaths: readonly string[],
  signal: AbortSignal,
  turnStartHead?: string | undefined,
): Promise<ReadonlySet<string>> {
  const execOpts = {
    cwd: workspaceRoot,
    shell: false,
    windowsHide: true,
    encoding: 'utf8' as const,
    maxBuffer: GIT_STATUS_MAX_BUFFER,
    timeout: GIT_STATUS_TIMEOUT_MS,
    signal,
  };
  const { stdout } = await execFileAsync(
    'git',
    ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', ...relativePaths],
    execOpts,
  );
  const paths = parsePorcelainZPaths(stdout);
  if (turnStartHead) {
    // BL-109: a path edited and committed in the same turn is clean in status
    // but did change code; a stale capture fails here and the caller keeps all.
    const { stdout: committed } = await execFileAsync(
      'git',
      ['diff', '--name-only', '-z', '--no-relative', turnStartHead, '--', ...relativePaths],
      execOpts,
    );
    for (const entry of committed.split('\0')) {
      if (entry) paths.add(entry);
    }
  }
  if (paths.size === 0) return paths;
  // `git status --porcelain` prints paths relative to the repository root, while
  // `narrowMutatedPaths` compares against `workspaceRoot`-relative paths. Strip
  // `--show-prefix` so subfolder workspaces match in the same frame.
  const { stdout: prefixOut } = await execFileAsync(
    'git',
    ['rev-parse', '--show-prefix'],
    execOpts,
  );
  const prefix = prefixOut.trim();
  if (!prefix) return paths;
  const normalizedPrefix = process.platform === 'win32' ? prefix.toLowerCase() : prefix;
  const inWorkspace = new Set<string>();
  for (const entry of paths) {
    const comparable = process.platform === 'win32' ? entry.toLowerCase() : entry;
    if (comparable.startsWith(normalizedPrefix)) {
      inWorkspace.add(entry.slice(prefix.length));
    }
  }
  return inWorkspace;
}

function parsePorcelainZPaths(output: string): Set<string> {
  const paths = new Set<string>();
  const records = output.split('\0');
  for (let index = 0; index < records.length; index++) {
    const record = records[index];
    if (!record || record.length < 4) continue;
    const x = record[0] ?? ' ';
    const y = record[1] ?? ' ';
    if (record[2] !== ' ') continue;
    paths.add(record.slice(3));
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const originalPath = records[++index];
      if (originalPath) paths.add(originalPath);
    }
  }
  return paths;
}
