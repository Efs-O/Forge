// Vendored from Strata (github.com/Niko1221/Strata, MIT License), serve/web/app.js
// at commit afcf3746a0613eb5c21c422ba0ca864ba08fb15b. Copied as JavaScript.
// Every change from the original is marked "Forge:" and listed in README.md.
"use strict";

// ------------------------------------------------------------------ helpers
const $ = (id) => document.getElementById(id);
// Forge: SPRITE is empty, so icon() emits `<use href="#i-…">` and resolves
// against the sprite inlined in this document (an external `<use href>` across
// the webview origin is unreliable).
const SPRITE = "";
const icon = (name, cls = "st-icon") => name === "forge"
  ? `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="1.5" fill="currentColor"/><rect x="9" y="4" width="1.5" height="3" rx="0.5" fill="currentColor"/><rect x="13.5" y="4" width="1.5" height="3" rx="0.5" fill="currentColor"/><rect x="9" y="17" width="1.5" height="3" rx="0.5" fill="currentColor"/><rect x="13.5" y="17" width="1.5" height="3" rx="0.5" fill="currentColor"/><rect x="4" y="9" width="3" height="1.5" rx="0.5" fill="currentColor"/><rect x="4" y="13.5" width="3" height="1.5" rx="0.5" fill="currentColor"/><rect x="17" y="9" width="3" height="1.5" rx="0.5" fill="currentColor"/><rect x="17" y="13.5" width="3" height="1.5" rx="0.5" fill="currentColor"/></svg>`
  : name === "close" ? `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`
  : `<svg class="${cls}" aria-hidden="true"><use href="${SPRITE}#i-${name}"/></svg>`;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c]));
const fmt = (n, d = 0) => (n == null || Number.isNaN(n) ? "–" : Number(n).toLocaleString(undefined, {maximumFractionDigits: d, minimumFractionDigits: d}));
const kfmt = (n) => (n == null ? "–" : n >= 1000 ? `${fmt(n / 1000, n >= 10000 ? 0 : 1)}k` : fmt(n));
// a context size: 32768 -> "32K" (powers of two), else like kfmt
const ctxfmt = (n) => (n && n % 1024 === 0 ? `${fmt(n / 1024)}K` : kfmt(n));
const gb = (b, d = 1) => (b == null ? "–" : fmt(b / 1073741824, d));   // memory: binary GB, as Windows shows it

// Forge: the panel has no localStorage. `store` keeps the same keys and the same
// call shape, but persists through the webview's own state, which VS Code keeps
// for the panel (so a card layout survives closing and reopening the tab).
const vscode = acquireVsCodeApi();
const state = () => ({...(vscode.getState() || {})});
const store = {
  get(k, d) { const s = state(); return Object.hasOwn(s, k) ? s[k] : d; },
  set(k, v) { const s = state(); s[k] = v; vscode.setState(s); return true; },
};

// ------------------------------------------------------------------ Monitor
const METRICS = [
  {key: "speed", label: "Speed", icon: "gauge", unit: "t/s", series: "tok_s"},
  {key: "gpu", label: "GPU load", icon: "gpu", unit: "%", series: "gpu_util", max: 100},
  {key: "vram", label: "VRAM", icon: "layers", unit: "GB", series: "gpu_mem_used"},
  {key: "temp", label: "GPU temp", icon: "thermometer", unit: "°C", series: "gpu_temp", tone: "warn"},
  {key: "power", label: "Power", icon: "bolt", unit: "W", series: "gpu_power"},
  {key: "pcie", label: "PCIe", icon: "link", unit: "", series: "gpu_pcie_rx_mb", tone: "info"},
  {key: "cpu", label: "CPU load", icon: "cpu", unit: "%", series: "cpu", max: 100},
  {key: "disk", label: "Disk read", icon: "disk", unit: "MB/s", series: "disk_read_mb", tone: "info"},
];
const metricMarkup = Object.fromEntries(METRICS.map((m) => [m.key, `
  <div class="st-card metric-card" id="${m.key}" data-card-key="${m.key}"><button class="metric-card__hide st-btn st-btn--icon" data-hide-card="${m.key}" aria-label="Hide ${esc(m.label)}" title="Hide ${esc(m.label)}">${icon("close", "st-icon st-icon--sm")}</button><div class="st-metric">
    <span class="st-metric__label" id="ml-${m.key}">${icon(m.icon, "st-icon st-icon--sm")}${esc(m.label)}</span>
    ${m.key === "speed" ? `<div class="speed-values">
      <div><span class="st-metric__value" id="mv-speed">-</span><span class="st-metric__sub" id="ms-speed">Decode</span></div>
      <div class="speed-prefill"><span class="st-metric__value" id="mv-prefill">-</span><span class="st-metric__sub" id="ms-prefill">Prefill</span></div>
    </div>` : `<span class="st-metric__value" id="mv-${m.key}">–</span>
    <span class="st-metric__sub" id="ms-${m.key}"></span>`}
    <svg class="st-metric__spark" id="sp-${m.key}" viewBox="0 0 100 32" preserveAspectRatio="none"${m.tone ? ` data-tone="${m.tone}"` : ""}>
      <path class="area" fill="currentColor" opacity=".12"/><path class="line" fill="none" stroke="currentColor"
      stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>
      ${m.key === "speed" ? `<g id="sp-prefill" class="speed-prefill"><path class="area" fill="currentColor" opacity=".12"/>
        <path class="line" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"
        stroke-linecap="round" vector-effect="non-scaling-stroke"/></g>` : ""}</svg>
  </div></div>`]));

