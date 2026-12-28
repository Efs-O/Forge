// Part 4 of 5 of the vendored Monitor page. A classic script: it shares one global scope
// with the other parts, loaded in the order listed in src/monitor/monitorScripts.ts.
"use strict";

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
  // Forge (F11): the hint names monitor.cpu, the Forge setting that supplies the CPU temperature.
  const cpuTempHint = "Run LibreHardwareMonitor with its web server on (Options > Remote Web Server, port 8085), or set monitor.cpu in .forge/config.yaml.";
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
  // Forge (F9): a UPS read that failed arrives as `{error}` (upsBlock): the card says so, with the message as its hint.
  if (ups && ups.error) {
    const upsError = String(ups.error);
    setStat("ups", "Error", "", upsError, undefined, undefined, {hidden: false, tone: "warn", cardTitle: upsError});
  } else {
    setStat("ups", ups ? upsState.word : null, "", upsSub, undefined, undefined,
      {hidden: !ups, tone: upsTone, cardTitle: upsTitle});
  }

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
  // Forge (F12): the card shows the newest run on any model, so when that run's model is not the one the Monitor
  // shows, the label says so. The run's model is the newest request's model (`session.last_request`); a Forge
  // without a `session` block keeps today's label. The label leads the visible sub-text and the card's tooltip.
  const runModel = hasSession && forgeLast ? (forgeLast.model || "") : "";
  const runLabel = runModel ? `${runModel}${lastShownModelName && runModel !== lastShownModelName ? " (other model)" : ""}` : "";
  if (runLabel) forgeSub = `${runLabel} · ${forgeSub}`;
  let forgeTitle = "";
  if (forgeLast) {
    const input = fmt(forgeLast.input_tokens);
    const limit = Number(forgeLast.context_limit);
    // Forge (F16): the context text no longer checks input === "?"; fmt answers a dash, not a question mark.
    const context = forgeLast.context_limit == null ? " tokens"
      : ` / ${fmt(limit)} tokens${limit > 0 ? ` (${fmt(100 * forgeLast.input_tokens / limit, 1)}%)` : ""}`;
    forgeTitle = `${runLabel || forgeLast.model || "Forge"} · last request ${input}${context}`;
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
