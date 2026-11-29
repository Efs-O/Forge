/**
 * The one service behind `Forge: Refresh desktop models`
 * (docs/plans/DESKTOP_MODEL_REFRESH_PLAN.md).
 *
 * Three triggers want the same thing — a laptop's desktop entries brought in step
 * with what the desktop actually serves — and they must not grow three
 * implementations: the command the owner clicks, the opt-in refresh at start-up,
 * and the refresh that follows a `Forge: Check connection` whose starter link was
 * just proven. So they all call this one service, and the rules that only make
 * sense with a single entry point live here:
 *
 * - **One run at a time.** Start-up, a check and a click can land together; the
 *   second caller is handed the first run's promise instead of starting a second
 *   read and a second write of the same file.
 * - **A background trigger never outranks the owner.** While a manual refresh is
 *   waiting for the owner to answer its confirmation, an automatic trigger does
 *   not start a run, so it cannot write the file the owner is being shown.
 * - **Off means off.** `remote_models.auto_refresh` must be exactly `true`, and it
 *   is read live for every automatic trigger: a disabled start-up fetches nothing,
 *   writes nothing and shows nothing.
 * - **A cancelled window writes nothing and says nothing.** The window's abort is
 *   checked again before the write and before every notification, so a refresh
 *   that finished after its window closed cannot toast from the dead.
 * - **The check's own read is the refresh's read.** A validated starter snapshot
 *   is handed over, so a check followed by a refresh is one `GET /models`, not
 *   two — and a refresh triggered that way still runs when a later diagnostic in
 *   the check failed, because what was proven is the starter link.
 * - **A desktop answer that cannot be read is a refusal, not an empty desktop.**
 *   One unreadable row (no name, no `remote` flag, the same name twice) stops the
 *   whole refresh rather than being dropped: dropping it would read as "that
 *   model is gone" and delete a live entry. And "off means off" holds to the last
 *   moment: `auto_refresh` is read live again immediately before an automatic
 *   write, so a switch turned off while the desktop was being read still writes
 *   nothing.
 */

import * as vscode from 'vscode';
import { chooseStarter } from '../llm/RemoteStarterRoute';
import { listStarterModels, StarterUnreachableError } from '../llm/RemoteStarterHttp';
import { getLogger } from '../util/logger';
import { type DesktopConnectDeps } from './desktopConnect';
import { starterCandidatesFromConfig, type DesktopModelRow } from './desktopConnectPlan';
import { readStarterRows } from './desktopModelMetadata';
import {
  describeRefreshChanges,
  planRefresh,
  refreshHasChanges,
  type RefreshPlan,
} from './desktopRefreshPlan';
import { applyRefreshPlan } from './desktopRefreshWrite';

const log = getLogger();

/** The palette command, contributed in `package.json` beside
 *  `forge.connectDesktop` and registered from `workspaceBootstrap.ts`. */
export const DESKTOP_REFRESH_COMMAND = 'forge.refreshDesktopModels';

/** The starter read a `Forge: Check connection` has already validated: the
 *  address that answered, the models it reported, and the shared port it
 *  reported. A refresh handed this does not fetch again. */
export interface StarterSnapshot {
  answeredStarter: string;
  rows: DesktopModelRow[];
  sharedPort: number | null;
}

/** What asked for the refresh. `startup` and `check` are automatic: they write
 *  without asking, but only when the owner turned the switch on. */
export type RefreshTrigger = 'startup' | 'check' | 'manual';

/** How the run ended. Every caller has to be able to tell these apart: a test
 *  that cannot see `skipped` cannot prove a disabled start-up fetched nothing. */
export type RefreshOutcomeKind =
  | 'written'
  | 'quiet'
  | 'skipped'
  | 'unreachable'
  | 'refused'
  | 'error';

export interface RefreshOutcome {
  kind: RefreshOutcomeKind;
  /** What the owner was told (or what the log says), for the caller's return
   *  value. An automatic quiet run shows nothing but still reports its sentence. */
  message: string;
  /** The plan the run decided on, when it got that far. */
  plan?: RefreshPlan;
  /** True when a desktop read happened — false is how "off means off" is proven. */
  fetched: boolean;
}

/** The UI seam, so a test can watch what the owner was offered and answer it. */
export interface RefreshUi {
  info(message: string): void;
  warning(message: string): void;
  error(message: string): void;
  /** The one confirmation a manual refresh asks. */
  confirm(message: string): Promise<boolean>;
}

export interface DesktopRefreshServiceDeps extends DesktopConnectDeps {
  fetchImpl?: typeof fetch;
  ui?: RefreshUi;
}

export interface DesktopRefreshService {
  refresh(options: {
    trigger: RefreshTrigger;
    snapshot?: StarterSnapshot;
  }): Promise<RefreshOutcome>;
}

/** The default UI: the palette's own messages. `Forge:` prefixed like every
 *  other message this extension shows, modal for the confirmation because the
 *  change list is meant to be read before it is accepted. */
