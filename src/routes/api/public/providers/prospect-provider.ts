/**
 * prospect-provider.ts — Phase 1 of the Prospect Agent pipeline.
 *
 *  - deepDive():   one Anthropic web-search pass per company that returns the
 *                  playbook's deep-dive fields: tools-today per capability area,
 *                  dated buying signals (last 180 days), owner/decision context,
 *                  size-fit / who-decides / competitor / negative flags, cited
 *                  evidence, and draft opening texts (hook/offer/ask).
 *  - secondCheck(): an INDEPENDENT second pass that re-checks the deep dive and
 *                  returns corrections, confirmations and a verdict — the maker/
 *                  checker step the playbook calls "where the value is".
 *  - score() / outcome(): deterministic, implementing the playbook's exact
 *                  formula and the Contact now / Prepare / Not now rules.
 *
 * Never throws. All timing is judged as of today and limited to real dated events.
 */

import { anthropicError } from "./anthropic-error";
import { searchCap } from "./budget";

const MODEL = process.env.SCAN_NEWS_MODEL || "claude-sonnet-5-5";
const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";

// Impact Analytics product profile — the {{PLACEHOLDERS}} from the playbook,
// filled for IA. (Phase 1 ships these as defaults; the client can override the
// product line and size threshold.)
export const IA_PROFILE = {
  product: "Retail AI for merchandise planning, pricing, markdown, inventory, assortment and forecasting",
  capabilityAreas: ["Merchandise planning", "Pricing & markdown", "Inventory & replenishment", "Assortment", "Demand forecasting"],
  competitors: [
    "Blue Yonder", "o9 Solutions", "RELEX Solutions", "Oracle Retail", "SAP IBP", "Manhattan Associates",
    "Logility", "ToolsGroup", "Kinaxis", "Anaplan", "Aptos", "SymphonyAI", "Nextail", "Increff", "First Insight",
    "Revionics", "Pricefx", "Antuit", "John Galt Solutions",
  ],
  decisionRoles: ["Chief Merchandising Officer", "Chief Supply Chain Officer", "Chief Information Officer", "VP Merchandise Planning", "VP Pricing", "VP Supply Chain", "Head of Planning"],
};

export type Outcome = "Contact now" | "Prepare" | "Not now";

export interface CapabilityTool { area: string; tool: string; status: "Open" | "Unknown" | "Old tool" | "Partly covered" | "Fully covered"; since: string; source: string }
export interface ProspectSignal { type: string; polarity: "positive" | "negative"; month: string; detail: string; confidence: number; source: string }
export interface Evidence { claim: string; date: string; confidence: number; source: string }
export interface Opening { hook: string; offer: string; ask: string }

export interface DeepDive {
  company: string;
  domain: string;
  openStatus: "Open" | "Old tool" | "Unknown" | "Partly covered" | "Fully covered";
  tools: CapabilityTool[];
  signals: ProspectSignal[];
  evidence: Evidence[];
  owner: string;
  sizeFit: "sweet" | "edge" | "outside";
  whoDecides: "group" | "unit" | "country";
  competitor: boolean;       // chose a competitor in last 3y / runs own software / existing customer
  existingCustomer: boolean;
  insolvent: boolean;
  summary: string;
  opening: Opening;
  missing: string;           // for Prepare: the one thing missing
  error?: string;
  ok: boolean;
}

function iso(daysAgo: number): string { return new Date(Date.now() - daysAgo * 864e5).toISOString().slice(0, 10); }
function stripFences(t: string): string { return t.replace(/^\s*```(?:json)?/i, "").replace(/```\s*$/i, "").trim(); }
function jsonObject(t: string): string { const s = stripFences(t); const a = s.indexOf("{"); const b = s.lastIndexOf("}"); return a >= 0 && b > a ? s.slice(a, b + 1) : s; }

