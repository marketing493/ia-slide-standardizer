/**
 * ProspectView — "Prospect pipeline" (Phase 1). Upload a list of companies; each is
 * deep-dived with live web search, independently re-checked by a second agent, scored
 * and classified Contact now / Prepare / Not now, with decision-makers (Apollo) and
 * draft opening texts. Results group by outcome and export to a multi-sheet Excel book.
 */
import { useMemo, useRef, useState } from "react";
import { parseAccountsFile, mergeAccounts, type Account } from "../lib/intent";
import { runProspects, downloadWorkbook, estimateProspectCost, type ProspectRecord, type ProspectHandle, type Outcome, type ProspectProfile } from "../lib/prospect";

// Impact Analytics scope defaults (editable product line in the UI).
const DEFAULT_PROFILE: ProspectProfile = {
  product: "Retail AI for merchandise planning, pricing, markdown, inventory, assortment and forecasting",
  capabilityAreas: ["Merchandise planning", "Pricing & markdown", "Inventory & replenishment", "Assortment", "Demand forecasting"],
  competitors: ["Blue Yonder", "o9 Solutions", "RELEX Solutions", "Oracle Retail", "SAP IBP", "Manhattan Associates", "Logility", "ToolsGroup", "Kinaxis", "Anaplan", "Aptos", "SymphonyAI", "Nextail", "Increff", "First Insight", "Revionics", "Pricefx", "Antuit", "John Galt Solutions"],
};

const OUTCOMES: Outcome[] = ["Contact now", "Prepare", "Not now"];
const OUT_COLOR: Record<Outcome, string> = { "Contact now": "#1e7e49", Prepare: "var(--ia-blue)", "Not now": "var(--ia-gray-3)" };
const VERIF_COLOR = (v: string) => (v === "deliverable" ? "#1e7e49" : v === "undeliverable" ? "var(--ia-orange)" : v === "risky" ? "#b7791f" : "var(--ia-gray-3)");

interface FileInfo { name: string; count: number }

