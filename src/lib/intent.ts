/**
 * intent.ts — client orchestration for the Intent Ranking tab.
 *   - parse CSV and Excel (.xlsx/.xls, SheetJS loaded lazily) into {name, domain}
 *   - merge two (or more) lists and de-dupe by domain
 *   - rank the whole list through /api/public/intent-rank in small batches, with
 *     limited concurrency and incremental progress so results fill in live
 *   - a rough credit-cost estimate for a given count
 */

import { parseCsv } from "./csv";
import { normalizeDomain, companyFromDomain } from "./normalize";

export interface Account { name: string; domain: string }

export interface IntentSignals {
  hiring: number; tech: number; growth: number; pain: number; leadership: number; fit: number;
}
export interface IntentEvidence { category: string; detail: string; url: string; date: string }
export interface IntentResult {
  name: string; domain: string; score: number; signals: IntentSignals;
  tags: string[]; rationale: string; evidence: IntentEvidence[];
  inSheet: boolean; confidence: "high" | "medium" | "low";
}

const BATCH = 10;        // accounts per web-search call
const CONCURRENCY = 3;   // parallel batches

// ── file parsing ─────────────────────────────────────────────────────────────
const looksLikeDomain = (s: string) => /\.[a-z]{2,}(\/|$)/i.test(s.trim()) && !/\s/.test(s.trim());

/** Turn a matrix of cells into accounts, detecting a header and the domain column. */
export function rowsToAccounts(rows: string[][]): Account[] {
  if (!rows.length) return [];
  const header = rows[0].map((c) => (c || "").toLowerCase());
  const hasHeader = header.some((c) => /company|account|name|website|domain|url|site/.test(c));
  let nameCol = -1, domCol = -1;
  if (hasHeader) {
    header.forEach((c, i) => {
      if (domCol < 0 && /website|domain|url|site/.test(c)) domCol = i;
      if (nameCol < 0 && /company|account|name/.test(c)) nameCol = i;
    });
  }
  const body = hasHeader ? rows.slice(1) : rows;
  const out: Account[] = [];
  for (const r of body) {
    const cells = r.map((c) => (c || "").trim());
    if (!cells.some(Boolean)) continue;
    let name = nameCol >= 0 ? cells[nameCol] : "";
    let site = domCol >= 0 ? cells[domCol] : "";
    if (!site) {
      // No mapped domain column — pick the first cell that looks like a domain.
      const d = cells.find(looksLikeDomain);
      if (d) { site = d; if (!name) name = cells.find((c) => c && c !== d) || ""; }
      else { site = cells[0]; name = name || (cells[1] ?? ""); }
    }
    const domain = normalizeDomain(site || name);
    if (!domain) continue;
    out.push({ name: name || companyFromDomain(domain), domain });
  }
  return out;
}

/** Parse one uploaded file (CSV or Excel) into accounts. */
export async function parseAccountsFile(file: File): Promise<Account[]> {
  const isExcel = /\.(xlsx|xlsm|xls)$/i.test(file.name);
  if (isExcel) {
    const XLSX = await import("xlsx");
    const buf = await file.arrayBuffer();
    const wb = XLSX.read(buf, { type: "array" });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1, blankrows: false, defval: "" }) as unknown[][];
    return rowsToAccounts(rows.map((r) => r.map((c) => String(c ?? ""))));
  }
  const text = await file.text();
  return rowsToAccounts(parseCsv(text));
}

/** Merge several account lists and de-dupe by normalized domain (first wins). */
export function mergeAccounts(...lists: Account[][]): Account[] {
  const seen = new Set<string>();
  const out: Account[] = [];
  for (const list of lists) {
    for (const a of list) {
      const key = a.domain.toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(a);
    }
  }
  return out;
}

// ── ranking ──────────────────────────────────────────────────────────────────
async function rankBatch(accounts: Account[]): Promise<IntentResult[]> {
  try {
    const res = await fetch("/api/public/intent-rank", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ accounts }),
    });
    const d = (await res.json()) as { ok?: boolean; results?: IntentResult[] };
    if (d.ok && Array.isArray(d.results) && d.results.length) return d.results;
  } catch { /* fall through to a zero-score placeholder */ }
  // Keep the account in the ranking even if its batch failed, so nothing is lost.
  return accounts.map((a) => ({
    name: a.name, domain: a.domain, score: 0,
    signals: { hiring: 0, tech: 0, growth: 0, pain: 0, leadership: 0, fit: 0 },
    tags: [], rationale: "Could not research this account (research error or timeout).",
    evidence: [], inSheet: false, confidence: "low" as const,
  }));
}

export interface RankHandle { cancel: () => void }

/** Rank every account, batched with limited concurrency. Calls onBatch with each
 * batch's results as they land and onProgress(done, total) throughout. */
export function rankAll(
  accounts: Account[],
  handlers: { onBatch: (r: IntentResult[]) => void; onProgress: (done: number, total: number) => void; onDone: () => void },
): RankHandle {
  const batches: Account[][] = [];
  for (let i = 0; i < accounts.length; i += BATCH) batches.push(accounts.slice(i, i + BATCH));
  const queue = batches.map((_, i) => i);
  let done = 0;
  let cancelled = false;

  const worker = async (): Promise<void> => {
    for (;;) {
      if (cancelled) return;
      const i = queue.shift();
      if (i === undefined) return;
      const results = await rankBatch(batches[i]);
      if (cancelled) return;
      done += batches[i].length;
      handlers.onBatch(results);
      handlers.onProgress(done, accounts.length);
    }
  };

  Promise.all(Array.from({ length: Math.min(CONCURRENCY, batches.length) }, worker)).then(() => {
    if (!cancelled) handlers.onDone();
  });

  return { cancel: () => { cancelled = true; } };
}

// ── cost estimate ──────────────────────────────────────────────────────────────
/** Rough one-time credit estimate for a batched live run (see the tab's note). */
export function estimateCost(n: number): string {
  if (n <= 0) return "$0";
  const batches = Math.ceil(n / BATCH);
  const searches = batches * 3;                       // capped by MAX_WEB_SEARCHES (default 3)
  const searchCost = searches * 0.01;                 // $0.01 / search
  const inTokens = batches * 12000, outTokens = batches * 2500;
  const tokenCost = (inTokens / 1e6) * 3 + (outTokens / 1e6) * 15;
  const total = searchCost + tokenCost;
  const lo = Math.max(0.5, total * 0.8), hi = total * 1.3;
  return `$${lo.toFixed(0)}–${hi.toFixed(0)}`;
}
