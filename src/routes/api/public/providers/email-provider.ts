/**
 * email-provider.ts — Phase 2 of the Prospect pipeline: likely work-email discovery
 * and verification for the decision-makers found in the deep dive.
 *
 * Faithful to the playbook:
 *   1. infer the real STAFF DOMAIN (often a group/country domain, not the website)
 *      and the address PATTERN (first.last, flast, …) from published staff addresses
 *      — one Anthropic web-search pass. Apply the pattern to each person.
 *   2. an INDEPENDENT second pass re-derives domain + pattern and returns a verdict
 *      (Confirmed / Corrected / Downgraded) — the playbook's "email check, twice".
 *   3. OPTIONAL deliverability: if HUNTER_API_KEY is set, Hunter's finder confirms
 *      the address and the verifier returns a deliverability status. Without a key the
 *      address is clearly marked "unverified" — the playbook says to run a verifier
 *      before sending, and we never claim a mailbox is valid without one.
 *
 * Never throws. Never fabricates an address or a source.
 */

import { anthropicError } from "./anthropic-error";
import { searchCap } from "./budget";

const MODEL = process.env.SCAN_NEWS_MODEL || "claude-sonnet-5-5";
const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";

export interface PersonIn { firstName: string; lastName: string; title: string; tier?: number; email?: string; linkedinUrl?: string }
export type EmailConfidence = "High" | "Medium" | "Low";
export type Deliverability = "deliverable" | "risky" | "undeliverable" | "unverified";

export interface EmailResult {
  name: string; title: string;
  email: string; alternative: string;
  pattern: string; staffDomain: string;
  confidence: EmailConfidence;
  verified: Deliverability;
  verdict: string;          // second-check verdict
  source: string;           // page the pattern/address came from
  via: "apollo" | "hunter" | "pattern";  // where the address came from
  linkedinUrl: string;      // from Apollo, when available
}

function str(v: unknown): string { return typeof v === "string" ? v : ""; }
function stripFences(t: string): string { return t.replace(/^\s*```(?:json)?/i, "").replace(/```\s*$/i, "").trim(); }
function jsonObject(t: string): string { const s = stripFences(t); const a = s.indexOf("{"); const b = s.lastIndexOf("}"); return a >= 0 && b > a ? s.slice(a, b + 1) : s; }

async function callAnthropic(system: string, user: string, maxUses: number, maxTokens: number): Promise<{ ok: boolean; text?: string; error?: string }> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return { ok: false, error: "ANTHROPIC_API_KEY not configured" };
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 90_000);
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
    return { ok: true, text: (data.content ?? []).filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text as string).join("\n") };
  } catch (e) { return { ok: false, error: (e as Error).message }; }
}

const clean = (s: string) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z-]/g, "");
/** Apply a pattern token to a name + domain. Supports the common B2B patterns. */
export function applyPattern(pattern: string, first: string, last: string, domain: string): string {
  const f = clean(first); const l = clean(last);
  if (!f || !l || !domain) return "";
  const fi = f[0]; const li = l[0];
  const local = ((): string => {
    switch (pattern.replace(/\s/g, "").toLowerCase()) {
      case "first.last": return `${f}.${l}`;
      case "firstlast": return `${f}${l}`;
      case "first_last": return `${f}_${l}`;
      case "flast": return `${fi}${l}`;
      case "f.last": return `${fi}.${l}`;
      case "first": return f;
      case "firstl": return `${f}${li}`;
      case "first.l": return `${f}.${li}`;
      case "last.first": return `${l}.${f}`;
      case "lastf": return `${l}${fi}`;
      case "last": return l;
      default: return `${f}.${l}`; // sensible default
    }
  })();
  return local ? `${local}@${domain}` : "";
}

// ── optional Hunter.io finder + verifier ─────────────────────────────────────
function hunterConfigured(): boolean { return !!process.env.HUNTER_API_KEY; }
async function hunterGet(path: string): Promise<Record<string, unknown> | null> {
  const key = process.env.HUNTER_API_KEY; if (!key) return null;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    let res: Response;
    try { res = await fetch(`https://api.hunter.io/v2/${path}&api_key=${key}`, { signal: controller.signal }); }
    finally { clearTimeout(timer); }
    if (!res.ok) return null;
    const j = (await res.json()) as { data?: Record<string, unknown> };
    return j.data ?? null;
  } catch { return null; }
}
async function hunterFind(domain: string, first: string, last: string): Promise<{ email: string; score: number; source: string } | null> {
  const d = await hunterGet(`email-finder?domain=${encodeURIComponent(domain)}&first_name=${encodeURIComponent(first)}&last_name=${encodeURIComponent(last)}`);
  if (!d || !str(d.email)) return null;
  const sources = Array.isArray(d.sources) ? (d.sources as Array<Record<string, unknown>>) : [];
  return { email: str(d.email), score: Number(d.score) || 0, source: str(sources[0]?.uri) };
}
async function hunterVerify(email: string): Promise<Deliverability> {
  const d = await hunterGet(`email-verifier?email=${encodeURIComponent(email)}`);
  if (!d) return "unverified";
  const status = str(d.status); // valid | invalid | accept_all | webmail | disposable | unknown
  if (status === "valid") return "deliverable";
  if (status === "invalid" || status === "disposable") return "undeliverable";
  if (status === "accept_all" || status === "webmail" || status === "unknown") return "risky";
  return "unverified";
}

interface PatternInfo { staffDomain: string; pattern: string; confidence: EmailConfidence; source: string }