export function ProspectView() {
  const [product, setProduct] = useState(DEFAULT_PROFILE.product);
  const [check, setCheck] = useState(true);
  const [emails, setEmails] = useState(false);
  const [files, setFiles] = useState<FileInfo[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [parsing, setParsing] = useState(false);
  const [error, setError] = useState("");
  const [records, setRecords] = useState<ProspectRecord[]>([]);
  const [running, setRunning] = useState(false);
  const [prog, setProg] = useState({ done: 0, total: 0 });
  const [expanded, setExpanded] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const handle = useRef<ProspectHandle | null>(null);

  async function onFiles(list: FileList) {
    setParsing(true); setError("");
    try {
      const parsed: Account[][] = []; const infos: FileInfo[] = [];
      for (const f of Array.from(list)) { const a = await parseAccountsFile(f); parsed.push(a); infos.push({ name: f.name, count: a.length }); }
      const merged = mergeAccounts(...parsed);
      setFiles(infos); setAccounts(merged); setRecords([]); setExpanded(null);
      if (!merged.length) setError("No company domains found. Each file needs a website/domain column.");
    } catch (e) { setError(`Could not read the file: ${(e as Error).message}`); }
    finally { setParsing(false); }
  }

  function start() {
    if (!accounts.length || running) return;
    setRunning(true); setRecords([]); setExpanded(null); setProg({ done: 0, total: accounts.length });
    const profile: ProspectProfile = { ...DEFAULT_PROFILE, product: product.trim() || DEFAULT_PROFILE.product };
    handle.current = runProspects(accounts, { check, emails, profile }, {
      onRecord: (r) => setRecords((p) => [...p, r]),
      onProgress: (done, total) => setProg({ done, total }),
      onDone: () => setRunning(false),
    });
  }
  function cancel() { handle.current?.cancel(); setRunning(false); }

  const grouped = useMemo(() => {
    const ok = records.filter((r) => r.ok && r.scored);
    const g: Record<Outcome, ProspectRecord[]> = { "Contact now": [], Prepare: [], "Not now": [] };
    for (const r of ok) g[r.scored!.outcome].push(r);
    for (const o of OUTCOMES) g[o].sort((a, b) => b.scored!.score - a.scored!.score);
    return g;
  }, [records]);
  const failed = records.filter((r) => !r.ok);
  const pct = prog.total ? Math.round((prog.done / prog.total) * 100) : 0;
  const anyOk = records.some((r) => r.ok && r.scored);

  return (
    <div>
      <div style={{ marginBottom: 20 }}>
        <div className="eyebrow" style={{ marginBottom: 10 }}>Prospect pipeline · account intelligence</div>
        <h1 className="h1" style={{ margin: 0 }}>Who to <span className="accent">write to</span> this week.</h1>
        <p className="secondary" style={{ marginTop: 12, maxWidth: 720 }}>
          Upload a list of companies. Each is deep-dived with live web search — tools in use, dated buying signals, who
          decides — then <strong>independently re-checked by a second agent</strong>, scored, and sorted into
          <strong> Contact now</strong>, <strong>Prepare</strong> and <strong>Not now</strong> with draft opening texts.
          Export the full maker/checker workbook to Excel.
        </p>
        <div style={{ marginTop: 14, maxWidth: 720, padding: "10px 14px", borderRadius: 13, border: "1px solid var(--ia-gray-1)", background: "var(--ia-white)", fontSize: 13, color: "var(--ia-gray-3)", display: "flex", gap: 8 }}>
          <span aria-hidden>ℹ️</span>
          <span>
            Every fact is dated, sourced and confidence-scored, then challenged by a second pass. Decision-makers and their
            <strong> LinkedIn</strong> come from <strong>Apollo</strong>. Turn on <strong>Find emails</strong> to add work
            addresses — Apollo's real email when available (set APOLLO_REVEAL_EMAILS to reveal them), otherwise
            pattern-inferred and marked <em>unverified</em>. Always run a verifier before sending. Web-search heavy, so it
            needs Anthropic credits available.
          </span>
        </div>
      </div>

      {/* Scope + upload */}
      <section className="card" style={{ padding: 20, marginBottom: 20, display: "grid", gap: 14 }}>
        <label style={{ display: "grid", gap: 6 }}>
          <span className="eyebrow">What you sell (one sentence)</span>
          <input value={product} onChange={(e) => setProduct(e.target.value)} disabled={running}
            style={{ height: 40, padding: "0 12px", borderRadius: 10, border: "1px solid var(--ia-gray-1)", background: "var(--ia-white)", fontSize: 14, fontFamily: "inherit", color: "var(--ia-black)" }} />
        </label>
        <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
          <input ref={fileRef} type="file" accept=".csv,.xlsx,.xlsm,.xls,text/csv" multiple style={{ display: "none" }}
            onChange={(e) => { if (e.target.files?.length) onFiles(e.target.files); e.currentTarget.value = ""; }} />
          <button onClick={() => fileRef.current?.click()} disabled={running} style={btnGhost}>{files.length ? "Replace list" : "Upload list (CSV or Excel)"}</button>
          {parsing && <span className="secondary" style={{ fontSize: 13 }}>Reading…</span>}
          <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13, color: "var(--ia-gray-3)" }}>
            <input type="checkbox" checked={check} onChange={(e) => setCheck(e.target.checked)} disabled={running} /> Second-agent check (recommended)
          </label>
          <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13, color: "var(--ia-gray-3)" }}>
            <input type="checkbox" checked={emails} onChange={(e) => setEmails(e.target.checked)} disabled={running} /> Find emails
          </label>
          <div style={{ flex: 1 }} />
          {accounts.length > 0 && !running && <button onClick={start} style={btnPrimary}>Run {accounts.length} (≈ {estimateProspectCost(accounts.length, check, emails)})</button>}
          {running && <button onClick={cancel} style={btnGhost}>Cancel</button>}
        </div>
        {files.length > 0 && (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8, fontSize: 13 }}>
            {files.map((f, i) => <span key={i} className="secondary" style={{ padding: "4px 10px", borderRadius: 999, border: "1px solid var(--ia-gray-1)", background: "var(--ia-offwhite)" }}>{f.name} · {f.count}</span>)}
            <span style={{ padding: "4px 10px", borderRadius: 999, background: "var(--ia-blue-soft)", color: "var(--ia-blue-dark)", fontWeight: 600 }}>{accounts.length} unique</span>
          </div>
        )}
        {error && <div style={{ fontSize: 13, color: "var(--ia-orange)" }}>{error}</div>}
      </section>

      {/* Progress */}
      {running && (
        <div className="card" style={{ padding: 16, marginBottom: 20 }}>
          <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 10, gap: 12 }}>
            <span className="card-title">Deep-diving &amp; re-checking…</span>
            <span className="tnum secondary">{prog.done}/{prog.total} · {pct}%</span>
          </div>
          <div style={{ position: "relative", height: 8, borderRadius: 999, background: "var(--ia-offwhite)", overflow: "hidden" }}>
            <div style={{ position: "absolute", inset: 0, width: `${Math.max(3, pct)}%`, borderRadius: 999, overflow: "hidden", background: "linear-gradient(90deg, var(--ia-blue), var(--ia-blue-dark))", transition: "width 600ms cubic-bezier(.22,.61,.36,1)", animation: "pulse 1.4s ease-in-out infinite" }}>
              <div style={{ position: "absolute", inset: 0, background: "linear-gradient(90deg, transparent, rgba(255,255,255,0.55), transparent)", animation: "bar-shimmer 1.4s linear infinite" }} />
            </div>
          </div>
          <div style={{ marginTop: 12, fontSize: 13 }} className="secondary">
            {grouped["Contact now"].length} Contact now · {grouped.Prepare.length} Prepare · {grouped["Not now"].length} Not now so far. You can leave this open.
          </div>
        </div>
      )}

      {/* Results */}
      {anyOk && (
        <>
          <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 12, flexWrap: "wrap" }}>
            <span className="secondary" style={{ fontSize: 14 }}>{records.filter((r) => r.ok).length} screened{failed.length ? ` · ${failed.length} failed` : ""}</span>
            <div style={{ flex: 1 }} />
            <button onClick={() => downloadWorkbook(records, { product })} style={btnPrimary}>Download Excel workbook</button>
          </div>

          {OUTCOMES.map((o) => grouped[o].length > 0 && (
            <div key={o} style={{ marginBottom: 20 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
                <span style={{ width: 9, height: 9, borderRadius: 999, background: OUT_COLOR[o] }} aria-hidden />
                <h2 className="h2" style={{ margin: 0, fontSize: 17 }}>{o}</h2>
                <span className="secondary" style={{ fontSize: 13 }}>{grouped[o].length}</span>
              </div>
              <div className="card" style={{ padding: 0 }}>
                {grouped[o].map((r, i) => {
                  const open = expanded === r.domain; const d = r.dive!; const s = r.scored!;
                  return (
                    <div key={r.domain || i} style={{ borderTop: i ? "1px solid var(--ia-gray-1)" : undefined }}>
                      <div onClick={() => setExpanded(open ? null : r.domain)} style={{ display: "flex", alignItems: "center", gap: 10, padding: "12px 16px", cursor: "pointer" }}>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontWeight: 500 }}>{r.company}{r.check?.verdict ? <span title="Second-agent verdict" style={{ marginLeft: 8, fontSize: 11, fontWeight: 700, color: OUT_COLOR[o], background: "var(--ia-offwhite)", padding: "2px 7px", borderRadius: 999 }}>{r.check.verdict.split(" ")[0]}</span> : null}</div>
                          <div className="secondary" style={{ fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{r.domain} · {s.reason}</div>
                        </div>
                        <span className="tnum" style={{ fontWeight: 700, fontSize: 16, color: OUT_COLOR[o] }}>{s.score}</span>
                      </div>
                      {open && (
                        <div style={{ padding: "0 16px 16px 16px", display: "grid", gap: 10 }}>
                          {d.summary && <p style={{ margin: 0, fontSize: 14, lineHeight: 1.55 }}>{d.summary}</p>}
                          {(r.people || []).length > 0 && (
                            <div style={{ fontSize: 13 }}>
                              <strong>Who to contact:</strong>{" "}
                              {(r.people || []).slice(0, 3).map((p, j) => (
                                <span key={j}>{j ? "; " : ""}{p.name} ({p.title}){p.linkedinUrl ? <> <a href={p.linkedinUrl} target="_blank" rel="noreferrer" style={{ color: "var(--ia-blue)", fontWeight: 600 }}>in↗</a></> : null}</span>
                              ))}
                            </div>
                          )}
                          {(r.emails || []).length > 0 && (
                            <div style={{ fontSize: 13 }}>
                              <strong>Emails:</strong>
                              <ul style={{ margin: "4px 0 0", paddingLeft: 18, lineHeight: 1.6 }}>
                                {(r.emails || []).slice(0, 5).map((e, j) => (
                                  <li key={j}>
                                    <code>{e.email}</code> — {e.name}
                                    <span style={{ marginLeft: 6, fontSize: 11, fontWeight: 700, padding: "1px 6px", borderRadius: 999, color: "var(--ia-blue-dark)", background: "var(--ia-blue-soft)" }}>{e.via === "apollo" ? "Apollo" : e.via === "hunter" ? "Hunter" : "pattern"}</span>
                                    <span style={{ marginLeft: 4, fontSize: 11, fontWeight: 700, padding: "1px 6px", borderRadius: 999, color: VERIF_COLOR(e.verified), background: "var(--ia-offwhite)" }}>{e.confidence}{e.verified !== "unverified" ? ` · ${e.verified}` : e.via === "apollo" ? "" : " · unverified"}</span>
                                    {e.linkedinUrl ? <> <a href={e.linkedinUrl} target="_blank" rel="noreferrer" style={{ color: "var(--ia-blue)", fontWeight: 600, fontSize: 12 }}>in↗</a></> : null}
                                  </li>
                                ))}
                              </ul>
                            </div>
                          )}
                          {d.opening.hook && (
                            <div style={{ background: "var(--ia-blue-soft)", borderRadius: 10, padding: "10px 12px", fontSize: 13, display: "grid", gap: 4 }}>
                              <div><strong>Hook:</strong> {d.opening.hook}</div>
                              {d.opening.offer && <div><strong>Offer:</strong> {d.opening.offer}</div>}
                              {d.opening.ask && <div><strong>Ask:</strong> {d.opening.ask}</div>}
                            </div>
                          )}
                          {d.signals.length > 0 && (
                            <div style={{ fontSize: 13 }}>
                              <strong>Signals:</strong>
                              <ul style={{ margin: "4px 0 0", paddingLeft: 18, lineHeight: 1.5 }}>
                                {d.signals.slice(0, 5).map((sg, j) => <li key={j}>{sg.polarity === "negative" ? "⚠ " : ""}{sg.detail}{sg.month ? ` (${sg.month})` : ""} — <a href={sg.source} target="_blank" rel="noreferrer" style={{ color: "var(--ia-blue)" }}>source</a></li>)}
                              </ul>
                            </div>
                          )}
                          {r.check?.corrections && r.check.corrections.length > 0 && (
                            <div style={{ fontSize: 13, color: "var(--ia-gray-3)" }}><strong>Checker changed:</strong> {r.check.corrections.join(" · ")}</div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}

          {failed.length > 0 && (
            <div className="card" style={{ padding: "12px 16px", fontSize: 13, color: "var(--ia-orange)" }}>
              {failed.length} couldn't be researched (likely the Anthropic credit/model issue): {failed.slice(0, 3).map((f) => f.company).join(", ")}{failed.length > 3 ? "…" : ""} — {failed[0]?.error}
            </div>
          )}
        </>
      )}

      {!anyOk && !running && (
        <div style={{ textAlign: "center", padding: "48px 0", color: "var(--ia-gray-3)" }}>
          <p className="secondary">Upload a list of companies, then run the pipeline to see who to contact this week.</p>
        </div>
      )}
    </div>
  );
}

const btnPrimary: React.CSSProperties = { height: 42, padding: "0 20px", borderRadius: 13, border: "none", background: "var(--ia-blue)", color: "var(--ia-white)", fontWeight: 600, fontSize: 15 };
const btnGhost: React.CSSProperties = { height: 42, padding: "0 18px", borderRadius: 13, border: "1px solid var(--ia-gray-1)", background: "var(--ia-white)", color: "var(--ia-blue)", fontWeight: 600, fontSize: 15 };
