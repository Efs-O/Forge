#!/usr/bin/env node
/**
 * AST-based static runtime circular-dependency checker and import direction
 * checker for `src/`.
 *
 * Parses every `.ts` / `.tsx` file under `src/` with TypeScript's compiler API,
 * collects relative runtime imports and re-exports (ignoring `import type`,
 * `export type`, and all-type named imports/re-exports), and runs Tarjan's SCC
 * algorithm. Exits 1 if any strongly connected component has size > 1.
 *
 * The same parse also collects relative dynamic `import('./x')` calls and
 * relative `require('./x')` calls, and `FORBIDDEN_EDGES` states which layers
 * may not import which. The two checks deliberately read different edge lists:
 * - Cycles run on **static** imports only. A dynamic `import()` is often
 *   exactly how code breaks a load-time cycle on purpose, so counting it would
 *   report cycles that are not real.
 * - Direction rules run on **static, dynamic and `require()`** edges. A layer
 *   that may not import another may not load it lazily either, and `require()`
 *   is only a lazy load under another name.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_SRC_DIR = join(REPO_ROOT, 'src');

/** Normalize path separators to POSIX `/` for deterministic output across OSes. */
function toPosix(filePath) {
  return filePath.replace(/\\/g, '/');
}

/** Is this a relative module specifier (`./x` or `../x`)? */
function isRelativeSpecifier(spec) {
  return spec.startsWith('./') || spec.startsWith('../');
}

/**
 * Extract relative runtime module specifiers from a TypeScript source string
 * using the TypeScript AST, as two lists kept apart on purpose:
 *
 * - `static`: `import ... from './x'` and `export ... from './x'` statements.
 * - `dynamic`: relative string-literal `import('./x')` **calls** and
 *   `require('./x')` **calls**, anywhere in the file, including inside a
 *   function body. `src/tools/browser/seededBrowser.ts:83` uses `require()` for
 *   a lazy load in a graph that must not pull `vscode` in, so that edge is real
 *   and the checker must see it.
 *
 * Ignores, in the static list:
 * - `import type ...`
 * - `import { type A, type B } from './x'` (all-type named imports without default)
 * - `export type ... from './x'`
 * - `export { type A, type B } from './x'` (all-type named re-exports)
 *
 * A dynamic import of a *type* (`x: import('./y').T`) parses as an
 * `ImportTypeNode`, not a call expression, so it lands in neither list: it
 * creates no runtime edge, in either direction.
 *
 * @param {string} sourceText
 * @param {string} [fileName='module.ts']
 * @returns {{ static: string[], dynamic: string[] }}
 */
function extractRelativeImportSpecifiers(sourceText, fileName = 'module.ts') {
  const sourceFile = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
  const staticSpecifiers = [];
  const dynamicSpecifiers = [];

  for (const stmt of sourceFile.statements) {
    if (ts.isImportDeclaration(stmt)) {
      if (!stmt.moduleSpecifier || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
      const spec = stmt.moduleSpecifier.text;
      if (!isRelativeSpecifier(spec)) continue;

      const clause = stmt.importClause;
      if (clause) {
        if (clause.isTypeOnly) continue;
        if (
          !clause.name &&
          clause.namedBindings &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.length > 0 &&
          clause.namedBindings.elements.every((el) => el.isTypeOnly)
        ) {
          continue;
        }
      }
      staticSpecifiers.push(spec);
    } else if (ts.isExportDeclaration(stmt)) {
      if (!stmt.moduleSpecifier || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
      const spec = stmt.moduleSpecifier.text;
      if (!isRelativeSpecifier(spec)) continue;

      if (stmt.isTypeOnly) continue;
      if (
        stmt.exportClause &&
        ts.isNamedExports(stmt.exportClause) &&
        stmt.exportClause.elements.length > 0 &&
        stmt.exportClause.elements.every((el) => el.isTypeOnly)
      ) {
        continue;
      }
      staticSpecifiers.push(spec);
    }
  }

  /** @param {ts.Node} node */
  const visitDynamic = (node) => {
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      if (isRelativeSpecifier(node.arguments[0].text)) dynamicSpecifiers.push(node.arguments[0].text);
      // Nothing below an `import()` call's own argument holds imports.
      return;
    }
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'require' &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0]) &&
      isRelativeSpecifier(node.arguments[0].text)
    ) {
      dynamicSpecifiers.push(node.arguments[0].text);
      return;
    }
    ts.forEachChild(node, visitDynamic);
  };
  visitDynamic(sourceFile);

  return { static: staticSpecifiers, dynamic: dynamicSpecifiers };
}

