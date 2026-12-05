/**
 * The host-side schema for `ModelManagerPanelToHost`: what the Model Manager
 * panel's message must look like before `handleMessage` acts on it.
 *
 * The union in `messages.ts` stays the contract `webview-ui/src/modelManager`
 * imports; this is the runtime half, and the two are pinned to each other the
 * same way `webviewMessageSchema.ts` pins the sidebar's.
 */
import { z } from 'zod';
import type { UnionMatchesSchema } from '../../util/webviewMessageBoundary';
import type { ModelManagerPanelToHost } from './messages';

export const modelManagerPanelToHostSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready') }),
  z.object({ type: z.literal('refresh') }),
  z.object({
    type: z.literal('editField'),
    modelName: z.string(),
    field: z.string(),
    value: z.unknown(),
  }),
  z.object({ type: z.literal('removeModel'), modelName: z.string() }),
  z.object({
    type: z.literal('purgeModel'),
    modelName: z.string(),
    typedName: z.string(),
  }),
  z.object({ type: z.literal('scanDirectory') }),
  z.object({
    type: z.literal('addScanned'),
    picks: z.array(
      z.object({
        ggufPath: z.string(),
        name: z.string(),
        mmprojPath: z.string().exactOptional(),
      }),
    ),
  }),
  z.object({ type: z.literal('loadAndTry'), modelName: z.string() }),
  z.object({ type: z.literal('revealInExplorer'), modelName: z.string() }),
  z.object({
    type: z.literal('setGroupField'),
    groupName: z.string(),
    field: z.string(),
    value: z.unknown(),
  }),
  z.object({ type: z.literal('addGroup'), groupName: z.string() }),
  z.object({ type: z.literal('removeGroup'), groupName: z.string() }),
  z.object({ type: z.literal('purgeOrphan'), path: z.string() }),
]) satisfies z.ZodType<ModelManagerPanelToHost>;

/**
 * Compile-time assertion, not a value anyone reads: assigning `true` fails to
 * type-check the moment the schema stops matching the hand-written type.
 *
 * @public knip: kept exported so `noUnusedLocals` does not delete the check.
 */
export const modelManagerPanelToHostMatchesSchema: UnionMatchesSchema<
  ModelManagerPanelToHost,
  z.infer<typeof modelManagerPanelToHostSchema>
> = true;