function vscodeUi(): RefreshUi {
  return {
    info: (message) => void vscode.window.showInformationMessage(`Forge: ${message}`),
    warning: (message) => void vscode.window.showWarningMessage(`Forge: ${message}`),
    error: (message) => void vscode.window.showErrorMessage(`Forge: ${message}`),
    confirm: async (message) =>
      (await vscode.window.showWarningMessage(`Forge: ${message}`, { modal: true }, 'Refresh')) ===
      'Refresh',
  };
}

/**
 * The service. `signal` is the window's abort, disposed through
 * `context.subscriptions`, so a window that closes mid-refresh cannot write or
 * notify afterwards.
 */
export function createDesktopRefreshService(
  deps: DesktopRefreshServiceDeps,
  signal?: AbortSignal,
): DesktopRefreshService {
  const ui = deps.ui ?? vscodeUi();
  const fetchImpl = deps.fetchImpl ?? fetch;
  /** The run in flight, so a second trigger joins it rather than racing it. */
  let inFlight: Promise<RefreshOutcome> | undefined;
  /** True while a manual run is waiting on the owner's answer. Automatic
   *  triggers must not write the file the owner is being shown. */
  let awaitingManualConfirmation = false;

  async function refresh(options: {
    trigger: RefreshTrigger;
    snapshot?: StarterSnapshot;
  }): Promise<RefreshOutcome> {
    if (signal?.aborted) return { kind: 'skipped', message: '', fetched: false };
    const automatic = options.trigger !== 'manual';
    if (automatic && awaitingManualConfirmation) {
      const message =
        'A desktop refresh is already waiting for your answer, so this one was skipped.';
      log.info(`[Refresh] ${message}`);
      return { kind: 'skipped', message, fetched: false };
    }
    if (inFlight) {
      log.info(`[Refresh] ${options.trigger}: joining the refresh already running`);
      return inFlight;
    }
    const running = run(options.trigger, options.snapshot);
    inFlight = running;
    try {
      return await running;
    } finally {
      if (inFlight === running) inFlight = undefined;
    }
  }

  async function run(trigger: RefreshTrigger, snapshot?: StarterSnapshot): Promise<RefreshOutcome> {
    const automatic = trigger !== 'manual';
    // Read the switch live, every automatic trigger: the owner may have turned it
    // on in another window since this one started.
    const config = deps.getConfig();
    if (automatic && config.remote_models?.auto_refresh !== true) {
      return { kind: 'skipped', message: '', fetched: false };
    }
    const read = snapshot
      ? ({ kind: 'read', snapshot } as const)
      : await readDesktop(deps, fetchImpl, signal);
    if (read.kind === 'unreachable') {
      // A desktop nobody can reach is not a defect in the laptop's config, and the
      // plan says so in the log rather than in a toast on every start.
      log.info(`[Refresh] ${trigger}: ${read.message}`);
      return { kind: 'unreachable', message: read.message, fetched: read.fetched };
    }
    if (read.kind === 'malformed') {
      // A row Forge could not read is NOT "that model is gone": dropping it would
      // let a half-broken answer delete a live entry, so the whole write is
      // refused. The owner who clicked hears it; a background trigger only logs,
      // because a desktop it did not ask about is not the owner's problem to see.
      log.warn(`[Refresh] ${trigger}: ${read.message}`);
      if (!automatic) ui.warning(read.message);
      return { kind: 'refused', message: read.message, fetched: true };
    }
    if (signal?.aborted) return { kind: 'skipped', message: '', fetched: true };
    const { answeredStarter, rows, sharedPort } = read.snapshot;
    const plan = planRefresh(config, answeredStarter, rows, {
      starters: starterCandidatesFromConfig(config).slice(0, 4),
      // The desktop's own shared port, exactly as it reported it. Never a guess:
      // an entry pointed at a port the desktop does not share 404s on every request.
      sharedPort,
      relay: null,
      relayFailure: null,
    });
    if (plan.refuse) {
      log.info(`[Refresh] ${trigger}: ${plan.refuse}`);
      if (!automatic) ui.warning(plan.refuse);
      return { kind: 'refused', message: plan.refuse, plan, fetched: true };
    }
    if (!refreshHasChanges(plan)) {
      // In step already: the common case. The automatic trigger shows nothing;
      // the owner who clicked does get a sentence, because "I ran it and it did
      // nothing" is exactly what they were asking about.
      const message = 'Nothing to change: this laptop already matches the desktop.';
      if (!automatic) ui.info(message);
      return { kind: 'quiet', message, plan, fetched: true };
    }
    const changes = describeRefreshChanges(plan);
    const notes = plan.notes.length ? ` Notes: ${plan.notes.join(' ')}` : '';
    if (automatic) {
      // The switch, read live one last time, immediately before the write. The
      // owner may have turned `auto_refresh` off in another window — or in this
      // one, through the settings editor — while the desktop read was in flight,
      // and a refresh they no longer asked for must not touch the file. (An abort
      // needs no re-check here: the read above is this path's only await, and the
      // check after it already covers everything to the write.)
      if (deps.getConfig().remote_models?.auto_refresh !== true) {
        const message =
          'auto_refresh was switched off while the desktop was being read, so nothing was written.';
        log.info(`[Refresh] ${trigger}: ${message}`);
        return { kind: 'skipped', message, plan, fetched: true };
      }
      const wrote = applyRefreshPlan(deps.getConfigPath(), plan);
      return afterWrite(trigger, wrote, `${changes}${notes}`, plan);
    }
    awaitingManualConfirmation = true;
    let accepted: boolean;
    try {
      accepted = await ui.confirm(`${changes}${notes} Write config.yaml?`);
    } finally {
      awaitingManualConfirmation = false;
    }
    // The owner may have closed the window while the prompt was up, or answered
    // it after the abort: either way the file must not change and nothing may be
    // shown from a window that is gone.
    if (signal?.aborted) return { kind: 'skipped', message: '', plan, fetched: true };
    if (!accepted) {
      const message = 'Refresh cancelled: config.yaml was not changed.';
      log.info(`[Refresh] ${message}`);
      return { kind: 'skipped', message, plan, fetched: true };
    }
    const wrote = applyRefreshPlan(deps.getConfigPath(), plan);
    return afterWrite(trigger, wrote, `${changes}${notes}`, plan);
  }

  /** The one place a write's result becomes a message, so the automatic and the
   *  confirmed path cannot disagree about what "written" means. */
  function afterWrite(
    trigger: RefreshTrigger,
    wrote: { wrote: boolean; reason: string | null },
    changes: string,
    plan: RefreshPlan,
  ): RefreshOutcome {
    if (wrote.wrote) {
      const message = `Refreshed desktop models. ${changes}`;
      log.info(`[Refresh] ${trigger}: ${message}`);
      ui.info(message);
      return { kind: 'written', message, plan, fetched: true };
    }
    const message = wrote.reason ?? 'The refresh could not write config.yaml.';
    log.warn(`[Refresh] ${trigger}: ${message}`);
    ui.error(message);
    return { kind: 'error', message, plan, fetched: true };
  }

  return { refresh };
}

