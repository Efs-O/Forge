/** Remembers unanswered approvals per key for the current turn, so a repeat does not reopen a card and one ignored key cannot silence unrelated approvals. */
export class ApprovalTimeoutState {
  /** chat id → the approval keys that went unanswered, with their timeout in minutes. */
  private readonly timedOut = new Map<string, Map<string, number>>();

  /** Start a user turn: that chat may wait for any approval card again. */
  beginTurn(conversationId: string): void {
    this.timedOut.delete(conversationId);
  }

  /** Drop the state when a conversation is closed or deleted. */
  clear(conversationId: string): void {
    this.timedOut.delete(conversationId);
  }

  /** A chat already gave this approval a chance: its next call gets that timeout, not a card. */
  timedOutResult(
    conversationId: string,
    carryKey: string,
    detail?: string,
  ): { kind: 'timeout'; minutes: number; carried: true; detail?: string } | undefined {
    const minutes = this.timedOut.get(conversationId)?.get(carryKey);
    return minutes === undefined
      ? undefined
      : {
          kind: 'timeout',
          minutes,
          carried: true,
          ...(detail !== undefined ? { detail } : {}),
        };
  }

  /** Record the timeout for this one approval, so a later call needing it does not
   *  wait twice. A call needing a DIFFERENT approval still gets its own card, and
   *  the turn itself continues. Only a timeout calls this — an answered card and a
   *  cancellation do not. */
  record(conversationId: string, carryKey: string, minutes: number): void {
    let keys = this.timedOut.get(conversationId);
    if (!keys) {
      keys = new Map();
      this.timedOut.set(conversationId, keys);
    }
    keys.set(carryKey, minutes);
  }

  clearAll(): void {
    this.timedOut.clear();
  }
}
