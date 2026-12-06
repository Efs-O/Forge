import { z } from 'zod';
import { parseJsonValue } from '../../util/jsonInput';
import type { AgentBridgeConfig } from '../../config/agentBridgeSchema';
import { isBridgePeerUrl } from '../../config/agentBridgeSchema';
import { AgentBridgeStore, type BridgeSource } from './agentBridgeStore';
import {
  BRIDGE_BODY_BYTES,
  BRIDGE_RESULT_BYTES,
  BridgeAcceptedSchema,
  BridgeSendSchema,
  BridgeAckedSchema,
  BridgeError,
  BridgeErrorSchema,
  BridgeId,
  BridgeVerdictSchema,
  BridgeWhoSchema,
  bridgeHash,
  type BridgePairing,
  type BridgeSend,
} from './agentBridgeProtocol';

async function readBoundedBridgeJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) {
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > BRIDGE_BODY_BYTES) {
          await reader.cancel();
          throw new Error('Bridge response exceeded 64 KiB; outcome unknown.');
        }
        chunks.push(part.value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  return parseJsonValue(Buffer.concat(chunks).toString('utf8'));
}

export interface BridgeClientContext {
  config: AgentBridgeConfig;
  pairing: BridgePairing;
}
export interface BridgeClientOptions {
  context(): BridgeClientContext | undefined;
  assertActive(): void;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}
