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
  if (lastMetrics) render(lastMetrics);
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
  else document.querySelector('.st-tab[data-tab="monitor"]')?.focus();
});

// `fit`: scale to the series' own range (at least 10 units) instead of from 0, so a temperature moving between
// 25 and 30 degrees is visible rather than a flat line near the top.
function spark(id, values, max, fit) {
  const svg = $(id);
  const v = (values || []).map((x) => (x == null ? 0 : x));
  if (v.length < 2) { svg.querySelector(".line").setAttribute("d", ""); svg.querySelector(".area").setAttribute("d", ""); return; }
  // Upstream 6a7c6f82 raised the axis floor from 1e-9 to 1 so an idle counter
  // stops drawing a full-amplitude square wave; keep that floor and add our
  // fit= auto-range, which is what makes cpu-temp readable.
  let bottom = 0, top = Math.max(max || 0, ...v, 1);
  const known = fit ? (values || []).filter((x) => x != null) : [];
  if (known.length) {
    bottom = Math.max(0, Math.min(...known) - 2);
    top = Math.max(Math.max(...known) + 2, bottom + 10);
  }
  const pts = v.map((x, i) => [(i / (v.length - 1)) * 100, 30 - (Math.max(0, x - bottom) / (top - bottom)) * 26]);
  const line = pts.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(2)},${p[1].toFixed(2)}`).join("");
  svg.querySelector(".line").setAttribute("d", line);
  svg.querySelector(".area").setAttribute("d", `${line}L100,32L0,32Z`);
}
function setMetric(key, value, unit, sub, options = {}) {
  $(`mv-${key}`).innerHTML = value == null ? "–" : `${esc(value)}${unit ? `<small>${esc(unit)}</small>` : ""}`;
  $(`ms-${key}`).textContent = sub || "";
  $(`ms-${key}`).title = "";
  const card = $(key);   // "prefill" is a value inside the Speed card, not a card of its own
  if (card) setCardHidden(card, options.hidden);
}

let gpuSelection = String(store.get("monitor.gpu", "all"));
let gpuSelectorSignature = "";
function updateGpuSelector(hw, st) {
  const engineCards = (Array.isArray(hw.gpus) ? hw.gpus : []).map((g) => ({...g, inModel: true}));
  const otherCards = (Array.isArray(hw.other_gpus) ? hw.other_gpus : []).map((g) => ({...g, inModel: false}));
  const cards = [...engineCards, ...otherCards];
  const indexes = cards.map((g) => String(g.index));
  if (gpuSelection !== "all" && !indexes.includes(gpuSelection)) {
    gpuSelection = "all";
    store.set("monitor.gpu", gpuSelection);
  }
  const multiple = cards.length > 1;
  const buttonsMode = cards.length <= 6;
  const seg = $("gpu-seg"), selectWrap = $("gpu-select-wrap"), select = $("gpu-select"), selector = $("gpu-selector");
  selector.hidden = !multiple;
  $("gpu-seg-label").hidden = !multiple || !buttonsMode;
  seg.hidden = !multiple || !buttonsMode;
  selectWrap.hidden = !multiple || buttonsMode;
  const splitNames = typeof st.gpu_name === "string" ? st.gpu_name.split(" + ") : [];
  const engineNames = splitNames.length === engineCards.length ? splitNames : [];
  const otherNames = Array.isArray(st.other_gpu_names) ? st.other_gpu_names : [];
  const names = [...engineCards.map((_, i) => engineNames[i] || ""),
    ...otherCards.map((_, i) => otherNames[i] || "")];
  const signature = JSON.stringify([buttonsMode, indexes, names, engineCards.length]);
  if (signature !== gpuSelectorSignature) {
    gpuSelectorSignature = signature;
    const options = [{value: "all", label: "All", card: null},
      ...cards.map((card, i) => ({value: String(card.index), label: `GPU ${card.index}`, card, name: names[i]}))];
    const optionTitle = (option) => !option.card ? "" : option.card.inModel ? option.name || ""
      : `${option.label}${option.name ? ` (${option.name})` : ""} is not in use by the model`;
    if (buttonsMode) {
      seg.replaceChildren();
      for (const option of options) {
        const button = document.createElement("button");
        button.type = "button";
        button.setAttribute("role", "radio");
        button.dataset.value = option.value;
        button.appendChild(document.createTextNode(option.label));
        if (option.card && !option.card.inModel) {
          const marker = document.createElement("span");
          marker.className = "gpu-seg__other";
          marker.setAttribute("aria-hidden", "true");
          marker.textContent = " (not in use)";
          button.appendChild(marker);
        }
        button.title = optionTitle(option);
        seg.appendChild(button);
      }
    } else {
      select.replaceChildren();
      for (const option of options) {
        const el = document.createElement("option");
        el.value = option.value;
        el.textContent = `${option.label}${option.card && !option.card.inModel ? " (not in use)" : ""}`;
        el.title = optionTitle(option);
        select.appendChild(el);
      }
    }
  }
  for (const button of seg.querySelectorAll('[role="radio"]')) {
    button.setAttribute("aria-checked", String(button.dataset.value === gpuSelection));
  }
  select.value = gpuSelection;
  return {cards, engineCards, otherCards, indexes, names};
}
function setGpuSelection(value, refocus = false) {
  gpuSelection = value;
  store.set("monitor.gpu", gpuSelection);
  postLayout();   // Forge (F3)
  if (lastMetrics) render(lastMetrics);
  if (refocus) {
    const button = [...$("gpu-seg").querySelectorAll('[role="radio"]')]
      .find((el) => el.dataset.value === gpuSelection);
    if (button) button.focus();
  }
}
$("gpu-seg").addEventListener("click", (event) => {
  const button = event.target.closest('[role="radio"]');
  if (button) setGpuSelection(button.dataset.value, true);
});
$("gpu-seg").addEventListener("keydown", (event) => {
  if (!["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp"].includes(event.key)) return;
  const buttons = [...$("gpu-seg").querySelectorAll('[role="radio"]')];
  if (!buttons.length) return;
  event.preventDefault();
  const current = buttons.findIndex((button) => button === document.activeElement);
  const from = current < 0 ? Math.max(0, buttons.findIndex((button) => button.dataset.value === gpuSelection)) : current;
  const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1;
  const next = buttons[(from + step + buttons.length) % buttons.length];
  setGpuSelection(next.dataset.value, true);
});
$("gpu-select").addEventListener("change", (event) => setGpuSelection(event.target.value));

// Forge (F3, 2026-12-15): apply the layout the extension host kept in globalState —
// sent on `ready`, so a closed panel or a window reload comes back with the owner's
// card order, hidden cards and GPU pick. The values go through the same store keys a
// local change writes, so vscode.setState keeps the copy too. The host already has
// these values, so this does not post a layout back.
function applyLayout(layout) {
  if (!layout) return;
  const savedOrder = Array.isArray(layout.cardOrder)
    ? layout.cardOrder.filter((key, index, list) => METRIC_CARDS.includes(key) && list.indexOf(key) === index) : [];
  const hidden = Array.isArray(layout.hiddenCards) ? layout.hiddenCards.filter((key) => HIDEABLE_CARDS.includes(key)) : [];
  store.set(CARD_ORDER_KEY, savedOrder.length ? savedOrder : null);
  userHiddenCards.clear();
  for (const key of hidden) userHiddenCards.add(key);
  store.set(HIDDEN_CARDS_KEY, hidden.length ? [...userHiddenCards] : null);
  for (const key of METRIC_CARDS) {
    const el = $(key);
    if (!el) continue;
    // A card the data has not decided yet keeps its markup's own hidden state.
    if (userHiddenCards.has(key)) el.hidden = true;
    else if (el.dataset.metricDataHidden !== undefined) setCardHidden(el, el.dataset.metricDataHidden === "true");   // Forge (cloud Monitor)
  }
  // Forge (2026-12-17): the Context fill card follows the same hidden set, but is
  // never part of #metric-cards or the card order.
  if (ctxCard) ctxCard.hidden = userHiddenCards.has("ctx-card");
  const cards = new Map([...metricGrid.children].map((el) => [el.dataset.cardKey, el]));
  for (const key of [...savedOrder, ...METRIC_CARDS.filter((key) => !savedOrder.includes(key))]) {
    const el = cards.get(key);
    if (el) metricGrid.appendChild(el);
  }
  gpuSelection = typeof layout.gpu === "string" ? layout.gpu : "all";
  store.set("monitor.gpu", gpuSelection);
  updateResetCardOrder();
  if (lastMetrics) render(lastMetrics);
}

// Forge (F4, 2026-12-15): the header names the model and port the panel is showing,
// and a picker lists every loaded monitorable model plus "Follow active". The host sends
// a `monitorModels` message (every loaded monitorable entry, the current pick, and what
// is shown); a pick goes back as `pick` (a model name, or null for "Follow active"). The
// controls are built here so the panel's markup file stays as it shipped.
// Forge (2026-12-16): the shown line is a small status line — a ready dot (green/yellow
// from monitor.css) then the label, with "not ready" as the element's title instead of
// trailing text — shown only when no model is listed but one is shown. With 1+ models
// (2026-12-23; it was 2+, so the name shrank to this grey line with one engine running),
// the button-only segmented picker (#model-picker) replaces it and highlights the shown
// model directly in green (ready) or yellow (not ready).
const modelShown = document.createElement("span");
modelShown.id = "model-shown";
modelShown.className = "muted model-shown";
modelShown.style.marginLeft = "10px";
modelShown.hidden = true;
const modelShownDot = document.createElement("span");
modelShownDot.className = "model-shown__dot";
modelShownDot.setAttribute("aria-hidden", "true");
const modelShownLabel = document.createElement("span");
modelShown.append(modelShownDot, modelShownLabel);
const modelPickerWrap = document.createElement("span");
modelPickerWrap.className = "gpu-select-wrap model-picker-wrap";
modelPickerWrap.hidden = true;
const modelSeg = document.createElement("div");
modelSeg.id = "model-picker";
modelSeg.className = "seg gpu-seg model-seg";
modelSeg.setAttribute("role", "radiogroup");
modelSeg.setAttribute("aria-label", "Model to show");
modelPickerWrap.append(modelSeg);
document.querySelector(".st-header")?.append(modelShown, modelPickerWrap);
let modelPick = "";
let modelPickerSignature = "";
let lastShownModelName = null;
// Forge: one path for every pick — the optimistic marking like `setGpuSelection`, then
// the message contract the host already reads ({type:"pick", model: name | null}).
function setModelPick(value) {
  modelPick = value;
  for (const button of modelSeg.querySelectorAll('[role="radio"]')) {
    button.setAttribute("aria-checked", String(button.dataset.value === value));
  }
  vscode.postMessage({type: "pick", model: value === "" ? null : value});
}
modelSeg.addEventListener("click", (event) => {
  const button = event.target.closest('[role="radio"]');
  if (button) setModelPick(button.dataset.value);
});
modelSeg.addEventListener("keydown", (event) => {
  if (!["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp"].includes(event.key)) return;
  const buttons = [...modelSeg.querySelectorAll('[role="radio"]')];
  if (!buttons.length) return;
  event.preventDefault();
  const current = buttons.findIndex((button) => button === document.activeElement);
  const from = current < 0 ? Math.max(0, buttons.findIndex((button) => button.dataset.value === modelPick)) : current;
  const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1;
  const next = buttons[(from + step + buttons.length) % buttons.length];
  setModelPick(next.dataset.value);
  next.focus();
});
// Forge: the port is appended once — a displayName that already ends with ":<port>"
// keeps its own ending instead of gaining a second copy ("… :8093 :8093").
const modelLabel = (entry) => {
  const name = String(entry.displayName ?? "").trim();
  if (entry.port == null) return name;
  const suffix = `:${entry.port}`;
  return name.endsWith(suffix) ? name : `${name} ${suffix}`;
};
function renderModels(data) {
  const shown = data && data.shown;
  const nextShown = shown && typeof shown.name === "string" ? shown.name : null;
  if (nextShown !== lastShownModelName) {
    lastShownModelName = nextShown;
    reqClearedAfter = reqClearedByModel.get(nextShown) ?? null;
    lastMetrics = null;   // the previous model's reading: a Clear before the next one must not use its rows
    monitorLanes = [];
    laneLetters.clear();
  }
  const models = Array.isArray(data && data.models) ? data.models : [];
  modelPick = typeof (data && data.picked) === "string" ? data.picked : "";
  const showPicker = models.length >= 1;
  modelPickerWrap.hidden = !showPicker;
  modelShown.hidden = showPicker || !shown;
  if (shown) {
    modelShownLabel.textContent = modelLabel(shown);
    modelShown.dataset.tone = shown.ready ? "ok" : "warn";
    modelShown.title = shown.ready ? "" : "not ready";
  }
  if (!showPicker) return;
  const signature = JSON.stringify(models.map((m) => [m.name, m.displayName, m.port, m.ready]));
  if (signature !== modelPickerSignature) {
    modelPickerSignature = signature;
    modelSeg.replaceChildren();
    const follow = document.createElement("button");
    follow.type = "button";
    follow.setAttribute("role", "radio");
    follow.dataset.value = "";
    follow.textContent = "Follow active";
    modelSeg.appendChild(follow);
    for (const model of models) {
      const button = document.createElement("button");
      button.type = "button";
      button.setAttribute("role", "radio");
      button.dataset.value = model.name;
      button.textContent = modelLabel(model);
      modelSeg.appendChild(button);
    }
  }
  const readyByName = new Map(models.map((m) => [m.name, Boolean(m.ready)]));
  for (const button of modelSeg.querySelectorAll('[role="radio"]')) {
    const val = button.dataset.value;
    button.setAttribute("aria-checked", String(val === modelPick));
    if (val === "") {
      delete button.dataset.shown;
      button.title = "";
    } else if (shown && val === shown.name) {
      button.dataset.shown = shown.ready ? "ok" : "not-ready";
      button.title = shown.ready ? "" : "not ready";
    } else {
      delete button.dataset.shown;
      button.title = readyByName.get(val) ? "" : "not ready";
    }
  }
}

function gpuMetricData(hw, h, selector) {
  const cards = selector.cards;
  const selected = cards.length > 1 && gpuSelection !== "all"
    ? cards.find((g) => String(g.index) === gpuSelection) : null;
  if (!selected) return {hw, history: h, cards, engineCards: selector.engineCards,
    otherCards: selector.otherCards, selected: null, names: selector.names};
  const history = h.gpus && h.gpus[gpuSelection] ? h.gpus[gpuSelection] : {};
  return {
    hw: {...hw, gpu_util: selected.util, gpu_mem_used: selected.mem_used, gpu_mem_total: selected.mem_total,
      gpu_temp: selected.temp, gpu_power: selected.power, gpu_power_limit: selected.power_limit,
      gpu_pcie_rx_mb: selected.pcie_rx_mb, gpu_pcie_tx_mb: selected.pcie_tx_mb,
      gpu_pcie_gen: selected.pcie_gen, gpu_pcie_gen_max: selected.pcie_gen_max,
      gpu_pcie_width: selected.pcie_width},
    history, cards, engineCards: selector.engineCards, otherCards: selector.otherCards,
    selected, names: selector.names,
  };
}

// A one-line summary of a reading over several cards (the tightest or the highest); `title` lists every card.
function perCardLine(cards, value, format, options = {}) {
  const rows = cards.map((card) => ({card, score: value(card), text: `GPU ${card.index} ${format(card)}`}));
  const full = rows.map((row) => row.text).join(" · ");
  if (cards.length === 1) return {text: full, title: full};
  if (options.summary === "tightest") {
    const tightest = rows.filter((row) => Number.isFinite(row.score)).reduce(
      (best, row) => !best || row.score < best.score ? row : best, null);
    return {text: tightest ? `${cards.length} cards · GPU ${tightest.card.index} tightest` : `${cards.length} cards`,
      title: full};
  }
  const highest = rows.filter((row) => Number.isFinite(row.score)).reduce(
    (best, row) => !best || row.score > best.score ? row : best, null);
  const count = `${cards.length} ${options.countLabel || "cards"}`;
  return {text: highest ? `${count} · max ${format(highest.card)} on GPU ${highest.card.index}` : count, title: full};
}

function allGpuLine(engineCards, otherCards, value, format) {
  const rows = [...engineCards, ...otherCards].map((card) => ({card,
    text: `GPU ${card.index} ${format(card)}${card.inModel ? "" : " (not in use)"}`}));
  const details = rows.map((row) => row.text).join(" · ");
  if (engineCards.length + otherCards.length <= 3) return {text: details, title: ""};
  const summary = perCardLine(engineCards, value, format, {countLabel: "cards in use"});
  return {text: `${summary.text}${otherCards.length ? ` · ${otherCards.length} not in use` : ""}`,
    title: details};
}

// ------------------------------------------------------------------ the data
// Forge: Strata polls GET /metrics here. This panel has no server of its own: the
// extension host sends the same JSON as a `monitorMetrics` message, and the page
// calls the same render path. `lastMetrics`, `reqShowAll` and `reqClearedAfter`
// are the bookkeeping the render and the buttons need; the fetch, the 401/API-key
// path, the load/unload hold (metricsHold/metricsAgree), the retry counter and the
// MCP tick are not part of this page, so they are gone.
let lastMetrics = null;
let reqShowAll = false;   // the Monitor's request table: the last 12, or every one the server keeps (issue #35)
let reqClearedAfter = null;
// Forge: the Clear cutoff of each model, by name. Strata keeps sending the rows a Clear hid,
// so a cutoff dropped on a model switch would bring them back on switching back.
const reqClearedByModel = new Map();

function render(m) {
  // Forge: when the host has no reading for the model being shown it sends {error}, and
  // the state row says why instead of leaving an empty dashboard to be guessed at.
  if (typeof m.error === "string" && m.error) {
    $("state-label").textContent = m.error;
    $("state-detail").textContent = "";
    return;
  }
  const live = m.live || {}, hw = m.hardware || {}, st = m.hardware_static || {}, eng = m.engine || {}, h = m.history || {};
  const last = (m.requests || [])[0];
  // Forge: the chats ("lanes") the client named in X-Strata-Lane, as /metrics lists
  // them: each one's kept drafts and speed. An older server sends no `lanes`, and the
  // page then stays exactly as it was. Letters go out first, so every part of this
  // reading that shows a chat shows the same one.
  monitorLanes = Array.isArray(m.lanes) ? m.lanes : [];
  assignLaneLetters();
  // Forge (cloud Monitor): the cloud block decides the view before the cards are filled,
  // so the llama-only cards are hidden in the same pass that would otherwise show them.
  cloudView = Boolean(m.cloud);
  renderCloud(m.cloud);
  renderTableHead();   // Forge (cloud Monitor): the table's header follows the view
  renderMonitor(live, hw, st, eng, h, last, m.requests || [],
    m.monitor_totals || m.totals, m.requests_kept, m.forge, m.ups, m.monitor_totals_reset, m.batch_drafts);
  renderCloudCards(m.cloud, m.requests || []);   // Forge (cloud Monitor)
  renderConvCache(m.conversation_cache);
  // Forge: the Context fill card is llama-only; the user's own hide still applies.
  if (ctxCard) ctxCard.hidden = userHiddenCards.has("ctx-card") || cloudView;
}

// Forge (cloud Monitor): the cloud card shows what the host measured for one cloud model.
// Tok/s includes network time, so it compares cloud models with each other, not with a
// local engine. A figure the host could not measure shows a dash, never 0.
function renderCloud(cloud) {
  const card = $("cloud-card");
  card.hidden = !cloud;
  if (!cloud) return;
  const dash = (value, format) => (value == null || !Number.isFinite(value) ? "–" : format(value));
  $("cloud-provider").textContent = cloud.provider;
  $("cloud-sum").textContent = `${fmt(cloud.requestsToday)} today · ${fmt(cloud.chatsRunning)} running`;
  // Forge (cloud Monitor): Tok/s, first token, prompt reuse and cost have their own cards now.
  facts($("cloud-facts"), [
    ["Reasoning tokens (last)", dash(cloud.reasoningTokens.last, (v) => fmt(v)), null],
    ["Requests today", fmt(cloud.requestsToday), null],
    ["Chats running", fmt(cloud.chatsRunning), null],
  ]);
  $("cloud-note").textContent = "Tok/s includes network time: compare cloud models with each other, not with a local engine.";
}

// Forge (cloud Monitor): a dollar figure with four decimals, or a dash when none was reported.
function money(value) {
  return value == null || !Number.isFinite(value) ? "–" : `$${value.toFixed(4)}`;
}

// Forge (cloud Monitor): the First token and Cost cards. Their figures come from the cloud block,
// and the First token sparkline from the shown rows (oldest first). Outside the cloud view they
// carry no figure, and setCardHidden keeps them hidden.
function renderCloudCards(cloud, requests) {
  const rows = requests.filter((row) => reqClearedAfter == null || row.time > reqClearedAfter);
  const ttft = cloud ? cloud.ttftMs : null;
  const firstTokens = cloud ? rows.slice().reverse().map((row) => row.first_engine_token_s)
    .filter((value) => Number.isFinite(value)) : [];
  setStat("first-token", ttft && ttft.last != null ? fmt(ttft.last / 1000, 2) : null, "s",
    ttft && ttft.avg10 != null ? `avg ${fmt(ttft.avg10 / 1000, 2)} s` : "avg –", firstTokens, undefined);
  const cost = cloud ? cloud.costUsd : null;
  setStat("cost", cost ? money(cost.last) : null, "", cost ? `today ${money(cost.today)}` : "");
}

// Forge (cloud Monitor): the request table's header. The page's own header is kept as shipped and
// the cloud view swaps in its ten columns; a view switch re-renders it, a same-view reading does not.
const LOCAL_TABLE_HEAD = $("req-wrap").querySelector("thead").innerHTML;
const CLOUD_TABLE_HEAD = `<tr><th>Time</th><th>Status</th><th class="num">Prompt</th><th class="num">Reused</th>` +
  `<th class="num">Output</th><th class="num">Tok/s</th><th class="num">First token</th>` +
  `<th class="num" title="Share of the prompt the provider's cache served">Cache hit</th>` +
  `<th class="num">Cost</th><th class="num">Duration</th></tr>`;
function renderTableHead() {
  const head = $("req-wrap").querySelector("thead");
  const view = cloudView ? "cloud" : "local";
  if (head.dataset.view === view) return;
  head.innerHTML = cloudView ? CLOUD_TABLE_HEAD : LOCAL_TABLE_HEAD;
  head.dataset.view = view;
}
// Forge (cloud Monitor): one cloud-view row: the ten columns of CLOUD_TABLE_HEAD, in order.
function cloudRowMarkup(r) {
  const [cls, text] = FINISH_BADGE[r.finish] || ["", r.finish || "–"];
  const t = new Date(r.time * 1000).toLocaleTimeString([], {hour: "2-digit", minute: "2-digit", second: "2-digit"});
  const hit = r.hit_rate == null ? "–" : `${(r.hit_rate * 100).toFixed(1)}%`;
  return `<tr><td>${esc(t)}</td><td><span class="st-badge ${cls}">${esc(text)}</span></td>` +
    `<td class="num">${fmt(r.prompt_tokens)}</td><td class="num">${fmt(r.reused)}</td>` +
    `<td class="num">${fmt(r.output_tokens)}</td><td class="num">${fmt(r.decode_tok_s, 1)}</td>` +
    `<td class="num">${fmt(r.first_engine_token_s, 2)}</td><td class="num">${hit}</td>` +
    `<td class="num">${money(r.cost_usd)}</td><td class="num">${fmt(r.duration_s, 1)} s</td></tr>`;
}
// Forge (cloud Monitor): how each finished-request word shows in the table's Status column: [class, text].
const FINISH_BADGE = {stop: ["", "Done"], length: ["", "Max tokens"], cancel: ["st-badge--queued", "Stopped"],
  disconnect: ["st-badge--queued", "Closed"], error: ["st-badge--error", "Error"],
  timeout: ["st-badge--queued", "Timeout"]};

window.addEventListener("message", (event) => {
  const data = event.data;
  if (!data) return;
  if (data.type === "monitorMetrics" && data.metrics) {
    lastMetrics = data.metrics;
    render(lastMetrics);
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
  const pSpeed = t.prompt_ms > 0 && read > 0 ? ` at ${fmt(read / (t.prompt_ms / 1000))} tok/s` : "";
  // Forge (cloud Monitor): the same run average as the Speed card, over the output whose decode time counts.
  const decodeOutput = decodeOutputTokens(t);
  const oSpeed = t.decode_ms > 0 && decodeOutput > 0 ? ` at ${fmt(decodeOutput / (t.decode_ms / 1000), 1)} tok/s` : "";
  // Forge (cloud Monitor): the request count reads "1 request" for one.
  return `${lead} · ${fmt(read)} prompt tokens read${pSpeed} (${fmt(t.reused)} reused) · ` +
         `${fmt(t.output_tokens)} written${oSpeed}`;
}
// Forge: the chats ("lanes") the client named in X-Strata-Lane, newest first, one
// object per chat. `render` fills it from each reading.
let monitorLanes = [];
// Forge: a chat is shown by a letter, never by its title: the titles are long, and
// listing every chat the server has ever seen under a card read as clutter. A, B ...
// in the order the page first sees a chat, then A2, B2 ... A chat keeps its letter
// while it is current — still generating or reading, or its `last` is under ten
// minutes old — and when it stops being current the letter goes back in the pool for
// the next new chat.
const LANE_CURRENT_S = 600;
const laneLetters = new Map();          // chat name -> {letter, slot}, in slot order
const LANE_TAG_COLORS = 6;              // lane-tag--0 .. --5, from the page's own tokens
const laneIsCurrent = (l) => l.state === "generating" || l.state === "reading"
  || (Number.isFinite(Number(l.last)) && Date.now() / 1000 - Number(l.last) < LANE_CURRENT_S);
const laneSlotLetter = (slot) => slot < 26
  ? String.fromCharCode(65 + slot) : `${String.fromCharCode(65 + (slot % 26))}${Math.floor(slot / 26) + 1}`;
const laneLetterSlot = (letter) => (Number(letter.slice(1)) || 1) * 26 - 26 + (letter.charCodeAt(0) - 65);
const laneTagClass = (letter) => `lane-tag lane-tag--${laneLetterSlot(letter) % LANE_TAG_COLORS}`;
const laneLetterFor = (name) => (typeof name === "string" && laneLetters.has(name) ? laneLetters.get(name).letter : null);
function assignLaneLetters() {
  for (const name of [...laneLetters.keys()]) {
    if (!monitorLanes.some((l) => l.lane === name && laneIsCurrent(l))) laneLetters.delete(name);
  }
  const used = new Set([...laneLetters.values()].map((e) => e.slot));
  for (const l of monitorLanes) {
    if (typeof l.lane !== "string" || !l.lane || laneLetters.has(l.lane) || !laneIsCurrent(l)) continue;
    let slot = 0;
    while (used.has(slot)) slot++;
    used.add(slot);
    laneLetters.set(l.lane, {letter: laneSlotLetter(slot), slot});
  }
}
// Forge: the one line above the request table: each current chat that has drafts, in
// letter order, as its kept share. Each chat is its own .lane-entry, spaced by CSS, and
// its letter is the same coloured tag the rows use. While two or more chats are
// generating, each entry carries that chat's own speed too. Every entry also shows the
// chat's average decode speed over its finished requests (when the server sent one), and
// its tooltip gives the request count, tokens written and that average. Hidden below two
// current chats. Only the letter and fmt's numbers go into the HTML, all made here, so
// nothing the server sent is written unescaped.
function laneAvgPart(lane) {
  const avg = Number(lane.decode_tok_s);
  return Number.isFinite(avg) && avg > 0 ? ` · avg ${fmt(avg, 1)} t/s` : "";
}
function laneTitle(lane) {
  return `${fmt(Number(lane.requests))} ${requestWord(Number(lane.requests))} · ${fmt(Number(lane.output_tokens))} tokens written · `
    + `average decode ${fmt(Number(lane.decode_tok_s), 1)} tok/s`;
}
function renderLaneLine() {
  const line = $("lane-line");
  const current = monitorLanes
    .filter((l) => typeof l.lane === "string" && laneLetters.has(l.lane))
    .map((l) => ({lane: l, ...laneLetters.get(l.lane)}))
    .sort((a, b) => a.slot - b.slot);
  const generating = monitorLanes.filter((l) => l.state === "generating" && l.tok_s != null).length;
  const parts = current.filter(({lane}) => Number(lane.drafts_offered) > 0).map(({lane, letter}) =>
    `<span class="lane-entry" title="${laneTitle(lane)}"><span class="${laneTagClass(letter)}">${letter}</span> `
    + `${fmt(pct(lane.drafts_accepted, lane.drafts_offered), 1)}%`
    + (generating >= 2 && lane.state === "generating" && lane.tok_s != null ? ` · ${fmt(lane.tok_s, 1)} t/s` : "")
    + laneAvgPart(lane)
    + "</span>");
  if (current.length >= 2 && parts.length > 0) {
    line.hidden = false;
    line.innerHTML = parts.join("");
    return;
  }
  // Forge (F1, 2026-12-15): two or more chats current but none offered drafts — the line
  // shows the letters with "—" for the % instead of hiding itself and letting the table
  // fall back to "parallel". With draft counts the line stays exactly as today.
  if (current.length >= 2) {
    line.hidden = false;
    line.innerHTML = current.map(({lane, letter}) =>
      `<span class="lane-entry" title="${laneTitle(lane)}"><span class="${laneTagClass(letter)}">${letter}</span> —${laneAvgPart(lane)}</span>`).join(" · ");
    return;
  }
  line.hidden = true;
  line.innerHTML = "";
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
// NUT's ups.status words (Network UPS Tools): the primary state leads the card, and whatever else is
// going on with the UPS goes under it.  Unknown words are shown as they come, not swallowed.
const UPS_TOKENS = {
  OL: "On line", OB: "On battery", OFF: "Off", BYB: "Bypass", VRFC: "In simulator", NULL: "No reading",
  LB: "low battery", RB: "replace battery", FSD: "forced shutdown", ALARM: "ALARM", CHRG: "charging",
  DISCHRG: "discharging", OVER: "overloaded", BYPS: "wired bypass", TRIM: "trimming voltage",
  BOOST: "boosting voltage", WAIT: "waiting",
};
const UPS_PRIMARY = ["OFF", "OB", "OL", "BYB", "VRFC", "NULL"];
const UPS_DANGER = ["LB", "RB", "FSD", "ALARM"];
const UPS_WARN = ["CHRG", "DISCHRG", "OVER", "BYPS", "WAIT"];
function upsStateWords(status) {
  const tokens = String(status || "").trim().split(/\s+/).filter(Boolean);
  const primary = tokens.find((t) => UPS_PRIMARY.includes(t)) || "";
  const word = primary ? (UPS_TOKENS[primary] || primary)
    : tokens.length ? (UPS_TOKENS[tokens[0]] || tokens[0]) : "No reading";
  return {primary, word, tokens, label: tokens.map((t) => UPS_TOKENS[t] || t).join(" · ") || "No reading"};
}
// The runtime the UPS predicts, rounded once, in the shape the session card already uses: read as
// hours and minutes separately the two parts could disagree, and 7199 s came out as "1 h 60 min".
const upsDuration = (s) => { const m = Math.round(s / 60);
  return m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}` : m >= 1 ? `${m} min` : "<1 min"; };