/**
 * The desktop read for a trigger that was not handed one: the addresses this
 * laptop already dials, the one that answers, and its `GET /models`.
 * `chooseStarter` decides which address to ask — the same decision Connect and
 * Check connection make, so "the desktop answered" cannot mean two things.
 *
 * `malformed` is its own outcome, apart from `unreachable`: an answer that came
 * but cannot be trusted must not be read as an empty desktop, because the plan
 * built from it would remove entries rather than change none.
 */
type DesktopRead =
  | { kind: 'read'; snapshot: StarterSnapshot }
  | { kind: 'unreachable'; message: string; fetched: boolean }
  | { kind: 'malformed'; message: string };

async function readDesktop(
  deps: DesktopConnectDeps,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<DesktopRead> {
  const candidates = starterCandidatesFromConfig(deps.getConfig());
  if (!candidates.length) {
    return {
      kind: 'unreachable',
      message:
        'this laptop has no entries that come from another computer, so there is nothing to ' +
        'refresh. Run Forge: Connect to my desktop first.',
      fetched: false,
    };
  }
  try {
    const choice = await chooseStarter(candidates, fetchImpl, signal);
    const listed = await listStarterModels(fetchImpl, choice.starter, LIST_TIMEOUT_MS, signal);
    // The UNFILTERED answer, deliberately. `listStarterModels.models` has already
    // dropped anything that was not an object, so judging that view would let a
    // `null` row in the desktop's answer vanish — and a model this laptop dials
    // that vanished reads as "gone", which is a deletion, not a refusal.
    const parsed = readStarterRows(listed.rawModels);
    if (!parsed.ok) {
      return {
        kind: 'malformed',
        message:
          `Nothing was written: ${choice.starter} answered with a model list Forge could not ` +
          `read — ${parsed.reason}. No entry was removed or changed; run Forge: Check ` +
          'connection to see what the desktop reports.',
      };
    }
    return {
      kind: 'read',
      snapshot: {
        answeredStarter: choice.starter,
        rows: parsed.rows,
        sharedPort: listed.sharedPort,
      },
    };
  } catch (error) {
    if (signal?.aborted) {
      return { kind: 'unreachable', message: 'the refresh was cancelled.', fetched: true };
    }
    const reason =
      error instanceof StarterUnreachableError
        ? error.reason
        : error instanceof Error
          ? error.message
          : String(error);
    return { kind: 'unreachable', message: `${candidates.join(', ')}: ${reason}`, fetched: true };
  }
}

/** The starter read gets the same 10 s Connect and Check connection give it: the
 *  owner is waiting for an answer, and a laptop in a café must not be held up. */
const LIST_TIMEOUT_MS = 10_000;

/** Register `Forge: Refresh desktop models`. The change list, the one
 *  confirmation and every message are the service's, so the command is one line
 *  and cannot drift from what the automatic triggers do. */
export function registerDesktopRefreshCommands(
  context: vscode.ExtensionContext,
  service: DesktopRefreshService,
): void {
  context.subscriptions.push(
    vscode.commands.registerCommand(DESKTOP_REFRESH_COMMAND, async () => {
      const outcome = await service.refresh({ trigger: 'manual' });
      return outcome.message;
    }),
  );
}
