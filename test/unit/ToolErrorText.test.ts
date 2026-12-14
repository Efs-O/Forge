import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  brokenJsonArgumentMismatch,
  parseExternalValue,
  toolErrorText,
} from '../../src/tools/toolErrorText';

describe('toolErrorText enum issues', () => {
  it('names the allowed values and the received value', () => {
    const schema = z.object({ agent: z.enum(['claude', 'codex', 'copilot']) });
    const parsed = schema.safeParse({ agent: 'local' });
    if (parsed.success) throw new Error('Expected the enum value to be rejected.');

    expect(toolErrorText('ask_agent', parsed.error, { agent: 'local' })).toBe(
      'Error: ask_agent agent must be one of "claude", "codex", "copilot"; received "local".',
    );
  });
});

/**
 * The mistake that cost a whole round trip in session 0dd5c224: `apply_line_edits`
 * got an `operations` array one `]` short, so it arrived as a string and the
 * refusal said "must be a JSON array, not a string" — untrue, and the retry was
 * the same broken text. The new sentence names the character it broke at.
 */
describe('brokenJsonArgumentMismatch', () => {
  /** Node's own parse message, so the test does not hard-code its wording. */
  const parseMessage = (value: string): string => {
    try {
      JSON.parse(value);
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    throw new Error(`Expected ${value} not to parse.`);
  };

  it('names the character where a broken array stops parsing', () => {
    const value = '[{"a": ["x"}]';
    const message = parseMessage(value);
    const pos = Number(/at position (\d+)/u.exec(message)?.[1]);
    expect(pos).toBe(11);
    expect(brokenJsonArgumentMismatch('apply_line_edits', 'operations', 'array', value)).toBe(
      'Error: apply_line_edits: "operations" was written as a JSON array but is not valid JSON, ' +
        `so it arrived as a string and nothing ran. The parser stopped at character ${pos}: ` +
        `${message}. The text just before that point is ` +
        `${JSON.stringify('[{"a": ["x"}')}. Check the brackets and quotes there, then resend ` +
        'the call with operations as one valid JSON array.',
    );
  });

  it('names the character where a broken object stops parsing', () => {
    const value = '{"a": 1';
    const message = parseMessage(value);
    const pos = Number(/at position (\d+)/u.exec(message)?.[1]);
    expect(pos).toBe(7);
    expect(brokenJsonArgumentMismatch('manage_jobs', 'definition', 'object', value)).toBe(
      'Error: manage_jobs: "definition" was written as a JSON object but is not valid JSON, ' +
        `so it arrived as a string and nothing ran. The parser stopped at character ${pos}: ` +
        `${message}. The text just before that point is ` +
        `${JSON.stringify('{"a": 1')}. Check the brackets and quotes there, then resend ` +
        'the call with definition as one valid JSON object.',
    );
  });

  it('says only what the parser said when its message carries no position', () => {
    const message = parseMessage('[');
    expect(/at position/u.test(message)).toBe(false);
    expect(brokenJsonArgumentMismatch('apply_line_edits', 'operations', 'array', '[')).toBe(
      'Error: apply_line_edits: "operations" was written as a JSON array but is not valid JSON, ' +
        `so it arrived as a string and nothing ran. The parser said: ${message}. ` +
        'Check the brackets and quotes, then resend the call with operations as one valid JSON array.',
    );
  });

  it('returns undefined for a string that parses, one that is no shape, and a number', () => {
    // A valid stringified array keeps today's refusal: it really is a string.
    expect(
      brokenJsonArgumentMismatch('apply_line_edits', 'operations', 'array', '[1,2]'),
    ).toBeUndefined();
    expect(
      brokenJsonArgumentMismatch('apply_line_edits', 'operations', 'array', 'abc'),
    ).toBeUndefined();
    expect(
      brokenJsonArgumentMismatch('apply_line_edits', 'operations', 'array', 5),
    ).toBeUndefined();
    expect(
      brokenJsonArgumentMismatch('manage_jobs', 'definition', 'object', '{"a":1}'),
    ).toBeUndefined();
    // A field that does not expect a container is none of this function's business.
    expect(brokenJsonArgumentMismatch('read_file', 'end_line', 'integer', '[1]')).toBeUndefined();
  });
});

/**
 * F-15, measured 2026-12-14: `generate_image` with `reference_paths` refused with
 * `generate_image result is missing; the schema wants an object.` while what had
 * actually failed was a poll body from the image server. Dispatch validates the
 * arguments and runs the handler under one try, so an internal parse failure was
 * worded as an argument problem — and pointed at an argument that does not exist,
 * which is exactly what makes a model resend the same call.
 */
describe('an internal parse failure is not an argument failure', () => {
  const statusSchema = z.object({
    result: z.object({ images: z.unknown().exactOptional() }),
  });

  it('names the answer that failed and says the arguments are not the problem', () => {
    let thrown: unknown;
    try {
      parseExternalValue(statusSchema, { result: null }, 'the image server job-status response');
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(z.ZodError);
    // zod's own wording is allowed to move; the sentence around it is pinned.
    const detail = (thrown as z.ZodError).issues
      .map((issue) => `${issue.path.length ? issue.path.join('.') : 'the body'}: ${issue.message}`)
      .join('; ');
    expect(toolErrorText('generate_image', thrown, { prompt: 'a fiddler' })).toBe(
      `Error: generate_image: the image server job-status response did not match the shape ` +
        `this tool expects (${detail}). This is an answer Forge received, not a problem with ` +
        `your arguments, so resending them will not help.`,
    );
  });

  it('does not claim an argument is missing when the argument does not exist', () => {
    let thrown: unknown;
    try {
      parseExternalValue(statusSchema, { result: null }, 'the image server job-status response');
    } catch (error) {
      thrown = error;
    }
    expect(toolErrorText('generate_image', thrown, { prompt: 'a fiddler' })).not.toContain(
      'is missing; the schema wants',
    );
  });

  it('still words an unmarked ZodError as the argument refusal it is', () => {
    const parsed = z.object({ path: z.string() }).safeParse({});
    if (parsed.success) throw new Error('Expected the missing field to be rejected.');
    expect(toolErrorText('send_file', parsed.error, {})).toBe(
      'Error: send_file path is missing; the schema wants a string.',
    );
  });

  it('sums up a long list of issues instead of printing them all', () => {
    const schema = z.object({
      f0: z.string(),
      f1: z.string(),
      f2: z.string(),
      f3: z.string(),
      f4: z.string(),
      f5: z.string(),
      f6: z.string(),
      f7: z.string(),
      f8: z.string(),
      f9: z.string(),
      f10: z.string(),
    });
    const body: Record<string, unknown> = {};
    for (let i = 0; i <= 10; i += 1) body[`f${i}`] = 5;
    let thrown: unknown;
    try {
      parseExternalValue(schema, body, 'the image server job-status response');
    } catch (error) {
      thrown = error;
    }
    const text = toolErrorText('generate_image', thrown, {});
    expect(text).toContain('plus 3 more issue(s)');
    expect(text).toContain('f0:');
    expect(text).not.toContain('f10:');
  });

  it('names the body when the refusal has no field path', () => {
    let thrown: unknown;
    try {
      parseExternalValue(z.string(), 5, 'the image server txt2img response');
    } catch (error) {
      thrown = error;
    }
    expect(toolErrorText('generate_image', thrown, {})).toContain('the body:');
  });
});
