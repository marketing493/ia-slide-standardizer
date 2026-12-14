/**
 * anthropic-error.ts — turn a failed Anthropic API response into a short, human
 * message that names the ACTUAL cause (credits, model, rate limit, auth) instead
 * of a bare "HTTP 400", so the UI chip tells the user what to fix.
 */
export function anthropicError(status: number, body: string): string {
  let msg = "";
  try {
    const j = JSON.parse(body) as { error?: { message?: string }; message?: string };
    msg = j?.error?.message || j?.message || "";
  } catch {
    msg = (body || "").slice(0, 200);
  }
  const m = msg.toLowerCase();
  if (/credit balance is too low|insufficient.*credit|too low to access|plans ?& ?billing|purchase credits/.test(m))
    return `Anthropic ${status}: credit balance too low — add credits in the Anthropic Console → Plans & Billing, then retry.`;
  if (status === 429 || /rate limit|overloaded/.test(m))
    return `Anthropic ${status}: rate limited / overloaded — too many requests at once; wait and retry.`;
  if (/not.?found|does not exist|invalid model|unknown model|deprecat|retired|is not supported/.test(m))
    return `Anthropic ${status}: model problem — ${msg.slice(0, 140)}. Set SCAN_NEWS_MODEL to a current model (e.g. claude-sonnet-5-5).`;
  if (status === 401 || /authentication|api key|x-api-key|invalid.*key/.test(m))
    return `Anthropic ${status}: API key rejected — check ANTHROPIC_API_KEY in the server env.`;
  return `Anthropic ${status}: ${msg.slice(0, 180) || "request rejected"}`;
}
