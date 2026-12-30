// @vitest-environment jsdom
/**
 * The vendored Strata Monitor page, rendered. What the page *shows* is the part no unit
 * test can reach: which cards appear, which hide because nothing fed them, the context
 * gauge, the request table, the Forge header, and what the Clear button asks the host for.
 *
 * The page is run as it ships — the vendored `monitor.js` verbatim against the panel's own
 * markup — and fed the two documents the host can send: Strata's, and the one
 * `llamaMetricsShape.ts` builds for a llama.cpp engine.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildLlamaMetrics } from '../../src/monitor/llamaMetricsShape';
import { createMetricsHistory } from '../../src/monitor/metricsHistory';
import { createRequestRing } from '../../src/monitor/monitorRequestRing';
import type { MetricsDocument } from '../../src/monitor/monitorTypes';
import type { GpuInfo } from '../../src/system/systemProbes';
import { loadMonitorPage } from '../support/monitorPage';

/** Run the vendored page against the panel markup, with the host bridge it expects. */
const loadPage = loadMonitorPage;

const text = (id: string): string => document.getElementById(id)?.textContent ?? '';
const card = (key: string): HTMLElement =>
  document.querySelector(`[data-card-key="${key}"]`) as HTMLElement;
const oneDecimal = (value: number): string =>
  value.toLocaleString(undefined, { maximumFractionDigits: 1, minimumFractionDigits: 1 });

const GPU: GpuInfo[] = [
  {
    index: 0,
    name: 'NVIDIA GeForce RTX 5060 Ti',
    memoryUsedMb: 14633,
    memoryTotalMb: 16311,
    utilizationPercent: 37,
    temperatureC: 49,
    powerDrawW: 65,
    powerLimitW: 153,
    pcieGenCurrent: 3,
    pcieGenMax: 3,
    pcieWidthCurrent: 8,
  },
];

/** A Strata reading, the way the server answers it. */
const STRATA_DOCUMENT: MetricsDocument = {
  engine: { model: 'strata-demo', max_context: 262144, spec: 7, expert_slots: 128 },
  live: {
    state: 'generating',
    queued: 0,
    prompt_tokens: 100000,
    generated: 500,
    max_tokens: 4096,
    tok_s: 42.5,
    prefill_tok_s_mean: 610,
  },
  requests: [
    {
      time: 1795519920,
      finish: 'stop',
      prompt_tokens: 1000,
      reused: 800,
      output_tokens: 200,
      prompt_ms: 400,
      decode_tok_s: 42.5,
      duration_s: 5,
      hit_rate: 0.8,
      drafts_offered: 40,
      drafts_accepted: 30,
    },
  ],
  requests_kept: 1,
  conversation_cache: { enabled: true, budget_mib: 2048, slots: 2, parked: 1 },
  totals: {
    since: 1795519000,
    requests: 1,
    prompt_tokens: 1000,
    reused: 800,
    output_tokens: 200,
    prompt_ms: 400,
    decode_ms: 4700,
    drafts_offered: 40,
    drafts_accepted: 30,
  },
  hardware: {
    gpu_util: 37,
    gpu_mem_used: 14633 * 1048576,
    gpu_mem_total: 16311 * 1048576,
    gpu_temp: 49,
    gpu_power: 65,
    gpu_power_limit: 153,
    gpu_pcie_gen_max: 3,
    gpu_pcie_width: 8,
    cpu: 12,
    cpu_temp: 61,
    ram_used: 20 * 1073741824,
    ram_total: 32 * 1073741824,
    disk_read_mb: 12.5,
    gpus: [{ index: 0, util: 37, mem_used: 14633 * 1048576, mem_total: 16311 * 1048576 }],
  },
  hardware_static: { os: 'windows', gpu_name: 'RTX 5060 Ti', gpu_count: 1, threads: 16 },
  history: { gpu_util: [10, 20, 37], tok_s: [40, 41, 42] },
  forge: { today: { turns: 4, tool_calls: 10, tool_failures: 1 } },
  ups: { 'ups.status': 'OL', 'input.voltage': '230' },
};

/** The same page fed by Forge's own readings for a llama.cpp engine. */
function llamaDocument(): MetricsDocument {
  const history = createMetricsHistory();
  history.push({ gpu_util: 20, gpu_mem_used: 1000, gpus: [{ index: 0, util: 20 }] });
  history.push({ gpu_util: 37, gpu_mem_used: 1200, gpus: [{ index: 0, util: 37 }] });
  const requests = createRequestRing();
  requests.record({
    body: '{}',
    url: '/v1/chat/completions',
    model: 'llama-demo',
    sentAtMs: 1_795_519_920_000,
    stats: {
      outcome: 'ok',
      finishReason: 'stop',
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 200,
        prompt_tokens_details: { cached_tokens: 800 },
      },
      timings: {
        prompt_n: 200,
        prompt_ms: 400,
        cache_n: 800,
        predicted_n: 200,
        predicted_ms: 4000,
      },
      client: { total_ms: 4500, chunks: 200, first_token_ms: 480 },
    },
  });
  return buildLlamaMetrics({
    model: 'llama-demo',
    slots: {
      active: 1,
      total: 2,
      slots: [{ id: 0, state: 'processing', used: 4096, size: 32768, decoded: null }],
    },
    prometheus: {
      'llamacpp:prompt_tokens_seconds': 610,
      'llamacpp:predicted_tokens_seconds': 42,
      'llamacpp:requests_deferred': 0,
    },
    decodeTokS: 42,
    gpu: { gpus: GPU },
    cpu: { tempC: 61, powerW: 88, clockMhz: 4998 },
    cpuPercent: 12,
    ups: { values: { 'ups.status': 'OL', 'input.voltage': '230' } },
    forge: { today: { turns: 4 } },
    history,
    requests,
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (Element.prototype as unknown as { setPointerCapture?: unknown }).setPointerCapture;
  delete (document as unknown as { elementFromPoint?: unknown }).elementFromPoint;
  document.documentElement.innerHTML = '';
});

