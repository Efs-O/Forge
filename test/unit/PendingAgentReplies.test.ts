import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';
import {
  PendingAgentReplies,
  PENDING_AGENT_REPLY_TTL_MS,
  pendingSchema,
  recoveryReplyRouteSchema,
  senderLink,
} from '../../src/agentMesh/links/pendingAgentReplies';

/**
 * Lets one file's read fail with a chosen `code`. `vi.spyOn(fs, …)` cannot do it
 * here — the namespace is not configurable in this project — so the module is
 * wrapped instead and every other read goes straight to the real function. Only
 * the two tests below set a fault; the rest of this file reads normally.
 */
const readFault = vi.hoisted(() => ({
  file: undefined as string | undefined,
  code: undefined as string | undefined,
}));
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const readFileSync = ((file: fs.PathOrFileDescriptor, options?: unknown) => {
    const faulted =
      readFault.file !== undefined &&
      readFault.code !== undefined &&
      String(file) === readFault.file;
    if (faulted)
      throw Object.assign(new Error(`injected ${String(readFault.code)} failure`), {
        code: readFault.code,
      });
    return actual.readFileSync(file, options as BufferEncoding);
  }) as typeof actual.readFileSync;
  return { ...actual, readFileSync };
});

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
      // A read that fails with a code the filesystem uses for "not right now":
      // nothing is said about the bytes, so the record stays where it is.
      const busy = path.join(root, 'pending-replies', '00000000-0000-4000-8000-000000000094.json');
      fs.writeFileSync(
        busy,
        `${JSON.stringify({ ...good, exchangeId: '00000000-0000-4000-8000-000000000094' })}\n`,
      );
      readFault.file = busy;
      readFault.code = 'EBUSY';
      try {
        expect(pending.list()).toEqual([good]);
        expect(fs.existsSync(busy)).toBe(true);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain('left it in place');
      } finally {
        readFault.file = undefined;
        readFault.code = undefined;
      }
      // Left in place means the next pass reads it, and the record comes back.
      expect(pending.list()).toHaveLength(2);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('moves a directory named like a pending reply aside once', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-pending-directory-'));
    try {
      const warnings: string[] = [];
      const pending = new PendingAgentReplies(
        root,
        () => 100,
        328,
        (message) => warnings.push(message),
      );
      const good = pending.create(sender, 'conversation-directory', '/workspace');
      // A directory under a record's name never fixes itself, so leaving it in
      // place would warn on every pass forever. It is quarantined once, and the
      // rename moves the directory with it.
      const busy = path.join(root, 'pending-replies', '00000000-0000-4000-8000-000000000096.json');
      fs.mkdirSync(busy);

      expect(pending.list()).toEqual([good]);
      expect(fs.existsSync(busy)).toBe(false);
      const aside = fs
        .readdirSync(path.join(root, 'pending-replies'))
        .filter((name) => name.includes('.corrupt-'));
      expect(aside).toHaveLength(1);
      expect(fs.statSync(path.join(root, 'pending-replies', aside[0])).isDirectory()).toBe(true);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('moved the unreadable pending reply');
      // A second pass finds nothing to quarantine, so the warning is not repeated.
      expect(pending.list()).toEqual([good]);
      expect(warnings).toHaveLength(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('quarantines a failure that carries a code the filesystem does not use', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-pending-code-'));
    try {
      const warnings: string[] = [];
      const pending = new PendingAgentReplies(
        root,
        () => 100,
        327,
        (message) => warnings.push(message),
      );
      const good = pending.create(sender, 'conversation-code', '/workspace');
      const faulted = path.join(
        root,
        'pending-replies',
        '00000000-0000-4000-8000-000000000095.json',
      );
      fs.writeFileSync(faulted, '{}');
      readFault.file = faulted;
      readFault.code = 'WIDGET';
      try {
        expect(pending.list()).toEqual([good]);
      } finally {
        readFault.file = undefined;
        readFault.code = undefined;
      }
      // A code from another subsystem says nothing about the bytes either way, so
      // the file is quarantined rather than left for a next pass that would fail
      // the same way and warn again.
      expect(fs.existsSync(faulted)).toBe(false);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('moved the unreadable pending reply');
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