async function callAnthropic(system: string, user: string, maxUses: number, maxTokens: number): Promise<{ ok: boolean; text?: string; error?: string }> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return { ok: false, error: "ANTHROPIC_API_KEY not configured" };
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 150_000);
    let res: Response;
    try {
      res = await fetch(ANTHROPIC_URL, {
        method: "POST", signal: controller.signal,
        headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({ model: MODEL, max_tokens: maxTokens, system, tools: [{ type: "web_search_20250305", name: "web_search", max_uses: searchCap(maxUses) }], messages: [{ role: "user", content: user }] }),
      });
    } finally { clearTimeout(timer); }
    if (!res.ok) { const body = await res.text().catch(() => ""); return { ok: false, error: anthropicError(res.status, body) }; }
    const data = (await res.json()) as { content?: Array<{ type: string; text?: string }> };
    const text = (data.content ?? []).filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text as string).join("\n");
    return { ok: true, text };
  } catch (e) { return { ok: false, error: (e as Error).message }; }
}

export interface ProspectProfile { product: string; capabilityAreas: string[]; competitors: string[] }

export async function deepDive(company: string, domain: string, profile: ProspectProfile = IA_PROFILE): Promise<DeepDive> {
  const base: DeepDive = {
    company, domain, openStatus: "Unknown", tools: [], signals: [], evidence: [], owner: "", sizeFit: "edge",
    whoDecides: "group", competitor: false, existingCustomer: false, insolvent: false, summary: "", opening: { hook: "", offer: "", ask: "" }, missing: "", ok: false,
  };
  const today = iso(0); const cutoff = iso(180);
  const system = [
    `You run the DEEP DIVE stage of a careful prospecting pipeline for this product:`,
    `"${profile.product}". Today is ${today}. Judge the company by its DOMAIN (${domain}); ignore same-named but different companies.`,
    `Every fact must have a real source you opened, a date, and a confidence 1-5. NEVER invent a name, title, date, figure or URL.`,
    ``,
    `For ${company} (${domain}), research and return a JSON object:`,
    `- "tools": for EACH capability area [${profile.capabilityAreas.join(", ")}], the tool in use today with { "area", "tool" (or "No tool found"/"Unknown"), "status": one of "Open" (no tool) | "Unknown" | "Old tool" (newest evidence 5+ years old) | "Partly covered" | "Fully covered", "since" (year or ""), "source" (url) }. Search vendor case studies of [${profile.competitors.join(", ")}], job ads naming tools, conference talks, press.`,
    `- "openStatus": the single overall coverage: "Open" | "Old tool" | "Unknown" | "Partly covered" | "Fully covered".`,
    `- "signals": dated events in the LAST 180 DAYS (on/after ${cutoff}) that open or close a door: new leader, system change/go-live, hiring in the function, acquisition, stated pain. Each { "type", "polarity": "positive"|"negative", "month": "YYYY-MM", "detail" (<=140 chars), "confidence" 1-5, "source" (url) }. Only real dated events — never a results date, investor day or an invented date.`,
    `- "evidence": up to 6 { "claim" (<=140), "date": "YYYY-MM-DD", "confidence" 1-5, "source" (url) }.`,
    `- "owner": one sentence on ownership/leadership today (parent group, recent CEO/CxO change) with no invented facts.`,
    `- "sizeFit": "sweet" | "edge" | "outside" (retail scale fit for the product).`,
    `- "whoDecides": "group" (group head office decides) | "unit" (a unit with its own budget) | "country" (a country arm).`,
    `- "competitor": true if it chose a competitor in the last 3 years, runs equivalent own software, or is an existing customer of the product's vendor; else false.`,
    `- "existingCustomer": true if a current customer of "${profile.product}" / Impact Analytics.`,
    `- "insolvent": true only with a real insolvency/administration filing.`,
    `- "summary": two sentences, plain English.`,
    `- "opening": { "hook": one sentence to the buyer tied to a real signal, "offer": one sentence, "ask": one sentence } — only meaningful if there is a real reason to talk; else leave strings empty.`,
    `Return ONLY the JSON object, no markdown fences. Up to 12 web searches.`,
  ].join("\n");
  const r = await callAnthropic(system, `Deep-dive ${company} (${domain}) now and return the JSON object.`, 12, 3200);
  if (!r.ok) return { ...base, error: r.error };
  let o: Record<string, unknown>;
  try { o = JSON.parse(jsonObject(r.text || "")) as Record<string, unknown>; } catch { return { ...base, error: "parse error" }; }
  return normalizeDive(base, o);
}

