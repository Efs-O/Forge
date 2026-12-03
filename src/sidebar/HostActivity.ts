/** Host-originated events that a paired remote chat should hear about.
 * Use one event for host actions not covered by compaction, notify_user, or streamed progress.
 */
export interface HostActivityEvent {
  /** Ready to send. The host phrases it; transports do not compose text. */
  text: string;
  /**
   * Absent means window-scoped — it reaches every chat bound to this
   * workspace. Unloading a model is a property of the window, not of whichever
   * conversation happened to be in front, and addressing it to one
   * conversation would skip a paired chat bound to a different one.
   */
  conversationId?: string;
  /** Untyped state changes follow `/notify`; muting answer echoes must not hide events like chat cleared.
   * Turn and failure echoes defer to remote progress; `/mirror off` suppresses answers, not failures.
   */
  kind?: 'turn' | 'failure' | 'prompt';
  /** This activity opens the agent-originated answer sequence; skip progress edits for that turn. */
  suppressProgress?: boolean;
  /**
   * The turn's own speed line, carried beside the text rather than inside it.
   *
   * It is display-only: the answer text that becomes the conversation's message,
   * the persisted transcript and the model's next request never see it, because
   * a model that reads its own speed lines learns to write fake ones. Only the
   * transport that shows speeds appends it, to the last part of the answer.
   */
  speedLine?: string;
  /**
   * Transient status the user does not need to keep — a model unloaded, the
   * backend restarted. True means the transport deletes the delivered message
   * after `delete_command_replies_after`, the same delay that governs command
   * replies. Absent/false keeps the message, which is what every other
   * host-activity event does.
   */
  ephemeral?: boolean;
}

export type HostActivityListener = (event: HostActivityEvent) => void;
