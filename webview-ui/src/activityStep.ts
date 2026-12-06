import type { AppMessage } from './messageOps';

/** One round of tool calls. Thinking messages stay in separate transcript rows. */
export interface StepAttempt {
  /** One round's tool rows: one for a single call, several for a parallel round. */
  tools: AppMessage[];
}

/** One logical step of agent activity (compact view; plan § Proposal A). */
export interface ActivityStep {
  /**
   * Attempts of the same call, oldest first. More than one means a retry or a
   * plain repeat (×N). The step's first tool message anchors its `rowKey`.
   */
  attempts: StepAttempt[];
  /** Diff rows produced by this step's calls, matched by `toolCallId`. */
  diffs: AppMessage[];
}

/** A tool step inside an `activityGroup`; thinking rows stay at transcript level. */
export interface ActivityGroupItem {
  kind: 'step';
  step: ActivityStep;
}

/** Every tool and diff message in a step, in chronological order. */
export function stepMessages(step: ActivityStep): AppMessage[] {
  return [...step.attempts.flatMap((a) => a.tools), ...step.diffs];
}