const STAT_CARDS = [
  // Forge (cloud Monitor): the two cloud-only cards; hidden outside the cloud view (setCardHidden).
  {key: "first-token", label: "First token", icon: "clock", spark: true},
  {key: "cost", label: "Cost", icon: "bolt", spark: false},
  {key: "speculation", label: "Speculation", icon: "bolt", spark: true},
  {key: "reuse", label: "Prompt reuse", icon: "layers", spark: true},
  {key: "prefill-time", label: "Prefill time", icon: "clock", spark: true},
  {key: "vram-free", label: "VRAM free", icon: "layers", spark: true},
  {key: "cpu-temp", label: "CPU temp", icon: "thermometer", spark: true},
  {key: "all-power", label: "All GPU power", icon: "bolt", spark: true},
  {key: "session", label: "Session", icon: "clock", spark: false},
  {key: "forge", label: "Forge", icon: "forge", spark: false},
  {key: "ups", label: "UPS", icon: "bolt", spark: false},
];
// Forge (cloud Monitor): first-token and cost start hidden here; the cloud view shows them (setCardHidden).
const statMarkup = Object.fromEntries(STAT_CARDS.map((card) => [card.key, `
  <div class="st-card metric-card stats-card" id="${card.key}" data-card-key="${card.key}"${["all-power", "cpu-temp", "forge", "ups", "first-token", "cost"].includes(card.key) ? " hidden" : ""}>
    <button class="metric-card__hide st-btn st-btn--icon" data-hide-card="${card.key}" aria-label="Hide ${esc(card.label)}" title="Hide ${esc(card.label)}">${icon("close", "st-icon st-icon--sm")}</button>
    <div class="st-metric">
      <span class="st-metric__label" id="sl-${card.key}">
        ${icon(card.icon, "st-icon st-icon--sm")}<span id="slt-${card.key}">${esc(card.label)}</span></span>
      <span class="st-metric__value" id="sv-${card.key}">–</span>
      <span class="st-metric__sub" id="ss-${card.key}"></span>
      ${card.key === "vram-free" ? `<div class="st-progress stats-vram-bar" id="vram-free-progress">
        <div class="st-progress__bar" id="vram-free-bar" style="width:0%"></div></div>` : ""}
      ${card.spark ? `<svg class="st-metric__spark" id="sp-${card.key}" viewBox="0 0 100 32"
        preserveAspectRatio="none">
        <path class="area" fill="currentColor" opacity=".12"/><path class="line" fill="none" stroke="currentColor"
        stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"
        vector-effect="non-scaling-stroke"/></svg>` : ""}
      ${["reuse", "prefill-time"].includes(card.key)
        ? `<div class="stats-graph-note" id="gn-${card.key}" hidden>graph after 2 requests</div>` : ""}
    </div>
  </div>`]));

