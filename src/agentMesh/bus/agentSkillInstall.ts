/** Installs CLI-agent skills in their profile folders; only `.forge-managed` copies may be overwritten or removed, and each is registered for uninstall cleanup. */
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { z } from 'zod';
import { errorMessage } from '../../util/describeError';
import { parseJson } from '../../util/jsonInput';
import { errorCode } from '../../util/errorCode';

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
 *  0.166 and Copilot CLI; Antigravity's `agy` CLI and IDE also discover this
 *  folder, so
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
type SkillInstallStatus = 'created' | 'replaced' | 'unchanged' | 'skipped' | 'error';

export interface SkillInstallResult {
  path: string;
  status: SkillInstallStatus;
  reason?: string;
}

/** A skill Forge has to ship: the folder it lives in, and the name it must keep.
 *  `sharedReferencesDir` is set only for a skill discovered under
 *  `resources/agent-skills/<name>/`: the `resources/skills/<name>/references/`
 *  folder whose top-level `*.md` bodies are hoisted into the installed root, so
 *  one copy of a shared body in git reaches both kinds of agent. A
 *  `CLI_AGENT_SKILLS` entry never carries one — it is copied from
 *  `resources/skills/<name>/` as it is, `references/` folder and all, which is
 *  the same folder `load_skill` reads for a Forge chat. */
