/** Owns per-conversation secret-read and untrusted-content marks used by fetch and outbound-egress gates. Untrusted state is reconciled from live state, the persisted timestamp, and registry-classified transcript rows, keeping the earliest mark so a lost save fails closed; the secret mark is memory-only because the read already required approval. */

import { neverRanResult } from './toolResultView';

/** A tool row, as a conversation transcript holds it: the tool that produced it
 *  and the time it was produced. Structural, so this file needs no import of the
 *  transcript type and a test can hand it plain objects. */
export interface TranscriptToolRow {
  role: string;
  /** The tool that made this row, as the transcript names it (`name`). */
  name?: string;
  /** The result text the tool returned, as the transcript stores it. Optional and
   *  `unknown` because this table stays structural: a caller that only has the
   *  times can hand rows without it, and a test can hand plain objects. It is read
   *  for one question only — whether this call ever ran (`neverRanResult`), which
   *  is what tells a refused fetch from a fetch that brought a page in. */
  content?: unknown;
  createdAt?: number;
  stampedAt?: number;
}

/** The part of a conversation this file needs to keep its flag in step: the id,
 *  the persisted flag, and the rows it can re-derive the flag from. */
export interface UntrustedFlagConversation {
  id: string;
  /** Moment outside content first entered this chat, written by the host and
   *  persisted with the conversation. Absent means nothing has stamped it yet —
   *  which is what makes the transcript re-derivation matter. */
  untrusted_since_ms?: number;
  messages: readonly TranscriptToolRow[];
}

/** Activation-scoped owner of conversation taint. */
export class ExfilTaintStore {
  private readonly chatsThatReadSecret = new Set<string>();
  private readonly secretReadReasons = new Map<string, { pattern: string; excerpt: string }>();
  private readonly chatsWithUntrustedContent = new Map<string, number>();

  /** Called when an approved read of a secret path actually ran in this chat. */
  markConversationReadSecret(
    conversationId: string | undefined,
    pattern = 'secret path',
    excerpt = 'approved read',
  ): void {
    if (!conversationId) return;
    this.chatsThatReadSecret.add(conversationId);
    if (!this.secretReadReasons.has(conversationId)) {
      this.secretReadReasons.set(conversationId, {
        pattern: pattern.slice(0, 100),
        excerpt: excerpt.replace(/\s+/gu, ' ').trim().slice(0, 120),
      });
    }
  }

  /** The first read that tainted this chat, for the next owner-facing egress card. */
  conversationSecretReadReason(conversationId: string | undefined): string | undefined {
    if (!conversationId || !this.chatsThatReadSecret.has(conversationId)) return undefined;
    const reason = this.secretReadReasons.get(conversationId);
    if (!reason) return 'this chat has read a secret path';
    return `this chat read a secret path (${reason.pattern}, from: ${reason.excerpt}); approve sends this request anyway`;
  }

  /** A taint card's reason: the recorded secret read, or a fallback when none was
   *  recorded. One string for every egress gate (web_fetch, open_url_in_browser). */
  secretReadCardReason(conversationId: string | undefined): string {
    return (
      this.conversationSecretReadReason(conversationId) ??
      'this chat has read a secret path, so nothing more leaves it without you'
    );
  }

  /** Has this chat read (or been approved to read) a secret file? */
  hasConversationReadSecret(conversationId: string | undefined): boolean {
    return conversationId !== undefined && this.chatsThatReadSecret.has(conversationId);
  }

  /** Marks the first external-content result for a conversation; later results never move the timestamp forward. */
  markConversationReadUntrusted(
    conversationId: string | undefined,
    since: number = Date.now(),
    conversation?: UntrustedFlagConversation,
  ): void {
    if (!conversationId) return;
    const existing = this.chatsWithUntrustedContent.get(conversationId);
    const persisted = conversation?.untrusted_since_ms;
    const earliest = Math.min(since, existing ?? since, persisted ?? since);
    this.chatsWithUntrustedContent.set(conversationId, earliest);
    if (conversation) conversation.untrusted_since_ms = earliest;
  }

  /** Has this chat had outside content in it? */
  hasConversationReadUntrusted(conversationId: string | undefined): boolean {
    return conversationId !== undefined && this.chatsWithUntrustedContent.has(conversationId);
  }

  /**
   * Is anything in this chat an outside choice — a page read, or a secret read?
   *
   * Both answers mean the same thing to the egress rule, and this is where they
   * are joined, so no caller has to remember that the other flag exists.
   */
  conversationIsFlagged(conversationId: string | undefined): boolean {
    return (
      this.hasConversationReadUntrusted(conversationId) ||
      this.hasConversationReadSecret(conversationId)
    );
  }

  /** Chat closed, `/clearChat`, window reload: the flag goes with the chat. */
  private clearConversationSecretState(conversationId?: string): void {
    if (conversationId === undefined) {
      this.chatsThatReadSecret.clear();
      this.secretReadReasons.clear();
    } else {
      this.chatsThatReadSecret.delete(conversationId);
      this.secretReadReasons.delete(conversationId);
    }
  }

