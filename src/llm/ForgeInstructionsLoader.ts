import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  FORGE_MD,
  MAX_INSTRUCTION_BYTES,
  collectChainDirectories,
  renderInstructionChain,
  type ChainFile,
} from './forgeInstructionsChain';
import starterContent from '../../resources/instructions/FORGE.starter.md';
import { describeError, withDescribedCause } from '../util/describeError';
import { getLogger } from '../util/logger';
import { errorCode } from '../util/errorCode';

const log = getLogger();

const RELOAD_DEBOUNCE_MS = 150;
// The starter carries the general rules that measurably saved rounds and
// failed calls in audited local-agent sessions. Rules already in the built-in
// system prompt (execute.njk) stay out: every line here is paid on every turn.
const STARTER_CONTENT = starterContent;

export type ForgeInstructionsBootstrapResult =
  | { status: 'created'; path: string }
  | { status: 'exists'; path: string }
  | { status: 'error'; path: string; error: Error };

function preferredProjectInstructionsPath(repositoryRoot: string): string {
  return path.join(repositoryRoot, FORGE_MD);
}

/**
 * Creates the starter only when a workspace has no project
 * instructions. It never replaces user-authored content.
 */
export function ensureForgeInstructionsFile(
  repositoryRoot: string,
): ForgeInstructionsBootstrapResult {
  const filePath = preferredProjectInstructionsPath(repositoryRoot);
  try {
    if (fs.existsSync(filePath)) return { status: 'exists', path: filePath };
    fs.writeFileSync(filePath, STARTER_CONTENT, { encoding: 'utf8', flag: 'wx' });
    return { status: 'created', path: filePath };
  } catch (error) {
    // Another VS Code window can create the file between existsSync and write.
    if (errorCode(error) === 'EEXIST') {
      return { status: 'exists', path: filePath };
    }
    return { status: 'error', path: filePath, error: withDescribedCause(error) };
  }
}

export class ForgeInstructionsLoader implements vscode.Disposable {
  /**
   * Full file contents, keyed by absolute path.
   *
   * Deliberately never holds a truncated version: the same file can appear in
   * chains with different remaining allocations, so a copy cut to fit one chain
   * would silently shorten every other chain that reuses it. Truncation is
   * applied at render time, against that chain's budget.
   */
  private readonly contentByPath = new Map<string, LoadedInstructionFile>();
  /** Rendered chains, keyed by chain root and target directory together. */
  private readonly chainByKey = new Map<string, string | undefined>();
  private watcher: vscode.Disposable | undefined;
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly budgetWarnings = new Set<string>();

  constructor(private readonly workspaceRoot: string) {
    this.watch();
  }

  get instructions(): string | undefined {
    return this.instructionsFor();
  }
  get root(): string {
    return this.workspaceRoot;
  }

  /**
   * Instructions for `target`, assembled from the repository root down to the
   * directory containing it.
   *
   * Each level contributes its `FORGE.md`, and levels without one are simply
   * skipped (`AGENTS.md` is never read). A target outside
   * the workspace, or none at all, yields the workspace root's own file — the
   * behaviour this method has always had.
   */
  instructionsFor(target?: string): string | undefined {
    const chainRoot = resolveInstructionScopeRoot(this.workspaceRoot, target);
    const targetDirectory = resolveTargetDirectory(this.workspaceRoot, target);
    const key = `${chainRoot}\u0000${targetDirectory ?? ''}`;
    if (this.chainByKey.has(key)) return this.chainByKey.get(key);

    const files: ChainFile[] = [];
    for (const directory of collectChainDirectories(chainRoot, targetDirectory)) {
      const file = this.loadNearestInstructionFile(directory, chainRoot);
      if (file) files.push(file);
    }

    const rendered = renderInstructionChain(files, MAX_INSTRUCTION_BYTES);
    const text = rendered?.text;
    this.chainByKey.set(key, text);
    if (rendered) {
      this.reportBudget(
        rendered.truncated,
        rendered.omitted,
        rendered.unreadable,
        Buffer.byteLength(rendered.text, 'utf8'),
        files.at(-1)?.displayPath,
      );
    }
    return text;
  }

  /** The FORGE.md governing `directory`, if it has one. */
  private loadNearestInstructionFile(directory: string, chainRoot: string): ChainFile | undefined {
    const filePath = path.join(directory, FORGE_MD);
    const loaded = this.readInstructionFile(filePath);
    if (loaded.state === 'absent') return undefined;
    return {
      path: filePath,
      displayPath: displayPathFor(this.workspaceRoot, filePath),
      scope: path.relative(chainRoot, directory).split(path.sep).join('/'),
      ...(loaded.state === 'loaded'
        ? { content: loaded.content ?? '' }
        : { readError: loaded.error ?? 'unknown error' }),
    };
  }

