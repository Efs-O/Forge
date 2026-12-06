/**
 * `update_plan` — the agent's own task ledger.
 *
 * Everything else that survives a compaction survives as *prose a model wrote*,
 * which a resumed agent cannot tell apart from a claim, so it re-verifies. This
 * is the exception: the plan is conversation state, re-injected verbatim every
 * round and never summarized, so a compaction cannot cost more than one stale
 * item. See docs/plans/COMPACTION_STATE_LEDGER_PLAN.md.
 *
 * The tool does not own the state. `ModelTurn` does, via the `setPlan` closure
 * on `ToolHandlerContext` — the same shape `recordFileDiff` already uses to let
 * a tool result reach the live conversation without giving `ToolDispatch` a
 * session store.
 */

import { z } from 'zod';
import type { RegisteredTool } from './ToolRegistry';
import { PLAN_ITEM_MAX_CHARS, PLAN_MAX_ITEMS } from './planLimits';
import type { PlanItem } from '../sidebar/conversation/sessionTypes';

// The tool's own input schema, note D in docs/plans/STANDARD_TOOL_SHAPES_PLAN.md:
// the model writes Codex's `plan: [{step, status}]`, and the handler maps it
// onto the stored `PlanItem` below. The conversation state keeps the shape and
// the status words it has always had, so a chat saved before this change loads
// unchanged; only the strings that reach a model move.
const planStepSchema = z
  .object({
    step: z.string().min(1).max(PLAN_ITEM_MAX_CHARS),
    status: z.enum(['pending', 'in_progress', 'completed']),
  })
  .strict();

const argsSchema = z
  .object({
    plan: z.array(planStepSchema).min(1).max(PLAN_MAX_ITEMS),
    explanation: z.string().optional(),
  })
  .strict();

export const PLAN_RENDER_HEADER = '**Task plan (recorded by Forge):**';
/**
 * The word a model sees for each stored status. `active` and `done` stay the
 * stored words in `sessionTypes` and in every saved chat; every string that
 * reaches a model — the plan block, the compaction snapshot, this tool's
 * result — says these instead. Note D, docs/plans/STANDARD_TOOL_SHAPES_PLAN.md.
 */
export const PLAN_MODEL_WORDS: Record<PlanItem['status'], string> = {
  done: 'completed',
  active: 'in_progress',
  pending: 'pending',
};
const PLAN_STATUS_MARKS: Record<PlanItem['status'], string> = {
  done: `[x] ${PLAN_MODEL_WORDS.done}`,
  active: `[>] ${PLAN_MODEL_WORDS.active}`,
  pending: `[ ] ${PLAN_MODEL_WORDS.pending}`,
};
/** The stored status each word the model sends means (note D's one-way map). */
const STATUS_TO_STORED: Record<z.infer<typeof planStepSchema>['status'], PlanItem['status']> = {
  pending: 'pending',
  in_progress: 'active',
  completed: 'done',
};
const PLAN_RETRY_RULE =
  `Resend 1-${PLAN_MAX_ITEMS} steps in plan; step 1-${PLAN_ITEM_MAX_CHARS} chars; ` +
  'status pending/in_progress/completed.';
const PLAN_REFUSAL_PREFIX = 'Error: update_plan rejected: ';
const PLAN_REFUSAL_MAX_CHARS = 200;

/** The one predicate for whether a recorded plan is finished. */
export function isPlanFinished(items: readonly PlanItem[]): boolean {
  return items.length > 0 && items.every((item) => item.status === 'done');
}

/**
 * One line per item, with the status leading so it survives a skim.
 *
 * Deterministic in `items` alone. It used to append the plan's age
 * ("updated about 2 min ago"), which meant the model-facing prompt changed on
 * its own as the clock ran -- including BETWEEN ROUNDS OF ONE TURN, since this
 * is re-rendered every round. That dropped the KV cache hit to zero mid-turn
 * for no reason a user could see. `updatedAt` stays on `ConversationPlan` for
 * the webview; it just never reaches the model.
 * See docs/plans/PROMPT_PREFIX_STABILITY_PLAN.md.
 */
export function renderPlan(items: readonly PlanItem[]): string {
  const lines = items.map((item) => `- ${PLAN_STATUS_MARKS[item.status]}: ${item.text}`);
  return `${PLAN_RENDER_HEADER}\n${lines.join('\n')}`;
}

function valueAtPath(root: unknown, path: readonly PropertyKey[]): unknown {
  let value = root;
  for (const key of path) {
    if ((typeof value !== 'object' || value === null) && typeof value !== 'function') {
      return undefined;
    }
    value = Reflect.get(value, key);
  }
  return value;
}

function formatIssueValue(value: unknown): string {
  let rendered: string;
  try {
    rendered = JSON.stringify(value) ?? String(value);
  } catch {
    rendered = String(value);
  }
  return rendered.length <= 48 ? rendered : `${rendered.slice(0, 45)}...`;
}