interface SkillSource {
  name: string;
  folder: string;
  sharedReferencesDir?: string;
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

/** Top-level `*.md` in `folder`, sorted; direct children only, and a missing or
 *  unreadable folder is no files rather than an error (a skill may ship no
 *  shared body). Nested files stay where they are: they belong to the layout of
 *  the skill that ships them, not to the folder being merged in. */
function topLevelMarkdown(folder: string): string[] {
  try {
    return fs
      .readdirSync(folder, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.md'))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

/** One file to write into the installed folder: where it lands (a `/`-separated
 *  path relative to the target) and the file its bytes come from — for a hoisted
 *  shared body, a different folder from the skill's own. */
interface InstallEntry {
  rel: string;
  sourcePath: string;
}

/** Why two entries cannot both land: the same relative path twice, or one entry
 *  a file whose name another entry uses as a folder (`PIPELINE.md` beside
 *  `PIPELINE.md/foo.md`). One of the two writes then throws, and which one wins
 *  depends on the order, so the install is refused outright instead of racing.
 *  Returns `''` when every entry has a place of its own. */
function findCollision(entries: readonly InstallEntry[]): string {
  const names = new Set<string>();
  for (const { rel } of entries) {
    if (names.has(rel)) return `two sources both write ${rel}`;
    names.add(rel);
  }
  for (const { rel } of entries) {
    const parts = rel.split('/');
    for (let depth = 1; depth < parts.length; depth += 1) {
      const folder = parts.slice(0, depth).join('/');
      if (names.has(folder)) return `${folder} would be both a file and a folder`;
    }
  }
  return '';
}

/** Every file to install for one source, sorted by relative path: the skill's
 *  own tree, plus the top-level `*.md` of its `sharedReferencesDir` hoisted to
 *  the installed root. Hoisting is what lets one copy of a shared body serve a
 *  Forge chat (`load_skill` reads `references/`) and a CLI agent (whose skill
 *  folder has to hold the body its own `SKILL.md` points at). Only the merge can
 *  put two entries in the same place, so the collision check lives here, before
 *  anything is read, hashed or written. */
function installEntries(source: SkillSource): InstallEntry[] {
  const entries: InstallEntry[] = relativeFiles(source.folder).map((rel) => ({
    rel,
    sourcePath: path.join(source.folder, ...rel.split('/')),
  }));
  const shared = source.sharedReferencesDir;
  if (shared) {
    for (const name of topLevelMarkdown(shared)) {
      entries.push({ rel: name, sourcePath: path.join(shared, name) });
    }
    const collision = findCollision(entries);
    if (collision) {
      throw new Error(
        `refusing to install ${source.name}: ${collision} — ` +
          `${showPath(source.folder)} and ${showPath(shared)} cannot both write there`,
      );
    }
  }
  return entries.sort((left, right) => (left.rel < right.rel ? -1 : left.rel > right.rel ? 1 : 0));
}

/** One file's bytes as they will be written: token-filled when it is Markdown. */
function filledFile(filePath: string, busDir: string): Buffer {
  const bytes = fs.readFileSync(filePath);
  if (!filePath.toLowerCase().endsWith('.md')) return bytes;
  return Buffer.from(bytes.toString('utf8').replaceAll(BUS_DIR_TOKEN, showPath(busDir)), 'utf8');
}

/**
 * sha256 over the sorted relative paths and the bytes of the source after the
 * token fill. The fill is inside the hash on purpose: two installs whose bus
 * folders differ are genuinely different files, and a refresh has to see that.
 */
function sourceHash(entries: readonly InstallEntry[], busDir: string): string {
  const hash = createHash('sha256');
  for (const entry of entries) {
    hash.update(entry.rel);
    hash.update('\u0000');
    hash.update(filledFile(entry.sourcePath, busDir));
    hash.update('\u0000');
  }
  return hash.digest('hex');
}

/** The one field of a package manifest this module reads. */
const PackageVersionSchema = z.object({ version: z.string().optional() }).passthrough();

/** The version the marker records. Read from the extension's own `package.json`
 *  rather than passed in, so the value cannot disagree with the build that
 *  copied the folder; an extension folder without a readable manifest says so
 *  in the marker instead of failing the install. Nothing is logged: this module
 *  ships in the `vscode:uninstall` bundle, which has no `vscode` module and so
 *  no logger. */
function forgeVersionOf(extensionRoot: string): string {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(extensionRoot, 'package.json'), 'utf8');
  } catch {
    // No manifest to read: the marker records 'unknown' rather than failing.
    return 'unknown';
  }
  const json = parseJson(raw);
  if (!json.ok) return 'unknown';
  const parsed = PackageVersionSchema.safeParse(json.value);
  return parsed.success ? (parsed.data.version ?? 'unknown') : 'unknown';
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
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR')
      return { owned: false, reason: `not Forge's: no ${SKILL_MARKER_FILE} marker` };
    return { owned: false, reason: `not Forge's: ${SKILL_MARKER_FILE} could not be read` };
  }
  const json = parseJson(raw);
  if (!json.ok) {
    // A marker that is not JSON says Forge wrote the folder but its record is
    // lost: same answer as a missing record, and the reason says so.
    return { owned: false, reason: `not Forge's: ${SKILL_MARKER_FILE} is not readable` };
  }
  const parsed = MarkerSchema.safeParse(json.value);
  if (parsed.success) return { owned: true, hash: parsed.data.source_hash };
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

/** Write every entry into `targetFolder`, filling every Markdown token. */
function copyFolder(entries: readonly InstallEntry[], targetFolder: string, busDir: string): void {
  for (const entry of entries) {
    const dest = path.join(targetFolder, ...entry.rel.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, filledFile(entry.sourcePath, busDir));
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
 * The entry list and its hash are both settled before anything is touched, so a
 * refused install (a collision) leaves an existing target byte for byte.
 */
function installOne(
  source: SkillSource,
  target: string,
  busDir: string,
  forgeVersion: string,
): SkillInstallResult {
  try {
    const entries = installEntries(source);
    const hash = sourceHash(entries, busDir);
    let exists = true;
    try {
      fs.lstatSync(target);
    } catch (error) {
      const code = errorCode(error);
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
      copyFolder(entries, temporary, busDir);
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
    return { path: target, status: 'error', reason: errorMessage(error) };
  }
}

/** The skills to ship: every folder under `resources/agent-skills/` (CLI-only
 *  text, with unfilled tokens) plus each `CLI_AGENT_SKILLS` name under
 *  `resources/skills/` (shared with Forge's own model). A name in both places
 *  installs once, from `agent-skills/`. An `agent-skills/` source also carries
 *  the `resources/skills/<name>/references/` folder, whose top-level `*.md`
 *  bodies `installEntries` hoists into the installed root: the shared bodies
 *  (`PIPELINE.md`, `LOCAL_AGENTS.md`, `BOARD_PROTOCOL.md`) live once in git,
 *  under the root a Forge chat reads, and reach a CLI agent only as an install
 *  step. */
function skillSources(extensionRoot: string): SkillSource[] {
  const agentRoot = path.join(extensionRoot, 'resources', 'agent-skills');
  const skillsRoot = path.join(extensionRoot, 'resources', 'skills');
  const found: SkillSource[] = [];
  const seen = new Set<string>();
  for (const name of folderNames(agentRoot)) {
    const folder = path.join(agentRoot, name);
    if (!isDirectory(folder) || seen.has(name)) continue;
    seen.add(name);
    found.push({
      name,
      folder,
      sharedReferencesDir: path.join(skillsRoot, name, 'references'),
    });
  }
  for (const name of CLI_AGENT_SKILLS) {
    if (seen.has(name)) continue;
    const folder = path.join(skillsRoot, name);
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
        reason: `could not create ${parent}: ${errorMessage(error)}`,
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
