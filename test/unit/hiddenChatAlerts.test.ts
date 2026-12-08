import * as vscode from 'vscode';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import {
  invokeRegisteredCommand,
  isCommandRegistered,
  ProgressLocation,
  progressNotices,
  type FakeProgressNotice,
} from '../support/vscode';
import { HiddenChatAlerts } from '../../src/sidebar/hiddenChatAlerts';
import type { ToolApprovalSink } from '../../src/sidebar/approval/toolApprovalEvents';
import type { UserQuestionSink } from '../../src/sidebar/UserQuestionService';

afterEach(() => vi.restoreAllMocks());

const approvalEvent = (conversationId?: string) => ({
  id: 'approval-1',
  toolName: 'read_file',
  detail: 'Read src/index.ts',
  dangerous: false,
  conversationId,
});
const questionEvent = (conversationId?: string) => ({
  id: 'question-1',
  prompt: 'Continue?',
  specs: [],
  conversationId,
});

type GenerationFinished = (
  model: string | null,
  id: string | undefined,
  text: string | undefined,
  outcome: 'completed' | 'failed' | 'cancelled' | 'interrupted',
) => void;

function fixture(onFinished?: GenerationFinished) {
  let approval: ToolApprovalSink | undefined;
  let question: UserQuestionSink | undefined;
  const events: {
    onGenerationStarted?: (model: string | null, id?: string) => void;
    onGenerationFinished?: GenerationFinished;
    onTurnFailed?: (id: string | undefined, message: string) => void;
  } = onFinished ? { onGenerationFinished: onFinished } : {};
  let active = 'visible';
  let visible = true;
  let focused = true;
  const switchChat = vi.fn();
  const alerts = new HiddenChatAlerts({
    events,
    addApprovalSink: (sink) => {
      approval = sink;
      return { dispose: vi.fn() };
    },
    addQuestionSink: (sink) => {
      question = sink;
      return { dispose: vi.fn() };
    },
    sidebar: () => ({
      activeConversationId: active,
      // More than one chat, because the finish notice lists the chats that
      // finished: one conversation would make every list case a single-chat
      // case. `gone` (used below) is deliberately NOT in this list — a chat
      // this window does not have open.
      conversations: [
        { id: 'background', title: 'Fix the lease' },
        { id: 'other', title: 'Other chat' },
        { id: 'brackets', title: 'a [b] c' },
        { id: 'placeholder', title: 'Untitled chat' },
      ],
    }),
    view: () => ({ visible }) as vscode.WebviewView,
    switchConversation: switchChat,
    windowFocused: () => focused,
  });
  const noticesFrom = progressNotices.length;
  return {
    alerts,
    events,
    switchChat,
    approval: () => approval!,
    question: () => question!,
    setActive: (id: string) => {
      active = id;
    },
    setVisible: (value: boolean) => {
      visible = value;
    },
    setFocused: (value: boolean) => {
      focused = value;
    },
    /** Every notice THIS test opened, oldest first: the fake keeps the earlier
     *  tests' notices as well and has no reset hook. */
    notices: () => progressNotices.slice(noticesFrom),
    /** Of those, the ones still on screen. */
    pendingNotices: () => progressNotices.slice(noticesFrom).filter((notice) => notice.pending),
    /** The notice opened most recently — in a sequential test file, this test's
     *  last one. */
    lastNotice: (): FakeProgressNotice | undefined => progressNotices[progressNotices.length - 1],
  };
}

