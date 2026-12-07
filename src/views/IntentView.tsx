/**
 * IntentView — "Intent Ranking". Upload two (or more) lists of companies (CSV or
 * Excel), then score every account 0–100 for BUYING INTENT from public signals and
 * surface the top 200. Results fill in live as batches complete; each row expands to
 * the signal breakdown and cited evidence. Export the ranking (respecting the
 * top-200 filter) to CSV.
 */
import { useMemo, useRef, useState } from "react";
import { toCsv, downloadCsv } from "../lib/csv";
import {
  parseAccountsFile, mergeAccounts, rankAll, estimateCost,
  type Account, type IntentResult, type RankHandle,
} from "../lib/intent";

const TOP = 200;
const SIG_KEYS = ["tech", "hiring", "growth", "pain", "leadership", "fit"] as const;
const SIG_LABEL: Record<(typeof SIG_KEYS)[number], string> = {
  tech: "Tech / initiative", hiring: "Hiring", growth: "Growth", pain: "Pain", leadership: "Leadership", fit: "Fit",
};

const bandColor = (s: number) => (s >= 70 ? "#d9480f" : s >= 45 ? "var(--ia-blue)" : "var(--ia-gray-3)");
const bandLabel = (s: number) => (s >= 70 ? "Hot" : s >= 45 ? "Warm" : "Cool");

interface FileInfo { name: string; count: number }

