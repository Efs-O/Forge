import { describe, expect, it, vi } from 'vitest';
import { UserQuestionService } from '../../src/sidebar/UserQuestionService';
import { makeAskUserTool } from '../../src/tools/askUserTool';

/**
 * `ask_user` has one shape since 2026-11-28
 * (`docs/plans/STANDARD_TOOL_SHAPES_PLAN.md`): `questions`, each entry carrying
 * its own `question`, with optional `header`, `multiSelect` and `options`, and
 * every option an object. The top-level `prompt`/`placeholder`/`options` form and
 * the bare-string option are gone (their refusal is in `AskUserRetiredShape`), and
 * a question with no `options` takes a typed answer.
 */

const DESCRIPTION =
  'Ask the user a question and BLOCK until they answer: it waits for an answer with no ' +
  'timeout, so in an unattended chat, where nobody is there to answer, state the ' +
  'assumption and use notify_user instead of opening a card. Send up to four questions ' +
  'in one call; each is answered in the same round and the answer comes back as one ' +
  'labelled ' +
  'line per question. A question with `options` (2-9 of them, each {"label": …}) is a ' +
  'choice and a question without them takes a typed answer; use multiSelect only when ' +
  'the choices can be combined, and mark the option you recommend with recommended: ' +
  'true, listing it first with what it leads to. The user can always add a note or ' +
  'write their own answer; do not add an “Other” option.';

const ONE_RECOMMENDED =
  'A single-select question can recommend only one option; use multiSelect to recommend a combination.';

const MISSING_LABEL =
  'ask_user questions[0].options[0] is missing "label" — an option object needs a "label" ' +
  '("description", "exclusive" and "recommended" are optional). ' +
  'Send each option as {"label":"…","description":"…"}.';

const context = { beforeMutate: vi.fn(), conversationId: 'c1' };

/** A service whose card is captured, plus the tool that asks it. */
function rig() {
  const service = new UserQuestionService();
  const asked = vi.fn();
  service.addSink({ asked, answered: () => undefined });
  return { service, asked, tool: makeAskUserTool(service) };
}

/** The single card a call raised, as the surfaces receive it. */
function cardOf(asked: ReturnType<typeof vi.fn>) {
  return asked.mock.calls[0]?.[0] as {
    id: string;
    prompt: string;
    specs: Array<{
      prompt: string;
      header?: string;
      multiSelect: boolean;
      options: Array<{
        label: string;
        description?: string;
        exclusive?: boolean;
        recommended?: boolean;
      }>;
    }>;
  };
}

/**
 * What `ask_user` hands back: the plain answer for a typed reply, and the
 * answer plus its transcript record when a card was answered by picking.
 */
function textOf(result: unknown): string {
  if (typeof result === 'string') return result;
  const text = (result as { text?: unknown })?.text;
  if (typeof text !== 'string') throw new Error('ask_user returned no answer text');
  return text;
}

describe('ask_user schema', () => {
  const tool = makeAskUserTool(new UserQuestionService());

  it('advertises one shape: questions, each with its own question', () => {
    const parameters = tool.definition.function.parameters as {
      additionalProperties: boolean;
      required: string[];
      properties: Record<string, unknown>;
    };
    expect(Object.keys(parameters.properties)).toEqual(['questions']);
    expect(parameters.required).toEqual(['questions']);
    expect(parameters.additionalProperties).toBe(false);
  });

  it('keeps the nested schema strict and applies the planned limits', () => {
    const parameters = tool.definition.function.parameters as unknown as {
      properties: {
        questions: {
          minItems: number;
          maxItems: number;
          items: {
            required: string[];
            additionalProperties: boolean;
            properties: {
              question: { type: string };
              header: { maxLength: number };
              multiSelect: { type: string };
              options: {
                minItems: number;
                maxItems: number;
                items: {
                  type: string;
                  required: string[];
                  additionalProperties: boolean;
                  properties: {
                    label: { maxLength: number };
                    description: { maxLength: number };
                    exclusive: { type: string };
                    recommended: { type: string };
                  };
                };
              };
            };
          };
        };
      };
    };
    const questions = parameters.properties.questions;
    expect(questions.minItems).toBe(1);
    expect(questions.maxItems).toBe(4);
    const spec = questions.items;
    expect(spec.required).toEqual(['question']);
    expect(spec.additionalProperties).toBe(false);
    expect(spec.properties.header.maxLength).toBe(16);
    // Options are optional (a question without them is free text), but when
    // present they are a real choice list of 2-9 objects.
    expect(spec.properties.options.minItems).toBe(2);
    expect(spec.properties.options.maxItems).toBe(9);
    const option = spec.properties.options.items;
    expect(option.type).toBe('object');
    expect(option.required).toEqual(['label']);
    expect(option.additionalProperties).toBe(false);
    expect(option.properties.label.maxLength).toBe(80);
    expect(option.properties.description.maxLength).toBe(500);
  });

  // The 2026-11-28 tool quiz could not tell `exclusive` from `recommended`, and
  // "cannot be combined with the other options" said nothing about `multiSelect`,
  // the flag that gives it any effect (`togglePick` returns before it on a
  // single-select question).
  it('says what an option exclusive does, and when it does nothing', () => {
    const parameters = tool.definition.function.parameters as unknown as {
      properties: {
        questions: {
          items: {
            properties: {
              options: { items: { properties: { exclusive: { description: string } } } };
            };
          };
        };
      };
    };
    expect(
      parameters.properties.questions.items.properties.options.items.properties.exclusive
        .description,
    ).toBe(
      'When the question is multiSelect, picking this option clears the others and nothing ' +
        'else can be picked with it; it is ignored on a single-select question.',
    );
  });

  it('says what it does in the description it sends', () => {
    expect(tool.definition.function.description).toBe(DESCRIPTION);
  });

  it('rejects unknown fields before creating a pending question', async () => {
    await expect(
      tool.handler(
        { questions: [{ question: 'Question?' }], hidden: true },
        { beforeMutate: () => undefined },
      ),
    ).rejects.toThrow();
    expect(new UserQuestionService().pendingQuestions()).toEqual([]);
  });
});

