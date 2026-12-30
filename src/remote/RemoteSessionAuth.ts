import { randomBytes, randomUUID } from 'crypto';
import type * as vscode from 'vscode';
import { isJsonObject, parseJsonValue } from '../util/jsonInput';
import type { RemoteInboundEvent } from './types';
import { verifyTotp } from './RemoteTotp';

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const MAX_FAILURES = 5;
const LOCKOUT_MS = 5 * 60_000;
/** One step of clock skew either side, the verifier's own tolerance. */
const TOTP_SKEW_STEPS = 1;

type RemoteAuthState = 'locked' | 'awaiting_totp' | 'authenticated';

export interface RemoteSessionPolicy {
  inactivityTimeoutMinutes: number;
}

export interface TotpEnrollment {
  secret: string;
  ownerId: string;
  enrolledAt: number;
}

interface AuthSession {
  ownerId: string;
  chatId: string;
  state: RemoteAuthState;
  nonce?: string;
  lastActivityAt?: number;
  /** Set only when inactivity is what locked this session, so the challenge can say so. */
  expiredFromInactivity?: boolean;
}

/**
 * What outlives a chat change: the replay horizon and the failure counter.
 *
 * These used to sit on the session object, and `session()` replaces that object
 * whenever the owner speaks from another chat -- which handed back a fresh
 * replay horizon and a fresh failure count. An authenticator app that still
 * showed the accepted step was therefore accepted again from a second chat, and
 * five wrong codes spread across two chats never locked anything.
 */
interface OwnerAuthMemory {
  lastAcceptedStep?: number;
  failedAttempts: number;
  lockedOutUntil?: number;
}

export type RemoteGateResult =
  | { kind: 'authorized'; nonce?: string; newlyAuthenticated?: boolean }
  | { kind: 'challenge'; reason: 'expired' | 'locked' }
  | { kind: 'failed' }
  | { kind: 'locked_out' }
  | { kind: 'blocked' };

export function totpSecretKey(channel: RemoteInboundEvent['channel']): string {
  return `forge.remote.${channel}.totp`;
}

/**
 * Memory-only remote TOTP sessions and SecretStorage-backed owner enrollment.
 * Pairing remains in RemoteAuth; callers must establish the exact owner before
 * presenting an event to this boundary.
 */
/** Explicit allowlist of inbound kinds an authenticated owner may act with. */
const ACTIONABLE_WHEN_AUTHENTICATED = new Set<RemoteInboundEvent['kind']>([
  'action',
  'contact_action',
  'question_action',
  'help_action',
  'selection',
  'job_action',
  'queue_action',
  'agent_ask_action',
  'stop_action',
  'send_now_action',
  'text',
  'voice',
  /** Unsupported media produces only a notice; locked chats still authenticate before it. */
  'unsupported_media',
]);

export class RemoteSessionAuth {
  private readonly sessions = new Map<string, AuthSession>();
  private readonly ownerMemory = new Map<string, OwnerAuthMemory>();

  constructor(
    private readonly secrets: vscode.SecretStorage,
    private policy: RemoteSessionPolicy,
  ) {}

  updatePolicy(policy: RemoteSessionPolicy): void {
    this.policy = policy;
  }

  createEnrollmentSecret(bytes = 32): string {
    if (!Number.isInteger(bytes) || bytes < 20) {
      throw new Error('Forge remote TOTP enrollment needs at least 160 random bits.');
    }
    return encodeBase32(randomBytes(bytes));
  }

  async confirmEnrollment(
    channel: RemoteInboundEvent['channel'],
    ownerId: string,
    secret: string,
    code: string,
    now = Date.now(),
  ): Promise<void> {
    if (verifyTotp(secret, code, { now, skewSteps: 1 }) === undefined) {
      throw new Error('Forge remote authenticator code is invalid.');
    }
    await this.secrets.store(
      totpSecretKey(channel),
      JSON.stringify({ version: 1, secret, ownerId, enrolledAt: now }),
    );
    this.lock(channel, ownerId);
  }

  async disable(channel: RemoteInboundEvent['channel'], ownerId: string): Promise<void> {
    const enrollment = await this.enrollment(channel);
    if (enrollment && enrollment.ownerId !== ownerId) {
      throw new Error('Forge remote authenticator belongs to a different owner.');
    }
    await this.secrets.delete(totpSecretKey(channel));
    this.lock(channel, ownerId);
  }

  async isEnrolled(channel: RemoteInboundEvent['channel'], ownerId: string): Promise<boolean> {
    return (await this.enrollment(channel))?.ownerId === ownerId;
  }

