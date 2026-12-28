// Part 2 of 5 of the vendored Monitor page. A classic script: it shares one global scope
// with the other parts, loaded in the order listed in src/monitor/monitorScripts.ts.
"use strict";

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
  if (lastMetrics) paint(lastMetrics);   // Forge (F3): repaints with the cutoff the page holds; never re-syncs the since, so a Clear holds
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
  if (lastMetrics) paint(lastMetrics);   // Forge (F3): repaints with the cutoff the page holds; never re-syncs the since, so a Clear holds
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
    // Forge (F4): a Clear the page asked for on the previous model is not carried over; the new model's
    // own document sets the cutoff from its since.
    pendingClear = null;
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

