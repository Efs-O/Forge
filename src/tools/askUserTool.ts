import { z } from 'zod';
import { normalizeQuestions, resolveQuestionText } from '../util/questionAnswers';
import type { UserQuestionService } from '../sidebar/UserQuestionService';
import {
  unattendedConversations,
  type UnattendedConversationRegistry,
} from '../sidebar/unattendedConversations';
import type { RegisteredTool } from './ToolRegistry';

const questionOptionSchema = z
  .object({
    label: z.string().max(80),
    description: z.string().max(500).optional(),
    exclusive: z.boolean().optional(),
    recommended: z.boolean().optional(),
  })
  .strict();

const optionListSchema = z.array(questionOptionSchema).min(2).max(9);

function recommendedCount(options: readonly z.infer<typeof questionOptionSchema>[]): number {
  return options.filter((option) => option.recommended).length;
}

const ONE_RECOMMENDED =
  'A single-select question can recommend only one option; use multiSelect to recommend a combination.';

const questionSpecSchema = z
  .object({
    question: z.string(),
    header: z.string().max(16).optional(),
    multiSelect: z.boolean().optional(),
    options: optionListSchema.optional(),
  })
  .strict()
  .refine((spec) => spec.multiSelect || recommendedCount(spec.options ?? []) <= 1, {
    message: ONE_RECOMMENDED,
    path: ['options'],
  });

const askUserArgsSchema = z
  .object({
    questions: z.array(questionSpecSchema).min(1).max(4),
  })
  .strict();

/**
 * `ask_user` has one shape since 2026-11-28
 * (`docs/plans/STANDARD_TOOL_SHAPES_PLAN.md`): `questions`, each carrying its own
 * `question`. Two shapes in one schema — top-level `prompt`/`placeholder`/`options`
 * or `questions` with `prompt` and options as strings or objects — gave this tool
 * the highest argument-error rate of any tool in the archive (15.2%), and the old
 * shape refusals are what `retiredShapeRefusal` answers now.
 *
 * A question with no `options` is a free-text question: it reaches the card as a
 * spec with an empty option list, which every surface already renders as a box to
 * type in.
 */
