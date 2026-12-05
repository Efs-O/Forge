/**
 * The host-side schema for `MonitorPanelToHost`: the two things the Monitor
 * page can ask for, checked before `onDidReceiveMessage` starts or clears the
 * pollers.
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
]) satisfies z.ZodType<MonitorPanelToHost>;

export const monitorPanelToHostMatchesSchema: UnionMatchesSchema<
  MonitorPanelToHost,
  z.infer<typeof monitorPanelToHostSchema>
> = true;
