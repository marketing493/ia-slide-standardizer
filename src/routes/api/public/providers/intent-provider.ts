/**
 * intent-provider.ts — "Intent Ranking". A 6sense/Bombora-style composite BUYING
 * INTENT score for a batch of accounts, built from publicly verifiable signals via
 * Claude web search (we have no licensed third-party intent feed). One web-search
 * call scores a small batch of accounts; the client batches a whole list through it.
 *
 * The model rates each account 0–3 on five signal categories plus fit; the SERVER
 * computes the 0–100 composite with fixed weights so scores are deterministic and
 * explainable. Time-sensitive signals are limited to the LAST 180 DAYS. Never throws.
 */

import { anthropicError } from "./anthropic-error";
import { searchCap } from "./budget";

const MODEL = process.env.SCAN_NEWS_MODEL || "claude-sonnet-5-5";
const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";

export interface IntentAccountInput {
  name: string;
  domain: string;
  // Optional firmographics (from the Salesforce sheet) that sharpen the fit score.
  revenue?: string;
  type?: string;
  tier1?: boolean;
  inSheet?: boolean;
}

export interface IntentSignals {
  hiring: number; tech: number; growth: number; pain: number; leadership: number; fit: number;
}

export interface IntentEvidence { category: string; detail: string; url: string; date: string }

export interface IntentResult {
  name: string;
  domain: string;
  score: number;              // 0–100 composite
  signals: IntentSignals;     // 0–3 each
  tags: string[];             // categories that fired (intensity >= 2)
  rationale: string;
  evidence: IntentEvidence[]; // cited sources
  inSheet: boolean;
  confidence: "high" | "medium" | "low";
}

// Composite weights (sum = 1.0). Mirrors how intent vendors weight signal types.
const WEIGHTS = { tech: 0.25, hiring: 0.2, growth: 0.2, pain: 0.15, leadership: 0.1, fit: 0.1 };
const CAT_LABEL: Record<keyof IntentSignals, string> = {
  tech: "Tech / initiative", hiring: "Hiring", growth: "Growth", pain: "Pain", leadership: "Leadership", fit: "Fit",
};

function iso(daysAgo: number): string {
  return new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}
function stripFences(t: string): string { return t.replace(/^\s*```(?:json)?/i, "").replace(/```\s*$/i, "").trim(); }
function jsonArray(t: string): string {
  const s = stripFences(t); const a = s.indexOf("["); const b = s.lastIndexOf("]");
  return a >= 0 && b > a ? s.slice(a, b + 1) : s;
}
const clamp03 = (n: unknown): number => {
  const v = Math.round(Number(n));
  return Number.isFinite(v) ? Math.max(0, Math.min(3, v)) : 0;
};

/** Firmographic fit (0–3) from the sheet, when the account is in it. */
function sheetFit(a: IntentAccountInput): number | null {
  if (!a.inSheet) return null;
  if (a.tier1) return 3;
  // Rough revenue bucketing from the raw text (e.g. "$1.2B", "500,000,000").
  const rev = (a.revenue || "").toLowerCase();
  const bil = /\bb(illion)?\b|\d\s*b\b/.test(rev) || /[\d.,]{10,}/.test(rev);
  if (bil) return 3;
  const mil = /\bm(illion)?\b|\d\s*m\b/.test(rev);
  if (mil) return 2;
  return 2; // in the book but untiered — still a known, qualified account
}

function composite(sig: IntentSignals): number {
  const s =
    WEIGHTS.tech * (sig.tech / 3) +
    WEIGHTS.hiring * (sig.hiring / 3) +
    WEIGHTS.growth * (sig.growth / 3) +
    WEIGHTS.pain * (sig.pain / 3) +
    WEIGHTS.leadership * (sig.leadership / 3) +
    WEIGHTS.fit * (sig.fit / 3);
  return Math.round(s * 100);
}