function renderStats(eng, hw, st, h, requests, totals, forge, ups, totalsReset, batchDrafts) {
  const cpuTempMissing = hw.cpu_temp == null;
  const cpuTempNotice = cpuTempMissing && st.os === "windows";
  const cpuTempHint = "Run LibreHardwareMonitor with its web server on (Options > Remote Web Server, port 8085), or set STRATA_LHM_URL.";
  setStat("cpu-temp", cpuTempMissing ? null : fmt(hw.cpu_temp), "°C",
    cpuTempMissing ? "" : st.cpu_name || "", h.cpu_temp, 100,
    {tone: "warn", hidden: cpuTempMissing && !cpuTempNotice,
      mutedValue: cpuTempNotice ? "Needs LibreHardwareMonitor" : "", title: cpuTempNotice ? cpuTempHint : "",
      cardTitle: cpuTempNotice ? cpuTempHint : ""});
  const rows = Array.isArray(requests) ? requests : [];
  const newest = rows[0] || null;
  const noRequests = !rows.length || Number(totals && totals.requests) === 0;
  const offeredTotal = Number(totals && totals.drafts_offered);
  const acceptedTotal = Number(totals && totals.drafts_accepted);
  const specEnabled = Number(eng && eng.spec) > 0;
  const specSeries = rows.slice().reverse().filter((r) => Number.isFinite(r.drafts_offered) && r.drafts_offered > 0 &&
    Number.isFinite(r.drafts_accepted)).map((r) => pct(r.drafts_accepted, r.drafts_offered));
  const requestSpecValue = newest && pct(newest.drafts_accepted, newest.drafts_offered);
  const parallelRun = Boolean(requestSpecValue == null && newest && newest.batch_slot && batchDrafts &&
    batchDrafts.last && batchDrafts.last.offered > 0);
  const specValue = requestSpecValue == null && parallelRun
    ? pct(batchDrafts.last.accepted, batchDrafts.last.offered) : requestSpecValue;
  const specSince = pct(acceptedTotal, offeredTotal);
  setStat("speculation", noRequests || specValue == null ? null : fmt(specValue, 1), "%",
    noRequests ? "" : parallelRun ? specSince == null ? "parallel run" :
      `parallel run · since ${totalsReset ? "clear" : "start"} ${fmt(specSince, 1)}%`
      : specSince == null ? "" : `since ${totalsReset ? "clear" : "start"} ${fmt(specSince, 1)}%`, specSeries, 100,
    {hidden: !specEnabled, mutedValue: noRequests ? "No requests yet" : !(offeredTotal > 0) ? "No drafts yet" : ""});

  const reuseSeries = rows.slice().reverse().filter((r) => Number.isFinite(r.prompt_tokens) && r.prompt_tokens > 0 &&
    Number.isFinite(r.reused)).map((r) => pct(r.reused, r.prompt_tokens));
  const reuseReported = rows.some((r) => Number.isFinite(r.prompt_tokens) && Number.isFinite(r.reused));
  const reuseValue = newest && pct(newest.reused, newest.prompt_tokens);
  const reuseSince = pct(Number(totals && totals.reused), Number(totals && totals.prompt_tokens));
  const reuseEmpty = noRequests ? "No requests yet" : !reuseReported ? "Not reported by this engine" : "";
  setStat("reuse", reuseEmpty || reuseValue == null ? null : fmt(reuseValue, 1), "%",
    reuseEmpty ? "" : `since ${totalsReset ? "clear" : "start"} ${reuseSince == null ? "–" : `${fmt(reuseSince, 1)}%`} · ` +
      `${fmt(totals && totals.reused || 0)} tokens`, reuseSeries, 100,
    {mutedValue: reuseEmpty, graphState: noRequests ? "waiting" : !reuseReported ? "unreported" : ""});

  const newTokens = newest && Number.isFinite(newest.prompt_tokens)
    ? Math.max(0, newest.prompt_tokens - (Number.isFinite(newest.reused) ? newest.reused : 0)) : null;
  const promptMs = newest && Number.isFinite(newest.prompt_ms) ? newest.prompt_ms : null;
  const promptSpeed = promptMs > 0 && newTokens != null ? newTokens / (promptMs / 1000) : null;
  const prefillSeries = rows.slice().reverse().filter((r) => Number.isFinite(r.prompt_ms))
    .map((r) => r.prompt_ms / 1000);
  const prefillReported = rows.some((r) => Number.isFinite(r.prompt_ms));
  const prefillEmpty = noRequests ? "No requests yet" : !prefillReported ? "Not reported by this engine" : "";
  setStat("prefill-time", prefillEmpty || promptMs == null ? null : fmt(promptMs / 1000, 1), "s",
    prefillEmpty ? "" : newTokens == null ? "" : `${fmt(newTokens)} new tokens${promptSpeed == null ? "" : ` at ${fmt(promptSpeed)} t/s`}`,
    prefillSeries, undefined,
    {mutedValue: prefillEmpty, graphState: noRequests ? "waiting" : !prefillReported ? "unreported" : ""});

  const engineCards = Array.isArray(hw.gpus) && hw.gpus.length ? hw.gpus :
    hw.gpu_mem_total != null && hw.gpu_mem_used != null
      ? [{index: null, mem_total: hw.gpu_mem_total, mem_used: hw.gpu_mem_used}] : [];
  const otherGpuCards = Array.isArray(hw.other_gpus) ? hw.other_gpus : [];
  const selectedEngineCard = gpuSelection !== "all"
    ? engineCards.find((g) => String(g.index) === gpuSelection) : null;
  const selectedOtherCard = gpuSelection !== "all"
    ? otherGpuCards.find((g) => String(g.index) === gpuSelection) : null;
  const selectedCard = selectedEngineCard || selectedOtherCard;
  const freeCards = selectedCard ? [selectedCard] : engineCards;
  const freeInfo = freeCards.map((g) => ({...g,
    free: Number.isFinite(g.mem_total) && Number.isFinite(g.mem_used) ? g.mem_total - g.mem_used : null}));
  const readableFree = freeInfo.filter((x) => Number.isFinite(x.free));
  const tightest = readableFree.reduce((best, x) => !best || x.free < best.free ? x : best, null);
  const freeGiB = tightest ? tightest.free / 1073741824 : null;
  const totalGiB = tightest ? tightest.mem_total / 1073741824 : null;
  const engineCount = Number.isFinite(Number(st.gpu_count)) ? Number(st.gpu_count) : engineCards.length;
  const freeLine = !selectedCard && engineCards.length > 1
    ? perCardLine(freeInfo, (g) => g.free, (g) => g.free == null ? "–" : `${fmt(g.free / 1073741824, 2)} GiB free`,
      {summary: "tightest"}) : null;
  let freeSub = "";
  if (tightest && selectedOtherCard) freeSub = `GPU ${tightest.index} · not in use · of ${fmt(totalGiB, 1)} GiB`;
  else if (tightest && engineCards.length === 1) freeSub = `of ${fmt(totalGiB, 1)} GiB`;
  else if (tightest && selectedCard) freeSub = `GPU ${tightest.index} selected · ${engineCount} cards · ` +
    `of ${fmt(totalGiB, 1)} GiB`;
  else if (tightest) freeSub = `${freeLine.text} · of ${fmt(totalGiB, 1)} GiB`;
  else if (engineCount > 1) freeSub = `${engineCount} cards · free VRAM unavailable`;
  const freeTitle = freeLine ? freeLine.title : freeInfo.map((gpu) => {
    const label = gpu.index == null ? "GPU" : `GPU ${gpu.index}`;
    return `${label}: ${gpu.free == null ? "–" : `${fmt(gpu.free / 1073741824, 2)} GiB free`}`;
  }).join(" · ");
  let freeSeries = [];
  if (tightest && engineCards.length === 1 && tightest.index == null) {
    freeSeries = (h.gpu_mem_used || []).map((used) => used == null ? null : hw.gpu_mem_total - used);
    freeSeries = freeSeries.map((free) => free == null ? null : free / 1073741824);
  } else if (tightest && h.gpus && h.gpus[String(tightest.index)]) {
    const total = tightest.mem_total;
    freeSeries = (h.gpus[String(tightest.index)].mem_used || []).map((used) =>
      used == null ? null : (total - used) / 1073741824);
  }
  const tone = freeGiB == null ? "" : freeGiB < 0.5 ? "danger" : freeGiB < 1 ? "warn" : "";
  setStat("vram-free", freeGiB == null ? null : fmt(freeGiB, 2), "GiB", freeSub, freeSeries,
    totalGiB, {tone, ratio: freeGiB == null || !totalGiB ? 0 : 100 * freeGiB / totalGiB,
      title: tone ? "little VRAM left: a growing context or the vision encoder may not fit"
        : selectedCard ? "free VRAM on the selected GPU" : "the smallest free VRAM over the cards that run the model",
      subTitle: freeTitle});

  const measuredPower = hw.measured_power != null;
  $("slt-all-power").textContent = measuredPower ? "GPUs + CPU" : "All GPU power";
  const power = measuredPower ? hw.measured_power : hw.all_gpu_power;
  const powerHistory = measuredPower ? h.measured_power : h.all_gpu_power;
  setStat("all-power", power == null ? null : fmt(power), "W",
    measuredPower && hw.cpu_power != null
      ? `GPUs ${fmt(hw.measured_power - hw.cpu_power)} W · CPU ${fmt(hw.cpu_power)} W`
      : `${engineCount + otherGpuCards.length} NVIDIA cards · ${engineCount} in use`, powerHistory,
    undefined, {hidden: otherGpuCards.length === 0 && !measuredPower});

  const since = Number(totals && totals.since);
  const elapsed = Number.isFinite(since) ? Math.max(0, Math.floor(Date.now() / 1000 - since)) : null;
  const minutes = elapsed == null ? null : Math.floor(elapsed / 60);
  const uptime = minutes == null ? null : minutes >= 60
    ? `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ""}` : `${minutes} min`;
  // Forge (cloud Monitor): the request count reads "1 request" for one.
  const sessionSub = `${fmt(totals && totals.requests || 0)} ${requestWord(totals && totals.requests || 0)} · ` +
    `${fmt(totals && totals.output_tokens || 0)} tokens written`;
  setStat("session", uptime, "", sessionSub);

  // A local NUT server (STRATA_NUT_UPS) puts the UPS on the page: the state word is the headline, so a
  // power cut is visible beside the model's numbers; the volts, the load and the runtime go under it.
  const upsVars = ups || {};
  const upsNum = (key) => { const v = upsVars[key], n = Number(v); return v != null && v !== "" && Number.isFinite(n) ? n : null; };
  $("slt-ups").textContent = ups && upsVars["device.model"] ? `UPS · ${String(upsVars["device.model"]).trim()}` : "UPS";
  const upsState = ups ? upsStateWords(ups["ups.status"]) : null;
  // Amber for anything that is not a healthy on-line UPS: what we know to be bad turns red, what we
  // know to be worth watching turns amber - and a word this page has never seen is worth watching.
  const upsTone = !upsState ? ""
    : UPS_DANGER.some((t) => upsState.tokens.includes(t)) ? "danger"
      : UPS_WARN.some((t) => upsState.tokens.includes(t)) || upsState.primary !== "OL" ||
        upsState.tokens.some((t) => !UPS_TOKENS[t]) ? "warn" : "";
  let upsSub = "";
  if (upsState) {
    const details = [];
    if (upsNum("ups.load") != null) details.push(`load ${fmt(upsNum("ups.load"))}%`);
    if (upsNum("input.voltage") != null) details.push(`in ${fmt(upsNum("input.voltage"))} V`);
    if (upsNum("output.voltage") != null) details.push(`out ${fmt(upsNum("output.voltage"))} V`);
    if (upsNum("battery.charge") != null) details.push(`battery ${fmt(upsNum("battery.charge"))}%`);
    if (upsNum("battery.runtime") != null) details.push(`${upsState.tokens.includes("OB") ? "left" : "backup"} ${upsDuration(upsNum("battery.runtime"))}`);
    upsSub = [upsState.label !== upsState.word ? upsState.label : "", details.join(" · ")].filter(Boolean).join(" · ");
  }
  const upsTitle = ups ? [
    [upsVars["device.mfr"], upsVars["device.model"], upsVars["ups.serial"]]
      .map((s) => String(s || "").trim()).filter(Boolean).join(" "),
    `status ${upsVars["ups.status"] || "–"}`,
    upsNum("battery.runtime") != null ? "backup: the UPS's estimate at the current load, so it changes with load" : "",
    upsVars["battery.voltage"] ? `battery ${upsVars["battery.voltage"]} V` : "",
    upsVars["ups.test.result"] ? `self-test ${upsVars["ups.test.result"]}` : "",
    [upsVars["driver.name"], upsVars["driver.version"]].filter(Boolean).join(" "),
    upsVars["driver.version.usb"] || "",
    ups.stale ? "stale" : "",
  ].filter(Boolean).join(" · ") : "";
  setStat("ups", ups ? upsState.word : null, "", upsSub, undefined, undefined,
    {hidden: !ups, tone: upsTone, cardTitle: upsTitle});

  // Forge's `session` block is the run that made today's newest request (null: none today). A Forge without the field
  // predates it; its day-wide totals are shown, labelled as such.
  const hasSession = Boolean(forge) && "session" in forge;
  const forgeChat = hasSession ? forge.session : null;
  const forgeToday = (hasSession ? forgeChat : forge && forge.today) || {};
  const forgeLast = hasSession ? forgeChat && forgeChat.last_request : forge && forge.last_request;
  $("slt-forge").textContent = hasSession ? "Forge · last run" : forge ? "Forge · today" : "Forge";
  const compact = (n) => {
    if (!Number.isFinite(Number(n))) return "?";
    const value = Number(n), abs = Math.abs(value);
    if (abs >= 1e6) return `${fmt(value / 1e6, 1)}M`;
    if (abs >= 1e3) return `${fmt(value / 1e3, abs >= 10000 ? 0 : 1)}K`;
    return fmt(value);
  };
  const tools = Number(forgeToday.tool_calls) || 0;
  const failures = Number(forgeToday.tool_failures) || 0;
  const failedPct = tools > 0 ? fmt(100 * failures / tools, 1) : "0";
  let forgeSub = `${fmt(forgeToday.compactions || 0)} compactions` +
    (Number(forgeToday.compaction_attempts_failed) > 0 ? ` (${fmt(forgeToday.compaction_attempts_failed)} failed)` : "") +
    ` · ${fmt(tools)} tools, ${failedPct}% failed · in ${compact(forgeToday.input_tokens)} / out ${compact(forgeToday.output_tokens)} tokens`;
  if (Number(forgeToday.turn_errors) > 0) forgeSub += ` · ${fmt(forgeToday.turn_errors)} errors`;
  let forgeTitle = "";
  if (forgeLast) {
    const input = fmt(forgeLast.input_tokens);
    const limit = Number(forgeLast.context_limit);
    const context = forgeLast.context_limit == null ? (input === "?" ? "" : " tokens")
      : ` / ${fmt(limit)} tokens${limit > 0 ? ` (${fmt(100 * forgeLast.input_tokens / limit, 1)}%)` : ""}`;
    forgeTitle = `${forgeLast.model || "Forge"} · last request ${input}${context}`;
  }
  if (forge && forge.stale) forgeTitle += `${forgeTitle ? " · " : ""}stale`;
  if (hasSession && !forgeChat) {
    setStat("forge", null, "", "", undefined, undefined,
      {hidden: false, cardTitle: forgeTitle, mutedValue: "No Forge run today"});
    return;
  }
  setStat("forge", forge ? fmt(forgeToday.turns || 0) : null, "turns", forgeSub,
    undefined, undefined, {hidden: !forge, cardTitle: forgeTitle});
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
  const readTokens = totals ? totals.prompt_tokens - (totals.reused || 0) : 0;
  const avgPrefill = totals && totals.prompt_ms > 0 && readTokens > 0 ? readTokens / (totals.prompt_ms / 1000) : null;
  const speed = live.state === "generating" ? live.tok_s : avgDecode != null ? avgDecode : last ? last.decode_tok_s : null;
  // Forge (cloud Monitor): the estimated live speed of a cloud model carries the same "≈".
  const speedApprox = live.state === "generating" && live.estimated && speed != null ? "≈ " : "";
  setMetric("speed", speed == null ? null : `${speedApprox}${fmt(speed, 1)}`, "t/s",
            live.state === "generating" ? "Decode now" : avgDecode != null ? "Decode · run average" : last ? "Decode last request" : "Decode");
  const prefill = live.state !== "idle" ? live.prefill_tok_s_mean
                : avgPrefill != null ? avgPrefill : last && last.prompt_ms > 0 ? Math.max(0, last.prompt_tokens - (last.reused || 0)) / (last.prompt_ms / 1000) : null;
  setMetric("prefill", prefill == null ? null : fmt(prefill), "t/s",
            live.state === "reading" ? "Prefill now" : live.state === "generating" ? "Prefill this request" : avgPrefill != null ? "Prefill · run average" : last ? "Prefill last request" : "Prefill");
  spark("sp-speed", h.tok_s);
  spark("sp-prefill", h.prefill_tok_s_mean);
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

  // context fill: the running request, else the last one
  const ctx = eng.max_context || 0;
  let used = 0;
  if (live.state !== "idle") used = (live.prompt_tokens || 0) + (live.generated || 0);
  else if (last) used = (last.prompt_tokens || 0) + (last.output_tokens || 0);
  const frac = ctx ? Math.min(1, used / ctx) : 0;
  $("ctx-fill").setAttribute("stroke-dasharray", `${(235.6 * frac).toFixed(1)} 314.2`);
  $("ctx-fill").style.opacity = 235.6 * frac >= 3 ? "1" : "0";         // a near-zero arc would draw just its round cap
  $("ctx-pct").textContent = `${Math.round(frac * 100)}%`;
  $("ctx-sub").textContent = ctx ? `${kfmt(used)} / ${ctxfmt(ctx)}` : "–";
  const cacheBytes = (eng.expert_cache_mib || 0) * 1048576;
  $("slots-text").textContent = eng.expert_slots ? `${fmt(eng.expert_slots)} · ${gb(cacheBytes)} GB` : "–";
  $("slots-bar").style.width = hw.gpu_mem_total ? `${Math.min(100, (100 * cacheBytes) / hw.gpu_mem_total)}%` : "0%";
  $("ram-text").textContent = hw.ram_total ? `${gb(hw.ram_used)} / ${gb(hw.ram_total, 0)} GB` : "–";
  const ramPct = hw.ram_total ? (100 * hw.ram_used) / hw.ram_total : 0;
  $("ram-bar").style.width = `${ramPct}%`;
  if (ramPct > 92) $("ram-progress").dataset.tone = "danger"; else delete $("ram-progress").dataset.tone;
  $("temp-text").textContent = hw.gpu_temp == null ? "–" : `${fmt(hw.gpu_temp)} °C`;
  $("temp-bar").style.width = hw.gpu_temp == null ? "0%" : `${Math.min(100, hw.gpu_temp)}%`;
  $("cpu-temp-text").textContent = hw.cpu_temp == null ? "–" : `${fmt(hw.cpu_temp)} °C`;
  $("cpu-temp-bar").style.width = hw.cpu_temp == null ? "0%" : `${Math.min(100, hw.cpu_temp)}%`;

  // recent requests
  const body = $("req-body");
  const visibleRequests = reqClearedAfter == null ? requests : requests.filter((r) => r.time > reqClearedAfter);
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
    body.innerHTML = visibleRequests.slice(0, reqShowAll ? visibleRequests.length : 12).map((r) => {
      if (cloudView) return cloudRowMarkup(r);   // Forge (cloud Monitor): the cloud view's own columns
      const [cls, text] = FINISH_BADGE[r.finish] || ["", r.finish || "–"];
      const t = new Date(r.time * 1000).toLocaleTimeString([], {hour: "2-digit", minute: "2-digit", second: "2-digit"});
      const proj = r.projection == null ? "" : ` <span class="st-badge${r.projection ? " st-badge--reading" : ""}" title="experimental speed projection ${r.projection ? "on" : "off"}">${r.projection ? "ESP" : "stock"}</span>`;
      // #588: the VRAM share; the PCIe share (--pcie-frac) beside it when there is one.
      // Forge (F5): Strata answers a null hit rate when the request made no expert-cache
      // lookups at all; with every expert resident in VRAM that means 100%, not "no data".
      // Any other null keeps the dash; a number keeps today's text and PCIe part.
      const hit = r.hit_rate == null
        ? (allExpertsResident ? "100% (all resident)" : "–")
        : `${(r.hit_rate * 100).toFixed(1)}%` +
          (r.pcie_share ? ` <span class="muted" title="routed experts the GPU read over PCIe (--pcie-frac) or another GPU computed">+${(r.pcie_share * 100).toFixed(1)}% PCIe</span>` : "");
      const hitTitle = r.hit_rate == null && allExpertsResident
        ? "Every expert is in VRAM, so no expert-cache lookups happen"
        : "";
      const prefill = r.prompt_ms == null ? "–" : `${fmt(r.prompt_ms / 1000, 1)} s`;
      const hasDrafts = Number.isFinite(r.drafts_offered) && r.drafts_offered > 0 && Number.isFinite(r.drafts_accepted);
      const drafts = hasDrafts ? `${fmt(100 * r.drafts_accepted / r.drafts_offered, 1)}%`
        : r.batch_slot ? "parallel" : "–";
      const draftTitle = r.batch_slot && !hasDrafts
        ? "Drafts in parallel runs are counted per run, not per request: see the Speculation card."
        : drafts === "–" ? "No draft tokens offered"
        : `${fmt(r.drafts_accepted)} accepted / ${fmt(r.drafts_offered)} offered`;
      // Forge: the chat's letter, as a small coloured tag before the figure. A row whose
      // chat is not current (or that the server gave no chat for) shows the figure alone.
      const letter = laneLetterFor(r.lane);
      const laneTag = letter ? `<span class="${laneTagClass(letter)}">${letter}</span> ` : "";
      return `<tr><td>${esc(t)}</td><td><span class="st-badge ${cls}">${esc(text)}</span>${proj}</td><td class="num">${fmt(r.prompt_tokens)}</td>
        <td class="num">${fmt(r.reused)}</td>
        <td class="num" title="time spent reading the new prompt tokens">${prefill}</td>
        <td class="num">${fmt(r.output_tokens)}</td><td class="num">${fmt(r.decode_tok_s, 1)}</td>
        <td class="num" title="${draftTitle}">${laneTag}${drafts}</td>
        <td class="num"${hitTitle ? ` title="${hitTitle}"` : ""}>${hit}</td><td class="num">${fmt(r.duration_s, 1)} s</td></tr>`;
    }).join("");
  }
  renderLaneLine();   // Forge: the per-chat line above the table, hidden below two chats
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