function str(v: unknown): string { return typeof v === "string" ? v : ""; }
function num(v: unknown): number { const n = Number(v); return Number.isFinite(n) ? n : 0; }
function normalizeDive(base: DeepDive, o: Record<string, unknown>): DeepDive {
  const tools: CapabilityTool[] = Array.isArray(o.tools) ? (o.tools as Array<Record<string, unknown>>).map((t) => ({
    area: str(t.area), tool: str(t.tool), status: (["Open", "Unknown", "Old tool", "Partly covered", "Fully covered"].includes(str(t.status)) ? str(t.status) : "Unknown") as CapabilityTool["status"],
    since: str(t.since), source: str(t.source),
  })) : [];
  const signals: ProspectSignal[] = Array.isArray(o.signals) ? (o.signals as Array<Record<string, unknown>>).filter((s) => /^https?:\/\//i.test(str(s.source))).map((s) => ({
    type: str(s.type), polarity: str(s.polarity) === "negative" ? "negative" : "positive", month: str(s.month), detail: str(s.detail).slice(0, 160), confidence: Math.max(1, Math.min(5, num(s.confidence) || 3)), source: str(s.source),
  })) : [];
  const evidence: Evidence[] = Array.isArray(o.evidence) ? (o.evidence as Array<Record<string, unknown>>).filter((e) => /^https?:\/\//i.test(str(e.source))).slice(0, 6).map((e) => ({
    claim: str(e.claim).slice(0, 160), date: str(e.date), confidence: Math.max(1, Math.min(5, num(e.confidence) || 3)), source: str(e.source),
  })) : [];
  const op = (o.opening && typeof o.opening === "object") ? o.opening as Record<string, unknown> : {};
  const sizeFit = (["sweet", "edge", "outside"].includes(str(o.sizeFit)) ? str(o.sizeFit) : "edge") as DeepDive["sizeFit"];
  const whoDecides = (["group", "unit", "country"].includes(str(o.whoDecides)) ? str(o.whoDecides) : "group") as DeepDive["whoDecides"];
  const openStatus = (["Open", "Old tool", "Unknown", "Partly covered", "Fully covered"].includes(str(o.openStatus)) ? str(o.openStatus) : "Unknown") as DeepDive["openStatus"];
  return {
    ...base, ok: true, openStatus, tools, signals, evidence,
    owner: str(o.owner), sizeFit, whoDecides,
    competitor: o.competitor === true, existingCustomer: o.existingCustomer === true, insolvent: o.insolvent === true,
    summary: str(o.summary).slice(0, 400),
    opening: { hook: str(op.hook).slice(0, 220), offer: str(op.offer).slice(0, 220), ask: str(op.ask).slice(0, 220) },
    missing: str(o.missing).slice(0, 80),
  };
}

export interface SecondCheck { ok: boolean; verdict: string; corrections: string[]; revisedOpening?: Opening; error?: string }

/** Independent re-check of a deep dive (maker/checker). Returns corrections only. */
export async function secondCheck(dive: DeepDive, profile: ProspectProfile = IA_PROFILE): Promise<SecondCheck> {
  const today = iso(0);
  const system = [
    `You are a SECOND, independent checker. Another agent produced the deep dive below for "${profile.product}". You did NOT do that work.`,
    `The user will email the named people, so every person and fact must hold. Today is ${today}. Judge by the domain ${dive.domain}.`,
    `Re-derive from sources you open yourself. Find errors; do not confirm by default. Check: are tool claims right; is each signal a REAL dated event in the last 180 days (not a results date); is ownership/leadership current (people move — only a source from this or last year confirms someone in role); is the company already a customer or insolvent; is the opening honest and tied to a real signal.`,
    `Return ONLY JSON: { "verdict": "Confirmed" | "Corrected" | "Downgraded" with one clause why (<=160 chars), "corrections": [up to 6 short strings naming what was wrong and the right value], "revisedOpening": { "hook","offer","ask" } (only if you changed it; else omit) }. No markdown fences. Up to 8 web searches.`,
    ``,
    `Deep dive to check:`,
    JSON.stringify({ company: dive.company, domain: dive.domain, openStatus: dive.openStatus, tools: dive.tools, signals: dive.signals, owner: dive.owner, competitor: dive.competitor, existingCustomer: dive.existingCustomer, opening: dive.opening }).slice(0, 4000),
  ].join("\n");
  const r = await callAnthropic(system, `Independently re-check ${dive.company} and return the JSON.`, 8, 2000);
  if (!r.ok) return { ok: false, verdict: "", corrections: [], error: r.error };
  let o: Record<string, unknown>;
  try { o = JSON.parse(jsonObject(r.text || "")) as Record<string, unknown>; } catch { return { ok: false, verdict: "", corrections: [], error: "parse error" }; }
  const corrections = Array.isArray(o.corrections) ? (o.corrections as unknown[]).map((x) => str(x)).filter(Boolean).slice(0, 6) : [];
  const ro = (o.revisedOpening && typeof o.revisedOpening === "object") ? o.revisedOpening as Record<string, unknown> : null;
  return {
    ok: true, verdict: str(o.verdict).slice(0, 200), corrections,
    revisedOpening: ro ? { hook: str(ro.hook).slice(0, 220), offer: str(ro.offer).slice(0, 220), ask: str(ro.ask).slice(0, 220) } : undefined,
  };
}