describe('the one shape asks and answers', () => {
  it('shows one single-select card and returns the answer', async () => {
    const { service, asked, tool } = rig();
    const pending = tool.handler(
      {
        questions: [
          {
            question: 'Which build?',
            options: [{ label: 'Fast', recommended: true }, { label: 'Full' }],
          },
        ],
      },
      context,
    );
    const card = cardOf(asked);
    expect(card.specs).toHaveLength(1);
    expect(card.specs[0]).toMatchObject({
      prompt: 'Which build?',
      multiSelect: false,
      options: [{ label: 'Fast', recommended: true }, { label: 'Full' }],
    });
    expect(service.answer(card.id, 'Fast')).toBe(true);
    await expect(pending).resolves.toBe('Fast');
  });

  it('asks a free-text question when a question carries no options', async () => {
    const { service, asked, tool } = rig();
    const pending = tool.handler({ questions: [{ question: 'Name?' }] }, context);
    const card = cardOf(asked);
    expect(card.specs[0]?.options).toEqual([]);
    expect(card.prompt).toBe('Name?');
    expect(service.answer(card.id, 'Ada')).toBe(true);
    await expect(pending).resolves.toBe('Ada');
  });

  it('renders and answers a multiSelect question with an exclusive option', async () => {
    const { service, asked, tool } = rig();
    const pending = tool.handler(
      {
        questions: [
          {
            question: 'Which extras?',
            multiSelect: true,
            options: [
              { label: 'Tests' },
              { label: 'Docs' },
              { label: 'None of these', exclusive: true },
            ],
          },
        ],
      },
      context,
    );
    const card = cardOf(asked);
    expect(card.specs[0]?.multiSelect).toBe(true);
    expect(card.specs[0]?.options[2]).toMatchObject({ exclusive: true });
    const answerId = card.id;
    expect(service.answerStructured(answerId, { answers: [{ picks: [0, 1] }] })).toBe(true);
    expect(textOf(await pending)).toBe('Tests, Docs');
  });

  it('answers four questions in one card as one labelled line per question', async () => {
    const { service, asked, tool } = rig();
    const pending = tool.handler(
      {
        questions: [
          { question: 'Which build?', options: [{ label: 'Fast' }, { label: 'Full' }] },
          { question: 'Bump the version?', options: [{ label: 'Yes' }, { label: 'No' }] },
          { question: 'Run the gate?', options: [{ label: 'Now' }, { label: 'Later' }] },
          { question: 'Anything else?', header: 'Notes' },
        ],
      },
      context,
    );
    const card = cardOf(asked);
    expect(card.specs).toHaveLength(4);
    expect(card.specs.map((spec) => spec.prompt)).toEqual([
      'Which build?',
      'Bump the version?',
      'Run the gate?',
      'Anything else?',
    ]);
    expect(
      service.answerStructured(card.id, {
        answers: [{ picks: [0] }, { picks: [1] }, { picks: [1] }, { picks: [], note: 'no' }],
      }),
    ).toBe(true);
    expect(textOf(await pending)).toBe(
      'Which build?: Fast\nBump the version?: No\nRun the gate?: Later\nAnything else?: no',
    );
  });

  it('is not confused by an option whose label is a retired key name', async () => {
    const { service, asked, tool } = rig();
    const pending = tool.handler(
      {
        questions: [
          {
            question: 'Which field name?',
            options: [{ label: 'prompt' }, { label: 'options' }],
          },
        ],
      },
      context,
    );
    const card = cardOf(asked);
    expect(card.specs[0]?.options.map((option) => option.label)).toEqual(['prompt', 'options']);
    expect(service.answer(card.id, 'options')).toBe(true);
    await expect(pending).resolves.toBe('options');
  });
});

