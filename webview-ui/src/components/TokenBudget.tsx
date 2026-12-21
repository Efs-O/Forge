import React from 'react';
import { formatTokens } from '../../../src/util/formatTokens';

export interface TokenBudgetProps {
  tokenUsed: number;
  tokenMax: number;
  compactAt?: number | undefined;
}

function budgetColor(used: number, max: number): string {
  if (max === 0) return 'var(--forge-green)';
  const pct = used / max;
  if (pct >= 0.9) return 'var(--vscode-errorForeground, #f48771)';
  if (pct >= 0.7) return 'var(--vscode-editorWarning-foreground, #cca700)';
  return 'var(--forge-green)';
}

function budgetTitle(tokenUsed: number, tokenMax: number, compactAt: number | undefined): string {
  return compactAt === undefined
    ? `${tokenUsed.toLocaleString()} / ${tokenMax.toLocaleString()} tokens used`
    : `${tokenUsed.toLocaleString()} / ${tokenMax.toLocaleString()} tokens in the last request. ` +
        `Auto-compact runs when the next request is forecast at ≥ ${Math.round(compactAt * tokenMax).toLocaleString()} ` +
        `(${Math.round(compactAt * 100)}%) — that forecast includes the newest reply and tool results, ` +
        'so it can fire while this bar reads lower.';
}

/**
 * The context budget bar: the fixed-width track, the number beside it, and the
 * auto-compact tick. It moved out of the top bar into the composer's lane,
 * where the model name and the action button sit (TOP_BAR_LINKS_COMPOSER_CTX_PLAN).
 * Renders nothing until a session reports a context ceiling.
 */
export function TokenBudget({
  tokenUsed,
  tokenMax,
  compactAt,
}: TokenBudgetProps): React.ReactElement | null {
  if (tokenMax <= 0) return null;
  const fillPct = Math.min(100, (tokenUsed / tokenMax) * 100);
  return (
    <div id="token-budget" title={budgetTitle(tokenUsed, tokenMax, compactAt)}>
      <div id="token-budget-bar-track">
        <div
          id="token-budget-bar-fill"
          style={{ width: `${fillPct}%`, background: budgetColor(tokenUsed, tokenMax) }}
        />
        {compactAt !== undefined && (
          <div id="token-budget-compact-at" style={{ left: `${compactAt * 100}%` }} />
        )}
      </div>
      <span id="token-budget-label">
        {formatTokens(tokenUsed)} / {formatTokens(tokenMax)}
      </span>
    </div>
  );
}
