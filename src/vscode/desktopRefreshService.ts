/** Shared service for manual, startup, and post-check desktop refreshes. Only
 * one run proceeds at a time; automatic runs require live
 * `remote_models.auto_refresh === true` and never override manual confirmation.
 * Abort prevents writes/toasts. Reuse validated snapshots; malformed or
 * duplicate rows refuse the refresh, and recheck the setting before writing.
 */

import * as vscode from 'vscode';
import type { ForgeConfig } from '../config/types';
import { chooseStarter } from '../llm/RemoteStarterRoute';
import {
  failureReasonOf,
  listStarterModels,
  StarterUnreachableError,
} from '../llm/RemoteStarterHttp';
import { getLogger } from '../util/logger';
import { firstAnsweringRelay, type DesktopConnectDeps } from './desktopConnect';
import { starterCandidatesFromConfig, type DesktopModelRow } from './desktopConnectPlan';
import { readStarterRows } from './desktopModelMetadata';
import {
  describeRefreshChanges,
  planRefresh,
  refreshHasChanges,
  type RefreshPlan,
} from './desktopRefreshPlan';
import { type RelaySyncRead } from './desktopRefreshRelay';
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
type RefreshTrigger = 'startup' | 'check' | 'manual';

/** How the run ended. Every caller has to be able to tell these apart: a test
 *  that cannot see `skipped` cannot prove a disabled start-up fetched nothing. */
type RefreshOutcomeKind = 'written' | 'quiet' | 'skipped' | 'unreachable' | 'refused' | 'error';

