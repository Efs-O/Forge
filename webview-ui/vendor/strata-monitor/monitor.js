// Part 5 of 5 of the vendored Monitor page. A classic script: it shares one global scope
// with the other parts, loaded in the order listed in src/monitor/monitorScripts.ts.
"use strict";

// ------------------------------------------------------------------ the data
// Forge: Strata polls GET /metrics here. This panel has no server of its own: the
// extension host sends the same JSON as a `monitorMetrics` message, and the page
// calls the same render path. `lastMetrics`, `reqShowAll` and the Clear cutoff are the
// bookkeeping the render and the buttons need; the fetch, the 401/API-key
// path, the load/unload hold (metricsHold/metricsAgree), the retry counter and the
// MCP tick are not part of this page, so they are gone.
let lastMetrics = null;
let reqShowAll = false;   // the Monitor's request table: the last 12, or every one the server keeps (issue #35)
// Forge (F4): the one Clear cutoff: rows at or before it are hidden. Set by render() from the document
// (its monitor_totals.since after a reset) and by the Clear click (pendingClear). The row filters read only this.
let reqClearedAfter = null;
// Forge (F4): the Clear the page asked for, as a time, until the host's document confirms it. A Clear
// is not forgotten when the panel is hidden or re-opened, because the cutoff is the document's own
// `since`; pendingClear only covers the gap between the click and the first document that has it.
// An engine whose clock lags keeps pendingClear until the model changes; harmless, newer rows still show.
let pendingClear = null;

// Forge (F7): a transient {error} (a poll that failed, not "nothing to read") keeps the last reading on screen.
const isTransientError = (m) => typeof m.error === "string" && m.error !== "" && !m.blank;

// Forge (F4): take the cutoff from a new document. The document's own `since` (the engine's or the host's
// reset time) governs; pendingClear is dropped once the document has caught up with it, or when the
// document says the Clear was refused.
function syncClearCutoff(m) {
  const since = m.monitor_totals_reset ? (m.monitor_totals ?? m.totals)?.since : null;
  const docSince = Number.isFinite(since) ? since : null;
  if (pendingClear != null && ((docSince != null && docSince >= pendingClear) || m.clear_error)) pendingClear = null;
  if (docSince == null && pendingClear == null) reqClearedAfter = null;
  else reqClearedAfter = Math.max(docSince ?? -Infinity, pendingClear ?? -Infinity);
}

// Forge (F4, F7): a new document: its cutoff, then the page. A transient error keeps the cards and the cutoff as they were.
function render(m) {
  if (isTransientError(m)) {
    // Forge (F7): lastMetrics is the previous document (the message handler skips transient errors), so a
    // blank one before this error has no reading to show.
    $("state-label").textContent = lastMetrics && !lastMetrics.blank ? `showing last reading — ${m.error}` : m.error;
    return;
  }
  syncClearCutoff(m);
  paint(m);
}

// Forge (F7): paints the page from a document with the cutoff already set. A blank document (nothing to read)
// paints as an empty page: no values, no sparklines, no rows.
function paint(m) {
  const d = m.blank ? {} : m;
  const live = d.live || {}, hw = d.hardware || {}, st = d.hardware_static || {}, eng = d.engine || {}, h = d.history || {};
  const requests = d.requests || [];
  // Forge (F5): the newest row the Clear has not hidden is the "last request" for every card and line.
  const shownRows = reqClearedAfter == null ? requests : requests.filter((r) => r.time > reqClearedAfter);
  const last = shownRows[0];
  // Forge: the chats ("lanes") the client named in X-Strata-Lane, as /metrics lists
  // them: each one's kept drafts and speed. An older server sends no `lanes`, and the
  // page then stays exactly as it was. Letters go out first, so every part of this
  // reading that shows a chat shows the same one.
  monitorLanes = Array.isArray(d.lanes) ? d.lanes : [];
  lanesReported = Array.isArray(d.lanes);
  assignLaneLetters();
  // Forge (cloud Monitor): the cloud block decides the view before the cards are filled,
  // so the llama-only cards are hidden in the same pass that would otherwise show them.
  cloudView = Boolean(d.cloud);
  renderCloud(d.cloud);
  renderTableHead();   // Forge (cloud Monitor): the table's header follows the view
  renderMonitor(live, hw, st, eng, h, last, requests,
    d.monitor_totals || d.totals, d.requests_kept, d.forge, d.ups, d.monitor_totals_reset, d.batch_drafts);
  renderCloudCards(d.cloud, requests);   // Forge (cloud Monitor)
  renderConvCache(d.conversation_cache);
  // Forge: the Context fill card is llama-only; the user's own hide still applies.
  if (ctxCard) ctxCard.hidden = userHiddenCards.has("ctx-card") || cloudView;
  // Forge (F7, F8): a blank reading with an error says so in the state row; a notice (an engine
  // with no live stats) goes to the state detail, which renderMonitor cleared for this reading.
  if (m.error) $("state-label").textContent = m.error;
  if (m.notice) $("state-detail").textContent = m.notice;
}

