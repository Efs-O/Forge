/**
 * Which approvals each chat has already given up on, and what its next call gets.
 *
 * Split out of `ToolApprovalService.ts`, which crossed ESLint's 500-line stop when
 * phase 4's flagged-exit rule arrived. One concern, no queue: once an approval in a
 * chat has gone unanswered, a later call that needs THE SAME approval resolves as
 * the same timeout rather than opening a new card, because nobody is answering
 * cards in this window and a second wait would stop the run for exactly the reason
 * the first did.
 *
 * It used to be one mark per chat, which made that promise outstrip its meaning:
 * an ignored `schedule_wake` card silenced every later approval in the turn, so
 * `manage_jobs create` came back `Not run` with a card the owner never saw
 * (2026-11-13 lab, rep 21). The mark is now per approval key — the same key the
 * card offered to allow, or the tool name when the card had no key — so ignoring
 * one thing stops that thing and nothing else. The queue stays the service's own;
 * this is only the turn-local memory of what happened, dropped at the start of the
 * next turn and when the chat closes.
 */
export class ApprovalTimeoutState {
  /** chat id → the approval keys that went unanswered, each with the minutes it waited. */
  private readonly timedOut = new Map<string, Map<string, number>>();
  /** Chats whose turn must end: an owner card in one went unanswered. The carry
   *  keys above only stop that one approval being asked twice; this is the chat-wide
   *  verdict the tool-calling loop reads between rounds, because a run nobody is
   *  watching must stop acting on the repo rather than come back ten minutes later
   *  and carry on as if the owner had answered. */
  private readonly stoppedTurns = new Set<string>();

  /** Start a user turn: that chat may wait for a card again, and may run rounds again. */
  beginTurn(conversationId: string): void {
    this.timedOut.delete(conversationId);
    this.stoppedTurns.delete(conversationId);
  }

  /** Drop the state when a conversation is closed or deleted. */
  clear(conversationId: string): void {
    this.timedOut.delete(conversationId);
    this.stoppedTurns.delete(conversationId);
  }

  /** A chat already gave this approval a chance: its next call gets that timeout, not a card. */
  timedOutResult(
    conversationId: string,
    carryKey: string,
  ): { kind: 'timeout'; minutes: number; carried: true } | undefined {
    const minutes = this.timedOut.get(conversationId)?.get(carryKey);
    return minutes === undefined ? undefined : { kind: 'timeout', minutes, carried: true };
  }

  /** Record the timeout for this one approval, so a later call needing it does not
   *  wait twice. A call needing a DIFFERENT approval still gets its own card.
   *
   *  It also marks this chat's turn over. Nobody answered the card, so the run has
   *  no one left to answer the next one either: the loop reads `turnStoppedFor`
   *  between rounds and ends the turn instead of asking the model to keep working.
   *  Only a timeout calls this — an answered card and a cancellation do not. */
  record(conversationId: string, carryKey: string, minutes: number): void {
    let keys = this.timedOut.get(conversationId);
    if (!keys) {
      keys = new Map();
      this.timedOut.set(conversationId, keys);
    }
    keys.set(carryKey, minutes);
    this.stoppedTurns.add(conversationId);
  }

  /** Whether this chat's turn must end where it stands: an owner card in it went
   *  unanswered. `beginTurn` clears it, so the next message the owner sends starts
   *  a turn that may wait for a card again. */
  turnStoppedFor(conversationId: string): boolean {
    return this.stoppedTurns.has(conversationId);
  }

  clearAll(): void {
    this.timedOut.clear();
    this.stoppedTurns.clear();
  }
}