export function makeAskUserTool(
  questions: UserQuestionService,
  unattended: UnattendedConversationRegistry = unattendedConversations,
): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'ask_user',
        description:
          'Ask the user a question and BLOCK until they answer: it waits for an answer with no ' +
          'timeout, so in an unattended chat, where nobody is there to answer, state the ' +
          'assumption and use notify_user instead of opening a card. Send up to four questions ' +
          'in one call; each is answered in the same round and the answer comes back as one ' +
          'labelled ' +
          'line per question. A question with `options` (2-9 of them, each {"label": …}) is a ' +
          'choice and a question without them takes a typed answer; use multiSelect only when ' +
          'the choices can be combined, and mark the option you recommend with recommended: ' +
          'true, listing it first with what it leads to. The user can always add a note or ' +
          'write their own answer; do not add an “Other” option.',
        parameters: {
          type: 'object',
          properties: {
            questions: {
              type: 'array',
              minItems: 1,
              maxItems: 4,
              description:
                'Up to four questions answered in one round, each with its own choice ' +
                'list. The answer comes back as one labelled line per question.',
              items: {
                type: 'object',
                properties: {
                  question: { type: 'string', description: 'This question.' },
                  header: { type: 'string', maxLength: 16, description: 'Short tab label.' },
                  multiSelect: {
                    type: 'boolean',
                    description: 'Use only when the choices can be combined.',
                  },
                  options: {
                    type: 'array',
                    minItems: 2,
                    maxItems: 9,
                    description:
                      'Choices for this question. Omit it to ask for an answer typed in.',
                    items: {
                      type: 'object',
                      properties: {
                        label: {
                          type: 'string',
                          maxLength: 80,
                          description:
                            'The choice as the user sees it; their pick comes back as this text.',
                        },
                        description: {
                          type: 'string',
                          maxLength: 500,
                          description:
                            'What picking this option leads to, shown underneath the label.',
                        },
                        exclusive: {
                          type: 'boolean',
                          description:
                            'When the question is multiSelect, picking this option clears the others ' +
                            'and nothing else can be picked with it; it is ignored on a single-select question.',
                        },
                        recommended: {
                          type: 'boolean',
                          description: 'The option you recommend; one per single-select question.',
                        },
                      },
                      required: ['label'],
                      additionalProperties: false,
                    },
                  },
                },
                required: ['question'],
                additionalProperties: false,
              },
            },
          },
          required: ['questions'],
          additionalProperties: false,
        },
      },
    },
    permission: 'read',
    handler: async (args, context) => {
      const labelRefusal = missingOptionLabelRefusal(args);
      // Thrown, not returned: `ToolDispatch` prefixes `Error:` and counts a thrown
      // refusal in the consecutive-failure streak that can strip a model's tools,
      // so a returned string would silently stop these calls from counting.
      if (labelRefusal) throw new Error(labelRefusal.refusal);
      const parsed = askUserArgsSchema.parse(args);
      if (context?.conversationId && unattended.has(context.conversationId)) {
        return (
          'unattended: no user present — Nobody is attending this job run, so no answer will come. ' +
          'Make the safest assumption and continue, or stop and report RESULT: failed with the question.'
        );
      }
      // The model's `question` is the internal `prompt`, and a question with no
      // options is an empty option list; `QuestionSpec` keeps its own shape, so
      // every surface and every saved `QuestionRecord` reads it unchanged.
      const specs = normalizeQuestions({
        questions: parsed.questions.map((question) => ({
          prompt: question.question,
          ...(question.header === undefined ? {} : { header: question.header }),
          ...(question.multiSelect === undefined ? {} : { multiSelect: question.multiSelect }),
          options: question.options ?? [],
        })),
      });
      const prompt = resolveQuestionText({}, specs);
      const questionSpecs = specs.map((spec, index) =>
        index === 0 && !spec.prompt.trim() ? { ...spec, prompt } : spec,
      );
      const wait = () =>
        questions.askWithRecord({
          prompt,
          specs: questionSpecs,
          conversationId: context?.conversationId,
          signal: context?.abortSignal,
        });
      const result = context?.withQuestionWait
        ? await context.withQuestionWait(wait)
        : await wait();
      if (result.answer === undefined) {
        return (
          'The user did not answer: the question was dismissed without a response. ' +
          'Do not call ask_user again for this question -- ask it in your chat reply and end the turn.'
        );
      }
      return result.questionRecord
        ? { text: result.answer, questionRecord: result.questionRecord }
        : result.answer;
    },
  };
}

/**
 * An option object with no `label` produced the one refusal in the lab that named nothing: the
 * schema's own `ask_user questions[N].options[N] Invalid input` gave the model no key to fix, so it
 * re-sent the same shape. Name the key and the path. Every option is an object now, so an entry
 * that is not one is left to the schema, which says so in its own line.
 */
function missingOptionLabelRefusal(args: Record<string, unknown>): { refusal: string } | undefined {
  const paths: string[] = [];
  const questions = args['questions'];
  if (Array.isArray(questions)) {
    questions.forEach((question, questionIndex) => {
      const options =
        question !== null && typeof question === 'object' && !Array.isArray(question)
          ? (question as Record<string, unknown>)['options']
          : undefined;
      if (!Array.isArray(options)) return;
      options.forEach((option, optionIndex) => {
        if (
          option !== null &&
          typeof option === 'object' &&
          !Array.isArray(option) &&
          (option as Record<string, unknown>)['label'] === undefined
        ) {
          paths.push(`questions[${questionIndex}].options[${optionIndex}]`);
        }
      });
    });
  }
  if (paths.length === 0) return undefined;
  return {
    refusal:
      `ask_user ${paths.join(', ')} ${paths.length === 1 ? 'is' : 'are'} missing "label" — ` +
      'an option object needs a "label" ("description", "exclusive" and "recommended" are optional). ' +
      'Send each option as {"label":"…","description":"…"}.',
  };
}