/** Transport errors always mean uncertainty unless a validated preaccept refusal proves otherwise. */
export class AgentBridgeClient {
  constructor(private readonly deps: BridgeClientOptions) {}
  /** Pure guard, called BEFORE durable outgoing writes. */
  assertReady(): void {
    this.context();
  }
  private context(): BridgeClientContext & {
    config: BridgeClientContext['config'] & {
      peer: NonNullable<BridgeClientContext['config']['peer']>;
    };
  } {
    this.deps.assertActive();
    const value = this.deps.context();
    const peer = value?.config.peer;
    if (!value?.config.enabled || !peer || !value.config.machine || !isBridgePeerUrl(peer.url))
      throw new BridgeError(
        403,
        'not_accepted',
        'Bridge is disabled, unpaired or has no policy-approved peer.',
      );
    return { ...value, config: { ...value.config, peer } };
  }
  private async request<T extends { pair_id: string; machine: string; workspace_id: string }>(
    method: string,
    route: string,
    schema: z.ZodType<T>,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const context = this.context();
    const controller = new AbortController();
    const abort = (): void => controller.abort(signal?.reason);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const timer = setTimeout(
      () => controller.abort(new Error('Bridge request deadline exceeded.')),
      this.deps.timeoutMs ?? 10_000,
    );
    const encoded = body === undefined ? undefined : JSON.stringify(body);
    if (encoded && Buffer.byteLength(encoded) > BRIDGE_BODY_BYTES) {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      throw new BridgeError(413, 'not_accepted', 'Bridge request exceeds 64 KiB.');
    }
    try {
      const response = await (this.deps.fetchImpl ?? fetch)(
        `${context.config.peer.url.replace(/\/$/u, '')}${route}`,
        {
          method,
          redirect: 'error',
          signal: controller.signal,
          headers: {
            Authorization: `Bearer ${context.pairing.token}`,
            'X-Forge-Pair-Id': context.pairing.pair_id,
            ...(encoded !== undefined ? { 'Content-Type': 'application/json' } : {}),
          },
          ...(encoded !== undefined ? { body: encoded } : {}),
        },
      );
      const parsed: unknown = await readBoundedBridgeJson(response);
      if (!response.ok) {
        const error = BridgeErrorSchema.parse(parsed);
        throw new BridgeError(
          response.status,
          error.error.code,
          error.error.message,
          error.accepted || error.error.code !== 'not_accepted',
        );
      }
      const result = schema.parse(parsed);
      this.assertResponseIdentity(result, context);
      return result;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  }
  private assertResponseIdentity(
    result: { pair_id: string; machine: string; workspace_id: string },
    context: ReturnType<BridgeClient['context']>,
  ): void {
    if (
      result.pair_id !== context.pairing.pair_id ||
      result.machine !== context.config.peer.machine ||
      result.workspace_id !==
        (result.machine === 'desktop'
          ? context.pairing.desktop_workspace
          : context.pairing.laptop_workspace)
    )
      throw new Error('Bridge response identity differs from pairing; outcome unknown.');
    this.context();
    if (this.deps.context()?.pairing.pair_id !== context.pairing.pair_id)
      throw new Error('Bridge pairing changed during request; outcome unknown.');
  }
  private async readBoundedJson(response: Response): Promise<unknown> {
    return readBoundedBridgeJson(response);
  }
  who(signal?: AbortSignal) {
    return this.request('GET', '/who', BridgeWhoSchema, undefined, signal);
  }
  async send(request: BridgeSend, signal?: AbortSignal) {
    request = BridgeSendSchema.parse(request);
    const result = await this.request('POST', '/send', BridgeAcceptedSchema, request, signal);
    if (
      result.request_id !== request.request_id ||
      JSON.stringify(result.thread) !== JSON.stringify(request.thread)
    )
      throw new Error('Bridge response changed accepted request custody; outcome unknown.');
    return result;
  }
  async verdict(id: string, offset = 0, signal?: AbortSignal) {
    BridgeId.parse(id);
    if (!Number.isSafeInteger(offset) || offset < 0)
      throw new Error('Invalid bridge verdict offset.');
    const value = await this.request(
      'GET',
      `/verdict/${id}?offset=${offset}`,
      BridgeVerdictSchema,
      undefined,
      signal,
    );
    if (value.exchange_id !== id) throw new Error('Bridge verdict identity mismatch.');
    return value;
  }
  async ack(id: string, digest: string, signal?: AbortSignal) {
    const value = await this.request(
      'POST',
      `/ack/${BridgeId.parse(id)}`,
      BridgeAckedSchema,
      { v: 1, sha256: digest },
      signal,
    );
    if (value.exchange_id !== id) throw new Error('Bridge acknowledgement identity mismatch.');
    return value;
  }
}

/** Durable sender custody. A timeout NEVER automatically retries the POST. */
export class AgentBridgeSender {
  constructor(
    private readonly client: AgentBridgeClient,
    private readonly store: AgentBridgeStore,
  ) {}
  async send(request: BridgeSend, source: BridgeSource, signal?: AbortSignal) {
    this.client.assertReady();
    this.store.prepare(request, source);
    this.store.updateOutgoing(request.request_id, source, 'attempted');
    try {
      const accepted = await this.client.send(request, signal);
      this.store.acceptedOutgoing(request.request_id, source, accepted.conversation_id);
      return accepted;
    } catch (error) {
      this.store.updateOutgoing(
        request.request_id,
        source,
        'unknown',
        undefined,
        error instanceof BridgeError && !error.accepted
          ? `Not accepted: ${error.message}`
          : 'Acceptance unknown. Do not resend automatically.',
      );
      throw error;
    }
  }
  async collect(id: string, source: BridgeSource, signal?: AbortSignal) {
    const existing = this.store.outgoing(id, source);
    if (existing.phase === 'expired') return existing;
    if (existing.digest && existing.text !== undefined) return existing;
    const parts: Buffer[] = [];
    let offset = 0;
    let digest: string | undefined;
    let total: number | undefined;
    for (;;) {
      const value = await this.client.verdict(id, offset, signal);
      if (value.state !== 'finished') return value;
      if (
        value.offset !== offset ||
        (digest && digest !== value.sha256) ||
        (total !== undefined && total !== value.total_bytes)
      )
        throw new Error('Bridge result changed between pages.');
      digest = value.sha256;
      total = value.total_bytes;
      const bytes = Buffer.from(value.data, 'base64');
      if (bytes.length > 32_768 || offset + bytes.length > total || total > BRIDGE_RESULT_BYTES)
        throw new Error('Invalid bridge result page size.');
      parts.push(bytes);
      offset += bytes.length;
      if (value.next_offset !== undefined) {
        if (value.next_offset !== offset || bytes.length === 0)
          throw new Error('Bridge page did not advance.');
        continue;
      }
      const full = Buffer.concat(parts);
      if (offset !== total || bridgeHash(full) !== digest)
        throw new Error('Bridge result digest mismatch.');
      const text = new TextDecoder('utf-8', { fatal: true }).decode(full);
      return this.store.updateOutgoing(id, source, 'finished', { text, digest });
    }
  }
  async acknowledge(id: string, source: BridgeSource, signal?: AbortSignal): Promise<void> {
    this.client.assertReady();
    const record = this.store.outgoing(id, source);
    if (!record.digest || record.text === undefined)
      throw new Error('Bridge result must be durably collected before acknowledgement.');
    this.store.updateOutgoing(id, source, 'ack_pending');
    await this.client.ack(id, record.digest, signal);
    this.store.updateOutgoing(id, source, 'acked');
  }
}
