import { describe, expect, it } from 'vitest';
import type * as vscode from 'vscode';
import { generateTotp } from '../../src/remote/RemoteTotp';
import { RemoteSessionAuth, totpSecretKey } from '../../src/remote/RemoteSessionAuth';
import type { RemoteInboundEvent } from '../../src/remote/types';

class MemorySecrets {
  readonly values = new Map<string, string>();
  get(key: string): Thenable<string | undefined> {
    return Promise.resolve(this.values.get(key));
  }
  store(key: string, value: string): Thenable<void> {
    this.values.set(key, value);
    return Promise.resolve();
  }
  delete(key: string): Thenable<void> {
    this.values.delete(key);
    return Promise.resolve();
  }
  onDidChange = () => ({ dispose: () => undefined });
}

function event(text: string): Extract<RemoteInboundEvent, { kind: 'text' }> {
  return {
    channel: 'fake',
    kind: 'text',
    providerMessageId: 'message',
    senderId: 'owner',
    chatId: 'chat',
    chatType: 'private',
    receivedAt: 1,
    text,
  };
}

describe('RemoteSessionAuth', () => {
  it('enrolls locally then strictly consumes an authenticator code before authorization', async () => {
    const secrets = new MemorySecrets();
    const auth = new RemoteSessionAuth(secrets as unknown as vscode.SecretStorage, {
      inactivityTimeoutMinutes: 30,
    });
    const secret = auth.createEnrollmentSecret();
    const now = 1_234_567_890_000;
    const code = generateTotp(secret, now).code;
    await auth.confirmEnrollment('fake', 'owner', secret, code, now);
    expect(secrets.values.get(totpSecretKey('fake'))).not.toContain(code);

    await expect(auth.gate(event('/status'), 'owner', now)).resolves.toEqual({
      kind: 'challenge',
      reason: 'locked',
    });
    await expect(auth.gate(event('123456'), 'owner', now)).resolves.toEqual({ kind: 'failed' });
    const allowed = await auth.gate(event(code), 'owner', now);
    expect(allowed).toMatchObject({ kind: 'authorized', newlyAuthenticated: true });
    expect(await auth.gate(event('/status'), 'owner', now + 1)).toMatchObject({
      kind: 'authorized',
    });
  });

  /**
   * An authenticated owner's voice note must pass the gate.
   *
   * It did not: the authorized-kinds check was an inline chain of `action ||
   * selection || text`, written before `voice` existed, so every voice note
   * from a fully authenticated owner was denied -- and denied with "remote
   * authentication is required", which sent the user looking for a code that
   * would never have helped. Observed live on Telegram, twice, minutes after a
   * text prompt in the same chat had worked.
   *
   * Voice is strictly weaker than the text it becomes: it is held as a draft
   * the sender still has to confirm with /ok.
   */
  it('authorizes a voice note from an authenticated owner', async () => {
    const secrets = new MemorySecrets();
    const auth = new RemoteSessionAuth(secrets as unknown as vscode.SecretStorage, {
      inactivityTimeoutMinutes: 30,
    });
    const secret = auth.createEnrollmentSecret();
    const now = 1_234_567_890_000;
    const code = generateTotp(secret, now).code;
    await auth.confirmEnrollment('fake', 'owner', secret, code, now);

    const note: Extract<RemoteInboundEvent, { kind: 'voice' }> = {
      channel: 'fake',
      kind: 'voice',
      providerMessageId: 'message',
      senderId: 'owner',
      chatId: 'chat',
      chatType: 'private',
      receivedAt: 1,
      providerFileId: 'file',
      mediaType: 'audio/ogg',
      durationMs: 2_000,
    };

    // Before authenticating, a voice note is still blocked -- it cannot carry a
    // six-digit code, so there is nothing for the gate to verify.
    expect(await auth.gate(note, 'owner', now)).toEqual({ kind: 'blocked' });

    expect(await auth.gate(event(code), 'owner', now)).toMatchObject({ kind: 'authorized' });
    expect(await auth.gate(note, 'owner', now + 1)).toMatchObject({ kind: 'authorized' });
  });

  /**
   * The kind that used to be answered with the wrong sentence.
   *
   * An authenticated owner who sent a sticker got "remote authentication is
   * required", the identical failure voice notes had from the identical cause:
   * this set was written before `unsupported_media` existed, so the gate denied
   * the event and named authentication -- the one thing that was not wrong. The
   * notice it should have produced cannot reach the phone while the gate is
   * denying the event that would have produced it.
   */
  it('authorizes an unsupported media notice from an authenticated owner', async () => {
    const secrets = new MemorySecrets();
    const auth = new RemoteSessionAuth(secrets as unknown as vscode.SecretStorage, {
      inactivityTimeoutMinutes: 30,
    });
    const secret = auth.createEnrollmentSecret();
    const now = 1_234_567_890_000;
    const code = generateTotp(secret, now).code;
    await auth.confirmEnrollment('fake', 'owner', secret, code, now);

    const sticker: Extract<RemoteInboundEvent, { kind: 'unsupported_media' }> = {
      channel: 'fake',
      kind: 'unsupported_media',
      mediaType: 'sticker',
      providerMessageId: 'message',
      senderId: 'owner',
      chatId: 'chat',
      chatType: 'private',
      receivedAt: 1,
    };

    // A locked chat is still a locked chat. A sticker cannot carry a six-digit
    // code, so it cannot open the session either: it is refused as
    // unauthenticated, and the owner has to send text to be challenged.
    expect(await auth.gate(sticker, 'owner', now)).toEqual({ kind: 'blocked' });

    expect(await auth.gate(event(code), 'owner', now)).toMatchObject({ kind: 'authorized' });
    expect(await auth.gate(sticker, 'owner', now + 1)).toMatchObject({ kind: 'authorized' });
  });

  it('authorizes Send now callbacks only after the owner session is authenticated', async () => {
    const secrets = new MemorySecrets();
    const auth = new RemoteSessionAuth(secrets as unknown as vscode.SecretStorage, {
      inactivityTimeoutMinutes: 30,
    });
    const secret = auth.createEnrollmentSecret();
    const now = 1_234_567_890_000;
    await auth.confirmEnrollment('fake', 'owner', secret, generateTotp(secret, now).code, now);
    const action: Extract<RemoteInboundEvent, { kind: 'send_now_action' }> = {
      channel: 'fake',
      kind: 'send_now_action',
      providerMessageId: 'callback',
      senderId: 'owner',
      chatId: 'chat',
      chatType: 'private',
      receivedAt: now,
      requestId: '11111111-1111-4111-8111-111111111111',
      messageId: '1',
    };
    expect(await auth.gate(action, 'owner', now)).toEqual({ kind: 'blocked' });
    await auth.gate(event(generateTotp(secret, now + 30_000).code), 'owner', now + 30_000);
    expect(await auth.gate(action, 'owner', now + 30_001)).toMatchObject({ kind: 'authorized' });
  });

  it('expires inactivity, rejects replay, and permits local-only enrollment removal', async () => {
    const secrets = new MemorySecrets();
    const auth = new RemoteSessionAuth(secrets as unknown as vscode.SecretStorage, {
      inactivityTimeoutMinutes: 1,
    });
    const secret = auth.createEnrollmentSecret();
    const now = 1_234_567_890_000;
    const code = generateTotp(secret, now).code;
    await auth.confirmEnrollment('fake', 'owner', secret, code, now);
    await auth.gate(event(code), 'owner', now);
    expect(auth.canUse('fake', 'owner', 'chat', now + 59_999)).toBe(true);
    expect(auth.canUse('fake', 'owner', 'chat', now + 60_000)).toBe(false);
    await expect(auth.gate(event(code), 'owner', now + 60_000)).resolves.toEqual({
      kind: 'failed',
    });

    await auth.disable('fake', 'owner');
    expect(await auth.isEnrolled('fake', 'owner')).toBe(false);
    await expect(auth.gate(event('/status'), 'owner', now + 60_001)).resolves.toEqual({
      kind: 'authorized',
    });
  });

  it('locks out after five bad authentication candidates and blocks actions while locked', async () => {
    const secrets = new MemorySecrets();
    const auth = new RemoteSessionAuth(secrets as unknown as vscode.SecretStorage, {
      inactivityTimeoutMinutes: 30,
    });
    const secret = auth.createEnrollmentSecret();
    const now = 1_234_567_890_000;
    await auth.confirmEnrollment('fake', 'owner', secret, generateTotp(secret, now).code, now);
    for (let index = 0; index < 4; index++) {
      await expect(auth.gate(event('000000'), 'owner', now + index)).resolves.toEqual({
        kind: 'failed',
      });
    }
    await expect(auth.gate(event('000000'), 'owner', now + 5)).resolves.toEqual({
      kind: 'locked_out',
    });
    await expect(
      auth.gate(
        { ...event(''), kind: 'action', action: 'approve', correlationId: 'approval' },
        'owner',
        now + 6,
      ),
    ).resolves.toEqual({ kind: 'locked_out' });
  });

  it('distinguishes an inactivity expiry from a never-authenticated lock', async () => {
    const secrets = new MemorySecrets();
    const auth = new RemoteSessionAuth(secrets as unknown as vscode.SecretStorage, {
      inactivityTimeoutMinutes: 1,
    });
    const secret = auth.createEnrollmentSecret();
    const now = 1_234_567_890_000;
    await auth.confirmEnrollment('fake', 'owner', secret, generateTotp(secret, now).code, now);

    // Cold session: nothing has expired yet, so the challenge must not blame a timeout.
    await expect(auth.gate(event('do the thing'), 'owner', now)).resolves.toEqual({
      kind: 'challenge',
      reason: 'locked',
    });

    await auth.gate(event(generateTotp(secret, now).code), 'owner', now);
    // Past the inactivity window, the very same prompt now reports an expiry.
    await expect(auth.gate(event('do the thing'), 'owner', now + 60_000)).resolves.toEqual({
      kind: 'challenge',
      reason: 'expired',
    });

    // Re-authenticating clears the expiry, so a later deliberate /lock is not
    // mislabelled as a timeout the user never hit.
    const later = now + 120_000;
    await auth.gate(event(generateTotp(secret, later).code), 'owner', later);
    auth.lock('fake', 'owner');
    await expect(auth.gate(event('do the thing'), 'owner', later + 1)).resolves.toEqual({
      kind: 'challenge',
      reason: 'locked',
    });
  });

  /** A code from a second chat: `session()` replaces the session object there,
   *  which is what used to hand back a fresh replay horizon. */
  function elsewhere(text: string): Extract<RemoteInboundEvent, { kind: 'text' }> {
    return { ...event(text), chatId: 'second' };
  }

  /**
   * The replay horizon and the failure counter lived on the session object, and
   * a second chat replaced it: an authenticator app that had not rolled over was
   * accepted again, and five wrong codes spread across two chats locked nothing.
   */
  it('refuses a step at or below the last accepted one, in another chat too', async () => {
    const secrets = new MemorySecrets();
    const auth = new RemoteSessionAuth(secrets as unknown as vscode.SecretStorage, {
      inactivityTimeoutMinutes: 30,
    });
    const secret = auth.createEnrollmentSecret();
    const now = 1_234_567_890_000;
    await auth.confirmEnrollment('fake', 'owner', secret, generateTotp(secret, now).code, now);
    const step = Math.floor(now / 30_000);
    await auth.gate(event(generateTotp(secret, now).code), 'owner', now);

    // The accepted step, and the one below it, are replays: both refused.
    await expect(
      auth.gate(elsewhere(generateTotp(secret, step * 30_000).code), 'owner', now),
    ).resolves.toEqual({ kind: 'failed' });
    await expect(
      auth.gate(elsewhere(generateTotp(secret, (step - 1) * 30_000).code), 'owner', now),
    ).resolves.toEqual({ kind: 'failed' });
    // The next step is fresh and opens the second chat.
    expect(
      await auth.gate(elsewhere(generateTotp(secret, (step + 1) * 30_000).code), 'owner', now),
    ).toMatchObject({ kind: 'authorized', newlyAuthenticated: true });
  });

  it('keeps the failure lockout across a session reset', async () => {
    const secrets = new MemorySecrets();
    const auth = new RemoteSessionAuth(secrets as unknown as vscode.SecretStorage, {
      inactivityTimeoutMinutes: 30,
    });
    const secret = auth.createEnrollmentSecret();
    const now = 1_234_567_890_000;
    await auth.confirmEnrollment('fake', 'owner', secret, generateTotp(secret, now).code, now);
    for (let index = 0; index < 4; index++) {
      await expect(auth.gate(event('000000'), 'owner', now + index)).resolves.toEqual({
        kind: 'failed',
      });
    }
    await expect(auth.gate(event('000000'), 'owner', now + 4)).resolves.toEqual({
      kind: 'locked_out',
    });
    // The lockout belongs to the owner, not to the chat: a second chat starts a
    // fresh session and is still locked out, correct code and all.
    await expect(
      auth.gate(elsewhere(generateTotp(secret, now + 60_000).code), 'owner', now + 60_000),
    ).resolves.toEqual({ kind: 'locked_out' });
    await expect(auth.gate(elsewhere('do the thing'), 'owner', now + 60_001)).resolves.toEqual({
      kind: 'locked_out',
    });
  });
});
