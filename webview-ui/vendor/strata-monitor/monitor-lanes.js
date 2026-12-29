// Part 3 of 5 of the vendored Monitor page. A classic script: it shares one global scope
// with the other parts, loaded in the order listed in src/monitor/monitorScripts.ts.
"use strict";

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
// Forge (F6): a request that ended in tool calls is its own badge, toned like a finished request.
const FINISH_BADGE = {stop: ["", "Done"], tool_calls: ["", "tool calls"], length: ["", "Max tokens"], cancel: ["st-badge--queued", "Stopped"],
  disconnect: ["st-badge--queued", "Closed"], error: ["st-badge--error", "Error"],
  timeout: ["st-badge--queued", "Timeout"]};

// Forge: the chats ("lanes") the client named in X-Strata-Lane, newest first, one
// object per chat. `render` fills it from each reading.
let monitorLanes = [];
// Forge: whether the server sent a `lanes` list at all. Only a server that reports chats can
// tell a request with no chat from one it simply does not label, so the neutral marker is shown
// only then; an older server's rows stay as they were.
let lanesReported = false;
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
// its tooltip gives the request count, tokens written and that average. Shown whenever one
// or more chats are current. Forge (F2): a single chat's average is worth the line. Only the letter and fmt's numbers go into the HTML, all made here, so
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
  // Forge (F2): one chat is enough to show the line.
  if (current.length >= 1 && parts.length > 0) {
    line.hidden = false;
    line.innerHTML = parts.join("");
    return;
  }
  // Forge (F1, 2026-12-15): one or more chats current but none offered drafts — the line
  // shows the letters with "—" for the % instead of hiding itself and letting the table
  // fall back to "parallel". With draft counts the line stays exactly as today.
  // Forge (F2): a chat with no drafts yet still shows its letter.
  if (current.length >= 1) {
    line.hidden = false;
    line.innerHTML = current.map(({lane, letter}) =>
      `<span class="lane-entry" title="${laneTitle(lane)}"><span class="${laneTagClass(letter)}">${letter}</span> —${laneAvgPart(lane)}</span>`).join(" · ");
    return;
  }
  line.hidden = true;
  line.innerHTML = "";
}

