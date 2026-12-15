/** Loads the shipped tips and the project tips into one block. Each source has
 * its own byte budget so a long project table cannot displace shipped guidance.
 * The shipped table is read-only; project rows remain the owner-editable source.
 */

import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';

import { clampUtf8 } from './forgeInstructionsChain';
import { PROJECT_TIPS_ALLOWANCE, SHIPPED_TIPS_ALLOWANCE } from './codingTipsBudget';
import { withoutReviewedMark } from './tipsReviewed';
import { parseJsonValue } from '../util/jsonInput';
import { getLogger } from '../util/logger';
import { describeError } from '../util/describeError';
import { errorCode } from '../util/errorCode';

const log = getLogger();

/** The one field of a workspace `package.json` this reads: its name, when it has
 *  one. A workspace whose name is missing or not a string is simply not Forge's
 *  source, which is the same answer a missing `package.json` gives. */
const WorkspaceNameSchema = z.object({ name: z.string().optional() });

// The budget lives in a leaf module so the pin schema can import it without
// reaching this file's instruction-chain dependency. Re-exported: the allowances
// are this module's documented surface, and its tests import them from here.
export { PROJECT_TIPS_ALLOWANCE, SHIPPED_TIPS_ALLOWANCE } from './codingTipsBudget';
export const PROJECT_TIPS_RELATIVE_PATH = 'docs/CODING_TIPS.md';

/**
 * The tag `config/templates/builtin/execute.njk` wraps this block in. Named here
 * because it is an interface between two files: the template renders it and
 * `test/unit/CodingTipsInjection.test.ts` asserts the template still does, so a
 * rename has to be done in both places or a test says so.
 */
export const CODING_TIPS_TAG = 'coding_tips';

const TRUNCATION_NOTICE = '\n[… truncated to fit the tips allowance for this file';
const ON_DEMAND_SECTIONS = new Set(['FORENSICS', 'PATHS']);
const SECTION_HEADING = /^## ([A-Z][A-Z_]*)\s*$/;

interface CodingTipsSource {
  kind: 'shipped' | 'project';
  /** Path shown to the model: the install-relative name, not a machine path. */
  displayPath: string;
  text: string;
  truncated: boolean;
  /** True when at least one on-demand section (FORENSICS/PATHS) was stripped. */
  strippedOnDemand?: boolean;
}

export interface CodingTipsBlock {
  text: string;
  sources: CodingTipsSource[];
  /** True when the project table is the shipped table, so only one was injected. */
  duplicateSkipped: boolean;
}

/** Where the shipped table lives, for both a packaged build and this repo's tests. */
function shippedTipsCandidates(startDir = __dirname): string[] {
  return [
    // Packaged: dist/extension.js -> <extension>/resources/tips/.
    path.resolve(startDir, '..', 'resources', 'tips', 'CODING_TIPS.md'),
    // This repository under vitest: src/llm -> repo root.
    path.resolve(startDir, '..', '..', 'resources', 'tips', 'CODING_TIPS.md'),
  ];
}

export function resolveShippedTipsPath(startDir?: string): string | undefined {
  return shippedTipsCandidates(startDir).find((candidate) => fs.existsSync(candidate));
}

/**
 * The workspace's own shipped table, when the workspace IS Forge's source
 * (root package.json name "forge-llm"); undefined for every other workspace,
 * so a user repo that happens to have this path never replaces the vendor list.
 *
 * This is the live-read half of the split: an agent editing the shipped table in
 * this repository sees its own edit on the next turn instead of the installed
 * copy, which is the only version it can change.
 */
