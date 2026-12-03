import { createTestToolRegistry } from '../support/testToolRegistry';
import { describe, expect, it, vi } from 'vitest';
import { retiredShapeRefusal } from '../../src/tools/argumentAliases';
import { ToolRegistry, type ToolPermission } from '../../src/tools/ToolRegistry';
import { UserQuestionService } from '../../src/sidebar/UserQuestionService';
import { preflightToolCall } from '../../src/sidebar/toolDispatch/toolCallPreflight';
import { makeAskUserTool } from '../../src/tools/askUserTool';

// `ask_user` took two shapes until 2026-11-28: a top-level `prompt` with
// `placeholder` and `options`, or `questions` whose entries had a `prompt` and
// options that could be bare strings. One shape remains —
// `questions: [{question, options: [{label}]}]` — and every old way of writing
// the call gets the same line from every route that could have run it
// (`docs/plans/STANDARD_TOOL_SHAPES_PLAN.md` § "Old-shape refusals").

const REFUSAL =
  'Error: ask_user takes questions: [{question, options: [{label}]}]; prompt, placeholder, top-level options and string options are gone.';

const allowed = new Set<ToolPermission>(['read']);

const OLD_SHAPES: Array<[string, Record<string, unknown>]> = [
  ['the single-question form', { prompt: 'x', options: ['a', 'b'] }],
  [
    'the question text under its old key',
    { questions: [{ prompt: 'x', options: [{ label: 'a' }, { label: 'b' }] }] },
  ],
  ['an option written as a bare string', { questions: [{ question: 'x', options: ['a', 'b'] }] }],
  ['the free-text placeholder', { placeholder: 'x', questions: [{ question: 'x' }] }],
  [
    'the new shape with the old keys bolted on',
    {
      prompt: 'Two decisions',
      questions: [
        { question: 'Which build?', options: ['Fast', 'Full'] },
        { question: 'Bump?', options: [{ label: 'Yes' }, { label: 'No' }] },
      ],
    },
  ],
];

describe('retiredShapeRefusal for ask_user', () => {
  it('refuses every old way of writing the call, with the exact line', () => {
    for (const [label, args] of OLD_SHAPES) {
      expect(retiredShapeRefusal('ask_user', args), label).toBe(REFUSAL);
    }
  });

  it('refuses a string option in any question, not only the first', () => {
    expect(
      retiredShapeRefusal('ask_user', {
        questions: [
          { question: 'a', options: [{ label: 'x' }, { label: 'y' }] },
          { question: 'b', options: [{ label: 'x' }, 'y'] },
        ],
      }),
    ).toBe(REFUSAL);
  });

  it('refuses top-level options only at the top level', () => {
    expect(retiredShapeRefusal('ask_user', { options: ['a', 'b'] })).toBe(REFUSAL);
    // The same key is still legal inside a question, and so is a question whose
    // options are all objects.
    expect(
      retiredShapeRefusal('ask_user', {
        questions: [{ question: 'Which?', options: [{ label: 'a' }, { label: 'b' }] }],
      }),
    ).toBeUndefined();
  });

  it('leaves the new shape alone, whatever the labels say', () => {
    expect(retiredShapeRefusal('ask_user', { questions: [{ question: 'Name?' }] })).toBeUndefined();
    // A label is a value, not a key: the word "prompt" in an option is a
    // perfectly good option.
    expect(
      retiredShapeRefusal('ask_user', {
        questions: [
          {
            question: 'Which field name?',
            header: 'Names',
            multiSelect: true,
            options: [{ label: 'prompt' }, { label: 'options', exclusive: true }],
          },
        ],
      }),
    ).toBeUndefined();
  });

  it('does not reach other tools', () => {
    // `prompt` is a live argument elsewhere; the row belongs to ask_user only.
    expect(retiredShapeRefusal('web_fetch', { url: 'https://example.com' })).toBeUndefined();
    expect(retiredShapeRefusal('message_chat', { prompt: 'x' })).toBeUndefined();
  });
});

describe('an old-shape ask_user call runs nothing', () => {
  function rig() {
    const service = new UserQuestionService();
    const asked = vi.fn();
    service.addSink({ asked, answered: () => undefined });
    const registry = createTestToolRegistry();
    registry.register(makeAskUserTool(service));
    return { service, asked, registry };
  }

  it('is refused in preflight, before approval and the handler', () => {
    const { service, asked, registry } = rig();
    for (const [label, args] of OLD_SHAPES) {
      const preflight = preflightToolCall(
        {
          id: `call-${label.length}`,
          type: 'function',
          function: { name: 'ask_user', arguments: JSON.stringify(args) },
        },
        {
          toolRegistry: registry,
          allowed,
          convId: 'conv-1',
          signal: undefined,
          budget: undefined,
          unavailableTools: undefined,
          clankerMode: false,
        },
      );
      expect(preflight, label).toEqual({ kind: 'refused', result: REFUSAL });
    }
    expect(asked).not.toHaveBeenCalled();
    expect(service.pendingQuestions()).toEqual([]);
  });

  it('is refused by a direct ToolRegistry.dispatch, and no card opens', async () => {
    const { service, asked, registry } = rig();
    for (const [label, args] of OLD_SHAPES) {
      expect(await registry.dispatch('ask_user', args, allowed), label).toBe(REFUSAL);
    }
    expect(asked).not.toHaveBeenCalled();
    expect(service.pendingQuestions()).toEqual([]);
  });
});
