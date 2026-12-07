/**
 * IntentView — "Intent Ranking" (hybrid engine).
 *   Phase 1: a fast, batched web-search scorer rates every uploaded account 0–100,
 *            so the whole list is ranked cheaply.
 *   Phase 2: the real Scan pipeline (SEC/tech/news/hiring/Reddit, weighted for IA
 *            fit, grouped key/supporting) runs on the TOP N, which are then re-ranked
 *            by their verified score and badged "Verified". Scan results cache 30 days
 *            and feed the rest of the app.
 * Results fill in live through both phases; the top 200 show by default; export to CSV.
 */
import { useMemo, useRef, useState } from "react";
import { toCsv, downloadCsv } from "../lib/csv";
import { runScan, type ScanResult } from "../lib/scan";
import { ResultsView } from "../components/ResultsView";
import {
  parseAccountsFile, mergeAccounts, rankAll, estimateCost,
  type Account, type IntentResult, type RankHandle,
} from "../lib/intent";

const TOP = 200;
const DEEP_CONCURRENCY = 2; // the full scan fires several searches/account — keep low
const SIG_KEYS = ["tech", "hiring", "growth", "pain", "leadership", "fit"] as const;
const SIG_LABEL: Record<(typeof SIG_KEYS)[number], string> = {
  tech: "Tech / initiative", hiring: "Hiring", growth: "Growth", pain: "Pain", leadership: "Leadership", fit: "Fit",
};

const bandColor = (s: number) => (s >= 70 ? "#d9480f" : s >= 45 ? "var(--ia-blue)" : "var(--ia-gray-3)");
const bandLabel = (s: number) => (s >= 70 ? "Hot" : s >= 45 ? "Warm" : "Cool");
const keyFoundOf = (r: ScanResult) => r.signals.filter((s) => s.group === "key" && s.found).length;
const supFoundOf = (r: ScanResult) => r.signals.filter((s) => s.group === "supporting" && s.found).length;
/** Map the Scan's weighted total (can be negative) onto a 0–100 verified score. */
function deepScore(r: ScanResult): number {
  if (r.intent === "Disqualified") return 0;
  return Math.max(1, Math.min(100, Math.round(((r.total + 20) / 70) * 100)));
}

interface FileInfo { name: string; count: number }
interface DeepInfo { score: number; key: number; sup: number; intent: string; scan: ScanResult }
type Phase = "idle" | "fast" | "deep" | "done";