describe('HiddenChatAlerts', () => {
  it('alerts for hidden approvals and questions, then allows a later request after resolution', () => {
    const state = fixture();
    const toast = vi.spyOn(vscode.window, 'showInformationMessage').mockResolvedValue(undefined);
    state.approval().requested(approvalEvent('background'));
    state.approval().requested(approvalEvent('background'));
    expect(toast).toHaveBeenCalledOnce();
    state.approval().resolved({
      ...approvalEvent('background'),
      approved: false,
      decision: 'decline',
      reason: 'resolved',
    });
    state.question().asked(questionEvent('background'));
    expect(toast).toHaveBeenCalledTimes(2);
    state.alerts.dispose();
  });

  it('a finish or failure alert does not silence a later approval from the same chat', () => {
    const state = fixture();
    const toast = vi.spyOn(vscode.window, 'showInformationMessage').mockResolvedValue(undefined);
    const now = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    state.events.onGenerationStarted?.('model', 'background');
    now.mockReturnValue(70_000);
    state.events.onGenerationFinished?.('model', 'background', undefined, 'completed');
    state.events.onTurnFailed?.('background', 'backend stopped');
    state.approval().requested(approvalEvent('background'));
    // The finish alert is the self-closing notice now, so the popup count is
    // the failure and the approval only — and the finish still happened.
    expect(toast).toHaveBeenCalledTimes(2);
    expect(state.pendingNotices()).toHaveLength(1);
    state.alerts.dispose();
  });

  it('alerts for an unattributed failure and for a hidden turn lasting at least a minute', () => {
    const state = fixture();
    state.setVisible(false);
    const toast = vi.spyOn(vscode.window, 'showInformationMessage').mockResolvedValue(undefined);
    const now = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    state.events.onGenerationStarted?.('model', 'long');
    now.mockReturnValue(70_000);
    state.events.onGenerationFinished?.('model', 'long', undefined, 'completed');
    state.events.onTurnFailed?.(undefined, 'backend stopped');
    expect(toast).toHaveBeenCalledTimes(1);
    expect(state.pendingNotices()).toHaveLength(1);
    expect(state.lastNotice()?.options.title).toBe('A Forge chat finished a long-running turn.');
    state.alerts.dispose();
  });

  /** The measured incident (chat 14cd7203, 2026-11-24): a dangerous card opened
   *  in a chat the owner was not looking at and was answered 1.3 s later with no
   *  owner action. `WebviewView.visible` was true and the chat was the active tab,
   *  so the old rule called the card seen — in another window, or another program,
   *  nobody had seen anything. */
  it('alerts for the active visible chat while the window itself is not focused', () => {
    const state = fixture();
    const toast = vi.spyOn(vscode.window, 'showInformationMessage').mockResolvedValue(undefined);
    state.approval().requested(approvalEvent('visible'));
    expect(toast).not.toHaveBeenCalled();
    state.setFocused(false);
    state.approval().requested(approvalEvent('visible'));
    expect(toast).toHaveBeenCalledOnce();
    state.alerts.dispose();
  });

  it('warns for an owner-only card in an unfocused window too', () => {
    const state = fixture();
    const warn = vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue(undefined);
    state.setActive('background');
    state.setFocused(false);
    state.approval().waitingForOwner?.({
      id: 'gate-1',
      toolName: 'shell',
      detail: 'rm -rf the build folder',
      dangerous: true,
      conversationId: 'background',
    });
    expect(warn).toHaveBeenCalledOnce();
    state.alerts.dispose();
  });

  /** A card that blocks a chat has to be answered in that chat, so a sidebar that
   *  comes forward for it shows THAT chat, not the one that happened to be last on
   *  screen — and it does so without the owner having found and clicked the notice. */
  it('shows the chat a hidden card belongs to, without the owner clicking', async () => {
    const state = fixture();
    vi.spyOn(vscode.window, 'showInformationMessage').mockResolvedValue(undefined);
    const command = vi.spyOn(vscode.commands, 'executeCommand').mockResolvedValue(undefined);
    state.approval().requested(approvalEvent('background'));
    // Drain instead of a sleep: `reveal()` posts the sidebar command and then
    // switches the chat on that promise chain, and Node runs every pending
    // microtask before the next macrotask, so this settles both.
    await new Promise((resolve) => setImmediate(resolve));
    expect(command).toHaveBeenCalledWith('workbench.view.extension.forge-sidebar');
    expect(state.switchChat).toHaveBeenCalledWith('background');
    state.alerts.dispose();
  });

  it('suppresses the active visible chat and alerts when that same view is hidden', () => {
    const state = fixture();
    const toast = vi.spyOn(vscode.window, 'showInformationMessage').mockResolvedValue(undefined);
    state.approval().requested(approvalEvent('visible'));
    expect(toast).not.toHaveBeenCalled();
    state.setVisible(false);
    state.question().asked(questionEvent('visible'));
    expect(toast).toHaveBeenCalledOnce();
    state.alerts.dispose();
  });

  it('clears an alert when its chat is seen, and offers Open chat for attributed alerts', async () => {
    const state = fixture();
    state.setVisible(false);
    const toast = vi.spyOn(vscode.window, 'showInformationMessage') as MockInstance<
      (message: string, ...items: string[]) => Thenable<string | undefined>
    >;
    toast.mockResolvedValue('Open chat');
    const command = vi.spyOn(vscode.commands, 'executeCommand').mockResolvedValue(undefined);
    state.approval().requested(approvalEvent('background'));
    // Drain instead of a sleep: the reveal chain (sidebar command, then the
    // chat switch) is all microtasks.
    await new Promise((resolve) => setImmediate(resolve));
    expect(command).toHaveBeenCalledWith('workbench.view.extension.forge-sidebar');
    expect(state.switchChat).toHaveBeenCalledWith('background');
    state.setVisible(true);
    state.setActive('background');
    state.alerts.seen();
    state.setVisible(false);
    state.approval().requested(approvalEvent('background'));
    expect(toast).toHaveBeenCalledTimes(2);
    state.alerts.dispose();
  });

  it('forwards the generation outcome unchanged to the wrapped hook', () => {
    const inner = vi.fn();
    const state = fixture(inner);
    state.events.onGenerationFinished?.('model', 'background', 'answer', 'cancelled');
    expect(inner).toHaveBeenCalledWith('model', 'background', 'answer', 'cancelled');
    state.alerts.dispose();
  });

  it('names the chat in the alert, and falls back when the title is unknown', () => {
    const state = fixture();
    const toast = vi.spyOn(vscode.window, 'showInformationMessage').mockResolvedValue(undefined);
    state.approval().requested(approvalEvent('background'));
    state.events.onTurnFailed?.('gone', 'backend stopped');
    expect(toast.mock.calls[0]?.[0]).toBe(
      'Forge chat "Fix the lease" is waiting for tool approval.',
    );
    expect(toast.mock.calls[1]?.[0]).toBe('A Forge chat failed: backend stopped');
    state.alerts.dispose();
  });

  /** AC 1d: the owner has to be able to find a card that is stopped on them
   *  from another chat or another file, so an owner-only card is a warning
   *  with a Show button, not another "waiting for approval" toast. */
  it('warns with Show when only the owner can answer a hidden card', async () => {
    const state = fixture();
    const warn = vi.spyOn(vscode.window, 'showWarningMessage') as MockInstance<
      (message: string, ...items: string[]) => Thenable<string | undefined>
    >;
    warn.mockResolvedValue('Show');
    const toast = vi.spyOn(vscode.window, 'showInformationMessage').mockResolvedValue(undefined);
    const command = vi.spyOn(vscode.commands, 'executeCommand').mockResolvedValue(undefined);
    state.approval().waitingForOwner?.({
      id: 'gate-1',
      toolName: 'shell',
      detail: 'Get-Content .env\nNothing but your answer settles this. Waiting for you.',
      dangerous: true,
      conversationId: 'background',
    });
    expect(warn).toHaveBeenCalledWith(
      'Forge chat "Fix the lease" needs your approval: shell Get-Content .env',
      'Show',
    );
    expect(toast).not.toHaveBeenCalled();
    // Drain instead of a sleep: the "Show" handler's reveal is a promise chain,
    // and no timers sit between the warning and the chat switch.
    await new Promise((resolve) => setImmediate(resolve));
    expect(command).toHaveBeenCalledWith('workbench.view.extension.forge-sidebar');
    expect(state.switchChat).toHaveBeenCalledWith('background');
    state.alerts.dispose();
  });

  it('does not warn for a card the owner is already looking at', () => {
    const state = fixture();
    const warn = vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue(undefined);
    state.setActive('background');
    state.approval().waitingForOwner?.({
      id: 'gate-1',
      toolName: 'shell',
      detail: 'Get-Content .env',
      dangerous: true,
      conversationId: 'background',
    });
    expect(warn).not.toHaveBeenCalled();
    state.alerts.dispose();
  });

  it('alerts on an unattributed question without offering Open chat', () => {
    const state = fixture();
    const toast = vi.spyOn(vscode.window, 'showInformationMessage').mockResolvedValue(undefined);
    state.question().asked(questionEvent());
    expect(toast).toHaveBeenCalledWith('Forge is waiting for your answer.');
    state.alerts.dispose();
  });

  it('alerts for an unattributed approval without offering Open chat', () => {
    const state = fixture();
    const toast = vi.spyOn(vscode.window, 'showInformationMessage').mockResolvedValue(undefined);
    state.approval().requested(approvalEvent());
    expect(toast).toHaveBeenCalledOnce();
    expect(toast.mock.calls[0]?.[0]).toMatch(/waiting/i);
    expect(toast.mock.calls[0]?.[1]).toBeUndefined();
    state.alerts.dispose();
  });

  it('suppresses short and unattributed finished turns and never alerts when a chat starts running', () => {
    const state = fixture();
    state.setVisible(false);
    const toast = vi.spyOn(vscode.window, 'showInformationMessage').mockResolvedValue(undefined);
    const now = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    state.events.onGenerationStarted?.('model', 'short');
    now.mockReturnValue(69_999);
    state.events.onGenerationFinished?.('model', 'short', undefined, 'completed');
    state.events.onGenerationFinished?.('model', undefined, undefined, 'completed');
    state.events.onGenerationStarted?.('model', 'running');
    expect(toast).not.toHaveBeenCalled();
    // The same suppression applies to the self-closing finish notice: a turn
    // under the threshold, or one with no chat to name, opens nothing.
    expect(state.notices()).toHaveLength(0);
    state.alerts.dispose();
  });

  /**
   * The finish alert is the one that closes itself: a popup nobody saw sits in
   * the bell list until someone opens it, and several lanes finishing while the
   * owner works elsewhere leaves one popup per chat. These cases watch the
   * notice's own 10 s, so they run on fake timers — and `Date` is faked with
   * them, which is how the 60 s turn threshold gets waited out too.
   */
  describe('the finished-turn notice', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    /** Start turns and wait out the 60 s threshold without finishing any of
     *  them, so a later finish reads as long-running with no notice open yet. */
    async function runLongTurns(state: ReturnType<typeof fixture>, ids: string[]): Promise<void> {
      for (const id of ids) state.events.onGenerationStarted?.('model', id);
      await vi.advanceTimersByTimeAsync(60_000);
    }

    /** Finish a turn whose 60 s has already been waited out, then settle the
     *  microtasks the notice's `closed` chain runs on, so a pending count read
     *  straight afterwards is the real one. */
    async function finishTurn(state: ReturnType<typeof fixture>, id: string): Promise<void> {
      state.events.onGenerationFinished?.('model', id, undefined, 'completed');
      await vi.advanceTimersByTimeAsync(0);
    }

    /** The command link a notice uses for one chat: `command:` plus the id in a
     *  JSON array, percent-encoded so the target holds no space and no `)`. */
    function link(id: string): string {
      return `command:forge.openChat?${encodeURIComponent(JSON.stringify([id]))}`;
    }

    it('names the chat, links to it, and opens no ordinary popup', async () => {
      const state = fixture();
      const toast = vi.spyOn(vscode.window, 'showInformationMessage').mockResolvedValue(undefined);
      await runLongTurns(state, ['background']);
      await finishTurn(state, 'background');
      expect(toast).not.toHaveBeenCalled();
      expect(state.pendingNotices()).toHaveLength(1);
      expect(state.lastNotice()?.options).toEqual({
        location: ProgressLocation.Notification,
        cancellable: true,
        title:
          'Forge chat "Fix the lease" finished a long-running turn. ' +
          '[Open chat](command:forge.openChat?%5B%22background%22%5D)',
      });
      state.alerts.dispose();
    });

    it('a chat this window does not have open gets no link at all', async () => {
      const state = fixture();
      await runLongTurns(state, ['gone']);
      await finishTurn(state, 'gone');
      expect(state.lastNotice()?.options.title).toBe('A Forge chat finished a long-running turn.');
      state.alerts.dispose();
    });

    it('a square bracket in a title reads as a parenthesis', async () => {
      const state = fixture();
      await runLongTurns(state, ['brackets']);
      await finishTurn(state, 'brackets');
      expect(state.lastNotice()?.options.title).toBe(
        'Forge chat "a (b) c" finished a long-running turn. ' +
          '[Open chat](command:forge.openChat?%5B%22brackets%22%5D)',
      );
      state.alerts.dispose();
    });

    it('an open chat still carrying the placeholder title reads as that title', async () => {
      const state = fixture();
      await runLongTurns(state, ['placeholder']);
      await finishTurn(state, 'placeholder');
      expect(state.lastNotice()?.options.title).toBe(
        'Forge chat "Untitled chat" finished a long-running turn. ' +
          '[Open chat](command:forge.openChat?%5B%22placeholder%22%5D)',
      );
      state.alerts.dispose();
    });

    /** The point of the list: the second finish replaces one popup with one
     *  that names both chats, instead of opening a second popup. */
    it('two chats finishing inside 10 s leave one notice that lists both', async () => {
      const state = fixture();
      await runLongTurns(state, ['background', 'other']);
      await finishTurn(state, 'background');
      await vi.advanceTimersByTimeAsync(1_000);
      await finishTurn(state, 'other');
      expect(state.pendingNotices()).toHaveLength(1);
      expect(state.notices()).toHaveLength(2);
      expect(state.lastNotice()?.options.title).toBe(
        `2 Forge chats finished a long-running turn: [Fix the lease](${link('background')}), ` +
          `[Other chat](${link('other')})`,
      );
      state.alerts.dispose();
    });

    /** A chat this window cannot name still counts, so the count and the names
     *  in the list agree. */
    it('a third chat this window does not have open is named Untitled chat', async () => {
      const state = fixture();
      // Finish order is background, the chat not open here, then other, so the
      // list reads exactly as the plan's example.
      await runLongTurns(state, ['background', 'gone', 'other']);
      await finishTurn(state, 'background');
      await vi.advanceTimersByTimeAsync(1_000);
      await finishTurn(state, 'gone');
      await vi.advanceTimersByTimeAsync(1_000);
      await finishTurn(state, 'other');
      expect(state.pendingNotices()).toHaveLength(1);
      expect(state.lastNotice()?.options.title).toBe(
        `3 Forge chats finished a long-running turn: [Fix the lease](${link('background')}), ` +
          'Untitled chat, ' +
          `[Other chat](${link('other')})`,
      );
      state.alerts.dispose();
    });

    /** The defect the current-notice rule is about: a notice disposed to make
     *  way for a newer one must not empty the list the newer one is naming. */
    it('the same chat finishing twice is listed once, and a disposed notice does not empty the list', async () => {
      const state = fixture();
      // `Date.now` is driven directly in this case: waiting the 60 s threshold
      // out on the fake clock would also fire the notice's own 10 s, and all
      // four finishes have to fall inside one notice's life.
      const now = vi.spyOn(Date, 'now');
      now.mockReturnValue(0);
      for (const id of ['background', 'other', 'gone']) {
        state.events.onGenerationStarted?.('model', id);
      }
      now.mockReturnValue(60_000);
      await finishTurn(state, 'background');
      await finishTurn(state, 'gone');
      await finishTurn(state, 'other');
      // The same chat's second turn: a finish clears the start record, so it
      // has to be started again, and the list must still name it once.
      now.mockReturnValue(61_000);
      state.events.onGenerationStarted?.('model', 'background');
      now.mockReturnValue(121_000);
      await finishTurn(state, 'background');
      expect(state.notices()).toHaveLength(4);
      expect(state.pendingNotices()).toHaveLength(1);
      expect(state.lastNotice()?.options.title).toBe(
        `3 Forge chats finished a long-running turn: [Fix the lease](${link('background')}), ` +
          'Untitled chat, ' +
          `[Other chat](${link('other')})`,
      );
      state.alerts.dispose();
    });

    it('after the current notice closes itself, the next finish lists one chat again', async () => {
      const state = fixture();
      await runLongTurns(state, ['background', 'other']);
      await finishTurn(state, 'background');
      await finishTurn(state, 'other');
      await vi.advanceTimersByTimeAsync(10_000);
      expect(state.pendingNotices()).toHaveLength(0);
      // A second round: the list was emptied with the notice that closed, so
      // this finish names one chat, not two.
      await runLongTurns(state, ['other']);
      await finishTurn(state, 'other');
      expect(state.lastNotice()?.options.title).toBe(
        'Forge chat "Other chat" finished a long-running turn. ' +
          '[Open chat](command:forge.openChat?%5B%22other%22%5D)',
      );
      state.alerts.dispose();
    });

    it('the Open chat link shows that chat and drops it from the next notice', async () => {
      const state = fixture();
      const command = vi.spyOn(vscode.commands, 'executeCommand').mockResolvedValue(undefined);
      await runLongTurns(state, ['background', 'other']);
      await finishTurn(state, 'background');
      expect(isCommandRegistered('forge.openChat')).toBe(true);
      invokeRegisteredCommand('forge.openChat', 'background');
      await vi.advanceTimersByTimeAsync(0);
      expect(command).toHaveBeenCalledWith('workbench.view.extension.forge-sidebar');
      expect(state.switchChat).toHaveBeenCalledWith('background');
      await finishTurn(state, 'other');
      expect(state.lastNotice()?.options.title).toBe(
        'Forge chat "Other chat" finished a long-running turn. ' +
          '[Open chat](command:forge.openChat?%5B%22other%22%5D)',
      );
      state.alerts.dispose();
    });

    it('the link does nothing for a number, no argument, or a chat not open here', () => {
      const state = fixture();
      const command = vi.spyOn(vscode.commands, 'executeCommand').mockResolvedValue(undefined);
      invokeRegisteredCommand('forge.openChat', 42);
      invokeRegisteredCommand('forge.openChat');
      invokeRegisteredCommand('forge.openChat', 'gone');
      expect(command).not.toHaveBeenCalled();
      expect(state.switchChat).not.toHaveBeenCalled();
      state.alerts.dispose();
    });

    it('dispose() drops the command and the notice', async () => {
      const state = fixture();
      await runLongTurns(state, ['background']);
      await finishTurn(state, 'background');
      expect(state.pendingNotices()).toHaveLength(1);
      state.alerts.dispose();
      await vi.advanceTimersByTimeAsync(0);
      expect(isCommandRegistered('forge.openChat')).toBe(false);
      expect(state.pendingNotices()).toHaveLength(0);
    });
  });
});
