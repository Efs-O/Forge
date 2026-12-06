import { useEffect } from 'react';

export interface KeyboardNavHandlers {
  models: string[];
  focused: string | null;
  onFocus: (name: string) => void;
  onToggleSelect: (name: string) => void;
  onOpenDrawer: (name: string) => void;
  onRemove: (name: string) => void;
  onPurge: (name: string) => void;
  onFocusFilter: () => void;
  onEscape: () => void;
  /** True while a modal (scan/groups/purge dialog) is open — suppresses list
   *  navigation so the modal owns keyboard input. */
  modalOpen: boolean;
}

const PAGE_SIZE = 10;

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const el = target;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

function handleEscapeAndFilterKey(e: KeyboardEvent, handlers: KeyboardNavHandlers): boolean {
  if (e.key === 'Escape') {
    handlers.onEscape();
    return true;
  }
  if (isEditableTarget(e.target)) return true;
  if (e.key !== '/') return false;

  e.preventDefault();
  handlers.onFocusFilter();
  return true;
}

function handleMovementKey(
  e: KeyboardEvent,
  models: string[],
  focused: string | null,
  onFocus: (name: string) => void,
): boolean {
  const index = focused ? models.indexOf(focused) : -1;
  switch (e.key) {
    case 'ArrowDown':
      e.preventDefault();
      onFocus(models[Math.min(index + 1, models.length - 1)] ?? models[0]);
      return true;
    case 'ArrowUp':
      e.preventDefault();
      onFocus(models[Math.max(index - 1, 0)] ?? models[0]);
      return true;
    case 'PageDown':
      e.preventDefault();
      onFocus(models[Math.min(index + PAGE_SIZE, models.length - 1)] ?? models[0]);
      return true;
    case 'PageUp':
      e.preventDefault();
      onFocus(models[Math.max(index - PAGE_SIZE, 0)] ?? models[0]);
      return true;
    case 'Home':
      e.preventDefault();
      onFocus(models[0]);
      return true;
    case 'End':
      e.preventDefault();
      onFocus(models[models.length - 1]);
      return true;
    default:
      return false;
  }
}

function handleFocusedModelKey(
  e: KeyboardEvent,
  focused: string | null,
  handlers: KeyboardNavHandlers,
): boolean {
  if (!focused) return false;
  switch (e.key) {
    case ' ':
      e.preventDefault();
      handlers.onToggleSelect(focused);
      return true;
    case 'Enter':
      e.preventDefault();
      handlers.onOpenDrawer(focused);
      return true;
    case 'Delete':
    case 'Backspace':
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) handlers.onPurge(focused);
      else handlers.onRemove(focused);
      return true;
    default:
      return false;
  }
}

/** Global keydown handling for the Model Manager master list (§2.3): ↑/↓
 *  move, PgUp/PgDn page, Home/End jump, Space multi-select, Enter open
 *  detail, Del remove-from-config, Ctrl+Del purge, `/` focuses filter, Esc
 *  closes drawer/clears selection. Inactive while typing in a field or while
 *  a modal is open. */
export function useKeyboardNav(handlers: KeyboardNavHandlers): void {
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent): void {
      if (handlers.modalOpen) return;
      if (handleEscapeAndFilterKey(e, handlers)) return;
      const { models, focused } = handlers;
      if (!models.length) return;
      if (handleMovementKey(e, models, focused, handlers.onFocus)) return;
      handleFocusedModelKey(e, focused, handlers);
    }

    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  });
}
