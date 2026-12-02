/**
 * Forge's skills in the folders the CLI agents read: `~/.claude/skills/` for
 * Claude Code, `~/.agents/skills/` for Codex, Copilot and Antigravity.
 *
 * Why this exists: a skill is instructions an agent loads on its own judgement,
 * and Forge already ships good ones (`hf-download`, and from this phase the
 * agent-mesh how-to as `forge-agent-bus`). An agent that never opened a Forge
 * workspace never sees them, so it re-derives the HF downloader or guesses a
 * `forge.sh` verb. Copying the folder is the only way to hand them over: neither
 * CLI reads a path inside the extension, and the extension folder is versioned,
 * so any path into it changes on the next update.
 *
 * The copy is marked, and the marker is what makes it safe. Forge overwrites or
 * deletes only a folder carrying `.forge-managed`; a same-named folder the owner
 * wrote, or another tool installed, is reported and left byte-for-byte as it is.
 * Removal is not forgotten either: every folder written here goes into the note
 * registry (`agentNoteRemoval.ts`), which is what the uninstall reads.
 *
 * Nothing here reaches `vscode`, so the module can sit behind `src/uninstall.ts`
 * in the bundle that runs with no extension host. `home` is a parameter, not
 * `os.homedir()` — the convention of `agentNoteRemoval.ts:53-55` — so every test
 * passes a folder it owns and a test that reached the real profile is visible.
 */
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { z } from 'zod';

/**
 * The `resources/skills/` folders that also go to the CLI agents. This is the
 * single owner of that list: phase 2 adds `model-bench` here and nowhere else.
 * A skill meant only for the CLI agents does not belong here — it lives in
 * `resources/agent-skills/`, which `discover.ts` never loads for Forge's own
 * model, so its unfilled `__FORGE_BUS_DIR__` tokens cannot reach a Forge turn.
 */
export const CLI_AGENT_SKILLS = ['hf-download'] as const;

/** Where each CLI agent looks for skills a user installed, relative to the
 *  profile folder: `.claude/skills` (Claude Code) and `.agents/skills` (Codex
 *  0.166 and Copilot CLI, verified 2026-12-01; Antigravity's `agy` CLI and
 *  Antigravity IDE both discover the same folder, verified 2026-12-02, so
 *  Antigravity needs no home of its own and reads what Codex and Copilot get). */
export const SKILL_HOMES = ['.claude/skills', '.agents/skills'] as const;

/** The file that makes a folder Forge's to rewrite or remove. Written last, so a
 *  folder that exists without it is the owner's, or a copy Forge never finished
 *  — in both cases Forge does not touch it. */
export const SKILL_MARKER_FILE = '.forge-managed';

/** The token every copied `*.md` carries until this module fills it. */
const BUS_DIR_TOKEN = '__FORGE_BUS_DIR__';
/** A half-finished copy: `<target>.tmp-<pid>`, left by a crash between the copy
 *  and the rename. Matched by pid digits, so a folder the owner named cannot
 *  look like one. */
const TEMP_SUFFIX = /\.tmp-\d+$/u;

/** What one target ended up doing. `created`, `replaced` and `unchanged` are the
 *  three the note registry records (`RECORDED_STATUSES` in `agentNoteRemoval.ts`);
 *  `skipped` and `error` carry the reason the log and the toast show. */
export type SkillInstallStatus = 'created' | 'replaced' | 'unchanged' | 'skipped' | 'error';

export interface SkillInstallResult {
  path: string;
  status: SkillInstallStatus;
  reason?: string;
}

/** A skill Forge has to ship: the folder it lives in, and the name it must keep. */
interface SkillSource {
  name: string;
  folder: string;
}

/** `readdirSync` that answers "no folder" instead of throwing: an absent
 *  `resources/agent-skills/` is no sources, not an error. */
function folderNames(folder: string): string[] {
  try {
    return fs.readdirSync(folder);
  } catch {
    return [];
  }
}

function isDirectory(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isDirectory();
  } catch {
    return false;
  }
}

/** Every file under `folder`, as `/`-separated relative paths, sorted. A stable
 *  order is what makes the hash mean the same thing on two runs. */
function relativeFiles(folder: string): string[] {
  const found: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // an unreadable folder holds nothing Forge can copy or hash
    }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
      else if (entry.isFile()) found.push(rel);
    }
  };
  walk(folder, '');
  return found.sort();
}

/** The bus folder spelled the way a note spells it: `/` even on Windows, so a
 *  skill body that mixes a joined folder with a template suffix stays one path
 *  the agent's shell accepts (`agentMeshNoteSetup.ts:130-135` states the rule). */
function showPath(value: string): string {
  return value.replaceAll('\\', '/');
}

