/** Keep the sessions panel's Jobs section current through one shared refresh path.
 * Local writes, filesystem watches, and the refresh pulse converge on one snapshot.
 * Closing the panel or disposing its view/service releases listeners, timers, watches,
 * and prevents in-flight reads from publishing.
 * A snapshot applies only to its `(panelId, view)` pair; stale reads are discarded.
 */
import * as fs from 'fs';
import * as path from 'path';
import type * as vscode from 'vscode';
import { openDiscussChat } from '../jobs/jobDiscuss';
import { isJobDefinitionName, type JobStore } from '../jobs/JobStore';
import { buildJobsPanelSnapshot } from '../jobs/jobPanelSnapshot';
import type { JobFile } from '../jobs/jobSchema';
import { getLogger } from '../util/logger';
import { ChatCapacityError } from './ForgeHostFacade';
import type { HostConversations, HostSending } from './hostFacadeRoles';
import type { HostToWebview } from './messageBridge';
import { logDetachedRejection } from '../util/detachedPromise';

/** How long a burst of store writes has to settle before the panel re-reads. */
export const JOBS_REFRESH_DEBOUNCE_MS = 400;

/**
 * How long the panel may sit with no write before its relative times are
 * recomputed. One minute: the panel shows times rounded to hours and days, so
 * a longer gap would show a stale one, and a shorter one would re-read the
 * store for a panel nobody is looking at.
 */
export const JOBS_PANEL_REFRESH_INTERVAL_MS = 60_000;

/** One directory the store owns, plus the file names in it that the panel shows. */
interface WatchTarget {
  dir: string;
  accept: (name: string) => boolean;
}

export interface JobsPanelBridgeDeps {
  /** The one store instance, shared with the scheduler, `manage_jobs` and Telegram. */
  store: JobStore;
  /** The sidebar's current view, or undefined once it is disposed. */
  getView: () => vscode.WebviewView | undefined;
  hostFacade: () => HostConversations & HostSending;
}

/** The panel this bridge is currently pushing to. */
interface ActivePanel {
  panelId: number;
  view: vscode.WebviewView;
}

/**
 * Pushes the job store to the sessions panel while it is open, and performs the
 * navigation a job row asks for. Holds no copy of the store: every snapshot is
 * read from disk, so the panel can never show a job that no longer exists.
 */
export class JobsPanelBridge {
  private active: ActivePanel | undefined;
  private releaseStoreListener: () => void = () => {};
  private watchers: fs.FSWatcher[] = [];
  private debounce: ReturnType<typeof setTimeout> | undefined;
  /** Re-reads on a pulse while the panel is open, so host-formatted "ago" text stays current. */
  private pulse: ReturnType<typeof setInterval> | undefined;
  /** Counts reads; only the newest one may publish, so an older read cannot overwrite a newer snapshot. */
  private publishSeq = 0;

  constructor(private readonly deps: JobsPanelBridgeDeps) {}

  /**
   * The panel opened. Captures this generation and this view, subscribes,
   * starts the refresh pulse, and pushes the store as it reads right now. A
   * reopen under a different generation — or the same number on a reloaded
   * view — replaces the previous subscription rather than stacking a second
   * one, and a reopen of the panel that is already open starts nothing.
   */
  openPanel(panelId: number): void {
    const view = this.deps.getView();
    if (!view) return;
    if (this.active && (this.active.panelId !== panelId || this.active.view !== view)) {
      this.release();
    }
    if (!this.active) {
      this.active = { panelId, view };
      this.subscribe();
      // One pulse per open panel: the `!this.active` guard above is what makes
      // reopening the panel that is already open start nothing rather than
      // stack a second timer, and `release()` — close, a replaced generation,
      // a replaced view, `dispose()` — clears it on every path that stops the
      // pushes. It re-reads through `refresh()`, so the same staleness guards
      // apply: a pulse that lands after the panel closed publishes nothing.
      this.pulse = setInterval(
        () => logDetachedRejection(this.refresh(), 'sidebar: refresh the jobs panel'),
        JOBS_PANEL_REFRESH_INTERVAL_MS,
      );
    }
    logDetachedRejection(this.refresh(), 'sidebar: refresh the jobs panel');
  }

  /**
   * The panel closed. A close from an older generation is ignored: the webview
   * can only have one open at a time, and a late message from the one it
   * replaced must not tear down the current subscription.
   */
  closePanel(panelId: number): void {
    if (!this.active || this.active.panelId !== panelId) return;
    this.release();
  }

  /**
   * A job row was clicked. The job is re-read by id at click time (never from
   * the snapshot the row came from), so a job deleted since the panel opened
   * reports that instead of navigating on stale data.
   */
  async clickJob(panelId: number, id: string): Promise<void> {
    const active = this.active;
    if (!active || active.panelId !== panelId) return;
    const { view } = active;
    let jobFile: JobFile | undefined;
    try {
      jobFile = await this.deps.store.load(id);
    } catch (err) {
      this.postError(view, panelId, `could not read the job store: ${message(err)}`);
      return;
    }
    if (!jobFile) {
      this.postError(view, panelId, `that job no longer exists.`);
      return;
    }
    try {
      await this.navigate(jobFile);
    } catch (err) {
      this.postError(view, panelId, `could not open job "${jobFile.job.name}": ${message(err)}`);
      return;
    }
    // The chat is open and focused; only now may the webview collapse the panel.
    // If the panel closed during the navigation, this acknowledgement is dropped
    // and the next panel opening reads the store again anyway.
    if (!this.isCurrent(panelId, view)) return;
    this.post(view, { type: 'jobOpened', panelId, id });
  }

  /** Extension teardown: stop pushing whatever panel is open. */
  dispose(): void {
    this.release();
  }