/**
 * The static runtime relative import specifiers of one source file. This is the
 * list the cycle check runs on, and the return value `extractRuntimeRelativeImports`
 * has always had.
 *
 * @param {string} sourceText
 * @param {string} [fileName='module.ts']
 * @returns {string[]}
 */
export function extractRuntimeRelativeImports(sourceText, fileName = 'module.ts') {
  return extractRelativeImportSpecifiers(sourceText, fileName).static;
}

/**
 * The relative dynamic `import('./x')` and `require('./x')` **call** specifiers
 * of one source file, kept apart from the static list: they count for the
 * direction rules and never for the cycle check.
 *
 * @param {string} sourceText
 * @param {string} [fileName='module.ts']
 * @returns {string[]}
 */
export function extractDynamicRelativeImports(sourceText, fileName = 'module.ts') {
  return extractRelativeImportSpecifiers(sourceText, fileName).dynamic;
}

/** Recursively collect `.ts` and `.tsx` files (excluding `.d.ts`) under `dir`. */
function collectSourceFiles(dir) {
  const results = [];
  if (!existsSync(dir)) return results;

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(full));
    } else if (
      entry.isFile() &&
      (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) &&
      !entry.name.endsWith('.d.ts')
    ) {
      results.push(full);
    }
  }
  return results;
}

/**
 * Resolve a relative specifier from `fromFile` to an existing `.ts`/`.tsx` file
 * inside `rootDir`. Returns `null` if it resolves outside `rootDir` or does not exist.
 */
