/** Frees overlapping GPUs through Forge's model lifecycle, waiting for each model to idle; an unknown GPU set is treated as overlapping all devices. */
import { gpusOverlap } from '../../backend/poolAcquisition';
import { getLogger } from '../../util/logger';

/** How long a busy model may be waited out before the render is refused. */
const IDLE_WAIT_MS = 120_000;
const IDLE_POLL_MS = 500;

export interface MediaLoadedModel {
  name: string;
  /** The engine's `gpus` (`ExternalModelServers.gpusOf`); absent = never said. */
  gpus?: readonly number[];
  /**
   * `models[].engine` — the named engine in `~/.forge/policy.yaml` this entry
   * runs on. Two config entries on one engine are one server, and unloading
   * either would cut the chat's own turn off.
   */
  engine?: string;
  /**
   * `models[].endpoint` — the address the server answers on, when it has one.
   * The other way two differently-named entries turn out to be one server.
   */
  endpoint?: string;
}

/**
 * The model this conversation is generating with, plus the identity its config
 * entry carries. A name alone is not enough: a second config entry naming the
 * same engine or the same port is the same server, and unloading it takes the
 * chat's engine with it.
 */
export interface MediaOwnModelRef {
  name: string;
  engine?: string;
  endpoint?: string;
}

export interface MediaModelLifecycle {
  /** Every model this window sees as loaded, with the cards its entry configured. */
  loadedModels(): readonly MediaLoadedModel[];
  /** A sidebar turn, a delegation hold or a remote lease is using this model. */
  isBusy(modelName: string, ownConversationId?: string): boolean;
  /** Forge's eager teardown: `ControlModelLifecycle.unloadModel`. */
  unloadModel(modelName: string): Promise<{ unloaded: boolean; busy?: boolean; error?: string }>;
}

export interface MediaGpuFreeingDeps {
  lifecycle: MediaModelLifecycle;
  /**
   * The model this conversation is generating with. It **is** unloaded when idle
   * (owner's decision, 2026-12-14) — the render then waits for itself instead of
   * waking a chat whose next step would load the model back onto the working card.
   * The one thing it is never is cut off mid-stream: `isBusy` here is scoped to
   * skip this conversation's own hold, so a busy answer is another conversation's
   * turn, and that entry is reported in `untouched` with
   * `REASON_OWN_CONVERSATION_MODEL` and the render refuses.
   */
  ownModel?: MediaOwnModelRef;
  idleWaitMs?: number;
  idlePollMs?: number;
  /** Injectable: the real wait is a timer, so a unit test never sleeps. */
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
  log?: (line: string) => void;
}

export interface MediaGpuFreeingResult {
  unloaded: readonly string[];
  untouched: readonly { name: string; reason: string }[];
  /**
   * The subset of `unloaded` that was the model serving this conversation. Absent
   * means none of them was. A render that follows one must run in the **foreground**:
   * a background render lets this chat's next step load the model back onto the card
   * the render is working on, mid-render (owner's decision, 2026-12-14).
   */
  unloadedOwnModel?: readonly string[];
}

/**
 * Why an overlapping entry was left loaded even though it is this chat's own
 * model: another conversation is streaming on that server right now. The
 * lifecycle's `isBusy` answer is scoped to skip only this conversation's own hold,
 * so a busy answer here cannot be this chat's work.
 */
export const REASON_OWN_CONVERSATION_MODEL =
  'the chat model serving this conversation, held by another conversation right now';
function baseName(name: string): string {
  return name.split('@')[0];
}

/**
 * Is this loaded entry the server this conversation is generating on? The name
 * answers first (pool names carry a profile suffix, so the base name counts
 * too), and the engine and endpoint answer the rest: two config entries with
 * different names but the same engine, or the same address, are one server, and
 * unloading the other one would cut this turn's own engine off.
 */
function isOwnConversationModel(
  model: MediaLoadedModel,
  own: MediaOwnModelRef | undefined,
): boolean {
  if (!own) return false;
  if (model.name === own.name || baseName(model.name) === baseName(own.name)) return true;
  if (model.engine !== undefined && own.engine !== undefined && model.engine === own.engine) {
    return true;
  }
  if (model.endpoint === undefined || own.endpoint === undefined) return false;
  const address = (value: string): string => value.replace(/\/+$/, '').toLowerCase();
  return address(model.endpoint) === address(own.endpoint);
}

