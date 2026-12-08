import * as vscode from 'vscode';
import type { SidebarProviderEvents } from './providerEvents';
import type { ToolApprovalRequestEvent, ToolApprovalSink } from './approval/ToolApprovalService';
import type { UserQuestionSink } from './UserQuestionService';
import { displayTitle } from '../chat/conversationTitle';
import { logDetachedRejection } from '../util/detachedPromise';
import { showTransientNotice, type TransientNotice } from '../vscode/transientNotice';

const HIDDEN_TURN_ALERT_MS = 60_000;

/** The label a notice gives a chat it cannot name: one this window does not
 *  have open has no title Forge can read, and naming it `Untitled chat` keeps
 *  the count and the names in a list agreeing. */
const UNTITLED_LABEL = 'Untitled chat';

/** Swap the two characters VS Code's link pattern forbids inside a label for
 *  the ones it takes. A notification parses links only — no emphasis, no HTML —
 *  so nothing else in a title needs escaping. */
function bracketsForLink(title: string): string {
  return title.replaceAll('[', '(').replaceAll(']', ')');
}

export interface HiddenChatAlertDeps {
  events: SidebarProviderEvents;
  addApprovalSink(sink: ToolApprovalSink): { dispose(): void };
  addQuestionSink(sink: UserQuestionSink): { dispose(): void };
  /** Active chat plus open chats' titles, so an alert can say WHICH chat. */
  sidebar(): {
    activeConversationId: string;
    conversations: readonly { id: string; title: string }[];
  };
  view(): vscode.WebviewView | undefined;
  switchConversation(id: string): void;
  /** Whether this window is the one the owner is typing in. `WebviewView.visible`
   *  says a view is part of the layout, not that anyone can see it: a card raised
   *  while the owner sits in another window or another program is a card nobody
   *  saw, and treating it as seen is how a blocking approval goes unnoticed. */
  windowFocused(): boolean;
}

