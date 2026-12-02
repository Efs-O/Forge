/** Appends only newly introduced diagnostics after a write; owns the before/after snapshot, settle wait, and diff, while sharing the existing diagnostic formatter. It does not change checkpoints and is a no-op when the host has no language service. */
import * as fs from 'fs';
import { currentWorkFolder } from '../util/workFolderScope';
import { markDiagnosticsPending, vscodeDiagnosticsSource } from './editDiagnosticsSource';
import { describeProblems } from './editDiagnosticsNotes';
export { diffProblems } from './editDiagnosticsNotes';

/** `tools.edit_diagnostics` as config.yaml states it. Every field is optional in
 *  the schema, so a parsed block can hold an explicit `undefined` for any of them. */
export interface EditDiagnosticsSettings {
  enabled?: boolean | undefined;
  settle_ms?: number | undefined;
  max_items?: number | undefined;
}

/** Read live, so editing config.yaml changes the behaviour without re-registering the tools. */
export type EditDiagnosticsGetter = () => EditDiagnosticsSettings | undefined;

/** How long the language service has to stay quiet before the result is read. */
const QUIET_MS = 300;
/** The whole wait, default: two seconds, against a `tsc`/`eslint` shell round. */
const DEFAULT_SETTLE_MS = 2_000;
const DEFAULT_MAX_ITEMS = 10;
/**
 * The deadline for a file nothing has reported on yet — a cold open, or a
 * language with no provider. Judgement, not measurement: a second is long
 * enough for a warm server to analyse one freshly opened document, and when
 * nothing answers, the note is the same sentence whatever the wait. A file that
 * WAS reported on keeps the full `settle_ms`, because there the wait buys a diff.
 */
const COLD_REPORT_WAIT_MS = 1_000;

/** A problem as a language service reported it, in the shape this module needs. */
export interface ReportedProblem {
  /** One-based line, because that is what a result and an editor both show. */
  line: number;
  /** A `vscode.DiagnosticSeverity` value: 0 error, 1 warning, 2 info, 3 hint. */
  severity: number;
  message: string;
  source?: string;
  code?: string | number;
}

/** Injectable language-service surface; absent APIs produce no note rather than claiming an unchecked file is clean. */
export interface DiagnosticsSource {
  /**
   * Every (absolute path, problems) pair the language services have reported.
   *
   * `undefined` means this host has no language services at all. A file that is
   * absent from the pairs is not "clean": nothing has reported on it, which is
   * why the note says so instead of claiming the edit introduced nothing.
   */
  reported(): [string, ReportedProblem[]][] | undefined;
  /** Loads a file without showing it so language services can report on edited documents; open failures do not fail the write and are reported when known. */
  ensureChecked(path: string): Promise<string | undefined>;
  /**
   * Listen for "the problems of some file changed"; the listener gets the paths
   * that changed, and returns the unsubscribe. Every path that ends the wait
   * disposes the listener, including a Stop.
   */
  onChange(listener: (paths: string[]) => void): () => void;
  /**
   * The language id of an open document at this path, or undefined when no
   * editor holds one. It answers the one question a wait cannot: whether this
   * host has a language service for this kind of file at all. A file whose
   * language no service has ever reported on is not an edit that went unchecked
   * — it is an edit nothing can check, and saying so on every write is noise.
   */
  languageOf?(path: string): string | undefined;
}

export type DiagnosticsSourceFactory = () => DiagnosticsSource | undefined;

export interface ProblemWatch {
  /** Wait for the language service to catch up, then say what this edit introduced. */
  settle(signal?: AbortSignal): Promise<string>;
}

/**
 * Built once per tool, called with the path a tool is about to write, BEFORE the
 * write: the document has to be open first or the service never sees the change,
 * and the snapshot has to be taken after the open so the before picture is the
 * one the service actually held.
 */
export type ProblemWatcher = (writtenPath: string) => Promise<ProblemWatch | undefined>;

/** Nothing to watch: the default for a tool built without the feature wired. */
export const NO_PROBLEM_WATCHER: ProblemWatcher = async () => undefined;

