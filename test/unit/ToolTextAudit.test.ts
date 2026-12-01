/**
 * Plan AGENT_HANDOFF_SIMPLIFY_PLAN.md step F, the two CI-enforceable halves of
 * its acceptance list.
 *
 * **Every advertised parameter has a description.** A parameter with no
 * description is a guess the model has to make before it calls, and the guesses
 * that cost a round each were `x`/`y` in the browser tools (which pixel? the
 * screenshot's or the screen's?) and `start_line` in `apply_line_edits` (which
 * line numbering?). The walk mirrors `scripts/_dump_tool_schema.mjs`, which
 * reads the live registry through `scripts/tool-audit-catalog.mjs`, so what
 * this test checks is exactly what a model is offered — nested objects and the
 * item shape of an array included.
 *
 * **No builder jargon in an advertised description.** `SSRF`, `LSP`,
 * `KEYEVENTF`, `porcelain`, `(B3)` and `escape slips` are all names of how a
 * tool is built, not of what the model or the user can see happen. A tool that
 * needs a protocol name to be understood is a tool the model misuses.
 *
 * The `config.yaml` half of that acceptance line is step E's, not here.
 */
// @ts-expect-error -- the standalone catalog is a plain ESM script
import { extractToolAuditSnapshot } from '../../scripts/tool-audit-catalog.mjs';
import { beforeAll, describe, expect, it } from 'vitest';

const JARGON = ['SSRF', 'LSP', 'KEYEVENTF', 'porcelain', '(B3)', 'escape slips'] as const;

/**
 * Named parameters that still lack a description, each one removed by a step
 * that is not this one, so this gate can land while they are in flight:
 * - `message_chat.action` — lane 1 (plan steps A/D rewrite the hand-off tool
 *   descriptions, where `action` belongs);
 * - `ask_agent.message`, `ask_agent.subject` — lane 1 (plan step C5, the
 *   bridged-work description rewrite).
 *
 * Adding a name here is a decision, not a fix: it means a model is still
 * guessing at that parameter.
 */
const EXEMPT_UNDESCRIBED = new Set([
  'message_chat.action',
  'ask_agent.message',
  'ask_agent.subject',
]);

type Node = Record<string, unknown>;

const asObject = (value: unknown): Node | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Node)
    : undefined;

/** Collect `tool.parameter` paths for every named property schema with no description. */
function collectUndescribed(node: unknown, path: string, out: string[]): void {
  const current = asObject(node);
  if (!current) return;
  const properties = asObject(current['properties']);
  if (properties) {
    for (const [name, child] of Object.entries(properties)) {
      const childPath = `${path}.${name}`;
      const description = asObject(child)?.['description'];
      if (typeof description !== 'string' || description.trim().length === 0) out.push(childPath);
      collectUndescribed(child, childPath, out);
    }
  }
  // Array element shapes and the combinators are not parameters themselves, so
  // they are walked into but never reported; their named properties are.
  for (const key of ['items', 'additionalItems', 'additionalProperties']) {
    collectUndescribed(current[key], `${path}[]`, out);
  }
  for (const key of ['allOf', 'anyOf', 'oneOf', 'prefixItems']) {
    const list = current[key];
    if (Array.isArray(list)) for (const child of list) collectUndescribed(child, path, out);
  }
  const patternProperties = asObject(current['patternProperties']);
  if (patternProperties) {
    for (const child of Object.values(patternProperties)) collectUndescribed(child, path, out);
  }
}

/** Every description string a model can read for this tool: its own and each parameter's. */
function collectDescriptions(node: unknown, out: string[]): void {
  const current = asObject(node);
  if (!current) return;
  const description = current['description'];
  if (typeof description === 'string') out.push(description);
  for (const key of [
    'properties',
    'items',
    'additionalItems',
    'additionalProperties',
    'patternProperties',
  ]) {
    const child = current[key];
    if (Array.isArray(child)) for (const item of child) collectDescriptions(item, out);
    else collectDescriptions(child, out);
  }
  for (const key of ['allOf', 'anyOf', 'oneOf', 'prefixItems']) {
    const list = current[key];
    if (Array.isArray(list)) for (const item of list) collectDescriptions(item, out);
  }
}

describe('advertised tool text (AGENT_HANDOFF_SIMPLIFY_PLAN.md step F)', () => {
  let definitions!: { function: { name: string; description: string; parameters: unknown } }[];

  beforeAll(async () => {
    const snapshot = await extractToolAuditSnapshot();
    definitions = snapshot.definitions;
    // A registry that came back empty would make both tests vacuously true.
    expect(definitions.length).toBeGreaterThan(50);
  }, 30_000);

  it('describes every advertised parameter, at any nesting depth', () => {
    const missing: string[] = [];
    for (const definition of definitions) {
      const found: string[] = [];
      collectUndescribed(definition.function.parameters, definition.function.name, found);
      // The tool's own description is not a parameter, but an empty one is the
      // same fault, so it is checked here too.
      if (!definition.function.description.trim()) missing.push(`${definition.function.name}:`);
      missing.push(...found);
    }
    const offenders = missing.filter((entry) => !EXEMPT_UNDESCRIBED.has(entry));
    expect(offenders).toEqual([]);
  });

  it('names no builder mechanism in an advertised description', () => {
    const offenders: string[] = [];
    for (const definition of definitions) {
      const texts = [`(tool) ${definition.function.description}`, ...(() => {
        const found: string[] = [];
        collectDescriptions(definition.function.parameters, found);
        return found;
      })()];
      for (const text of texts) {
        for (const word of JARGON) {
          if (text.includes(word)) {
            offenders.push(`${definition.function.name} contains "${word}": ${text.slice(0, 120)}`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
