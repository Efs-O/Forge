/**
 * What the missing-config setup screen may ask the host to do, and the schema
 * that checks it.
 *
 * The screen is a hand-written HTML string in `SetupMode.ts`, not the React
 * webview, so nothing here is imported across the bridge — but its buttons post
 * through the same `onDidReceiveMessage` every other panel trusts blindly, so it
 * gets the same boundary. `wizard` opens the setup wizard; `agent` hands setup
 * to a CLI agent.
 */
import { z } from 'zod';
import type { UnionMatchesSchema } from '../util/webviewMessageBoundary';

export type SetupPlaceholderToHost = { type: 'wizard' } | { type: 'agent' };

export const setupPlaceholderToHostSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('wizard') }),
  z.object({ type: z.literal('agent') }),
]) satisfies z.ZodType<SetupPlaceholderToHost>;

/**
 * Compile-time assertion, not a value anyone reads: assigning `true` fails to
 * type-check the moment the schema stops matching the hand-written type.
 *
 * @public knip: kept exported so `noUnusedLocals` does not delete the check.
 */
export const setupPlaceholderToHostMatchesSchema: UnionMatchesSchema<
  SetupPlaceholderToHost,
  z.infer<typeof setupPlaceholderToHostSchema>
> = true;
