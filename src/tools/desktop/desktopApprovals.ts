/**
 * Approval predicates for the desktop tool family (plan §4.2, §4.7, B2). Each
 * returns metadata when the call must be confirmed, undefined when it may run.
 */
import type { ForgeConfig } from '../../config/types';
import { resolveRequestModel } from '../../config/ConfigResolver';
import { usesLocalGpu } from '../../backend/ModelHeuristics';
import { isCloudProvider, getProviderDisplayName } from '../../llm/CloudProviders';
import type { ToolApprovalMetadata } from '../ToolRegistry';
import {
  isSystemChord,
  normalizeChordKeys,
  type DesktopDriver,
  type FoundWindow,
} from './DesktopDriver';

/**
 * Lane 1 (rev 2 §R2) adds `normalizeChordKeys` to DesktopDriver.ts. This
 * declaration lets this lane type-check and run before it lands; after the
 * rebase the real export takes over and the declaration merges with it.
 */
declare module './DesktopDriver' {
  export function normalizeChordKeys(keys: readonly string[], keepSides?: boolean): string[];
}
import type { PowerShellDesktopDriver } from './PowerShellDesktopDriver';
import { isVsCodeTarget } from './targetWindowGate';
import { optionalStringArrayArg } from '../toolArgs';

type Approval = (args: Record<string, unknown>) => ToolApprovalMetadata | undefined;

type GetConfig = () => ForgeConfig;

/** Requires approval for monitor capture only when screen content goes to a cloud model; window capture uses `windowCaptureApproval`. */
export function cloudMonitorApproval(
  getConfig: GetConfig,
): (args: Record<string, unknown>) => ToolApprovalMetadata | undefined {
  return (args) => {
    // Mirror the handler's kind resolution: `{monitor: 0}` with no kind is a monitor capture.
    const isMonitor =
      args.kind === 'monitor' ||
      (args.kind === undefined && !args.window_title && typeof args.monitor === 'number');
    if (!isMonitor) return undefined;
    // Name the scope the user is approving: one display, not "the screen".
    // `monitor: 0` is the primary; the driver refuses an index past the last
    // display rather than widening to every monitor. Only a value the handler
    // can actually act on is named — for `0.5` or `-1` the prompt says "a
    // monitor" rather than promising a scope the call will be refused for.
    const requested = args.monitor;
    const named =
      typeof requested === 'number' && Number.isSafeInteger(requested) && requested >= 0;
    const scope = named
      ? `monitor ${String(requested)}${requested === 0 ? ' (the primary display)' : ''}`
      : 'a monitor';
    const config = getConfig();
    const modelId = config.active_model;
    if (!modelId) return undefined;
    try {
      const model = resolveRequestModel(config, modelId);
      if (isCloudProvider(model.provider) && !usesLocalGpu(model)) {
        const name = getProviderDisplayName(model);
        return {
          dangerous: true,
          detail: `A full ${scope} capture will be sent to ${name} (cloud model). Confirm to proceed.`,
        };
      }
    } catch (err) {
      // Fail closed: if the model cannot be resolved we cannot rule out a cloud
      // provider, so the user confirms instead of the screen leaving silently.
      return {
        dangerous: true,
        detail: `A full ${scope} capture; could not resolve the active model (${err instanceof Error ? err.message : String(err)}). Confirm to proceed.`,
      };
    }
    return undefined;
  };
}

/**
 * System-chord approval for `desktop_press` (B2). Returns a dangerous approval
 * for any system chord (`win+*`, `alt+f4`, `ctrl+alt+*`); undefined otherwise.
 * The driver does NOT refuse these — an explicitly approved system chord on the
 * approved target window is allowed.
 */
export function systemChordApproval(): (
  args: Record<string, unknown>,
) => ToolApprovalMetadata | undefined {
  return (args) => {
    const keys = optionalStringArrayArg(args, 'keys', 'desktop_press') ?? [];
    if (isSystemChord(keys)) {
      return {
        dangerous: true,
        detail: `System chord [${keys.join('+')}] — confirm before pressing`,
      };
    }
    return undefined;
  };
}

/**
 * R2 chord normalization with a pre-lane-1 runtime guard: until the real export
 * lands the import is `undefined`, and a plain '+' split is the best available
 * (aliases stay unfolded). After the rebase this always calls the driver's.
 */
export function normalizeChordGuarded(keys: readonly string[]): string[] {
  return (
    normalizeChordKeys?.(keys) ??
    // Blank tokens cannot reach the driver as a key name; lane 1 refuses them
    // by name instead, which the pre-rebase split cannot.
    keys.flatMap((key) => key.split('+')).filter((token) => token !== '')
  );
}

/**
 * System-chord ask for the Anthropic-shaped key tools (R2/R7): `text` is a
 * `+`-joined chord string, normalized before `isSystemChord` sees it, so
 * `win+r` and `alt+f4` ask like `desktop_press` does.
 */