export function workspaceShippedTipsPath(workspaceRoot: string | undefined): string | undefined {
  if (!workspaceRoot) return undefined;
  const candidate = path.join(workspaceRoot, 'resources', 'tips', 'CODING_TIPS.md');
  if (!fs.existsSync(candidate)) return undefined;
  let name: string | undefined;
  const manifest = path.join(workspaceRoot, 'package.json');
  try {
    const checked = WorkspaceNameSchema.safeParse(
      parseJsonValue(fs.readFileSync(manifest, 'utf8')),
    );
    if (!checked.success) {
      log.warn(
        `[codingTips] workspace manifest ${manifest} did not parse: ${describeError(checked.error)}`,
      );
      return undefined;
    }
    name = checked.data.name;
  } catch (error) {
    // A missing package.json classifies this workspace as "not Forge's source",
    // so the installed table stands: not an error swallowed. Anything else is
    // worth one line, because the same fallback hides it.
    if (errorCode(error) !== 'ENOENT') {
      log.warn(
        `[codingTips] could not read workspace manifest ${manifest}: ${describeError(error)}`,
      );
    }
    return undefined;
  }
  return name === 'forge-llm' ? candidate : undefined;
}

interface CacheEntry {
  signature: string;
  block: CodingTipsBlock | undefined;
}

const cache = new Map<string, CacheEntry>();

function signatureOf(entries: { path: string; label: string }[]): string {
  return entries
    .map((entry) => {
      try {
        const stat = fs.statSync(entry.path);
        return `${entry.path}:${stat.size}:${stat.mtimeMs}`;
      } catch {
        return `${entry.path}:absent`;
      }
    })
    .join('|');
}

/** The comparison that matters for "the same table twice": the table, not the prose above it. */
function tableOf(text: string): string {
  const at = text.indexOf('\n## ');
  return (at === -1 ? text : text.slice(at)).trim();
}

/**
 * Remove `## FORENSICS` and `## PATHS` sections (from heading to next `## `
 * heading or EOF) so they are loaded on demand via `read_file` instead of
 * costing every turn's prompt budget.
 */
export function stripOnDemandSections(text: string): {
  text: string;
  removedSections: string[];
} {
  const lines = text.split(/\r?\n/);
  const kept: string[] = [];
  const removedSections: string[] = [];
  let skipping = false;
  for (const line of lines) {
    const match = SECTION_HEADING.exec(line);
    if (match) {
      const name = match[1];
      if (ON_DEMAND_SECTIONS.has(name)) {
        skipping = true;
        if (!removedSections.includes(name)) removedSections.push(name);
        continue;
      }
      skipping = false;
    }
    if (!skipping) kept.push(line);
  }
  return { text: kept.join('\n'), removedSections };
}

/** The notice is part of the budget: reserve its bytes before clamping the body. */
function readBounded(
  file: string,
  allowance: number,
  displayPath: string,
): { text: string; truncated: boolean; strippedOnDemand: boolean } | undefined {
  const withoutMark = withoutReviewedMark(fs.readFileSync(file, 'utf8'));
  const stripped = stripOnDemandSections(withoutMark);
  const raw = stripped.text.trim();
  const strippedOnDemand = stripped.removedSections.length > 0;
  if (!raw && !strippedOnDemand) return undefined;
  if (!raw) return { text: '', truncated: false, strippedOnDemand };
  const clamped = clampUtf8(raw, allowance);
  if (!clamped.truncated) return { text: clamped.text, truncated: false, strippedOnDemand };
  const notice = `${TRUNCATION_NOTICE}: ${displayPath}]`;
  const body = clampUtf8(raw, allowance - Buffer.byteLength(notice, 'utf8'));
  return { text: body.text + notice, truncated: true, strippedOnDemand };
}

function resolveProjectTipsSource(
  projectPath: string | undefined,
  shippedFile: string | undefined,
  hasShipped: boolean,
): { source?: CodingTipsSource; duplicateSkipped: boolean } {
  if (!projectPath || !fs.existsSync(projectPath)) {
    return { duplicateSkipped: false };
  }
  let isDuplicate = false;
  if (shippedFile) {
    try {
      isDuplicate =
        hasShipped &&
        tableOf(fs.readFileSync(projectPath, 'utf8')) ===
          tableOf(fs.readFileSync(shippedFile, 'utf8'));
    } catch {
      isDuplicate = false;
    }
  }
  if (isDuplicate) return { duplicateSkipped: true };
  const project = readBounded(projectPath, PROJECT_TIPS_ALLOWANCE, PROJECT_TIPS_RELATIVE_PATH);
  return {
    ...(project
      ? { source: { kind: 'project', displayPath: PROJECT_TIPS_RELATIVE_PATH, ...project } }
      : {}),
    duplicateSkipped: false,
  };
}