async function inferPattern(company: string, websiteDomain: string, independent: boolean): Promise<{ ok: boolean; info?: PatternInfo; error?: string }> {
  const system = [
    independent
      ? `You are a SECOND, independent checker of a company's email setup. Re-derive from sources YOU open; do not confirm by default.`
      : `You find a company's work-email setup for a sales team.`,
    `Company: ${company}. Website domain: ${websiteDomain}. The staff email domain is OFTEN NOT the website domain — it may be a group or country domain. Judge by real published staff addresses only.`,
    `Find, from pages you open (investor relations / press contacts, annual & sustainability reports, job ads, supplier documents, filings, directories):`,
    `- the real STAFF email domain,`,
    `- the address PATTERN as ONE token from: first.last, firstlast, first_last, flast, f.last, first, firstl, first.l, last.first, lastf, last,`,
    `- a confidence: "High" (own address published, or several staff addresses confirm the pattern on that domain), "Medium" (one directory pattern with a high share, or one published staff address), "Low" (guess or conflicting sources).`,
    `Treat directories that show identical pattern percentages for unrelated companies as UNRELIABLE.`,
    `Return ONLY JSON: { "staffDomain": string, "pattern": string, "confidence": "High|Medium|Low", "source": the best url you opened }. No markdown fences. Up to 5 web searches. Never invent a domain, pattern or url.`,
  ].join("\n");
  const r = await callAnthropic(system, `Find the staff email domain and pattern for ${company} now.`, 5, 1200);
  if (!r.ok) return { ok: false, error: r.error };
  let o: Record<string, unknown>;
  try { o = JSON.parse(jsonObject(r.text || "")) as Record<string, unknown>; } catch { return { ok: false, error: "parse error" }; }
  const conf = (["High", "Medium", "Low"].includes(str(o.confidence)) ? str(o.confidence) : "Low") as EmailConfidence;
  return { ok: true, info: { staffDomain: clean(str(o.staffDomain)).replace(/^[^a-z0-9]+/, "") || str(o.staffDomain).toLowerCase().trim(), pattern: str(o.pattern) || "first.last", confidence: conf, source: str(o.source) } };
}

function downgrade(c: EmailConfidence): EmailConfidence { return c === "High" ? "Medium" : c === "Medium" ? "Low" : "Low"; }
function raise(c: EmailConfidence): EmailConfidence { return c === "Low" ? "Medium" : "High"; }

const isReal = (e?: string): boolean => !!e && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && !/not_unlocked|email_hidden/i.test(e);

export async function findAndVerifyEmails(company: string, websiteDomain: string, people: PersonIn[]): Promise<{ ok: boolean; results: EmailResult[]; error?: string }> {
  const list = people.filter((p) => p.firstName && p.lastName).slice(0, 6);
  if (!list.length) return { ok: true, results: [] };

  // Only infer a pattern (Anthropic web search) when some person lacks an Apollo email —
  // if Apollo gave real addresses for everyone, we spend no Anthropic credits here.
  const needPattern = list.some((p) => !isReal(p.email));
  let pattern = "first.last"; let staffDomain = websiteDomain; let confidence: EmailConfidence = "Low"; let source = ""; let verdict = "Confirmed";
  if (needPattern) {
    const first = await inferPattern(company, websiteDomain, false);
    if (first.ok && first.info) {
      staffDomain = first.info.staffDomain || websiteDomain; pattern = first.info.pattern; confidence = first.info.confidence; source = first.info.source;
      if (!hunterConfigured()) {
        const second = await inferPattern(company, websiteDomain, true);
        if (second.ok && second.info) {
          const sameDomain = second.info.staffDomain && second.info.staffDomain === staffDomain;
          const samePattern = second.info.pattern.toLowerCase() === pattern.toLowerCase();
          if (sameDomain && samePattern) { verdict = "Confirmed"; confidence = raise(confidence); }
          else { verdict = "Corrected"; if (second.info.confidence === "High" && confidence !== "High") { staffDomain = second.info.staffDomain || staffDomain; pattern = second.info.pattern; source = second.info.source; } confidence = downgrade(confidence); }
        }
      }
    }
  }

  const results: EmailResult[] = [];
  for (const p of list) {
    const linkedinUrl = p.linkedinUrl || "";
    let base: EmailResult;
    if (isReal(p.email)) {
      // Apollo gave a real, verified-source address — use it directly (no guessing).
      base = {
        name: `${p.firstName} ${p.lastName}`.trim(), title: p.title, email: p.email as string, alternative: "",
        pattern: "", staffDomain: (p.email as string).split("@")[1] || staffDomain,
        confidence: "High", verified: "unverified", verdict: "Apollo", source: "Apollo", via: "apollo", linkedinUrl,
      };
    } else {
      base = {
        name: `${p.firstName} ${p.lastName}`.trim(), title: p.title,
        email: applyPattern(pattern, p.firstName, p.lastName, staffDomain),
        alternative: applyPattern(pattern === "first.last" ? "flast" : "first.last", p.firstName, p.lastName, staffDomain),
        pattern, staffDomain, confidence, verified: "unverified", verdict, source, via: "pattern", linkedinUrl,
      };
    }
    // Hunter verifier (ground-truth deliverability) for any address, if configured.
    if (hunterConfigured() && base.email) {
      if (base.via === "pattern") {
        const found = await hunterFind(staffDomain, p.firstName, p.lastName);
        if (found?.email) { base.email = found.email; if (found.source) base.source = found.source; base.confidence = found.score >= 90 ? "High" : found.score >= 70 ? "Medium" : "Low"; base.via = "hunter"; base.verdict = "Hunter"; }
      }
      base.verified = await hunterVerify(base.email);
      if (base.verified === "deliverable") base.confidence = "High";
      else if (base.verified === "undeliverable") base.confidence = "Low";
    }
    results.push(base);
  }
  return { ok: true, results };
}

export function emailProviderMode(): "hunter" | "pattern" {
  return hunterConfigured() ? "hunter" : "pattern";
}
