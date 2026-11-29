import type { SendPipeline } from './SendPipeline';

/** Focused bridge seam, kept outside the sidebar lifecycle owner. */
export function bridgeConversationWriter(
  persist: (id: string) => Promise<boolean>,
  sync: () => void,
) {
  return async (id: string): Promise<void> => {
    if (!(await persist(id))) throw new Error('Bridge conversation could not be persisted.');
    sync();
  };
}
export function bridgeReplySender(send: () => SendPipeline) {
  return (id: string, text: string, onStarted?: () => void) =>
    send().send(
      text,
      undefined,
      id,
      { origin: { kind: 'chat' }, internal: true, ...(onStarted ? { onStarted } : {}) },
      { echoPrompt: false },
    );
}