function abortSignalError(signal?: AbortSignal): Error {
  const error = new Error('media GPU free aborted');
  error.name = 'AbortError';
  if (signal?.reason instanceof Error) error.cause = signal.reason;
  return error;
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw abortSignalError(signal);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(abortSignalError(signal));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Wait out a busy model rather than cut it off: releasing a backend a chat is
 * streaming on would stop that chat's work in flight, which is the same thrash
 * `freeVramForExternal` refuses with `ExternalBusyError`.
 */
async function waitUntilIdle(
  model: string,
  deps: MediaGpuFreeingDeps,
  deadline: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!deps.lifecycle.isBusy(model)) return true;
  const wait = deps.wait ?? sleep;
  const pollMs = deps.idlePollMs ?? IDLE_POLL_MS;
  for (;;) {
    try {
      await wait(pollMs, signal);
    } catch (error) {
      // An aborted turn is reported as the abort the caller asked for, so the
      // runner's release path never sees a foreign timer error.
      if (signal?.aborted) throw abortSignalError(signal);
      throw error;
    }
    if (signal?.aborted) throw abortSignalError(signal);
    if (!deps.lifecycle.isBusy(model)) return true;
    if (Date.now() >= deadline) return false;
  }
}

/**
 * Unload one model, waiting out an engine that says it is still serving a
 * request. The idle wait above asks the pool, and the pool's busy counter is a
 * per-model pin count with no conversation on it: when two chats share one
 * managed model, the calling chat's own skip (BL-031) hides another chat's turn,
 * and the unload comes back 409. `POST /unload` marks which 409s clear by
 * themselves, and those are waited out for the rest of the model's one deadline
 * instead of refusing the render at once (BL-093). A refusal that will not clear
 * on its own — an active `/ensure` hold — is reported at once.
 */
async function unloadUntilFree(
  model: string,
  cudaDevices: readonly number[],
  unloaded: readonly string[],
  deps: MediaGpuFreeingDeps,
  deadline: number,
  signal?: AbortSignal,
): Promise<void> {
  const wait = deps.wait ?? sleep;
  const pollMs = deps.idlePollMs ?? IDLE_POLL_MS;
  const waitMs = deps.idleWaitMs ?? IDLE_WAIT_MS;
  let lastError: string | undefined;
  for (;;) {
    if (signal?.aborted) throw abortSignalError(signal);
    const result = await deps.lifecycle.unloadModel(model);
    if (!result.busy) {
      if (result.error) {
        throw new Error(
          `Could not unload "${model}" for GPU ${cudaDevices.join(', ')}: ${result.error}. ` +
            (unloaded.length
              ? `Already unloaded: ${unloaded.join(', ')}.`
              : 'No model was unloaded.') +
            ' The render did not start.',
        );
      }
      return;
    }
    lastError = result.error;
    if (Date.now() >= deadline) {
      throw new Error(
        `Cannot free GPU ${cudaDevices.join(', ')}: "${model}" would not unload after ` +
          `${waitMs / 1_000}s of waiting ` +
          `(${lastError ?? 'the engine says a request is still running on it'}), so the ` +
          'render did not start. ' +
          (unloaded.length
            ? `Already unloaded: ${unloaded.join(', ')} — the next turn loads them again.`
            : 'No model was unloaded.') +
          ' Wait for that chat, or stop it, then call the tool again.',
      );
    }
    try {
      await wait(pollMs, signal);
    } catch (error) {
      if (signal?.aborted) throw abortSignalError(signal);
      throw error;
    }
  }
}

/**
 * Unload this conversation's own model with **no waiting**. `unloadUntilFree` waits
 * out an engine that answers 409, which is right for a foreign model and wrong here:
 * a busy answer means another conversation is streaming on this server, and it holds
 * that server for its whole turn, so waiting would only park this tool call for
 * `idleWaitMs` and then refuse anyway. The refusal names the model and the reason.
 */
async function unloadOwnModelNow(
  model: string,
  cudaDevices: readonly number[],
  unloaded: readonly string[],
  deps: MediaGpuFreeingDeps,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw abortSignalError(signal);
  const result = await deps.lifecycle.unloadModel(model);
  if (!result.busy && !result.error) return;
  throw new Error(
    `Cannot free GPU ${cudaDevices.join(', ')}: "${model}" is the model serving this ` +
      `conversation and ${result.error ?? 'another conversation is using it right now'}, ` +
      'so the render did not start. Wait for that chat, or stop it, then call the tool ' +
      'again. ' +
      (unloaded.length
        ? `Already unloaded: ${unloaded.join(', ')} — the next turn loads them again.`
        : 'No model was unloaded.'),
  );
}

