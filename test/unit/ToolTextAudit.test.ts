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
 * The walkers themselves are tested below the live-registry checks: a walker
 * that skips part of a schema makes its own gate pass on text it never read,
 * and the first version of the jargon walk did exactly that to every parameter.
 *
 * **No string that names a model sends the reader to `config.yaml`** — step E's
 * half of the same line, in the third test below.
 */
// @ts-expect-error -- the standalone catalog is a plain ESM script
import { extractToolAuditSnapshot } from '../../scripts/tool-audit-catalog.mjs';
import * as fs from 'fs';
import * as path from 'path';
import { beforeAll, describe, expect, it } from 'vitest';
import { collectDescriptions, collectUndescribed } from '../support/toolTextWalkers';

const JARGON = ['SSRF', 'LSP', 'KEYEVENTF', 'porcelain', '(B3)', 'escape slips'] as const;

/** Which of the jargon words appear in any of these strings, with the text. */
const jargonIn = (texts: string[]): string[] =>
  texts.flatMap((text) =>
    JARGON.filter((word) => text.includes(word)).map((word) => `"${word}" in: ${text.slice(0, 90)}`),
  );

/**
 * Named parameters that still lack a description. All three this gate landed
 * with are described now — `message_chat.action`, `ask_agent.message` and
 * `ask_agent.subject` came in with the hand-off tool descriptions
 * (AGENT_HANDOFF_SIMPLIFY_PLAN.md E). The list stays: adding a name here is a
 * decision, not a fix, because it means a model is still guessing at that
 * parameter.
 */
const EXEMPT_UNDESCRIBED = new Set<string>([]);

const root = path.resolve(__dirname, '../..');

/**
 * Text that tells a reader to go and pick a model must send them to
 * `list_agent_targets`, the one list, not to a file they cannot read. Scoped to
 * the hand-off path on purpose: elsewhere `config.yaml` is the right file to
 * name — `extra_file_roots` is a setting, `ChatMode.ts:104` reports a model that
 * vanished from the file, and the bus refusal at `messageChatPeers.ts:351` names
 * both windows' config because that is the switch the owner has to flip.
 */
const HANDOFF_TEXT_SOURCES = [
  'src/tools/messageChatSchema.ts',
  'src/tools/messageChatTool.ts',
  'src/tools/messageChatNewChat.ts',
  'src/tools/messageChatPeers.ts',
  'src/tools/messageChatPeerTarget.ts',
  'src/tools/listAgentTargetsTool.ts',
  'src/tools/askAgentTool.ts',
  'config/templates/builtin/execute.njk',
  'resources/instructions/FORGE.starter.md',
  'resources/tips/CODING_TIPS.md',
];

/** Everything the hand-off answer can say back, plus the shipped prompt text. */
function handoffSourceTexts(): string[] {
  const files = [...HANDOFF_TEXT_SOURCES];
  for (const entry of fs.readdirSync(path.join(root, 'src', 'agentMesh', 'links'))) {
    if (entry.endsWith('.ts')) files.push(path.join('src', 'agentMesh', 'links', entry));
  }
  return files.flatMap((file) =>
    fs
      .readFileSync(path.join(root, file), 'utf8')
      .split(/\r?\n/u)
      // A comment is not what a model reads back, so it cannot be the offender.
      .filter((line) => !/^\s*(\*|\/\/|\/\*)/u.test(line))
      .map((line) => `${file}: ${line}`),
  );
}

/**
 * `config.yaml` in a string that also names a model. A negation right before it
 * ("Never read config.yaml to find a name") is the list telling the model the
 * opposite, so it is not a second home for the list.
 */