function resolveRelativeImport(fromFile, specifier, rootDir) {
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [];

  if (specifier.endsWith('.ts') || specifier.endsWith('.tsx')) {
    candidates.push(base);
  } else if (specifier.endsWith('.js') || specifier.endsWith('.mjs')) {
    const stem = base.replace(/\.(?:m?js)$/, '');
    candidates.push(`${stem}.ts`, `${stem}.tsx`, base);
  } else {
    candidates.push(`${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx'));
  }

  const normalizedRoot = resolve(rootDir);
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    if (!statSync(candidate).isFile()) continue;
    const rel = relative(normalizedRoot, candidate);
    if (rel.startsWith('..') || rel === '') continue;
    return toPosix(rel);
  }
  return null;
}

/**
 * Build the two directed adjacency lists of relative runtime imports for all
 * `.ts`/`.tsx` files under `rootDir`, in one parse pass. Keys and targets are
 * POSIX paths relative to `rootDir`.
 *
 * - `static`: import/export statements — what the cycle check runs on.
 * - `dynamic`: string-literal `import()` calls — direction rules only.
 *
 * @param {string} rootDir
 * @returns {{ static: Map<string, string[]>, dynamic: Map<string, string[]> }}
 */
export function buildRuntimeImportGraphs(rootDir) {
  const normalizedRoot = resolve(rootDir);
  const files = collectSourceFiles(normalizedRoot).sort();
  /** @type {{ static: Map<string, string[]>, dynamic: Map<string, string[]> }} */
  const graphs = { static: new Map(), dynamic: new Map() };

  for (const file of files) {
    const relFrom = toPosix(relative(normalizedRoot, file));
    const sourceText = readFileSync(file, 'utf8');
    const { static: staticSpecs, dynamic: dynamicSpecs } = extractRelativeImportSpecifiers(
      sourceText,
      file,
    );
    const edgeLists = [
      [graphs.static, staticSpecs],
      [graphs.dynamic, dynamicSpecs],
    ];
    for (const [graph, specs] of edgeLists) {
      const targets = new Set();
      for (const spec of specs) {
        const resolved = resolveRelativeImport(file, spec, normalizedRoot);
        if (resolved && resolved !== relFrom) {
          targets.add(resolved);
        }
      }
      graph.set(relFrom, [...targets].sort());
    }
  }

  return graphs;
}

/**
 * The static adjacency list of relative runtime imports under `rootDir` — the
 * graph the cycle check runs on.
 *
 * @param {string} rootDir
 * @returns {Map<string, string[]>}
 */
export function buildRuntimeImportGraph(rootDir) {
  return buildRuntimeImportGraphs(rootDir).static;
}

/**
 * Import direction rules: `{ from, to, why }`, prefixes relative to `src/`. A
 * file whose path starts with `from` may not import a file whose path starts
 * with `to` — statically, dynamically, or through `require()`.
 *
 * A rule may carry `except: [{ to, why }]`. An edge whose target matches an
 * `except` entry is not a violation: it is a dependency the rule author has
 * read and allowed, each with its reason written down beside the rule. An entry
 * ending in `/` matches that folder prefix; any other entry names one file
 * exactly, so `sidebar/PromptRun.ts` never excuses `sidebar/PromptRunner.ts`.
 *
 * The first two rules below are phase 1a of docs/plans/MAINTAINABILITY_PLAN.md:
 * the host drives the tools and the remote controller, so neither may reach
 * back into `sidebar/` at runtime. Anything from `sidebar/` that both
 * directions need moves out — `src/chat/`, `src/approval/`, `src/util/`,
 * `src/tools/`. The third is phase 3's compaction fence: the group is a service
 * the host calls, and the four host files it may still reach are named here.
 * The fourth is phase 4's approval fence: measured by AST the approval group has
 * no runtime edge into the rest of `sidebar/` at all, so it needs no exception
 * beyond importing itself. The fifth is phase 5's conversation fence: measured
 * by AST the conversation store has thirteen runtime edges into the rest of
 * `sidebar/`, and all thirteen go through the eleven targets named below — the
 * two fenced folders and eight root files that own a decision the store needs.
 * The sixth is phase 6's turn fence: measured by AST the turn group has nineteen
 * runtime edges into the rest of `sidebar/`, and all nineteen go through the
 * eleven targets named below — the two fenced folders and eight root files that
 * own a decision a turn consumes. The group has no runtime edge into
 * `sidebar/conversation/` or `sidebar/approval/` at all: every import of the
 * conversation store and of the approval service is `import type`.
 * The seventh is phase 6b's dispatch fence: measured by AST the tool dispatch
 * group has six runtime edges into the rest of `sidebar/`, and all six go
 * through the two targets named below — the approval service it raises and
 * answers cards through, and the one record an answered `ask_user` leaves in
 * the session. The group is what `AgentLoop` runs; the rule fences only its
 * imports out of the folder, not the host's imports into it.
 *
 * @type {{ from: string, to: string, why: string, except?: { to: string, why: string }[] }[]}
 */
export const FORBIDDEN_EDGES = [
  { from: 'tools/', to: 'sidebar/', why: 'the host uses the tools, never the reverse' },
  {
    from: 'remote/',
    to: 'sidebar/',
    why: 'remote drives the host through its facade, never its internals',
  },
  {
    from: 'sidebar/compaction/',
    to: 'sidebar/',
    why: 'compaction is a service the host calls; it reaches the host only through the files named here',
    except: [
      { to: 'sidebar/compaction/', why: 'the group imports itself' },
      {
        to: 'sidebar/PromptRun.ts',
        why: 'the summary call runs through the host prompt runner (runPrompt), and its options and PromptIncompleteError are declared there',
      },
      {
        to: 'sidebar/conversation/sessionPersistence.ts',
        why: 'TOOL_INTERRUPTED_RESULT, the sentinel that marks an interrupted tool call while the ledger classifies what the agent did',
      },
      {
        to: 'sidebar/imageParts.ts',
        why: 'textWithImageNotes, which renders a message with a note per image for the summarizer transcript and the kept user messages',
      },
      {
        to: 'sidebar/conversation/transcriptTail.ts',
        why: 'bumpTranscriptEpoch, which marks the transcript as rewritten when a compaction replaces messages, so the panel drops its cached rows',
      },
      {
        to: 'sidebar/ContextBudgetPublisher.ts',
        why: 'DEFAULT_AUTO_COMPACT_AT, the shared auto-compact threshold the mid-turn trigger compares against',
      },
      {
        to: 'sidebar/conversation/displayNotices.ts',
        why: 'appendDisplayNotice, the durable "Conversation compacted at ..." row a committed compaction leaves in the display transcript (a leaf with type-only imports)',
      },
    ],
  },
  {
    from: 'sidebar/approval/',
    to: 'sidebar/',
    why: 'the approval service is called by the host and never reaches back into it',
    except: [{ to: 'sidebar/approval/', why: 'the group imports itself' }],
  },
  {
    from: 'sidebar/conversation/',
    to: 'sidebar/',
    why: 'the conversation store is called by the host; it reaches the host only through the files named here',
    except: [
      { to: 'sidebar/conversation/', why: 'the group imports itself' },
      {
        to: 'sidebar/approval/',
        why: 'resetConversationTabApprovals, which clears the pending approval cards a closing or switching tab leaves behind',
      },
      {
        to: 'sidebar/compaction/',
        why: 'retainLiveMemoryKeys, the memory keys a closing tab must keep, and compactionPersistedSchema, the compaction shape embedded in a persisted conversation body',
      },
      {
        to: 'sidebar/imageParts.ts',
        why: 'fenceTextAttachment wraps a pasted text attachment for the transcript, and stripImageParts drops image parts from the slim persisted form',
      },
      {
        to: 'sidebar/checkpointStats.ts',
        why: 'checkpointReadyMessage, the Keep/Undo affordance reposted when a chat with pending changes returns',
      },
      {
        to: 'sidebar/gateEventLog.ts',
        why: 'buildGateRefusalRow and GateEventRow, the approval-card rows the session log writes',
      },
      {
        to: 'sidebar/evictionGate.ts',
        why: 'the eviction rule itself — evictionBlockers, isConversationEvictable, retentionBlockState and remoteEvictionSignals — so gathering the signals and deciding what they mean stay one file each',
      },
      {
        to: 'sidebar/chatProvenance.ts',
        why: 'chatRowView, withOriginChannel and ChatProvenance, the origin-channel badges a history or search row carries',
      },
      {
        to: 'sidebar/toolSummary.ts',
        why: 'extractToolDetail, the tool-call detail the webview shows on a transcript row',
      },
      {
        to: 'sidebar/pinSchemas.ts',
        why: 'codingTipsPinSchema and forgeInstructionsPinSchema, the pinned-instruction shapes the conversation schema embeds; they stay in this leaf module so the pin modules do not cycle back through sessionTypes',
      },
      {
        to: 'sidebar/planStatus.ts',
        why: 'PLAN_STATUSES and canonicalPlanStatus, which validate the plan status a conversation persists',
      },
    ],
  },
  {
    from: 'sidebar/turn/',
    to: 'sidebar/',
    why: 'a turn is run by the host; it reaches the host only through the files named here',
    except: [
      { to: 'sidebar/turn/', why: 'the group imports itself' },
      {
        to: 'sidebar/compaction/',
        why: 'compactionWindowStart and applyCompactionWindow, the window boundary the two prompt pins compare against and the messages a turn sends get cut to, plus formatCompactionResumeNote and CompactionState, the note a compaction leaves for the next turn',
      },
      {
        to: 'sidebar/modelManager/',
        why: 'recordModelUsage, which files the token counts of a CLI turn into the per-model usage tracker',
      },
      {
        to: 'sidebar/toolSummary.ts',
        why: 'extractToolDetail and activityToolName, the tool-call detail and activity label a turn posts alongside its tool rows',
      },
      {
        to: 'sidebar/conversation/displayDiffRecords.ts',
        why: 'recordDisplayDiff, which stores the display diff of a file-changing tool call and bumps the transcript epoch when it lands before the last message',
      },
      {
        to: 'sidebar/transcriptMutations.ts',
        why: 'applyToolCalls and applyUsage, which fold a round of tool results and token usage into the transcript, and UserPromptOptions, the trusted-input provenance next-prompt eligibility reads',
      },
      {
        to: 'sidebar/checkpointStats.ts',
        why: 'checkpointReadyMessage, the Keep/Undo affordance reposted when a provider turn ends on a chat with pending checkpoint changes',
      },
      {
        to: 'sidebar/pinSchemas.ts',
        why: 'codingTipsPinSchema and forgeInstructionsPinSchema, the shapes a chat stores its pinned tips and FORGE.md text in',
      },
      {
        to: 'sidebar/imageParts.ts',
        why: 'ageOutImageParts and stripImageParts, which drop aged-out images from the window a turn sends, and countImageParts with countReloadDroppedImages, which count them for the notice the user gets',
      },
      {
        to: 'sidebar/backgroundExitNotice.ts',
        why: 'runningBackgroundExecutionsNotice, the warning a turn posts before it closes while background executions are still running',
      },
      {
        to: 'sidebar/chatClanker.ts',
        why: 'chatClankerOn, read by the prompt-head snapshot so a turn records whether Clanker was on for its chat',
      },
      {
        to: 'sidebar/toolCallProgress.ts',
        why: 'toolCallProgressMsg, the progress row a running tool call streams to the webview',
      },
    ],
  },
  {
    from: 'sidebar/toolDispatch/',
    to: 'sidebar/',
    why: 'tool dispatch is run by the host loop; it reaches the host only through the files named here',
    except: [
      { to: 'sidebar/toolDispatch/', why: 'the group imports itself' },
      {
        to: 'sidebar/approval/',
        why: 'the approval seam: approvalCallOptions assembles the options of the card a gated call opens, describeDelete builds the text of a delete card, evaluateToolApproval and readToolApprovalMetadata decide the call, and toolApprovalOutcome turns the answer into the refusal text, the grant note and the policy-denied refusal',
      },
      {
        to: 'sidebar/conversation/sessionQuestionRecords.ts',
        why: 'rememberQuestionRecord, the display-only record of an answered ask_user that the session store keeps beside the conversation and off the transcript',
      },
    ],
  },
];

/**
 * A rule prefix always names a folder, so a rule written `sidebar` is read as
 * `sidebar/` and can never match a sibling file called `sidebarHelpers.ts`.
 */
function rulePrefix(prefix) {
  return prefix.endsWith('/') ? prefix : `${prefix}/`;
}

/**
 * Does one of the rule's `except` entries cover this target? An entry ending in
 * `/` excuses everything under that folder; any other entry excuses exactly one
 * file, so `sidebar/PromptRun.ts` never excuses `sidebar/PromptRunner.ts`.
 *
 * @param {{ except?: { to: string, why: string }[] }} rule
 * @param {string} toFile
 * @returns {boolean}
 */
function isExceptedEdge(rule, toFile) {
  for (const entry of rule.except ?? []) {
    if (entry.to.endsWith('/')) {
      if (toFile.startsWith(entry.to)) return true;
    } else if (toFile === entry.to) {
      return true;
    }
  }
  return false;
}

/**
 * The edges that break a direction rule, each with the rule it breaks. An edge
 * carried in both lists is reported once, not twice. An edge the rule's
 * `except` list covers is not an edge at all.
 *
 * @param {{ static: Map<string, string[]>, dynamic: Map<string, string[]> }} graphs
 * @param {{ from: string, to: string, why: string, except?: { to: string, why: string }[] }[]} [rules]
 * @returns {{ fromFile: string, toFile: string, rule: { from: string, to: string, why: string, except?: { to: string, why: string }[] } }[]}
 */
export function findForbiddenEdges(graphs, rules = FORBIDDEN_EDGES) {
  const violations = [];
  /** @type {Set<string>} */
  const seen = new Set();

  for (const edgeList of [graphs.static ?? new Map(), graphs.dynamic ?? new Map()]) {
    for (const [fromFile, targets] of edgeList) {
      for (const rule of rules) {
        const from = rulePrefix(rule.from);
        const to = rulePrefix(rule.to);
        if (!fromFile.startsWith(from)) continue;
        for (const toFile of targets) {
          if (!toFile.startsWith(to)) continue;
          if (isExceptedEdge(rule, toFile)) continue;
          const key = `${rule.from}|${rule.to}|${fromFile}|${toFile}`;
          if (seen.has(key)) continue;
          seen.add(key);
          violations.push({ fromFile, toFile, rule });
        }
      }
    }
  }

  return violations.sort(
    (a, b) => a.fromFile.localeCompare(b.fromFile) || a.toFile.localeCompare(b.toFile),
  );
}

/**
 * Run Tarjan's strongly connected components algorithm on a static adjacency
 * list and return all SCCs of size > 1, sorted deterministically.
 *
 * @param {Map<string, string[]>} graph
 * @returns {string[][]}
 */
export function findCyclesInGraph(graph) {
  let nextIndex = 0;
  /** @type {Map<string, number>} */
  const indexMap = new Map();
  /** @type {Map<string, number>} */
  const lowlinkMap = new Map();
  /** @type {Set<string>} */
  const onStack = new Set();
  /** @type {string[]} */
  const stack = [];
  /** @type {string[][]} */
  const cycles = [];

  /** @param {string} node */
  function strongConnect(node) {
    indexMap.set(node, nextIndex);
    lowlinkMap.set(node, nextIndex);
    nextIndex += 1;
    stack.push(node);
    onStack.add(node);

    for (const neighbor of graph.get(node) ?? []) {
      if (!indexMap.has(neighbor)) {
        strongConnect(neighbor);
        lowlinkMap.set(node, Math.min(lowlinkMap.get(node), lowlinkMap.get(neighbor)));
      } else if (onStack.has(neighbor)) {
        lowlinkMap.set(node, Math.min(lowlinkMap.get(node), indexMap.get(neighbor)));
      }
    }

    if (lowlinkMap.get(node) === indexMap.get(node)) {
      const scc = [];
      let member;
      do {
        member = stack.pop();
        onStack.delete(member);
        scc.push(member);
      } while (member !== node);

      if (scc.length > 1) {
        cycles.push(scc.sort());
      }
    }
  }

  for (const node of [...graph.keys()].sort()) {
    if (!indexMap.has(node)) {
      strongConnect(node);
    }
  }

  return cycles.sort((a, b) => a[0].localeCompare(b[0]));
}

/**
 * The runtime cycles under `rootDir`: build the static graph, then run Tarjan
 * on it. Dynamic `import()` calls are never part of this.
 *
 * @param {string} rootDir
 * @returns {string[][]}
 */
export function findRuntimeCycles(rootDir) {
  return findCyclesInGraph(buildRuntimeImportGraph(rootDir));
}

function main() {
  const targetDir = process.argv[2] ? resolve(process.argv[2]) : DEFAULT_SRC_DIR;
  const shownDir = toPosix(relative(REPO_ROOT, targetDir) || '.');
  // One parse pass feeds both checks: the cycle check reads `static`, the
  // direction rules read `static` and `dynamic`.
  const graphs = buildRuntimeImportGraphs(targetDir);
  const cycles = findCyclesInGraph(graphs.static);
  const violations = findForbiddenEdges(graphs);

  if (cycles.length === 0 && violations.length === 0) {
    process.stdout.write(
      `check-cycles: 0 runtime circular dependencies, 0 forbidden edges in ${shownDir}\n`,
    );
    process.exitCode = 0;
    return;
  }

  if (cycles.length > 0) {
    process.stderr.write(
      `check-cycles: found ${cycles.length} runtime circular dependency SCC(s):\n`,
    );
    for (let i = 0; i < cycles.length; i += 1) {
      const scc = cycles[i];
      process.stderr.write(`\nSCC #${i + 1} (${scc.length} files):\n`);
      for (const file of scc) {
        process.stderr.write(`  - ${file}\n`);
      }
    }
  }

  if (violations.length > 0) {
    process.stderr.write(`check-cycles: found ${violations.length} forbidden import edge(s):\n`);
    for (const violation of violations) {
      process.stderr.write(
        `${violation.fromFile} -> ${violation.toFile}: ` +
          `${violation.rule.from} may not import ${violation.rule.to} (${violation.rule.why})\n`,
      );
    }
  }

  process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
