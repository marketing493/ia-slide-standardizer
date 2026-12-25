/**
 * prospect.ts — client orchestration for the Prospect pipeline (Phase 1).
 *   - run each uploaded company through /api/public/prospect (deep dive + second
 *     check + Apollo contacts + score/outcome), with low concurrency + progress
 *   - build the playbook's multi-sheet Excel workbook (SheetJS, lazy-loaded):
 *     Summary, Contact now, Prepare, Not now, Universe & score, Signals, Evidence, Method
 */
import type { Account } from "./intent";
export type { Account } from "./intent";

export type Outcome = "Contact now" | "Prepare" | "Not now";

export interface CapabilityTool { area: string; tool: string; status: string; since: string; source: string }
export interface ProspectSignal { type: string; polarity: "positive" | "negative"; month: string; detail: string; confidence: number; source: string }
export interface Evidence { claim: string; date: string; confidence: number; source: string }
export interface Opening { hook: string; offer: string; ask: string }
export interface DeepDive {
  company: string; domain: string; openStatus: string; tools: CapabilityTool[]; signals: ProspectSignal[];
  evidence: Evidence[]; owner: string; sizeFit: string; whoDecides: string; competitor: boolean;
  existingCustomer: boolean; insolvent: boolean; summary: string; opening: Opening; missing: string;
}
export interface Scored { score: number; outcome: Outcome; openness: number; signalScore: number; negatives: number; reason: string }
export interface Person { name: string; title: string; tier: number; linkedinUrl?: string }
export interface Check { verdict: string; corrections: string[] }
export interface EmailResult {
  name: string; title: string; email: string; alternative: string; pattern: string;
  staffDomain: string; confidence: "High" | "Medium" | "Low"; verified: "deliverable" | "risky" | "undeliverable" | "unverified"; verdict: string; source: string;
  via: "apollo" | "hunter" | "pattern"; linkedinUrl: string;
}
export interface ProspectRecord {
  ok: boolean; company: string; domain: string; error?: string;
  dive?: DeepDive; scored?: Scored; check?: Check | null; people?: Person[]; emails?: EmailResult[]; inSheet?: boolean;
}

export interface ProspectProfile { product: string; capabilityAreas: string[]; competitors: string[] }

const CONCURRENCY = 2; // deep dive + second check is ~2 web-search calls/company

async function runOne(a: Account, check: boolean, emails: boolean, profile?: ProspectProfile): Promise<ProspectRecord> {
  try {
    const res = await fetch("/api/public/prospect", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ company: a.name, domain: a.domain, check, emails, profile }),
    });
    const d = (await res.json()) as ProspectRecord;
    return d.ok ? d : { ok: false, company: a.name, domain: a.domain, error: d.error || "failed" };
  } catch (e) {
    return { ok: false, company: a.name, domain: a.domain, error: (e as Error).message };
  }
}

export interface ProspectHandle { cancel: () => void }

export function runProspects(
  accounts: Account[],
  opts: { check: boolean; emails: boolean; profile?: ProspectProfile },
  handlers: { onRecord: (r: ProspectRecord) => void; onProgress: (done: number, total: number) => void; onDone: () => void },
): ProspectHandle {
  const queue = accounts.map((_, i) => i);
  let done = 0; let cancelled = false;
  const worker = async (): Promise<void> => {
    for (;;) {
      if (cancelled) return;
      const i = queue.shift();
      if (i === undefined) return;
      const rec = await runOne(accounts[i], opts.check, opts.emails, opts.profile);
      if (cancelled) return;
      done += 1;
      handlers.onRecord(rec);
      handlers.onProgress(done, accounts.length);
    }
  };
  Promise.all(Array.from({ length: Math.min(CONCURRENCY, accounts.length) }, worker)).then(() => { if (!cancelled) handlers.onDone(); });
  return { cancel: () => { cancelled = true; } };
}

/** Rough one-time credit estimate (deep dive + optional second check + optional emails). */
export function estimateProspectCost(n: number, check: boolean, emails = false): string {
  if (n <= 0) return "$0";
  // Web searches capped by MAX_WEB_SEARCHES (default 3): dive ~3, +check ~3, +emails ~3.
  const searches = n * (3 + (check ? 3 : 0) + (emails ? 3 : 0));
  const searchCost = searches * 0.01;
  const tokenCost = n * (0.05 + (check ? 0.04 : 0) + (emails ? 0.02 : 0));
  const total = searchCost + tokenCost;
  return `$${Math.max(1, Math.round(total * 0.85))}–${Math.round(total * 1.25)}`;
}

const openAreas = (d: DeepDive) => d.tools.filter((t) => t.status === "Open" || t.status === "Old tool" || t.status === "Unknown").map((t) => t.area).join("; ");
const whyNow = (d: DeepDive) => d.signals.filter((s) => s.polarity === "positive").map((s) => `${s.detail}${s.month ? ` (${s.month})` : ""}`).join(" | ");
const couldStop = (d: DeepDive) => d.signals.filter((s) => s.polarity === "negative").map((s) => s.detail).join(" | ") || (d.competitor ? "Competitor footprint present" : "—");
const who = (r: ProspectRecord) => (r.people || []).slice(0, 2).map((p) => `${p.name} (${p.title})`).join("; ");
const bestEmail = (r: ProspectRecord): string => {
  const e = (r.emails || [])[0];
  return e ? `${e.email}${e.confidence ? ` (${e.confidence}${e.verified && e.verified !== "unverified" ? `, ${e.verified}` : ""})` : ""}` : "";
};

