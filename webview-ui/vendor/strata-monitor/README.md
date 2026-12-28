# strata-monitor — vendored code

Everything in this folder is copied from **Strata** (https://github.com/Niko1221/Strata,
MIT License), commit `0f439164ed28d10a39c05031682f310a8b09f17`, taken from
`serve/web/` on 2026-11-25. It stays **JavaScript and CSS**: nothing here is converted
to TypeScript or React, so upstream fixes can be read across line by line.

| File | Source | What it is |
| --- | --- | --- |
| `monitor.js` | `serve/web/app.js` | The Monitor page: the card grid, drag order, GPU picker, sparklines, context gauge, request table, conversation cache. |
| `monitor.css` | `serve/web/app.css` | Only the rules the Monitor markup and the cards it builds need. |
| `components.css` | `serve/web/components.css` | Verbatim. The Strata UI kit (`st-card`, `st-badge`, `st-table`, `st-btn`, `st-progress`, `st-gauge`, `st-metric`). |
| `tokens.css` | `serve/web/tokens.css` | Verbatim except the two font URLs (below). Design tokens, light and dark. |
| `sprite.svg` | `serve/web/sprite.svg` | Only the ten symbols this page draws. Inlined into the panel's HTML by `src/monitor/monitorHtml.ts`. |
| `fonts/` | `serve/web/fonts/` | Outfit variable woff2 + `OFL.txt` (SIL Open Font License 1.1). |
| `LICENSE` | `LICENSE` | Strata's MIT text. |

The page script is split, without changing code, into five ordered classic scripts that
share one global scope: `monitor-core.js`, `monitor-header.js`, `monitor-lanes.js`,
`monitor-stats.js`, then `monitor.js` last. The order is the list in
`src/monitor/monitorScripts.ts`; `test/unit/MonitorScripts.test.ts` checks it.

`fonts/OFL.txt` covers the fonts; `LICENSE` covers the code and CSS. Both ship next to
the files they apply to.

Taken from upstream since that commit, without a `// Forge:` marker because they are
not Forge changes: the UPS card's `backup` / `left` runtime wording and its tooltip
line (Strata `2acd4ef61`, 2026-12-21).

## Every change from the original

`monitor.js` — the code is verbatim except for these, each also marked `// Forge:` at
its place in the file:

1. **Data comes from the host, not `fetch`.** Strata's `poll()` (`GET /metrics`, the
   401/API-key path, the retry counter, the load/unload hold `metricsHold`/`metricsAgree`
   and the MCP tick) is replaced by a `message` listener for
   `{type:'monitorMetrics', metrics}` that calls the same `render(m)` path, plus one
   `{type:'ready'}` post at startup so the host sends the first reading. `lastMetrics`,
   `reqShowAll` and `reqClearedAfter` — the bookkeeping the render and the buttons read —
   are kept.
2. **`store` persists through the webview, not `localStorage`.** Same keys
   (`monitor.cardOrder`, `monitor.hiddenCards`, `monitor.gpu`), same `get`/`set` shape,
   backed by `acquireVsCodeApi().getState()`/`setState()`, which VS Code keeps for the
   panel. `Reset layout`'s two `localStorage.removeItem` calls became `store.set(key, null)`.
3. **Icons resolve in-document.** `SPRITE` is `""`, so `icon()` emits
   `<use href="#i-…">` against the sprite inlined in the HTML — an external `<use href>`
   across the webview origin is unreliable.
4. **No chat, tabs, MCP, load/unload, API key or toasts.** `render(m)` keeps only the
   Monitor branch (`renderMonitor`, `renderConvCache`); the header pill (`setPill`, `tr`,
   `modelButton`), `imageLive`/`imageBusy`/`busy`/`modelOp` and the MCP card are not
   copied. In `renderMonitor` the state pills and the state sentence therefore follow the
   engine's own `live.state` alone, with no page-local "Loading"/"Unloading" guess — this
   panel cannot start or stop the model.