export function IntentView() {
  const [files, setFiles] = useState<FileInfo[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [parsing, setParsing] = useState(false);
  const [error, setError] = useState("");
  const [results, setResults] = useState<IntentResult[]>([]);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [showAll, setShowAll] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const handleRef = useRef<RankHandle | null>(null);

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
      setFiles(infos);
      setAccounts(merged);
      setResults([]);
      setExpanded(null);
      if (!merged.length) setError("No company names or domains were found in those files. Expected a column with a website/domain (optionally a company name).");
    } catch (e) {
      setError(`Could not read the file: ${(e as Error).message}`);
    } finally {
      setParsing(false);
    }
  }

  function start() {
    if (!accounts.length || running) return;
    setRunning(true);
    setResults([]);
    setExpanded(null);
    setShowAll(false);
    setProgress({ done: 0, total: accounts.length });
    handleRef.current = rankAll(accounts, {
      onBatch: (r) => setResults((prev) => [...prev, ...r]),
      onProgress: (done, total) => setProgress({ done, total }),
      onDone: () => setRunning(false),
    });
  }

  function cancel() {
    handleRef.current?.cancel();
    setRunning(false);
  }

  const ranked = useMemo(
    () => [...results].sort((a, b) => b.score - a.score || tieBreak(b) - tieBreak(a)),
    [results],
  );
  const visible = showAll ? ranked : ranked.slice(0, TOP);

  function exportCsv() {
    const rows = visible.map((r, i) => [
      i + 1, r.name, r.domain, r.score, bandLabel(r.score), r.confidence,
      r.signals.tech, r.signals.hiring, r.signals.growth, r.signals.pain, r.signals.leadership, r.signals.fit,
      r.tags.join(" · "), r.inSheet ? "yes" : "", r.rationale, r.evidence[0]?.url ?? "",
    ]);
    const csv = toCsv(
      ["Rank", "Company", "Domain", "Score", "Band", "Confidence", "Tech", "Hiring", "Growth", "Pain", "Leadership", "Fit", "Signals", "In Salesforce", "Why", "Top source"],
      rows,
    );
    downloadCsv(showAll ? "intent-ranking-all.csv" : "intent-ranking-top200.csv", csv);
  }

  const pct = progress.total ? Math.round((progress.done / progress.total) * 100) : 0;

  return (
    <div>
      <div style={{ marginBottom: 20 }}>
        <div className="eyebrow" style={{ marginBottom: 10 }}>Intent Ranking · account intelligence</div>
        <h1 className="h1" style={{ margin: 0 }}>Rank by <span className="accent">buying intent</span>.</h1>
        <p className="secondary" style={{ marginTop: 12, maxWidth: 680 }}>
          Upload your lists (CSV or Excel), and every account is scored 0–100 for buying intent from public signals —
          hiring, tech & initiative moves, growth, pain, and leadership changes — then the strongest surface at the top.
          Accounts already in the Salesforce book are sharpened with their firmographics automatically.
        </p>
        <div style={{ marginTop: 14, maxWidth: 680, padding: "10px 14px", borderRadius: 13, border: "1px solid var(--ia-gray-1)", background: "var(--ia-white)", fontSize: 13, color: "var(--ia-gray-3)", display: "flex", gap: 8 }}>
          <span aria-hidden>ℹ️</span>
          <span>
            Scores come from each company's <strong>public web footprint</strong> over the last 180 days (we have no licensed
            third-party intent feed). Large, active retailers surface more signal; small or private companies may score low
            simply because little is public — that's low <em>signal</em>, not necessarily low intent. Each row shows the
            evidence behind its score.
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
          <div style={{ flex: 1 }} />
          {accounts.length > 0 && !running && (
            <button onClick={start} style={btnPrimary}>
              Rank {accounts.length} account{accounts.length === 1 ? "" : "s"} (≈ {estimateCost(accounts.length)})
            </button>
          )}
          {running && <button onClick={cancel} style={btnGhost}>Cancel</button>}
        </div>

        {files.length > 0 && (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8, fontSize: 13 }}>
            {files.map((f, i) => (
              <span key={i} className="secondary" style={{ padding: "4px 10px", borderRadius: 999, border: "1px solid var(--ia-gray-1)", background: "var(--ia-offwhite)" }}>
                {f.name} · {f.count}
              </span>
            ))}
            <span style={{ padding: "4px 10px", borderRadius: 999, background: "var(--ia-blue-soft)", color: "var(--ia-blue-dark)", fontWeight: 600 }}>
              {accounts.length} unique account{accounts.length === 1 ? "" : "s"} after de-dupe
            </span>
          </div>
        )}
        <span className="secondary" style={{ fontSize: 13 }}>
          Each file needs a <strong>website/domain</strong> column (a company-name column is optional). Upload two files at
          once — they're merged and de-duplicated by domain. One-time cost; it won't recur.
        </span>
        {error && <div style={{ fontSize: 13, color: "var(--ia-orange)" }}>{error}</div>}
      </section>

      {/* Progress */}
      {running && (
        <div className="card" style={{ padding: 16, marginBottom: 20 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10, gap: 12 }}>
            <span className="card-title">Researching buying intent…</span>
            <span className="tnum secondary">{progress.done}/{progress.total} · {pct}%</span>
          </div>
          <div style={{ position: "relative", height: 8, borderRadius: 999, background: "var(--ia-offwhite)", overflow: "hidden" }}>
            <div style={{
              position: "absolute", inset: 0, width: `${Math.max(3, pct)}%`, borderRadius: 999, overflow: "hidden",
              background: "linear-gradient(90deg, var(--ia-blue), var(--ia-blue-dark))",
              transition: "width 600ms cubic-bezier(.22,.61,.36,1)", animation: "pulse 1.4s ease-in-out infinite",
            }}>
              <div style={{ position: "absolute", inset: 0, background: "linear-gradient(90deg, transparent, rgba(255,255,255,0.55), transparent)", animation: "bar-shimmer 1.4s linear infinite" }} />
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 12 }}>
            <span aria-hidden style={{ width: 8, height: 8, borderRadius: 999, background: "var(--ia-blue)", animation: "pulse 1s ease-in-out infinite" }} />
            <span className="secondary">{results.length} scored so far — ranking updates live. You can leave this open; it keeps running.</span>
          </div>
        </div>
      )}

      {/* Results */}
      {ranked.length > 0 && (
        <>
          <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 12, flexWrap: "wrap" }}>
            <span className="secondary" style={{ fontSize: 14 }}>
              {ranked.length} scored{ranked.length > TOP ? ` · showing ${showAll ? "all" : `top ${TOP}`}` : ""}
            </span>
            <div style={{ flex: 1 }} />
            {ranked.length > TOP && (
              <button onClick={() => setShowAll((v) => !v)} style={btnGhost}>{showAll ? `Show top ${TOP}` : "Show all"}</button>
            )}
            <button onClick={exportCsv} style={btnGhost}>Download CSV</button>
          </div>

          <div className="card" style={{ padding: 0 }}>
            <div style={{ display: "flex", alignItems: "center", padding: "12px 16px", borderBottom: "1px solid var(--ia-gray-1)" }}>
              <span className="eyebrow" style={{ width: 44 }}>#</span>
              <span className="eyebrow" style={{ flex: 1 }}>Company</span>
              <span className="eyebrow" style={{ width: 150, textAlign: "right" }}>Signals</span>
              <span className="eyebrow" style={{ width: 90, textAlign: "right" }}>Score</span>
            </div>
            {visible.map((r, i) => {
              const open = expanded === r.domain;
              return (
                <div key={r.domain || i} style={{ borderTop: "1px solid var(--ia-gray-1)" }}>
                  <div onClick={() => setExpanded(open ? null : r.domain)} style={{ display: "flex", alignItems: "center", padding: "12px 16px", cursor: "pointer" }}>
                    <span className="tnum" style={{ width: 44, fontWeight: 700, color: i < TOP ? "var(--ia-blue)" : "var(--ia-gray-3)" }}>{i + 1}</span>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontWeight: 500, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {r.name}
                        {r.inSheet && <span title="In the Salesforce book" style={{ marginLeft: 8, fontSize: 11, fontWeight: 700, color: "var(--ia-blue)", background: "var(--ia-blue-soft)", padding: "2px 7px", borderRadius: 999 }}>CRM</span>}
                      </div>
                      <div className="secondary" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{r.domain}</div>
                    </div>
                    <span style={{ width: 150, textAlign: "right", display: "flex", gap: 4, justifyContent: "flex-end", flexWrap: "wrap" }}>
                      {r.tags.length === 0 ? <span className="secondary" style={{ fontSize: 12 }}>—</span> :
                        r.tags.slice(0, 3).map((t) => (
                          <span key={t} style={{ fontSize: 11, fontWeight: 600, color: "var(--ia-blue-dark)", background: "var(--ia-blue-soft)", padding: "2px 7px", borderRadius: 999, whiteSpace: "nowrap" }}>{t.split(" ")[0]}</span>
                        ))}
                    </span>
                    <span style={{ width: 90, textAlign: "right" }}>
                      <span className="tnum" style={{ fontWeight: 700, fontSize: 16, color: bandColor(r.score) }}>{r.score}</span>
                      <div style={{ height: 5, borderRadius: 999, background: "var(--ia-offwhite)", marginTop: 4, overflow: "hidden" }}>
                        <div style={{ width: `${r.score}%`, height: "100%", borderRadius: 999, background: bandColor(r.score) }} />
                      </div>
                    </span>
                  </div>
                  {open && (
                    <div style={{ padding: "0 16px 16px 60px" }}>
                      <div style={{ display: "flex", gap: 7, flexWrap: "wrap", marginBottom: 10 }}>
                        <span style={{ fontSize: 12, fontWeight: 700, color: bandColor(r.score) }}>{bandLabel(r.score)} intent</span>
                        <span className="secondary" style={{ fontSize: 12 }}>· {r.confidence} confidence{r.inSheet ? " · in Salesforce" : ""}</span>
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
