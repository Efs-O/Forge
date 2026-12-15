/**
 * The host-side schema for `MonitorPanelToHost`: everything the Monitor page can
 * send (start, Clear, the picker's choice, its layout), checked before
 * `onDidReceiveMessage` acts on it.
 *
 * The union stays in `monitorTypes.ts` for the panel's own typing; this is the
 * runtime half, pinned to it both ways like the sidebar's.
 */
import { z } from 'zod';
import type { UnionMatchesSchema } from '../util/webviewMessageBoundary';
import type { MonitorPanelToHost } from './monitorTypes';

export const monitorPanelToHostSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready') }),
  z.object({ type: z.literal('monitorClear') }),
  z.object({ type: z.literal('pick'), model: z.string().nullable() }),
  z.object({
    type: z.literal('monitorLayout'),
    layout: z.object({
      cardOrder: z.array(z.string()).nullable(),
      hiddenCards: z.array(z.string()).nullable(),
      gpu: z.string().nullable(),
    }),
  }),
]) satisfies z.ZodType<MonitorPanelToHost>;

/**
 * Compile-time assertion, not a value anyone reads: assigning `true` fails to
 * type-check the moment the schema stops matching the hand-written type.
 *
 * @public knip: kept exported so `noUnusedLocals` does not delete the check.
 */
export const monitorPanelToHostMatchesSchema: UnionMatchesSchema<
  MonitorPanelToHost,
  z.infer<typeof monitorPanelToHostSchema>
> = true;