/** The same reading from a server that names the chats ("lanes") behind the requests. */
const TWO_LANES: MetricsDocument = {
  ...STRATA_DOCUMENT,
  requests: [
    { ...(STRATA_DOCUMENT.requests?.[0] as Record<string, unknown>), lane: 'Forge Monitor' },
    {
      ...(STRATA_DOCUMENT.requests?.[0] as Record<string, unknown>),
      time: 1795519918,
      lane: 'w3-err-errorMessage-lane',
      drafts_offered: 20,
      drafts_accepted: 5,
    },
  ],
  totals: {
    ...STRATA_DOCUMENT.totals,
    requests: 2,
    drafts_offered: 60,
    drafts_accepted: 35,
  },
  lanes: [
    {
      lane: 'Forge Monitor',
      requests: 1,
      output_tokens: 200,
      drafts_offered: 40,
      drafts_accepted: 30,
      decode_ms: 4700,
      decode_tok_s: 42.5,
      last: 1795519920,
      state: 'generating',
      tok_s: 42.5,
      generated: 12,
    },
    {
      lane: 'w3-err-errorMessage-lane',
      requests: 2,
      output_tokens: 300,
      drafts_offered: 20,
      drafts_accepted: 5,
      decode_ms: 6000,
      decode_tok_s: 50,
      last: 1795519918,
      state: 'generating',
      tok_s: 31.5,
      generated: 8,
    },
  ],
};

/** The page's clock for the chat ("lane") tests, so "ten minutes ago" is a fixed number. */
const NOW_MS = 1_795_519_920_000;

/** `lanes` is not a declared field on MetricsDocument, so each entry needs a cast. */
const laneEntries = (): Record<string, unknown>[] => TWO_LANES.lanes as Record<string, unknown>[];

/** One chat current: the other has no entry in `lanes`, so only this one is. */
const ONE_LANE: MetricsDocument = {
  ...TWO_LANES,
  requests: [TWO_LANES.requests?.[1] as Record<string, unknown>],
  lanes: [laneEntries()[1]],
};

/** Fix the page's clock, so the ten-minute line is a number rather than a wait. */
function fixClock(nowMs = NOW_MS): void {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(nowMs);
}

/** The chat letters shown as tags in the request table, in row order. */
const laneTags = (): string[] =>
  [...document.querySelectorAll('#req-body .lane-tag')].map((tag) => tag.textContent ?? '');

/** The Drafts cell — the eighth column — of the nth rendered request row. */
const draftsCell = (row: number): string | undefined =>
  document.querySelectorAll('#req-body tr')[row]?.querySelector('td:nth-child(8)')?.textContent;

const laneLine = (): HTMLElement | undefined =>
  document.getElementById('lane-line') as HTMLElement | undefined;

/** Each chat's own entry in the line above the table, in letter order. */
const laneLineEntries = (): HTMLElement[] =>
  [...document.querySelectorAll('#lane-line .lane-entry')] as HTMLElement[];