/** One file's bytes as they will be written: token-filled when it is Markdown. */
function filledFile(sourceFolder: string, rel: string, busDir: string): Buffer {
  const bytes = fs.readFileSync(path.join(sourceFolder, ...rel.split('/')));
  if (!rel.toLowerCase().endsWith('.md')) return bytes;
  return Buffer.from(bytes.toString('utf8').replaceAll(BUS_DIR_TOKEN, showPath(busDir)), 'utf8');
}

/**
 * sha256 over the sorted relative paths and the bytes of the source after the
 * token fill. The fill is inside the hash on purpose: two installs whose bus
 * folders differ are genuinely different files, and a refresh has to see that.
 */
function sourceHash(sourceFolder: string, busDir: string): string {
  const hash = createHash('sha256');
  for (const rel of relativeFiles(sourceFolder)) {
    hash.update(rel);
    hash.update('\u0000');
    hash.update(filledFile(sourceFolder, rel, busDir));
    hash.update('\u0000');
  }
  return hash.digest('hex');
}

/** The version the marker records. Read from the extension's own `package.json`
 *  rather than passed in, so the value cannot disagree with the build that
 *  copied the folder; an extension folder without a readable manifest says so
 *  in the marker instead of failing the install. */
function forgeVersionOf(extensionRoot: string): string {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(path.join(extensionRoot, 'package.json'), 'utf8'),
    ) as { version?: unknown };
    return typeof parsed.version === 'string' ? parsed.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** The one field of the marker any decision reads. Written by `writeMarker`
 *  below, but read from a folder another VS Code window — possibly another
 *  Forge build — may have written, so it is validated rather than cast: a
 *  marker that parses as JSON but carries no usable `source_hash` answers
 *  exactly like one that is not JSON at all, because a hash Forge cannot read
 *  is a hash Forge cannot prove is its own. Unknown keys are left alone; they
 *  belong to the build that wrote the marker. */
const MarkerSchema = z.object({ source_hash: z.string() }).passthrough();

/** Whether Forge owns this folder, and with what hash. A folder Forge must not
 *  write comes back with the reason the log and the toast show: no marker at all
 *  (the owner's folder, or another tool's), or a marker this build cannot read
 *  (a torn write, a hand edit). Neither may be deleted — Forge cannot prove it
 *  owns what it cannot read. */
function readMarker(
  targetFolder: string,
): { owned: false; reason: string } | { owned: true; hash: string } {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(targetFolder, SKILL_MARKER_FILE), 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR')
      return { owned: false, reason: `not Forge's: no ${SKILL_MARKER_FILE} marker` };
    return { owned: false, reason: `not Forge's: ${SKILL_MARKER_FILE} could not be read` };
  }
  try {
    const parsed = MarkerSchema.safeParse(JSON.parse(raw));
    if (parsed.success) return { owned: true, hash: parsed.data.source_hash };
  } catch {
    // A marker that is not JSON says Forge wrote the folder but its record is
    // lost: same answer as a missing record, and the reason says so.
  }
  return { owned: false, reason: `not Forge's: ${SKILL_MARKER_FILE} is not readable` };
}

/** Write the marker last, through the same atomic rename every other durable
 *  Forge file uses, so a crash leaves "no marker" (a folder Forge will not
 *  touch) rather than a half-written one. `source_hash` is the only field any
 *  decision uses; `forge_version` is there for the owner who opens the file. */
function writeMarker(targetFolder: string, hash: string, forgeVersion: string): void {
  const temporary = path.join(targetFolder, `.${SKILL_MARKER_FILE}.tmp-${process.pid}`);
  fs.writeFileSync(
    temporary,
    `${JSON.stringify({ forge_version: forgeVersion, source_hash: hash }, null, 2)}\n`,
  );
  fs.renameSync(temporary, path.join(targetFolder, SKILL_MARKER_FILE));
}

/** Copy the source tree into `targetFolder`, filling every Markdown token. */
function copyFolder(sourceFolder: string, targetFolder: string, busDir: string): void {
  for (const rel of relativeFiles(sourceFolder)) {
    const dest = path.join(targetFolder, ...rel.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, filledFile(sourceFolder, rel, busDir));
  }
}

/** Remove the leftovers of earlier interrupted copies in one skill home. */
function removeTempFolders(skillHome: string): void {
  for (const name of folderNames(skillHome)) {
    if (!TEMP_SUFFIX.test(name)) continue;
    try {
      fs.rmSync(path.join(skillHome, name), { recursive: true, force: true });
    } catch {
      // A leftover we could not take back out costs disk space, not correctness:
      // the next start tries again, and nothing reads a `*.tmp-<pid>` folder.
    }
  }
}

/**
 * Install one skill into one home. The copy lands in `<target>.tmp-<pid>` and is
 * renamed into place, so a reader (a CLI agent listing its skills) sees either
 * the old folder or the new one, never a half-copied skill. An existing folder
 * is removed only after the new copy is complete, and the marker is written last.
 */