export async function intentBatch(accounts: IntentAccountInput[]): Promise<{ ok: boolean; results: IntentResult[]; error?: string }> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  const list = accounts.filter((a) => a.name || a.domain).slice(0, 15);
  if (!apiKey) return { ok: false, results: [], error: "ANTHROPIC_API_KEY not configured" };
  if (!list.length) return { ok: true, results: [] };

  const today = iso(0);
  const cutoff = iso(180);
  const companies = list.map((a, i) => `${i + 1}. ${a.name || a.domain} (${a.domain || "no domain"})`).join("\n");
  const system = [
    `You score retail companies for BUYING INTENT on behalf of Impact Analytics (retail AI for planning,`,
    `pricing, markdown, inventory, assortment, forecasting). Today is ${today}. You research public web`,
    `evidence and rate each company 0–3 on six categories. Judge each company by its DOMAIN; ignore same-named`,
    `but different companies.`,
    ``,
    `Rate (0 = no evidence, 1 = weak/indirect, 2 = clear, 3 = strong/multiple):`,
    `  - hiring: open roles in merchandising, planning, pricing, demand/inventory, data/analytics (hiring = investment).`,
    `  - tech: ERP / planning / pricing / forecasting / assortment tech changes, migrations, RFPs, "evaluating",`,
    `    digital-transformation or modernization initiatives (LAST 180 DAYS for events, on/after ${cutoff}).`,
    `  - growth: funding, expansion, new stores/markets, M&A, strong earnings (LAST 180 DAYS).`,
    `  - pain: markdown/inventory/overstock/supply-chain trouble, margin pressure, weak earnings, shrink (LAST 180 DAYS).`,
    `  - leadership: a new CxO / SVP / VP in merchandising, planning, supply chain, digital or data (new buyers =`,
    `    buying windows) (LAST 180 DAYS).`,
    `  - fit: how well the company fits Impact Analytics' ICP by size and retail relevance (steady firmographic, not time-bound).`,
    ``,
    `Rules:`,
    `- Base every non-zero rating on REAL web-search results. Never invent. If you find nothing for a company,`,
    `  rate its event categories 0 and still estimate "fit" from what the company is.`,
    `- For each company include up to 3 "evidence" items that drove the score, each with a real url + date.`,
    `- Return ONLY a JSON array, no preamble, no markdown fences. One object per company, in the SAME ORDER,`,
    `  each: { "n": <the number from the list>, "name": string, "hiring":0-3, "tech":0-3, "growth":0-3,`,
    `    "pain":0-3, "leadership":0-3, "fit":0-3, "rationale": one sentence <=200 chars on why this intent level,`,
    `    "evidence": [ { "category": "hiring|tech|growth|pain|leadership", "detail": <=140 chars, "url": string,`,
    `      "date": "YYYY-MM-DD" } ] }`,
    ``,
    `Companies:`,
    companies,
  ].join("\n");

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 150_000);
    let res: Response;
    try {
      res = await fetch(ANTHROPIC_URL, {
        method: "POST",
        signal: controller.signal,
        headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({
          model: MODEL,
          max_tokens: 3000,
          system,
          tools: [{ type: "web_search_20250305", name: "web_search", max_uses: searchCap(Math.min(12, Math.max(4, Math.round(list.length * 0.9)))) }],
          messages: [{ role: "user", content: `Research these ${list.length} companies and return the buying-intent JSON array now.` }],
        }),
      });
    } finally { clearTimeout(timer); }
    if (!res.ok) { const body = await res.text().catch(() => ""); return { ok: false, results: [], error: anthropicError(res.status, body) }; }

    const data = (await res.json()) as { content?: Array<{ type: string; text?: string }> };
    const text = (data.content ?? []).filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text as string).join("\n");
    let raw: unknown;
    try { raw = JSON.parse(jsonArray(text)); } catch { return { ok: false, results: [], error: "parse error" }; }
    if (!Array.isArray(raw)) return { ok: true, results: [] };

    const byIndex = new Map<number, Record<string, unknown>>();
    for (const r of raw as Array<Record<string, unknown>>) {
      const n = Math.round(Number(r.n));
      if (Number.isFinite(n) && n >= 1 && n <= list.length) byIndex.set(n - 1, r);
    }

    const results: IntentResult[] = list.map((a, i) => {
      const r = byIndex.get(i) ?? {};
      const fitFromSheet = sheetFit(a);
      const sig: IntentSignals = {
        hiring: clamp03(r.hiring), tech: clamp03(r.tech), growth: clamp03(r.growth),
        pain: clamp03(r.pain), leadership: clamp03(r.leadership),
        fit: fitFromSheet != null ? fitFromSheet : clamp03(r.fit),
      };
      // Evidence: keep only items with a real url.
      const evidence: IntentEvidence[] = Array.isArray(r.evidence)
        ? (r.evidence as Array<Record<string, unknown>>)
            .filter((e) => /^https?:\/\//i.test(String(e.url ?? "")))
            .slice(0, 3)
            .map((e) => ({ category: String(e.category ?? ""), detail: String(e.detail ?? "").slice(0, 160), url: String(e.url), date: String(e.date ?? "") }))
        : [];
      const tags = (Object.keys(CAT_LABEL) as Array<keyof IntentSignals>)
        .filter((k) => k !== "fit" && sig[k] >= 2)
        .map((k) => CAT_LABEL[k]);
      // Confidence from how much real evidence backs the event signals.
      const eventSum = sig.hiring + sig.tech + sig.growth + sig.pain + sig.leadership;
      const confidence: IntentResult["confidence"] =
        evidence.length >= 2 && eventSum >= 4 ? "high" : evidence.length >= 1 ? "medium" : "low";
      return {
        name: a.name || a.domain,
        domain: a.domain,
        score: composite(sig),
        signals: sig,
        tags,
        rationale: String(r.rationale ?? "").slice(0, 240),
        evidence,
        inSheet: !!a.inSheet,
        confidence,
      };
    });

    return { ok: true, results };
  } catch (e) {
    return { ok: false, results: [], error: (e as Error).message };
  }
}
