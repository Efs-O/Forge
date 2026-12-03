/** Laptop media relay config reuses the desktop-relay group endpoint and stores no address or token. */
import { z } from 'zod';
import type { ForgeConfig } from './types';

/** Group whose endpoint supplies the remote media relay origin. */
export const REMOTE_MEDIA_GROUP = 'desktop-relay';

export const RemoteMediaConfigSchema = z
  .object({
    /** Off by default: a laptop that never asked for this keeps the tool list —
     *  and the KV prefix — exactly as it was. */
    enabled: z.boolean().default(false),
  })
  .strict()
  .optional();

export type RemoteMediaConfig = NonNullable<z.infer<typeof RemoteMediaConfigSchema>>;

/** Cross-block check kept beside the block it reads, the way
 *  `validateCloudRelayConfig` keeps the relay's (`cloudRelaySchema.ts`). */
export function validateRemoteMediaConfig(config: ForgeConfig, ctx: z.RefinementCtx): void {
  if (!config.remote_media?.enabled) return;
  if (config.groups?.[REMOTE_MEDIA_GROUP]?.endpoint) return;
  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    path: ['remote_media', 'enabled'],
    message:
      `remote_media.enabled: true needs groups.${REMOTE_MEDIA_GROUP}.endpoint: that endpoint's ` +
      'origin is where media jobs go, and this block carries no address of its own. Run "Forge: ' +
      `Connect to my desktop", or add groups.${REMOTE_MEDIA_GROUP}.endpoint.`,
  });
}
