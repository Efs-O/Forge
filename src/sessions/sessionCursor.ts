/** Recovers the append cursor from session logs so reloads do not duplicate previously written conversation rows. */
import * as fs from 'fs';
import { z } from 'zod';
import { parseJson } from '../util/jsonInput';

/** Scan enough trailing bytes to include the last flush's cursor row. */
const CURSOR_SCAN_BYTES = 1024 * 1024;

/** A row of the session log as far as the cursor scan reads it: only the two
 *  fields that name the cursor, and only after they are checked. */
const cursorRowSchema = z
  .object({
    type: z.string().optional(),
    written_count: z.number().optional(),
  })
  .passthrough();

/** A row of the session log as far as the message-row count reads it: only the field that marks a written conversation message. */
const messageRowSchema = z.object({ role: z.string() }).passthrough();

/**
 * Recover the prior written-message count. When the trailing-window scan finds
 * no cursor row and the file is non-empty, fall back to a whole-file scan for
 * the last cursor row (F1, plan Phase 2 step 1 — bounded cost, only on the
 * miss path); with no cursor row at all, count the written message rows instead
 * of returning 0, which made the next flush replay the whole conversation. The
 * count may land low by the number of skipped messages (system roles,
 * contentless assistants write no row) — an accepted residual gap, Known
 * limitations. Returns 0 only for an empty or unreadable file.
 */
export function readResumeCursor(filePath: string): number {
  let fd: number | undefined;
  try {
    const size = fs.statSync(filePath).size;
    if (size === 0) return 0;
    fd = fs.openSync(filePath, 'r');
    const tailBytes = Math.min(size, CURSOR_SCAN_BYTES);
    const tailCount = scanForLastCursor(fd, size, tailBytes);
    if (tailCount !== undefined) return tailCount;
    // The tail scan already covered the whole file when it is ≤ the window, so
    // a miss there means the file has no cursor row at all.
    if (tailBytes === size) return countWrittenMessageRows(fd, size);
    const fullCount = scanForLastCursor(fd, size, size);
    if (fullCount !== undefined) return fullCount;
    return countWrittenMessageRows(fd, size);
  } catch {
    return 0;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Closing a read handle in `finally`: the count is already in hand (or
        // the read failed), so a handle the platform closed loses nothing.
      }
    }
  }
}

/** Read the trailing `bytes` of the file and return the last whole cursor row's written_count, or undefined when there is none. A torn line at the window's start is skipped by `parseRow`. */
function scanForLastCursor(fd: number, size: number, bytes: number): number | undefined {
  const start = Math.max(0, size - bytes);
  const buf = Buffer.alloc(size - start);
  fs.readSync(fd, buf, 0, buf.length, start);
  const lines = buf.toString('utf8').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (!line || !line.includes('"cursor"')) continue;
    const parsed = parseRow(line);
    if (parsed?.type === 'cursor' && typeof parsed.written_count === 'number') {
      return parsed.written_count;
    }
  }
  return undefined;
}

/**
 * Count the message rows on disk — every line whose JSON carries a `role`
 * field, which only written conversation messages have (gate, usage, cursor
 * and start rows do not). Torn lines are skipped, so a killed write cannot
 * inflate the count. This is the no-cursor-row fallback: it may land low by
 * the number of skipped messages, which is accepted (Known limitations).
 */
function countWrittenMessageRows(fd: number, size: number): number {
  const buf = Buffer.alloc(size);
  fs.readSync(fd, buf, 0, buf.length, 0);
  let count = 0;
  for (const line of buf.toString('utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.includes('"role"')) continue;
    const json = parseJson(trimmed);
    if (!json.ok) continue;
    if (messageRowSchema.safeParse(json.value).success) count++;
  }
  return count;
}

/** Decode a tail row; skip torn cursor JSON so recovery can still avoid replaying the full conversation. */
function parseRow(line: string): z.infer<typeof cursorRowSchema> | undefined {
  const json = parseJson(line);
  if (!json.ok) return undefined;
  const parsed = cursorRowSchema.safeParse(json.value);
  return parsed.success ? parsed.data : undefined;
}