  private readInstructionFile(filePath: string): LoadedInstructionFile {
    const cached = this.contentByPath.get(filePath);
    if (cached) return cached;
    const loaded = readInstructionFileFromDisk(filePath, this.workspaceRoot);
    this.contentByPath.set(filePath, loaded);
    return loaded;
  }

  /**
   * Surface budget pressure once per file until its content changes.
   *
   * Silence here would be the worst outcome: instructions the user wrote would
   * simply not reach the model, and nothing in the chat would say so.
   */
  private reportBudget(
    truncated: string[],
    omitted: string[],
    unreadable: string[],
    renderedBytes: number,
    displayPath: string | undefined,
  ): void {
    const notify = (paths: string[], message: (p: string) => string): void => {
      for (const displayPath of paths) {
        if (this.budgetWarnings.has(displayPath)) continue;
        this.budgetWarnings.add(displayPath);
        void vscode.window.showWarningMessage(message(displayPath));
      }
    };
    notify(
      truncated,
      (p) =>
        `Forge: ${p} was truncated to fit the ${MAX_INSTRUCTION_BYTES}-byte project-instruction budget.`,
    );
    notify(
      omitted,
      (p) => `Forge: ${p} was omitted; the project-instruction budget was already exhausted.`,
    );
    notify(unreadable, (p) => `Forge: ${p} exists but could not be read.`);
    if (
      displayPath &&
      renderedBytes >= MAX_INSTRUCTION_BYTES * 0.9 &&
      !this.budgetWarnings.has(displayPath)
    ) {
      this.budgetWarnings.add(displayPath);
      void vscode.window.showWarningMessage(
        `Forge: ${displayPath} brings rendered project instructions to ${renderedBytes.toLocaleString('en-US')} of ${MAX_INSTRUCTION_BYTES.toLocaleString('en-US')} bytes.`,
      );
    }
  }

  private watch(): void {
    try {
      const pattern = new vscode.RelativePattern(this.workspaceRoot, `**/${FORGE_MD}`);
      const watcher = vscode.workspace.createFileSystemWatcher(pattern);
      const scheduleLoad = (): void => {
        if (this.debounceTimer !== undefined) clearTimeout(this.debounceTimer);
        this.debounceTimer = setTimeout(() => {
          this.debounceTimer = undefined;
          // Both caches, plus the warning suppression: a changed .git
          // boundary or a new nested FORGE.md changes which chain a target
          // resolves to, not only the content of one file.
          this.contentByPath.clear();
          this.chainByKey.clear();
          this.budgetWarnings.clear();
        }, RELOAD_DEBOUNCE_MS);
      };

      watcher.onDidChange(scheduleLoad);
      watcher.onDidCreate(scheduleLoad);
      watcher.onDidDelete(scheduleLoad);
      this.watcher = watcher;
    } catch (err) {
      // A degraded but correct fallback: with no watcher an edited FORGE.md
      // stops reloading, and the instructions in use stay whatever they were at
      // activation — said in the log, so a stale FORGE.md has a named cause.
      log.warn(`[ForgeInstructionsLoader] FORGE.md watcher failed: ${describeError(err)}`);
    }
  }

  dispose(): void {
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    this.watcher?.dispose();
  }
}

export interface ForgeInstructionsSource {
  readonly root: string;
  instructionsFor(target?: string): string | undefined;
}

/** Load the per-chat instruction chain from disk without a window watcher/cache. */
export function loadForgeInstructionsForRoot(root: string): ForgeInstructionsSource {
  const workspaceRoot = path.resolve(root);
  return {
    root: workspaceRoot,
    instructionsFor(target?: string): string | undefined {
      const chainRoot = resolveInstructionScopeRoot(workspaceRoot, target);
      const targetDirectory = resolveTargetDirectory(workspaceRoot, target);
      const files: ChainFile[] = [];
      for (const directory of collectChainDirectories(chainRoot, targetDirectory)) {
        const filePath = path.join(directory, FORGE_MD);
        const loaded = readInstructionFileFromDisk(filePath, workspaceRoot);
        if (loaded.state === 'absent') continue;
        files.push({
          path: filePath,
          displayPath: displayPathFor(workspaceRoot, filePath),
          scope: path.relative(chainRoot, directory).split(path.sep).join('/'),
          ...(loaded.state === 'loaded'
            ? { content: loaded.content ?? '' }
            : { readError: loaded.error ?? 'unknown error' }),
        });
      }
      return renderInstructionChain(files, MAX_INSTRUCTION_BYTES)?.text;
    },
  };
}