window.addEventListener("message", (event) => {
  const data = event.data;
  if (!data) return;
  if (data.type === "monitorMetrics" && data.metrics) {
    // Forge (F7): a transient error is not a reading, so the last document stays the one a repaint uses.
    if (!isTransientError(data.metrics)) lastMetrics = data.metrics;
    render(data.metrics);
  } else if (data.type === "monitorLayout") {
    applyLayout(data.layout);   // Forge (F3)
  } else if (data.type === "monitorModels") {
    renderModels(data);         // Forge (F4)
  }
});
// Ask the host for the first reading, as Strata's first poll() did.
vscode.postMessage({type: "ready"});

// #596: the conversation cache - the prompt's state the engine keeps between requests (always), and the whole
// conversations it parks in RAM when "--conversation-cache-mib N" is in the run config's args (opt-in)
function since(t) {
  if (!t) return "";
  const s = Math.max(0, Date.now() / 1000 - t);
  return s < 60 ? "just now" : s < 3600 ? `${fmt(s / 60)} min ago` : `${fmt(s / 3600, 1)} h ago`;
}
function renderConvCache(c) {
  $("cc-card").hidden = !c;
  if (!c) return;                                  // an older server
  const pct = (a, b) => (b ? `${Math.min(100, (100 * a) / b)}%` : "0%");
  $("cc-bars").hidden = !c.enabled;
  if (c.enabled) {
    $("cc-slots-text").textContent = `${fmt(c.parked)} / ${fmt(c.slots)}`;
    $("cc-slots-bar").style.width = pct(c.parked, c.slots);
    const budget = c.budget_mib * 1048576;
    $("cc-mem-text").textContent = `${gb(c.bytes)} / ${gb(budget)} GB`;
    $("cc-mem-bar").style.width = pct(c.bytes, budget);
  }
  // Forge (cloud Monitor): singular when there is one request.
  const word = c.requests === 1 ? "request" : "requests";
  $("cc-sum").textContent = c.requests ? `${fmt(c.requests_reused)} of ${fmt(c.requests)} ${word} reused part of their prompt` : "";
  const share = c.prompt_tokens ? ` (${fmt((100 * c.reused_tokens) / c.prompt_tokens)}% of all prompt tokens)` : "";
  const event = c.last_event ? `${c.last_event === "parked" ? "Parked" : "Restored"} ${fmt(c.last_tokens)} tokens, ${since(c.last_at)}` : null;
  facts($("cc-facts"), [
    ["Last request", c.last_prompt != null ? `${fmt(c.last_reused || 0)} of ${fmt(c.last_prompt)} prompt tokens reused` : null],
    ["Reused since start", c.requests ? `${fmt(c.reused_tokens)} tokens${share}` : null],
    ["Parked / restored", c.enabled ? `${fmt(c.parks)} / ${fmt(c.restores)}${c.evictions ? ` · ${fmt(c.evictions)} evicted` : ""}` : null],
    ["Last switch", c.enabled ? event : null],
  ]);
  $("cc-note").textContent = c.enabled
    ? "A request that continues a parked conversation gets its state back instead of reading it again; the oldest goes when the slots or the memory are full."
    : "The engine keeps the last conversation's state, so a follow-up reads only what is new. To keep several conversations (agents taking turns), add \"--conversation-cache-mib\", \"8192\" to the run config's args (docs/DETAILS.md).";
}

// Forge (cloud Monitor): "0 requests", "1 request", "N requests".
function requestWord(n) {
  return n === 1 ? "request" : "requests";
}

// Forge (cloud Monitor): Forge's own totals (llama.cpp, cloud) name the output whose decode time is in
// decode_ms. A Strata engine's totals carry no such field: there every request's output has engine decode time.
function decodeOutputTokens(t) {
  return "decode_output_tokens" in t ? t.decode_output_tokens : t.output_tokens;
}

