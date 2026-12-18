import { describe, expect, it } from 'vitest';
import { createTestToolRegistry } from '../support/testToolRegistry';
import { MediaConfigSchema } from '../../src/config/mediaSchema';
import { parseMusicArgs } from '../../src/tools/media/generateMusicGuards';
import { MUSIC_DEFINITION } from '../../src/tools/media/generateMusicSchema';
import type { RegisteredTool } from '../../src/tools/ToolRegistry';

/**
 * Plan 2026-12-18 rev 5, Fix 3: a bare JSON number naming a string enum value
 * (`generate_music time_signature: 4`) is coerced to the string before the
 * declared-type check refuses it; the handler's `enumArg` then receives `"4"`.
 */
const registry = createTestToolRegistry();

function makeEnumTool(
  properties: Record<string, unknown>,
  handler: (args: Record<string, unknown>) => string = () => 'ran',
): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'enum_probe',
        description: 'test tool',
        parameters: { type: 'object', properties, required: [] },
      },
    },
    permission: 'read',
    handler: async (args) => handler(args),
  };
}

describe('ToolRegistry: numeric enum coercion', () => {
  it('rewrites a number naming a string enum value into that string in place', () => {
    const tool = makeEnumTool({ time_signature: { type: 'string', enum: ['2', '3', '4', '6'] } });
    const args: Record<string, unknown> = { time_signature: 4 };
    expect(registry.invalidArgs(tool, args)).toBeUndefined();
    expect(args.time_signature).toBe('4');
  });

  it('rewrites for a union type that contains string', () => {
    const tool = makeEnumTool({
      mode: { type: ['string', 'number'], enum: ['1', '2'] },
    });
    const args: Record<string, unknown> = { mode: 2 };
    expect(registry.invalidArgs(tool, args)).toBeUndefined();
    expect(args.mode).toBe('2');
  });

  it('refuses a number outside the enum as before', () => {
    const tool = makeEnumTool({ time_signature: { type: 'string', enum: ['2', '3', '4', '6'] } });
    const args: Record<string, unknown> = { time_signature: 7 };
    expect(registry.invalidArgs(tool, args)).toMatch(
      /"time_signature" must be a JSON string, not a number/u,
    );
    expect(args.time_signature).toBe(7);
  });

  it('leaves a non-enum string property and a non-finite number unchanged', () => {
    const tool = makeEnumTool({
      key: { type: 'string' },
      time_signature: { type: 'string', enum: ['2', '3', '4', '6'] },
    });
    expect(registry.invalidArgs(tool, { key: 4 })).toMatch(
      /"key" must be a JSON string, not a number/u,
    );
    // NaN is not finite, so it stays an un-coerced refusal.
    const args: Record<string, unknown> = { time_signature: Number.NaN };
    expect(registry.invalidArgs(tool, args)).toMatch(/not a number/u);
    expect(Number.isNaN(args.time_signature as number)).toBe(true);
  });

  it('keeps a boolean coerced before the enum coercion, and a string enum value as-is', () => {
    const tool = makeEnumTool({
      enabled: { type: 'boolean' },
      time_signature: { type: 'string', enum: ['2', '3', '4', '6'] },
    });
    const args: Record<string, unknown> = { enabled: 'true', time_signature: '6' };
    expect(registry.invalidArgs(tool, args)).toBeUndefined();
    expect(args.enabled).toBe(true);
    expect(args.time_signature).toBe('6');
  });
});

/** The real `generate_music` definition and name, with a handler that runs the
 *  real `parseMusicArgs` -> `enumArg` path (no render starts). */
function musicEnumProbe(): RegisteredTool {
  const media = MediaConfigSchema.parse({ enabled: true });
  return {
    definition: MUSIC_DEFINITION,
    permission: 'read',
    handler: async (args) => parseMusicArgs(args, media).timeSignature ?? '(none)',
  };
}

describe('generate_music: time_signature number reaches enumArg through invalidArgs', () => {
  const musicTool = musicEnumProbe();

  it('coerces time_signature: 4 to "4" and enumArg accepts it', async () => {
    const args: Record<string, unknown> = { lyrics: 'none', style: 'Folk.', time_signature: 4 };
    expect(registry.invalidArgs(musicTool, args)).toBeUndefined();
    expect(args.time_signature).toBe('4');
    await expect(musicTool.handler(args, { beforeMutate: () => {} })).resolves.toBe('4');
  });

  it('still refuses time_signature: 7 with the type error', () => {
    expect(
      registry.invalidArgs(musicTool, { lyrics: 'none', style: 'Folk.', time_signature: 7 }),
    ).toBe(
      'Error: generate_music: "time_signature" must be a JSON string, not a number. ' +
        'Resend the call with time_signature as "text".',
    );
  });

  it('still refuses a non-enum string property sent as a number', () => {
    expect(
      registry.invalidArgs(musicTool, { lyrics: 'none', style: 42, time_signature: 4 }),
    ).toMatch(/"style" must be a JSON string, not a number/u);
  });
});