/** Build and download the multi-sheet .xlsx workbook. */
export async function downloadWorkbook(records: ProspectRecord[], scope: { product: string }): Promise<void> {
  const XLSX = await import("xlsx");
  const ok: ProspectRecord[] = records.filter((r) => r.ok && r.dive && r.scored);
  const by = (o: Outcome) => ok.filter((r) => r.scored!.outcome === o).sort((a, b) => b.scored!.score - a.scored!.score);
  const contact = by("Contact now"); const prepare = by("Prepare"); const notnow = by("Not now");
  const wb = XLSX.utils.book_new();

  // Summary
  const summary = [
    ["Prospect pipeline — summary"],
    ["Product", scope.product],
    ["Generated", new Date().toISOString().slice(0, 10)],
    ["Companies screened", ok.length],
    ["Contact now", contact.length],
    ["Prepare", prepare.length],
    ["Not now", notnow.length],
    [],
    ["Contact now — one-line reason"],
    ...contact.map((r) => [r.company, r.scored!.reason]),
  ];
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(summary), "Summary");

  // Contact now
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(contact.map((r, i) => ({
    "#": i + 1, Company: r.company, Website: r.domain, Score: r.scored!.score,
    "Open capability areas": openAreas(r.dive!), "Why now": whyNow(r.dive!), "Who to contact": who(r),
    "Likely email": bestEmail(r),
    Hook: r.dive!.opening.hook, Offer: r.dive!.opening.offer, Ask: r.dive!.opening.ask,
    "What could stop it": couldStop(r.dive!), Owner: r.dive!.owner, Check: r.check?.verdict || "", Notes: r.dive!.summary,
  }))), "Contact now");

  // Prepare
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(prepare.map((r) => ({
    Company: r.company, Website: r.domain, Score: r.scored!.score, "What is missing": r.scored!.reason,
    "Why interesting": whyNow(r.dive!) || r.dive!.summary, Who: who(r), Owner: r.dive!.owner,
  }))), "Prepare");

  // Not now
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(notnow.map((r) => ({
    Company: r.company, Website: r.domain, "Why not now": r.scored!.reason,
    "What would change": r.dive!.missing || "A dated reason to talk, or the owner/size to settle",
  }))), "Not now");

  // Email patterns (one row per contact with an address) — Phase 2
  const emailRows = ok.flatMap((r) => (r.emails || []).map((e) => ({
    Company: r.company, Name: e.name, Title: e.title, LinkedIn: e.linkedinUrl, Email: e.email, Via: e.via,
    Level: e.confidence, Verified: e.verified, Alternative: e.alternative, Pattern: e.pattern, Domain: e.staffDomain, Source: e.source,
  })));
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(emailRows.length ? emailRows : [{ Company: "", Name: "", Title: "", LinkedIn: "", Email: "(enable Find emails to populate)", Via: "", Level: "", Verified: "", Alternative: "", Pattern: "", Domain: "", Source: "" }]), "Contacts & emails");

  // Universe & score
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(ok.sort((a, b) => b.scored!.score - a.scored!.score).map((r) => ({
    Company: r.company, Website: r.domain, Outcome: r.scored!.outcome, Score: r.scored!.score,
    Openness: r.scored!.openness, "Signal score": Math.round(r.scored!.signalScore * 10) / 10, "Size fit": r.dive!.sizeFit,
    "Who decides": r.dive!.whoDecides, Competitor: r.dive!.competitor ? "yes" : "", "Existing customer": r.dive!.existingCustomer ? "yes" : "",
    "In CRM": r.inSheet ? "yes" : "", Summary: r.dive!.summary,
  }))), "Universe & score");

  // Signals (one row per signal)
  const sigRows = ok.flatMap((r) => r.dive!.signals.map((s) => ({
    Company: r.company, Type: s.type, Polarity: s.polarity, Month: s.month, Detail: s.detail, Confidence: s.confidence, Source: s.source,
  })));
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(sigRows.length ? sigRows : [{ Company: "", Type: "", Polarity: "", Month: "", Detail: "", Confidence: "", Source: "" }]), "Signals");

  // Evidence (one row per claim)
  const evRows = ok.flatMap((r) => r.dive!.evidence.map((e) => ({
    Company: r.company, Claim: e.claim, Date: e.date, Confidence: e.confidence, Source: e.source,
  })));
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(evRows.length ? evRows : [{ Company: "", Claim: "", Date: "", Confidence: "", Source: "" }]), "Evidence");

  // Method
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
    ["Step", "Detail"],
    ["Product", scope.product],
    ["How the list was built", "Companies uploaded by the user; each deep-dived with live web search."],
    ["Checks", "Each company independently re-checked by a second agent (maker/checker); corrections applied."],
    ["Score formula", "2×Openness + Signals(cap 6) + Size fit + Who decides − 3×Competitor − Negative signals"],
    ["Openness", "Open 3; Old tool 2.5; Unknown 2; Partly covered 1.5; Fully covered 0"],
    ["Timing", "Only real dated events in the last 180 days; never a results/investor date."],
    ["Contacts", "Decision-makers + LinkedIn from Apollo."],
    ["Emails", "Apollo real email when available (on by default; uses Apollo credits); otherwise pattern-inferred + double-checked. Marked 'unverified' unless a Hunter key is set — always run a verifier before sending."],
  ]), "Method");

  const out = XLSX.write(wb, { bookType: "xlsx", type: "array" }) as ArrayBuffer;
  const blob = new Blob([out], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = "Prospect_Pipeline.xlsx"; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
