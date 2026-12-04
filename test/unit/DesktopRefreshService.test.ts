/**
 * The one service behind `Forge: Refresh desktop models`
 * (docs/plans/DESKTOP_MODEL_REFRESH_PLAN.md, acceptance criterion 5 and the
 * review's trigger/coalescing/abort amendments).
 *
 * What is being pinned is that three triggers share one set of rules:
 * a disabled switch costs no fetch and no write; an enabled one writes without
 * asking; a check hands over its own read instead of dialing twice; overlapping
 * triggers become one run; a background trigger cannot write the file the owner
 * is being shown; and a closed window neither writes nor toasts.
 *
 * The desktop is a stub `fetchImpl` (the service takes one), and the config is a
 * real file, because "it wrote" has to be proven against bytes.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as YAML from 'yaml';
import type { ForgeConfig } from '../../src/config/types';
import type { DesktopModelRow } from '../../src/vscode/desktopConnectPlan';
import {
  DESKTOP_REFRESH_COMMAND,
  createDesktopRefreshService,
  registerDesktopRefreshCommands,
  type DesktopRefreshService,
  type StarterSnapshot,
} from '../../src/vscode/desktopRefreshService';

const ui = vi.hoisted(() => ({
  info: [] as string[],
  warnings: [] as string[],
  errors: [] as string[],
  confirmations: [] as string[],
  /** What the owner answers the confirmation with. */
  answer: true,
  /** Set to a resolver to hold the confirmation open (the pending-manual test). */
  hold: null as null | ((resolve: (value: boolean) => void) => void),
  handlers: {} as Record<string, () => Promise<unknown>>,
}));

vi.mock('vscode', () => ({
  commands: {
    registerCommand: (id: string, fn: unknown) => {
      ui.handlers[id] = fn as () => Promise<unknown>;
      return { dispose(): void {} };
    },
  },
  window: {
    // `util/logger.ts` creates its output channel at import time.
    createOutputChannel: () => ({
      appendLine: () => {},
      append: () => {},
      clear: () => {},
      show: () => {},
      hide: () => {},
      dispose: () => {},
    }),
    showInformationMessage: async (message: string) => void ui.info.push(message),
    showWarningMessage: async (message: string) => void ui.warnings.push(message),
    showErrorMessage: async (message: string) => void ui.errors.push(message),
  },
}));

const STARTER = 'http://100.64.0.10:8798';

/** The temp folder for the current test; `harness` writes the laptop file here. */
let directory: string;

/** The laptop file: one entry the desktop changed, one it left alone, one that
 *  is not the desktop's at all, and the routing every desktop entry carries. */
function seedConfig(autoRefresh?: boolean): string {
  return `active_model: strata-iq3s
llama_server: {}
${autoRefresh === undefined ? '' : 'remote_models: { auto_refresh: true }\n'}models:
  - name: strata-iq3s
    provider: openai-compatible
    endpoint: ${STARTER}/strata-iq3s
    remote_start: { starter: [${STARTER}], model: strata-iq3s }
    num_ctx: 32768
    sampling: { temperature: 0.3 }
  - name: hy3-renamed
    provider: openai-compatible
    endpoint: ${STARTER}/hy3
    remote_start: { starter: [${STARTER}], model: hy3 }
    num_ctx: 131072
    capabilities: [tool-call]
    model: hy3-iq4
  - name: gemma-local
    provider: ollama
    endpoint: http://127.0.0.1:11434
`;
}

/** What the desktop answers: strata with a bigger context, hy3 unchanged, and a
 *  model nothing represents yet. */
function desktopRows(): DesktopModelRow[] {
  return [
    { name: 'strata-iq3s', remote: true, context: 262144, capabilities: ['tool-call'] },
    {
      name: 'hy3',
      remote: true,
      context: 131072,
      capabilities: ['tool-call'],
      model: 'hy3-iq4',
    },
    { name: 'maya-m2', remote: true, context: 131072, capabilities: ['tool-call'] },
  ];
}

