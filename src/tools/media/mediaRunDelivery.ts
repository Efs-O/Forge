/**
 * What a finished render did about delivery, said once and in the run's own
 * words. `deliverMediaFile` answers with the number of chats the file reached
 * and, when it refused, the reason it gave. That answer used to be thrown away:
 * with nothing watching, the clip stayed on disk, the wake summary said nothing,
 * and the tool description had already told the agent not to send the file
 * itself.
 */
import type { BackgroundExecutionCompletion } from '../BackgroundExecutionManager';
import { appendRunNotes } from './mediaRun';
import type { MediaRenderRequest } from './mediaRenderRunner';

/**
 * What one finished run has to report about its file. The hook returns it and
 * this module writes it, so a notes write that fails cannot be mistaken for a
 * delivery that failed — the two have different truths and different fixes.
 */
export interface MediaDeliveryReport {
  /** What to call the file in prose: `clip`, `track`. */
  label: string;
  /** The finished file, absolute, exactly as it sits on disk. */
  filePath: string;
  /** Chats the file was queued to. Zero means nothing arrived anywhere. */
  chats: number;
  /**
   * The delivery owner's own reason for not queueing the file, when it gave one
   * (per-turn limit reached). Passed through rather than guessed at here, so the
   * run names the reason that actually happened instead of listing all of them.
   * It must be a complete sentence that NAMES THE FILE, because it is printed in
   * place of the sentence below that carries the path — a reason without a path
   * leaves an unattended run telling the chat nothing it can act on. Build one
   * with `noConversationDeliveryReason` rather than writing it inline.
   */
  reason?: string;
}

/**
 * The reason a run with no conversation attached cannot queue its file, in the
 * shape `MediaDeliveryReport.reason` demands: a complete sentence that names the
 * file and says what to do with it. Both render paths use this so the unattended
 * wake carries the path however the run was started.
 */
export function noConversationDeliveryReason(filePath: string): string {
  return (
    `No conversation is attached to this run, so nothing was queued. The file is on ` +
    `disk at ${filePath}: send_file it, or give the user that path.`
  );
}

/**
 * The one line a run carries about its own delivery. It goes into
 * `render-notes.txt`, which `mediaOutcomeNotice` merges into the wake summary,
 * so the chat hears the same truth the run folder keeps.
 */
export function deliveryReportLine(report: MediaDeliveryReport): string {
  if (report.chats > 0) {
    return (
      `Delivery: the ${report.label} was queued to ${report.chats} remote chat(s) at ` +
      `${report.filePath}. Do not send_file it again.`
    );
  }
  if (report.reason) {
    // The owner's sentence already names the path and what to do about it;
    // appending ours would put two paths in one line.
    return `Delivery: the ${report.label} was not queued. ${report.reason}`;
  }
  return (
    `Delivery: the ${report.label} was not queued — no remote chat is watching this turn. ` +
    `The file is on disk at ${report.filePath}: send_file it, or give the user that path.`
  );
}

/** One delivery per request object, whichever caller gets there first. */
const finishedRuns = new WeakMap<MediaRenderRequest, Promise<void>>();

/**
 * Write lines into the run's notes for a finished run. A failure here is NOT a
 * delivery failure: the file may already be on its way to a chat, and the only
 * thing lost is the line in the wake, so it is logged as what it is.
 */
async function appendRunLine(
  req: MediaRenderRequest,
  log: (line: string) => void,
  lines: readonly string[],
): Promise<void> {
  try {
    await appendRunNotes(req.runDir, lines);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(
      `[media] The run notes for ${req.runId} could not be written: ${message}. ` +
        'The finished file and its delivery are unaffected.',
    );
  }
}

/**
 * Run the caller's `onFinished` exactly once for a render request, and write
 * what it reports about delivery into the run notes.
 *
 * Two callers need it and neither can be the only one: the exit summary needs it
 * BEFORE it reads the run folder (its delivery report is part of the wake text),
 * and the wait needs it as a backstop (a run whose notice was silenced still has
 * to deliver its file). Whoever arrives first runs it; the other awaits the same
 * promise. A failure is logged here and never rethrown — a delivery that could
 * not happen must not cost the chat the wake that tells it the render finished.
 *
 * The once-only guard is keyed on the request object, so it survives both
 * callers in one process. After a Forge restart the request object is gone and
 * the hook never runs again: whether a render child survives a restart, or is
 * reattached by the registry, decides whether that run's file is ever reported,
 * and neither of those is this module's to decide.
 */
export function runFinishedHookOnce(
  req: MediaRenderRequest,
  log: (line: string) => void,
  completion: BackgroundExecutionCompletion,
): Promise<void> {
  let run = finishedRuns.get(req);
  if (!run) {
    run = Promise.resolve()
      .then(() => req.onFinished?.(completion))
      .then(async (report) => {
        if (report) await appendRunLine(req, log, [deliveryReportLine(report)]);
      })
      .catch(async (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        log(
          `[media] Completed output delivery failed for run ${req.runId}: ${message}. ` +
            'The files remain in the run folder.',
        );
        // A log line was the only record, and the chat never reads the log: the
        // wake is built from the run notes, so the failure belongs there too —
        // otherwise a finished render whose file went nowhere reads exactly like
        // one that reached a chat.
        await appendRunLine(req, log, [
          `Delivery failed: the finished ${req.kind === 'music' ? 'track' : 'clip'} could not ` +
            `be queued to any chat (${message}). The files remain in the run folder at ` +
            `${req.runDir}: send_file from there, or give the user that path.`,
        ]);
      });
    finishedRuns.set(req, run);
  }
  return run;
}
