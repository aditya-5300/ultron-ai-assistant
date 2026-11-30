"use client";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import type { HealthArticle, HealthBattery, HealthIssue, HealthSample, HealthState } from "@/lib/health/types";
import styles from "./MonitoringDashboard.module.css";
import { latestRefresh, monitorRequest } from "@/lib/health/monitor-client";

interface Pending { action: string; remedy?: string; sampleId?: string; token: string; label: string; expires: number; preview?: unknown; }
const ACTIONS: Record<string, string> = { setBalanced: "Switch to Balanced", restorePowerPlan: "Restore previous power plan", openTaskManager: "Task Manager", openPowerSettings: "Power settings", openStorageSettings: "Storage settings", openEventViewer: "Event Viewer" };
const percent = (value: number | null | undefined) => typeof value === "number" && Number.isFinite(value) ? `${value.toFixed(1)}%` : "Unavailable";
const mwh = (value: number | null | undefined) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? `${Math.round(value).toLocaleString()} mWh` : "Unavailable";
const gib = (value: number | null | undefined) => typeof value === "number" && Number.isFinite(value) ? `${(value / 1073741824).toFixed(1)} GiB` : "Unavailable";
function Chart({ history, getValue, title, color }: { history: HealthSample[]; getValue: (sample: HealthSample) => number | null | undefined; title: string; color: string }) {
  const groups: string[][] = [];
  const first = history[0] ? Date.parse(history[0].time) : 0;
  const last = history.at(-1) ? Date.parse(history.at(-1)!.time) : 0;
  let segment: string[] = [];
  history.forEach((sample, index) => {
    const value = getValue(sample);
    const gap = index > 0 && Date.parse(sample.time) - Date.parse(history[index - 1].time) > Math.max(120000, sample.intervalSeconds * 4000, (last - first) / 160);
    if (value === null || value === undefined || !Number.isFinite(value) || gap) { if (segment.length) groups.push(segment); segment = []; if (value === null || value === undefined || !Number.isFinite(value)) return; }
    const horizontal = last > first ? 42 + (Date.parse(sample.time) - first) / (last - first) * 586 : 335;
    const vertical = 172 - Math.max(0, Math.min(100, value)) / 100 * 148;
    segment.push(`${horizontal.toFixed(1)},${vertical.toFixed(1)}`);
  });
  if (segment.length) groups.push(segment);
  return <div className={styles.chart}><h3>{title}</h3><svg viewBox="0 0 650 210" role="img" aria-label={`${title} history, percent from 0 to 100`}><title>{`${title} · real observed percentages`}</title>{[0, 25, 50, 75, 100].map(level => <g key={level}><line x1="42" x2="628" y1={172 - level * 1.48} y2={172 - level * 1.48} stroke="#183345" /><text x="7" y={176 - level * 1.48} fill="#708d9d" fontSize="10">{level}</text></g>)}{groups.map((points, index) => <g key={index}><polyline points={points.join(" ")} fill="none" stroke={color} strokeWidth="2" />{points.length === 1 && <circle cx={points[0].split(",")[0]} cy={points[0].split(",")[1]} r="3" fill={color} />}</g>)}<text x="42" y="199" fill="#829cae" fontSize="10">{first ? new Date(first).toLocaleTimeString() : "Waiting for data"}</text><text x="628" y="199" textAnchor="end" fill="#829cae" fontSize="10">{last ? new Date(last).toLocaleTimeString() : ""}</text></svg>{!groups.length && <p className={styles.chartEmpty}>No supported observations yet.</p>}</div>;
}
function Article({ article }: { article: HealthArticle }) {
return <article className={styles.article}><div className={styles.row}><h3>{article.title}</h3><span className={styles.tag}>SYNTHETIC KB</span></div><p>{article.disclaimer}</p><p>{article.knowledgeMethod}</p>{article.evidence?.map(source => <p key={source.id}><a href={source.url} target="_blank" rel="noreferrer">{source.title} ↗</a><small>Reviewed {source.reviewed} · {source.scope}</small></p>)}<details><summary>Symptoms, causes and checks</summary><h4>Symptoms</h4><ul>{article.symptoms.map(text => <li key={text}>{text}</li>)}</ul><h4>Possible causes</h4><ul>{article.causes.map(text => <li key={text}>{text}</li>)}</ul><h4>Troubleshooting</h4><ol>{article.checks.map(text => <li key={text}>{text}</li>)}</ol><h4>Prevention</h4><ul>{article.prevention.map(text => <li key={text}>{text}</li>)}</ul>{article.sources.map(url => <a key={url} href={url} target="_blank" rel="noreferrer">Microsoft source reference ↗</a>)}<small>KB {article.id} · revision {article.revision}. Thresholds are application heuristics unless otherwise stated.</small></details></article>;
}
function Issue({ issue, onAction, onFeedback, busy }: { issue: HealthIssue; onAction: (action: string) => void; onFeedback: (key: string, verdict: string) => void; busy: boolean }) {
  return <article className={styles.issue} data-severity={issue.severity}><div className={styles.row}><h3>{issue.title}</h3><span className={styles.tag}>{issue.unverified ? "SENSOR UNVERIFIED" : issue.severity}</span></div><ul>{issue.evidence.map(text => <li key={text}>{text}</li>)}</ul><details><summary>Trace possible causes and future effects</summary><h4>Backward trace · hypotheses, not proof</h4>{issue.causes.map(cause => <p key={cause.label}><strong>{cause.label}</strong><small>{cause.confidence} · {cause.why}</small></p>)}<h4>Forward trace</h4><ul>{issue.forwardTrace.map(text => <li key={text}>{text}</li>)}</ul><h4>Read-only validation first</h4><ol>{issue.checks.map(text => <li key={text}>{text}</li>)}</ol><small>First observed {issue.firstSeen ? new Date(issue.firstSeen).toLocaleString() : "now"} · KB {issue.kbId}</small><div className={styles.actions}><button disabled={busy} onClick={() => onFeedback(issue.key, "useful")}>Useful signal</button><button disabled={busy} onClick={() => onFeedback(issue.key, "false-positive")}>Flag false positive</button></div></details><div className={styles.actions}>{issue.nextActions.map(action => <button disabled={busy} key={action} onClick={() => onAction(action)}>{ACTIONS[action] || action} ↗</button>)}</div></article>;
}
export default function MonitoringDashboard() {
  // This lightweight view reads the health collector's history without loading the orb or camera.
  const [state, setState] = useState<HealthState>();
  const [tab, setTab] = useState("overview");
  const [hours, setHours] = useState(6);
  const [interval, setIntervalSeconds] = useState(30);
  const [retention, setRetention] = useState(7);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [refreshError, setRefreshError] = useState("");
  const [batteryLive, setBatteryLive] = useState<HealthBattery | null>(null);
  const [batteryRefreshError, setBatteryRefreshError] = useState("");
  const refresh = useRef<(() => Promise<void>) | null>(null);
  const [message, setMessage] = useState("");
  const [pending, setPending] = useState<Pending>();
  const [phrase, setPhrase] = useState("");
  const [kbSearch, setKbSearch] = useState("");
  useEffect(() => {
    const poll = latestRefresh<HealthState>(() => monitorRequest({ action: "state", hours }), setState, setRefreshError);
    refresh.current = poll.run;
    const whenVisible = () => { if (!document.hidden) void poll.run(); };
    void poll.run();
    const timer = window.setInterval(() => { if (!document.hidden) void poll.run(true); }, 15000);
    document.addEventListener("visibilitychange", whenVisible);
    return () => {
      poll.invalidate();
      refresh.current = null;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", whenVisible);
    };
  }, [hours]);
  useEffect(() => {
    let active = true;
    const pollBattery = async () => {
      try {
        const data = await monitorRequest({ action: "battery-health" }) as { ok?: boolean; battery?: HealthBattery };
        if (!active) return;
        if (data?.battery && (data.battery.status === "ok" || data.battery.status === "no_battery")) {
          setBatteryLive(data.battery);
          setBatteryRefreshError("");
        } else {
          setBatteryRefreshError(data?.battery?.reason || "Battery health unavailable.");
        }
      } catch (failure) {
        if (!active) return;
        setBatteryRefreshError(failure instanceof Error ? failure.message : "Battery refresh failed.");
      }
    };
    void pollBattery();
    const timer = window.setInterval(() => { if (!document.hidden) void pollBattery(); }, 60000);
    return () => { active = false; clearInterval(timer); };
  }, []);
  useEffect(() => { if (state?.config) { setIntervalSeconds(state.config.intervalSeconds); setRetention(state.config.retentionDays); } }, [state?.config.intervalSeconds, state?.config.retentionDays]);
  useEffect(() => { if (!pending) return; const timer = setTimeout(() => { setPending(undefined); setMessage("Permission expired. Request the exact action again."); }, Math.max(0, pending.expires - Date.now())); return () => clearTimeout(timer); }, [pending]);
  async function perform(payload: Record<string, unknown>) {
    if (busy) return;
    setBusy(true); setError(""); setMessage("");
    try {
      const data = await monitorRequest(payload);
      if (data.approval) { setPending({ action: String(payload.action), remedy: typeof payload.remedy === "string" ? payload.remedy : undefined, sampleId: data.sampleId, ...data.approval, preview: data.preview }); }
      else { setPending(undefined); setMessage(data.message || "Request completed."); }
      await refresh.current?.();
    } catch (failure) { setError(failure instanceof Error ? failure.message : "Request failed."); setPending(undefined); }
    finally { setBusy(false); }
  }
  async function download() {
    try {
      const data = await monitorRequest({ action: "report" });
      const url = URL.createObjectURL(new Blob([JSON.stringify(data.report, null, 2)], { type: "application/json" }));
      const link = document.createElement("a"); link.href = url; link.download = `ultron-health-${new Date().toISOString().slice(0, 10)}.json`; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
      setMessage("Report downloaded locally. It contains process names and selected event metadata; review before sharing.");
    } catch (failure) { setError(String(failure)); }
  }
  const latest = state?.latest;
  const active = state?.issues.filter(issue => issue.status === "active") || [];
  const critical = active.filter(issue => issue.severity === "critical").length;
  const warning = active.filter(issue => issue.severity === "warning").length;
  const unknown = Object.values(latest?.coverage || {}).filter(value => /unavailable|partial|warming|stale/.test(value)).length;
  const battery = latest?.battery;
  const effectiveBattery = batteryLive ?? battery;
  const health = typeof effectiveBattery?.healthPct === "number" && Number.isFinite(effectiveBattery.healthPct)
    ? Math.max(0, Math.min(100, effectiveBattery.healthPct))
    : effectiveBattery?.designCapacity && effectiveBattery.designCapacity > 0 && typeof effectiveBattery.fullCapacity === "number" && effectiveBattery.fullCapacity >= 0
      ? Math.max(0, Math.min(100, Math.round((effectiveBattery.fullCapacity / effectiveBattery.designCapacity) * 1000) / 10))
      : null;
  const noBattery = effectiveBattery?.present === false || effectiveBattery?.status === "no_battery";
  const freePct = latest?.volumes.length ? Math.min(...latest.volumes.map(volume => volume.freePct)) : null;
  const badge = refreshError ? "MONITOR STATUS UNCONFIRMED" : !state ? "CHECKING MONITOR" :
    !state.collectorAlive ? (state.config.enabled ? "COLLECTOR NOT RESPONDING" : "MONITORING STOPPED") :
    state.worker.error ? "COLLECTOR ACTIVE · COLLECTION ERROR" :
    state.freshness === "missing" ? "COLLECTOR ACTIVE · AWAITING SAMPLE" :
    state.freshness === "invalid" || state.freshness === "future" ? "COLLECTOR ACTIVE · INVALID SAMPLE TIME" :
    state.stale ? "COLLECTOR ACTIVE · DATA STALE" : "LOCAL COLLECTOR LIVE";
  return <main className={styles.page}><div className={styles.shell}>
    <header className={styles.header}><Link href="/assistant" className={styles.brand}>ULTRON<span>SYSTEM OBSERVATORY</span></Link><div className={styles.live} data-live={badge === "LOCAL COLLECTOR LIVE"}><span />{badge}</div><Link href="/monitor/shadow">Shadow observability ↗</Link><Link href="/assistant">Back to assistant ↗</Link></header>
    <section className={styles.heading}><div><span className={styles.eyebrow}>OBSERVE / UNDERSTAND / ACT SAFELY</span><h1>A clearer view of your system.</h1><p>Real Windows telemetry. Explainable local models. No silent repairs.</p></div><div className={styles.actions}><button disabled={busy} className={styles.primary} onClick={() => void perform({ action: state?.config.enabled ? "stop" : "start" })}>{state?.config.enabled ? "Stop monitoring" : "Start monitoring"}</button>{state?.config.enabled && !state.collectorAlive && <button disabled={busy} onClick={() => void perform({ action: "start" })}>Restart collector</button>}<button disabled={busy || !state?.collectorAlive} onClick={() => void perform({ action: "sample" })}>Collect now</button><button onClick={() => void download()}>Export report</button></div></section>
    <div className={styles.notice}><strong>Local-first, not surveillance.</strong> Counters, process names and selected event metadata stay in this project. No screenshots, window titles, keystrokes or command lines. The collector continues while the browser/server is closed, but not after sign-out or shutdown. No autostart installed.</div>
    {refreshError && <p className={styles.error} role="alert">Status refresh failed. Current telemetry is unconfirmed. {refreshError}</p>}
    {state?.worker.error && <p className={styles.error} role="status">{state.worker.error}</p>}
    {state?.freshness === "stale" && latest && <p className={styles.error} role="status">Last sample is stale ({new Date(latest.time).toLocaleString()}). Displayed metrics are historical, not current.</p>}
    {(state?.freshness === "invalid" || state?.freshness === "future") && <p className={styles.error} role="status">The last sample timestamp is {state.freshness === "future" ? "in the future" : "invalid"}. Its metrics are not current.</p>}
    {error && <p className={styles.error} role="alert">{error}</p>}{message && <p className={styles.notice} role="status">{message}</p>}
    {pending && <section className={styles.permission} role="alertdialog" aria-label="Monitoring action permission"><span className={styles.eyebrow}>REVIEW · ONE ACTION · 60 SECONDS</span><h2>Permission required</h2><p>{pending.label}</p>{pending.preview !== undefined && <details open><summary>Exact data that will be shared</summary><pre>{JSON.stringify(pending.preview, null, 2)}</pre></details>}<div className={styles.actions}><button disabled={busy} className={styles.primary} onClick={() => void perform({ action: pending.action, remedy: pending.remedy, sampleId: pending.sampleId, token: pending.token })}>Approve once</button><button disabled={busy} onClick={() => { setPending(undefined); setMessage("Declined. No action or cloud analysis was performed."); }}>Decline</button></div></section>}
    <nav className={styles.tabs} aria-label="Monitoring views">{["overview", "knowledge", "history", "settings"].map(item => <button key={item} aria-current={tab === item ? "page" : undefined} onClick={() => setTab(item)}>{item === "knowledge" ? "Synthetic knowledge base" : item[0].toUpperCase() + item.slice(1)}</button>)}</nav>
    {tab === "overview" && <>
      <section className={styles.metrics} aria-label="System health metrics">{[{ title: "CPU load", value: percent(latest?.cpuPct), detail: latest?.cpuPct === null ? "Warming up · needs two polls" : "CPU-time delta · normalized across cores", tone: "cyan" }, { title: "Memory in use", value: percent(latest?.memory.usedPct), detail: `${gib(latest?.memory.availableBytes)} available`, tone: "violet" }, { title: "Battery charge", value: percent(battery?.percent), detail: battery?.acOnline === true ? "AC connected" : battery?.acOnline === false ? "Running on battery" : "Power source unavailable / no battery", tone: "mint" }, { title: "Lowest drive free space", value: percent(freePct), detail: latest?.volumes.map(volume => `${volume.drive} ${gib(volume.freeBytes)} free`).join(" · ") || "Storage readings unavailable", tone: "amber" }].map(metric => <article key={metric.title} className={styles.metric} data-tone={metric.tone}><span>{metric.title}</span><strong>{metric.value}</strong><small>{metric.detail}</small></article>)}</section>
      <div className={styles.summary}><strong>{critical} critical · {warning} warnings · {active.length - critical - warning} informational</strong><span>{unknown} partial/unavailable providers · {state?.totalSamples || 0} retained samples</span><small>{latest ? `Observed ${new Date(latest.time).toLocaleTimeString()} · poll cost ${(latest.durationMs / 1000).toFixed(1)}s · deeper hardware/log checks every 5 min` : "Waiting for the first observation. Start monitoring to begin."}</small></div>
      <section className={styles.panel}><div className={styles.row}><div><span className={styles.eyebrow}>MEASURED, NOT SIMULATED</span><h2>Historical telemetry</h2></div><label>Range <select aria-label="History range" value={hours} onChange={event => setHours(Number(event.target.value))}><option value={1}>1 hour</option><option value={6}>6 hours</option><option value={24}>24 hours</option><option value={168}>7 days</option></select></label></div><div className={styles.chartGrid}><Chart title="CPU usage (%)" history={state?.history || []} getValue={sample => sample.cpuPct} color="#5bdcf3" /><Chart title="Physical RAM used (%)" history={state?.history || []} getValue={sample => sample.memory.usedPct} color="#ac9fff" /><Chart title="Battery charge (%)" history={state?.history || []} getValue={sample => sample.battery?.percent} color="#5ee3b3" /><Chart title="Minimum fixed-volume free space (%)" history={state?.history || []} getValue={sample => sample.volumes.length ? Math.min(...sample.volumes.map(volume => volume.freePct)) : null} color="#efbd76" /></div></section>
      <div className={styles.columns}><section className={styles.panel}><span className={styles.eyebrow}>BACKWARD TRACE</span><h2>Signals & probable causes</h2><p className={styles.muted}>Associations need validation. A single CPU spike is not a fault.</p>{active.length ? active.map(issue => <Issue key={issue.key} issue={issue} busy={busy} onAction={remedy => void perform({ action: "remediate", remedy })} onFeedback={(key, verdict) => void perform({ action: "feedback", key, verdict })} />) : <div className={styles.empty}>{latest ? "No rule-triggered issues observed in the available metrics. This is not an all-hardware health certificate." : "No diagnosis before data."}</div>}</section><section className={styles.panel}><span className={styles.eyebrow}>FORWARD TRACE</span><h2>Risks & trend projections</h2>{latest?.analysis.risks.map(risk => <article key={risk.key} className={styles.risk}><h3>{risk.title}</h3><span className={styles.tag}>{risk.confidence}</span><p>{risk.evidence}</p></article>)}{!latest?.analysis.risks.length && <div className={styles.empty}>No supported projection yet. More representative history may be needed.</div>}<h3>What we cannot infer yet</h3><ul className={styles.muted}>{(latest?.analysis.limitations || ["Collect history first."]).map(text => <li key={text}>{text}</li>)}</ul><div className={styles.model}><strong>Local model</strong><p>{latest?.analysis.baseline.method || "Median/MAD anomaly detection + gated linear trend models."}</p><small>{latest?.analysis.baseline.samples || 0} model observations · CPU baseline median {percent(latest?.analysis.baseline.cpuMedian)}</small></div></section></div>
      <div className={styles.columns}><section className={styles.panel}><span className={styles.eyebrow}>PROCESS ATTRIBUTION</span><h2>Observed resource consumers</h2><p className={styles.muted}>CPU is interval-normalized, not lifetime CPU time. Working sets overlap; summing them is not total RAM usage.</p><div className={styles.tableWrap}><table><thead><tr><th>Process</th><th>PID</th><th>CPU</th><th>Working set</th></tr></thead><tbody>{latest?.processes.map(process => <tr key={`${process.pid}:${process.started}`}><td>{process.name}{process.responding === false ? " · unresponsive" : ""}</td><td>{process.pid}</td><td>{percent(process.cpuPct)}</td><td>{gib(process.memoryBytes)}</td></tr>)}</tbody></table></div></section><section className={styles.panel}><span className={styles.eyebrow}>HARDWARE & COVERAGE</span><h2>Battery and disk evidence</h2><div className={styles.fact}><span>Battery health</span><strong>{noBattery ? "No battery detected" : health !== null ? percent(health) : "Unavailable"}</strong></div><div className={styles.fact}><span>Design capacity</span><strong>{noBattery ? "No battery detected" : mwh(effectiveBattery?.designCapacity)}</strong></div><div className={styles.fact}><span>Full charge capacity</span><strong>{noBattery ? "No battery detected" : mwh(effectiveBattery?.fullCapacity)}</strong></div><div className={styles.fact}><span>Battery cycle count</span><strong>{noBattery ? "No battery detected" : typeof effectiveBattery?.cycles === "number" && effectiveBattery.cycles > 0 ? effectiveBattery.cycles : "Not reported by battery"}</strong></div>{(effectiveBattery?.capacitySource || effectiveBattery?.cyclesSource) && <p className={styles.muted}>Source: {effectiveBattery.capacitySource || effectiveBattery.cyclesSource}{effectiveBattery.observedAt ? ` · ${new Date(effectiveBattery.observedAt).toLocaleTimeString()}` : ""}</p>}{batteryRefreshError && <p className={styles.error} role="status">{batteryLive ? `Stale: battery refresh failed (${batteryRefreshError}); showing last reading from ${batteryLive.observedAt ? new Date(batteryLive.observedAt).toLocaleTimeString() : "earlier"}.` : `Battery health unavailable: ${batteryRefreshError}`}</p>}<p className={styles.muted}>Capacity ratio is not an imminent-failure prediction. Multiple batteries and unsupported sensors are not combined into made-up readings.</p><div className={styles.fact}><span>Active power plan</span><strong>{latest?.powerPlan?.name || "Unavailable"}</strong></div>{latest?.disks.map(disk => <div key={disk.id} className={styles.risk}><h3>Disk {disk.id} · {disk.media}{disk.model ? ` (${disk.model})` : ""}</h3><p>{disk.health || "Health unavailable"} · {disk.temperatureC === null ? `Temperature ${disk.temperatureStatus || "unavailable"}` : `${disk.temperatureC}°C`} · Wear {disk.wearPct === null ? (disk.wearStatus || "unavailable") : `${percent(disk.wearPct)} endurance used (controller counter, not proof of zero physical wear)`}</p>{(disk.source || disk.observedAt) && <small>{disk.source || "Windows Storage"}{disk.observedAt ? ` · updated ${new Date(disk.observedAt).toLocaleTimeString()}` : ""}</small>}</div>)}<details><summary>Telemetry coverage and freshness</summary><ul>{Object.entries(latest?.coverage || {}).map(([key, value]) => <li key={key}><strong>{key}:</strong> {value}</li>)}</ul><small>Deep sensors observed: {latest?.deepTime ? new Date(latest.deepTime).toLocaleString() : "unavailable"}</small></details></section></div>
      <section className={styles.panel}><div className={styles.row}><div><span className={styles.eyebrow}>ADVISORY AI · NEVER EXECUTABLE</span><h2>Optional second opinion</h2></div><button disabled={busy || !latest} onClick={() => void perform({ action: "ai", sampleId: latest?.id })}>Review data for AI analysis</button></div><p className={styles.muted}>AI is off until you approve a particular telemetry snapshot. Your configured provider may charge for analysis. Its answer cannot run commands or change settings.</p>{state?.analyses.map(analysis => <details key={analysis.id}><summary>Second opinion · {new Date(analysis.time).toLocaleString()}</summary><pre className={styles.aiText}>{analysis.text}</pre></details>)}</section>
    </>}
    {tab === "knowledge" && <section className={styles.panel}><span className={styles.eyebrow}>SYNTHETIC, VERSIONED & EXPLAINABLE</span><h2>Troubleshooting library</h2><p className={styles.muted}>These locally authored articles seed the rules; they are not learned vendor advisories. Feedback is recorded, never used to silently weaken safety gates. Historical baselines adapt as representative samples accumulate.</p><input aria-label="Search knowledge base" placeholder="Search symptoms or causes…" value={kbSearch} onChange={event => setKbSearch(event.target.value)} /><div className={styles.kbGrid}>{state?.kb.filter(article => JSON.stringify(article).toLowerCase().includes(kbSearch.toLowerCase())).map(article => <Article key={article.id} article={article} />)}</div></section>}
    {tab === "history" && <section className={styles.panel}><span className={styles.eyebrow}>DETECTION → INVESTIGATION → ACTION → FOLLOW-UP</span><h2>Activity & outcomes</h2><p className={styles.muted}>A successful command is not a proven repair. Signal resolution means the condition was absent for three supported polls; missing sensors do not count as recovery.</p><div className={styles.timeline}>{state?.events.map(event => <article key={event.id}><time>{new Date(event.time).toLocaleString()}</time><span className={styles.tag}>{event.kind}</span><p>{event.detail}</p></article>)}</div><h2>Previously observed signals</h2>{state?.issues.filter(issue => issue.status === "resolved").map(issue => <p key={issue.key} className={styles.muted}>{issue.title} · no longer observed · last signal {issue.lastSeen ? new Date(issue.lastSeen).toLocaleString() : "unknown"}</p>)}</section>}
    {tab === "settings" && <section className={styles.panel}><span className={styles.eyebrow}>BOUNDED COLLECTION & CONTROL</span><h2>Monitoring settings</h2><form className={styles.form} onSubmit={event => { event.preventDefault(); void perform({ action: "config", intervalSeconds: interval, retentionDays: retention }); }}><label>Polling interval<select value={interval} onChange={event => setIntervalSeconds(Number(event.target.value))}>{[15, 30, 60, 120, 300].map(value => <option key={value} value={value}>{value} seconds</option>)}</select></label><label>Local retention<select value={retention} onChange={event => setRetention(Number(event.target.value))}>{[1, 3, 7].map(value => <option key={value} value={value}>{value} days</option>)}</select></label><button disabled={busy}>Save collection settings</button></form><p className={styles.muted}>Storage is local and unencrypted in .ultron/health.sqlite (separate from chat memory). Retention is bounded to 20,160 samples, 2,000 events and 30 AI reports. Hardware/log queries run every five minutes. Short polling increases overhead. No automatic process termination, reboot, file deletion or OS repair is implemented.</p><h3>Approved actions only</h3><div className={styles.actions}>{Object.keys(ACTIONS).map(remedy => <button key={remedy} disabled={busy} onClick={() => void perform({ action: "remediate", remedy })}>{ACTIONS[remedy]}</button>)}</div><h3>Erase monitoring history</h3><p className={styles.muted}>Stop the collector and wait for it to exit first. This is separate from assistant memory. Exports and backups are not deleted.</p><input aria-label="Monitoring deletion phrase" placeholder="DELETE MONITORING HISTORY" value={phrase} onChange={event => setPhrase(event.target.value)} /><button disabled={busy || !!state?.config.enabled || !!state?.collectorAlive || phrase !== "DELETE MONITORING HISTORY"} onClick={() => void perform({ action: "clear", confirm: phrase })}>Delete monitoring history</button></section>}
    <footer className={styles.footer}>Local observability, not a medical or hardware safety certification. For physical swelling, smoke or unusual heat, stop relying on software counters and follow the device maker’s safety guidance.</footer>
  </div></main>;
}