describe('ask_user argument refusals', () => {
  it('refuses two recommendations in a single-select question', async () => {
    const { tool } = rig();
    const two = [
      { label: 'A', recommended: true },
      { label: 'B', recommended: true },
    ];
    await expect(
      tool.handler({ questions: [{ question: 'Pick', options: two }] }, context),
    ).rejects.toThrow(ONE_RECOMMENDED);
  });

  it('refuses a choice list of one option, which is not a choice', async () => {
    const { asked, tool } = rig();
    await expect(
      tool.handler({ questions: [{ question: 'Pick', options: [{ label: 'Only' }] }] }, context),
    ).rejects.toThrow();
    expect(asked).not.toHaveBeenCalled();
  });

  it('allows several recommendations in a multiSelect question', async () => {
    const { asked, tool } = rig();
    void tool.handler(
      {
        questions: [
          {
            question: 'Pick',
            multiSelect: true,
            options: [
              { label: 'A', recommended: true },
              { label: 'B', recommended: true },
            ],
          },
        ],
      },
      context,
    );
    expect(asked).toHaveBeenCalledOnce();
  });

  it('names an option object with no label, with the exact line', async () => {
    const { asked, tool } = rig();
    await expect(
      tool.handler(
        {
          questions: [
            { question: 'Pick', options: [{ description: 'no label here' }, { label: 'Fast' }] },
          ],
        },
        context,
      ),
    ).rejects.toThrow(MISSING_LABEL);
    expect(asked).not.toHaveBeenCalled();
  });

  it('names every label-less option, plural, and never opens a card', async () => {
    const { service, asked, tool } = rig();
    let refusal = '';
    try {
      await tool.handler(
        {
          questions: [
            {
              question: 'Pick',
              options: [{ description: 'a' }, { description: 'b' }, { label: 'Fast' }],
            },
          ],
        },
        context,
      );
    } catch (error) {
      refusal = (error as Error).message;
    }
    expect(refusal).toBe(
      'ask_user questions[0].options[0], questions[0].options[1] are missing "label" — ' +
        'an option object needs a "label" ("description", "exclusive" and "recommended" are optional). ' +
        'Send each option as {"label":"…","description":"…"}.',
    );
    expect(asked).not.toHaveBeenCalled();
    expect(service.pendingQuestions()).toEqual([]);
  });

  it('refuses an over-long option description, and never shortens it silently', async () => {
    // The description is what the user reads. Trimming it to make the call pass
    // would change the question without anyone noticing, so the limit stays and
    // the refusal is the fix — see the plain-line formatter in toolErrorText.
    const { asked, tool } = rig();
    await expect(
      tool.handler(
        {
          questions: [
            {
              question: 'Which?',
              options: [{ label: 'a', description: 'z'.repeat(512) }, { label: 'b' }],
            },
          ],
        },
        context,
      ),
    ).rejects.toThrow();
    expect(asked).not.toHaveBeenCalled();
  });

  it('accepts a 500-character description, which is the whole point of the limit', () => {
    // The limit was 200 and the refusals it caused were four calls in one chat
    // (205, 216, 351, 376 characters): a reason that has to say why one option is
    // safer than another needs more than 200 characters. 500 is what the schema
    // now declares, so exactly 500 reaches the user rather than being refused.
    // Not awaited past the first await: the question service waits for an answer
    // that will not come in a unit test, so the sink is read synchronously.
    const { asked, tool } = rig();
    void tool.handler(
      {
        questions: [
          {
            question: 'Which?',
            options: [{ label: 'a', description: 'z'.repeat(500) }, { label: 'b' }],
          },
        ],
      },
      context,
    );
    expect(asked.mock.calls[0]?.[0].specs[0].options).toEqual([
      { label: 'a', description: 'z'.repeat(500) },
      { label: 'b' },
    ]);
  });
});
