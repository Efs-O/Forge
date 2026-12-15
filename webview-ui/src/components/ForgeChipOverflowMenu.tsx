import React, { useEffect, useRef, useState } from 'react';
import { shortChatTitle } from '../../../src/chat/chatMessageText';

/** One hidden chat the `+N` menu can open. */
interface HiddenChat {
  id: string;
  title: string;
}

/** Which menu entry an arrow key moves from: the focused one, or the edge the
 *  arrow points at when nothing in the menu holds focus. */
function focusedIndex(items: (HTMLButtonElement | null)[]): number {
  return items.findIndex((item) => item === document.activeElement);
}

/** The menu itself: one entry per hidden chat, in the strip's order. */
function OverflowMenu({
  hidden,
  itemRefs,
  onKeyDown,
  onChoose,
}: {
  hidden: HiddenChat[];
  itemRefs: React.RefObject<(HTMLButtonElement | null)[]>;
  onKeyDown: (event: React.KeyboardEvent<HTMLDivElement>) => void;
  onChoose: (id: string) => void;
}): React.ReactElement {
  return (
    <div id="forge-chip-overflow-menu" role="menu" onKeyDown={onKeyDown}>
      {hidden.map((chat, index) => (
        <button
          type="button"
          role="menuitem"
          key={chat.id}
          ref={(element) => {
            itemRefs.current[index] = element;
          }}
          aria-label={`Open chat ${chat.title}`}
          title={`${chat.title}\n${chat.id}`}
          onClick={() => onChoose(chat.id)}
        >
          {shortChatTitle(chat.title)}
        </button>
      ))}
    </div>
  );
}

/**
 * The `+N` chip and its menu: the Forge chat chips past the header's cap.
 * Choosing a hidden chat opens it; every close path — choice, Escape and an
 * outside click — returns focus to the chip. Agent chips are never capped and
 * never land in the menu (ChatHeader renders them beside this component).
 */
export function ForgeChipOverflow({
  hidden,
  onOpenChat,
}: {
  hidden: HiddenChat[];
  onOpenChat?: ((id: string) => void) | undefined;
}): React.ReactElement {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const chipRef = useRef<HTMLButtonElement>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const count = hidden.length;

  const close = (): void => {
    setOpen(false);
    chipRef.current?.focus();
  };

  const choose = (id: string): void => {
    onOpenChat?.(id);
    close();
  };

  // Focus lands on the first entry when the menu opens.
  useEffect(() => {
    if (open) itemRefs.current[0]?.focus();
  }, [open]);

  // An outside click closes the menu, the same as Escape does.
  useEffect(() => {
    if (!open) return;
    const onOutside = (event: MouseEvent): void => {
      const target = event.target;
      if (!(target instanceof Node) || !wrapRef.current?.contains(target)) close();
    };
    document.addEventListener('mousedown', onOutside);
    return () => document.removeEventListener('mousedown', onOutside);
  }, [open]);

  const moveFocus = (step: number): void => {
    const items = itemRefs.current;
    if (items.length === 0) return;
    const current = focusedIndex(items);
    const next =
      current < 0
        ? step > 0
          ? 0
          : items.length - 1
        : (current + step + items.length) % items.length;
    items[next]?.focus();
  };

  const onMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
      return;
    }
    if (event.key === 'Enter') {
      const index = focusedIndex(itemRefs.current);
      const chosen = index >= 0 ? hidden[index] : undefined;
      if (chosen) {
        // preventDefault keeps the browser from synthesizing a second click.
        event.preventDefault();
        choose(chosen.id);
      }
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      moveFocus(event.key === 'ArrowDown' ? 1 : -1);
    }
  };

  return (
    <div id="forge-chip-overflow" ref={wrapRef}>
      <button
        id="forge-chip-overflow-btn"
        type="button"
        className="agent-link-group forge-chip-overflow-btn"
        ref={chipRef}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`${count} more Forge chats`}
        title={`${count} more Forge chats`}
        onClick={() => setOpen((value) => !value)}
      >
        +{count}
      </button>
      {open && (
        <OverflowMenu
          hidden={hidden}
          itemRefs={itemRefs}
          onKeyDown={onMenuKeyDown}
          onChoose={choose}
        />
      )}
    </div>
  );
}
