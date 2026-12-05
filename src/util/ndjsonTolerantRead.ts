import * as fs from 'fs';
import { errorCode } from './errorCode';

/** Read an append-only NDJSON file, ignoring torn/invalid rows and duplicate ids. */
export function readTolerantNdjson<T>(
  file: string,
  parse: (line: string) => T | undefined,
  eventId: (event: T) => string,
): T[] {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return [];
    throw error;
  }
  const seen = new Set<string>();
  const events: T[] = [];
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue;
    const parsed = parse(line);
    if (parsed === undefined) continue;
    const id = eventId(parsed);
    if (seen.has(id)) continue;
    seen.add(id);
    events.push(parsed);
  }
  return events;
}