  /** Focus an active job chat when its id resolves; otherwise restore/create through `openDiscussChat`.
   * Rethrow chat-cap errors so Running jobs retain their actionable refusal reason.
   */
  private async navigate(jobFile: JobFile): Promise<void> {
    const host = this.deps.hostFacade();
    const stored = jobFile.state.conversation_id;
    if (jobFile.job.action?.kind === 'agent_task' && stored) {
      try {
        await host.restoreConversation(stored, { activate: true });
        return;
      } catch (err) {
        // A full chat cap is an answer in itself, not a stale id: rethrow it,
        // because the discuss path below refuses first with "is running" for a
        // job whose task run is in flight, and that sends the user to close a
        // chat that is not the problem.
        if (err instanceof ChatCapacityError) throw err;
        // Anything else means the stored id no longer resolves: fall through
        // to discuss, which creates a chat and persists the new id.
      }
    }
    await openDiscussChat(host, this.deps.store, jobFile, true);
  }

  /** Re-read the store and push it, dropping this read if it is no longer the newest. */
  private async refresh(): Promise<void> {
    const active = this.active;
    if (!active) return;
    const { panelId, view } = active;
    const seq = ++this.publishSeq;
    const stillMine = (): boolean => this.publishSeq === seq && this.isCurrent(panelId, view);
    try {
      const jobs = await buildJobsPanelSnapshot(this.deps.store);
      // Stale by the time the read landed: the panel closed, a newer generation
      // opened, a newer read superseded this one, or this window's sidebar view
      // was replaced. Each of those has its own snapshot already.
      if (!stillMine()) return;
      this.post(view, { type: 'jobsSnapshot', panelId, jobs });
    } catch (err) {
      // The panel keeps whatever it last showed rather than looking empty.
      if (!stillMine()) return;
      this.postError(view, panelId, `could not read the job store: ${message(err)}`);
    }
  }

  /** Coalesce a burst of notifications into one re-read. */
  private readonly scheduleRefresh = (): void => {
    if (!this.active) return;
    if (this.debounce) return;
    this.debounce = setTimeout(() => {
      this.debounce = undefined;
      logDetachedRejection(this.refresh(), 'sidebar: refresh the jobs panel');
    }, JOBS_REFRESH_DEBOUNCE_MS);
  };

  /** This panel is still the open one, on the view that asked for it. */
  private isCurrent(panelId: number, view: vscode.WebviewView): boolean {
    return (
      !!this.active &&
      this.active.panelId === panelId &&
      this.active.view === view &&
      this.deps.getView() === view
    );
  }

  /** Subscribe to both write sources, scoped to this open panel. */
  private subscribe(): void {
    this.releaseStoreListener = this.deps.store.addLocalChangeListener(this.scheduleRefresh);
    for (const target of this.watchTargets()) {
      let watcher: fs.FSWatcher | undefined;
      try {
        // Synchronous, and only the watched directory: `fs.watch` needs it to
        // exist right now. `JobStore.watch()` carries the same comment — an
        // awaited `ensureDirs()` raced the watch and left its rejection
        // unhandled.
        fs.mkdirSync(target.dir, { recursive: true });
        watcher = fs.watch(target.dir, (_event, name) => {
          // A null filename (platform could not say) still counts, as in
          // `JobStore.watch()`; anything else that is not a job file — the
          // scheduler lease, its heartbeats, atomic-write temporaries — is not
          // a reason to re-read the store.
          const file = name?.toString();
          if (file && !target.accept(file)) return;
          this.scheduleRefresh();
        });
      } catch (err) {
        // A directory we cannot watch (permissions, a deleted root) leaves the
        // store listener working; the panel simply refreshes slower, not never.
        // Name the directory and the error: this is the only place that knows,
        // and without it cross-window updates stop with no trace.
        watcher = undefined;
        getLogger().warn(`[JobsPanelBridge] could not watch ${target.dir}: ${message(err)}`);
      }
      if (watcher) this.watchers.push(watcher);
    }
  }

  /**
   * The three directories the store writes into: definitions, `state/` and
   * `runs/`. Derived from `store.root` the way `JobStore.outboxDir` is, so a
   * store rooted elsewhere (a test) watches its own tree and never the real
   * `~/.forge/jobs`.
   */
  private watchTargets(): WatchTarget[] {
    const root = this.deps.store.root;
    return [
      { dir: root, accept: isJobDefinitionName },
      { dir: path.join(root, 'state'), accept: (name) => name.endsWith('.json') },
      { dir: path.join(root, 'runs'), accept: (name) => name.endsWith('.jsonl') },
    ];
  }

  /** Release everything this panel held: listener, watchers, timer, and any pending publish. */
  private release(): void {
    this.active = undefined;
    this.releaseStoreListener();
    this.releaseStoreListener = () => {};
    for (const watcher of this.watchers.splice(0)) {
      try {
        watcher.close();
      } catch {
        // Cannot matter: this is the panel letting go of its own watchers on
        // release; one the platform already closed has nothing left to release,
        // and the next panel opens its own.
      }
    }
    if (this.debounce) {
      clearTimeout(this.debounce);
      this.debounce = undefined;
    }
    if (this.pulse) {
      clearInterval(this.pulse);
      this.pulse = undefined;
    }
  }

  /**
   * Post straight to the view that opened this panel, not through the
   * provider's `post()`: a jobs snapshot is not turn progress, and the captured
   * view is what makes the staleness guard mean anything.
   */
  private post(view: vscode.WebviewView, msg: HostToWebview): void {
    void view.webview.postMessage(msg);
  }

  private postError(view: vscode.WebviewView, panelId: number, detail: string): void {
    if (!this.isCurrent(panelId, view)) return;
    this.post(view, { type: 'error', message: `Forge: ${detail}` });
  }
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
