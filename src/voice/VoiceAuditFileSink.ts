import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { VoiceAuditEvent, VoiceAuditSink } from './VoiceAudit';

/**
 * Append JSONL audit rows under `~/.forge/sessions/`; rejected operations may
 * not have a conversation log. `operation_id` joins ingress and admission to
 * the conversation prompt. Store no audio, and keep writes best-effort so an
 * audit failure cannot fail the turn.
 */
export class VoiceAuditFileSink implements VoiceAuditSink {
  private readonly filePath: string;
  private warned = false;

  constructor(
    baseDir: string = path.join(os.homedir(), '.forge', 'sessions'),
    private readonly onError?: (message: string) => void,
  ) {
    this.filePath = path.join(baseDir, 'voice.jsonl');
    try {
      fs.mkdirSync(baseDir, { recursive: true });
    } catch {
      /* not fatal here: the first write reports the same failure through onError */
    }
  }

  write(event: VoiceAuditEvent): void {
    try {
      fs.appendFileSync(this.filePath, `${JSON.stringify(event)}\n`, 'utf8');
    } catch (error) {
      // Once per session: a broken path would otherwise emit a notification per
      // utterance, which trains the user to ignore all of them.
      if (this.warned) return;
      this.warned = true;
      this.onError?.(
        `Forge: voice audit log could not be written (${
          error instanceof Error ? error.message : String(error)
        }).`,
      );
    }
  }
}
