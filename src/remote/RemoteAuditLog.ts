import * as fs from 'fs/promises';
import * as path from 'path';
import { createHmac, randomBytes } from 'crypto';
import { writeFileAtomic } from '../util/atomicWrite';
import { z } from 'zod';
import type * as vscode from 'vscode';
import { dropRetiredChannelRows } from './RemoteStoreSchemas';
import type { RemoteInboundEvent } from './types';

const AuditEntrySchema = z.object({
  timestamp: z.number().int().nonnegative(),
  channel: z.enum(['fake', 'telegram', 'whatsapp']),
  action: z.string().min(1).max(80),
  senderHash: z.string().length(12),
  chatHash: z.string().length(12),
  requestId: z.string().optional(),
});
const AuditSchema = z.object({ version: z.literal(1), entries: z.array(AuditEntrySchema) });
type AuditState = z.infer<typeof AuditSchema>;
const MAX_AUDIT_ENTRIES = 2_000;
const AUDIT_HASH_KEY_SECRET = 'forge.remote.auditHashKey';

/** Metadata-only audit trail: no prompt, response, path, token, or raw identity. */
export class RemoteAuditLog {
  private state: AuditState = { version: 1, entries: [] };
  private tail: Promise<void> = Promise.resolve();
  private loaded = false;

  constructor(
    private readonly filePath: string,
    private readonly secrets: vscode.SecretStorage,
  ) {}

  async record(event: RemoteInboundEvent, action: string, requestId?: string): Promise<void> {
    const operation = this.tail.then(async () => {
      await this.load();
      const key = await this.hashKey();
      this.state.entries.push({
        timestamp: Date.now(),
        channel: event.channel,
        action: action.slice(0, 80),
        senderHash: this.hashIdentity(event.senderId, key),
        chatHash: this.hashIdentity(event.chatId, key),
        ...(requestId ? { requestId } : {}),
      });
      this.state.entries = this.state.entries.slice(-MAX_AUDIT_ENTRIES);
      await this.persist();
    });
    this.tail = operation.catch(() => undefined);
    return operation;
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    try {
      // A retired transport's entries come out first: one row this build
      // cannot name would otherwise throw and lose every entry in the file.
      this.state = AuditSchema.parse(
        dropRetiredChannelRows(JSON.parse(await fs.readFile(this.filePath, 'utf8'))),
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    this.loaded = true;
  }

  private async persist(): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    await writeFileAtomic(this.filePath, JSON.stringify(this.state), { mode: 0o600 });
  }

  private async hashKey(): Promise<Buffer> {
    const existing = await this.secrets.get(AUDIT_HASH_KEY_SECRET);
    if (existing) {
      const key = Buffer.from(existing, 'base64');
      if (key.length !== 32) throw new Error('Forge remote audit hash key is invalid.');
      return key;
    }
    const key = randomBytes(32);
    await this.secrets.store(AUDIT_HASH_KEY_SECRET, key.toString('base64'));
    return key;
  }

  private hashIdentity(value: string, key: Buffer): string {
    return createHmac('sha256', key).update(value).digest('hex').slice(0, 12);
  }
}