function configYamlModelOffenders(texts: string[]): string[] {
  const offenders: string[] = [];
  for (const text of texts) {
    const lower = text.toLowerCase();
    for (let at = lower.indexOf('config.yaml'); at >= 0; at = lower.indexOf('config.yaml', at + 1)) {
      const before = text.slice(Math.max(0, at - 60), at);
      const after = text.slice(at + 'config.yaml'.length, at + 'config.yaml'.length + 60);
      if (/(never|do not|don.t|instead of reading|not read)\s*[`,;:]?\s*$/iu.test(before)) continue;
      if (/\bmodels?\b|\baliases?\b/iu.test(before) || /\bmodels?\b|\baliases?\b/iu.test(after)) {
        offenders.push(text.trim().slice(0, 140));
      }
    }
  }
  return offenders;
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
      const parameterTexts: string[] = [];
      collectDescriptions(definition.function.parameters, parameterTexts);
      offenders.push(...jargonIn([definition.function.description, ...parameterTexts]));
    }
    expect(offenders).toEqual([]);
  });

  it('never sends a reader to config.yaml to pick a model', () => {
    const offenders: string[] = [];
    for (const definition of definitions) {
      const parameterTexts: string[] = [];
      collectDescriptions(definition.function.parameters, parameterTexts);
      offenders.push(...configYamlModelOffenders([definition.function.description, ...parameterTexts]));
    }
    // Result strings never reach the registry, so the sources that build them
    // are read from disk as well.
    offenders.push(...configYamlModelOffenders(handoffSourceTexts()));
    expect(offenders).toEqual([]);
  });
});

describe('the schema walkers themselves', () => {
  /** A parameter whose description sits under an array's item shape. The array
   *  parameter itself is described, so the only finding is the nested one. */
  const nestedItemSchema = (itemDescription: string | undefined) => ({
    type: 'object',
    properties: {
      ops: {
        type: 'array',
        description: 'The operations to run.',
        items: {
          type: 'object',
          properties: { a: { type: 'string', description: itemDescription } },
        },
      },
    },
  });

  it('reads a description nested inside an array item property', () => {
    const texts: string[] = [];
    collectDescriptions(nestedItemSchema('press the SSRF key'), texts);
    expect(texts).toContain('press the SSRF key');
    expect(jargonIn(texts)).toHaveLength(1);
  });

  it('reads a parameter description at the top level of a properties map', () => {
    const texts: string[] = [];
    collectDescriptions(
      { type: 'object', properties: { path: { type: 'string', description: 'uses LSP paths' } } },
      texts,
    );
    expect(texts).toContain('uses LSP paths');
  });

  it('reads a property whose own name is "description"', () => {
    // The regression this fixture exists for: the broken walker read the map's
    // `description` KEY as if it were the string, so this text was invisible.
    const texts: string[] = [];
    collectDescriptions(
      {
        type: 'object',
        properties: {
          label: { type: 'string', description: 'plain' },
          description: { type: 'string', description: 'this one is porcelain' },
        },
      },
      texts,
    );
    expect(jargonIn(texts)).toHaveLength(1);
  });

  it('reads descriptions under patternProperties', () => {
    const texts: string[] = [];
    collectDescriptions(
      {
        type: 'object',
        patternProperties: { '^x_': { type: 'string', description: 'a (B3) thing' } },
      },
      texts,
    );
    expect(jargonIn(texts)).toHaveLength(1);
  });

  it('finds no jargon in a clean fixture', () => {
    const texts: string[] = [];
    collectDescriptions(nestedItemSchema('the text to send'), texts);
    expect(texts).toEqual(['The operations to run.', 'the text to send']);
    expect(jargonIn(texts)).toEqual([]);
  });

  it('reports an undescribed parameter nested inside an array item property', () => {
    const out: string[] = [];
    collectUndescribed(nestedItemSchema(undefined), 'tool', out);
    expect(out).toEqual(['tool.ops[].a']);
  });

  it('finds nothing undescribed in a fully described fixture', () => {
    const out: string[] = [];
    collectUndescribed(nestedItemSchema('the text to send'), 'tool', out);
    expect(out).toEqual([]);
  });
});
