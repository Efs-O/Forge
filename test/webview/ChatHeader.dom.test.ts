// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { ChatHeader, ChatHeaderControls } =
  await import('../../webview-ui/src/components/ChatHeader');
const { Header } = await import('../../webview-ui/src/components/Header');
const { TokenBudget } = await import('../../webview-ui/src/components/TokenBudget');
import type { AgentLinks } from '../../src/agentMesh/links/chatAgentLinks';
const React = await import('react');

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render(onRename?: (title: string) => void, workFolder?: string): void {
  act(() => {
    root.render(
      React.createElement(ChatHeader, {
        title: 'hello man',
        workFolder,
        onRename,
      }),
    );
  });
}

/** The top-bar controls (links strip + toolbar) as AppView passes them to Header. */
function renderControls(
  props: Partial<React.ComponentProps<typeof ChatHeaderControls>> = {},
): void {
  act(() => {
    root.render(
      React.createElement(ChatHeaderControls, {
        historyExpanded: false,
        onNew: vi.fn(),
        onToggleHistory: vi.fn(),
        onUnlinkAgent: vi.fn(),
        ...props,
      }),
    );
  });
}

const title = (): HTMLElement | null => container.querySelector('#chat-header-title');
const input = (): HTMLInputElement | null =>
  container.querySelector<HTMLInputElement>('#chat-header-title-input');

function link(kind: 'claude' | 'codex' | 'copilot', sessionId: string, title: string) {
  return {
    kind,
    sessionId,
    cwd: 'C:/repo',
    title,
    linkedAt: 1,
    lastUsedAt: 1,
    origin: 'forge-created' as const,
  };
}

function edit(value: string, key: string): void {
  act(() => title()!.click());
  act(() => {
    input()!.value = value;
    input()!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
  });
}

