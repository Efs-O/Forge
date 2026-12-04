import type { CheckContext, CheckResult } from './checkTypes';
import type { HfDiscussionCheck } from '../jobSchema';
import { z } from 'zod';
import { parseJsonValue } from '../../tools/jsonInput';

/**
 * `hf_discussion`: watch a Hugging Face discussion thread (a model, dataset or
 * space discussion or PR). One gated, ETag-cached fetch of the public API; a
 * new comment, a status change (open/closed/merged) or any other new event is
 * a change; an edit to an existing comment is not. Lets an `agent_task` read the thread only on days
 * it moved, instead of running a model turn daily to find nothing.
 *
 * The observation is a stable JSON string of the status, event count and the
 * newest event (who, when, a bounded excerpt) — enough for the agent's prompt
 * to say what moved without refetching blind.
 */

/** A bounded excerpt, so a long comment cannot blow the run log or the prompt. */
const MAX_EXCERPT_CHARS = 300;

const API_SEGMENT: Record<HfDiscussionCheck['repo_type'], string> = {
  model: 'models',
  dataset: 'datasets',
  space: 'spaces',
};

/** One discussion event as far as this check reads it: every field stays
 *  `unknown`, because the API's shape is undocumented here and each field is
 *  still read through a `typeof` check rather than trusted. */
const hfEventSchema = z
  .object({
    id: z.unknown().optional(),
    type: z.unknown().optional(),
    createdAt: z.unknown().optional(),
    author: z.object({ name: z.unknown().optional() }).passthrough().optional(),
    data: z
      .object({
        latest: z.object({ raw: z.unknown().optional() }).passthrough().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

/** A discussion thread, or the API's error body: the fields this check looks
 *  at, each `unknown` until it is checked. */
const hfDiscussionSchema = z
  .object({
    status: z.unknown().optional(),
    title: z.unknown().optional(),
    events: z.array(hfEventSchema).optional(),
    error: z.unknown().optional(),
  })
  .passthrough();

/** The three fields that decide "did this thread move", read back out of the
 *  observation this check wrote. */
const observationKeySchema = z
  .object({
    status: z.string().optional(),
    events: z.number().optional(),
    last_event: z.object({ id: z.string().optional() }).passthrough().optional(),
  })
  .passthrough();

export async function hfDiscussionCheck(
  check: HfDiscussionCheck,
  lastObservation: string | null,
  ctx: CheckContext,
): Promise<CheckResult> {
  // A check built directly (not through the schema) has no repo_type; the
  // schema default is `model`.
  const segment = API_SEGMENT[check.repo_type ?? 'model'];
  const url = `https://huggingface.co/api/${segment}/${check.repo}/discussions/${check.discussion_number}`;
  const result = await ctx.fetch(url);

  const checkedThread = hfDiscussionSchema.safeParse(parseJsonValue(result.body));
  if (!checkedThread.success)
    throw new Error(
      `Forge: could not read discussion ${check.discussion_number} in ${check.repo}: the response is not a discussion object`,
    );
  const thread = checkedThread.data;
  if (typeof thread.status !== 'string' || thread.events === undefined) {
    throw new Error(
      `Forge: could not read discussion ${check.discussion_number} in ${check.repo}: ${
        typeof thread.error === 'string' ? thread.error : 'no status/events in response'
      }`,
    );
  }
  const events = thread.events;
  const last = events.at(-1);
  const lastEvent = last
    ? {
        id: typeof last.id === 'string' ? last.id : '',
        type: typeof last.type === 'string' ? last.type : 'unknown',
        author: typeof last.author?.name === 'string' ? last.author.name : 'unknown',
        at: typeof last.createdAt === 'string' ? last.createdAt : '',
        excerpt:
          typeof last.data?.latest?.raw === 'string'
            ? last.data.latest.raw.slice(0, MAX_EXCERPT_CHARS)
            : '',
      }
    : null;
  const observation = JSON.stringify({
    status: thread.status,
    title: typeof thread.title === 'string' ? thread.title : '',
    events: events.length,
    last_event: lastEvent,
  });
  // The first run only records a baseline; it never reports "changed" (B.2).
  // Compare the structural fields, not the excerpt: an edit to the newest
  // comment rewrites its text but is not new activity.
  const key = (obs: string): string => {
    const o = observationKeySchema.parse(parseJsonValue(obs));
    return `${o.status}|${o.events}|${o.last_event?.id ?? ''}`;
  };
  const changed = lastObservation !== null && key(observation) !== key(lastObservation);
  const when = lastEvent
    ? `, last ${lastEvent.type} by ${lastEvent.author} at ${lastEvent.at}`
    : '';
  return {
    observation,
    changed,
    summary: `discussion #${check.discussion_number} is ${thread.status}, ${events.length} events${when}`,
  };
}
