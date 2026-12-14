/**
 * What a finished render did about delivery, said once and in the run's own
 * words. `deliverMediaFile` answers with the number of chats the file reached,
 * and that number used to be thrown away: with no bound remote chat the clip
 * stayed on disk, the wake summary said nothing, and the tool description had
 * already told the agent not to send the file itself.
 */
import type { BackgroundExecutionCompletion } from '../BackgroundExecutionManager';
import { appendRunNotes } from './mediaRun';
import type { MediaRenderRequest } from './mediaRenderRunner';

/** How many chats got the file, decided by the delivery owner and reported here. */
export interface MediaDeliveryReport {
  /** What to call the file in prose: `clip`, `track`. */
  label: string;
  /** The finished file, absolute, exactly as it sits on disk. */
  filePath: string;
  /** Chats the file was queued to. Zero means nothing arrived anywhere. */
  chats: number;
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
  return (
    `Delivery: the ${report.label} was not queued — no chat received it (no remote chat is ` +
    `watching this conversation, or this turn's file limit was already spent). The file is on ` +
    `disk at ${report.filePath}: send_file it, or give the user that path.`
  );
}

/** One delivery per request object, whichever caller gets there first. */
const finishedRuns = new WeakMap<MediaRenderRequest, Promise<void>>();

/**
 * Run the caller's `onFinished` exactly once for a render request.
 *
 * Two callers need it and neither can be the only one: the exit summary needs it
 * BEFORE it reads the run folder (its delivery report is part of the wake text),
 * and the wait needs it as a backstop (a run whose notice was silenced still has
 * to deliver its file). Whoever arrives first runs it; the other awaits the same
 * promise. A failure is logged here and never rethrown — a delivery that could
 * not happen must not cost the chat the wake that tells it the render finished.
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
        await appendRunNotes(req.runDir, [
          `Delivery failed: the finished ${req.kind === 'music' ? 'track' : 'clip'} could not ` +
            `be queued to any chat (${message}). The files remain in the run folder at ` +
            `${req.runDir}: send_file from there, or give the user that path.`,
        ]).catch(() => undefined);
      });
    finishedRuns.set(req, run);
  }
  return run;
}