describe('ChatHeader title rename', () => {
  it('shows the worktree basename with its full path tooltip and omits the badge without a folder', () => {
    render(undefined, 'C:/repo/worktrees/agent-c');
    expect(container.querySelector('#work-folder-badge')?.textContent).toBe('agent-c');
    expect(container.querySelector('#work-folder-badge')?.getAttribute('title')).toBe(
      'C:/repo/worktrees/agent-c',
    );
    act(() => root.render(React.createElement(ChatHeader, { title: 'hello man' })));
    expect(container.querySelector('#work-folder-badge')).toBeNull();
  });
  it('renames the chat when the clicked title is edited and Enter pressed', () => {
    const onRename = vi.fn();
    render(onRename);
    edit('Renamed chat', 'Enter');
    expect(onRename).toHaveBeenCalledWith('Renamed chat');
    expect(input()).toBeNull();
  });

  it.each([
    ['Escape', 'discarded'],
    ['Enter', '   '],
    ['Enter', 'hello man'],
  ])('does not rename on %s with %j', (key, value) => {
    const onRename = vi.fn();
    render(onRename);
    edit(value, key);
    expect(onRename).not.toHaveBeenCalled();
    expect(input()).toBeNull();
  });

  it('is plain text when there is no conversation to rename', () => {
    render(undefined);
    expect(title()!.tagName).toBe('SPAN');
    act(() => title()!.click());
    expect(input()).toBeNull();
  });

  it('has no Link button in the toolbar and hides the link strip until a session exists', () => {
    renderControls();
    expect(container.querySelector('#agent-link-toolbar-btn')).toBeNull();
    expect(container.querySelector('#agent-links-strip')).toBeNull();
  });

  it('shows compact linked state and a direct Unlink action without a duplicated title strip', () => {
    renderControls({
      agentLinks: {
        claude: link('claude', '11111111-1111-4111-8111-111111111111', 'Forge · hello man'),
      },
    });
    const group = container.querySelector<HTMLElement>('.agent-link-group')!;
    expect(group.textContent).toContain('Claude');
    expect(group.textContent).toContain('Linked');
    expect(group.textContent).not.toContain('Forge · hello man');
    expect(group.textContent).not.toContain('Last used');
    expect(group.title).toContain('Forge · hello man');
    expect(group.title).toContain('Last used');
    const unlink = container.querySelector<HTMLButtonElement>('.agent-link-group button')!;
    expect(unlink.textContent).toBe('Unlink');
    expect(unlink.getAttribute('aria-label')).toBe('Unlink Claude');
  });

  it('keeps linked agent groups side by side and unlinks only the selected kind', () => {
    const onUnlink = vi.fn();
    renderControls({
      onUnlinkAgent: onUnlink,
      agentLinks: {
        codex: link('codex', '22222222-2222-4222-8222-222222222222', 'Codex task'),
        claude: link('claude', '11111111-1111-4111-8111-111111111111', 'Claude task'),
      },
    });
    const groups = Array.from(container.querySelectorAll('.agent-link-group'));
    expect(groups).toHaveLength(2);
    act(() => groups[0]!.querySelector('button')!.click());
    expect(onUnlink).toHaveBeenCalledTimes(1);
    expect(onUnlink).toHaveBeenCalledWith('codex');
  });

  it('uses the actual Forge icon asset and the agreed compact type sizes on the owned header', () => {
    act(() =>
      root.render(
        React.createElement(Header, {
          workspace: {
            name: 'Forge',
            path: 'C:/repo',
            extraRoots: 0,
            stale: false,
            forgeIconUri: 'vscode-webview://forge-icon.svg',
          },
        }),
      ),
    );
    const mark = container.querySelector<HTMLElement>('#forge-mark');
    expect(mark?.style.maskImage).toContain('forge-icon.svg');
    expect(mark?.style.webkitMaskImage).toContain('forge-icon.svg');
    expect(container.querySelector('#forge-wordmark')?.textContent).toBe('Forge');
    const css = readFileSync('webview-ui/styles/layout.css', 'utf8');
    expect(css).toContain('width: 24px;');
    expect(css).toContain('font-size: 16px;');
    expect(css).toMatch(/#forge-wordmark \{[^}]*letter-spacing: 0\.12em;[^}]*\}/u);
    expect(css).toMatch(/#forge-wordmark \{[^}]*text-transform: uppercase;[^}]*\}/u);
    expect(container.querySelector('#workspace-root-name')?.textContent).toBe('');
    const chatCss = readFileSync('webview-ui/styles/chat-header.css', 'utf8');
    expect(chatCss).toContain('min-height: 36px;');
    expect(chatCss).toContain('font-size: 14px;');
  });
});

describe('ChatHeader messaged-chat chip', () => {
  const otherId = '8f53bf68-1111-4111-8111-111111111111';

  function renderChats(
    messagedChats?: { id: string; title: string }[],
    onOpenChat?: (id: string) => void,
    agentLinks?: AgentLinks,
  ): void {
    act(() => {
      root.render(
        React.createElement(ChatHeaderControls, {
          historyExpanded: false,
          onNew: vi.fn(),
          onToggleHistory: vi.fn(),
          onUnlinkAgent: vi.fn(),
          agentLinks,
          messagedChats,
          onOpenChat,
        }),
      );
    });
  }

  it('renders one chip per messaged chat with no Unlink, and opens that chat on click', () => {
    const onOpenChat = vi.fn();
    renderChats([{ id: otherId, title: 'Claude: Bug hunt A. Two lanes' }], onOpenChat);
    const strip = container.querySelector<HTMLElement>('#agent-links-strip')!;
    expect(strip.getAttribute('aria-label')).toBe('Linked agents and chats');
    const chips = Array.from(container.querySelectorAll<HTMLButtonElement>('.agent-link-forge'));
    expect(chips).toHaveLength(1);
    const chip = chips[0]!;
    expect(chip.tagName).toBe('BUTTON');
    expect(chip.getAttribute('aria-label')).toBe('Open chat Claude: Bug hunt A. Two lanes');
    expect(chip.getAttribute('title')).toBe(`Claude: Bug hunt A. Two lanes\n${otherId}`);
    expect(chip.textContent).toContain('Forge');
    expect(chip.textContent).toContain('Bug hunt A');
    expect(chip.textContent).not.toContain('Unlink');
    // The chip is the group itself: nothing nests inside it, so it cannot carry
    // the agent groups' Unlink button.
    expect(chip.querySelector('button')).toBeNull();
    act(() => chip.click());
    expect(onOpenChat).toHaveBeenCalledTimes(1);
    expect(onOpenChat).toHaveBeenCalledWith(otherId);
  });

  it('sits beside the agent groups without becoming one of their Unlink buttons', () => {
    renderChats([{ id: otherId, title: 'Bug hunt A' }], vi.fn(), {
      claude: link('claude', '11111111-1111-4111-8111-111111111111', 'Claude task'),
    });
    expect(container.querySelectorAll('.agent-link-group')).toHaveLength(2);
    const unlinks = Array.from(container.querySelectorAll('button'))
      .map((button) => button.getAttribute('aria-label') ?? '')
      .filter((label) => label.startsWith('Unlink'));
    expect(unlinks).toEqual(['Unlink Claude']);
  });

  it('shows the strip for messaged chats alone, and keeps it away for an empty list', () => {
    renderChats([]);
    expect(container.querySelector('#agent-links-strip')).toBeNull();
    renderChats([{ id: otherId, title: 'Bug hunt A' }]);
    expect(container.querySelector('#agent-links-strip')).not.toBeNull();
  });

  // 2026-12-15 (header cap lane): a coordinator chat grew the header row by
  // row, one chip per messaged chat. The strip now shows six and folds the
  // rest into a `+N` menu; agent chips are never capped.
  function manyChats(count: number): { id: string; title: string }[] {
    return Array.from({ length: count }, (_unused, index) => ({
      id: `chat-${index}`,
      title: `Chat number ${index + 1}`,
    }));
  }

  it('shows at most six Forge chips; the rest fold into +N; agent chips are never capped', () => {
    renderChats(manyChats(6));
    expect(container.querySelectorAll('.agent-link-forge')).toHaveLength(6);
    expect(container.querySelector('#forge-chip-overflow-btn')).toBeNull();

    renderChats(manyChats(10), vi.fn(), {
      claude: link('claude', '11111111-1111-4111-8111-111111111111', 'Claude task'),
      codex: link('codex', '22222222-2222-4222-8222-222222222222', 'Codex task'),
    });
    expect(container.querySelectorAll('.agent-link-forge')).toHaveLength(6);
    const overflow = container.querySelector<HTMLButtonElement>('#forge-chip-overflow-btn')!;
    expect(overflow.textContent).toBe('+4');
    expect(overflow.getAttribute('aria-label')).toBe('4 more Forge chats');
    expect(overflow.getAttribute('title')).toBe('4 more Forge chats');
    expect(overflow.getAttribute('aria-haspopup')).toBe('menu');
    expect(overflow.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('.agent-link-claude')).not.toBeNull();
    expect(container.querySelector('.agent-link-codex')).not.toBeNull();

    renderChats(manyChats(7));
    const single = container.querySelector<HTMLButtonElement>('#forge-chip-overflow-btn')!;
    expect(single.textContent).toBe('+1');
    expect(single.getAttribute('aria-label')).toBe('1 more Forge chats');
  });

  it('opens the overflow menu with the hidden chats in order, moves focus by keyboard, and chooses with Enter', () => {
    const onOpenChat = vi.fn();
    renderChats(manyChats(10), onOpenChat);
    const overflow = container.querySelector<HTMLButtonElement>('#forge-chip-overflow-btn')!;
    act(() => overflow.click());
    expect(overflow.getAttribute('aria-expanded')).toBe('true');
    const menu = container.querySelector('#forge-chip-overflow-menu')!;
    expect(menu.getAttribute('role')).toBe('menu');
    const items = Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitem"]'));
    expect(items.map((item) => item.textContent)).toEqual([
      'Chat number 7',
      'Chat number 8',
      'Chat number 9',
      'Chat number 10',
    ]);
    expect(document.activeElement).toBe(items[0]);
    act(() => {
      items[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(document.activeElement).toBe(items[1]);
    act(() => {
      items[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    });
    expect(document.activeElement).toBe(items[0]);
    act(() => {
      items[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onOpenChat).toHaveBeenCalledWith('chat-6');
    expect(container.querySelector('#forge-chip-overflow-menu')).toBeNull();
    expect(overflow.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(overflow);
  });

  it('closes on choice, Escape and an outside click, each returning focus to +N', () => {
    const onOpenChat = vi.fn();
    renderChats(manyChats(10), onOpenChat);
    const overflow = container.querySelector<HTMLButtonElement>('#forge-chip-overflow-btn')!;

    act(() => overflow.click());
    let items = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
    act(() => items[2]!.click());
    expect(onOpenChat).toHaveBeenCalledWith('chat-8');
    expect(container.querySelector('#forge-chip-overflow-menu')).toBeNull();
    expect(document.activeElement).toBe(overflow);

    act(() => overflow.click());
    items = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
    act(() => {
      items[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(container.querySelector('#forge-chip-overflow-menu')).toBeNull();
    expect(document.activeElement).toBe(overflow);

    act(() => overflow.click());
    act(() => {
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(container.querySelector('#forge-chip-overflow-menu')).toBeNull();
    expect(document.activeElement).toBe(overflow);
  });
});

describe('TokenBudget compaction forecast hint', () => {
  it('shows the threshold tick and explains the next-request forecast in the title', () => {
    act(() =>
      root.render(
        React.createElement(TokenBudget, { tokenUsed: 12_000, tokenMax: 32_768, compactAt: 0.85 }),
      ),
    );

    const budget = container.querySelector<HTMLElement>('#token-budget');
    const tick = container.querySelector<HTMLElement>('#token-budget-compact-at');
    expect(tick).not.toBeNull();
    expect(tick?.style.left).toBe('85%');
    expect(budget?.title).toBe(
      `${(12_000).toLocaleString()} / ${(32_768).toLocaleString()} tokens in the last request. ` +
        `Auto-compact runs when the next request is forecast at ≥ ${(27_853).toLocaleString()} ` +
        `(85%) — that forecast includes the newest reply and tool results, so it can fire while this bar reads lower.`,
    );

    act(() =>
      root.render(React.createElement(TokenBudget, { tokenUsed: 12_000, tokenMax: 32_768 })),
    );
    expect(container.querySelector('#token-budget-compact-at')).toBeNull();
    expect(container.querySelector<HTMLElement>('#token-budget')?.title).toBe(
      `${(12_000).toLocaleString()} / ${(32_768).toLocaleString()} tokens used`,
    );
  });

  it('renders nothing at tokenMax 0', () => {
    act(() => root.render(React.createElement(TokenBudget, { tokenUsed: 500, tokenMax: 0 })));
    expect(container.querySelector('#token-budget')).toBeNull();
  });
});
