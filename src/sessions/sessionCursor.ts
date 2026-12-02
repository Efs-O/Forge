/** Recovers the append cursor from session logs so reloads do not duplicate previously written conversation rows. */
import * as fs from 'fs';

/** Scan enough trailing bytes to include the last flush's cursor row. */
const CURSOR_SCAN_BYTES = 1024 * 1024;

/** Recover the prior row count; return 0 when absent so missing rows are rewritten rather than skipped. */
export function readResumeCursor(filePath: string): number {
  let fd: number | undefined;
  try {
    const size = fs.statSync(filePath).size;
    if (size === 0) return 0;
    const start = Math.max(0, size - CURSOR_SCAN_BYTES);
    const buf = Buffer.alloc(size - start);
    fd = fs.openSync(filePath, 'r');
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
    return 0;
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

/** Decode a tail row; skip torn cursor JSON so recovery can still avoid replaying the full conversation. */
function parseRow(line: string): { type?: string; written_count?: unknown } | undefined {
  try {
    return JSON.parse(line) as { type?: string; written_count?: unknown };
  } catch {
    return undefined;
  }
}