export function textChordApproval(verb: string): Approval {
  return (args) => {
    const text = typeof args.text === 'string' ? args.text : '';
    if (text === '') return undefined;
    const keys = normalizeChordGuarded([text]);
    if (isSystemChord(keys)) {
      return {
        dangerous: true,
        detail: `System chord [${keys.join('+')}] — confirm before ${verb}`,
      };
    }
    return undefined;
  };
}

/** Consequential hint for input tools. */
export function consequentialApproval(
  toolName: string,
): (args: Record<string, unknown>) => ToolApprovalMetadata | undefined {
  return (args) => {
    if (args.consequential === true) {
      return { dangerous: true, detail: `Consequential ${toolName} — confirm before proceeding` };
    }
    return undefined;
  };
}

/** Combines applicable approvals, retaining the strongest risk and every reason so one warning cannot mask another. */
export function composeApprovals(...approvals: readonly Approval[]): Approval {
  return (args) => {
    const fired = approvals
      .map((approve) => approve(args))
      .filter((meta): meta is ToolApprovalMetadata => meta !== undefined);
    if (fired.length === 0) return undefined;
    const details = fired
      .map((meta) => meta.detail)
      .filter((detail): detail is string => typeof detail === 'string' && detail !== '');
    return {
      ...(fired.some((meta) => meta.dangerous === true) ? { dangerous: true } : {}),
      ...(details.length > 0 ? { detail: details.join('\n') } : {}),
    };
  };
}

/** Requires per-call confirmation for every input to VS Code, even when `allow_vscode` is enabled; capture approval is not a substitute. Resolves the target from the same driver-owned state the handler uses. */
export function codeInputApproval(
  driver: Pick<PowerShellDesktopDriver, 'approvedTarget' | 'captureTarget'>,
  action: string,
): Approval {
  return (args) => {
    const captureId = typeof args.capture_id === 'string' ? args.capture_id : undefined;
    const target = captureId ? driver.captureTarget(captureId) : driver.approvedTarget();
    if (!target || !isVsCodeTarget(target)) return undefined;
    return {
      dangerous: true,
      detail:
        `${action} in the VS Code window "${target.title}" (HWND ${target.hwnd}) — this is the ` +
        'editor Forge itself runs in. Confirm this call: permissions.desktop.allow_vscode does ' +
        'not pre-approve input.',
    };
  };
}

/**
 * `desktop_capture` approval. A window capture binds the control target, so a
 * NEW window needs the user's approval (plan §4.2); re-capturing the window
 * that is already approved does not. Monitor captures use the cloud gate.
 */
export function captureApproval(
  driver: Pick<PowerShellDesktopDriver, 'coversTitle'>,
  monitorApproval: Approval,
): Approval {
  return (args) => {
    const title = typeof args.window_title === 'string' ? args.window_title : '';
    if (title === '' || args.kind === 'monitor') return monitorApproval(args);
    if (driver.coversTitle(title)) return undefined;
    return { detail: `Approve capturing and controlling "${title}" (binds HWND+pid)` };
  };
}

/**
 * The focus approval names the window the call will bind, not the model's query
 * (U18-02). The target is resolved before the prompt, and the handler focuses
 * exactly that HWND, so a title that comes to match another window in between
 * cannot bind it unapproved. A target that does not resolve gets no prompt: the
 * handler throws the driver's reason (not found, or the ambiguous candidates).
 */
export function focusApproval(driver: Pick<DesktopDriver, 'findWindow'>): {
  approval: (args: Record<string, unknown>) => Promise<ToolApprovalMetadata | undefined>;
  resolved: (args: Record<string, unknown>) => Promise<FoundWindow>;
} {
  const resolutions = new WeakMap<Record<string, unknown>, Promise<FoundWindow>>();
  const resolved = (args: Record<string, unknown>): Promise<FoundWindow> => {
    let found = resolutions.get(args);
    if (!found) {
      const title = args['window_title'];
      found = driver.findWindow(
        typeof title === 'string' && title
          ? { kind: 'window', title }
          : { kind: 'windowId', id: String(args['window_id']) },
      );
      // Only to stop an unhandled rejection: the handler awaits this same
      // promise and reports its failure.
      found.catch(() => undefined);
      resolutions.set(args, found);
    }
    return found;
  };
  return {
    approval: async (args) => {
      if (!args['window_title'] && !args['window_id']) return undefined;
      try {
        const w = await resolved(args);
        return {
          detail: `Approve controlling "${w.title}" — ${w.processName || 'unknown process'} (pid ${w.pid}, HWND ${w.id}). Binds HWND+pid.`,
        };
      } catch {
        return undefined;
      }
    },
    resolved,
  };
}