5. **`Clear` asks the host to reset the totals.** Strata's Clear hides the rows already
   shown (`reqClearedAfter` — kept) and POSTs `metrics/reset` to its own server, then
   re-polls (our patch db4d3018c, "Monitor Clear resets the Monitor totals"). Here the
   button posts `{type:'monitorClear'}` and the host does the reset: for a Strata engine
   the same `POST metrics/reset` against the base it already polls, for a llama.cpp engine
   the rings `src/monitor/llamaMetricsShape.ts` owns. Either way the host answers with one
   fresh reading, so the page repaints with the reset totals. A reset the engine refused
   comes back as `clear_error` on the next reading and is said on the totals line — this
   page has no toasts, so the failure has nowhere else to go.
6. **Hide-when-absent** (added for the llama.cpp engine, so a card with no source is
   hidden instead of showing dashes): `gpu` hides when util, mem, temp and power are all
   absent; `vram` when both mem figures are absent; `temp` when `gpu_temp` is absent;
   `power` when power and its limit are absent; `pcie` when no generation and no in/out
   rate is present; `cpu` when cpu%, cpu power and the thread count are all absent; `disk`
   when there is no reading and `hardware_static.psutil` is false. Strata already hides
   `all-power`, `cpu-temp`, `forge`, `ups` and `speculation` by the same mechanism.
   Nothing is ever shown as a made-up zero.
7. **Per-chat ("lane") letters** (ported from Strata's own `web-lanes.diff` for
   `serve-0.2.28-fix4`). A server that is told which chat a request came from — Forge
   sends `X-Strata-Lane` from `src/llm/strataLane.ts` — answers with a `lanes` list and
   a `lane` on every request row. `render` keeps that list and gives each chat it can see
   is current a letter: `A`, `B` ... in the order the page first sees it, then `A2`, `B2`
   ... A chat is current while it is generating or reading, or its `lanes[].last` is under
   ten minutes old; once it stops being current its letter goes back in the pool for the
   next new chat. The chat's title is never shown, not even as a tooltip. The letter
   appears as a small coloured tag (`lane-tag`, colours from the existing tokens) before
   the figure in the `Drafts` cell of that chat's rows, and once above the table beside
   the Clear and Show-all buttons: one `.lane-entry` per current chat that has drafts, in
   letter order, each starting with that chat's own tag and spaced by `gap` rather than a
   separator (`A 86.4%`), carrying its own speed too while two or more chats are
   generating (`A 86.4% · 32.1 t/s`), and always that chat's average decode over its
   finished requests from `lanes[].decode_tok_s` when above 0 (`A 86.4% · avg 30.5 t/s`;
   a chat without drafts reads `A — · avg 30.5 t/s`), with a tooltip giving its request
   count, tokens written and that average. That line is hidden below two current chats, and the
   Speculation and Speed cards keep their single overall figure and their old small line.
   A server that sends neither field renders exactly as before.