interface RefreshOutcome {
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
interface RefreshUi {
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

function afterRefreshWrite(
  ui: NonNullable<DesktopRefreshServiceDeps['ui']>,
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

function applyAutomaticRefresh(
  deps: DesktopRefreshServiceDeps,
  ui: NonNullable<DesktopRefreshServiceDeps['ui']>,
  trigger: RefreshTrigger,
  plan: RefreshPlan,
  summary: string,
): RefreshOutcome {
  if (deps.getConfig().remote_models?.auto_refresh !== true) {
    const message =
      'auto_refresh was switched off while the desktop was being read, so nothing was written.';
    log.info(`[Refresh] ${trigger}: ${message}`);
    return { kind: 'skipped', message, plan, fetched: true };
  }
  const wrote = applyRefreshPlan(deps.getConfigPath(), plan);
  return afterRefreshWrite(ui, trigger, wrote, summary, plan);
}

/** The outcome for a desktop read that produced no rows: `unreachable` when no
 *  answer came at all, `refused` when an answer came but cannot be trusted. A
 *  manual run is shown the reason; an automatic one only logs it. */
function failedReadOutcome(
  read: Exclude<DesktopRead, { kind: 'read' }>,
  trigger: RefreshTrigger,
  automatic: boolean,
  ui: RefreshUi,
): RefreshOutcome {
  log[read.kind === 'unreachable' ? 'info' : 'warn'](`[Refresh] ${trigger}: ${read.message}`);
  if (read.kind === 'malformed' && !automatic) ui.warning(read.message);
  if (read.kind === 'unreachable') {
    return { kind: 'unreachable', message: read.message, fetched: read.fetched };
  }
  return { kind: 'refused', message: read.message, fetched: true };
}

/** The quiet answer's outcome. An automatic run shows nothing at all for it; a
 *  manual run is told what the quiet answer would otherwise hide — the relay
 *  note (a failure, or an empty list) rides along instead of the bare sentence
 *  claiming everything already matches (review finding 1). */
function quietOutcome(plan: RefreshPlan, automatic: boolean, ui: RefreshUi): RefreshOutcome {
  const quiet = 'Nothing to change: this laptop already matches the desktop.';
  const message =
    !automatic && plan.notes.length ? `${quiet} Notes: ${plan.notes.join(' ')}` : quiet;
  if (!automatic) ui.info(message);
  return { kind: 'quiet', message, plan, fetched: true };
}

/** The change list plus any notes: the one sentence the owner is shown or
 *  approves, identical for the automatic write and the manual confirmation. */
function changeSummary(plan: RefreshPlan): string {
  const notes = plan.notes.length ? ` Notes: ${plan.notes.join(' ')}` : '';
  return `${describeRefreshChanges(plan)}${notes}`;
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
    const config = deps.getConfig();
    if (automatic && config.remote_models?.auto_refresh !== true) {
      return { kind: 'skipped', message: '', fetched: false };
    }
    const read = snapshot
      ? ({ kind: 'read', snapshot } as const)
      : await readDesktop(deps, fetchImpl, signal);
    if (read.kind !== 'read') return failedReadOutcome(read, trigger, automatic, ui);
    if (signal?.aborted) return { kind: 'skipped', message: '', fetched: true };
    const { answeredStarter, rows, sharedPort } = read.snapshot;
    // The relay read, with the same probe budget Connect gives it — the same
    // candidate addresses and ports, 5 s each — because a refresh that skipped
    // it would leave the laptop's cloud entries frozen at whatever Connect last
    // wrote. The snapshot path reads it too: a snapshot carries only starter rows.
    const candidates = starterCandidatesFromConfig(config);
    const relaySync = await readRelaySync(
      deps,
      fetchImpl,
      config,
      answeredStarter,
      candidates,
      signal,
    );
    // A window that closed during the relay probe ends the run like every other
    // abort path: skipped, nothing written, nothing shown.
    if (signal?.aborted) return { kind: 'skipped', message: '', fetched: true };
    const plan = planRefresh(
      config,
      answeredStarter,
      rows,
      {
        starters: candidates.slice(0, 4),
        sharedPort,
        relay: null,
        relayFailure: null,
      },
      relaySync,
    );
    if (plan.refuse) {
      log.info(`[Refresh] ${trigger}: ${plan.refuse}`);
      if (!automatic) ui.warning(plan.refuse);
      return { kind: 'refused', message: plan.refuse, plan, fetched: true };
    }
    if (!refreshHasChanges(plan)) return quietOutcome(plan, automatic, ui);
    const summary = changeSummary(plan);
    if (automatic) return applyAutomaticRefresh(deps, ui, trigger, plan, summary);
    awaitingManualConfirmation = true;
    let accepted: boolean;
    try {
      accepted = await ui.confirm(`${summary} Write config.yaml?`);
    } finally {
      awaitingManualConfirmation = false;
    }
    if (signal?.aborted) return { kind: 'skipped', message: '', plan, fetched: true };
    if (!accepted) {
      const message = 'Refresh cancelled: config.yaml was not changed.';
      log.info(`[Refresh] ${message}`);
      return { kind: 'skipped', message, plan, fetched: true };
    }
    const wrote = applyRefreshPlan(deps.getConfigPath(), plan);
    return afterRefreshWrite(ui, trigger, wrote, summary, plan);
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

/** The relay read for one refresh, through Connect's own probe: `firstAnsweringRelay`
 *  rethrows on abort, so an aborted probe comes back `undefined` — the caller turns
 *  it into a skipped run — and any other throw becomes the rule-3 relay failure,
 *  never a rejected command. */
async function readRelaySync(
  deps: DesktopRefreshServiceDeps,
  fetchImpl: typeof fetch,
  config: ForgeConfig,
  answeredStarter: string,
  candidates: string[],
  signal: AbortSignal | undefined,
): Promise<RelaySyncRead | undefined> {
  try {
    const relay = await firstAnsweringRelay(
      deps,
      fetchImpl,
      config,
      answeredStarter,
      candidates,
      signal,
    );
    return relay.ok ? { url: relay.url, rows: relay.rows } : { failure: relay.reason };
  } catch (error) {
    if (signal?.aborted) return undefined;
    return { failure: failureReasonOf(error) };
  }
}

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
