import { promises as fsp } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isJsonObject, parseJson } from '../../util/jsonInput';

export interface ClaudeTranscriptEntry {
  sessionId: string;
  updatedAtMs: number;
  filePath: string;
}

export interface ClaudeTranscriptSummary {
  sessionId: string;
  cwd?: string;
  title: string;
  updatedAtMs: number;
}

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/u;
const UUID_FILE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TITLE_MAX_LEN = 80;
const HEAD_BYTES = 64 * 1024;
const TAIL_BYTES = 256 * 1024;

/** Claude Code's project directory slug for a working directory. */
export function claudeProjectSlug(cwd: string): string {
  return path.resolve(cwd).replace(/[^A-Za-z0-9]/g, '-');
}

function claudeProjectsDir(home: string = os.homedir()): string {
  return path.join(home, '.claude', 'projects');
}

async function readSubdirNames(dir: string): Promise<string[]> {
  try {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function extractUserText(message: unknown): string | undefined {
  if (!isJsonObject(message)) return undefined;
  const content = message['content'];
  if (typeof content === 'string') {
    const collapsed = content.replace(/\s+/g, ' ').trim();
    return collapsed ? collapsed.slice(0, TITLE_MAX_LEN) : undefined;
  }
  if (!Array.isArray(content)) return undefined;
  for (const block of content) {
    if (!isJsonObject(block) || block['type'] !== 'text') continue;
    const text = block['text'];
    if (typeof text !== 'string') continue;
    const collapsed = text.replace(/\s+/g, ' ').trim();
    if (collapsed) return collapsed.slice(0, TITLE_MAX_LEN);
  }
  return undefined;
}

interface ParsedWindow {
  cwd?: string | undefined;
  customTitle?: string | undefined;
  aiTitle?: string | undefined;
  firstUserLine?: string | undefined;
}

function parseLines(lines: readonly string[]): ParsedWindow {
  const out: ParsedWindow = {};
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parsed = parseJson(trimmed);
    if (!parsed.ok || !isJsonObject(parsed.value)) continue;
    const obj = parsed.value;
    if (!out.cwd) out.cwd = nonEmptyString(obj['cwd']);
    const type = obj['type'];
    if (type === 'custom-title') {
      out.customTitle = nonEmptyString(obj['customTitle']) ?? out.customTitle;
    } else if (type === 'ai-title') {
      out.aiTitle = nonEmptyString(obj['aiTitle']) ?? out.aiTitle;
    } else if (out.firstUserLine === undefined && type === 'user') {
      out.firstUserLine = extractUserText(obj['message']);
    }
  }
  return out;
}

async function readWindow(handle: fsp.FileHandle, offset: number, length: number): Promise<string> {
  const buf = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const { bytesRead } = await handle.read(buf, totalRead, length - totalRead, offset + totalRead);
    if (bytesRead === 0) break;
    totalRead += bytesRead;
  }
  return buf.subarray(0, totalRead).toString('utf8');
}

/**
 * Read `cwd` and `title` from a Claude transcript without loading large files in full.
 * Reads at most the first 64 KiB (for `cwd`, first `user` line, and any early title) and
 * the last 256 KiB (for the latest `custom-title` / `ai-title`; a partial first line in
 * the tail window is skipped). An `ai-title` or `custom-title` lying strictly between the
 * head and tail windows is not scanned, so the title falls back to the first user line.
 */
export async function readClaudeTranscriptMeta(
  filePath: string,
  sessionId: string,
): Promise<{ cwd?: string; title: string }> {
  const handle = await fsp.open(filePath, 'r');
  try {
    const { size } = await handle.stat();
    if (size <= HEAD_BYTES + TAIL_BYTES) {
      const text = await readWindow(handle, 0, size);
      const parsed = parseLines(text.split('\n'));
      return {
        ...(parsed.cwd ? { cwd: parsed.cwd } : {}),
        title: parsed.customTitle ?? parsed.aiTitle ?? parsed.firstUserLine ?? sessionId,
      };
    }
    const headText = await readWindow(handle, 0, HEAD_BYTES);
    const tailText = await readWindow(handle, size - TAIL_BYTES, TAIL_BYTES);
    const head = parseLines(headText.split('\n'));
    // Skip the first line in the tail window because the byte offset may land mid-line.
    const tail = parseLines(tailText.split('\n').slice(1));
    const title =
      tail.customTitle ??
      head.customTitle ??
      tail.aiTitle ??
      head.aiTitle ??
      head.firstUserLine ??
      sessionId;
    const resolvedCwd = head.cwd ?? tail.cwd;
    return {
      ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
      title,
    };
  } finally {
    await handle.close();
  }
}

/**
 * Stat-only listing of Claude Code transcript files matching `cwd` from
 * `<home>/.claude/projects/<slug>/<id>.jsonl`. On Windows, compares project
 * directory names case-insensitively against the computed slug and scans all
 * matching directories without reading file contents.
 */
export async function listClaudeTranscriptsForCwd(
  cwd: string,
  home: string = os.homedir(),
): Promise<ClaudeTranscriptEntry[]> {
  const projects = claudeProjectsDir(home);
  const slug = claudeProjectSlug(cwd);
  const slugLower = slug.toLowerCase();
  const dirs = (await readSubdirNames(projects)).filter((name) =>
    process.platform === 'win32' ? name.toLowerCase() === slugLower : name === slug,
  );
  const byId = new Map<string, ClaudeTranscriptEntry>();
  for (const dir of dirs) {
    const fullDir = path.join(projects, dir);
    let files: string[];
    try {
      files = await fsp.readdir(fullDir);
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.endsWith('.jsonl')) continue;
      const sessionId = file.slice(0, -'.jsonl'.length);
      if (!UUID_FILE_RE.test(sessionId)) continue;
      const filePath = path.join(fullDir, file);
      let stat: { mtimeMs: number };
      try {
        stat = await fsp.stat(filePath);
      } catch {
        continue;
      }
      const existing = byId.get(sessionId);
      if (!existing || stat.mtimeMs > existing.updatedAtMs) {
        byId.set(sessionId, { sessionId, updatedAtMs: stat.mtimeMs, filePath });
      }
    }
  }
  return [...byId.values()].sort((a, b) => b.updatedAtMs - a.updatedAtMs);
}

/** Uncapped async lookup of a single Claude session transcript across all `<home>/.claude/projects/*` dirs. */
export async function findClaudeTranscriptInStore(
  sessionId: string,
  home: string = os.homedir(),
): Promise<ClaudeTranscriptSummary | undefined> {
  if (!SESSION_ID_RE.test(sessionId)) return undefined;
  const projects = claudeProjectsDir(home);
  const fileName = `${sessionId}.jsonl`;
  for (const dir of await readSubdirNames(projects)) {
    const filePath = path.join(projects, dir, fileName);
    let stat: { mtimeMs: number };
    try {
      stat = await fsp.stat(filePath);
    } catch {
      continue;
    }
    try {
      const meta = await readClaudeTranscriptMeta(filePath, sessionId);
      return {
        sessionId,
        ...(meta.cwd ? { cwd: meta.cwd } : {}),
        title: meta.title,
        updatedAtMs: stat.mtimeMs,
      };
    } catch {
      continue;
    }
  }
  return undefined;
}