describe('the vendored Monitor page', () => {
  it('asks the host for the first reading, and carries the Forge header', () => {
    const { sent } = loadPage();
    expect(sent).toEqual([{ type: 'ready' }]);
    expect(document.querySelector('.st-header__brand')?.textContent).toBe('Forge');
    expect(document.querySelector('.forge-header__mark')).not.toBeNull();
    expect(document.querySelector('.monitor-credit')?.textContent).toBe(
      'Monitor page from Strata (github.com/Niko1221/Strata), MIT License.',
    );
  });

  it('shows the cards, gauge, table and cache panel a Strata engine reports', () => {
    const page = loadPage();
    page.run(STRATA_DOCUMENT);
    expect(text('state-label')).toBe('Generating');
    // Locale-independent: this machine formats 14.3 as "14,3", so check the shape.
    expect(text('mv-vram')).toMatch(/^14/);
    expect(text('ctx-pct')).toBe('38%');
    // The fixture is a dense model (no `experts`): the Experts card reads a dash, not 128 cached.
    expect(text('slots-text')).toBe('–');
    expect(document.querySelectorAll('#req-body tr')).toHaveLength(1);
    expect(text('req-totals')).toContain('1 request ·');
    expect(document.getElementById('cc-card')?.hidden).toBe(false);
    expect(card('speculation')?.hidden).toBe(false);
    expect(card('ups')?.hidden).toBe(false);
    expect(card('disk')?.hidden).toBe(false);
    expect(text('mv-disk')).toMatch(/^1[23]/);
    expect(text('sv-speculation')).toBe(`${oneDecimal(75)}%`);
    expect(text('ss-speculation')).toBe(`since start ${oneDecimal(75)}%`);
    expect(
      document.querySelector('#req-body td[title="30 accepted / 40 offered"]')?.textContent,
    ).toBe(`${oneDecimal(75)}%`);
  });

  it('shows the decode run average from Strata totals, which carry no decode_output_tokens', () => {
    // A Strata engine's totals name no decode output; every request there has engine decode time.
    const page = loadPage();
    page.run({ ...STRATA_DOCUMENT, live: { ...STRATA_DOCUMENT.live, state: 'idle' } });
    // 200 tokens over 4.7 s.
    const average = oneDecimal(200 / 4.7);
    expect(text('req-totals')).toContain(`200 written at ${average} tok/s`);
    expect(text('mv-speed')).toBe(`${average}t/s`);
    expect(text('ms-speed')).toBe('Decode · run average');
  });

  it('labels batch drafts per run and shows the last run rate', () => {
    const page = loadPage();
    const parallelDocument: MetricsDocument = {
      ...STRATA_DOCUMENT,
      requests: [
        {
          ...(STRATA_DOCUMENT.requests?.[0] as Record<string, unknown>),
          batch_slot: true,
          drafts_offered: null,
          drafts_accepted: null,
        },
      ],
      totals: {
        ...STRATA_DOCUMENT.totals,
        requests: 2,
        drafts_offered: 1402,
        drafts_accepted: 893,
      },
      batch_drafts: {
        last: { accepted: 773, offered: 1202, at: 1795519930 },
        runs: 2,
        accepted: 893,
        offered: 1402,
      },
    };
    page.run(parallelDocument);
    expect(text('sv-speculation')).toBe(`${oneDecimal((773 / 1202) * 100)}%`);
    expect(text('ss-speculation')).toBe(
      `parallel run · since start ${oneDecimal((893 / 1402) * 100)}%`,
    );
    expect(
      document.querySelector(
        '#req-body td[title="Drafts in parallel runs are counted per run, not per request: see the Speculation card."]',
      )?.textContent,
    ).toBe('parallel');
  });

  it('keeps an unreported solo request draft cell as a dash', () => {
    const page = loadPage();
    page.run({
      ...STRATA_DOCUMENT,
      requests: [
        {
          ...(STRATA_DOCUMENT.requests?.[0] as Record<string, unknown>),
          batch_slot: false,
          drafts_offered: null,
          drafts_accepted: null,
        },
      ],
    });
    expect(
      document.querySelector('#req-body td[title="No draft tokens offered"]')?.textContent,
    ).toBe('–');
  });

  it('gives each current chat a letter, in the order the page first sees it', () => {
    fixClock();
    const page = loadPage();
    // The page sees one chat first, so that chat is A.
    page.run(ONE_LANE);
    expect(laneTags()).toEqual(['A']);
    expect(draftsCell(0)).toBe(`A ${oneDecimal(25)}%`);
    // The second chat arrives later and takes the next letter; the first keeps its own.
    page.run(TWO_LANES);
    expect(laneTags()).toEqual(['B', 'A']);
    expect(draftsCell(0)).toBe(`B ${oneDecimal(75)}%`);
    expect(draftsCell(1)).toBe(`A ${oneDecimal(25)}%`);
    // The tag is a small coloured element, chosen by letter.
    const tag = document.querySelector('#req-body .lane-tag');
    expect(tag?.className).toBe('lane-tag lane-tag--1');
    // The table itself is back to the ten columns it had before any of this.
    const header = [...document.querySelectorAll('#req-wrap thead th')];
    expect(header).toHaveLength(10);
    expect(header.map((cell) => cell.textContent)).not.toContain('Chat');
    expect(document.querySelectorAll('#req-body tr')[0]?.querySelectorAll('td')).toHaveLength(10);
  });

  it('marks a request that carries no chat with a neutral dot, not a blank', () => {
    fixClock();
    const page = loadPage();
    // A request made with no chat behind it reaches the engine with no lane name.
    const untagged = { ...(STRATA_DOCUMENT.requests?.[0] as Record<string, unknown>), lane: null };
    // Python sends null for no chat; an empty string is the same "no chat" and gets the same marker.
    const emptyLane = { ...(STRATA_DOCUMENT.requests?.[0] as Record<string, unknown>), lane: '' };
    page.run({
      ...ONE_LANE,
      requests: [untagged, emptyLane, TWO_LANES.requests?.[1] as Record<string, unknown>],
    });
    // The chat row keeps its letter; both untagged rows get the neutral marker and say why.
    expect(laneTags()).toEqual(['·', '·', 'A']);
    const neutrals = [...document.querySelectorAll('#req-body .lane-tag')].slice(0, 2);
    expect(neutrals.map((n) => n.getAttribute('title'))).toEqual([
      'Not from a chat: no chat label was sent',
      'Not from a chat: no chat label was sent',
    ]);
  });

  it('says "not reported" for a parallel-batch request with no hit rate, not a dash', () => {
    fixClock();
    const page = loadPage();
    // Batch slots get no per-request expert count from the engine; a solo request keeps the dash.
    const batchNull = {
      ...(STRATA_DOCUMENT.requests?.[0] as Record<string, unknown>),
      hit_rate: null,
      batch_slot: true,
    };
    const soloNull = {
      ...(STRATA_DOCUMENT.requests?.[0] as Record<string, unknown>),
      hit_rate: null,
      batch_slot: false,
    };
    page.run({ ...ONE_LANE, requests: [batchNull, soloNull] });
    const hitCells = [...document.querySelectorAll('#req-body tr')].map((row) =>
      row.querySelector('td:nth-child(9)'),
    );
    expect(hitCells[0]?.textContent).toBe('not reported');
    expect(hitCells[0]?.getAttribute('title')).toBe(
      'Strata sent no expert-cache count for this parallel-batch request',
    );
    expect(hitCells[1]?.textContent).toBe('–');
    expect(hitCells[1]?.hasAttribute('title')).toBe(false);
  });

  it("notes that a parallel-batch hit rate may include other requests' lookups", () => {
    fixClock();
    const page = loadPage();
    const batchNumber = {
      ...(STRATA_DOCUMENT.requests?.[0] as Record<string, unknown>),
      hit_rate: 0.9,
      batch_slot: true,
    };
    page.run({ ...ONE_LANE, requests: [batchNumber] });
    const hitCell = document.querySelector('#req-body tr td:nth-child(9)');
    expect(hitCell?.textContent).toBe('90.0%');
    expect(hitCell?.getAttribute('title')).toContain('may include another request');
  });

  // A Lean /metrics request row: exactly the keys Strata's metrics_store writes. `batch_slot` is
  // always a boolean now; `expert_attributed` is added only when Strata credited the row's own counts.
  const LEAN_ROW = {
    id: 1,
    time: 1795519920,
    lane: '',
    prompt_tokens: 1000,
    reused: 800,
    output_tokens: 200,
    prompt_ms: 400,
    decode_ms: 4800,
    duration_s: 5,
    decode_tok_s: 41.7,
    drafts_offered: 40,
    drafts_accepted: 30,
    hit_rate: 0.8,
    pcie_share: null,
    finish: 'stop',
    cancelled: false,
  };

  function hitCellsFor(rows: Record<string, unknown>[]): (Element | null)[] {
    fixClock();
    loadPage().run({ ...ONE_LANE, requests: rows });
    return [...document.querySelectorAll('#req-body tr')].map((row) =>
      row.querySelector('td:nth-child(9)'),
    );
  }

  it('drops the caveat only for a batch row Strata marked as attributed', () => {
    const hitCells = hitCellsFor([
      { ...LEAN_ROW, hit_rate: 0.9, batch_slot: true, expert_attributed: true },
      // The old Python server: batch_slot set, no flag.
      { ...LEAN_ROW, hit_rate: 0.9, batch_slot: true },
    ]);
    expect(hitCells[0]?.textContent).toBe('90.0%');
    expect(hitCells[0]?.hasAttribute('title')).toBe(false);
    expect(hitCells[1]?.textContent).toBe('90.0%');
    expect(hitCells[1]?.getAttribute('title')).toContain('may include another request');
  });

  it('shows a batch row with no hit rate like a solo row only when it is marked attributed', () => {
    const hitCells = hitCellsFor([
      { ...LEAN_ROW, hit_rate: null, batch_slot: true, expert_attributed: true },
      // The old Python server: batch_slot set, no flag.
      { ...LEAN_ROW, hit_rate: null, batch_slot: true },
      { ...LEAN_ROW, hit_rate: null, batch_slot: false },
    ]);
    expect(hitCells[0]?.textContent).toBe('–');
    expect(hitCells[0]?.hasAttribute('title')).toBe(false);
    expect(hitCells[1]?.textContent).toBe('not reported');
    expect(hitCells[1]?.getAttribute('title')).toBe(
      'Strata sent no expert-cache count for this parallel-batch request',
    );
    expect(hitCells[2]?.textContent).toBe('–');
    expect(hitCells[2]?.hasAttribute('title')).toBe(false);
  });

  it('renders a row with the attribution flag and no batch_slot as a plain solo row', () => {
    const hitCells = hitCellsFor([
      { ...LEAN_ROW, hit_rate: null, expert_attributed: true },
      { ...LEAN_ROW, hit_rate: 0.9, batch_slot: false, expert_attributed: true },
    ]);
    expect(hitCells[0]?.textContent).toBe('–');
    expect(hitCells[0]?.hasAttribute('title')).toBe(false);
    expect(hitCells[1]?.textContent).toBe('90.0%');
    expect(hitCells[1]?.hasAttribute('title')).toBe(false);
  });

  it('never shows a chat title, only its letter', () => {
    fixClock();
    const page = loadPage();
    page.run(TWO_LANES);
    expect(laneTags()).toEqual(['A', 'B']);
    for (const name of ['Forge Monitor', 'w3-err-errorMessage-lane']) {
      expect(document.body.textContent).not.toContain(name);
      for (const el of [...document.querySelectorAll('[title]')]) {
        expect(el.getAttribute('title'), `title of ${el.className}`).not.toContain(name);
      }
    }
  });

  it('lists the chats in one line above the table, and keeps it with only one chat', () => {
    fixClock();
    const page = loadPage();
    page.run(TWO_LANES);
    const line = laneLine();
    expect(line?.hidden).toBe(false);
    // Letter order, one entry per chat, each carrying its own speed since two are.
    expect(laneLineEntries().map((entry) => entry.textContent)).toEqual([
      `A ${oneDecimal(75)}% · ${oneDecimal(42.5)} t/s · avg ${oneDecimal(42.5)} t/s`,
      `B ${oneDecimal(25)}% · ${oneDecimal(31.5)} t/s · avg ${oneDecimal(50)} t/s`,
    ]);
    // Each entry's letter is the same coloured tag the page gives that chat in its
    // rows: A and B carry the same colour class in the line as in the table.
    expect(laneLineEntries().map((entry) => entry.querySelector('.lane-tag')?.className)).toEqual([
      'lane-tag lane-tag--0',
      'lane-tag lane-tag--1',
    ]);
    expect(
      [...document.querySelectorAll('#req-body .lane-tag')].map((tag) => tag.className),
    ).toEqual(['lane-tag lane-tag--0', 'lane-tag lane-tag--1']);
    // One chat current: the line stays, with that chat's letter, drafts and average (F2: one
    // chat's average is shown too). The chat that stayed current keeps its own letter — nothing
    // is renumbered under the owner's eyes — and the letter the other chat freed waits for the
    // next chat the page has never seen.
    page.run(ONE_LANE);
    expect(laneLine()?.hidden).toBe(false);
    expect(laneLineEntries().map((entry) => entry.textContent)).toEqual([
      `B ${oneDecimal(25)}% · avg ${oneDecimal(50)} t/s`,
    ]);
    expect(laneTags()).toEqual(['B']);
    // No chat current at all: the line goes away.
    page.run({ ...ONE_LANE, lanes: [] });
    expect(laneLine()?.hidden).toBe(true);
    expect(laneLine()?.textContent).toBe('');
  });

  it('frees the letter of a chat idle past ten minutes, and hands it to the next one', () => {
    fixClock();
    const page = loadPage();
    page.run(TWO_LANES);
    expect(laneTags()).toEqual(['A', 'B']);
    // Eleven minutes on: Forge Monitor is past the ten-minute line, so it loses A,
    // w3-err keeps B, and the chat the page sees for the first time takes the freed A.
    vi.setSystemTime(NOW_MS + 11 * 60_000);
    page.run({
      ...TWO_LANES,
      lanes: [
        {
          ...laneEntries()[0],
          state: 'idle',
          tok_s: null,
          last: NOW_MS / 1000 - 11 * 60,
        },
        {
          ...laneEntries()[1],
          last: NOW_MS / 1000 + 11 * 60,
        },
        {
          lane: 'lane-echo',
          requests: 1,
          output_tokens: 50,
          drafts_offered: 20,
          drafts_accepted: 19,
          decode_ms: 1000,
          decode_tok_s: 50,
          last: NOW_MS / 1000 + 11 * 60,
          state: 'generating',
          tok_s: 50,
        },
      ],
    });
    // The idle chat's row keeps the figure alone; the current ones keep their tags.
    expect(laneTags()).toEqual(['B']);
    expect(draftsCell(0)).toBe(`${oneDecimal(75)}%`);
    expect(draftsCell(1)).toBe(`B ${oneDecimal(25)}%`);
    // The line above the table lists the two current chats in letter order.
    expect(laneLineEntries().map((entry) => entry.textContent)).toEqual([
      `A ${oneDecimal((19 / 20) * 100)}% · ${oneDecimal(50)} t/s · avg ${oneDecimal(50)} t/s`,
      `B ${oneDecimal(25)}% · ${oneDecimal(31.5)} t/s · avg ${oneDecimal(50)} t/s`,
    ]);
  });

  it('shows each chat average decode speed while both are generating, with a tooltip', () => {
    fixClock();
    const page = loadPage();
    page.run(TWO_LANES);
    const [a, b] = laneLineEntries();
    expect(a?.textContent).toContain(`· avg ${oneDecimal(42.5)} t/s`);
    expect(b?.textContent).toContain(`· avg ${oneDecimal(50)} t/s`);
    // The tooltip: request count, tokens written and the average, all numbers from fmt.
    expect(a?.title).toBe(
      `1 request · 200 tokens written · average decode ${oneDecimal(42.5)} tok/s`,
    );
    expect(b?.title).toBe(
      `2 requests · 300 tokens written · average decode ${oneDecimal(50)} tok/s`,
    );
  });

  it('still shows each chat average decode speed when neither chat is generating', () => {
    fixClock();
    const page = loadPage();
    // Both chats are current (last seen within the ten minutes) but idle, so no live speed.
    page.run({
      ...TWO_LANES,
      lanes: laneEntries().map((lane) => ({
        ...lane,
        state: 'idle',
        tok_s: null,
        last: NOW_MS / 1000 - 60,
      })),
    });
    expect(laneLineEntries().map((entry) => entry.textContent)).toEqual([
      `A ${oneDecimal(75)}% · avg ${oneDecimal(42.5)} t/s`,
      `B ${oneDecimal(25)}% · avg ${oneDecimal(50)} t/s`,
    ]);
  });

  it('omits the average part when decode_tok_s is zero or missing', () => {
    fixClock();
    const page = loadPage();
    page.run({
      ...TWO_LANES,
      lanes: [
        { ...laneEntries()[0], decode_tok_s: 0, state: 'idle', tok_s: null },
        { ...laneEntries()[1], decode_tok_s: undefined, state: 'idle', tok_s: null },
      ],
    });
    const [a, b] = laneLineEntries();
    expect(a?.textContent).toBe(`A ${oneDecimal(75)}%`);
    expect(b?.textContent).toBe(`B ${oneDecimal(25)}%`);
    // A zero average is a real figure, so the tooltip says 0.0; a missing one is the dash.
    expect(a?.title).toBe(`1 request · 200 tokens written · average decode ${oneDecimal(0)} tok/s`);
    expect(b?.title).toBe(`2 requests · 300 tokens written · average decode – tok/s`);
  });

  it('shows the average on the no-drafts line too, as "— · avg"', () => {
    fixClock();
    const page = loadPage();
    page.run({
      ...TWO_LANES,
      lanes: laneEntries().map((lane) => ({
        ...lane,
        drafts_offered: 0,
        drafts_accepted: 0,
        state: 'idle',
        tok_s: null,
      })),
    });
    expect(laneLineEntries().map((entry) => entry.textContent)).toEqual([
      `A — · avg ${oneDecimal(42.5)} t/s`,
      `B — · avg ${oneDecimal(50)} t/s`,
    ]);
  });

  it('keeps one overall figure on the Speculation and Speed cards', () => {
    fixClock();
    const page = loadPage();
    page.run(TWO_LANES);
    expect(text('sv-speculation')).toBe(`${oneDecimal(75)}%`);
    expect(text('ss-speculation')).toBe(`since start ${oneDecimal((35 / 60) * 100)}%`);
    expect(document.getElementById('ss-speculation')?.title).toBe('');
    expect(text('ms-speed')).toBe('Decode now');
  });

  it('renders as before when the server sends no lanes and no lane', () => {
    const page = loadPage();
    page.run(STRATA_DOCUMENT);
    expect(document.querySelectorAll('#req-body .lane-tag')).toHaveLength(0);
    expect(document.querySelectorAll('#req-wrap .lane-col')).toHaveLength(0);
    expect(draftsCell(0)).toBe(`${oneDecimal(75)}%`);
    expect(laneLine()?.hidden).toBe(true);
    expect(laneLine()?.textContent).toBe('');
    expect(document.querySelector('#req-body tr')?.querySelectorAll('td')).toHaveLength(10);
    // The cards say exactly what they said before any of this existed.
    expect(text('ss-speculation')).toBe(`since start ${oneDecimal(75)}%`);
    expect(text('ms-speed')).toBe('Decode now');
  });

  it('a llama.cpp reading fills what Forge can measure and hides what it cannot', () => {
    const page = loadPage();
    page.run(llamaDocument());
    // The state sentence follows the engine's own live state; the gauge reads /slots.
    expect(text('state-label')).toBe('Generating');
    expect(text('ctx-pct')).toBe('13%');
    expect(text('ctx-sub')).toMatch(/^4[.,]?1k \/ 32K$/);
    // Speed, GPU, VRAM, temperature, power, CPU and UPS all have a source here.
    for (const key of [
      'speed',
      'gpu',
      'vram',
      'vram-free',
      'temp',
      'power',
      'pcie',
      'cpu',
      'session',
      'forge',
      'ups',
    ]) {
      expect(card(key)?.hidden, `${key} card`).toBe(false);
    }
    expect(text('mv-vram')).toMatch(/^14/);
    expect(text('mv-temp')).toContain('49');
    expect(text('mv-cpu')).toContain('12');
    // The clock leads the CPU sub-line; without one the line is Strata's own.
    expect(text('ms-cpu')).toBe(`${oneDecimal(5)} GHz · ${oneDecimal(88)} W`);
    page.run({ ...llamaDocument(), hardware: { cpu: 12, cpu_power: 88 } });
    expect(text('ms-cpu')).toBe(`${oneDecimal(88)} W package`);
    page.run(llamaDocument());
    expect(text('sv-ups')).toMatch(/On line|OL/);
    expect(text('cpu-temp-text')).toContain('61');
    // The request table comes from Forge's own finished requests.
    expect(document.querySelectorAll('#req-body tr')).toHaveLength(1);
    expect(document.querySelector('#req-body tr')?.textContent).toContain('Done');
    expect(text('req-totals')).toContain('Since');
    // Nothing was invented for what llama.cpp does not report: experts, speculation, the
    // conversation cache and the disk counters are hidden, not zeroed.
    expect(card('speculation')?.hidden).toBe(true);
    expect(card('disk')?.hidden).toBe(true);
    expect(document.getElementById('cc-card')?.hidden).toBe(true);
    expect(text('slots-text')).toBe('–');
    expect(text('mv-disk')).toBe('–');
  });

  it('Clear hides the rows shown, asks the host to reset the totals, and says when it failed', () => {
    const page = loadPage();
    page.run(llamaDocument());
    (document.getElementById('req-clear') as HTMLElement).click();
    expect(page.sent.at(-1)).toEqual({ type: 'monitorClear' });
    expect(document.querySelector('#req-body tr')?.textContent).toContain('Cleared');
    // The host answers the next reading with the refusal; the page says it, not swallows it.
    page.run({ ...llamaDocument(), clear_error: 'The server answered 500: nope' });
    expect(text('req-totals')).toContain('totals not reset: The server answered 500: nope');
  });

  it('keeps each model’s Clear when the shown model is switched and switched back', () => {
    const page = loadPage();
    const show = (name: string): void => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'monitorModels',
            models: [],
            picked: name,
            shown: { name, displayName: name, port: null, ready: true },
          },
        }),
      );
    };
    const rows = (): number =>
      document.querySelectorAll('#req-body tr:not(:has(.muted[colspan]))').length;
    // A reading as the host sends it. After a reset the host says so and gives the model's own
    // reset time as `since`: that document alone carries the cutoff back when the model is shown again.
    const documentAt = (time: number, resetAt?: number): MetricsDocument => {
      const base = llamaDocument();
      const row = base.requests?.[0];
      if (!row) throw new Error('the fixture has no request row');
      const doc: MetricsDocument = { ...base, requests: [{ ...row, time }] };
      return resetAt == null
        ? doc
        : {
            ...doc,
            monitor_totals_reset: true,
            monitor_totals: { ...base.totals, since: resetAt },
          };
    };
    show('a');
    page.run(documentAt(1000));
    expect(rows()).toBe(1);
    (document.getElementById('req-clear') as HTMLElement).click();
    expect(rows()).toBe(0);

    // The other model was never cleared, even though its row is older than a's cutoff.
    show('b');
    page.run(documentAt(900));
    expect(rows()).toBe(1);

    // Back on a: the host's document carries a's reset time, so its cleared row stays hidden
    // and only a newer one may show.
    show('a');
    page.run(documentAt(1000, 1000));
    expect(rows()).toBe(0);
    page.run(documentAt(1001, 1000));
    expect(rows()).toBe(1);

    // Clear pressed on b before its first reading: the cutoff is the time of the press, so the
    // rows b has at that moment stay hidden, and a's newest row (1001) is not b's cutoff.
    show('b');
    (document.getElementById('req-clear') as HTMLElement).click();
    page.run(documentAt(1002));
    expect(rows()).toBe(0);
  });
});

