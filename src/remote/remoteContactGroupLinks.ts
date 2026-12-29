/**
 * The group-link lifecycle on the contact store draft: create, confirm,
 * verify and unbind. Split out of `RemoteContactStore.ts` when that file grew
 * past the 450-line cap; each function mutates the draft the store hands it
 * and returns the outcome, so the class keeps thin `contactMutate` wrappers
 * and no private member widens.
 */
import { randomBytes } from 'crypto';
import type { RemoteStoreState } from './RemoteStoreSchemas';
import type { RemoteContactGroupLinkRecord } from './types';

const GROUP_LINK_TTL_MS = 10 * 60_000;

export function createGroupLinkDraft(
  draft: RemoteStoreState,
  contactId: string,
  groupChatId: string,
  ownerId: string,
  groupTitle?: string,
): RemoteContactGroupLinkRecord | undefined {
  const contact = draft.contacts.find((item) => item.id === contactId);
  if (!contact || contact.status !== 'active' || contact.groupStatus === 'bound') return undefined;
  if (
    draft.contacts.some(
      (item) =>
        item.id !== contactId && item.status === 'active' && item.groupChatId === groupChatId,
    ) ||
    draft.contactGroupLinks.some(
      (item) => item.state === 'pending' && item.groupChatId === groupChatId,
    )
  ) {
    return undefined;
  }
  const now = Date.now();
  const link: RemoteContactGroupLinkRecord = {
    id: randomBytes(18).toString('base64url'),
    contactId,
    groupChatId,
    ...(groupTitle ? { groupTitle } : {}),
    ownerId,
    createdAt: now,
    expiresAt: now + GROUP_LINK_TTL_MS,
    updatedAt: now,
    state: 'pending',
  };
  for (const previous of draft.contactGroupLinks) {
    if (previous.contactId === contactId && previous.state === 'pending') {
      previous.state = 'cancelled';
      previous.updatedAt = now;
    }
  }
  contact.groupStatus = 'link_pending';
  contact.updatedAt = now;
  draft.contactGroupLinks.push(link);
  return link;
}

export function confirmGroupLinkDraft(
  draft: RemoteStoreState,
  linkId: string,
  ownerId: string,
): 'confirmed' | 'missing' | 'not_owned' | 'not_pending' | 'expired' | 'conflict' {
  const link = draft.contactGroupLinks.find((item) => item.id === linkId);
  if (!link) return 'missing';
  if (link.ownerId !== ownerId) return 'not_owned';
  if (link.state !== 'pending') return 'not_pending';
  const now = Date.now();
  if (now >= link.expiresAt) {
    link.state = 'expired';
    link.updatedAt = now;
    return 'expired';
  }
  const contact = draft.contacts.find((item) => item.id === link.contactId);
  if (!contact || contact.status !== 'active') {
    link.state = 'cancelled';
    link.updatedAt = now;
    return 'conflict';
  }
  if (
    draft.contacts.some(
      (item) =>
        item.id !== contact.id &&
        item.status === 'active' &&
        item.groupStatus === 'bound' &&
        item.groupChatId === link.groupChatId,
    )
  ) {
    return 'conflict';
  }
  contact.groupStatus = 'bound';
  contact.groupChatId = link.groupChatId;
  if (link.groupTitle) contact.groupTitle = link.groupTitle;
  contact.groupBoundAt = now;
  contact.groupVerifiedAt = undefined;
  contact.updatedAt = now;
  link.state = 'confirmed';
  link.updatedAt = now;
  return 'confirmed';
}

export function markGroupVerifiedDraft(
  draft: RemoteStoreState,
  contactId: string,
  groupChatId: string,
): boolean {
  const contact = draft.contacts.find(
    (item) =>
      item.id === contactId &&
      item.status === 'active' &&
      item.groupStatus === 'bound' &&
      item.groupChatId === groupChatId,
  );
  if (!contact) return false;
  contact.groupVerifiedAt = Date.now();
  contact.updatedAt = Date.now();
  return true;
}

export function unbindContactDraft(draft: RemoteStoreState, id: string): boolean {
  const contact = draft.contacts.find((item) => item.id === id);
  if (!contact) return false;
  contact.groupStatus = 'unbound';
  delete contact.groupChatId;
  delete contact.groupTitle;
  delete contact.groupBoundAt;
  delete contact.groupVerifiedAt;
  contact.updatedAt = Date.now();
  for (const link of draft.contactGroupLinks) {
    if (link.contactId === id && link.state === 'pending') {
      link.state = 'cancelled';
      link.updatedAt = Date.now();
    }
  }
  return true;
}
