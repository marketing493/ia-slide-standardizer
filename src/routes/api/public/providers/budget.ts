/**
 * budget.ts — credit guardrails. Web searches ($0.01 each) dominate cost, so every
 * provider routes its web_search max_uses through searchCap(), which honors a single
 * env knob MAX_WEB_SEARCHES (frugal default). Raise it when the Anthropic balance is
 * topped up; lower it to stretch a small balance.
 */
export const MAX_WEB_SEARCHES = Math.max(1, Math.round(Number(process.env.MAX_WEB_SEARCHES) || 3));

/** Cap a provider's requested web-search count to the global budget. */
export function searchCap(requested: number): number {
  const n = Math.round(Number(requested) || 1);
  return Math.max(1, Math.min(n, MAX_WEB_SEARCHES));
}
