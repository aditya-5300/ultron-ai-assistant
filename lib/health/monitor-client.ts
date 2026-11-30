import { publicMessage } from "./monitor-errors.cjs";

const actions = new Set(["state", "start", "stop", "config", "sample", "remediate", "feedback", "ai", "report", "clear"]);

type Check = (value: unknown) => boolean;
const text: Check = v => typeof v === "string";
const num: Check = v => typeof v === "number" && Number.isFinite(v);
const bool: Check = v => typeof v === "boolean";
const nullable = (check: Check): Check => v => v === null || check(v);
const optional = (check: Check): Check => v => v === undefined || check(v);
const list = (check: Check): Check => v => Array.isArray(v) && v.every(check);
const object = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const shape = (fields: Record<string, Check>): Check => v => object(v) &&
  Object.entries(fields).every(([key, check]) => check(v[key]));
const strings = list(text), reading = nullable(num);
const issue = shape({ key: text, title: text, severity: text, kbId: text, evidence: strings,
  causes: list(shape({ label: text, confidence: text, why: text })), checks: strings, nextActions: strings,
  backwardTrace: strings, forwardTrace: strings, firstSeen: optional(text), lastSeen: optional(text), status: optional(text) });
const sample = shape({ id: text, time: text, intervalSeconds: num, durationMs: num, cpuPct: reading,
  memory: shape({ totalBytes: num, availableBytes: num, usedPct: reading }),
  processes: list(shape({ pid: num, name: text, cpuPct: reading, memoryBytes: num, responding: nullable(bool) })),
  volumes: list(shape({ drive: text, freePct: num, freeBytes: num })),
  disks: list(shape({ id: text, media: text, health: text, temperatureC: reading, wearPct: reading })),
  deepTime: nullable(text), powerPlan: nullable(shape({ name: text })),
  battery: nullable(shape({ present: bool, percent: optional(reading), acOnline: optional(nullable(bool)),
    designCapacity: optional(reading), fullCapacity: optional(reading), cycles: optional(reading) })),
  coverage: v => object(v) && Object.values(v).every(text),
  analysis: shape({ issues: list(issue), risks: list(shape({ key: text, title: text, confidence: text, evidence: text })),
    limitations: strings, baseline: shape({ samples: num, method: text, cpuMedian: reading }) }) });
const article = shape({ id: text, title: text, revision: text, disclaimer: text, knowledgeMethod: text,
  symptoms: strings, causes: strings, checks: strings, prevention: strings, sources: strings,
  evidence: list(shape({ id: text, title: text, url: text, reviewed: text, scope: text })) });
const validState = shape({ config: shape({ enabled: bool, intervalSeconds: v => [15, 30, 60, 120, 300].some(n => n === v),
    retentionDays: v => [1, 3, 7].some(n => n === v) }),
  worker: shape({ error: optional(nullable(text)), heartbeat: optional(num), pid: optional(num), status: optional(text) }),
  collectorAlive: bool, stale: bool, freshness: v => ["missing", "invalid", "future", "stale", "fresh"].some(item => item === v),
  latest: nullable(sample), history: list(sample), issues: list(issue), kb: list(article),
  events: list(shape({ id: text, time: text, kind: text, detail: text })),
  analyses: list(shape({ id: text, time: text, text })), totalSamples: v => Number.isSafeInteger(v) && Number(v) >= 0 });

export async function monitorRequest(payload: Record<string, unknown>, send: typeof fetch = fetch) {
  const action = typeof payload.action === "string" && actions.has(payload.action) ? payload.action : "unknown";
  let response: Response;
  try {
    response = await send("/api/monitor", { method: "POST", redirect: "manual",
      headers: { Accept: "application/json", "Content-Type": "application/json" }, body: JSON.stringify(payload) });
  } catch { throw new Error(`Monitoring ${action}: connection failed.`); }
  const media = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  const type = media && ["application/json", "text/html", "text/plain"].includes(media) ? media : media ? "other" : "missing";
  const context = `Monitoring ${action} (HTTP ${response.status}, ${type})`;
  if (response.type === "opaqueredirect" || response.redirected || (response.status >= 300 && response.status < 400))
    throw new Error(`${context}: unexpected redirect.`);
  if (type !== "application/json") throw new Error(`${context}: expected JSON.`);
  const ok = response.ok;
  let data;
  try { data = await response.json(); } catch { throw new Error(`${context}: invalid JSON.`); }
  if (!ok) {
    throw new Error(`${context}: ${publicMessage(data?.code)}`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error(`${context}: expected an object.`);
  if (action === "state" && (!validState(data) || data.stale !== (data.freshness !== "fresh") ||
      (data.latest === null) !== (data.freshness === "missing"))) throw new Error(`${context}: invalid monitoring state.`);
  return data;
}

export function latestRefresh<T>(load: () => Promise<T>, apply: (data: T) => void, report: (message: string) => void) {
  let generation = 0;
  let pending = false;
  return {
    invalidate() { generation++; pending = false; },
    async run(periodic = false) {
      if (periodic && pending) return;
      const ticket = ++generation;
      pending = true;
      try {
        const data = await load();
        if (ticket === generation) { apply(data); report(""); }
      } catch (failure) {
        if (ticket === generation) report(failure instanceof Error ? failure.message : "Refresh failed.");
      } finally {
        if (ticket === generation) pending = false;
      }
    },
  };
}