  /** Authenticates or authorizes one owner-verified inbound event. */
  async gate(
    event: RemoteInboundEvent,
    ownerId: string,
    now = Date.now(),
  ): Promise<RemoteGateResult> {
    const enrollment = await this.enrollment(event.channel);
    // Explicit local-only disable keeps existing installations operational until
    // their owner chooses to enroll. It is not a remote recovery path.
    if (!enrollment) return { kind: 'authorized' };
    if (enrollment.ownerId !== ownerId) return { kind: 'blocked' };

    const session = this.session(event.channel, ownerId, event.chatId);
    this.expire(session, now);
    const memory = this.memory(event.channel, ownerId);
    if (memory.lockedOutUntil && now < memory.lockedOutUntil) return { kind: 'locked_out' };

    if (session.state === 'authenticated') {
      // Every event kind an authenticated owner may act with. `voice` belongs
      // here for the same reason `text` does -- it becomes a draft the sender
      // must still confirm, so it is strictly weaker than the text it turns
      // into. It was missing purely because this list predates the kind, and
      // the result was that voice failed for an owner who was fully
      // authenticated, reported as "remote authentication is required" with no
      // code that could ever fix it.
      return ACTIONABLE_WHEN_AUTHENTICATED.has(event.kind)
        ? {
            kind: 'authorized',
            ...(session.nonce ? { nonce: session.nonce } : {}),
          }
        : { kind: 'blocked' };
    }
    // A challenge can only be answered in text: no other kind can carry a
    // six-digit code, so this stays narrower than the set above on purpose.
    if (event.kind !== 'text') return { kind: 'blocked' };

    const candidate = extractCode(event.text);
    if (!candidate) {
      session.state = 'awaiting_totp';
      return {
        kind: 'challenge',
        reason: session.expiredFromInactivity ? 'expired' : 'locked',
      };
    }
    const step = verifyTotp(enrollment.secret, candidate, {
      now,
      skewSteps: TOTP_SKEW_STEPS,
      ...(memory.lastAcceptedStep === undefined
        ? {}
        : { rejectedSteps: replayedSteps(memory.lastAcceptedStep, TOTP_SKEW_STEPS) }),
    });
    if (step === undefined) {
      memory.failedAttempts += 1;
      if (memory.failedAttempts >= MAX_FAILURES) {
        memory.lockedOutUntil = now + LOCKOUT_MS;
        memory.failedAttempts = 0;
        session.state = 'locked';
        return { kind: 'locked_out' };
      }
      session.state = 'awaiting_totp';
      return { kind: 'failed' };
    }

    session.state = 'authenticated';
    session.nonce = randomUUID();
    session.lastActivityAt = now;
    memory.lastAcceptedStep = step;
    memory.failedAttempts = 0;
    delete memory.lockedOutUntil;
    delete session.expiredFromInactivity;
    return { kind: 'authorized', nonce: session.nonce, newlyAuthenticated: true };
  }

  touch(
    channel: RemoteInboundEvent['channel'],
    ownerId: string,
    chatId: string,
    now = Date.now(),
  ): void {
    const session = this.sessions.get(sessionKey(channel, ownerId));
    if (!session || session.chatId !== chatId || session.state !== 'authenticated') return;
    this.expire(session, now);
    if (session.state === 'authenticated') session.lastActivityAt = now;
  }

  canUse(
    channel: RemoteInboundEvent['channel'],
    ownerId: string,
    chatId: string,
    now = Date.now(),
  ): boolean {
    const session = this.sessions.get(sessionKey(channel, ownerId));
    if (!session || session.chatId !== chatId) return false;
    this.expire(session, now);
    return session.state === 'authenticated';
  }

  isAuthenticated(
    channel: RemoteInboundEvent['channel'],
    ownerId: string,
    now = Date.now(),
  ): boolean {
    const session = this.sessions.get(sessionKey(channel, ownerId));
    if (!session) return false;
    this.expire(session, now);
    return session.state === 'authenticated';
  }

  currentNonce(
    channel: RemoteInboundEvent['channel'],
    ownerId: string,
    chatId: string,
    now = Date.now(),
  ): string | undefined {
    const session = this.sessions.get(sessionKey(channel, ownerId));
    if (!session || session.chatId !== chatId) return undefined;
    this.expire(session, now);
    return session.state === 'authenticated' ? session.nonce : undefined;
  }