function installOne(
  source: SkillSource,
  target: string,
  busDir: string,
  forgeVersion: string,
): SkillInstallResult {
  try {
    const hash = sourceHash(source.folder, busDir);
    let exists = true;
    try {
      fs.lstatSync(target);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
      exists = false;
    }
    if (exists) {
      if (!fs.statSync(target).isDirectory()) {
        return {
          path: target,
          status: 'skipped',
          reason: "not Forge's: a file holds this name, not a folder",
        };
      }
      const marker = readMarker(target);
      if (!marker.owned) return { path: target, status: 'skipped', reason: marker.reason };
      if (marker.hash === hash) return { path: target, status: 'unchanged' };
    }
    const temporary = `${target}.tmp-${process.pid}`;
    fs.rmSync(temporary, { recursive: true, force: true });
    try {
      copyFolder(source.folder, temporary, busDir);
      if (exists) fs.rmSync(target, { recursive: true, force: false });
      fs.renameSync(temporary, target);
    } catch (error) {
      // The temp folder is Forge's own, so a failed attempt is Forge's to clean.
      fs.rmSync(temporary, { recursive: true, force: true });
      throw error;
    }
    writeMarker(target, hash, forgeVersion);
    return { path: target, status: exists ? 'replaced' : 'created' };
  } catch (error) {
    return { path: target, status: 'error', reason: (error as Error).message };
  }
}

/** The skills to ship: every folder under `resources/agent-skills/` (CLI-only
 *  text, with unfilled tokens) plus each `CLI_AGENT_SKILLS` name under
 *  `resources/skills/` (shared with Forge's own model). A name in both places
 *  installs once, from `agent-skills/`. */
function skillSources(extensionRoot: string): SkillSource[] {
  const agentRoot = path.join(extensionRoot, 'resources', 'agent-skills');
  const found: SkillSource[] = [];
  const seen = new Set<string>();
  for (const name of folderNames(agentRoot)) {
    const folder = path.join(agentRoot, name);
    if (!isDirectory(folder) || seen.has(name)) continue;
    seen.add(name);
    found.push({ name, folder });
  }
  for (const name of CLI_AGENT_SKILLS) {
    if (seen.has(name)) continue;
    const folder = path.join(extensionRoot, 'resources', 'skills', name);
    if (!isDirectory(folder)) continue;
    seen.add(name);
    found.push({ name, folder });
  }
  return found.sort((left, right) => left.name.localeCompare(right.name));
}

/**
 * Install every CLI-agent skill into both homes under `home`.
 *
 * Each home folder is created when missing and never deleted — other tools'
 * skills live there. Each target is decided independently, so one folder the
 * owner wrote does not stop the others, and nothing here throws: a failed
 * install reports `error` with the reason, and the next start tries again.
 */
export function installCliSkills(home: string, extensionRoot: string, busDir: string) {
  // A host that has no extension folder to read (a test context, a partially
  // installed extension) has nothing to copy, and no skill home to create.
  if (typeof extensionRoot !== 'string' || extensionRoot === '') return [];
  const sources = skillSources(extensionRoot);
  const forgeVersion = forgeVersionOf(extensionRoot);
  const results: SkillInstallResult[] = [];
  for (const skillHome of SKILL_HOMES) {
    const parent = path.join(home, skillHome);
    try {
      fs.mkdirSync(parent, { recursive: true });
    } catch (error) {
      results.push({
        path: parent,
        status: 'error',
        reason: `could not create ${parent}: ${(error as Error).message}`,
      });
      continue;
    }
    removeTempFolders(parent);
    for (const source of sources) {
      results.push(installOne(source, path.join(parent, source.name), busDir, forgeVersion));
    }
  }
  return results;
}

/** The sentence for the log or the toast: what the skill install did, in the
 *  user's words, naming the two folders once rather than per path. */
export function describeSkillInstall(results: readonly SkillInstallResult[]): string {
  const basenames = (statuses: SkillInstallStatus[]): string[] => [
    ...new Set(
      results.filter((r) => statuses.includes(r.status)).map((r) => path.basename(r.path)),
    ),
  ];
  const detail = (items: readonly SkillInstallResult[]): string =>
    items.map((r) => `${path.basename(r.path)} (${r.reason})`).join('; ');
  const written = basenames(['created', 'replaced']);
  const parts: string[] = [];
  if (written.length) parts.push(`updated its CLI-agent skills (${written.join(' and ')})`);
  else if (basenames(['unchanged']).length)
    parts.push('its CLI-agent skills are already up to date');
  const skipped = results.filter((r) => r.status === 'skipped');
  if (skipped.length) parts.push(`left ${detail(skipped)}`);
  const failed = results.filter((r) => r.status === 'error');
  if (failed.length) parts.push(`could not write ${detail(failed)}`);
  if (!parts.length) return '';
  return `${parts.join('; ')}. Both folders are in your home folder: ~/.claude/skills and ~/.agents/skills.`;
}