/** What the desktop answers when the laptop is already in step: nothing to
 *  remove, nothing to change, nothing to add. */
function inStepRows(): DesktopModelRow[] {
  return [
    { name: 'strata-iq3s', remote: true, context: 32768, capabilities: [] },
    {
      name: 'hy3',
      remote: true,
      context: 131072,
      capabilities: ['tool-call'],
      model: 'hy3-iq4',
    },
  ];
}

/** A `GET /models` answer, in the shape `readJsonObject` consumes. The rows are
 *  `unknown` on purpose: a malformed answer is one of the things under test, and
 *  it has to reach the service as the desktop sent it, not as a typed row. */
function starterResponse(values: unknown[]): Response {
  return {
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({
        models: values,
        shared_port: 8798,
      }),
  } as unknown as Response;
}

interface Harness {
  service: DesktopRefreshService;
  /** Every URL the stub fetch was asked for: proof of "off means no fetch". */
  urls: string[];
  configPath: string;
  read: () => string;
  controller: AbortController;
}

function harness(
  options: {
    autoRefresh?: boolean;
    /** What the desktop answers: typed rows, or raw JSON-shaped values when the
     *  answer itself is the thing being tested. */
    rows?: unknown[] | (() => unknown[]);
    /** How `fetch` behaves: the default answers the fixture list. It is used AS
     *  the fetch implementation, so it sees the real call signature — a side
     *  effect on the config file mid-read goes in `beforeResponse` instead. */
    fetchBehaves?: (url: string) => Promise<Response>;
    /** Run against the config file while the desktop read is in flight: the
     *  owner editing `auto_refresh` (or anything else) mid-refresh. */
    beforeResponse?: (configPath: string) => void;
  } = {},
): Harness {
  const configPath = path.join(directory, 'config.yaml');
  fs.writeFileSync(configPath, seedConfig(options.autoRefresh));
  const urls: string[] = [];
  const values = () =>
    typeof options.rows === 'function' ? options.rows() : (options.rows ?? desktopRows());
  const fetchImpl =
    options.fetchBehaves ??
    (async (url: string) => {
      urls.push(url);
      options.beforeResponse?.(configPath);
      return starterResponse(values());
    });
  const controller = new AbortController();
  const service = createDesktopRefreshService(
    {
      getConfig: () => YAML.parse(fs.readFileSync(configPath, 'utf8')) as ForgeConfig,
      getConfigPath: () => configPath,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      ui: {
        info: (message) => ui.info.push(message),
        warning: (message) => ui.warnings.push(message),
        error: (message) => ui.errors.push(message),
        confirm: (message) =>
          new Promise<boolean>((resolve) => {
            ui.confirmations.push(message);
            if (ui.hold) ui.hold(resolve);
            else resolve(ui.answer);
          }),
      },
    },
    controller.signal,
  );
  return {
    service,
    urls,
    configPath,
    read: () => fs.readFileSync(configPath, 'utf8'),
    controller,
  };
}

/** The snapshot a `Forge: Check connection` would hand over after a good read. */
function snapshotOf(rows: DesktopModelRow[] = desktopRows()): StarterSnapshot {
  return { answeredStarter: STARTER, rows, sharedPort: 8798 };
}

function namesIn(text: string): string[] {
  return (YAML.parse(text) as { models: Array<{ name: string }> }).models.map(
    (model) => model.name,
  );
}