/** In-memory languages whose diagnostics provider has not responded; a later report clears the mark so newly started servers are recognized. */
export interface LanguageMarks {
  has(languageId: string): boolean;
  add(languageId: string): void;
  delete(languageId: string): void;
}

/** The one set every tool shares for the life of the window. */
const unservedLanguages: LanguageMarks = new Set<string>();

/** The one append point: `result` plus the note, or `result` untouched. */
export function withProblemNote(result: string, note: string): string {
  return note ? `${result}\n${note}` : result;
}

/** Reads `tools.edit_diagnostics` per call; `enabled: false` restores the prior write-result behavior. */
export function makeProblemWatcher(deps: {
  settings: EditDiagnosticsGetter;
  source?: DiagnosticsSourceFactory;
  /** The unserved-language set to use; the shared one when not given (tests pass their own). */
  languageMarks?: LanguageMarks;
}): ProblemWatcher {
  const sourceOf = deps.source ?? vscodeDiagnosticsSource;
  const marks = deps.languageMarks ?? unservedLanguages;
  // The listener that clears a mark has to outlive the write that set it: a
  // Python server may report on its own file a minute later, and from then on
  // writes to Python wait and note as they always did. Installed once per tool,
  // for as long as the tool lives.
  let clearingInstalled = false;
  return async (writtenPath: string) => {
    if (currentWorkFolder()) return undefined;
    const configured = deps.settings();
    const source = sourceOf();
    if (!source) return undefined;
    const markFreshness = deps.source === undefined;
    const freshnessOnlyWatch = (): ProblemWatch | undefined => {
      if (!markFreshness) return undefined;
      markDiagnosticsPending(writtenPath);
      return {
        async settle(): Promise<string> {
          return '';
        },
      };
    };
    if (configured?.enabled === false) {
      return freshnessOnlyWatch();
    }
    const settleMs = bounded(configured?.settle_ms, DEFAULT_SETTLE_MS, 0, 15_000);
    const maxItems = bounded(configured?.max_items, DEFAULT_MAX_ITEMS, 1, 50);
    const key = matchingKey(writtenPath);
    // A file that does not exist yet cannot be opened, so a create is left to
    // the settle path below, which opens it once the write has landed.
    const existedBefore = fs.existsSync(writtenPath);
    let notPrimed: string | undefined;
    if (existedBefore) {
      try {
        notPrimed = await source.ensureChecked(writtenPath);
      } catch {
        // Priming is a bonus: the note reads whatever the service did report.
      }
    }
    let snapshot: Map<string, ReportedProblem[]> | undefined;
    try {
      snapshot = problemsByPath(source.reported());
    } catch {
      // A language service that cannot be read before the write cannot be
      // diffed against it either. The edit still needs a future check, though.
      return freshnessOnlyWatch();
    }
    if (snapshot === undefined) return freshnessOnlyWatch();
    const beforeSeen = snapshot.has(key);
    const beforeProblems = snapshot.get(key) ?? [];
    // The caller creates this watch before applying its write. Mark here, after
    // the pre-write snapshot, so an event delivered before diagnostics are read
    // clears the pending state for the edit that caused it.
    if (markFreshness) markDiagnosticsPending(writtenPath);
    return {
      async settle(signal?: AbortSignal): Promise<string> {
        // Nothing reported on this file means it is new or unserved. Opening it
        // now — after the write, so the service sees the new bytes — is the only
        // thing that can make the wait worth running: without it the answer for a
        // created file is always "nothing reported on it". A file the factory
        // already opened is opened once, not twice.
        if (!beforeSeen && !existedBefore && fs.existsSync(writtenPath)) {
          try {
            notPrimed ??= await source.ensureChecked(writtenPath);
          } catch {
            // Same as before the write: a failed priming step fails nothing.
          }
        }
        const language = source.languageOf?.(writtenPath);
        if (language !== undefined && marks.has(language)) {
          // Nothing on this host reports on this kind of file, and this already
          // said so once: no wait, and no second hedge to read.
          return '';
        }
        if (language !== undefined && source.languageOf && !clearingInstalled) {
          clearingInstalled = true;
          source.onChange((paths) => {
            // A service spoke up about this language: it is served after all.
            for (const reportedPath of paths) {
              const served = source.languageOf?.(reportedPath);
              if (served !== undefined) marks.delete(served);
            }
          });
        }
        const deadlineMs = beforeSeen ? settleMs : Math.min(settleMs, COLD_REPORT_WAIT_MS);
        // A file this host will not open for checking is a file no service is
        // going to report on, so the wait cannot answer anything about it: every
        // edit to such a file paid the whole deadline for a note that was
        // already written. Skipping it is why the note names a reason and no
        // time — there was no time to spend.
        const skippedWait = notPrimed !== undefined && !beforeSeen;
        const { eventArrived, aborted } = skippedWait
          ? { eventArrived: false, aborted: false }
          : await waitForSettle(source, key, deadlineMs, signal);
        let pairs: [string, ReportedProblem[]][] | undefined;
        try {
          pairs = source.reported();
        } catch {
          return '';
        }
        const after = pairs === undefined ? undefined : problemsByPath(pairs);
        if (after === undefined) return '';
        if (
          language !== undefined &&
          !beforeSeen &&
          !eventArrived &&
          (after.get(key) ?? []).length === 0
        ) {
          // Waited, nothing arrived: this language has no service here, and the
          // next write to it will not pay for the same answer again.
          marks.add(language);
        }
        return describeProblems({
          beforeSeen,
          beforeProblems,
          afterProblems: after.get(key) ?? [],
          eventArrived,
          aborted,
          deadlineMs: skippedWait ? undefined : deadlineMs,
          writtenPath,
          maxItems,
          notPrimed,
        });
      },
    };
  };
}

