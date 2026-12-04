/** Open or reuse one discussion chat per job; seed only newly created chats with bounded context.
 * Persist the conversation id. Rethrow chat-cap refusal rather than create a duplicate chat.
 */

import type { JobStore } from './JobStore';
import type { JobFile, RunRow } from './jobSchema';
import { ChatCapacityError } from '../sidebar/ForgeHostFacade';
import type { HostConversations, HostSending } from '../sidebar/hostFacadeRoles';
import { getLogger } from '../util/logger';

/** The result of opening a job's discuss chat. */
export interface DiscussResult {
  /** The conversation id the discussion is in (existing or newly created). */
  conversationId: string;
  /** True when a new conversation was created; false when the existing one was reused. */
  created: boolean;
}

interface JobConversationHost {
  restoreConversation(
    ...args: Parameters<HostConversations['restoreConversation']>
  ): Promise<unknown>;
  createConversation(
    ...args: Parameters<HostConversations['createConversation']>
  ): Promise<{ id: string }>;
}

export interface JobDiscussionHost extends JobConversationHost {
  send(...args: Parameters<HostSending['send']>): Promise<unknown>;
}

/**
 * Restore the job's existing conversation, or create a new one when the stored
 * id no longer resolves. Shared by {@link openDiscussChat} and the agent-task
 * runner (phase 3) so the restore-or-create fallback can never diverge between
 * the two entry points. Persists the id so the next entry point reuses the chat.
 *
 * Only an id that cannot be resolved justifies a replacement. `ChatCapacityError`
 * means the chat is fine and there is simply no room to open it, so it is
 * rethrown untouched: `state.conversation_id` keeps pointing at the job's real
 * chat and no new chat is created.
 */
export async function resolveJobConversation(
  host: JobConversationHost,
  store: JobStore,
  jobFile: JobFile,
  activate: boolean,
): Promise<DiscussResult> {
  const { job, state } = jobFile;
  let conversationId: string | null = state.conversation_id;
  let created = false;
  if (conversationId) {
    try {
      await host.restoreConversation(conversationId, { activate });
    } catch (err) {
      if (err instanceof ChatCapacityError) throw err;
      // The conversation no longer exists; fall through and create a new one.
      getLogger().warn(
        `[jobs] job "${job.id}": its chat ${conversationId} could not be restored ` +
          `(${String(err)}); opening a new one.`,
      );
      conversationId = null;
    }
  }
  if (!conversationId) {
    const newConversation = await host.createConversation({ activate });
    conversationId = newConversation.id;
    created = true;
  }
  // Persist the conversation id so the next entry point reuses the same chat.
  // patchState reads and writes with no await between them, so a run that
  // finishes in the meantime is not clobbered (the lost-update race a
  // load-then-saveState pair has).
  store.patchState(job.id, { conversation_id: conversationId });
  return { conversationId, created };
}

/** Open or reuse the job discussion; activate only when requested by the caller.
 * Seed only new chats, and refuse while `task_run` is set or the chat cap is full.
 */
export async function openDiscussChat(
  host: JobDiscussionHost,
  store: JobStore,
  jobFile: JobFile,
  activate: boolean,
): Promise<DiscussResult> {
  const { job, state } = jobFile;
  if (state.task_run) {
    throw new Error(
      `Job "${job.name}" is running; its chat shows the turn live. ` +
        'Try again once it finishes.',
    );
  }
  const { conversationId, created } = await resolveJobConversation(host, store, jobFile, activate);
  if (created) {
    const seed = buildDiscussSeed(jobFile, await store.readRuns(job.id));
    await host.send(conversationId, seed);
  }
  return { conversationId, created };
}

/** Build the discuss-chat seed (B.6): the job, last 10 run rows, last observation. */
export function buildDiscussSeed(jobFile: JobFile, runs: RunRow[]): string {
  const { job, state } = jobFile;
  const recent = runs.slice(-10);
  const runLines = recent.length
    ? recent.map(
        (row) =>
          `- ${new Date(row.at).toLocaleString()}: ${row.outcome}` +
          `${row.changed ? ' (changed)' : ''}${row.late ? ' (late)' : ''} — ${row.summary}`,
      )
    : ['(no runs yet)'];
  const parts = [
    `Job "${job.name}" [${job.id}]`,
    '',
    'Definition:',
    JSON.stringify(job, null, 2),
    '',
    `Last observation: ${state.last_observation ?? '(none yet)'}`,
    '',
    `Last ${recent.length} run(s):`,
    ...runLines,
    '',
    'The user wants to discuss this job.',
  ];
  let seed = parts.join('\n');
  if (seed.length > 4000) {
    const tail = '\n\nThe user wants to discuss this job.';
    seed = parts.join('\n').slice(0, 4000 - tail.length) + tail;
  }
  return seed;
}