  /** Every chat currently flagged — for the tests that prove clearing works. */
  conversationsWithSecretRead(): string[] {
    return [...this.chatsThatReadSecret];
  }

  /** The untrusted-content flag, cleared with the chat. `undefined` clears every chat. */
  private clearConversationUntrustedState(conversationId?: string): void {
    if (conversationId === undefined) this.chatsWithUntrustedContent.clear();
    else this.chatsWithUntrustedContent.delete(conversationId);
  }

  /** Every chat that currently carries outside content. */
  conversationsWithUntrustedContent(): string[] {
    return [...this.chatsWithUntrustedContent.keys()];
  }

  /**
   * Clear BOTH flags for one chat, or for every chat.
   *
   * They clear together because they start together: a new chat, or `/clear`, is a
   * chat that has read nothing, and a half-cleared chat would keep paying egress
   * cards for content its transcript no longer has.
   */
  clearConversation(conv: UntrustedFlagConversation): void {
    this.clearConversationSecretState(conv.id);
    this.clearConversationUntrustedState(conv.id);
    delete conv.untrusted_since_ms;
  }

  evictConversation(conversationId: string): void {
    this.clearConversationSecretState(conversationId);
    this.clearConversationUntrustedState(conversationId);
  }

  resetForTests(): void {
    this.chatsThatReadSecret.clear();
    this.secretReadReasons.clear();
    this.chatsWithUntrustedContent.clear();
  }

  /** Rebuilds the earliest external-content mark from transcript rows so a lost saved timestamp fails closed; classifies rows through the registry because MCP tool names are dynamic. */
  deriveUntrustedSinceMs(
    rows: readonly TranscriptToolRow[],
    isUntrustedResult: (toolName: string) => boolean,
  ): number | undefined {
    let earliest: number | undefined;
    for (const row of rows) {
      if (row.role !== 'tool' || !row.name || !isUntrustedResult(row.name)) continue;
      // A call refused before its handler ran brought nothing in, so it is not
      // evidence this chat read outside content: a `web_fetch` a policy denied left
      // no page, and flagging on it made the NEXT call pay an egress card for a read
      // that never happened. Every other row still flags — a row with no `content`
      // at all, and an `Error:` whose handler may have read a page before it failed.
      // That is the fail-CLOSED direction: only a row that can be proved to have run
      // nowhere is skipped.
      if (typeof row.content === 'string' && neverRanResult(row.content)) continue;
      const at = row.stampedAt ?? row.createdAt;
      // A row with no time still flags the chat: the flag is the fact, not the
      // timestamp, and a fact cannot be un-learned because its clock went missing.
      if (at === undefined) return 0;
      if (earliest === undefined || at < earliest) earliest = at;
    }
    return earliest;
  }

  hydrateConversation(
    conversation: UntrustedFlagConversation,
    registry: { get(name: string): { untrustedResult?: boolean } | undefined },
  ): number | undefined {
    return this.syncConversationUntrustedFlag(
      conversation,
      (name) => registry.get(name)?.untrustedResult === true,
    );
  }

  /** Synchronizes the earliest mark across the conversation record, transcript, and live map; a stored mark survives transcript compaction. Returns `undefined` when no external content was read. */
  syncConversationUntrustedFlag(
    conversation: UntrustedFlagConversation,
    isUntrustedResult: (toolName: string) => boolean,
  ): number | undefined {
    const stored = conversation.untrusted_since_ms;
    const derived = this.deriveUntrustedSinceMs(conversation.messages, isUntrustedResult);
    const live = this.chatsWithUntrustedContent.get(conversation.id);
    const candidates = [stored, derived, live].filter(
      (value): value is number => value !== undefined,
    );
    let effective: number | undefined;
    for (const value of candidates) {
      if (effective === undefined || value < effective) effective = value;
    }
    if (effective === undefined) return undefined;
    // The host's copy and the store's copy must not drift: this is the single
    // place that reconciles them, and both readers see the same number after it.
    conversation.untrusted_since_ms = effective;
    this.markConversationReadUntrusted(conversation.id, effective);
    return effective;
  }

  /** Checks live, persisted, and transcript state before a gate; transcript rows are classified by the tool that produced them, not the tool currently being decided. */
  carriesUntrustedContent(
    conversationId: string | undefined,
    conversation: UntrustedFlagConversation | undefined,
    registry: { get(name: string): { untrustedResult?: boolean } | undefined },
  ): boolean {
    const isUntrustedResult = (name: string): boolean =>
      registry.get(name)?.untrustedResult === true;
    if (conversation)
      return this.syncConversationUntrustedFlag(conversation, isUntrustedResult) !== undefined;
    // No conversation in reach means there is nothing to reconcile, so the live mark
    // is all that can answer. Only tests reach this line today; a production caller
    // that ever dispatches without a conversation has to fail CLOSED here, not read
    // the chat as clean — Claude named this when reviewing BL-028.
    return this.hasConversationReadUntrusted(conversationId);
  }
}
