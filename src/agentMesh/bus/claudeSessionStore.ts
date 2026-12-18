import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isJsonObject, parseJson } from '../../util/jsonInput';

export interface ClaudeTranscriptSummary {
  sessionId: string;
  cwd?: string;
  title: string;
  updatedAtMs: number;
}

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/u;
const UUID_FILE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TITLE_MAX_LEN = 80;

/** Claude Code's project directory slug for a working directory. */
export function claudeProjectSlug(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

function claudeProjectsDir(home: string = os.homedir()): string {
  return path.join(home, '.claude', 'projects');
}

function readSubdirNames(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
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

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function parseTranscriptFile(
  filePath: string,
  sessionId: string,
): ClaudeTranscriptSummary | undefined {
  let raw: string;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
  let customTitle: string | undefined;
  let aiTitle: string | undefined;
  let firstUserLine: string | undefined;
  let cwd: string | undefined;

  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parsed = parseJson(trimmed);
    if (!parsed.ok || !isJsonObject(parsed.value)) continue;
    const obj = parsed.value;
    if (!cwd) cwd = nonEmptyString(obj['cwd']);
    const type = obj['type'];
    if (type === 'custom-title') {
      customTitle = nonEmptyString(obj['customTitle']) ?? customTitle;
    } else if (type === 'ai-title') {
      aiTitle = nonEmptyString(obj['aiTitle']) ?? aiTitle;
    } else if (firstUserLine === undefined && type === 'user') {
      firstUserLine = extractUserText(obj['message']);
    }
  }

  return {
    sessionId,
    ...(cwd ? { cwd } : {}),
    title: customTitle ?? aiTitle ?? firstUserLine ?? sessionId,
    updatedAtMs: stat.mtimeMs,
  };
}

/**
 * List Claude Code transcript sessions matching `cwd` from `<home>/.claude/projects/<slug>/<id>.jsonl`.
 * On Windows, compares project directory names case-insensitively against the computed slug and scans
 * all matching directories.
 */
export function listClaudeTranscriptsForCwd(
  cwd: string,
  home: string = os.homedir(),
): ClaudeTranscriptSummary[] {
  const projects = claudeProjectsDir(home);
  const slug = claudeProjectSlug(cwd);
  const slugLower = slug.toLowerCase();
  const dirs = readSubdirNames(projects).filter((name) =>
    process.platform === 'win32' ? name.toLowerCase() === slugLower : name === slug,
  );
  const byId = new Map<string, ClaudeTranscriptSummary>();
  for (const dir of dirs) {
    const fullDir = path.join(projects, dir);
    let files: string[];
    try {
      files = fs.readdirSync(fullDir);
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.endsWith('.jsonl')) continue;
      const sessionId = file.slice(0, -'.jsonl'.length);
      if (!UUID_FILE_RE.test(sessionId)) continue;
      const summary = parseTranscriptFile(path.join(fullDir, file), sessionId);
      if (!summary) continue;
      const existing = byId.get(sessionId);
      if (!existing || summary.updatedAtMs > existing.updatedAtMs) {
        byId.set(sessionId, summary);
      }
    }
  }
  return [...byId.values()].sort((a, b) => b.updatedAtMs - a.updatedAtMs);
}

/** Uncapped lookup of a single Claude session transcript across all `<home>/.claude/projects/*` dirs. */
export function findClaudeTranscriptInStore(
  sessionId: string,
  home: string = os.homedir(),
): ClaudeTranscriptSummary | undefined {
  if (!SESSION_ID_RE.test(sessionId)) return undefined;
  const projects = claudeProjectsDir(home);
  const fileName = `${sessionId}.jsonl`;
  for (const dir of readSubdirNames(projects)) {
    const filePath = path.join(projects, dir, fileName);
    if (!fs.existsSync(filePath)) continue;
    const summary = parseTranscriptFile(filePath, sessionId);
    if (summary) return summary;
  }
  return undefined;
}