function describePlanRootIssue(
  args: unknown,
  issue: z.ZodError['issues'][number],
): string | undefined {
  if (issue.code === 'invalid_type') {
    const hasPlan =
      typeof args === 'object' &&
      args !== null &&
      Object.prototype.hasOwnProperty.call(args, 'plan');
    return hasPlan ? '"plan" must be an array.' : 'missing "plan".';
  }
  if (issue.code === 'too_big') {
    const plan = valueAtPath(args, issue.path);
    const count = Array.isArray(plan) ? plan.length : issue.maximum;
    return `${count} steps; the limit is ${issue.maximum}.`;
  }
  if (issue.code === 'too_small') {
    const plan = valueAtPath(args, issue.path);
    const count = Array.isArray(plan) ? plan.length : issue.minimum;
    return `${count} steps; the minimum is ${issue.minimum}.`;
  }
  return undefined;
}

function describePlanStepIssue(
  args: unknown,
  issue: z.ZodError['issues'][number],
  index: number,
): string | undefined {
  const step = valueAtPath(args, issue.path);
  if (issue.code === 'too_big' && typeof step === 'string') {
    return `plan[${index}].step is ${step.length} characters; the limit is ${issue.maximum}.`;
  }
  if (issue.code === 'too_small' && typeof step === 'string') {
    return `plan[${index}].step is ${step.length} characters; the minimum is ${issue.minimum}.`;
  }
  if (issue.code === 'invalid_type') {
    return step === undefined
      ? `plan[${index}] is missing "step".`
      : `plan[${index}].step must be a string.`;
  }
  return undefined;
}

function describePlanStatusIssue(
  args: unknown,
  issue: z.ZodError['issues'][number],
  index: number,
): string | undefined {
  if (issue.code === 'invalid_value') {
    const value = formatIssueValue(valueAtPath(args, issue.path));
    return `plan[${index}].status ${value} is invalid; use pending, in_progress, or completed.`;
  }
  if (issue.code === 'invalid_type') {
    return `plan[${index}] is missing "status" or its value is not a string.`;
  }
  return undefined;
}

function describePlanIssue(args: unknown, issue: z.ZodError['issues'][number]): string | undefined {
  const [root, index, field] = issue.path;

  if (root === 'plan' && issue.path.length === 1) {
    return describePlanRootIssue(args, issue);
  }
  if (root === 'plan' && typeof index === 'number' && field === 'step') {
    return describePlanStepIssue(args, issue, index);
  }
  if (root === 'plan' && typeof index === 'number' && field === 'status') {
    return describePlanStatusIssue(args, issue, index);
  }
  if (issue.code === 'unrecognized_keys') {
    const key = issue.keys[0];
    if (key !== undefined) {
      const location =
        root === 'plan' && typeof index === 'number' ? ` at plan[${index}]` : ' at the top level';
      return `unexpected field ${JSON.stringify(key)}${location}.`;
    }
  }
  return undefined;
}

function formatPlanRefusal(reason: string | undefined): string {
  const detail = reason ?? 'arguments do not match the update_plan schema.';
  const suffix = ` ${PLAN_RETRY_RULE}`;
  const detailLimit = PLAN_REFUSAL_MAX_CHARS - PLAN_REFUSAL_PREFIX.length - suffix.length;
  const boundedDetail =
    detail.length <= detailLimit ? detail : `${detail.slice(0, Math.max(0, detailLimit - 3))}...`;
  return `${PLAN_REFUSAL_PREFIX}${boundedDetail}${suffix}`;
}

/**
 * Field-level refusal for `update_plan`: its entries are objects the generic
 * checks cannot see, and the keys are the ones the tool takes now — `plan`,
 * `step` and `status`. A call still written with `items`/`text` never gets
 * here: the retired-shape table in `argumentAliases.ts` refuses it whole.
 */
export function updatePlanFieldError(args: Record<string, unknown>): string | undefined {
  const allowedTopLevel = new Set(['plan', 'explanation']);
  const unexpectedTopLevel = Object.keys(args).find((key) => !allowedTopLevel.has(key));
  if (unexpectedTopLevel) {
    return `Error: update_plan has unexpected top-level field "${unexpectedTopLevel}"; remove it.`;
  }
  if (args['plan'] === undefined) {
    return 'Error: update_plan is missing required "plan" at the top level.';
  }
  if (!Array.isArray(args['plan'])) return undefined;
  for (const [index, item] of args['plan'].entries()) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
    const entry = Object.fromEntries(Object.entries(item));
    const unexpected = Object.keys(entry).find((key) => key !== 'step' && key !== 'status');
    if (unexpected) {
      return `Error: update_plan has unexpected field "${unexpected}" at plan[${index}]; remove it.`;
    }
    const missing = ['step', 'status'].filter((key) => entry[key] === undefined);
    if (missing.length > 0) {
      return `Error: update_plan is missing required field${missing.length > 1 ? 's' : ''} ${missing.map((key) => `"${key}"`).join(', ')} at plan[${index}].`;
    }
  }
  return undefined;
}

