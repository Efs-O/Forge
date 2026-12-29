import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import {
  PendingAgentReplies,
  PENDING_AGENT_REPLY_TTL_MS,
  pendingSchema,
  recoveryReplyRouteSchema,
  senderLink,
} from '../../src/agentMesh/links/pendingAgentReplies';

const sender = {
  kind: 'claude' as const,
  sessionId: '00000000-0000-4000-8000-000000000031',
  title: 'Review chat',
};

describe('pending inbound agent replies', () => {
  it('persists collect through pending reply restart and recovery route parsing', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-pending-reply-collect-'));
    try {
      const record = new PendingAgentReplies(root, () => 100, 323).create(
        sender,
        'conversation-collect',
        '/workspace',
        true,
      );
      expect(
        pendingSchema.parse(
          JSON.parse(
            fs.readFileSync(
              path.join(root, 'pending-replies', `${record.exchangeId}.json`),
              'utf8',
            ),
          ),
        ).collect,
      ).toBe(true);
      expect(new PendingAgentReplies(root, () => 101, 324).list()[0]?.collect).toBe(true);
      expect(
        recoveryReplyRouteSchema.parse({
          exchangeId: record.exchangeId,
          sender,
          conversationId: record.conversationId,
          workspace: record.workspace,
          createdAt: 100,
          collect: true,
        }).collect,
      ).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('persists admission before a turn, then finishes and removes in order', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-pending-reply-'));
    try {
      let now = 100;
      const pending = new PendingAgentReplies(root, () => now, 321);
      const admitted = pending.create(sender, 'conversation-1', '/workspace');
      expect(pending.list()).toEqual([admitted]);
      expect(fs.readdirSync(path.join(root, 'pending-replies'))).toEqual([
        `${admitted.exchangeId}.json`,
      ]);

      now += 1;
      expect(pending.markRunning(admitted.exchangeId).state).toBe('running');
      const finished = pending.markFinished(admitted.exchangeId, {
        kind: 'completed',
        text: 'answer',
      });
      expect(finished.outcome?.text).toBe('answer');
      pending.remove(admitted.exchangeId);
      expect(pending.list()).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('quarantines one unreadable pending reply and still returns every good record', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-pending-corrupt-'));
    try {
      const warnings: string[] = [];
      const pending = new PendingAgentReplies(
        root,
        () => 100,
        325,
        (message) => warnings.push(message),
      );
      const good = pending.create(sender, 'conversation-good', '/workspace');
      const directory = path.join(root, 'pending-replies');
      // Bad bytes under a name that is a valid exchange id.
      fs.writeFileSync(
        path.join(directory, '00000000-0000-4000-8000-000000000091.json'),
        '{ not json',
      );
      // Valid bytes whose record names a different exchange than its file does.
      fs.writeFileSync(
        path.join(directory, '00000000-0000-4000-8000-000000000092.json'),
        `${JSON.stringify({ ...good, exchangeId: '00000000-0000-4000-8000-000000000093' })}\n`,
      );

      expect(pending.list()).toEqual([good]);
      const aside = fs.readdirSync(directory).filter((name) => name.includes('.corrupt-'));
      expect(aside).toHaveLength(2);
      expect(fs.existsSync(path.join(directory, `${good.exchangeId}.json`))).toBe(true);
      expect(warnings).toHaveLength(2);
      expect(warnings.join('\n')).toContain('00000000-0000-4000-8000-000000000091.json');
      expect(warnings.join('\n')).toContain('filename does not match exchange');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('leaves a pending reply the OS will not hand us in place, and says so', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-pending-busy-'));
    try {
      const warnings: string[] = [];
      const pending = new PendingAgentReplies(
        root,
        () => 100,
        326,
        (message) => warnings.push(message),
      );
      const good = pending.create(sender, 'conversation-busy', '/workspace');
      // A directory under a record's own name: the read fails with a filesystem
      // code, which says nothing about whether the bytes are corrupt, so this
      // pass leaves it where it is instead of quarantining it.
      const busy = path.join(root, 'pending-replies', '00000000-0000-4000-8000-000000000094.json');
      fs.mkdirSync(busy);

      expect(pending.list()).toEqual([good]);
      expect(fs.existsSync(busy)).toBe(true);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('left it in place');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('expires a record at 24 hours and ignores an interrupted temporary write', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-pending-ttl-'));
    try {
      let now = 5_000;
      const pending = new PendingAgentReplies(root, () => now, 322);
      const record = pending.create(sender, 'conversation-2', '/workspace');
      fs.writeFileSync(path.join(root, 'pending-replies', 'partial.json.tmp'), '{');
      now += PENDING_AGENT_REPLY_TTL_MS;
      expect(pending.expired(record)).toBe(true);
      expect(pending.list()).toEqual([record]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('senderLink', () => {
  it('builds the delivery link from the record sender and its workspace', () => {
    const record = {
      sender,
      workspace: '/workspace',
      createdAt: 100,
    };
    expect(senderLink(record)).toEqual({
      kind: 'claude',
      sessionId: sender.sessionId,
      cwd: '/workspace',
      title: sender.title,
      linkedAt: 100,
      lastUsedAt: 100,
      origin: 'first-inbound',
    });
  });
});