describe('BL-107: a card drag saves its order to the host', () => {
  const ALL_KEYS = [
    'speed',
    'first-token',
    'cost',
    'prefill-time',
    'reuse',
    'speculation',
    'gpu',
    'vram',
    'vram-free',
    'temp',
    'power',
    'all-power',
    'pcie',
    'cpu-temp',
    'cpu',
    'disk',
    'session',
    'forge',
    'ups',
  ];

  /** jsdom implements neither pointer capture nor elementFromPoint; a real browser has both. */
  function stubDragApis(): void {
    Element.prototype.setPointerCapture = (): void => {};
    Element.prototype.releasePointerCapture = (): void => {};
    document.elementFromPoint = elementAt;
  }

  /** The element at (x, y) by the page's own rule: the card whose box contains it. */
  function elementAt(x: number, y: number): Element | null {
    for (const el of document.querySelectorAll<HTMLElement>('#metric-cards .metric-card')) {
      const rect = el.getBoundingClientRect();
      if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) return el;
    }
    return null;
  }

  /** Give the dragged card a real box so the before/after math has numbers. */
  function boxFor(id: string, left: number, top: number, width: number, height: number): void {
    const el = document.getElementById(id) as HTMLElement;
    el.getBoundingClientRect = (): DOMRect =>
      ({ left, top, right: left + width, bottom: top + height, width, height }) as DOMRect;
  }

  function pointer(type: string, x: number, y: number, target: EventTarget = document): void {
    target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 1,
        pointerType: 'mouse',
        clientX: x,
        clientY: y,
      }),
    );
  }

  it('posts the dragged order with all nineteen keys and no null', () => {
    stubDragApis();
    const page = loadPage();
    const grid = document.getElementById('metric-cards') as HTMLElement;
    const speed = card('speed');
    boxFor('speed', 0, 0, 100, 50);
    boxFor('prefill-time', 100, 0, 100, 50);
    // The pointerdown listener needs a real element as its target, so the press goes to
    // the Speed card itself; the move past the six-pixel threshold starts the drag and
    // inserts the placeholder, the second move places it after Prefill time.
    pointer('pointerdown', 50, 25, speed);
    pointer('pointermove', 60, 25);
    pointer('pointermove', 150, 25);
    expect(grid.querySelector('.metric-card-placeholder')).not.toBeNull();
    // Release over the right half of Prefill time: the card lands after it.
    pointer('pointerup', 150, 25);
    expect(grid.querySelector('.metric-card-placeholder')).toBeNull();
    const expected = ['first-token', 'cost', 'prefill-time', 'speed', ...ALL_KEYS.slice(4)];
    expect(page.sent.at(-1)).toEqual({
      type: 'monitorLayout',
      layout: { cardOrder: expected, hiddenCards: null, gpu: null },
    });
    // The webview state carries the same order, so a reopen applies the drag, not the stale copy.
    const saved = (page.sent.at(-1) as { layout: { cardOrder: string[] } }).layout.cardOrder;
    expect(saved.slice(0, 4)).toEqual(['first-token', 'cost', 'prefill-time', 'speed']);
    expect(saved).not.toContain(null);
    expect(saved).toHaveLength(19);
  });

  it('a hide after a drag posts the dragged order too, and a GPU pick keeps it', () => {
    stubDragApis();
    const page = loadPage();
    const speed = card('speed');
    boxFor('speed', 0, 0, 100, 50);
    boxFor('prefill-time', 100, 0, 100, 50);
    // Press on the Speed card itself, move past the threshold onto Prefill time's right
    // half, release there — the same drag as the test above.
    pointer('pointerdown', 50, 25, speed);
    pointer('pointermove', 60, 25);
    pointer('pointermove', 150, 25);
    pointer('pointerup', 150, 25);
    const dragged = ['first-token', 'cost', 'prefill-time', 'speed', ...ALL_KEYS.slice(4)];
    expect(page.sent.at(-1)).toEqual({
      type: 'monitorLayout',
      layout: { cardOrder: dragged, hiddenCards: null, gpu: null },
    });
    // The host answers the next reading: the GPU picker only appears with more than one
    // GPU in the reading, so this one carries two. Picking a GPU posts the layout with
    // the dragged order intact.
    page.run({
      ...STRATA_DOCUMENT,
      hardware: {
        ...STRATA_DOCUMENT.hardware,
        gpus: [
          { index: 0, util: 37, mem_used: 14633 * 1048576, mem_total: 16311 * 1048576 },
          { index: 1, util: 21, mem_used: 8192 * 1048576, mem_total: 16311 * 1048576 },
        ],
      },
    });
    expect(document.getElementById('gpu-seg')?.hidden).toBe(false);
    (document.querySelector('#gpu-seg [role="radio"][data-value="0"]') as HTMLElement).click();
    expect(page.sent.at(-1)).toEqual({
      type: 'monitorLayout',
      layout: { cardOrder: dragged, hiddenCards: null, gpu: '0' },
    });
    // Hiding a card posts the dragged order and the hidden set together — no null element.
    (document.querySelector('[data-hide-card="temp"]') as HTMLElement).click();
    expect(page.sent.at(-1)).toEqual({
      type: 'monitorLayout',
      layout: { cardOrder: dragged, hiddenCards: ['temp'], gpu: '0' },
    });
    expect((card('temp') as HTMLElement).hidden).toBe(true);
  });
});