// One grid for every Monitor card, so a card can be dragged to any position; the rows come from wrapping.
// Forge (cloud Monitor): first-token and cost sit right after Speed; they show only in the cloud view.
const METRIC_CARDS = ["speed", "first-token", "cost", "prefill-time", "reuse", "speculation", "gpu", "vram", "vram-free", "temp",
  "power", "all-power", "pcie", "cpu-temp", "cpu", "disk", "session", "forge", "ups"];
const metricGrid = $("metric-cards");
metricGrid.innerHTML = METRIC_CARDS.map((key) => metricMarkup[key] || statMarkup[key]).join("");
// Forge (2026-12-17): the Context fill card can be hidden with an x like the metric
// cards. It is not a grid card, so METRIC_CARDS (which also orders #metric-cards)
// stays untouched; HIDEABLE_CARDS only widens the saved hidden-card set.
const HIDEABLE_CARDS = [...METRIC_CARDS, "ctx-card"];
const ctxCard = document.querySelector(".ctx-card");
if (ctxCard) {
  if (!ctxCard.id) ctxCard.id = "ctx-card";
  if (!ctxCard.querySelector("[data-hide-card]")) {
    ctxCard.insertAdjacentHTML("afterbegin", `<button class="metric-card__hide st-btn st-btn--icon" data-hide-card="ctx-card" aria-label="Hide Context fill" title="Hide Context fill">${icon("close", "st-icon st-icon--sm")}</button>`);
  }
}
const CARD_ORDER_KEY = "monitor.cardOrder";
// Cards hidden with the x stay hidden across reloads; Reset layout brings them back.
const HIDDEN_CARDS_KEY = "monitor.hiddenCards";
const savedHidden = store.get(HIDDEN_CARDS_KEY, []);
const userHiddenCards = new Set(Array.isArray(savedHidden) ? savedHidden.filter((key) => HIDEABLE_CARDS.includes(key)) : []);
// Forge (2026-12-26): a card the data has not decided yet keeps its markup's hidden state through Reset layout.
for (const key of METRIC_CARDS) { const el = $(key); if (el) el.dataset.metricDataHidden = String(el.hidden); }
for (const key of userHiddenCards) { const el = $(key); if (el) el.hidden = true; }
// Forge (BL-107): the drag placeholder is a grid child with no data-card-key; without
// this filter it lands in the saved order as null and the host drops the whole message.
const cardKeys = () => [...metricGrid.children].filter((card) => card.dataset.cardKey !== undefined).map((card) => card.dataset.cardKey);
function updateResetCardOrder() {
  const hidden = userHiddenCards.size;
  const button = $("reset-card-order");
  button.textContent = hidden ? `Reset layout · ${hidden} icon${hidden === 1 ? "" : "s"} hidden` : "Reset layout";
  button.parentElement.hidden = !hidden && cardKeys().join("\0") === METRIC_CARDS.join("\0");
}
function applySavedCardOrder() {
  const saved = store.get(CARD_ORDER_KEY, null);
  const known = Array.isArray(saved)
    ? saved.filter((key, index, list) => METRIC_CARDS.includes(key) && list.indexOf(key) === index) : [];
  const cards = new Map([...metricGrid.children].map((card) => [card.dataset.cardKey, card]));
  for (const key of [...known, ...METRIC_CARDS.filter((key) => !known.includes(key))]) metricGrid.appendChild(cards.get(key));
  updateResetCardOrder();
}
// Forge (F3, 2026-12-15): the layout also lives in the extension's globalState, so it
// survives closing the panel and a window reload: the host keeps monitor.cardOrder,
// monitor.hiddenCards and monitor.gpu, sends them back on `ready`, and takes every
// change made here. vscode.setState stays as before alongside it.
function currentLayout() {
  return {
    cardOrder: store.get(CARD_ORDER_KEY, null) ?? null,
    hiddenCards: store.get(HIDDEN_CARDS_KEY, null) ?? null,
    gpu: store.get("monitor.gpu", null) ?? null,
  };
}
function postLayout() { vscode.postMessage({type: "monitorLayout", layout: currentLayout()}); }
function saveCardOrder() {
  store.set(CARD_ORDER_KEY, cardKeys());
  updateResetCardOrder();
  postLayout();   // Forge (F3)
}
applySavedCardOrder();
$("reset-card-order").addEventListener("click", () => {
  // Forge: the two localStorage.removeItem calls become store writes, so the
  // card order and the hidden set clear in the webview state instead.
  store.set(CARD_ORDER_KEY, null);
  store.set(HIDDEN_CARDS_KEY, null);
  // Forge (F3): Reset layout clears all three stored keys — the GPU pick too.
  store.set("monitor.gpu", null);
  gpuSelection = "all";
  userHiddenCards.clear();
  for (const key of METRIC_CARDS) {
    const card = metricGrid.querySelector(`[data-card-key="${key}"]`);
    metricGrid.appendChild(card);
    setCardHidden(card, card.dataset.metricDataHidden === "true");   // Forge (cloud Monitor): keeps the cloud rules
  }
  if (ctxCard) ctxCard.hidden = false;   // Forge (2026-12-17): Reset layout unhides Context fill too
  updateResetCardOrder();
  postLayout();   // Forge (F3)
  if (lastMetrics) paint(lastMetrics);   // Forge (F3): repaints with the cutoff the page holds; never re-syncs the since, so a Clear holds
});
const cardPositionLive = $("card-position-live");
let cardDrag = null;
let pendingCardDrag = null;
function startCardDrag(card, event) {
  if (cardDrag) return;
  const rect = card.getBoundingClientRect();
  const placeholder = document.createElement("div");
  placeholder.className = "metric-card-placeholder";
  placeholder.style.width = `${rect.width}px`;
  placeholder.style.height = `${rect.height}px`;
  card.parentNode.insertBefore(placeholder, card);
  cardDrag = {card, placeholder, grid: card.parentNode,
    next: placeholder.nextSibling, x: event.clientX, y: event.clientY, style: card.getAttribute("style")};
  card.classList.add("is-dragging");
  card.style.position = "fixed";
  card.style.left = `${rect.left}px`;
  card.style.top = `${rect.top}px`;
  card.style.width = `${rect.width}px`;
  card.style.height = `${rect.height}px`;
  card.style.zIndex = "10";
  card.setPointerCapture(event.pointerId);
}
function placeCardDrag(event) {
  if (!cardDrag) return;
  const {card, placeholder, grid, x, y} = cardDrag;
  card.style.transform = `translate3d(${event.clientX - x}px, ${event.clientY - y}px, 0)`;
  const target = document.elementFromPoint(event.clientX, event.clientY)?.closest(".metric-card");
  if (!target || target === card || target.parentNode !== grid || target.hidden) return;
  const rect = target.getBoundingClientRect();
  const before = event.clientY < rect.top + rect.height / 2 ||
    (event.clientY <= rect.bottom && event.clientX < rect.left + rect.width / 2);
  grid.insertBefore(placeholder, before ? target : target.nextSibling);
}
function finishCardDrag(event, cancel = false) {
  if (!cardDrag) return;
  const drag = cardDrag;
  cardDrag = null;
  // Released outside the card area (over the state card, say): the card goes back where it was.
  const valid = !cancel && Boolean(document.elementFromPoint(event.clientX, event.clientY)?.closest("#metrics"));
  drag.card.classList.remove("is-dragging");
  if (drag.style === null) drag.card.removeAttribute("style");
  else drag.card.setAttribute("style", drag.style);
  if (valid) {
    drag.grid.insertBefore(drag.card, drag.placeholder);
    saveCardOrder();
  } else if (drag.next?.parentNode === drag.grid) drag.grid.insertBefore(drag.card, drag.next);
  else drag.grid.appendChild(drag.card);
  drag.placeholder.remove();
}
document.addEventListener("pointerdown", (event) => {
  if (event.button !== 0 || !(event.target instanceof Element)) return;
  const card = event.target.closest(".metric-card[data-card-key]");
  if (!card || card.hidden || event.target.closest("button,a,select,input,textarea,[contenteditable='true']")) return;
  const touch = event.pointerType === "touch";
  const pending = {card, event, x: event.clientX, y: event.clientY, timer: null, started: false};
  pendingCardDrag = pending;
  if (touch) pending.timer = setTimeout(() => {
    pending.started = true;
    startCardDrag(card, event);
  }, 250);
});
document.addEventListener("pointermove", (event) => {
  const pending = pendingCardDrag;
  if (pending && !pending.started && Math.hypot(event.clientX - pending.x, event.clientY - pending.y) >= 6) {
    clearTimeout(pending.timer);
    if (event.pointerType !== "touch") { pending.started = true; startCardDrag(pending.card, event); }
    else pendingCardDrag = null;
  }
  if (cardDrag) placeCardDrag(event);
});
document.addEventListener("pointerup", (event) => {
  if (pendingCardDrag) { clearTimeout(pendingCardDrag.timer); pendingCardDrag = null; }
  if (cardDrag) finishCardDrag(event);
});
// Touch: once the press-and-hold has started a drag, the finger must move the card, not scroll the page (the
// browser would take the gesture for a pan and cancel the pointer). Needs a non-passive listener.
document.addEventListener("touchmove", (event) => { if (cardDrag) event.preventDefault(); }, {passive: false});
document.addEventListener("contextmenu", (event) => { if (cardDrag || pendingCardDrag?.started) event.preventDefault(); });
document.addEventListener("pointercancel", (event) => {
  if (pendingCardDrag) { clearTimeout(pendingCardDrag.timer); pendingCardDrag = null; }
  if (cardDrag) finishCardDrag(event, true);
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && cardDrag) { finishCardDrag(event, true); return; }
  if (!event.altKey || !["ArrowLeft", "ArrowRight"].includes(event.key) || !(event.target instanceof Element)) return;
  if (!event.target.closest("[data-hide-card]")) return;
  const card = event.target.closest(".metric-card[data-card-key]");
  if (!card) return;
  const cards = [...card.parentNode.children].filter((candidate) => !candidate.hidden);
  const index = cards.indexOf(card), next = index + (event.key === "ArrowLeft" ? -1 : 1);
  if (next < 0 || next >= cards.length) return;
  event.preventDefault();
  card.parentNode.insertBefore(card, event.key === "ArrowLeft" ? cards[next] : cards[next].nextSibling);
  saveCardOrder();
  const label = card.querySelector(".st-metric__label, [id^='slt-']")?.textContent.trim() || card.dataset.cardKey;
  cardPositionLive.textContent = `Moved ${label} to position ${next + 1} of ${cards.length}`;
});
// Forge (cloud Monitor): a cloud model has no engine to read, so these cards stay hidden
// while the page shows a cloud model (cloudView), whatever the data says.
// Forge (cloud Monitor): Speed and Prompt reuse show in the cloud view (a cloud model's own rows give
// them their figures); the engine-only cards stay hidden there.
// Forge (cloud Monitor): CPU cards stay because they describe the machine as a whole; GPU cards go because the page labels them as the cards running the model.
const CLOUD_HIDDEN_CARDS = ["prefill-time", "speculation", "session", "gpu", "vram", "vram-free", "temp", "power", "all-power", "pcie"];
// Forge (cloud Monitor): the two cloud-only cards show only in the cloud view.
const CLOUD_ONLY_CARDS = ["first-token", "cost"];
let cloudView = false;   // Forge: set by render() from the reading's `cloud` block
function setCardHidden(card, dataHidden) {
  card.dataset.metricDataHidden = String(Boolean(dataHidden));
  const key = card.dataset.cardKey || card.id;
  card.hidden = Boolean(dataHidden) || userHiddenCards.has(key) || (cloudView && CLOUD_HIDDEN_CARDS.includes(key))
    || (!cloudView && CLOUD_ONLY_CARDS.includes(key));   // Forge (cloud Monitor)
}
document.addEventListener("click", (event) => {
  const button = event.target.closest("[data-hide-card]");
  if (!button) return;
  const card = $(button.dataset.hideCard);
  if (!card) return;
  const order = [...document.querySelectorAll(".metric-card")];
  const index = order.indexOf(card);
  if (!("metricDataHidden" in card.dataset)) card.dataset.metricDataHidden = String(card.hidden);
  userHiddenCards.add(button.dataset.hideCard);
  store.set(HIDDEN_CARDS_KEY, [...userHiddenCards]);
  postLayout();   // Forge (F3)
  card.hidden = true;
  updateResetCardOrder();
  const next = order.slice(index + 1).find((candidate) => !candidate.hidden)
    || order.slice(0, index).reverse().find((candidate) => !candidate.hidden);
  if (next) next.querySelector("[data-hide-card]").focus();
});