/** What the wait actually saw, which decides whether the note may claim anything. */
interface SettleOutcome {
  /** An event naming this file arrived, so the service had a chance to re-check it. */
  eventArrived: boolean;
  /** The wait ended because the call was stopped rather than because time ran out. */
  aborted: boolean;
}

/** Waits up to the whole deadline for this file's diagnostics, returning early after a quiet period; unrelated events are ignored and every exit disposes the listener. */
async function waitForSettle(
  source: DiagnosticsSource,
  key: string,
  settleMs: number,
  signal?: AbortSignal,
): Promise<SettleOutcome> {
  if (signal?.aborted || settleMs <= 0) {
    return { eventArrived: false, aborted: signal?.aborted === true };
  }
  let dispose = (): void => undefined;
  const outcome: SettleOutcome = { eventArrived: false, aborted: false };
  try {
    await new Promise<void>((resolve) => {
      let quietTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = (): void => {
        if (quietTimer !== undefined) clearTimeout(quietTimer);
        clearTimeout(deadline);
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = (): void => {
        outcome.aborted = true;
        finish();
      };
      const deadline = setTimeout(finish, settleMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      const onEvent = (paths: string[]): void => {
        if (!paths.some((path) => matchingKey(path) === key)) return;
        outcome.eventArrived = true;
        if (quietTimer !== undefined) clearTimeout(quietTimer);
        quietTimer = setTimeout(finish, Math.min(QUIET_MS, settleMs));
      };
      dispose = source.onChange(onEvent);
    });
  } finally {
    dispose();
  }
  return outcome;
}

function problemsByPath(
  pairs: [string, ReportedProblem[]][] | undefined,
): Map<string, ReportedProblem[]> | undefined {
  if (pairs === undefined) return undefined;
  const byPath = new Map<string, ReportedProblem[]>();
  for (const [path, problems] of pairs) {
    byPath.set(matchingKey(path), problems);
  }
  return byPath;
}

/** Normalizes tool paths and VS Code `fsPath` values alike; Windows paths fold separators and case, while case-sensitive platforms preserve case. */
function matchingKey(path: string): string {
  const normalized = path.replace(/\\/gu, '/');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function bounded(value: unknown, fallback: number, minimum: number, maximum: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(value)));
}