function formatCodingTipsBlock(
  sources: CodingTipsSource[],
  duplicateSkipped: boolean,
  fromWorkspace: boolean,
  shippedReadablePath: string | undefined,
): CodingTipsBlock | undefined {
  const visibleSources = sources.filter((source) => source.text.length > 0);
  const removedPaths = sources
    .filter((source) => source.strippedOnDemand)
    .map((source) =>
      source.kind === 'shipped'
        ? (shippedReadablePath ?? source.displayPath)
        : PROJECT_TIPS_RELATIVE_PATH,
    );
  if (!visibleSources.length && !removedPaths.length) return undefined;
  const parts = visibleSources.map((source) => {
    const heading =
      source.kind === 'shipped'
        ? fromWorkspace
          ? `Shipped table (this repository's resources/tips/CODING_TIPS.md):`
          : `Shipped table (read-only, from the Forge install):`
        : `Project table (${PROJECT_TIPS_RELATIVE_PATH}, this repository's own):`;
    return `${heading}\n${source.text}`;
  });
  if (duplicateSkipped) {
    parts.push(
      `(${PROJECT_TIPS_RELATIVE_PATH} holds the shipped table unchanged, so it was injected once.)`,
    );
  }
  if (removedPaths.length > 0) {
    parts.push(
      `On a forensic or path task, read ## FORENSICS and ## PATHS in ${removedPaths.join(' and ')} with read_file.`,
    );
  }
  return { text: parts.join('\n\n'), sources: visibleSources, duplicateSkipped };
}

/**
 * Render the tips block, or undefined when there is no table to show.
 *
 * Memoised on (path, size, mtime) of both files: the block sits at the prompt
 * head, and a re-read that returned different bytes between rounds of one
 * conversation would cost a cold prefill for no reason.
 */
export function loadCodingTips(
  workspaceRoot?: string,
  shippedPath = workspaceShippedTipsPath(workspaceRoot) ?? resolveShippedTipsPath(),
): CodingTipsBlock | undefined {
  const projectPath = workspaceRoot
    ? path.join(workspaceRoot, PROJECT_TIPS_RELATIVE_PATH)
    : undefined;
  const watched = [
    ...(shippedPath ? [{ path: shippedPath, label: 'shipped' }] : []),
    ...(projectPath ? [{ path: projectPath, label: 'project' }] : []),
  ];
  if (!watched.length) return undefined;
  // A caller-named shipped file that does not exist is "no shipped table", not an
  // error: the project table alone still reaches the model.
  const shippedFile = shippedPath && fs.existsSync(shippedPath) ? shippedPath : undefined;

  // Which shipped file this is decides only the heading the model sees; a caller
  // that names the workspace file itself gets the same heading, correctly.
  const fromWorkspace = !!shippedFile && shippedFile === workspaceShippedTipsPath(workspaceRoot);

  const key = `${shippedPath ?? '-'}|${projectPath ?? '-'}`;
  const signature = signatureOf(watched);
  const seen = cache.get(key);
  if (seen && seen.signature === signature) return seen.block;

  const sources: CodingTipsSource[] = [];
  const shipped = shippedFile
    ? readBounded(shippedFile, SHIPPED_TIPS_ALLOWANCE, 'resources/tips/CODING_TIPS.md')
    : undefined;
  if (shipped) {
    sources.push({ kind: 'shipped', displayPath: 'resources/tips/CODING_TIPS.md', ...shipped });
  }
  const projectResult = resolveProjectTipsSource(projectPath, shippedFile, Boolean(shipped));
  if (projectResult.source) sources.push(projectResult.source);

  const shippedReadablePath = shippedFile
    ? fromWorkspace
      ? 'resources/tips/CODING_TIPS.md'
      : shippedFile
    : undefined;
  const block = formatCodingTipsBlock(
    sources,
    projectResult.duplicateSkipped,
    fromWorkspace,
    shippedReadablePath,
  );

  cache.set(key, { signature, block });
  return block;
}

/** Test hook: a fresh cache, so a temp-directory test cannot inherit a real one. */
export function clearCodingTipsCache(): void {
  cache.clear();
}