/**
 * How to treat a plan, delivered WITH the plan.
 *
 * These rules lived in the workspace's FORGE.md, which means they sat in the
 * system prompt of every request — 378 tokens on every conversation, including
 * the majority that never record a plan at all. They are only ever actionable
 * when a plan exists, so they ride along with it.
 *
 * The tail, specifically, and never a conditional block at the head: making
 * system-prompt content appear when `update_plan` first fires would invalidate
 * the whole KV cache mid-conversation, which is the failure
 * docs/plans/PROMPT_PREFIX_STABILITY_PLAN.md measured at 4971 re-evaluated
 * tokens for a single changed line. `renderUserTerminalCommands` in
 * turnContext.ts already pairs its guidance with its data the same way.
 *
 * Deterministic and constant, so it costs no cache churn between rounds.
 */
export const PLAN_GUIDANCE =
  "The plan above is your record of this task's requirements. Conversation " +
  'summaries, tool-limit continuations, and test failures do not replace it: ' +
  're-read it after any compaction or forced continuation and before declaring ' +
  'the work done. Keep it current — when an item turns out to be wrong, change ' +
  'it with update_plan instead of working around it. ' +
  'If the user says the task is finished or no longer needed, mark the remaining items completed. ' +
  'A requirement the user gave ' +
  'is not overridden by the shape of existing code: when it calls for a different ' +
  'lifetime, ordering, error boundary, or ownership model, restructure the code ' +
  'and test that distinction directly. A green test suite is not proof of ' +
  'conformance — check every requirement and edge case, including the failure ' +
  'paths, against a test or a named manual step.';

/** Smaller frozen context when the same full plan is already visible above. */
export const PLAN_UNCHANGED_NOTE =
  'Task plan: unchanged since the last full copy above (re-read it there).';

export function makeUpdatePlanTool(): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'update_plan',
        description:
          'Record the task plan for this conversation. Send the COMPLETE plan every time — it replaces the previous one. ' +
          'Mark a step completed as soon as you finish it: this ledger is the only record that survives a context compaction, ' +
          'so an unmarked step is work a resumed turn will do again.',
        parameters: {
          type: 'object',
          properties: {
            plan: {
              type: 'array',
              minItems: 1,
              maxItems: PLAN_MAX_ITEMS,
              description: 'The complete task list, in order. Replaces any previous plan.',
              items: {
                type: 'object',
                properties: {
                  step: {
                    type: 'string',
                    minLength: 1,
                    maxLength: PLAN_ITEM_MAX_CHARS,
                    description: 'What the task is, in one short line.',
                  },
                  status: {
                    type: 'string',
                    enum: ['pending', 'in_progress', 'completed'],
                    description:
                      'Exactly one step should be "in_progress" at a time. Plans are per chat: ' +
                      'other chats and lanes keep their own, so this rule covers only this chat.',
                  },
                },
                required: ['step', 'status'],
                additionalProperties: false,
              },
            },
            explanation: {
              type: 'string',
              description: 'Why the plan changed. Echoed back to you; not stored.',
            },
          },
          required: ['plan'],
          additionalProperties: false,
        },
      },
    },
    permission: 'read',
    // Writes no file and spawns nothing, so a confirmation gate would only tax
    // the one habit this feature depends on the model keeping up.
    autoApprove: true,
    handler: async (args, context) => {
      const parsed = argsSchema.safeParse(args);
      if (!parsed.success) {
        // Report the first Zod issue in a bounded form so the model can repair
        // the actual problem without receiving a Zod dump.
        return formatPlanRefusal(describePlanIssue(args, parsed.error.issues[0]));
      }
      if (!context?.setPlan) {
        return 'Error: update_plan is unavailable outside a conversation turn.';
      }
      // One-way mapping at the tool boundary (note D): the model's words become
      // the stored `PlanItem` here and nowhere else downstream.
      const items: PlanItem[] = parsed.data.plan.map((entry) => ({
        text: entry.step,
        status: STATUS_TO_STORED[entry.status],
      }));
      context.setPlan(items);
      // The result is model-facing, so it answers in the words the tool takes.
      const completed = items.filter((item) => item.status === 'done').length;
      const echo = parsed.data.explanation ? ` Explanation: ${parsed.data.explanation}` : '';
      if (isPlanFinished(items)) {
        return (
          `Plan recorded: all ${items.length} items completed. Forge stops showing it ` +
          `from the next turn. If more work comes, start a new plan with update_plan.${echo}`
        );
      }
      return `Plan recorded: ${items.length} items, ${completed} completed.${echo}`;
    },
  };
}

/**
 * Full rendering size of the largest schema-valid plan. The header and longest
 * status marker come from the same values used by renderPlan; this cap only
 * truncates a corrupted or hand-edited session that bypassed the plan schema.
 */
const PLAN_LONGEST_STATUS_MARK_CHARS = Math.max(
  ...Object.values(PLAN_STATUS_MARKS).map((mark) => mark.length),
);
export const PLAN_RENDER_MAX_CHARS =
  PLAN_RENDER_HEADER.length +
  PLAN_MAX_ITEMS *
    ('- '.length + PLAN_LONGEST_STATUS_MARK_CHARS + ': '.length + PLAN_ITEM_MAX_CHARS) +
  PLAN_MAX_ITEMS;