  lock(channel: RemoteInboundEvent['channel'], ownerId: string): void {
    const existing = this.sessions.get(sessionKey(channel, ownerId));
    if (!existing) return;
    existing.state = 'locked';
    delete existing.nonce;
    delete existing.lastActivityAt;
    const memory = this.memory(channel, ownerId);
    memory.failedAttempts = 0;
    delete memory.lockedOutUntil;
    // A deliberate lock is not an inactivity expiry -- do not let the next
    // challenge blame a timeout the user did not hit.
    delete existing.expiredFromInactivity;
  }

  clearChannel(channel: RemoteInboundEvent['channel']): void {
    for (const key of this.sessions.keys()) {
      if (key.startsWith(`${channel}:`)) this.sessions.delete(key);
    }
    // An unpaired owner takes the replay horizon and the failure count with
    // them, so neither map grows past the owners this window ever saw.
    for (const key of this.ownerMemory.keys()) {
      if (key.startsWith(`${channel}:`)) this.ownerMemory.delete(key);
    }
  }

  private async enrollment(
    channel: RemoteInboundEvent['channel'],
  ): Promise<TotpEnrollment | undefined> {
    const raw = await this.secrets.get(totpSecretKey(channel));
    if (!raw) return undefined;
    let value: unknown;
    try {
      value = parseJsonValue(raw);
    } catch {
      throw new Error('Forge remote TOTP enrollment is invalid. Reset it locally.');
    }
    if (!isEnrollment(value))
      throw new Error('Forge remote TOTP enrollment is invalid. Reset it locally.');
    return value;
  }

  private session(
    channel: RemoteInboundEvent['channel'],
    ownerId: string,
    chatId: string,
  ): AuthSession {
    const key = sessionKey(channel, ownerId);
    const current = this.sessions.get(key);
    if (current && current.chatId === chatId) return current;
    const next: AuthSession = {
      ownerId,
      chatId,
      state: 'locked',
    };
    this.sessions.set(key, next);
    return next;
  }

  /** The owner's replay horizon and failure count, created on first use. */
  private memory(channel: RemoteInboundEvent['channel'], ownerId: string): OwnerAuthMemory {
    const key = sessionKey(channel, ownerId);
    const current = this.ownerMemory.get(key);
    if (current) return current;
    const next: OwnerAuthMemory = { failedAttempts: 0 };
    this.ownerMemory.set(key, next);
    return next;
  }

  private expire(session: AuthSession, now: number): void {
    const timeout = this.policy.inactivityTimeoutMinutes;
    if (
      timeout > 0 &&
      session.state === 'authenticated' &&
      session.lastActivityAt !== undefined &&
      now - session.lastActivityAt >= timeout * 60_000
    ) {
      this.lockSession(session);
      session.expiredFromInactivity = true;
    }
  }

  private lockSession(session: AuthSession): void {
    session.state = 'locked';
    delete session.nonce;
    delete session.lastActivityAt;
  }
}

function sessionKey(channel: RemoteInboundEvent['channel'], ownerId: string): string {
  return `${channel}:${ownerId}`;
}

/**
 * Every step at or below the last accepted one that the verifier can still try.
 *
 * `verifyTotp` rejects a named set, and naming only the accepted step left the
 * step below it open: an authenticator app that had not rolled over yet sent the
 * same code again and was accepted a second time. The set is bounded by the skew
 * because that is all the verifier ever looks at around `now`.
 */
function replayedSteps(lastAcceptedStep: number, skewSteps: number): ReadonlySet<number> {
  const rejected = new Set<number>();
  for (let step = lastAcceptedStep - skewSteps; step <= lastAcceptedStep; step++) {
    rejected.add(step);
  }
  return rejected;
}

/**
 * The one recogniser for a code-shaped message: a bare six digits, or
 * `/auth <six digits>`. Exported because the auth gate needs the same answer
 * for a different reason — a code that arrives in a chat that is already
 * unlocked must be held out of the model — and a second regex there would
 * drift from this one the first time either changes.
 */
export function extractCode(text: string): string | undefined {
  const direct = /^([0-9]{6})$/.exec(text);
  if (direct) return direct[1];
  const command = /^\/auth ([0-9]{6})$/.exec(text);
  return command?.[1];
}

function encodeBase32(bytes: Buffer): string {
  let value = 0;
  let bits = 0;
  let encoded = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      encoded += BASE32[(value >>> (bits - 5)) & 0x1f];
      bits -= 5;
    }
  }
  if (bits > 0) encoded += BASE32[(value << (5 - bits)) & 0x1f];
  return encoded;
}

function isEnrollment(value: unknown): value is TotpEnrollment {
  if (!isJsonObject(value)) return false;
  return (
    value.version === 1 &&
    typeof value.secret === 'string' &&
    typeof value.ownerId === 'string' &&
    typeof value.enrolledAt === 'number'
  );
}
