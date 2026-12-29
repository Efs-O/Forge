/**
 * The field-by-field copies the session store makes between a persisted
 * conversation and its runtime object, moved out of `sessionPersistence` for
 * its line limit. Both directions share these two helpers; everything that
 * assembles them stays in `sessionPersistence.ts`.
 */
import type { ForgeInstructionsPin } from '../turn/forgeInstructionsPin';
import type { CompactionState } from '../compaction/compactionTypes';

export function copyPin(pin: {
  text: string;
  windowStart: number;
  announced?: { text: string; messageIndex: number } | undefined;
}): ForgeInstructionsPin {
  return {
    text: pin.text,
    windowStart: pin.windowStart,
    ...(pin.announced ? { announced: { ...pin.announced } } : {}),
  };
}

export function copyCompaction(compaction: {
  summary: string;
  fromIndex: number;
  generation?: number | undefined;
  dividers?:
    | Array<{
        generation: number;
        fromIndex: number;
        source?: 'auto' | 'manual' | undefined;
      }>
    | undefined;
  userMessages?: string[] | undefined;
  recordedActions?:
    | Array<{
        kind: 'file' | 'command';
        key: string;
        outcome: 'ok' | 'failed' | 'unknown';
        line: string;
        durableEvidence?: boolean | undefined;
      }>
    | undefined;
  repoState?: string | undefined;
  memoryKeys?: string[] | undefined;
  omittedActions?: { file: number; command: number } | undefined;
  lastReplyFollowedByTools?: boolean | undefined;
  resumeNote?: CompactionState['resumeNote'] | undefined;
}): CompactionState {
  return {
    summary: compaction.summary,
    fromIndex: compaction.fromIndex,
    ...(compaction.generation !== undefined ? { generation: compaction.generation } : {}),
    ...(compaction.dividers
      ? {
          dividers: compaction.dividers.map((divider) => ({
            generation: divider.generation,
            fromIndex: divider.fromIndex,
            ...(divider.source !== undefined ? { source: divider.source } : {}),
          })),
        }
      : {}),
    ...(compaction.userMessages ? { userMessages: [...compaction.userMessages] } : {}),
    ...(compaction.recordedActions
      ? {
          recordedActions: compaction.recordedActions.map((action) => ({
            kind: action.kind,
            key: action.key,
            outcome: action.outcome,
            line: action.line,
            ...(action.durableEvidence !== undefined
              ? { durableEvidence: action.durableEvidence }
              : {}),
          })),
        }
      : {}),
    ...(compaction.repoState !== undefined ? { repoState: compaction.repoState } : {}),
    ...(compaction.memoryKeys ? { memoryKeys: [...compaction.memoryKeys] } : {}),
    ...(compaction.omittedActions
      ? {
          omittedActions: {
            file: compaction.omittedActions.file,
            command: compaction.omittedActions.command,
          },
        }
      : {}),
    ...(compaction.lastReplyFollowedByTools !== undefined
      ? { lastReplyFollowedByTools: compaction.lastReplyFollowedByTools }
      : {}),
    ...(compaction.resumeNote ? { resumeNote: { ...compaction.resumeNote } } : {}),
  };
}
