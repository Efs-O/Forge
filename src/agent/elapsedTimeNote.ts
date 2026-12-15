/** Injects an internal reminder at a tool-round gap: the model's own check-in
 *  estimate, and the configured `after_minutes` fallback as a backstop. A
 *  pending check-in does not slide later while nothing has been edited. */

import type { ChatMessage } from '../llm/types';
import { getLogger } from '../util/logger';
import type { MidTurnTellSource } from './MidTurnTellDrain';

const log = getLogger();

const MINUTE_MS = 60_000;

/** The floor is what makes "remind me every five minutes" impossible; a
 *  compaction grace never shortens a check-in below it. Lives here because this
 *  file is imported by the tool, and importing back would make a cycle. */
export const MIN_CHECKIN_MINUTES = 10;

/** Where the model expects to be when its check-in fires. An enum, not prose. */
export type CheckinStage = 'writing' | 'testing' | 'done';

/** What `set_checkin` answers with: when the note is due, and — when a re-set
 *  did not push a pending check-in later — the earlier due time it kept. */
export interface CheckinDue {
  dueAt: number;
  previousDueAt?: number | undefined;
}

/** The wording both the note and the tool result use, so they cannot drift. */
export const CHECKIN_STAGE_PHRASE: Record<CheckinStage, string> = {
  writing: 'writing the code or the report',
  testing: 'running tests',
  done: 'finished',
};

/** Phase 1's fixed note. `{minutes}` is the real elapsed time, not the setting. */
function fallbackNoteText(minutes: number): string {
  return (
    `[Forge] This task has been running for ${minutes} minutes. This is not a ` +
    'deadline: do not skip checks, tests or verification. If you already have the ' +
    'context you need, stop reading and move on to the next step: write the code, ' +
    'the report or the answer.'
  );
}

/** Phase 2's note: it quotes the model's own estimate back to it. */
function checkinNoteText(setMinutes: number, byThen: CheckinStage): string {
  return (
    `[Forge] Check-in: ${setMinutes} minutes ago you estimated you would be ` +
    `${CHECKIN_STAGE_PHRASE[byThen]} by now. This is not a deadline: do not skip ` +
    'checks, tests or verification. If you already have the context you need, move ' +
    'on to the next step. If the task is bigger than you estimated, call ' +
    'set_checkin again with a new estimate.'
  );
}

interface TaskClock {
  /** When the user-typed prompt started the task — the fallback clock. */
  startedAt: number;
  /** Each timer fires once per task: re-arming a fired check-in re-arms it,
   *  but a compaction never re-arms either. */
  checkinFired: boolean;
  fallbackFired: boolean;
  /** The model's own estimate, written by `set_checkin`. `dueAt` is stored, not
   *  derived, so a compaction grace can move it and a re-set can keep it. */
  checkin?: { setAt: number; minutes: number; byThen: CheckinStage; dueAt: number };
  /** When a mutating tool last succeeded (plan 2026-12-15): a pending check-in
   *  only slides later while nothing has moved since it was set. */
  lastMutationAt?: number;
}

export class ElapsedTimeNote {
  /** In memory only: a handful of numbers per conversation, dropped with the host. */
  private readonly tasks = new Map<string, TaskClock>();

