import React, { useEffect, useRef, useState } from 'react';
import type { AgentBoardToOption } from '../../../src/agentMesh/board/AgentBoardPanelMessages';
import { whoClass } from './boardView';

/** The always-offered last entry: post to the board and wake nobody. */
const NOBODY: AgentBoardToOption = {
  id: '',
  label: 'Nobody (just post, wake no one)',
  colour: '',
  group: 'chat',
  wakeable: true,
};

/** One menu row: the colour dot, the clean label — never a raw id — the full
 *  detail on hover, and a `wait-only` tag when posting here cannot wake the
 *  recipient. */
function OptionRow({
  option,
  active,
  selected,
  onPick,
}: {
  option: AgentBoardToOption;
  active: boolean;
  selected: boolean;
  onPick: (id: string) => void;
}): React.ReactElement {
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      className={`ab-picker-option${active ? ' ab-active' : ''}`}
      title={option.detail ?? option.label}
      onClick={() => onPick(option.id)}
    >
      <span className={`ab-dot${whoClass(option.colour)}`} />
      <span className="ab-picker-label">{option.label}</span>
      {!option.wakeable && <span className="ab-tag-wait">wait-only</span>}
    </button>
  );
}

/** The upward-opening menu: the window's open Forge chats above the thread's
 *  CLI sessions, with `Nobody (just post, wake no one)` last. */
function PickerMenu({
  chats,
  clis,
  highlight,
  value,
  onPick,
}: {
  chats: AgentBoardToOption[];
  clis: AgentBoardToOption[];
  highlight: number;
  value: string;
  onPick: (id: string) => void;
}): React.ReactElement {
  const group = (
    label: string,
    options: AgentBoardToOption[],
    offset: number,
  ): React.ReactElement => (
    <>
      <div className="ab-picker-group" role="group" aria-label={label}>
        {label}
      </div>
      {options.map((option, index) => (
        <OptionRow
          key={option.id}
          option={option}
          active={highlight === offset + index}
          selected={option.id === value}
          onPick={onPick}
        />
      ))}
    </>
  );
  return (
    <div className="ab-picker-menu" role="listbox" aria-label="Recipients">
      {chats.length > 0 && group('Forge chats', chats, 0)}
      {clis.length > 0 && group('Thread CLI agents', clis, chats.length)}
      <OptionRow
        option={NOBODY}
        active={highlight === chats.length + clis.length}
        selected={value === ''}
        onPick={onPick}
      />
    </div>
  );
}

/**
 * The `To` picker: a colour dot and the clean recipient name on the trigger,
 * and an upward-opening menu that groups the window's open Forge chats above
 * the thread's CLI sessions. Keyboard: Enter or Space opens and selects, the
 * arrow keys move the highlight, Escape closes; an outside click closes too.
 */
export function RecipientPicker({
  options,
  value,
  onChange,
  disabled,
}: {
  options: readonly AgentBoardToOption[];
  value: string;
  onChange: (id: string) => void;
  disabled?: boolean | undefined;
}): React.ReactElement {
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const chats = options.filter((option) => option.group === 'chat');
  const clis = options.filter((option) => option.group === 'cli');
  const entries = [...chats, ...clis, NOBODY];
  const chosen = entries.find((option) => option.id === value);

  const close = (): void => {
    setOpen(false);
    triggerRef.current?.focus();
  };

  const openMenu = (): void => {
    const current = entries.findIndex((option) => option.id === value);
    setHighlight(current < 0 ? entries.length - 1 : current);
    setOpen(true);
  };

  const pick = (id: string): void => {
    onChange(id);
    close();
  };

  // An outside click closes the menu, the same as Escape does.
  useEffect(() => {
    if (!open) return;
    const onOutside = (event: MouseEvent): void => {
      const target = event.target;
      if (!(target instanceof Node) || !wrapRef.current?.contains(target)) setOpen(false);
    };
    document.addEventListener('mousedown', onOutside);
    return () => document.removeEventListener('mousedown', onOutside);
  }, [open]);

  const onKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>): void => {
    if (!open) {
      if (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') {
        // preventDefault keeps the browser from synthesizing a second click.
        event.preventDefault();
        openMenu();
      }
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setHighlight((current) => (current + step + entries.length) % entries.length);
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onChange(entries[highlight]?.id ?? '');
      close();
    }
  };

  return (
    <div className="ab-picker" ref={wrapRef}>
      <button
        type="button"
        ref={triggerRef}
        className="ab-picker-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label="Recipient"
        disabled={disabled}
        onClick={() => (open ? close() : openMenu())}
        onKeyDown={onKeyDown}
      >
        <span className={`ab-dot${whoClass(chosen?.colour ?? '')}`} />
        <span className="ab-picker-label">
          {value === '' ? 'Nobody (just post)' : (chosen?.label ?? value)}
        </span>
        {chosen && !chosen.wakeable && <span className="ab-tag-wait">wait-only</span>}
      </button>
      {open && (
        <PickerMenu chats={chats} clis={clis} highlight={highlight} value={value} onPick={pick} />
      )}
    </div>
  );
}
