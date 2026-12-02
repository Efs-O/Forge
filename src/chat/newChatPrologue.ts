/** Serializes model selection, chat creation, and model pinning across chat-opening paths. */
let newChatPrologue: Promise<unknown> = Promise.resolve();

/** Run `run` alone among the chat-opening prologues. A failed prologue (a chat
 *  cap, an unknown model) must not poison the line, so the next open still gets
 *  its turn at the lock. */
export function inNewChatPrologueLock<T>(run: () => Promise<T>): Promise<T> {
  const next = newChatPrologue.then(run, run);
  newChatPrologue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}
