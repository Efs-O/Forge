import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { writeFileAtomicSync } from '../../util/atomicWrite';
import { parseJsonValue } from '../../util/jsonInput';
import {
  AdmissionSchema,
  BridgeDigest,
  BridgeError,
  BridgeId,
  BridgeSendSchema,
  OutcomeSchema,
  BRIDGE_DAY_MS,
  BRIDGE_PAGE_BYTES,
  BRIDGE_RESULT_BYTES,
  bridgeHash,
  sendHash,
  type BridgeAdmission,
  type BridgeSend,
} from './agentBridgeProtocol';
import { errorCode } from '../../util/errorCode';

export type { BridgeSource, BridgeOwner, BridgeRecord, BridgeOutgoing } from './agentBridgeRecords';
import {
  BridgeSourceSchema,
  BridgeOwnerSchema,
  RecordSchema,
  OutgoingSchema,
  type BridgeSource,
  type BridgeOwner,
  type BridgeRecord,
  type BridgeOutgoing,
} from './agentBridgeRecords';
const terminal = new Set<BridgeRecord['phase']>(['finished', 'acked', 'expired', 'revoked']);

/** The bound listener is the ONLY writer. No filesystem effects on construction/read. */
export class AgentBridgeStore {
  private readonly directory: string;
  private readonly quotaBytes: number;
  private readonly reservationBytes: number;
  constructor(
    root: string,
    readonly pairId: string,
    readonly owner: BridgeOwner,
    private readonly assertWriter: () => void,
    private readonly now = Date.now,
    limits: { quotaBytes?: number; reservationBytes?: number } = {},
  ) {
    this.quotaBytes = limits.quotaBytes ?? 512 * 1024 * 1024;
    // JSON may encode each result byte as six bytes (e.g. control characters).
    this.reservationBytes = limits.reservationBytes ?? BRIDGE_RESULT_BYTES * 6;
    this.directory = path.join(root, 'agent-bridge', BridgeId.parse(pairId));
    BridgeOwnerSchema.parse(owner);
  }
  private file(kind: 'records' | 'outgoing', id: string): string {
    return path.join(this.directory, kind, `${BridgeId.parse(id)}.json`);
  }
  private read<T extends { id: string; pair_id: string }>(
    kind: 'records' | 'outgoing',
    id: string,
    schema: z.ZodType<T>,
  ): T | undefined {
    let raw: string;
    try {
      raw = fs.readFileSync(this.file(kind, id), 'utf8');
    } catch (e) {
      if (errorCode(e) === 'ENOENT') return undefined;
      throw e;
    }
    const r = schema.parse(parseJsonValue(raw));
    if (r.id !== id || r.pair_id !== this.pairId)
      throw new Error('Bridge record filename/pair mismatch.');
    return r;
  }
  private ids(kind: 'records' | 'outgoing'): string[] {
    try {
      return fs
        .readdirSync(path.join(this.directory, kind))
        .filter((n) => n.endsWith('.json'))
        .map((n) => BridgeId.parse(n.slice(0, -5)));
    } catch (e) {
      if (errorCode(e) === 'ENOENT') return [];
      throw e;
    }
  }
  private write(kind: 'records' | 'outgoing', record: BridgeRecord | BridgeOutgoing): void {
    this.assertWriter();
    const file = this.file(kind, record.id);
    const encoded = `${JSON.stringify(record)}\n`;
    const previous = fs.existsSync(file) ? fs.statSync(file).size : 0;
    if (this.diskBytes() - previous + Buffer.byteLength(encoded) > this.quotaBytes)
      throw new BridgeError(
        500,
        'storage_error',
        'Bridge result cannot be persisted within its disk quota.',
        true,
      );
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeFileAtomicSync(file, encoded);
  }
  get(id: string): BridgeRecord | undefined {
    return this.read('records', id, RecordSchema);
  }
  list(): BridgeRecord[] {
    return this.ids('records').flatMap((id) => {
      const record = this.get(id);
      return record ? [record] : [];
    });
  }
  listOutgoing(): BridgeOutgoing[] {
    return this.ids('outgoing').flatMap((id) => {
      const record = this.read('outgoing', id, OutgoingSchema);
      return record ? [record] : [];
    });
  }
  outgoing(id: string, source: BridgeSource): BridgeOutgoing {
    BridgeSourceSchema.parse(source);
    const record = this.read('outgoing', id, OutgoingSchema);
    if (
      !record ||
      record.source.kind !== source.kind ||
      record.source.id !== source.id ||
      record.source.workspace_id !== source.workspace_id
    )
      throw new BridgeError(404, 'unknown_id', 'No bridge result for this source.');
    return record;
  }
  duplicate(request: BridgeSend): BridgeRecord | undefined {
    const prior = this.get(request.request_id);
    if (prior && prior.hash !== sendHash(request))
      throw new BridgeError(
        409,
        'id_conflict',
        'Bridge request id already names different content.',
        true,
      );
    return prior;
  }
  accept(input: BridgeSend, localSource?: BridgeSource): BridgeRecord {
    const request = BridgeSendSchema.parse(input);
    const prior = this.duplicate(request);
    if (prior) return prior;
    const records = this.list();
    if (records.filter((r) => r.accepted_at > this.now() - 60_000).length >= 10)
      throw new BridgeError(429, 'not_accepted', 'Bridge rate limit reached.');
    if (records.filter((r) => !terminal.has(r.phase)).length >= 64)
      throw new BridgeError(429, 'not_accepted', 'Bridge pending capacity reached.');
    this.assertQuota();
    const record = RecordSchema.parse({
      v: 1,
      id: request.request_id,
      pair_id: this.pairId,
      hash: sendHash(request),
      accepted_at: this.now(),
      updated_at: this.now(),
      owner: this.owner,
      phase: 'accepted',
      admission: { kind: 'pending' },
      request,
      ...(localSource ? { local_source: BridgeSourceSchema.parse(localSource) } : {}),
      target: request.target,
      marker: {
        pair_id: this.pairId,
        node: request.thread.node,
        workspace_id: request.workspace_id,
        exchange_id: request.request_id,
      },
    });
    this.write('records', record);
    return record;
  }
  private diskBytes(): number {
    let bytes = 0;
    for (const kind of ['records', 'outgoing'] as const)
      for (const id of this.ids(kind)) bytes += fs.statSync(this.file(kind, id)).size;
    return bytes;
  }
  private assertQuota(): void {
    const inbound = this.list().filter((record) => !terminal.has(record.phase)).length;
    const outgoing = this.listOutgoing().filter((record) =>
      ['prepared', 'attempted', 'unknown', 'accepted'].includes(record.phase),
    ).length;
    if (inbound + outgoing >= 64)
      throw new BridgeError(429, 'not_accepted', 'Bridge unfinished result capacity reached.');
    if (this.diskBytes() + (inbound + outgoing + 1) * this.reservationBytes > this.quotaBytes)
      throw new BridgeError(429, 'not_accepted', 'Bridge disk quota reached.');
  }
  private update(id: string, change: (r: BridgeRecord) => BridgeRecord): BridgeRecord {
    const current = this.get(id);
    if (!current) throw new BridgeError(404, 'unknown_id', 'Unknown bridge exchange.');
    const next = RecordSchema.parse({ ...change(current), updated_at: this.now() });
    this.write('records', next);
    return next;
  }
  dispatch(id: string): void {
    this.update(id, (r) => {
      if (r.phase !== 'accepted') throw new Error('Bridge task has already reached dispatch.');
      return { ...r, phase: 'dispatching' };
    });
  }
  bind(id: string, binding: { conversation_id?: string; session_id?: string }): void {
    this.update(id, (r) => {
      if (!['dispatching', 'running'].includes(r.phase))
        throw new Error('Bridge task is not dispatching.');
      return { ...r, ...binding };
    });
  }
  addDescendant(id: string, conversationId: string): void {
    this.update(id, (record) => {
      if (!record.marker || record.marker.node.expires_at <= this.now())
        throw new Error('Bridge thread has expired.');
      const ids = [...new Set([...(record.descendant_ids ?? []), BridgeId.parse(conversationId)])];
      if (ids.length > 128) throw new Error('Bridge descendant chat capacity reached.');
      return { ...record, descendant_ids: ids };
    });
  }
  admit(id: string, admission: BridgeAdmission): BridgeRecord {
    return this.update(id, (r) => {
      if (terminal.has(r.phase) || r.admission.kind !== 'pending') return r;
      return {
        ...r,
        admission: AdmissionSchema.parse(admission),
        phase: admission.kind === 'admitted' || admission.kind === 'claimed' ? 'running' : r.phase,
      };
    });
  }
  finish(id: string, outcome: z.infer<typeof OutcomeSchema>, text: string): BridgeRecord {
    if (Buffer.byteLength(text) > BRIDGE_RESULT_BYTES) {
      outcome = 'failed';
      text = 'Bridge result exceeded 8 MiB. Read the original output on the receiving machine.';
    }
    return this.update(id, (r) =>
      terminal.has(r.phase)
        ? r
        : {
            ...r,
            phase: 'finished',
            outcome,
            text,
            digest: bridgeHash(text),
          },
    );
  }
  unknown(id: string, reason: string): void {
    this.update(id, (r) => (terminal.has(r.phase) ? r : { ...r, phase: 'unknown', reason }));
  }
  acknowledge(id: string, digest: string): void {
    BridgeDigest.parse(digest);
    this.update(id, (r) => {
      if (r.phase === 'acked' && r.digest === digest) return r;
      if (r.phase !== 'finished' || r.digest !== digest)
        throw new BridgeError(
          409,
          'digest_conflict',
          'Only a finished matching bridge verdict can be acknowledged.',
          true,
        );
      // A single atomic replacement is the tombstone AND text deletion.
      return {
        v: 1,
        id: r.id,
        pair_id: r.pair_id,
        hash: r.hash,
        accepted_at: r.accepted_at,
        updated_at: this.now(),
        owner: r.owner,
        phase: 'acked',
        admission: r.admission,
        digest,
        ...(r.marker ? { marker: r.marker } : {}),
        ...(r.target ? { target: r.target } : {}),
        ...(r.local_source ? { local_source: r.local_source } : {}),
        ...(r.conversation_id ? { conversation_id: r.conversation_id } : {}),
        ...(r.session_id ? { session_id: r.session_id } : {}),
        ...(r.descendant_ids ? { descendant_ids: r.descendant_ids } : {}),
      };
    });
  }
  page(id: string, offset = 0): Record<string, unknown> {
    const r = this.get(id);
    if (!r) throw new BridgeError(404, 'unknown_id', 'Unknown bridge exchange.');
    if (r.phase === 'finished') {
      if (r.text === undefined)
        throw new BridgeError(500, 'storage_error', 'Finished bridge exchange lacks text.', true);
      const bytes = Buffer.from(r.text);
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        offset > bytes.length ||
        offset % BRIDGE_PAGE_BYTES !== 0
      )
        throw new BridgeError(400, 'invalid_request', 'Invalid bridge verdict offset.', true);
      const end = Math.min(offset + BRIDGE_PAGE_BYTES, bytes.length);
      return {
        exchange_id: id,
        state: r.phase,
        outcome: r.outcome,
        sha256: r.digest,
        total_bytes: bytes.length,
        offset,
        data: bytes.subarray(offset, end).toString('base64'),
        ...(end < bytes.length ? { next_offset: end } : {}),
      };
    }
    return {
      exchange_id: id,
      state: r.phase,
      ...(!terminal.has(r.phase)
        ? { admission: r.admission, ...(r.reason ? { reason: r.reason } : {}) }
        : {}),
    };
  }
  prepare(request: BridgeSend, source: BridgeSource): BridgeOutgoing {
    const file = this.file('outgoing', request.request_id);
    if (fs.existsSync(file))
      throw new BridgeError(409, 'id_conflict', 'Outgoing bridge id already exists.');
    this.assertQuota();
    const record = OutgoingSchema.parse({
      v: 1,
      id: request.request_id,
      pair_id: this.pairId,
      source,
      request,
      hash: sendHash(request),
      phase: 'prepared',
      created_at: this.now(),
      updated_at: this.now(),
    });
    this.write('outgoing', record);
    return record;
  }
  updateOutgoing(
    id: string,
    source: BridgeSource,
    phase: BridgeOutgoing['phase'],
    result?: { text: string; digest: string },
    reason?: string,
  ): BridgeOutgoing {
    const before = this.outgoing(id, source);
    const record = OutgoingSchema.parse({
      ...before,
      phase,
      updated_at: this.now(),
      ...(result ?? {}),
      ...(reason ? { reason: reason.slice(0, 1000) } : {}),
    });
    this.write('outgoing', record);
    return record;
  }
  acceptedOutgoing(id: string, source: BridgeSource, remoteConversationId?: string): void {
    const before = this.outgoing(id, source);
    const next = OutgoingSchema.parse({
      ...before,
      phase: 'accepted',
      updated_at: this.now(),
      ...(remoteConversationId ? { remote_conversation_id: remoteConversationId } : {}),
    });
    this.write('outgoing', next);
  }
  conversationParent(source: BridgeSource, conversationId: string) {
    for (const record of this.listOutgoing()) {
      if (
        record.remote_conversation_id === conversationId &&
        record.source.kind === source.kind &&
        record.source.id === source.id &&
        record.source.workspace_id === source.workspace_id
      )
        if (record.request) return record.request.thread.parent;
    }
    throw new BridgeError(
      403,
      'not_accepted',
      'No bridge chat belongs to this local source and conversation.',
    );
  }
  recover(isAlive: (owner: BridgeOwner) => boolean): void {
    for (const r of this.list()) {
      if (terminal.has(r.phase) || r.phase === 'unknown' || isAlive(r.owner)) continue;
      if (r.phase === 'accepted')
        this.finish(r.id, 'failed', 'Receiver restarted before dispatch; no task was started.');
      else
        this.unknown(
          r.id,
          'Receiver restarted after dispatch may have begun. Do not resend automatically.',
        );
    }
    for (const r of this.listOutgoing()) {
      if (r.phase === 'prepared' || r.phase === 'attempted')
        this.updateOutgoing(
          r.id,
          r.source,
          'unknown',
          undefined,
          'Sender restarted; do not resend automatically.',
        );
    }
  }
  revoke(): void {
    for (const r of this.list())
      if (!terminal.has(r.phase))
        this.update(r.id, (value) => tombstone(value, 'revoked', this.now()));
  }
  sweep(): void {
    this.assertWriter();
    for (const r of this.list()) {
      if (!terminal.has(r.phase) && this.now() - r.accepted_at >= BRIDGE_DAY_MS)
        this.update(r.id, (value) => tombstone(value, 'expired', this.now()));
      else if (r.phase === 'finished' && this.now() - r.updated_at >= BRIDGE_DAY_MS)
        this.update(r.id, (value) => tombstone(value, 'expired', this.now()));
      else if (
        terminal.has(r.phase) &&
        r.phase !== 'finished' &&
        this.now() - r.updated_at >= 30 * BRIDGE_DAY_MS
      )
        fs.unlinkSync(this.file('records', r.id));
    }
    for (const r of this.listOutgoing()) {
      if (r.phase !== 'expired' && this.now() - r.updated_at >= BRIDGE_DAY_MS) {
        const retained = { ...r };
        delete retained.request;
        delete retained.text;
        this.write(
          'outgoing',
          OutgoingSchema.parse({ ...retained, phase: 'expired', updated_at: this.now() }),
        );
      } else if (r.phase === 'expired' && this.now() - r.updated_at >= 30 * BRIDGE_DAY_MS)
        fs.unlinkSync(this.file('outgoing', r.id));
    }
  }
}
function tombstone(record: BridgeRecord, phase: 'expired' | 'revoked', now: number): BridgeRecord {
  const retained = { ...record };
  delete retained.request;
  delete retained.text;
  delete retained.outcome;
  return { ...retained, phase, updated_at: now };
}