/**
 * Select and free the overlapping entries. Order matters for the message: the
 * models already unloaded when a later one refuses are named, because the
 * render did not start but those backends are already gone and the next turn
 * has to reload them.
 *
 * An entry is reclaimable when it is idle. The one exception is the model
 * serving the calling conversation, which is unloaded too (owner's decision,
 * 2026-12-14) but **only when no other conversation is using that server**: the
 * lifecycle's `isBusy` answer is scoped to skip this conversation's own hold, so a
 * busy answer there is somebody else's turn, and cutting that off is the BL-025
 * fault the guard exists for. A model left loaded for that reason is reported in
 * `untouched`, and the refusal the VRAM guard raises names it.
 *
 * Unloading the calling chat's own model is reported separately in
 * `unloadedOwnModel`, because the render that follows has to run in the foreground:
 * the measured failure this whole rule is about is a background render being
 * followed by a reload of the chat model onto the same card while it runs.
 */
export async function freeGpusForEngine(
  cudaDevices: readonly number[],
  deps: MediaGpuFreeingDeps,
  signal?: AbortSignal,
): Promise<MediaGpuFreeingResult> {
  const log = deps.log ?? ((line: string) => getLogger().info(line));
  const unloaded: string[] = [];
  const untouched: { name: string; reason: string }[] = [];
  const unloadedOwnModel: string[] = [];
  for (const model of deps.lifecycle.loadedModels()) {
    if (!gpusOverlap(model.gpus, cudaDevices)) {
      untouched.push({ name: model.name, reason: 'its GPUs do not overlap this engine' });
      continue;
    }
    if (isOwnConversationModel(model, deps.ownModel)) {
      // Somebody else's turn on this server is the one thing this may not cut off.
      // No waiting for it: the other chat holds its server for its whole turn.
      if (deps.lifecycle.isBusy(model.name)) {
        untouched.push({ name: model.name, reason: REASON_OWN_CONVERSATION_MODEL });
        log(
          `[media] left "${model.name}" loaded: it serves the conversation asking for the ` +
            `render on GPU ${cudaDevices.join(', ')}, and another conversation is using it ` +
            'right now, so unloading it would cut that chat off.',
        );
        continue;
      }
      await unloadOwnModelNow(model.name, cudaDevices, unloaded, deps, signal);
      unloaded.push(model.name);
      unloadedOwnModel.push(model.name);
      log(
        `[media] unloaded "${model.name}" — the model serving this conversation — for GPU ` +
          `${cudaDevices.join(', ')}; the render that follows waits for it in the ` +
          "foreground, and the model loads again on this chat's next step.",
      );
      continue;
    }
    // One deadline per model: the idle wait and the unload retries share it, so
    // a render never spends more than `idleWaitMs` on a single model (BL-093).
    const deadline = Date.now() + (deps.idleWaitMs ?? IDLE_WAIT_MS);
    if (!(await waitUntilIdle(model.name, deps, deadline, signal))) {
      throw new Error(
        `Cannot free GPU ${cudaDevices.join(', ')}: "${model.name}" is still generating after ` +
          `${(deps.idleWaitMs ?? IDLE_WAIT_MS) / 1_000}s of waiting, so the render did not start. ` +
          (unloaded.length
            ? `Already unloaded: ${unloaded.join(', ')} — the next turn loads them again.`
            : 'No model was unloaded.') +
          ' Wait for that chat, or stop it, then call the tool again.',
      );
    }
    await unloadUntilFree(model.name, cudaDevices, unloaded, deps, deadline, signal);
    unloaded.push(model.name);
    log(
      `[media] unloaded "${model.name}" for the media GPU lease` +
        (model.gpus === undefined
          ? ' (the entry names no gpus, so it is treated as wanting every card)'
          : ''),
    );
  }
  return unloadedOwnModel.length
    ? { unloaded, untouched, unloadedOwnModel }
    : { unloaded, untouched };
}