describe('DesktopRefreshService', () => {
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-refresh-service-'));
    ui.info.length = 0;
    ui.warnings.length = 0;
    ui.errors.length = 0;
    ui.confirmations.length = 0;
    ui.answer = true;
    ui.hold = null;
  });

  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('costs nothing at start-up when auto_refresh is off: no fetch, no write, no message', async () => {
    const h = harness();
    const before = h.read();
    const outcome = await h.service.refresh({ trigger: 'startup' });
    expect(outcome.kind).toBe('skipped');
    expect(outcome.fetched).toBe(false);
    expect(h.urls).toEqual([]);
    expect(h.read()).toBe(before);
    expect(ui.info).toEqual([]);
    expect(ui.warnings).toEqual([]);
    expect(ui.errors).toEqual([]);
  });

  it('refreshes once at start-up when auto_refresh is on, writes without asking, and says what changed', async () => {
    const h = harness({ autoRefresh: true });
    const outcome = await h.service.refresh({ trigger: 'startup' });
    expect(outcome.kind).toBe('written');
    expect(h.urls).toEqual([`${STARTER}/models`]);
    expect(ui.confirmations).toEqual([]);
    expect(ui.info.join(' ')).toMatch(/Refreshed desktop models\.[\s\S]*Updated: strata-iq3s/);
    expect(namesIn(h.read())).toContain('maya-m2');
    expect(YAML.parse(h.read()).models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'strata-iq3s', num_ctx: 262144 }),
      ]),
    );
  });

  it('keeps the owner sampling block through an automatic write', async () => {
    const h = harness({ autoRefresh: true });
    await h.service.refresh({ trigger: 'startup' });
    const strata = (YAML.parse(h.read()) as { models: Array<Record<string, unknown>> }).models.find(
      (model) => model.name === 'strata-iq3s',
    );
    expect(strata!.sampling).toEqual({ temperature: 0.3 });
    expect(h.read()).toContain('sampling: { temperature: 0.3 }');
  });

  it('reuses the Check connection snapshot instead of dialing the desktop again', async () => {
    const h = harness({ autoRefresh: true });
    const outcome = await h.service.refresh({ trigger: 'check', snapshot: snapshotOf() });
    expect(outcome.kind).toBe('written');
    expect(h.urls).toEqual([]);
    expect(namesIn(h.read())).toContain('maya-m2');
  });

  it('coalesces overlapping triggers into one desktop read', async () => {
    const h = harness({ autoRefresh: true });
    const [first, second] = await Promise.all([
      h.service.refresh({ trigger: 'startup' }),
      h.service.refresh({ trigger: 'check' }),
    ]);
    expect(h.urls).toHaveLength(1);
    expect(first.kind).toBe(second.kind);
  });

  it('asks the owner once, and writes nothing when they say no', async () => {
    const h = harness();
    ui.answer = false;
    const before = h.read();
    const outcome = await h.service.refresh({ trigger: 'manual' });
    expect(outcome.kind).toBe('skipped');
    expect(ui.confirmations).toHaveLength(1);
    expect(ui.confirmations[0]).toMatch(/Added: maya-m2\. Write config\.yaml\?/);
    expect(h.read()).toBe(before);
  });

  it('writes after the owner accepts, and shows the list they approved', async () => {
    const h = harness();
    const outcome = await h.service.refresh({ trigger: 'manual' });
    expect(outcome.kind).toBe('written');
    expect(ui.confirmations).toHaveLength(1);
    expect(ui.info.join(' ')).toContain('Refreshed desktop models.');
    expect(namesIn(h.read())).toContain('maya-m2');
  });

  it('a background trigger cannot write while the owner is still deciding', async () => {
    const h = harness({ autoRefresh: true });
    let resolveConfirm: (value: boolean) => void = () => {};
    ui.hold = (resolve) => {
      resolveConfirm = resolve;
    };
    const manual = h.service.refresh({ trigger: 'manual' });
    // Let the manual run reach its confirmation before the automatic trigger.
    await vi.waitFor(() => expect(ui.confirmations).toHaveLength(1));
    const before = h.read();
    const automatic = await h.service.refresh({ trigger: 'check', snapshot: snapshotOf() });
    expect(automatic.kind).toBe('skipped');
    expect(h.read()).toBe(before);
    resolveConfirm(true);
    expect((await manual).kind).toBe('written');
    expect(namesIn(h.read())).toContain('maya-m2');
  });

  it('a window that closed mid-read writes nothing and says nothing', async () => {
    const h = harness({
      autoRefresh: true,
      // The window closes while the desktop read is in flight.
      fetchBehaves: async (_url: string) => {
        h.controller.abort();
        return starterResponse(desktopRows());
      },
    });
    const before = h.read();
    const outcome = await h.service.refresh({ trigger: 'startup' });
    expect(outcome.kind).toBe('skipped');
    expect(h.read()).toBe(before);
    expect(ui.info).toEqual([]);
    expect(ui.errors).toEqual([]);
  });

  it('a desktop nobody can reach is logged, not shown, and changes no file', async () => {
    const h = harness({
      autoRefresh: true,
      fetchBehaves: async () => {
        throw new TypeError('fetch failed');
      },
    });
    const before = h.read();
    const outcome = await h.service.refresh({ trigger: 'startup' });
    expect(outcome.kind).toBe('unreachable');
    expect(h.read()).toBe(before);
    expect(ui.info).toEqual([]);
    expect(ui.errors).toEqual([]);
  });

  /** The hazard the review named, in the desktop's own words: it DID report `hy3`,
   *  but in a shape that does not say whether it serves it. Skipping that row read
   *  as "the model is gone", and the refresh deleted `hy3-renamed` — a live entry,
   *  on the strength of one unreadable line. */
  const unreadableAnswer = [
    { name: 'strata-iq3s', remote: true, context: 262144, capabilities: ['tool-call'] },
    { name: 'hy3', context: 131072, capabilities: ['tool-call'], model: 'hy3-iq4' },
  ];

  it('refuses a click outright when one row cannot be read, and changes no bytes', async () => {
    const h = harness({ rows: unreadableAnswer });
    const before = h.read();
    const outcome = await h.service.refresh({ trigger: 'manual' });
    expect(outcome.kind).toBe('refused');
    expect(h.read()).toBe(before);
    expect(h.read()).toContain('hy3-renamed');
    // Refused BEFORE any confirmation: the owner is never asked to approve a
    // change list built from a model list they could not trust.
    expect(ui.confirmations).toEqual([]);
    expect(ui.warnings.join(' ')).toMatch(/could not read[\s\S]*"remote" flag/);
    expect(ui.errors).toEqual([]);
  });

  /** The boundary the converter's unit tests cannot reach: `listStarterModels`
   *  drops non-object rows from `models` before the refresh sees them, so the
   *  strict judge has to be handed `rawModels`. Here the desktop answers with the
   *  model that is already in step and a row it could not serialise at all. If
   *  that junk is invisible, the only thing the answer can mean is "remove
   *  `hy3-renamed`" — and a live entry dies on an answer nobody read. */
  const answerWithJunk = (junk: unknown): unknown[] => [
    { name: 'strata-iq3s', remote: true, context: 32768, capabilities: [] },
    junk,
  ];

  it('refuses a click when the answer carries a null row, through the real transport', async () => {
    const h = harness({ rows: answerWithJunk(null) });
    const before = h.read();
    const outcome = await h.service.refresh({ trigger: 'manual' });
    expect(outcome.kind).toBe('refused');
    expect(h.read()).toBe(before);
    expect(h.read()).toContain('hy3-renamed');
    // Named, because "refused" alone does not prove the live entry survived: the
    // sentence the owner sees must be the refusal, not a removal.
    expect(outcome.message).toMatch(/Nothing was written/);
    expect(outcome.message).not.toMatch(/Removed: hy3-renamed/);
    expect(ui.confirmations).toEqual([]);
    expect(ui.warnings.join(' ')).toMatch(/row 2 is not a model entry/);
  });

  it('refuses a primitive row the same way, and judges the answer in the order it arrived', async () => {
    const h = harness({ rows: answerWithJunk('hy3') });
    const before = h.read();
    const outcome = await h.service.refresh({ trigger: 'manual' });
    expect(outcome.kind).toBe('refused');
    expect(h.read()).toBe(before);
    expect(ui.warnings.join(' ')).toMatch(/row 2 is not a model entry/);
  });

  /** The counterpart, so the two refusals above cannot be faked by a refresh that
   *  simply gives up on a half-read answer: an answer that really does omit a model
   *  this laptop dials still removes that entry. */
  it('still removes an entry whose model the desktop genuinely stopped listing', async () => {
    const h = harness({
      rows: [{ name: 'strata-iq3s', remote: true, context: 32768, capabilities: [] }],
    });
    const outcome = await h.service.refresh({ trigger: 'manual' });
    expect(outcome.kind).toBe('written');
    expect(outcome.message).toMatch(/Removed: hy3-renamed/);
    expect(h.read()).not.toContain('hy3-renamed');
  });

  it('a start-up refresh refuses an unreadable answer silently: log only, zero writes', async () => {
    const h = harness({ autoRefresh: true, rows: [{ context: 8192, remote: true }] });
    const before = h.read();
    const outcome = await h.service.refresh({ trigger: 'startup' });
    expect(outcome.kind).toBe('refused');
    expect(outcome.fetched).toBe(true);
    expect(h.read()).toBe(before);
    expect(ui.info).toEqual([]);
    expect(ui.warnings).toEqual([]);
    expect(ui.errors).toEqual([]);
    expect(ui.confirmations).toEqual([]);
  });

  /** "Off means off" holds to the last moment: the switch is read live again
   *  immediately before an automatic write, so turning it off while the desktop is
   *  being dialled still costs the owner nothing at all. */
  it('writes nothing when auto_refresh is switched off while the desktop is being read', async () => {
    const h = harness({
      autoRefresh: true,
      beforeResponse: (configPath) => {
        // The owner turns the switch off in the settings editor mid-read.
        fs.writeFileSync(
          configPath,
          fs.readFileSync(configPath, 'utf8').replace('auto_refresh: true', 'auto_refresh: false'),
        );
      },
    });
    const outcome = await h.service.refresh({ trigger: 'startup' });
    expect(outcome.kind).toBe('skipped');
    expect(outcome.fetched).toBe(true);
    // The file is exactly what the owner's own edit left behind: the switch off,
    // and none of the refresh's changes anywhere in it.
    expect(h.read()).toContain('auto_refresh: false');
    expect(h.read()).not.toContain('maya-m2');
    expect(h.read()).toContain('num_ctx: 32768');
    expect(ui.info).toEqual([]);
    expect(ui.errors).toEqual([]);
    expect(ui.confirmations).toEqual([]);
  });

  it('shows nothing automatically when the laptop is already in step', async () => {
    const h = harness({ autoRefresh: true, rows: inStepRows() });
    const before = h.read();
    const outcome = await h.service.refresh({ trigger: 'startup' });
    expect(outcome.kind).toBe('quiet');
    expect(ui.info).toEqual([]);
    expect(h.read()).toBe(before);
  });

  it('answers a click even when there was nothing to change', async () => {
    const h = harness({ rows: inStepRows() });
    const outcome = await h.service.refresh({ trigger: 'manual' });
    expect(outcome.kind).toBe('quiet');
    expect(ui.info.join(' ')).toMatch(/Nothing to change/);
  });

  it('registers the command the owner clicks, beside the other desktop commands', () => {
    const h = harness();
    const context = { subscriptions: [] as Array<{ dispose(): void }> };
    registerDesktopRefreshCommands(context as never, h.service);
    expect(Object.keys(ui.handlers)).toEqual([DESKTOP_REFRESH_COMMAND]);
    expect(typeof ui.handlers[DESKTOP_REFRESH_COMMAND]).toBe('function');
  });
});