/** The same page fed the cloud view: the llama.cpp document plus a `cloud` block. */
function cloudDocument(): MetricsDocument {
  return {
    ...llamaDocument(),
    cloud: {
      provider: 'OpenRouter',
      tokS: { last: 42.5, avg10: 39 },
      ttftMs: { last: 610, avg10: null },
      reusePct: { last: null, avg10: null },
      reasoningTokens: { last: null },
      costUsd: { last: 0.0021, today: null },
      requestsToday: 3,
      chatsRunning: 1,
    },
  };
}

describe('the cloud view', () => {
  it('hides the local engine cards and shows the cloud card with dashes for unreported figures', () => {
    const page = loadPage();
    page.run(cloudDocument());
    // Speed and Prompt reuse stay in the cloud view; the local engine cards go.
    for (const key of ['prefill-time', 'speculation', 'session']) {
      expect(card(key)?.hidden, `${key} card`).toBe(true);
    }
    expect(card('speed')?.hidden).toBe(false);
    expect(card('reuse')?.hidden).toBe(false);
    const prefillParts = [...document.querySelectorAll('.speed-prefill')];
    expect(prefillParts).toHaveLength(2);
    for (const part of prefillParts) expect(part.hasAttribute('hidden')).toBe(true);
    expect(document.querySelector('.ctx-card')?.hasAttribute('hidden')).toBe(true);
    const cloudCard = document.getElementById('cloud-card');
    expect(cloudCard?.hidden).toBe(false);
    expect(text('cloud-provider')).toBe('OpenRouter');
    expect(text('cloud-sum')).toContain('3');
    // First token and Cost are cloud-only cards with the cloud block's figures.
    expect(card('first-token')?.hidden).toBe(false);
    // The page formats with the reader's locale, so the decimal mark is a dot or a comma.
    expect(text('sv-first-token')).toMatch(/^0[.,]61/);
    expect(text('ss-first-token')).toContain('avg –');
    expect(card('cost')?.hidden).toBe(false);
    expect(text('sv-cost')).toContain('$0.0021');
    expect(text('ss-cost')).toContain('today –');
    // The Cloud card keeps only its own facts; tok/s and first token moved to their cards.
    expect(text('cloud-facts')).not.toContain('43');
    expect(text('cloud-facts')).not.toContain('610 ms');
    // Nothing reported is a dash, never a zero.
    expect(text('cloud-facts')).toContain('–');
    // The GPU cards go: the page labels them as the cards running the model, and the
    // model runs elsewhere. The CPU and UPS cards describe the machine and stay.
    for (const key of ['gpu', 'vram', 'vram-free', 'temp', 'power', 'all-power', 'pcie']) {
      expect(card(key)?.hidden, `${key} card`).toBe(true);
    }
    expect(card('cpu')?.hidden).toBe(false);
    expect(card('ups')?.hidden).toBe(false);
  });

  it('says "1 request", "2 requests" and "0 requests", and "1 of 1 request reused" for one', () => {
    const page = loadPage();
    const one = {
      ...STRATA_DOCUMENT,
      conversation_cache: {
        ...STRATA_DOCUMENT.conversation_cache,
        requests: 1,
        requests_reused: 1,
      },
    };
    page.run(one);
    expect(text('cc-sum')).toBe('1 of 1 request reused part of their prompt');
    page.run({ ...STRATA_DOCUMENT, totals: { ...STRATA_DOCUMENT.totals, requests: 2 } });
    expect(text('req-totals')).toContain('2 requests ·');
    page.run({ ...STRATA_DOCUMENT, totals: { ...STRATA_DOCUMENT.totals, requests: 0 } });
    expect(text('ss-session')).toMatch(/^0 requests ·/);
  });

  it('drops the "Since" prefix when the totals carry no since, and never says Invalid Date', () => {
    const page = loadPage();
    // Lean's /metrics has no totals.since: the sentence starts with the request count.
    page.run({ ...STRATA_DOCUMENT, totals: { ...STRATA_DOCUMENT.totals, since: undefined } });
    expect(text('req-totals')).toMatch(/^1 request · 200 prompt tokens read/);
    expect(text('req-totals')).not.toContain('Invalid Date');
    expect(text('req-totals')).not.toContain('Since');
    page.run({ ...STRATA_DOCUMENT, totals: { ...STRATA_DOCUMENT.totals, since: 'soon' } });
    expect(text('req-totals')).toMatch(/^1 request · /);
    expect(text('req-totals')).not.toContain('Invalid Date');
    // A finite since keeps the prefix.
    page.run(STRATA_DOCUMENT);
    expect(text('req-totals')).toMatch(/^Since .+: 1 request · /);
  });

  it('shows the local engine cards again on a document with no cloud block', () => {
    const page = loadPage();
    page.run(cloudDocument());
    page.run(llamaDocument());
    expect(document.getElementById('cloud-card')?.hidden).toBe(true);
    expect(card('speed')?.hidden).toBe(false);
    // Back in the local view the GPU cards come back with the rest of the machine cards.
    for (const key of ['gpu', 'vram', 'vram-free', 'temp', 'power', 'pcie', 'cpu', 'ups']) {
      expect(card(key)?.hidden, `${key} card`).toBe(false);
    }
    // all-power is hidden on one GPU by design (it repeats the GPU card); with a second
    // GPU outside the model (`other_gpus`) it comes back with the rest.
    page.run({
      ...STRATA_DOCUMENT,
      hardware: {
        ...STRATA_DOCUMENT.hardware,
        other_gpus: [{ index: 1, util: 21, mem_used: 8192 * 1048576, mem_total: 16311 * 1048576 }],
      },
    });
    expect(card('all-power')?.hidden, 'all-power card with two GPUs').toBe(false);
  });

  it('shows the ten cloud columns in order, with the cloud row values', () => {
    const page = loadPage();
    page.run(cloudDocument());
    const header = [...document.querySelectorAll('#req-wrap thead th')].map(
      (cell) => cell.textContent,
    );
    expect(header).toEqual([
      'Time',
      'Status',
      'Prompt',
      'Reused',
      'Output',
      'Tok/s',
      'First token',
      'Cache hit',
      'Cost',
      'Duration',
    ]);
    const cells = [...(document.querySelector('#req-body tr')?.querySelectorAll('td') ?? [])].map(
      (cell) => cell.textContent,
    );
    expect(cells).toHaveLength(10);
    // Output 200 over 4.0 s of decoding; first token 0.48 s; 800 of 1000 prompt tokens cached.
    expect(cells[5]).toMatch(/^50[.,]0$/);
    expect(cells[6]).toMatch(/^0[.,]48$/);
    expect(cells[7]).toMatch(/^80[.,]0%$/);
    // The fixture row has no cost, so the cell is a dash, never a zero.
    expect(cells[8]).toBe('–');
  });

  it('lists only the Reasoning tokens, Requests today and Chats running in the Cloud card', () => {
    const page = loadPage();
    page.run(cloudDocument());
    const facts = text('cloud-facts');
    expect(facts).toContain('Reasoning tokens');
    expect(facts).toContain('Requests today');
    expect(facts).toContain('Chats running');
    for (const moved of ['Tok/s', 'First token', 'Prompt reuse', 'Cost']) {
      expect(facts, moved).not.toContain(moved);
    }
  });

  it('hides the cloud-only cards and restores the local header when the view goes back to local', () => {
    const page = loadPage();
    page.run(llamaDocument());
    const localHeader = [...document.querySelectorAll('#req-wrap thead th')].map(
      (cell) => cell.textContent,
    );
    expect(card('first-token')?.hidden).toBe(true);
    expect(card('cost')?.hidden).toBe(true);
    expect(card('speed')?.hidden).toBe(false);
    expect(localHeader).not.toContain('First token');

    // Cloud, then local again, then cloud again: the header flips both ways.
    page.run(cloudDocument());
    expect(document.querySelectorAll('#req-wrap thead th')[6]?.textContent).toBe('First token');
    page.run(llamaDocument());
    expect(card('first-token')?.hidden).toBe(true);
    expect(card('cost')?.hidden).toBe(true);
    expect(
      [...document.querySelectorAll('#req-wrap thead th')].map((cell) => cell.textContent),
    ).toEqual(localHeader);
    page.run(cloudDocument());
    expect(document.querySelectorAll('#req-wrap thead th')).toHaveLength(10);
    expect(document.querySelectorAll('#req-wrap thead th')[7]?.textContent).toBe('Cache hit');
  });

  it('restores a saved order with the cloud cards in place and drops an unknown key', () => {
    const page = loadPage();
    page.run(cloudDocument());
    const defaults = [...document.querySelectorAll<HTMLElement>('#metric-cards .metric-card')].map(
      (el) => el.dataset.cardKey,
    );
    const rest = defaults.filter((key) => key !== 'cost' && key !== 'first-token');
    window.dispatchEvent(
      new MessageEvent('message', {
        data: {
          type: 'monitorLayout',
          layout: {
            cardOrder: ['cost', 'zzz', 'first-token', ...rest],
            hiddenCards: null,
            gpu: null,
          },
        },
      }),
    );
    const order = [...document.querySelectorAll<HTMLElement>('#metric-cards .metric-card')].map(
      (el) => el.dataset.cardKey,
    );
    expect(order.slice(0, 2)).toEqual(['cost', 'first-token']);
    expect(order).not.toContain('zzz');
    expect(order).toHaveLength(defaults.length);
  });

  it('Reset layout in the cloud view keeps the cloud hide and show rules', () => {
    const page = loadPage();
    page.run(cloudDocument());
    (document.getElementById('reset-card-order') as HTMLElement).click();
    for (const key of ['prefill-time', 'speculation', 'session']) {
      expect(card(key)?.hidden, `${key} after reset`).toBe(true);
    }
    expect(card('first-token')?.hidden).toBe(false);
    expect(card('cost')?.hidden).toBe(false);
    expect(card('speed')?.hidden).toBe(false);
  });

  it('Reset layout before any reading brings back only the card the user hid', () => {
    loadPage();
    const shown = () =>
      [...document.querySelectorAll<HTMLElement>('.metric-card')]
        .filter((el) => !el.hidden)
        .map((el) => el.id);
    const before = shown();
    expect(card('ups')?.hidden).toBe(true);
    document.querySelector<HTMLElement>('[data-hide-card="speed"]')?.click();
    expect(shown()).toHaveLength(before.length - 1);
    (document.getElementById('reset-card-order') as HTMLElement).click();
    expect(shown()).toEqual(before);
  });

  it('Reset layout in a local view keeps the cloud-only cards hidden', () => {
    const page = loadPage();
    page.run(llamaDocument());
    (document.getElementById('reset-card-order') as HTMLElement).click();
    expect(card('first-token')?.hidden).toBe(true);
    expect(card('cost')?.hidden).toBe(true);
    expect(card('speed')?.hidden).toBe(false);
  });
});