/**
 * The tool result's own lines about the cards, for the two media tools' **success**
 * results: the render did start, and this says what went away to make room. Two
 * things it must not do: say "no loaded model overlaps those cards" as if that meant
 * the card is clear (the chat model's vision tower, loaded by `view_image`, sits
 * on the card and is not a model in the list — the free-VRAM read counts it as
 * used, but nothing here can free it), and leave the caller guessing which of its
 * own engines went away.
 *
 * A refusal says something else — what was tried and still was not enough — and
 * gets it from {@link freedContextFor}, so one refusal cannot read two ways
 * depending on which gate fired (review 4d8a1722, 2026-12-14).
 */
export function describeGpuFreeing(
  result: MediaGpuFreeingResult,
  cudaDevices: readonly number[],
): string[] {
  const cards = cudaDevices.join(', ');
  if (result.unloaded.length > 0) {
    return [
      `Models unloaded to free GPU ${cards}: ${result.unloaded.join(', ')}. ` +
        'The next turn loads them again.',
    ];
  }
  const own = result.untouched.filter((entry) => entry.reason === REASON_OWN_CONVERSATION_MODEL);
  return [
    `Models unloaded to free GPU ${cards}: none.`,
    own.length
      ? `GPU ${cards} is held by ${own.map((entry) => `"${entry.name}"`).join(', ')}: the chat ` +
        'model serving this conversation, and another conversation is using that server ' +
        'right now. This tool will not unload it while that chat is running, because ' +
        'unloading it would cut that reply off.'
      : `No model in Forge\u2019s model list overlaps GPU ${cards}.`,
    `That is not the same as the card being clear: free VRAM was read from nvidia-smi, so ` +
      `anything else on GPU ${cards} that Forge does not manage as a model — this chat\u2019s ` +
      'vision tower, a program outside Forge — is already counted as used memory, and this ' +
      'tool cannot free it.',
  ];
}

/** What a guard adds to a refusal when the render already tried to free the card. */
export interface FreedContext {
  /** The sentences that answer for what the free did. */
  text: string;
  /**
   * True when what is left on the card is the model serving this conversation.
   * The refusal then drops its "stop whatever holds that card" advice, because
   * the agent cannot stop its own chat model and this tool will not either.
   */
  ownModelHoldsCard: boolean;
}

/**
 * The one wording for "the free ran, and the card is still short": what it
 * freed, and the one thing it would not free. Every gate that refuses after a
 * free reads this, so the same refusal cannot arrive phrased two ways
 * (review 4d8a1722, 2026-12-14). Without it the refusal says "stop whatever
 * holds that card" for a card the tool has just explained it will not touch.
 */
export function freedContextFor(
  freed: MediaGpuFreeingResult,
  cudaDevices: readonly number[],
): FreedContext {
  const cards = cudaDevices.join(', ');
  const parts = [
    freed.unloaded.length
      ? `This call already unloaded ${freed.unloaded.join(', ')} for GPU ${cards}, and that ` +
        'was not enough; the next turn loads them again.'
      : `Nothing was unloaded: no model this tool may unload overlaps GPU ${cards}.`,
  ];
  const own = freed.untouched.filter((entry) => entry.reason === REASON_OWN_CONVERSATION_MODEL);
  if (own.length) {
    parts.push(
      `Still on GPU ${cards}: ${own.map((entry) => `"${entry.name}"`).join(', ')} — the chat ` +
        'model serving this conversation, and another conversation is using that server ' +
        'right now. This tool will not unload it while that chat is running, because ' +
        'unloading it would cut that reply off.',
    );
  }
  return { text: parts.join(' '), ownModelHoldsCard: own.length > 0 };
}

/**
 * The sentence a **foreground** render puts in its own result when the free dropped
 * the chat model serving this conversation: it happened, the render is waiting for
 * it, and the model comes back on the next step. `undefined` when the free did not
 * touch this chat's own model, so a caller never prints it for a render that left
 * the model loaded.
 */
export function unloadedOwnModelNote(
  freed: MediaGpuFreeingResult,
  cudaDevices: readonly number[],
): string | undefined {
  const own = freed.unloadedOwnModel ?? [];
  if (own.length === 0) return undefined;
  return (
    `This call unloaded ${own.map((name) => `"${name}"`).join(', ')} — the chat model ` +
    `serving this conversation — to free GPU ${cudaDevices.join(', ')}. This render is ` +
    'waiting for it in the foreground rather than waking you later, so this chat stays ' +
    'quiet until it ends; the model loads again on your next step.'
  );
}