function facts(el, rows) {
  el.innerHTML = rows.filter((r) => r[1] != null && r[1] !== "").map(([k, v, copy]) =>
    `<dt>${esc(k)}</dt><dd>${copy ? `<code>${esc(v)}</code><button class="st-btn st-btn--icon" data-copy="${esc(v)}" aria-label="Copy">${icon("copy")}</button>` : esc(v)}</dd>`).join("");
}

$("req-all").addEventListener("click", () => { reqShowAll = !reqShowAll; if (lastMetrics) render(lastMetrics); });
// Forge: Strata's Clear hides the rows already shown and POSTs metrics/reset so the
// totals start again (our patch db4d3018c). This panel has no server of its own, so the
// host does the reset — for a Strata engine against the /metrics base it already polls,
// for a llama.cpp engine the rings behind the shaped document — and answers with a fresh
// reading, which repaints the page. A reset the engine refused comes back as clear_error.
$("req-clear").addEventListener("click", () => {
  const rows = lastMetrics && Array.isArray(lastMetrics.requests) ? lastMetrics.requests : [];
  reqClearedAfter = rows.length ? Math.max(...rows.map((r) => r.time)) : Date.now() / 1000;
  reqClearedByModel.set(lastShownModelName, reqClearedAfter);
  if (lastMetrics) render(lastMetrics);
  vscode.postMessage({type: "monitorClear"});
});
