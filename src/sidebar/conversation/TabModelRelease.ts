/**
 * When a tab's model can give its VRAM back: on a model switch, on closing the
 * last tab that used it, and on `/unloadModel` for one tab. Split from
 * `ConversationTabs`, which owns the tab list itself; this owns only the
 * question "does anything else still need this backend?".
 */
import * as vscode from 'vscode';
import { isLocalModel } from '../../backend/ModelHeuristics';
import { unloadModelOnRemote } from '../../llm/RemoteStarterClient';
import { resolveModelEntry } from '../../config/ConfigResolver';
import { getLogger } from '../../util/logger';
import { conversationModelName } from '../../chat/conversationModel';
import type { ConversationTabsDeps } from './ConversationTabs';

const log = getLogger();

export type TabModelReleaseDeps = Pick<
  ConversationTabsDeps,
  'getConfig' | 'getSidebar' | 'pool' | 'agentLoop' | 'events' | 'post' | 'baseOf'
>;

export class TabModelRelease {
  constructor(private readonly deps: TabModelReleaseDeps) {}

  /** Check whether this conversation still holds the outgoing backend.
   * Count this tab's stream even after `active_model` changes; ignore unrelated tabs.
   */
  private streamingHolder(outgoing: string, convId: string): boolean {
    const base = this.deps.baseOf(outgoing) ?? outgoing;
    const conversations = this.deps.getSidebar().conversations;
    for (const id of this.deps.agentLoop.getStreamingIds()) {
      if (id === convId) return true;
      const conv = conversations.find((c) => c.id === id);
      if (!conv) return true;
      if ((this.deps.baseOf(conv.active_model ?? outgoing) ?? outgoing) === base) return true;
    }
    return false;
  }

  /**
   * The base model behind `modelName` if unloading it would free VRAM without
   * taking a model out from under another tab, else null.
   *
   * Keyed by base: two tabs on the same GGUF with different @profile share one
   * loaded backend (F6), so a profile suffix must never look like a second model.
   */
  private unloadCandidate(modelName: string): string | null {
    const base = this.deps.baseOf(modelName) ?? modelName;
    // Folded, not `models.find`: `isLocalModel` asks whether this model holds
    // VRAM, and since phase 2 an `openai-compatible` model can get its
    // `unload_path` from its engine, which a raw entry would report as absent.
    const modelConfig = resolveModelEntry(this.deps.getConfig(), base);
    if (!isLocalModel(modelConfig)) return null;
    const stillInUse = this.deps
      .getSidebar()
      .conversations.some((c) => this.deps.baseOf(c.active_model) === base);
    return stillInUse ? null : base;
  }

  /** Free the model a tab just switched away from, if nothing else wants it. */
  async releaseIfUnused(outgoing: string, incoming: string | null, convId: string): Promise<void> {
    // Stop is fire-and-forget: the abort returns to the webview long before the
    // turn finishes unwinding, so a Stop-then-switch arrived here with the tab
    // still marked streaming and skipped the release entirely — the old
    // llama-server kept its VRAM and the next prompt spawned a second one
    // beside it (OOM, since `max_simultaneous_models` only evicts once every
    // port is taken). Wait for cancelled turns exactly as SendPipeline does.
    await this.deps.agentLoop.waitForCancelledTurns();
    const base = this.unloadCandidate(outgoing);
    if (!base || base === this.deps.baseOf(incoming)) return;
    if (!this.deps.pool.isLoaded(base)) return;
    // A turn in flight is still using the old backend — stopping it mid-stream
    // would kill the generation the user is watching. Say so: the VRAM stays
    // occupied, and the next prompt on the new model will load beside it.
    if (this.streamingHolder(outgoing, convId)) {
      log.warn(`[TabModelRelease] "${base}" still streaming — not freed on model switch`);
      this.deps.post({
        type: 'error',
        message: `"${base}" stays loaded — a turn is still running on it. Stop that turn and re-pick the model to free its VRAM.`,
        conversationId: convId,
      });
      return;
    }
    try {
      await this.deps.pool.release(base);
    } catch (err) {
      // Pinned by a live delegation hold. The VRAM stays occupied, which is
      // exactly what the user needs to know if the next load then fails.
      const message = err instanceof Error ? err.message : String(err);
      log.warn(`[TabModelRelease] could not free "${base}" on model switch: ${message}`);
      this.deps.post({
        type: 'error',
        message: `Still loaded — ${message}`,
        conversationId: convId,
      });
      return;
    }
    log.info(`[TabModelRelease] freed "${base}" — switched to ${incoming ?? 'no model'}`);
    this.deps.events.onBackendStopped?.(base);
    this.deps.post({ type: 'backendDown', message: `${base} unloaded.`, conversationId: convId });
  }