export function IntentView() {
  const [files, setFiles] = useState<FileInfo[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [parsing, setParsing] = useState(false);
  const [error, setError] = useState("");
  const [results, setResults] = useState<IntentResult[]>([]);
  const [deep, setDeep] = useState<Record<string, DeepInfo>>({});
  const [deepN, setDeepN] = useState(100);
  const [phase, setPhase] = useState<Phase>("idle");
  const [fastProg, setFastProg] = useState({ done: 0, total: 0 });
  const [deepProg, setDeepProg] = useState({ done: 0, total: 0 });
  const [showAll, setShowAll] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const fastHandle = useRef<RankHandle | null>(null);
  const resultsRef = useRef<IntentResult[]>([]);
  const cancelled = useRef(false);

  async function onFiles(fileList: FileList) {
    setParsing(true); setError("");
    try {
      const parsed: Account[][] = [];
      const infos: FileInfo[] = [];
      for (const f of Array.from(fileList)) {
        const accts = await parseAccountsFile(f);
        parsed.push(accts);
        infos.push({ name: f.name, count: accts.length });
      }
      const merged = mergeAccounts(...parsed);
      setFiles(infos); setAccounts(merged);
      setResults([]); setDeep({}); setPhase("idle"); setExpanded(null);
      resultsRef.current = [];
      if (!merged.length) setError("No company names or domains were found. Expected a column with a website/domain (optionally a company name).");
    } catch (e) {
      setError(`Could not read the file: ${(e as Error).message}`);
    } finally {
      setParsing(false);
    }
  }

  function start() {
    if (!accounts.length || phase === "fast" || phase === "deep") return;
    cancelled.current = false;
    setResults([]); setDeep({}); setExpanded(null); setShowAll(false);
    resultsRef.current = [];
    setPhase("fast");
    setFastProg({ done: 0, total: accounts.length });
    setDeepProg({ done: 0, total: Math.min(deepN, accounts.length) });
    fastHandle.current = rankAll(accounts, {
      onBatch: (r) => { resultsRef.current = [...resultsRef.current, ...r]; setResults(resultsRef.current); },
      onProgress: (done, total) => setFastProg({ done, total }),
      onDone: () => { if (!cancelled.current) startDeep(); },
    });
  }

  // Phase 2: run the real Scan on the top N from the fast ranking, concurrency-limited.
  function startDeep() {
    const topN = [...resultsRef.current]
      .sort((a, b) => b.score - a.score || tieBreak(b) - tieBreak(a))
      .slice(0, Math.min(deepN, resultsRef.current.length));
    if (!topN.length) { setPhase("done"); return; }
    setPhase("deep");
    setDeepProg({ done: 0, total: topN.length });
    const queue = topN.map((_, i) => i);
    let done = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        if (cancelled.current) return;
        const i = queue.shift();
        if (i === undefined) return;
        const a = topN[i];
        try {
          const scan = await runScan({ company: a.name, domain: a.domain });
          if (cancelled.current) return;
          setDeep((m) => ({ ...m, [a.domain]: { score: deepScore(scan), key: keyFoundOf(scan), sup: supFoundOf(scan), intent: String(scan.intent), scan } }));
        } catch { /* leave as fast-only on failure */ }
        done += 1;
        setDeepProg({ done, total: topN.length });
      }
    };
    Promise.all(Array.from({ length: Math.min(DEEP_CONCURRENCY, topN.length) }, worker)).then(() => {
      if (!cancelled.current) setPhase("done");
    });
  }

  function cancel() {
    cancelled.current = true;
    fastHandle.current?.cancel();
    setPhase(resultsRef.current.length ? "done" : "idle");
  }

  const ranked = useMemo(() => {
    const scoreOf = (r: IntentResult) => deep[r.domain]?.score ?? r.score;
    return [...results].sort((a, b) => scoreOf(b) - scoreOf(a) || tieBreak(b) - tieBreak(a));
  }, [results, deep]);
  const visible = showAll ? ranked : ranked.slice(0, TOP);
  const running = phase === "fast" || phase === "deep";

  function exportCsv() {
    const rows = visible.map((r, i) => {
      const d = deep[r.domain];
      const score = d?.score ?? r.score;
      return [
        i + 1, r.name, r.domain, score, bandLabel(score), d ? "Verified (full scan)" : r.confidence,
        d ? d.intent : "", d ? d.key : "", d ? d.sup : "",
        r.signals.tech, r.signals.hiring, r.signals.growth, r.signals.pain, r.signals.leadership, r.signals.fit,
        r.tags.join(" · "), r.inSheet ? "yes" : "", r.rationale, r.evidence[0]?.url ?? "",
      ];
    });
    const csv = toCsv(
      ["Rank", "Company", "Domain", "Score", "Band", "Confidence", "Scan intent", "Key signals", "Supporting signals",
       "Tech", "Hiring", "Growth", "Pain", "Leadership", "Fit", "Fast signals", "In Salesforce", "Why", "Top source"],
      rows,
    );
    downloadCsv(showAll ? "intent-ranking-all.csv" : "intent-ranking-top200.csv", csv);
  }

  const fastPct = fastProg.total ? Math.round((fastProg.done / fastProg.total) * 100) : 0;
  const deepPct = deepProg.total ? Math.round((deepProg.done / deepProg.total) * 100) : 0;

  return (
    <div>
      <div style={{ marginBottom: 20 }}>
        <div className="eyebrow" style={{ marginBottom: 10 }}>Intent Ranking · account intelligence</div>
        <h1 className="h1" style={{ margin: 0 }}>Rank by <span className="accent">buying intent</span>.</h1>
        <p className="secondary" style={{ marginTop: 12, maxWidth: 700 }}>
          Upload your lists (CSV or Excel). A fast pass scores every account, then the full Scan — SEC filings, tech stack,
          news, hiring and Reddit, weighted for Impact Analytics fit and grouped into key &amp; supporting signals —
          verifies the strongest accounts and re-ranks them. The top 200 surface at the top.
        </p>
        <div style={{ marginTop: 14, maxWidth: 700, padding: "10px 14px", borderRadius: 13, border: "1px solid var(--ia-gray-1)", background: "var(--ia-white)", fontSize: 13, color: "var(--ia-gray-3)", display: "flex", gap: 8 }}>
          <span aria-hidden>ℹ️</span>
          <span>
            <strong>Hybrid engine.</strong> Phase 1 ranks the whole list cheaply; Phase 2 runs the same deep Scan you see in
            the Scan and Bulk tabs on the top accounts (badged <strong>Verified</strong>) and caches them for 30 days. Scores
            come from each company's public footprint over the last 180 days.
          </span>
        </div>
      </div>

      {/* Upload */}
      <section className="card" style={{ padding: 20, marginBottom: 20, display: "grid", gap: 14 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
          <input ref={fileRef} type="file" accept=".csv,.xlsx,.xlsm,.xls,text/csv" multiple style={{ display: "none" }}
            onChange={(e) => { if (e.target.files?.length) onFiles(e.target.files); e.currentTarget.value = ""; }} />
          <button onClick={() => fileRef.current?.click()} disabled={running} style={btnGhost}>
            {files.length ? "Replace lists" : "Upload lists (CSV or Excel)"}
          </button>
          {parsing && <span className="secondary" style={{ fontSize: 13 }}>Reading…</span>}
          {accounts.length > 0 && !running && (
            <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13, color: "var(--ia-gray-3)" }}>
              Deep-scan top
              <select value={deepN} onChange={(e) => setDeepN(Number(e.target.value))} style={{ height: 34, borderRadius: 10, border: "1px solid var(--ia-gray-1)", background: "var(--ia-white)", padding: "0 8px", fontFamily: "inherit", fontSize: 13, color: "var(--ia-black)" }}>
                {[100, 150, 200].filter((n) => n <= accounts.length || n === 100).map((n) => <option key={n} value={n}>{Math.min(n, accounts.length)}</option>)}
              </select>
            </label>
          )}
          <div style={{ flex: 1 }} />
          {accounts.length > 0 && !running && (
            <button onClick={start} style={btnPrimary}>
              Rank {accounts.length} (≈ {estimateCost(accounts.length)} + deep {Math.min(deepN, accounts.length)})
            </button>
          )}
          {running && <button onClick={cancel} style={btnGhost}>Cancel</button>}
        </div>

        {files.length > 0 && (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8, fontSize: 13 }}>
            {files.map((f, i) => (
              <span key={i} className="secondary" style={{ padding: "4px 10px", borderRadius: 999, border: "1px solid var(--ia-gray-1)", background: "var(--ia-offwhite)" }}>{f.name} · {f.count}</span>
            ))}
            <span style={{ padding: "4px 10px", borderRadius: 999, background: "var(--ia-blue-soft)", color: "var(--ia-blue-dark)", fontWeight: 600 }}>
              {accounts.length} unique account{accounts.length === 1 ? "" : "s"} after de-dupe
            </span>
          </div>
        )}
        <span className="secondary" style={{ fontSize: 13 }}>
          Each file needs a <strong>website/domain</strong> column (company name optional). Upload two files at once — they're
          merged and de-duplicated by domain. One-time cost; cached accounts re-run free.
        </span>
        {error && <div style={{ fontSize: 13, color: "var(--ia-orange)" }}>{error}</div>}
      </section>

      {/* Progress */}
      {running && (
        <div className="card" style={{ padding: 16, marginBottom: 20 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10, gap: 12 }}>
            <span className="card-title">{phase === "fast" ? "Phase 1 — scoring every account…" : "Phase 2 — deep-scanning the top accounts…"}</span>
            <span className="tnum secondary">
              {phase === "fast" ? `${fastProg.done}/${fastProg.total} · ${fastPct}%` : `${deepProg.done}/${deepProg.total} · ${deepPct}%`}
            </span>
          </div>
          <div style={{ position: "relative", height: 8, borderRadius: 999, background: "var(--ia-offwhite)", overflow: "hidden" }}>
            <div style={{
              position: "absolute", inset: 0, width: `${Math.max(3, phase === "fast" ? fastPct : deepPct)}%`, borderRadius: 999, overflow: "hidden",
              background: "linear-gradient(90deg, var(--ia-blue), var(--ia-blue-dark))",
              transition: "width 600ms cubic-bezier(.22,.61,.36,1)", animation: "pulse 1.4s ease-in-out infinite",
            }}>
              <div style={{ position: "absolute", inset: 0, background: "linear-gradient(90deg, transparent, rgba(255,255,255,0.55), transparent)", animation: "bar-shimmer 1.4s linear infinite" }} />
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 12 }}>
            <span aria-hidden style={{ width: 8, height: 8, borderRadius: 999, background: "var(--ia-blue)", animation: "pulse 1s ease-in-out infinite" }} />
            <span className="secondary">
              {phase === "fast"
                ? `${results.length} scored — ranking updates live.`
                : `${Object.keys(deep).length}/${deepProg.total} verified — deep-scanned accounts re-rank as they land. You can leave this open; it keeps running.`}
            </span>
          </div>
        </div>
      )}

      {/* Results */}
      {ranked.length > 0 && (
        <>
          <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 12, flexWrap: "wrap" }}>
            <span className="secondary" style={{ fontSize: 14 }}>
              {ranked.length} scored{Object.keys(deep).length ? ` · ${Object.keys(deep).length} verified` : ""}{ranked.length > TOP ? ` · showing ${showAll ? "all" : `top ${TOP}`}` : ""}
            </span>
            <div style={{ flex: 1 }} />
            {ranked.length > TOP && <button onClick={() => setShowAll((v) => !v)} style={btnGhost}>{showAll ? `Show top ${TOP}` : "Show all"}</button>}
            <button onClick={exportCsv} style={btnGhost}>Download CSV</button>
          </div>

          <div className="card" style={{ padding: 0 }}>
            <div style={{ display: "flex", alignItems: "center", padding: "12px 16px", borderBottom: "1px solid var(--ia-gray-1)" }}>
              <span className="eyebrow" style={{ width: 44 }}>#</span>
              <span className="eyebrow" style={{ flex: 1 }}>Company</span>
              <span className="eyebrow" style={{ width: 160, textAlign: "right" }}>Signals</span>
              <span className="eyebrow" style={{ width: 90, textAlign: "right" }}>Score</span>
            </div>
            {visible.map((r, i) => {
              const d = deep[r.domain];
              const score = d?.score ?? r.score;
              const open = expanded === r.domain;
              return (
                <div key={r.domain || i} style={{ borderTop: "1px solid var(--ia-gray-1)" }}>
                  <div onClick={() => setExpanded(open ? null : r.domain)} style={{ display: "flex", alignItems: "center", padding: "12px 16px", cursor: "pointer" }}>
                    <span className="tnum" style={{ width: 44, fontWeight: 700, color: i < TOP ? "var(--ia-blue)" : "var(--ia-gray-3)" }}>{i + 1}</span>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontWeight: 500, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {r.name}
                        {d && <span title="Verified by full Scan" style={{ marginLeft: 8, fontSize: 11, fontWeight: 700, color: "#1e7e49", background: "#e7f6ee", padding: "2px 7px", borderRadius: 999 }}>Verified</span>}
                        {!d && r.inSheet && <span title="In the Salesforce book" style={{ marginLeft: 8, fontSize: 11, fontWeight: 700, color: "var(--ia-blue)", background: "var(--ia-blue-soft)", padding: "2px 7px", borderRadius: 999 }}>CRM</span>}
                      </div>
                      <div className="secondary" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{r.domain}{d ? ` · ${d.intent}` : ""}</div>
                    </div>
                    <span style={{ width: 160, textAlign: "right", display: "flex", gap: 4, justifyContent: "flex-end", flexWrap: "wrap" }}>
                      {d ? (
                        <>
                          <span style={{ fontSize: 11, fontWeight: 600, color: "var(--ia-blue-dark)", background: "var(--ia-blue-soft)", padding: "2px 7px", borderRadius: 999 }}>{d.key} key</span>
                          <span style={{ fontSize: 11, fontWeight: 600, color: "var(--ia-gray-3)", background: "var(--ia-offwhite)", padding: "2px 7px", borderRadius: 999 }}>{d.sup} sup</span>
                        </>
                      ) : r.tags.length === 0 ? <span className="secondary" style={{ fontSize: 12 }}>—</span> :
                        r.tags.slice(0, 3).map((t) => <span key={t} style={{ fontSize: 11, fontWeight: 600, color: "var(--ia-blue-dark)", background: "var(--ia-blue-soft)", padding: "2px 7px", borderRadius: 999, whiteSpace: "nowrap" }}>{t.split(" ")[0]}</span>)}
                    </span>
                    <span style={{ width: 90, textAlign: "right" }}>
                      <span className="tnum" style={{ fontWeight: 700, fontSize: 16, color: bandColor(score) }}>{score}</span>
                      <div style={{ height: 5, borderRadius: 999, background: "var(--ia-offwhite)", marginTop: 4, overflow: "hidden" }}>
                        <div style={{ width: `${score}%`, height: "100%", borderRadius: 999, background: bandColor(score) }} />
                      </div>
                    </span>
                  </div>
                  {open && (
                    <div style={{ padding: "0 16px 16px 60px" }}>
                      {d ? (
                        <ResultsView result={d.scan} onRefresh={() => {}} compact />
                      ) : (
                        <>
                          <div style={{ display: "flex", gap: 7, flexWrap: "wrap", marginBottom: 10 }}>
                            <span style={{ fontSize: 12, fontWeight: 700, color: bandColor(score) }}>{bandLabel(score)} intent</span>
                            <span className="secondary" style={{ fontSize: 12 }}>· {r.confidence} confidence (fast pass){r.inSheet ? " · in Salesforce" : ""}</span>
                          </div>
                          {r.rationale && <p style={{ fontSize: 14, lineHeight: 1.55, margin: "0 0 12px", color: "var(--ia-black)" }}>{r.rationale}</p>}
                          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 8, marginBottom: 12 }}>
                            {SIG_KEYS.map((k) => (
                              <div key={k}>
                                <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, marginBottom: 3 }}>
                                  <span className="secondary">{SIG_LABEL[k]}</span>
                                  <span className="tnum" style={{ fontWeight: 600 }}>{r.signals[k]}/3</span>
                                </div>
                                <div style={{ height: 5, borderRadius: 999, background: "var(--ia-offwhite)", overflow: "hidden" }}>
                                  <div style={{ width: `${(r.signals[k] / 3) * 100}%`, height: "100%", borderRadius: 999, background: r.signals[k] >= 2 ? "var(--ia-blue)" : "var(--ia-gray-2)" }} />
                                </div>
                              </div>
                            ))}
                          </div>
                          {r.evidence.length > 0 && (
                            <div style={{ display: "grid", gap: 6 }}>
                              <span className="eyebrow">Evidence</span>
                              {r.evidence.map((e, j) => (
                                <a key={j} href={e.url} target="_blank" rel="noreferrer" style={{ fontSize: 13, color: "var(--ia-blue)", textDecoration: "none", display: "flex", gap: 8 }}>
                                  <span style={{ fontSize: 11, fontWeight: 700, textTransform: "capitalize", color: "var(--ia-gray-3)", flexShrink: 0, width: 72 }}>{e.category || "source"}</span>
                                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{e.detail || e.url}{e.date ? ` (${e.date})` : ""} →</span>
                                </a>
                              ))}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}

      {ranked.length === 0 && !running && (
        <div style={{ textAlign: "center", padding: "48px 0", color: "var(--ia-gray-3)" }}>
          <p className="secondary">Upload your lists above, then rank them to see the top accounts by buying intent.</p>
        </div>
      )}
    </div>
  );
}

const tieBreak = (r: IntentResult) => r.signals.tech + r.signals.hiring + r.signals.growth + r.signals.pain + r.signals.leadership;
const btnPrimary: React.CSSProperties = { height: 42, padding: "0 20px", borderRadius: 13, border: "none", background: "var(--ia-blue)", color: "var(--ia-white)", fontWeight: 600, fontSize: 15 };
const btnGhost: React.CSSProperties = { height: 42, padding: "0 18px", borderRadius: 13, border: "1px solid var(--ia-gray-1)", background: "var(--ia-white)", color: "var(--ia-blue)", fontWeight: 600, fontSize: 15 };