8. **The header names the shown model, with a picker to switch** (Forge F4,
   2026-12-16). The host sends `monitorModels` (every loaded monitorable entry — Strata
   and llama.cpp — the current pick, and what is shown); a pick goes back as
   `{type:'pick', model}` — a model name, or null for "Follow active". With no
   listed model, `#model-picker` is hidden and `#model-shown` is visible (when a model is
   shown) with a readiness dot (green `--st-accent` when ready, yellow `--forge-not-ready`
   when not, with `"not ready"` as the element's title). With 1+ models
   (2+ until 2026-12-23), `#model-shown`
   is hidden and `#model-picker` is always a button-only `role="radiogroup"` segmented
   control (`Follow active` plus one button per model, no `<select>`), highlighting the
   currently shown model button via `data-shown="ok"` (green) or `data-shown="not-ready"`
   (yellow, `title="not ready"`). Switching `shown.name` resets
   `monitorLanes` and `laneLetters`, and drops a pending Clear (`pendingClear`); the cutoff itself comes from the next
   document (item 14). Until 2026-12-28 a page-only `reqClearedByModel` map held it and was
   lost whenever the panel was hidden.
   The port is appended once: a `displayName` that already ends with `:<port>` keeps its
   own ending.
9. **The Context fill card can be hidden with an × (Forge, 2026-12-17).**
   `HIDEABLE_CARDS = [...METRIC_CARDS, "ctx-card"]` widens the saved hidden set only;
   `METRIC_CARDS` is unchanged so `ctx-card` never enters `#metric-cards` or the card
   order. On boot `.ctx-card` is tagged `id="ctx-card"` when unset and gets the same
   `×` button the metric cards carry (`data-hide-card="ctx-card"`,
   `aria-label`/`title="Hide Context fill"`). Clicking it hides the card, adds
   `"ctx-card"` to `userHiddenCards`, saves `monitor.hiddenCards` (which the extension
   already keeps in `globalState` via `MonitorPanel.ts`) and posts `monitorLayout`.
   `applyLayout` restores the hidden state on `ready`, and `Reset layout` unhides it.
10. **The drag placeholder no longer poisons the saved card order (Forge, BL-107,
    2026-12-18).** `cardKeys()` now filters to grid children that carry
    `data-card-key`. While a card is dragged, the placeholder `div` the page inserts
    in its place is a grid child of its own and has no key, and `finishCardDrag`
    saves the order before removing it — so `monitor.cardOrder` carried `null` in
    the dragged card's slot, the host's schema rejected the whole `monitorLayout`
    message, the dragged order never reached `globalState`, and the stale host copy
    overwrote the page on every reopen.
11. **The cloud view (Forge, 2026-12-21).** A reading with a `cloud` block (a cloud model
    picked in the header) sets `cloudView`. `setCardHidden` then hides the llama-only
    cards `prefill-time`, `speculation`, `session` and the GPU cards `gpu`, `vram`,
    `vram-free`, `temp`, `power`, `all-power` and `pcie` whatever the data says (the
    CPU cards stay: they describe the whole machine), and `render(m)` hides `ctx-card`
    the same way (the user's own hide still applies). The cloud-only cards `first-token`
    and `cost` show only in this view (`CLOUD_ONLY_CARDS`). Request counts read
    "1 request" for one (`requestWord`), so the totals and the cache line agree.
    `renderCloud(cloud)` fills the static `#cloud-card` in `monitor.html`: tok/s,
    TTFT, prompt reuse, reasoning tokens, cost (last and today), requests today and chats
    running, with `–` for every figure the host could not measure. The `cc-card` keeps its
    own rules, and the CPU and UPS cards keep theirs.
    The decode run average (the Speed card when idle, and "written at" in the totals line)
    divides `decodeOutputTokens(t)` by `decode_ms`. That is the totals' `decode_output_tokens`
    when Forge built them, so a cloud row's client-clock time does not inflate the figure.
    It is `output_tokens` when a Strata engine sent them, because that field is absent there.
    The live speed of a cloud model (Forge, 2026-12-22). Providers send usage only when a
    reply ends, so `live` carries `estimated: true` while it streams: the Speed value and the
    state line then read "≈" before the figure (`monitor.js`, the Speed card and the
    `generating` state). The label stays "Decode now". The graph beside it is the cloud
    view's own (`history.tok_s`, one sample per tick, from the shown cloud model only).
12. **The CPU card names the clock (Forge, 2026-12-24).** When `hardware.cpu_clock` (MHz, the
    fastest core) is present the sub-line reads `5.0 GHz · 70.5 W`; without it the line is
    Strata's `70.5 W package`. Strata sends no clock: the host adds it from
    LibreHardwareMonitor (`src/monitor/monitorReaders.ts`, `fillCpuSensors`). The same
    function fills `cpu_temp`, `cpu_power` and `measured_power` (GPUs + CPU) while a Strata
    server on this machine leaves them blank; the server's own values always win.
13. **The totals line omits "Since …" when `totals.since` is absent (Forge, 2026-12-27).**
    Lean's `/metrics` has no `since`, so `renderTotals` starts the sentence with the request
    count (`2 requests · …`) instead of `Since Invalid Date: 2 requests · …`. A finite
    `since` renders as before.
14. **Monitor audit fixes (Forge, 2026-12-28).** Each change is marked `// Forge (F<n>):` with its plan item.
    - Clear: the cutoff is `reqClearedAfter = max(document since, pendingClear)`, where the
      document since is `(monitor_totals ?? totals).since` when `monitor_totals_reset` is
      true. `pendingClear` (the click's newest row time) hides rows at once and is dropped
      once a document confirms it, carries `clear_error`, or the shown model changes. So a
      hidden-and-shown panel keeps its Clear.
    - Speed card, state line and context use only rows after the cutoff.
    - Context fill: with `live.slots`, the fullest slot against its own `n_ctx` (the sum of
      all slots pegged 100%).
    - Prefill: while `live.state === "reading"` with a positive `live.prefill_tok_s_mean`,
      shows the live prefill speed labelled "Prefill now"; otherwise shows the newest row's
      `(prompt_tokens - reused) / prompt_ms`, labelled "Prefill last request". The prefill
      average reads `totals.prefill_tokens / prefill_ms` when present.
    - Lane line shows with one lane; `tool_calls` finish badge "tool calls".
    - `blank: true` empties the cards; a transient error keeps them ("showing last
      reading"); `notice` shows in `#state-detail`.
    - Experts in VRAM: bar and text from `expert_slots / experts`, GB only with
      `expert_cache_mib`.
    - Context-card GPU temperature follows the GPU picker.
    - UPS `error` card; sparkline `null` samples are gaps; CPU-temperature hint names
      `monitor.cpu`; the Forge card names its run's model and marks "(other model)".
    - Removed: the copy branch in `facts`, the `input === "?"` check, and the focus to a
      missing Monitor tab.

`monitor.css` — the `.cloud-card` rules (a `/* Forge: */` block after `.cc-note:empty`)
lay the cloud card out like the conversation cache card. The rules that made Strata's `.view--monitor` the scroll area are applied
to `.monitor`, because this panel has no tab strip; `.monitor-credit` is new. A compact
block at the end overrides the type, spacing and radius tokens and the fixed pixel sizes
to about 0.6 of Strata's (text no smaller than 8px). That block also overrides Strata's
unscaled `1000px`/`560px` grid breakpoints (2026-12-17): the compact cards are only
~150px wide, so `.metric-grid` keeps 4 columns at 621px and above — 2 columns for
341..620px, 1 column at <=340px — and `.monitor-row` and `.cc-bars` stay side-by-side
down to 621px, so dragging the Monitor split pane no longer collapses the layout early.
The chat,
images, About, MCP, drawer and settings rules were not copied. Forge also added the
`.model-shown` status-line rules for the header's model line (readiness dot from the
tokens); the model picker reuses the GPU segment and select rules as they are. The
compact section also ends with the Context fill hide rules (2026-12-17): the card is
`position: relative`, `.ctx-card[hidden]` is `display: none`, the `×` shows on hover or
focus-within, and `.monitor-row:has(> .ctx-card[hidden])` collapses to one column so
Recent requests fills the row while Context fill is hidden.

`tokens.css` — `url("../fonts/…")` became `url("fonts/…")` for the vendored layout.

`sprite.svg` — trimmed to the ten symbols used (`gpu`, `cpu`, `disk`, `thermometer`,
`bolt`, `link`, `clock`, `gauge`, `layers`, `copy`). The `forge` and `close` icons are
inline in `icon()` upstream, so they are not needed here.

## Beside the vendored copy

`webview-ui/monitor.html` carries one thing this folder does not: a header row with the
Forge chip mark and the word `Forge`, using the vendored `.st-header` and
`.st-header__brand` rules so it matches Strata's wordmark in weight, size and font. It is
not clickable and has no tabs. The chip's grey is the one constant `--forge-chip`
(`#949494`) in that file's own `<style>` block, so the vendored CSS stays a pure copy.
