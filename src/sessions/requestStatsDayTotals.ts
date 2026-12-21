/**
 * Today's finished requests per model, from the session log's `request_stats` rows. The
 * control stats builder folds every row of the day through here, so the cloud Monitor's
 * day figures and the control server's `today` block come from one walk of the log.
 */

/** The local calendar day of a timestamp, as `YYYY-MM-DD`: the key the day tallies use. */
export function localDay(epochMs: number): string {
  const date = new Date(epochMs);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** One model's day: the ok requests and what the provider reported for them. */
interface ModelDayTotal {
  requests: number;
  /** The summed cost of the requests whose provider reported one; null when none did. */
  cost_usd: number | null;
}

/** Keyed by the normalised model name (alias and `@profile` folded into the base name). */
export type ModelDayTotals = Record<string, ModelDayTotal>;

/**
 * Fold one log row into the tally. Only `ok` requests count, the same rule the Monitor's
 * cloud card uses; a row without a finite `cost_usd` still counts as a request.
 */
export function addRequestStatsRow(
  totals: ModelDayTotals,
  row: Record<string, unknown>,
  normaliseModel: (model: string) => string,
): void {
  if (row['type'] !== 'request_stats' || row['outcome'] !== 'ok') return;
  const model = row['model'];
  if (typeof model !== 'string' || model === '') return;
  const name = normaliseModel(model);
  let entry = totals[name];
  if (!entry) {
    entry = { requests: 0, cost_usd: null };
    totals[name] = entry;
  }
  entry.requests += 1;
  const cost = row['cost_usd'];
  if (typeof cost === 'number' && Number.isFinite(cost))
    entry.cost_usd = (entry.cost_usd ?? 0) + cost;
}

/** Add `from` into `into`, model by model. */
export function mergeModelDayTotals(into: ModelDayTotals, from: ModelDayTotals): void {
  for (const [name, total] of Object.entries(from)) {
    let entry = into[name];
    if (!entry) {
      entry = { requests: 0, cost_usd: null };
      into[name] = entry;
    }
    entry.requests += total.requests;
    if (total.cost_usd !== null) entry.cost_usd = (entry.cost_usd ?? 0) + total.cost_usd;
  }
}