// ── score & outcome (deterministic, per the playbook) ───────────────────────
const OPENNESS: Record<DeepDive["openStatus"], number> = { Open: 3, "Old tool": 2.5, Unknown: 2, "Partly covered": 1.5, "Fully covered": 0 };
const SIZEFIT: Record<DeepDive["sizeFit"], number> = { sweet: 3, edge: 2, outside: 1 };
const WHO: Record<DeepDive["whoDecides"], number> = { group: 3, unit: 2, country: 1 };

function ageFactor(month: string): number {
  if (!/^\d{4}-\d{2}/.test(month)) return 0.7;
  const then = new Date(month + "-01").getTime();
  const months = (Date.now() - then) / (30 * 864e5);
  if (months <= 24) return 1.0;      // this or last year
  if (months <= 36) return 0.7;      // two to three years
  return 0.4;                        // older
}
/** weight by signal type: new leader/system change/hiring are the strong openers. */
function signalWeight(type: string): number {
  const t = type.toLowerCase();
  if (/leader|cxo|ceo|appoint|hire.*(chief|vp|head)/.test(t)) return 2;
  if (/system|go.?live|migrat|erp|platform|rfp|evaluat/.test(t)) return 3;
  if (/hiring|job|recruit/.test(t)) return 3;
  if (/acquisit|merger|m&a/.test(t)) return 1;
  if (/pain|markdown|inventory|overstock|supply|margin/.test(t)) return 2;
  return 1;
}

export interface Scored { score: number; outcome: Outcome; openness: number; signalScore: number; negatives: number; reason: string }

export function scoreAndOutcome(d: DeepDive): Scored {
  const openness = OPENNESS[d.openStatus];
  let signalScore = 0; let negatives = 0;
  for (const s of d.signals) {
    const quality = s.confidence <= 2 ? 0.6 : 1;
    const val = signalWeight(s.type) * ageFactor(s.month) * quality;
    if (s.polarity === "negative") negatives += val; else signalScore += val;
  }
  if (d.openStatus === "Old tool") signalScore += 1.5;
  signalScore = Math.min(6, signalScore);
  const competitor = d.competitor || d.existingCustomer ? 1 : 0;
  const score = Math.round((2 * openness + signalScore + SIZEFIT[d.sizeFit] + WHO[d.whoDecides] - 3 * competitor - negatives) * 10) / 10;

  // Outcome rules (exact):
  const hasReason = d.signals.some((s) => s.polarity === "positive" && ageFactor(s.month) >= 0.7);
  const sizeOk = d.sizeFit !== "outside";
  let outcome: Outcome; let reason: string;
  if (d.insolvent) { outcome = "Not now"; reason = "Insolvent"; }
  else if (d.existingCustomer) { outcome = "Not now"; reason = "Existing customer"; }
  else if (d.openStatus === "Fully covered") { outcome = "Not now"; reason = "Covered by other software in all areas"; }
  else if (d.sizeFit === "outside") { outcome = "Not now"; reason = "Not a fit on size"; }
  else if (d.whoDecides === "country" && d.competitor) { outcome = "Not now"; reason = "Decided by a parent abroad"; }
  else if (hasReason && sizeOk) { outcome = "Contact now"; reason = "Dated reason + size fit"; }
  else { outcome = "Prepare"; reason = d.missing || "One thing missing (a dated reason, a contact, or a tool check)"; }
  return { score, outcome, openness, signalScore, negatives, reason };
}