function renderTotals(t) {
  if (!t || !t.requests) return "";
  // Forge: a document with no finite `since` (Lean's /metrics) omits the "Since …" prefix, never "Invalid Date".
  const count = `${fmt(t.requests)} ${requestWord(t.requests)}`;
  const lead = Number.isFinite(t.since)
    ? `Since ${new Date(t.since * 1000).toLocaleString([], {weekday: "short", hour: "2-digit", minute: "2-digit"})}: ${count}`
    : count;
  const read = t.prompt_tokens - t.reused;
  // Forge (F15): the run's prefill speed is the prefill tokens over the prefill time of the rows that carry
  // prompt_ms (the host's totals). A document without those two fields keeps the old formula over every row.
  const prefillSpeed = Number.isFinite(t.prefill_tokens) && t.prefill_tokens > 0 && t.prefill_ms > 0
    ? t.prefill_tokens / (t.prefill_ms / 1000)
    : t.prompt_ms > 0 && read > 0 ? read / (t.prompt_ms / 1000) : null;
  const pSpeed = prefillSpeed == null ? "" : ` at ${fmt(prefillSpeed)} tok/s`;
  // Forge (cloud Monitor): the same run average as the Speed card, over the output whose decode time counts.
  const decodeOutput = decodeOutputTokens(t);
  const oSpeed = t.decode_ms > 0 && decodeOutput > 0 ? ` at ${fmt(decodeOutput / (t.decode_ms / 1000), 1)} tok/s` : "";
  // Forge (cloud Monitor): the request count reads "1 request" for one.
  return `${lead} · ${fmt(read)} prompt tokens read${pSpeed} (${fmt(t.reused)} reused) · ` +
         `${fmt(t.output_tokens)} written${oSpeed}`;
}
// Forge (F21): one request's prefill speed: the tokens it read (not the reused ones) over its prompt time.
// Null when the row has no prompt time, so a sparkline breaks there instead of dropping to zero.
function rowPrefillTokS(r) {
  return r && r.prompt_ms > 0 ? Math.max(0, r.prompt_tokens - (r.reused || 0)) / (r.prompt_ms / 1000) : null;
}

// Forge (F3): the fullest slot of a reading's live.slots ({prompt_tokens, generated, n_ctx}): its tokens
// against its own context. Null when the reading sends no slots, which keeps the single-engine path.
function fullestSlot(slots, fallbackCtx) {
  if (!Array.isArray(slots) || slots.length === 0) return null;
  let best = null;   // Forge (F3): the highest share of its own context wins.
  for (const slot of slots) {
    const ctx = Number(slot.n_ctx) || fallbackCtx;
    const used = (Number(slot.prompt_tokens) || 0) + (Number(slot.generated) || 0);
    const frac = ctx ? used / ctx : 0;
    if (!best || frac > best.frac) best = {used, ctx, frac};
  }
  return best;
}