// `fit`: scale to the series' own range (at least 10 units) instead of from 0, so a temperature moving between
// 25 and 30 degrees is visible rather than a flat line near the top.
// Forge (F10): a `null` sample is a gap (no reading): the line breaks there and each run of readings is its own segment, so a
// missing sample never draws a dip to zero.
function spark(id, values, max, fit) {
  const svg = $(id);
  const raw = values || [];
  if (raw.length < 2) { svg.querySelector(".line").setAttribute("d", ""); svg.querySelector(".area").setAttribute("d", ""); return; }
  // Upstream 6a7c6f82 raised the axis floor from 1e-9 to 1 so an idle counter
  // stops drawing a full-amplitude square wave; keep that floor and add our
  // fit= auto-range, which is what makes cpu-temp readable.
  // Forge (F10): the axis ignores the gaps; a null is never drawn as a zero.
  let bottom = 0, top = Math.max(max || 0, ...raw.filter((x) => x != null), 1);
  const known = fit ? raw.filter((x) => x != null) : [];
  if (known.length) {
    bottom = Math.max(0, Math.min(...known) - 2);
    top = Math.max(Math.max(...known) + 2, bottom + 10);
  }
  // Forge (F10): each run of readings between two gaps is its own segment.
  const runs = [];
  let run = [];
  raw.forEach((x, i) => {
    if (x == null) { if (run.length) runs.push(run); run = []; return; }
    run.push([(i / (raw.length - 1)) * 100, 30 - (Math.max(0, x - bottom) / (top - bottom)) * 26]);
  });
  if (run.length) runs.push(run);
  const seg = (points) => points.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(2)},${p[1].toFixed(2)}`).join("");
  const line = runs.map(seg).join("");
  const area = runs.map((points) => {
    const first = points[0][0].toFixed(2), last = points[points.length - 1][0].toFixed(2);
    return `${seg(points)}L${last},32L${first},32Z`;
  }).join("");
  svg.querySelector(".line").setAttribute("d", line);
  svg.querySelector(".area").setAttribute("d", area);
}
function setMetric(key, value, unit, sub, options = {}) {
  $(`mv-${key}`).innerHTML = value == null ? "–" : `${esc(value)}${unit ? `<small>${esc(unit)}</small>` : ""}`;
  $(`ms-${key}`).textContent = sub || "";
  $(`ms-${key}`).title = "";
  const card = $(key);   // "prefill" is a value inside the Speed card, not a card of its own
  if (card) setCardHidden(card, options.hidden);
}

function setStat(key, value, unit, sub, values, max, options = {}) {
  $(`sv-${key}`).innerHTML = options.mutedValue
    ? `<span class="stats-empty-value">${esc(options.mutedValue)}</span>`
    : value == null ? "–" : `${esc(value)}${unit ? `<small>${esc(unit)}</small>` : ""}`;
  $(`ss-${key}`).textContent = sub || "";
  $(`ss-${key}`).title = options.subTitle || "";
  $(`sl-${key}`).title = options.title || "";
  const card = $(key);
  setCardHidden(card, options.hidden);
  card.title = options.cardTitle || "";
  if (options.tone) card.dataset.tone = options.tone; else delete card.dataset.tone;
  if (key === "vram-free") {
    const progress = $("vram-free-progress");
    const bar = $("vram-free-bar");
    if (options.tone) progress.dataset.tone = options.tone; else delete progress.dataset.tone;
    bar.style.width = `${options.ratio == null ? 0 : Math.max(0, Math.min(100, options.ratio))}%`;
  }
  if (values !== undefined) {
    spark(`sp-${key}`, values, max, key === "cpu-temp");
    if (key === "reuse" || key === "prefill-time") {
      const graph = $(`sp-${key}`), note = $(`gn-${key}`);
      if (options.graphState === "unreported") {
        graph.hidden = true;
        note.hidden = true;
      } else {
        const waiting = options.graphState === "waiting" || values.length < 2;
        graph.hidden = waiting;
        note.hidden = !waiting;
      }
    }
  }
}
const pct = (part, whole) => Number.isFinite(part) && Number.isFinite(whole) && whole > 0 ? 100 * part / whole : null;
// Forge (F16): the copy branch is gone; a pair with no value is left out, as before.
function facts(el, rows) {
  el.innerHTML = rows.filter((r) => r[1] != null && r[1] !== "").map(([k, v]) =>
    `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("");
}

