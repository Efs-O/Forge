import type { ChatMessage, ToolCall } from '../llm/types';
import { isJsonObject, parseJson } from '../tools/jsonInput';

interface ToolRoundRecord {
  call: string;
  result: string;
  mutating: boolean;
}

interface FailedToolStreak {
  tool: string;
  path: string;
  count: number;
}

/** Read-only investigation can legitimately repeat a search while auditing. */
const IDENTICAL_READ_ONLY_ROUNDS = 6;
const ALTERNATING_READ_ONLY_ROUNDS = 10;

export class ToolLoopDetectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolLoopDetectedError';
  }
}

/**
 * Consecutive loop-guard stops absorbed by an automatic corrective nudge
 * before the turn actually ends. Bounded at 2: a stop nobody is watching
 * (a job, a sleeping remote user) should get a couple of chances to
 * self-correct rather than dying on the first detection, but a third stop
 * after two nudges means the nudges did not work and the turn must still
 * end — an unbounded retry would burn the exact budget this guard exists
 * to protect.
 */
export const MAX_LOOP_RECOVERIES = 2;

/** User-role nudge sent when a loop-guard stop is retried automatically instead of ending the turn. */
export function loopRecoveryNudge(reason: string, attemptsLeft: number): string {
  return (
    `${reason} The turn continues (${attemptsLeft} more automatic ` +
    `${attemptsLeft === 1 ? 'retry' : 'retries'} left after this). Your next step can't be that ` +
    'same call again — you already have its result. Take the step that moves the task forward.'
  );
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, canonicalize(entry)]),
    );
  }
  return value;
}

function canonicalArguments(raw: string): string {
  const parsed = parseJson(raw);
  return parsed.ok ? JSON.stringify(canonicalize(parsed.value)) : raw.trim();
}

function callFingerprint(calls: ToolCall[]): string {
  return calls
    .map((call) => `${call.function.name}:${canonicalArguments(call.function.arguments)}`)
    .join('|');
}

function resultFingerprint(messages: ChatMessage[]): string {
  return messages
    .filter((message) => message.role === 'tool')
    .map((message) => `${message.name ?? ''}:${String(message.content ?? '')}`)
    .join('|');
}

/** Detects exact and alternating no-progress tool cycles across completion rounds. */
export class ToolLoopGuard {
  private readonly records: ToolRoundRecord[] = [];
  private failedToolStreak: FailedToolStreak | undefined;

  afterRound(
    calls: ToolCall[],
    resultMessages: ChatMessage[],
    isMutatingTool?: (name: string) => boolean,
  ): boolean {
    const mutating = calls.some((call) => isMutatingTool?.(call.function.name));
    this.records.push({
      call: callFingerprint(calls),
      result: resultFingerprint(resultMessages),
      mutating,
    });
    const length = this.records.length;
    const last = this.records[length - 1];
    if (
      length >= IDENTICAL_READ_ONLY_ROUNDS &&
      this.records
        .slice(-IDENTICAL_READ_ONLY_ROUNDS)
        .every(
          (record) =>
            !record.mutating && record.call === last?.call && record.result === last?.result,
        )
    ) {
      throw new ToolLoopDetectedError('Forge: repeated tool call produced no progress.');
    }
    if (length >= ALTERNATING_READ_ONLY_ROUNDS) {
      const cycle = this.records.slice(-ALTERNATING_READ_ONLY_ROUNDS);
      const left = cycle[0];
      const right = cycle[1];
      if (
        left &&
        right &&
        cycle.every((record) => !record.mutating) &&
        cycle.every((record, index) => {
          const expected = index % 2 === 0 ? left : right;
          return record.call === expected.call && record.result === expected.result;
        })
      ) {
        throw new ToolLoopDetectedError('Forge: alternating tool-call cycle produced no progress.');
      }
    }

    // After the throws: a persistent identical failure must still end the turn.
    const failure = this.warnOnRepeatedFailure(calls, resultMessages);
    if (failure.tracked) return failure.warned;
    if (mutating) return false;
    const earlier = this.records.findIndex(
      (record, index) =>
        index < length - 1 &&
        !record.mutating &&
        record.call === last?.call &&
        record.result === last?.result,
    );
    if (earlier < 0) return false;
    const prefix =
      `[Forge warning: this read-only tool call and result repeat round ${earlier + 1}. ` +
      'Act on the result you already have or change approach.]\n';
    for (const message of resultMessages) {
      if (message.role !== 'tool' || typeof message.content !== 'string') continue;
      message.content = `${prefix}${message.content}`;
    }
    return true;
  }

  private warnOnRepeatedFailure(
    calls: ToolCall[],
    resultMessages: ChatMessage[],
  ): { tracked: boolean; warned: boolean } {
    const toolResults = resultMessages.filter(
      (message) => message.role === 'tool' && typeof message.content === 'string',
    );
    let tracked = false;
    let warned = false;
    for (const [index, call] of calls.entries()) {
      const result =
        toolResults.find((message) => message.tool_call_id === call.id) ?? toolResults[index];
      const path = this.pathArgument(call);
      if (
        !result ||
        path === undefined ||
        typeof result.content !== 'string' ||
        !result.content.startsWith('Error:')
      ) {
        this.failedToolStreak = undefined;
        continue;
      }
      tracked = true;
      const previous = this.failedToolStreak;
      const count =
        previous?.tool === call.function.name && previous.path === path ? previous.count + 1 : 1;
      this.failedToolStreak = { tool: call.function.name, path, count };
      if (count < 3) continue;
      result.content =
        `[Forge warning: ${count} failed ${call.function.name} calls in a row on ${path}. ` +
        'Read the error: it says what is wrong. Change the arguments or stop.]\n' +
        result.content;
      warned = true;
    }
    return { tracked, warned };
  }

  private pathArgument(call: ToolCall): string | undefined {
    const parsed = parseJson(call.function.arguments);
    if (!parsed.ok || !isJsonObject(parsed.value)) return undefined;
    const target = parsed.value['path'] ?? parsed.value['file_path'];
    return typeof target === 'string' ? target : undefined;
  }
}