  constructor(
    /** Read at every drain, so turning the note on applies to the running task. */
    private readonly getAfterMinutes: () => number | undefined,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** Called when a user-typed prompt starts a task. Resets the clock and clears any check-in. */
  taskStarted(conversationId: string): void {
    this.tasks.set(conversationId, {
      startedAt: this.now(),
      checkinFired: false,
      fallbackFired: false,
    });
  }

  /** The mutation signal: a mutating tool succeeded for this conversation. A
   *  pending, unfired check-in stops sliding later while nothing has moved. */
  noteMutation(conversationId: string): void {
    const clock = this.tasks.get(conversationId);
    if (!clock) return;
    clock.lastMutationAt = this.now();
  }

  /**
   * `set_checkin`: the model's estimate becomes the clock. A re-set does NOT
   * push a pending check-in later while nothing has been edited since it was
   * set: the earlier due time stands and the new estimate is adopted, so a
   * model that re-weighs its options cannot keep moving the deadline. With a
   * mutation since the last set — or a due time that moves earlier — the
   * check-in is replaced as always. Returns when the note is due so the tool
   * can name the clock time.
   */
  setCheckin(conversationId: string, minutes: number, byThen: CheckinStage): CheckinDue {
    const setAt = this.now();
    // A check-in can arrive for a conversation with no tracked task — a session
    // restored across a reload, or a turn whose prompt predates this host.
    const clock = this.tasks.get(conversationId) ?? {
      startedAt: setAt,
      checkinFired: false,
      fallbackFired: false,
    };
    const newDueAt = setAt + minutes * MINUTE_MS;
    const prev = clock.checkin;
    const noEditSinceSet =
      prev !== undefined &&
      (clock.lastMutationAt === undefined || clock.lastMutationAt <= prev.setAt);
    if (prev && !clock.checkinFired && noEditSinceSet && newDueAt > prev.dueAt) {
      // The earlier due stands; the new estimate is adopted so the note quotes
      // the stage the model last named. `setAt` stays, so the note still says
      // how long ago the check-in was first made.
      clock.checkin = { ...prev, minutes, byThen };
      this.tasks.set(conversationId, clock);
      log.debug(
        `[elapsed-note] conv=${conversationId} checkin ${minutes} min by_then=${byThen} ` +
          'kept the earlier due: nothing edited since it was set',
      );
      return { dueAt: prev.dueAt, previousDueAt: prev.dueAt };
    }
    clock.checkin = { setAt, minutes, byThen, dueAt: newDueAt };
    clock.checkinFired = false;
    this.tasks.set(conversationId, clock);
    log.debug(`[elapsed-note] conv=${conversationId} checkin ${minutes} min by_then=${byThen}`);
    return { dueAt: newDueAt };
  }

  /**
   * A committed compaction gives a pending check-in a short grace, not a full
   * restart: the due time becomes `max(current due, now + MIN_CHECKIN_MINUTES)`.
   *
   * A compaction keeps the user's own words verbatim but deliberately drops
   * Forge's internal messages (`compactionUserContext.ts`), so the summarizer
   * can lose both the note and the model's memory of setting the timer. The
   * grace keeps the note from firing at once, but a re-set while nothing was
   * edited cannot use it to slide the deadline. A timer that already fired is
   * not re-armed: each fires once per task. The fallback's timing never
   * changes — it counts from the task start, compaction or not.
   */
  compacted(conversationId: string): void {
    const clock = this.tasks.get(conversationId);
    if (!clock) return;
    const checkin = clock.checkin;
    if (checkin && !clock.checkinFired) {
      checkin.dueAt = Math.max(checkin.dueAt, this.now() + MIN_CHECKIN_MINUTES * MINUTE_MS);
      log.debug(`[elapsed-note] conv=${conversationId} compaction grace applied to the check-in`);
    }
  }

  /** MidTurnTellSource: the check-in note first, then the fallback backstop;
   *  each fires once per task, and never the two in the same drain. */
  readonly source: MidTurnTellSource = async (conversationId) => {
    const afterMinutes = this.getAfterMinutes();
    if (afterMinutes === undefined) return { messages: [] };
    const clock = this.tasks.get(conversationId);
    if (!clock) return { messages: [] };
    const now = this.now();
    // The check-in goes first: if both are due, the fallback waits for the
    // next drain, so the model never receives two notes at once.
    const checkin = clock.checkin;
    if (checkin && !clock.checkinFired && now >= checkin.dueAt) {
      clock.checkinFired = true;
      // The note states the real elapsed time, rounded down — not the setting.
      const elapsedMinutes = Math.floor((now - checkin.setAt) / MINUTE_MS);
      log.debug(
        `[elapsed-note] conv=${conversationId} fired after ${elapsedMinutes} min (checkin)`,
      );
      return {
        messages: [noteMessage(checkinNoteText(elapsedMinutes, checkin.byThen))],
      };
    }
    // The fallback is a backstop, not an override: it counts from the task
    // start and fires even when a check-in exists and has not fired yet.
    if (!clock.fallbackFired && now - clock.startedAt >= afterMinutes * MINUTE_MS) {
      clock.fallbackFired = true;
      const elapsedMinutes = Math.floor((now - clock.startedAt) / MINUTE_MS);
      log.debug(
        `[elapsed-note] conv=${conversationId} fired after ${elapsedMinutes} min (fallback)`,
      );
      return { messages: [noteMessage(fallbackNoteText(elapsedMinutes))] };
    }
    return { messages: [] };
  };
}

function noteMessage(content: string): ChatMessage {
  return { role: 'user', content, internal: true, midTurn: true };
}
