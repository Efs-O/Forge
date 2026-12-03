import type { RemoteChannel } from './types';
import type { RemoteAuth } from './RemoteAuth';
import type { RemoteRequestStore } from './RemoteRequestStore';
import type { RemoteOutboxDelivery } from './RemoteOutboxDelivery';

/** Deliver an outbox message to the owner; zero keeps it pending for retry. */
export async function deliverOwnerNotification(
  channel: RemoteChannel,
  auth: RemoteAuth,
  store: RemoteRequestStore,
  outbox: RemoteOutboxDelivery,
  text: string,
): Promise<number> {
  const ownerChatId = await auth.getOwner(channel.name);
  if (!ownerChatId) return 0;
  await store.notifyOutbox(channel.name, ownerChatId, text);
  outbox.kick();
  return 1;
}