  /**
   * `/unloadModel`: free the model behind ONE tab, leaving every other loaded
   * model alone (`unloadModels` is the stop-everything path). Another tab on
   * the same base loses it too — they share one backend. Throws on a refusal so
   * each surface words the failure itself.
   */
  async unloadModelOf(
    convId: string,
  ): Promise<{ model: string; wasLoaded: boolean; serverStopped?: boolean }> {
    const sidebar = this.deps.getSidebar();
    const conv = sidebar.conversations.find((c) => c.id === convId);
    if (!conv) throw new Error('conversation not found');
    const model = conversationModelName(this.deps.getConfig(), conv);
    const base = this.deps.baseOf(model);
    if (!model || !base) throw new Error('this chat has no model selected');
    await this.deps.agentLoop.waitForCancelledTurns();
    const wasLoaded = this.deps.pool.isLoaded(base);
    if (this.streamingHolder(model, convId)) {
      throw new Error(`a turn is still running on "${base}" — stop it first`);
    }
    // A `remote_start` model is another machine's server: this window has no
    // backend to free, so the desktop's starter is asked instead and its answer
    // is what gets reported. `wasLoaded` from the local pool would always say
    // "was not loaded" here, which is not true of the desktop.
    const remote = await unloadModelOnRemote(base);
    if (remote) {
      log.info(
        `[TabModelRelease] asked the desktop to unload "${base}" for conversation ${convId}: ` +
          `${remote.unloaded ? 'unloaded' : 'was not loaded'}`,
      );
      this.deps.events.onBackendStopped?.(base);
      this.deps.post({
        type: 'backendDown',
        message: remote.unloaded
          ? `${base} unloaded on the desktop. Send a prompt to start it again.`
          : `${base} was not loaded on the desktop.`,
        conversationId: convId,
      });
      return { model: base, wasLoaded: remote.unloaded };
    }
    await this.deps.pool.release(base, true);
    // Folded for the same reason as `unloadCandidate`: "did the server stop" is
    // answered from `unload_path` + `stop_command`, both of which a migrated model
    // now inherits from its engine instead of declaring itself.
    const configured = resolveModelEntry(this.deps.getConfig(), base);
    const serverStopped = !!configured?.unload_path && !!configured.stop_command;
    log.info(`[TabModelRelease] unloaded "${base}" for conversation ${convId}`);
    this.deps.events.onBackendStopped?.(base);
    // Addressed to the chat whose model this was, not to whichever tab is in
    // front: stopping a Strata server takes seconds, and a tab switch in that
    // time used to land this notice in a chat running a different model.
    this.deps.post({
      type: 'backendDown',
      message: `${base} unloaded.${serverStopped ? ' Server stopped.' : ''} Send a prompt to load it again.`,
      conversationId: convId,
    });
    return { model: base, wasLoaded, ...(serverStopped ? { serverStopped: true } : {}) };
  }

  /** The closed tab may have been the last user of a model still holding VRAM. */
  offerUnload(modelName: string): void {
    const base = this.unloadCandidate(modelName);
    // A model switch may already have released this tab's model before the tab
    // is closed. The tab still remembers its model selection, but that is not
    // evidence that a server is resident; prompting in that state offered a
    // stale "still loaded" action for a model that no longer existed.
    if (!base || !this.deps.pool.isLoaded(base)) return;
    void vscode.window
      .showInformationMessage(
        `"${base}" is still loaded in VRAM. Unload it to free memory?`,
        'Unload Now',
      )
      .then((choice) => {
        if (choice !== 'Unload Now') return;
        void this.deps.pool
          .release(base)
          .then(() => {
            // The tab that used this model is closed, so no chat owns the
            // answer: a webview post would land in whichever unrelated chat is
            // in front. The popup that asked gets the reply.
            this.deps.events.onBackendStopped?.(base);
            void vscode.window.showInformationMessage(`"${base}" unloaded.`);
          })
          .catch((err: unknown) => {
            const message = err instanceof Error ? err.message : String(err);
            log.warn(`[TabModelRelease] could not unload "${base}": ${message}`);
            void vscode.window.showErrorMessage(`Could not unload "${base}": ${message}`);
          });
      });
  }
}