function renderMonitor(live, hw, st, eng, h, last, requests, totals, kept, forge, ups, totalsReset, batchDrafts) {
  const gpu = gpuMetricData(hw, h, updateGpuSelector(hw, st));
  const ghw = gpu.hw, gh = gpu.history, cards = gpu.cards, selected = gpu.selected;
  const engineCards = gpu.engineCards, otherCards = gpu.otherCards;
  const multi = cards.length > 1 && !selected;
  const multiEngine = engineCards.length > 1 && !selected;
  const cardName = selected ? gpu.names[cards.indexOf(selected)] || `GPU ${selected.index}` : "";
  const selectedSub = selected && !selected.inModel ? `${cardName} · not in use` : cardName;
  // model state
  // Forge: this panel sends no Load/Unload and runs no chat of its own, so Strata's
  // page-local flags (modelOp, busy, imageBusy through imageLive) have no source
  // here. The engine's own live.state drives the pills and the sentence.
  const on = live.queued > 0 ? "queued" : live.state;
  for (const b of document.querySelectorAll("#state-badges .st-badge")) {
    b.classList.toggle("on", b.dataset.s === on || b.dataset.s === live.state);
  }
  const prog = $("state-progress");
  let label = "Waiting for a request", detail = "", pct = 0;
  if (live.state === "reading") {
    label = "Reading prompt";
    prog.dataset.tone = "info";
    if (live.prompt_total) {
      pct = (100 * live.prompt_read) / live.prompt_total;
      detail = `${fmt(live.prompt_read)} / ${fmt(live.prompt_total)} tokens · ${fmt(pct)}%`;
    } else {
      detail = `${fmt(live.prompt_tokens)} tokens`;
    }
  } else if (live.state === "generating") {
    label = live.phase ? live.phase[0].toUpperCase() + live.phase.slice(1) : "Generating";
    delete prog.dataset.tone;
    pct = live.max_tokens ? Math.min(100, (100 * live.generated) / live.max_tokens) : 0;
    // Forge (cloud Monitor): a cloud model's speed is estimated from its stream, so it reads "≈".
    const approx = live.estimated && live.tok_s != null ? "≈ " : "";
    detail = `${fmt(live.generated)} tokens · ${approx}${fmt(live.tok_s, 1)} tok/s`;
  } else if (live.state === "unloaded") {
    label = "Unloaded";
    delete prog.dataset.tone;
    detail = "Load brings it back. A message does too.";
  } else if (last) {
    delete prog.dataset.tone;
    detail = `last: ${fmt(last.output_tokens)} tokens${last.decode_tok_s ? ` at ${fmt(last.decode_tok_s, 1)} tok/s` : ""}`;
  }
  $("state-label").textContent = label;
  $("state-detail").textContent = detail;
  $("state-bar").style.width = `${pct}%`;

  // the eight cards
  // Idle: not the last request's speed (one request is noisy) but the run's average from the server's totals
  // (token-weighted, the same figure the engine's DONE lines and Prometheus report). Live stays live.
  // Forge (cloud Monitor): the numerator is only the output whose decode time is in decode_ms, so a cloud
  // row's client-clock time does not inflate the average.
  const avgDecodeTokens = totals ? decodeOutputTokens(totals) : 0;
  const avgDecode = totals && totals.decode_ms > 0 && avgDecodeTokens > 0 ? avgDecodeTokens / (totals.decode_ms / 1000) : null;
  const speed = live.state === "generating" ? live.tok_s : avgDecode != null ? avgDecode : last ? last.decode_tok_s : null;
  // Forge (cloud Monitor): the estimated live speed of a cloud model carries the same "≈".
  const speedApprox = live.state === "generating" && live.estimated && speed != null ? "≈ " : "";
  setMetric("speed", speed == null ? null : `${speedApprox}${fmt(speed, 1)}`, "t/s",
            live.state === "generating" ? "Decode now" : avgDecode != null ? "Decode · run average" : last ? "Decode last request" : "Decode");
  // Forge (F21): while actively reading a prompt, show live prefill_tok_s_mean as "Prefill now"
  // so cold first-request prefills aren't blank; once idle/generating, show the newest shown
  // row's own prefill speed as "Prefill last request" (never reading live.prefill_tok_s_mean).
  // The rows are the Clear-filtered ones (F5), oldest first in the graph.
  const visibleRequests = reqClearedAfter == null ? requests : requests.filter((r) => r.time > reqClearedAfter);
  const livePrefill = live.state === "reading"
    && typeof live.prefill_tok_s_mean === "number"
    && Number.isFinite(live.prefill_tok_s_mean)
    && live.prefill_tok_s_mean > 0
    ? live.prefill_tok_s_mean : null;
  const prefill = livePrefill != null ? livePrefill : rowPrefillTokS(last);
  setMetric("prefill", prefill == null ? null : fmt(prefill), "t/s",
            livePrefill != null ? "Prefill now" : "Prefill last request");
  spark("sp-speed", h.tok_s);
  spark("sp-prefill", visibleRequests.slice().reverse().map(rowPrefillTokS));
  // Forge (cloud Monitor): a cloud model has no prefill, so the Speed card's Prefill value and graph go.
  // toggleAttribute, not .hidden: the graph group is SVG, which has no hidden property.
  for (const el of document.querySelectorAll(".speed-prefill")) el.toggleAttribute("hidden", cloudView);
  // a model split across several cards (issue #112): the cards show their total / mean / hottest, and each card's own
  const loadLine = multi ? allGpuLine(engineCards, otherCards, (g) => g.util,
    (g) => g.util == null ? "–" : `${fmt(g.util)}%`) : null;
  setMetric("gpu", ghw.gpu_util == null ? null : fmt(ghw.gpu_util), "%",
            selected ? selectedSub : multi ? loadLine.text : st.gpu_name || (st.gpu_note ? "not available" : ""),
            {hidden: ghw.gpu_util == null && ghw.gpu_mem_used == null && ghw.gpu_temp == null && ghw.gpu_power == null});
  if (loadLine) $("ms-gpu").title = loadLine.title;
  spark("sp-gpu", selected ? gh.util : h.gpu_util, 100);

  const vramLine = multi ? allGpuLine(engineCards, otherCards, (g) => g.mem_used,
    (g) => g.mem_used == null ? "–" : `${gb(g.mem_used)} GB`) : null;
  setMetric("vram", ghw.gpu_mem_used == null ? null : gb(ghw.gpu_mem_used),
            ghw.gpu_mem_total ? `/ ${gb(ghw.gpu_mem_total, 0)} GB` : "GB",
            selected ? selectedSub : multi ? vramLine.text
              : eng.expert_slots ? `${fmt(eng.expert_slots)} experts cached` : (st.gpu_note ? "not available on Windows AMD yet" : ""),
            {hidden: ghw.gpu_mem_used == null && ghw.gpu_mem_total == null});
  if (vramLine) $("ms-vram").title = vramLine.title;
  spark("sp-vram", selected ? gh.mem_used : h.gpu_mem_used, ghw.gpu_mem_total);

  const tempLine = multi ? allGpuLine(engineCards, otherCards, (g) => g.temp,
    (g) => g.temp == null ? "–" : `${fmt(g.temp)}°`) : null;
  setMetric("temp", ghw.gpu_temp == null ? null : fmt(ghw.gpu_temp), "°C",
            selected ? selectedSub : multi ? tempLine.text : "", {hidden: ghw.gpu_temp == null});
  if (tempLine) $("ms-temp").title = tempLine.title;
  spark("sp-temp", selected ? gh.temp : h.gpu_temp, 90, true);

  const powerLine = multi ? allGpuLine(engineCards, otherCards, (g) => g.power,
    (g) => g.power == null ? "–" : `${fmt(g.power)} W`) : null;
  setMetric("power", ghw.gpu_power == null ? null : fmt(ghw.gpu_power), "W",
            selected ? !selected.inModel ? selectedSub : ghw.gpu_power_limit == null ? "" : `of ${fmt(ghw.gpu_power_limit)} W limit`
              : multi ? powerLine.text : ghw.gpu_power_limit ? `of ${fmt(ghw.gpu_power_limit)} W limit` : "",
            {hidden: ghw.gpu_power == null && ghw.gpu_power_limit == null});
  if (powerLine) $("ms-power").title = powerLine.title;
  const limitLine = multi ? allGpuLine(engineCards, otherCards, (g) => g.power_limit,
    (g) => g.power_limit == null ? "–" : `${fmt(g.power_limit)} W limit`) : null;
  const limits = selected
    ? (ghw.gpu_power_limit == null ? selectedSub : `${selectedSub}: ${fmt(ghw.gpu_power_limit)} W limit`)
    : multi ? limitLine.title || limitLine.text : "";
  $("ml-power").title = limits;
  spark("sp-power", selected ? gh.power : h.gpu_power, ghw.gpu_power_limit);

  const gen = ghw.gpu_pcie_gen_max || ghw.gpu_pcie_gen;
  let pcieSub = "", pcieTitle = "";
  const idle = ghw.gpu_pcie_gen && gen && ghw.gpu_pcie_gen < gen ? `idle Gen${ghw.gpu_pcie_gen}` : "";
  const hasCardPcie = engineCards.some((g) => g.pcie_rx_mb != null || g.pcie_tx_mb != null);
  if (selected) {
    pcieSub = `in ${ghw.gpu_pcie_rx_mb == null ? "–" : fmt(ghw.gpu_pcie_rx_mb, ghw.gpu_pcie_rx_mb < 10 ? 1 : 0)} MB/s` +
      ` · out ${ghw.gpu_pcie_tx_mb == null ? "–" : fmt(ghw.gpu_pcie_tx_mb, ghw.gpu_pcie_tx_mb < 10 ? 1 : 0)} MB/s`;
    if (!selected.inModel) pcieSub += " · not in use";
    pcieTitle = "in = host to GPU, out = GPU to host";
  } else if (multiEngine && hasCardPcie) {
    const rates = (g) => `${g.pcie_rx_mb == null ? "–" : fmt(g.pcie_rx_mb, g.pcie_rx_mb < 10 ? 1 : 0)} in / ` +
      `${g.pcie_tx_mb == null ? "–" : fmt(g.pcie_tx_mb, g.pcie_tx_mb < 10 ? 1 : 0)} out`;
    const rows = engineCards.map((g) => ({gpu: g, score: g.pcie_rx_mb == null && g.pcie_tx_mb == null
      ? null : (g.pcie_rx_mb || 0) + (g.pcie_tx_mb || 0), text: `GPU ${g.index}: ${rates(g)}`}));
    const full = rows.map((row) => `${row.text} MB/s`).join(" · ");
    if (engineCards.length <= 3) {
      pcieSub = `${rows.map((row) => row.text).join(" · ")} MB/s`;
      pcieTitle = "in = host to GPU, out = GPU to host";
    } else {
      const busiest = rows.filter((row) => Number.isFinite(row.score)).reduce(
        (best, row) => !best || row.score > best.score ? row : best, null);
      pcieSub = busiest ? `${engineCards.length} cards · busiest GPU ${busiest.gpu.index}: ${rates(busiest.gpu)} MB/s`
                         : `${engineCards.length} cards`;
      pcieTitle = `${full} · in = host to GPU, out = GPU to host`;
    }
  } else {
    // One card, or several without per-card PCIe readings: the aggregate wording.
    pcieSub = ghw.gpu_pcie_rx_mb == null ? ""
      : `to GPU ${fmt(ghw.gpu_pcie_rx_mb, ghw.gpu_pcie_rx_mb < 10 ? 1 : 0)} MB/s`;
  }
  if (idle) pcieSub += `${pcieSub ? " · " : ""}${idle}`;
  const noPcieSource = gen == null && ghw.gpu_pcie_rx_mb == null && ghw.gpu_pcie_tx_mb == null;
  setMetric("pcie", gen ? `Gen${gen}` : null, ghw.gpu_pcie_width ? `x${ghw.gpu_pcie_width}` : "", pcieSub,
            {hidden: noPcieSource});
  $("ms-pcie").title = pcieTitle;
  spark("sp-pcie", selected ? gh.pcie_rx_mb : h.gpu_pcie_rx_mb);
  // Forge: the fastest core's clock leads the sub-line when the host sends one.
  const cpuClock = hw.cpu_clock == null ? "" : `${fmt(hw.cpu_clock / 1000, 1)} GHz`;
  const cpuPower = hw.cpu_power == null ? "" : `${fmt(hw.cpu_power, 1)} W${cpuClock ? "" : " package"}`;
  const cpuSensors = [cpuClock, cpuPower].filter(Boolean).join(" · ");
  const cpuThreads = st.threads ? `${st.cores ? `${st.cores} cores · ` : ""}${st.threads} threads` : "";
  setMetric("cpu", hw.cpu == null ? null : fmt(hw.cpu), "%", cpuSensors || cpuThreads,
            {hidden: hw.cpu == null && hw.cpu_power == null && !st.threads});
  $("ms-cpu").title = cpuSensors && cpuThreads ? cpuThreads : "";
  spark("sp-cpu", h.cpu, 100);
  if (hw.disk_read_mb == null) {
    setMetric("disk", null, "", st.psutil ? "" : "needs psutil (setup installs it)",
              {hidden: !st.psutil});
  } else {
    const big = hw.disk_read_mb >= 1000;
    setMetric("disk", big ? fmt(hw.disk_read_mb / 1024, 2) : fmt(hw.disk_read_mb, hw.disk_read_mb < 10 ? 1 : 0), big ? "GB/s" : "MB/s",
              hw.disk_write_mb == null ? "" : `write ${fmt(hw.disk_write_mb, 1)} MB/s`);
  }
  spark("sp-disk", h.disk_read_mb);

  // Forge (F3): context fill: with live.slots (Strata, and the llama shape) the fullest slot against its own n_ctx;
  // without slots, the running request, else the last one, against the engine's context
  // Forge (F3): summing the running slots against one slot's context pegged the gauge at 100%.
  const slot = fullestSlot(live.slots, eng.max_context || 0);
  const ctx = slot ? slot.ctx : eng.max_context || 0;
  let used = slot ? slot.used : 0;
  if (!slot && live.state !== "idle") used = (live.prompt_tokens || 0) + (live.generated || 0);
  else if (!slot && last) used = (last.prompt_tokens || 0) + (last.output_tokens || 0);
  const frac = ctx ? Math.min(1, used / ctx) : 0;
  $("ctx-fill").setAttribute("stroke-dasharray", `${(235.6 * frac).toFixed(1)} 314.2`);
  $("ctx-fill").style.opacity = 235.6 * frac >= 3 ? "1" : "0";         // a near-zero arc would draw just its round cap
  $("ctx-pct").textContent = `${Math.round(frac * 100)}%`;
  $("ctx-sub").textContent = ctx ? `${kfmt(used)} / ${ctxfmt(ctx)}` : "–";
  // Forge (F22): the experts in VRAM, from expert_slots over experts (Strata sends both; no
  // expert_cache_mib). A dense model sends no experts: a dash and an empty bar.
  const expertTotal = Number(eng.experts) || 0;
  const expertSlots = Number(eng.expert_slots) || 0;
  if (expertTotal > 0 && eng.expert_slots != null) {
    const cacheBytes = (eng.expert_cache_mib || 0) * 1048576;
    const cacheText = eng.expert_cache_mib != null ? ` · ${gb(cacheBytes)} GB` : "";
    $("slots-text").textContent = `${fmt(expertSlots)} / ${fmt(expertTotal)} experts${cacheText}`;
    $("slots-bar").style.width = `${Math.min(100, (100 * expertSlots) / expertTotal)}%`;
  } else {
    // Forge (F22): a dense model (no experts) shows a dash and an empty bar.
    $("slots-text").textContent = "–";
    $("slots-bar").style.width = "0%";
  }
  $("ram-text").textContent = hw.ram_total ? `${gb(hw.ram_used)} / ${gb(hw.ram_total, 0)} GB` : "–";
  const ramPct = hw.ram_total ? (100 * hw.ram_used) / hw.ram_total : 0;
  $("ram-bar").style.width = `${ramPct}%`;
  if (ramPct > 92) $("ram-progress").dataset.tone = "danger"; else delete $("ram-progress").dataset.tone;
  // Forge (F17): the GPU temperature follows the GPU picker (ghw is the picked card, or the whole host).
  $("temp-text").textContent = ghw.gpu_temp == null ? "–" : `${fmt(ghw.gpu_temp)} °C`;
  $("temp-bar").style.width = ghw.gpu_temp == null ? "0%" : `${Math.min(100, ghw.gpu_temp)}%`;
  $("cpu-temp-text").textContent = hw.cpu_temp == null ? "–" : `${fmt(hw.cpu_temp)} °C`;
  $("cpu-temp-bar").style.width = hw.cpu_temp == null ? "0%" : `${Math.min(100, hw.cpu_temp)}%`;

  // recent requests
  const body = $("req-body");
  if (!visibleRequests.length) {
    body.innerHTML = `<tr><td colspan="10" class="muted">${reqClearedAfter == null ? "No requests yet" : "Cleared. New requests will appear here (refresh to see all)"}</td></tr>`;
  } else {
    // Forge (F5, 2026-12-15): whether every expert lives in VRAM, from the reading's engine
    // block: both numbers present and expert_slots >= experts. Qwen4 on :8093 is 10240/10240.
    // Number(null) is 0, so an explicit null — or a dense model's 0/0 — must not read as
    // "all resident": both values have to be numbers and experts has to be positive.
    const expertSlots = eng.expert_slots == null ? null : Number(eng.expert_slots);
    const expertTotal = eng.experts == null ? null : Number(eng.experts);
    const allExpertsResident = expertSlots != null && Number.isFinite(expertSlots) &&
      expertTotal != null && Number.isFinite(expertTotal) &&
      expertTotal > 0 && expertSlots >= expertTotal;
    // Forge: the parallel-batch caveat is for an engine whose batch slots share one lookup window.
    // An engine that sends its own expert counts per slot on /v1/status (expert_hits or
    // expert_lookups) has split the window, so its batch hit rates hold no other request's lookups.
    const perSlotCounts = Array.isArray(live.slots) && live.slots.some((s) =>
      s != null && (s.expert_hits != null || s.expert_lookups != null));
    body.innerHTML = visibleRequests.slice(0, reqShowAll ? visibleRequests.length : 12).map((r) => {
      if (cloudView) return cloudRowMarkup(r);   // Forge (cloud Monitor): the cloud view's own columns
      const [cls, text] = FINISH_BADGE[r.finish] || ["", r.finish || "–"];
      const t = new Date(r.time * 1000).toLocaleTimeString([], {hour: "2-digit", minute: "2-digit", second: "2-digit"});
      const proj = r.projection == null ? "" : ` <span class="st-badge${r.projection ? " st-badge--reading" : ""}" title="experimental speed projection ${r.projection ? "on" : "off"}">${r.projection ? "ESP" : "stock"}</span>`;
      // #588: the VRAM share; the PCIe share (--pcie-frac) beside it when there is one.
      // Forge (F5): Strata answers a null hit rate when the request made no expert-cache
      // lookups at all; with every expert resident in VRAM that means 100%, not "no data".
      // Any other null keeps the dash; a number keeps today's text and PCIe part.
      // Forge (Task B): a parallel-batch row whose hit rate is null is "not reported": the engine
      // does not give a batch slot its own expert-cache count (the counts are a window shared by
      // every slot running at once), so a dash would read as "no data for this request" and
      // hide that. A batch row with a number carries a note for the same reason.
      const batchHit = !!r.batch_slot;
      // Forge: without per-slot counts the engine gives a batch row no count of its own, so a null
      // hit rate there is "not reported". With per-slot counts a null means no lookups: a solo row.
      const batchNotReported = batchHit && !perSlotCounts;
      const hit = r.hit_rate == null
        ? (allExpertsResident ? "100% (all resident)" : batchNotReported ? `<span class="muted">not reported</span>` : "–")
        : `${(r.hit_rate * 100).toFixed(1)}%` +
          (r.pcie_share ? ` <span class="muted" title="routed experts the GPU read over PCIe (--pcie-frac) or another GPU computed">+${(r.pcie_share * 100).toFixed(1)}% PCIe</span>` : "");
      const hitTitle = r.hit_rate == null && allExpertsResident
        ? "Every expert is in VRAM, so no expert-cache lookups happen"
        : r.hit_rate == null && batchNotReported
          ? "Strata sent no expert-cache count for this parallel-batch request"
          : batchHit && r.hit_rate != null && !perSlotCounts
            ? "Parallel batch: Strata counts expert lookups over a window shared by the running requests, so this may include another request's lookups"
            : "";
      const prefill = r.prompt_ms == null ? "–" : `${fmt(r.prompt_ms / 1000, 1)} s`;
      const hasDrafts = Number.isFinite(r.drafts_offered) && r.drafts_offered > 0 && Number.isFinite(r.drafts_accepted);
      const drafts = hasDrafts ? `${fmt(100 * r.drafts_accepted / r.drafts_offered, 1)}%`
        : r.batch_slot ? "parallel" : "–";
      const draftTitle = r.batch_slot && !hasDrafts
        ? "Drafts in parallel runs are counted per run, not per request: see the Speculation card."
        : drafts === "–" ? "No draft tokens offered"
        : `${fmt(r.drafts_accepted)} accepted / ${fmt(r.drafts_offered)} offered`;
      // Forge: the chat's letter, as a small coloured tag before the figure. A row the server
      // gave no chat name (a request made with no chat behind it) gets a neutral dot, so it
      // is not mistaken for a blank. A row whose chat is no longer current shows the figure alone.
      const letter = laneLetterFor(r.lane);
      const laneTag = letter ? `<span class="${laneTagClass(letter)}">${letter}</span> `
        : lanesReported && (typeof r.lane !== "string" || !r.lane) ? `<span class="lane-tag" title="Not from a chat: no chat label was sent">·</span> `
        : "";
      return `<tr><td>${esc(t)}</td><td><span class="st-badge ${cls}">${esc(text)}</span>${proj}</td><td class="num">${fmt(r.prompt_tokens)}</td>
        <td class="num">${fmt(r.reused)}</td>
        <td class="num" title="time spent reading the new prompt tokens">${prefill}</td>
        <td class="num">${fmt(r.output_tokens)}</td><td class="num">${fmt(r.decode_tok_s, 1)}</td>
        <td class="num" title="${draftTitle}">${laneTag}${drafts}</td>
        <td class="num"${hitTitle ? ` title="${hitTitle}"` : ""}>${hit}</td><td class="num">${fmt(r.duration_s, 1)} s</td></tr>`;
    }).join("");
  }
  renderLaneLine();   // Forge (F2): the per-chat line above the table, shown from one chat
  const all = $("req-all");
  kept = reqClearedAfter == null ? (kept == null ? requests.length : kept) : visibleRequests.length;
  all.hidden = kept <= 12;
  all.textContent = reqShowAll ? "Show fewer" : `Show all (${kept})`;
  $("req-wrap").classList.toggle("all", reqShowAll);
  // Forge: a Clear the engine refused says so here, beside the totals it did not reset.
  const totalsLine = renderTotals(totals);
  const clearNote = lastMetrics && lastMetrics.clear_error
    ? `${totalsLine ? " · " : ""}totals not reset: ${lastMetrics.clear_error}` : "";
  $("req-totals").textContent = totalsLine + clearNote;
  renderStats(eng, hw, st, h, visibleRequests, totals, forge, ups, totalsReset, batchDrafts);
}

// Forge (F4): the buttons repaint the last document with the cutoff the page already holds; they never
// re-read a document's since, so a Clear the last document refused (clear_error) does not bring rows back.
$("req-all").addEventListener("click", () => { reqShowAll = !reqShowAll; if (lastMetrics) paint(lastMetrics); });
// Forge: Strata's Clear hides the rows already shown and POSTs metrics/reset so the
// totals start again (our patch db4d3018c). This panel has no server of its own, so the
// host does the reset — for a Strata engine against the /metrics base it already polls,
// for a llama.cpp engine the rings behind the shaped document — and answers with a fresh
// reading, which repaints the page. A reset the engine refused comes back as clear_error.
// F4: the rows vanish now, before any document; pendingClear keeps them hidden until a document confirms it.
$("req-clear").addEventListener("click", () => {
  const rows = lastMetrics && Array.isArray(lastMetrics.requests) ? lastMetrics.requests : [];
  pendingClear = rows.length ? Math.max(...rows.map((r) => r.time)) : Date.now() / 1000;
  reqClearedAfter = Math.max(reqClearedAfter ?? -Infinity, pendingClear);
  if (lastMetrics) paint(lastMetrics);
  vscode.postMessage({type: "monitorClear"});
});
