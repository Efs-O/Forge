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
import type { ChatMessage } from '../llm/types';
import {
  commandRanGateWithVisibleExit,
  commandRunsGate,
  gateMissCause,
} from '../tools/shellProgramPosition';
import type { TurnEvidence } from './turnEvidence';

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
}

/** Runs both checks at the loop seam. `continue` pushes the reason message and
 *  asks the model again; `none` publishes the answer as it stands. */
export function applyStopChecks(
  input: StopCheckInput,
): { action: 'continue' } | { action: 'none' } {
  const { wiring } = input;
  // Undeclared workspace: both checks are inert (plan Q2).
  if (!wiring || !wiring.declaration) return { action: 'none' };
  // Cancelled or aborted turns are not the model failing a rule. A provider
  // error never reaches this seam — the loop throws before it.
  if (input.signal.aborted || input.finishReason === 'cancelled') return { action: 'none' };
  const evidence = wiring.evidence;
  // Nothing mutated and no command ran: there is no work to gate.
  if (evidence.empty) return { action: 'none' };

  const failures = [
    ...s1Failures(wiring.declaration, evidence, wiring.workspaceRoot),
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
): string[] {
  const sourceRoots = declaration.source_roots ?? DEFAULT_SOURCE_ROOTS;
  const testRoots = declaration.test_roots ?? DEFAULT_TEST_ROOTS;
  const paths = [...evidence.mutatedPaths];
  const under = (path: string, roots: readonly string[]): boolean =>
    underRoot(path, roots, workspaceRoot);
  const inDeclaredRoots = paths.some((path) => under(path, sourceRoots) || under(path, testRoots));
  if (!inDeclaredRoots) return [];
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
      `S1: ${paths.length} file(s) changed but no test gate ran — a passing command (${testGates.join(', ')}) must run before the answer.${gateHint(testGates)}`,
    );
  }
  const sourceChanged = paths.some((path) => under(path, sourceRoots) && !under(path, testRoots));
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