/** Nearest repository root for a target, bounded by the workspace root. */
export function resolveInstructionScopeRoot(workspaceRoot: string, target?: string): string {
  const boundary = path.resolve(workspaceRoot);
  if (!target) return boundary;
  const resolvedTarget = path.isAbsolute(target)
    ? path.resolve(target)
    : path.resolve(boundary, target);
  let current =
    fs.existsSync(resolvedTarget) && fs.statSync(resolvedTarget).isDirectory()
      ? resolvedTarget
      : path.dirname(resolvedTarget);
  if (!containsPath(boundary, current)) return boundary;
  for (;;) {
    if (fs.existsSync(path.join(current, '.git'))) return current;
    if (samePath(current, boundary)) return boundary;
    const parent = path.dirname(current);
    if (parent === current || !containsPath(boundary, parent)) return boundary;
    current = parent;
  }
}

function containsPath(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
  );
}

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32'
    ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
    : path.resolve(a) === path.resolve(b);
}

/** The part of VS Code's untyped `vscode.git` extension API this module reads. */
interface GitExtensionApi {
  getAPI(version: 1): { repositories?: Array<{ rootUri?: vscode.Uri }> } | undefined;
}

/** Git repositories currently discovered inside the workspace. */
export async function discoverWorkspaceRepositoryRoots(workspaceRoot: string): Promise<string[]> {
  const roots = new Set<string>();
  if (fs.existsSync(path.join(workspaceRoot, '.git'))) roots.add(path.resolve(workspaceRoot));
  try {
    const extension = vscode.extensions.getExtension<GitExtensionApi>('vscode.git');
    const exports = extension
      ? extension.isActive
        ? extension.exports
        : await extension.activate()
      : undefined;
    const repositories = exports?.getAPI(1)?.repositories;
    for (const repository of repositories ?? []) {
      const root = repository.rootUri?.fsPath;
      if (root && containsPath(workspaceRoot, root)) roots.add(path.resolve(root));
    }
  } catch {
    // Cannot matter: Git discovery is best-effort, and the answer without it —
    // this workspace alone — is the one a non-repository workspace gets anyway.
  }
  return roots.size ? [...roots] : [path.resolve(workspaceRoot)];
}

export function createForgeInstructionsLoader(): ForgeInstructionsLoader | undefined {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!root) return undefined;
  return new ForgeInstructionsLoader(root);
}

interface LoadedInstructionFile {
  state: 'loaded' | 'absent' | 'error';
  content?: string;
  error?: string;
}

/**
 * Read one instruction file, telling absence apart from failure.
 *
 * A missing file is the ordinary case and says nothing. A file that exists but
 * cannot be read is a fact the user needs, because the rules they wrote are
 * silently not reaching the model.
 */
function readInstructionFileFromDisk(
  filePath: string,
  workspaceRoot: string,
): LoadedInstructionFile {
  try {
    const stats = fs.statSync(filePath);
    if (!stats.isFile()) return { state: 'absent' };
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return { state: 'absent' };
    return { state: 'error', error: code ?? String(error) };
  }

  // A symlink inside the workspace must not be a way to read instructions from
  // outside it. Resolve first, then check containment on the resolved path.
  try {
    const real = fs.realpathSync(filePath);
    if (!containsPath(fs.realpathSync(workspaceRoot), real)) {
      return { state: 'error', error: 'resolves outside the workspace' };
    }
  } catch {
    // Cannot matter here: a path that cannot be resolved has no containment to
    // check, and the read below turns it into the same absent or error state.
  }

  try {
    return { state: 'loaded', content: fs.readFileSync(filePath, 'utf8') };
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT') return { state: 'absent' };
    return { state: 'error', error: code ?? String(error) };
  }
}

/** Directory a target names, or undefined when there is no usable target. */
function resolveTargetDirectory(workspaceRoot: string, target?: string): string | undefined {
  if (!target) return undefined;
  const boundary = path.resolve(workspaceRoot);
  const resolved = path.isAbsolute(target) ? path.resolve(target) : path.resolve(boundary, target);
  let directory: string;
  try {
    directory = fs.statSync(resolved).isDirectory() ? resolved : path.dirname(resolved);
  } catch {
    // A file that does not exist yet still names the directory it belongs to.
    directory = path.dirname(resolved);
  }
  return containsPath(boundary, directory) ? directory : undefined;
}

function displayPathFor(workspaceRoot: string, filePath: string): string {
  const relative = path.relative(workspaceRoot, filePath);
  return relative && !relative.startsWith('..') ? relative.split(path.sep).join('/') : filePath;
}
