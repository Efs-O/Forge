import { isJsonObject } from '../util/jsonInput';

/** Tab-delimited projection used by forge.sh; JSON remains the public default. */
export function formatWhoText(participants: unknown): string {
  return (Array.isArray(participants) ? participants : [])
    .map((participant: unknown) =>
      ['session', 'attachment', 'activity', 'detail']
        .map((key) => participantField(participant, key).replace(/[\t\r\n]/gu, ' '))
        .join('\t'),
    )
    .join('\n');
}

/** One field of a board participant, as text. Participants arrive as JSON from
 *  the board, so an entry may be absent, null, or not an object at all; all
 *  three read as an empty cell, exactly as the old optional chain did. */
function participantField(participant: unknown, key: string): string {
  if (!isJsonObject(participant)) return '';
  return String(participant[key] ?? '');
}
