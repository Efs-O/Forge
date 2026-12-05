/**
 * What a finished call carries back with its result.
 *
 * Split out of `ToolDispatch.dispatch`. The result string is the model's only
 * record of what happened, so a repair it cannot see is a lie by omission: a
 * trimmed path argument, a repaired JSON argument, and a card the owner
 * answered are all appended here, once the result is in hand and before it is
 * posted and written to the transcript.
 */

import { trailingPathSpaceNote } from '../../tools/pathArgTrim';
import { jsonArgumentRepairNote } from '../../tools/jsonArgumentRepair';
import { approvalGrantNote } from '../approval/toolApprovalOutcome';
import type { ToolHandlerResult } from '../../tools/ToolRegistry';
import type { JsonArgumentRepairReport } from '../../tools/jsonArgumentRepair';

/**
 * Append the run's three notes to its result. Only a string result takes them:
 * a structured result owns its own text.
 */
export function withRunNotes(
  result: ToolHandlerResult,
  repairedPathArgs: string[],
  jsonArgRepairs: JsonArgumentRepairReport,
  waitedMs: number | undefined,
): ToolHandlerResult {
  // The repair is reported here, where the call's own result is in hand: a trim the
  // model cannot see is a lie by omission, and on POSIX a trailing space is legal.
  const pathNote = trailingPathSpaceNote(repairedPathArgs);
  if (pathNote && typeof result === 'string') result = `${result}\n${pathNote}`;
  const repairNote = jsonArgumentRepairNote(jsonArgRepairs);
  if (repairNote && typeof result === 'string') result = `${result}\n${repairNote}`;
  // A card the owner answered: say so, and how long it cost, next to the
  // result it unlocked. Without this the model has seen a 5-minute card and
  // reports "auto-approved, no card" to whoever asks what the run cost.
  const grantNote = approvalGrantNote(waitedMs);
  if (grantNote && typeof result === 'string') result = `${result}\n${grantNote}`;
  return result;
}
