import { z } from 'zod';
import type { InboxMessageOptions } from '../agentMesh/bus/agentInbox';
import { AgentRouteHttpError, type AgentRouteFields } from './agentRouteFields';

/** The one contract every bus conversation id has to meet, whether it comes
 *  from `--to` on a message, `origin_conversation`, `send-file` or a read
 *  route's `conversation_id`. The character class is the set `forge.sh` already
 *  checks before it puts an id in a query string, so the shell can never send
 *  an id this server would refuse; a hand-built HTTP request that does gets a
 *  400 naming the field instead of a 404 for a chat that never existed. */
export const ConversationIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._-]+$/u, 'must be 1-128 chars: letters, digits, . _ -');

/** A `--new` chat's name, as short as a tab's and shorter than `deriveTitle`'s
 *  160: it travels in a query string, and the window that opens the chat applies
 *  it before its own title would. One number, so a caller that builds a name can
 *  cut it to exactly what this route will accept. */
export const BUS_CHAT_TITLE_LIMIT = 80;

const TitleSchema = z.string().trim().min(1).max(BUS_CHAT_TITLE_LIMIT);

const AgentMessageOptionsSchema = z
  .object({
    model: z.string().trim().min(1).optional(),
    title: TitleSchema.optional(),
    folder: z.string().trim().min(1).max(4096).optional(),
    new_chat: z.boolean().optional(),
    conversation_id: ConversationIdSchema.optional(),
    to_running: z.boolean().optional(),
    unattended: z.boolean().optional(),
    job_id: z.string().min(1).max(200).optional(),
    job_name: z.string().min(1).max(200).optional(),
    wait_for_admission: z.boolean().optional(),
    collect: z.boolean().optional(),
  })
  .refine(
    (options) =>
      !(options.conversation_id && options.to_running) &&
      !(options.new_chat && (options.conversation_id || options.to_running)),
    'choose one Forge chat target; new_chat cannot be combined with a target',
  );

function zodMessage(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join('.') || 'message'}: ${issue.message}`)
    .join('; ');
}

/** `wait_for_admission` arrives as a query string, and unlike the three flags
 *  `agentRouteFields` coerces it is read strictly here: a sender that means
 *  "hold your answer until I know whether the turn started" has to say `true`
 *  or `false`, because a value this window could not read would quietly mean
 *  the old immediate acceptance — the very answer that was read as proof. */
function readWaitForAdmission(fields: AgentRouteFields): boolean | undefined {
  const raw = fields['wait_for_admission'];
  if (raw === undefined) return undefined;
  if (raw === 'true' || raw === true) return true;
  if (raw === 'false' || raw === false) return false;
  throw new AgentRouteHttpError(400, 'wait_for_admission must be true or false');
}

function readCollect(fields: AgentRouteFields): boolean | undefined {
  const raw = fields['collect'];
  if (raw === undefined) return undefined;
  if (raw === 'true' || raw === '1' || raw === true) return true;
  if (raw === 'false' || raw === '0' || raw === false) return false;
  throw new AgentRouteHttpError(400, 'collect must be true or false');
}

/** Parse and normalize Forge-chat targeting fields from /agent/message. */
export function parseAgentMessageOptions(fields: AgentRouteFields): InboxMessageOptions {
  if (
    fields['unattended'] !== true &&
    (fields['job_id'] !== undefined || fields['job_name'] !== undefined)
  ) {
    throw new AgentRouteHttpError(
      400,
      'job_id and job_name are only accepted with unattended=true',
    );
  }
  const waitForAdmission = readWaitForAdmission(fields);
  const collect = readCollect(fields);
  const parsed = AgentMessageOptionsSchema.safeParse({
    model: fields['model'],
    title: fields['title'],
    folder: fields['folder'],
    new_chat: fields['new_chat'],
    conversation_id: fields['conversation_id'],
    to_running: fields['to_running'],
    unattended: fields['unattended'],
    job_id: fields['job_id'],
    job_name: fields['job_name'],
    wait_for_admission: waitForAdmission,
    collect,
  });
  if (!parsed.success) throw new AgentRouteHttpError(400, zodMessage(parsed.error));
  return {
    ...(parsed.data.model !== undefined ? { model: parsed.data.model } : {}),
    ...(parsed.data.title !== undefined ? { title: parsed.data.title } : {}),
    ...(parsed.data.folder !== undefined ? { folder: parsed.data.folder } : {}),
    ...(parsed.data.new_chat !== undefined ? { newChat: parsed.data.new_chat } : {}),
    ...(parsed.data.conversation_id !== undefined
      ? { conversationId: parsed.data.conversation_id }
      : {}),
    ...(parsed.data.to_running !== undefined ? { toRunning: parsed.data.to_running } : {}),
    ...(parsed.data.unattended !== undefined ? { unattended: parsed.data.unattended } : {}),
    ...(parsed.data.job_id !== undefined ? { jobId: parsed.data.job_id } : {}),
    ...(parsed.data.job_name !== undefined ? { jobName: parsed.data.job_name } : {}),
    ...(parsed.data.wait_for_admission !== undefined
      ? { waitForAdmission: parsed.data.wait_for_admission }
      : {}),
    ...(parsed.data.collect !== undefined ? { collect: parsed.data.collect } : {}),
  };
}

/** Parse the origin chat using the same id contract as conversation_id. */
export function parseOriginConversation(fields: AgentRouteFields): string | undefined {
  const raw = fields['origin_conversation'];
  if (raw === undefined) return undefined;
  const parsed = ConversationIdSchema.safeParse(raw);
  if (!parsed.success) {
    throw new AgentRouteHttpError(400, `origin_conversation: ${zodMessage(parsed.error)}`);
  }
  return parsed.data;
}

/** Parse the peer chat that wrote this inbound message. */
export function parseFromConversation(fields: AgentRouteFields): string | undefined {
  const raw = fields['from_conversation'];
  if (raw === undefined) return undefined;
  const parsed = ConversationIdSchema.safeParse(raw);
  if (!parsed.success) {
    throw new AgentRouteHttpError(400, `from_conversation: ${zodMessage(parsed.error)}`);
  }
  return parsed.data;
}

/** A `conversation_id` a read route was handed: absent means "the chat this
 *  session last addressed" and is not an error; present but malformed is a 400
 *  naming the field, so a caller that mistypes an id reads its own answer
 *  instead of a 404 for a chat that never existed. */
export function parseReadConversationId(raw: string | null): string | undefined {
  if (raw === null) return undefined;
  const parsed = ConversationIdSchema.safeParse(raw);
  if (!parsed.success) {
    throw new AgentRouteHttpError(400, `conversation_id: ${zodMessage(parsed.error)}`);
  }
  return parsed.data;
}