describe('the UPS card wording', () => {
  it('says backup for a UPS on line and left for one on battery, with the estimate on the card title', () => {
    const page = loadPage();
    page.run({
      ...llamaDocument(),
      ups: { 'ups.status': 'OL', 'battery.runtime': '1200' },
    } as MetricsDocument);
    expect(text('ss-ups')).toContain('backup');
    expect(text('ss-ups')).not.toContain('left');
    expect(card('ups')?.title).toContain("the UPS's estimate at the current load");

    page.run({
      ...llamaDocument(),
      ups: { 'ups.status': 'OB DISCHARGING', 'battery.runtime': '600' },
    } as MetricsDocument);
    expect(text('ss-ups')).toContain('left');
    expect(text('ss-ups')).not.toContain('backup');
  });
});

describe('the cloud live speed', () => {
  it('marks an estimated live speed "≈" under "Decode now", then shows the run average', () => {
    const page = loadPage();
    page.run({
      ...cloudDocument(),
      live: { state: 'generating', tok_s: 42.5, generated: 120, running: 1, estimated: true },
    });
    expect(text('mv-speed')).toMatch(/^≈ 42[.,]5t\/s$/);
    expect(text('ms-speed')).toBe('Decode now');
    expect(text('state-detail')).toContain('≈ ');
    // No live block: the page shows the run average, as it does for every cloud reading.
    page.run({ ...cloudDocument(), live: undefined });
    expect(text('mv-speed')).not.toContain('≈');
    expect(text('ms-speed')).not.toBe('Decode now');
    expect(text('state-detail')).not.toContain('≈');
  });
});