/** VS Code notifications for requests and outcomes belonging to off-screen chats. */
export class HiddenChatAlerts implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly waiting = new Map<string, string>();
  private readonly started = new Map<string, number>();
  /** Chats whose finish notice is on screen right now, in finish order: the
   *  notice names them all, so two lanes finishing while the owner works in
   *  another window leave one notice behind instead of one per chat. */
  private readonly finished: string[] = [];
  private currentNotice: TransientNotice | undefined;

  constructor(private readonly deps: HiddenChatAlertDeps) {
    // `forge.openChat` is the target of the link in the finish notice. It is
    // registered HERE rather than in `src/vscode/sidebarCommands.ts` because
    // the reveal order it needs (the sidebar comes forward, then THAT chat is
    // switched to) is `reveal()` in this file. It is not in
    // `contributes.commands`: a link target, not something to run from the
    // palette.
    this.disposables.push(
      vscode.commands.registerCommand('forge.openChat', (arg: unknown) => {
        this.openChatFromNotice(arg);
      }),
    );
    this.disposables.push(
      deps.addApprovalSink({
        requested: (event) =>
          this.notify('is waiting for tool approval.', event.conversationId, true),
        resolved: (event) => this.resolve(event.conversationId),
        waitingForOwner: (event) => this.announceWaitingForOwner(event),
      }),
    );
    this.disposables.push(
      deps.addQuestionSink({
        asked: (event) => this.notify('is waiting for your answer.', event.conversationId, true),
        answered: (event) => this.resolve(event.conversationId),
      }),
    );
    const { onGenerationStarted, onGenerationFinished, onTurnFailed } = deps.events;
    deps.events.onGenerationStarted = (model, id) => {
      onGenerationStarted?.(model, id);
      if (id) this.started.set(id, Date.now());
    };
    deps.events.onGenerationFinished = (model, id, text, outcome) => {
      onGenerationFinished?.(model, id, text, outcome);
      const startedAt = id ? this.started.get(id) : undefined;
      if (id) this.started.delete(id);
      if (id && startedAt !== undefined && Date.now() - startedAt >= HIDDEN_TURN_ALERT_MS) {
        this.notifyFinished(id);
      }
    };
    deps.events.onTurnFailed = (id, message) => {
      onTurnFailed?.(id, message);
      this.notify(`failed: ${message}`, id);
    };
    this.disposables.push({
      dispose: () => {
        if (onGenerationStarted) deps.events.onGenerationStarted = onGenerationStarted;
        else delete deps.events.onGenerationStarted;
        if (onGenerationFinished) deps.events.onGenerationFinished = onGenerationFinished;
        else delete deps.events.onGenerationFinished;
        if (onTurnFailed) deps.events.onTurnFailed = onTurnFailed;
        else delete deps.events.onTurnFailed;
      },
    });
  }

  /** Clear waiting notices once the chat is visible on screen. */
  seen(): void {
    if (!this.deps.view()?.visible) return;
    this.resolve(this.deps.sidebar().activeConversationId);
  }

  dispose(): void {
    for (const disposable of this.disposables) disposable.dispose();
    this.currentNotice?.dispose();
    this.currentNotice = undefined;
    this.finished.length = 0;
    this.waiting.clear();
    this.started.clear();
  }

  /**
   * `waiting` marks a request that blocks the chat (approval, ask_user): one alert
   * per chat until it resolves. Finish and failure alerts are one-shot and never
   * tracked, so they cannot silence a later request from the same chat.
   */
  private notify(what: string, conversationId?: string, waiting = false): void {
    if (conversationId && this.isOnScreen(conversationId)) return;
    const message = `${this.subject(conversationId)} ${what}`;
    if (waiting) {
      const key = conversationId ?? 'unattributed';
      // A request that blocks a chat the owner cannot see has to be answered in
      // that chat, so the window goes to it: the sidebar comes forward showing
      // THAT chat, not whichever one was last on screen.
      if (conversationId) this.reveal(conversationId);
      if (this.waiting.has(key)) return;
      this.waiting.set(key, message);
    }
    const actions = conversationId ? ['Open chat'] : [];
    void vscode.window.showInformationMessage(message, ...actions).then((action) => {
      if (action !== 'Open chat' || !conversationId) return;
      this.reveal(conversationId);
    });
  }

  /**
   * The finish alert, which is the one that closes itself: a popup the owner
   * never sees stays in the bell list forever, and several lanes finishing
   * leaves one per chat. It names every chat waiting to be read, so the second
   * finish replaces one notice with another that lists two rather than opening
   * a second popup.
   */
  private notifyFinished(conversationId: string): void {
    if (this.isOnScreen(conversationId)) return;
    if (!this.finished.includes(conversationId)) this.finished.push(conversationId);
    this.currentNotice?.dispose();
    const notice = showTransientNotice(this.finishedNoticeText(this.finished));
    this.currentNotice = notice;
    logDetachedRejection(
      notice.closed.then(() => {
        // Only the notice that is still the current one may empty the list: one
        // disposed to make way for a newer notice must not erase the chats that
        // newer one is naming. `closed` is a promise, so this lands a microtask
        // after the notice went — never inside its timer, where the newer notice
        // would already have read the list.
        if (this.currentNotice !== notice) return;
        this.currentNotice = undefined;
        this.finished.length = 0;
      }),
      'sidebar: clear the finished-chat list',
    );
  }

  /**
   * The whole notice text for the chats on screen right now. One chat is named
   * in prose with an `Open chat` link after it; two or more are listed as links
   * in finish order. A chat this window does not have open gets no link at all,
   * because the command behind one would ignore it.
   */
  private finishedNoticeText(conversationIds: readonly string[]): string {
    const only = conversationIds.length === 1 ? conversationIds[0] : undefined;
    if (only !== undefined) {
      const chat = this.linkableChat(only);
      return chat
        ? `Forge chat "${chat.title}" finished a long-running turn. [Open chat](${chat.link})`
        : 'A Forge chat finished a long-running turn.';
    }
    const named = conversationIds.map((id) => {
      const chat = this.linkableChat(id);
      return chat ? `[${chat.title}](${chat.link})` : UNTITLED_LABEL;
    });
    return `${conversationIds.length} Forge chats finished a long-running turn: ${named.join(', ')}`;
  }

  /** The chat a notice can link to: its display title with the two characters
   *  a link label cannot hold swapped out, and the command link that opens it.
   *  `undefined` for a chat this window does not have open. */
  private linkableChat(conversationId: string): { title: string; link: string } | undefined {
    const chat = this.deps.sidebar().conversations.find((c) => c.id === conversationId);
    if (!chat) return undefined;
    return {
      title: bracketsForLink(displayTitle(chat.title)),
      link: `command:forge.openChat?${encodeURIComponent(JSON.stringify([conversationId]))}`,
    };
  }

  /** The link in the notice: show the chat it names, and drop it from the list
   *  so a later notice does not repeat a chat the owner has already opened. The
   *  notice on screen is NOT rewritten — that would restart its 10 s and read
   *  as a second popup — so it keeps naming the chat until its own timer or the
   *  next finish. */
  private openChatFromNotice(conversationId: unknown): void {
    if (typeof conversationId !== 'string') return;
    if (!this.deps.sidebar().conversations.some((chat) => chat.id === conversationId)) return;
    this.reveal(conversationId);
    const index = this.finished.indexOf(conversationId);
    if (index >= 0) this.finished.splice(index, 1);
  }

  /** Bring the sidebar forward and show THIS chat in it, in that order: a reveal
   *  that leaves another chat on screen shows the owner a chat they did not ask
   *  about, and the card or question they have to answer is nowhere in it. */
  private reveal(conversationId: string): void {
    void vscode.commands.executeCommand('workbench.view.extension.forge-sidebar').then(() => {
      this.deps.switchConversation(conversationId);
    });
  }

  /**
   * A card only the owner can answer: the gate is one no automated answer is
   * allowed for. A warning with a Show button, not the ordinary "waiting for
   * approval" notice, because the chat is now stopped on a person rather than on
   * a gate, and the owner has to be able to find it from another chat or another
   * file.
   */
  private announceWaitingForOwner(event: ToolApprovalRequestEvent): void {
    const conversationId = event.conversationId;
    if (conversationId && this.isOnScreen(conversationId)) return;
    const target = event.detail.split('\n')[0]?.slice(0, 120) ?? '';
    const message = `${this.subject(conversationId)} needs your approval: ${event.toolName} ${target}`;
    void vscode.window.showWarningMessage(message, 'Show').then((action) => {
      if (action !== 'Show' || !conversationId) return;
      this.reveal(conversationId);
    });
  }

  private subject(conversationId?: string): string {
    if (!conversationId) return 'Forge';
    const chat = this.deps.sidebar().conversations.find((c) => c.id === conversationId);
    return chat ? `Forge chat "${displayTitle(chat.title)}"` : 'A Forge chat';
  }

  private resolve(conversationId?: string): void {
    if (conversationId) this.waiting.delete(conversationId);
    else this.waiting.delete('unattributed');
  }

  private isOnScreen(conversationId: string): boolean {
    return (
      this.deps.view()?.visible === true &&
      this.deps.windowFocused() &&
      this.deps.sidebar().activeConversationId === conversationId
    );
  }
}
