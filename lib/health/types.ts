export interface HealthProcess { pid: number; name: string; started: string | null; cpuPct: number | null; memoryBytes: number; responding: boolean | null; }
export interface HealthVolume { drive: string; totalBytes: number; freeBytes: number; freePct: number; }
// Explicit sensor status lets the dashboard show why a reading is missing instead of faking 0%.
export type SensorFieldStatus = "ok" | "unsupported" | "permission_denied" | "error" | "stale" | "unavailable";
export interface HealthDisk {
  id: string;
  model?: string | null;
  health: string;
  media: string;
  temperatureC: number | null;
  wearPct: number | null;
  uncorrectedErrors: number | null;
  temperatureStatus?: SensorFieldStatus;
  wearStatus?: SensorFieldStatus;
  source?: string;
  observedAt?: string;
}
export interface HealthBattery {
  present: boolean;
  id?: string | null;
  count?: number;
  percent?: number | null;
  acOnline?: boolean | null;
  charging?: boolean | null;
  discharging?: boolean | null;
  fullCapacity?: number | null;
  designCapacity?: number | null;
  healthPct?: number | null;
  capacitySource?: string;
  cycles?: number | null;
  cyclesStatus?: SensorFieldStatus;
  cyclesSource?: string;
  status?: SensorFieldStatus | "no_battery";
  reason?: string | null;
  observedAt?: string;
}
export interface HealthLog { log: string; recordId: number; id: number; provider: string; level: number; time: string; }
export interface HealthIssue { key: string; kbId: string; title: string; severity: "info" | "warning" | "critical"; evidence: string[]; causes: Array<{ label: string; confidence: string; why: string }>; checks: string[]; nextActions: string[]; backwardTrace: string[]; forwardTrace: string[]; status?: string; firstSeen?: string; lastSeen?: string; unverified?: boolean; }
export interface HealthRisk { key: string; title: string; confidence: string; evidence: string; }
export interface HealthAnalysis { issues: HealthIssue[]; risks: HealthRisk[]; limitations: string[]; baseline: { samples: number; cpuMedian: number | null; cpuMad: number | null; cpuRobustZ: number | null; method: string }; }
export interface HealthSample { id: string; time: string; intervalSeconds: number; platform: string; uptimeSeconds: number; cpuPct: number | null; memory: { totalBytes: number; availableBytes: number; usedPct: number | null }; processes: HealthProcess[]; battery: HealthBattery | null; powerPlan: { id: string; name: string } | null; volumes: HealthVolume[]; disks: HealthDisk[]; logs: HealthLog[]; deepTime: string | null; coverage: Record<string, string>; durationMs: number; analysis: HealthAnalysis; }
export interface HealthArticle { id: string; title: string; symptoms: string[]; causes: string[]; checks: string[]; prevention: string[]; actions: string[]; sources: string[]; synthetic: boolean; revision: string; disclaimer: string; knowledgeMethod: string; evidence: Array<{ id: string; title: string; url: string; reviewed: string; scope: string; checks: string[]; caveat: string }>; }
export interface HealthConfig { enabled: boolean; intervalSeconds: number; retentionDays: number; }
export interface HealthEvent { id: string; time: string; kind: string; detail: string; }
export interface HealthWorker { pid?: number; heartbeat?: number; status?: string; error?: string | null; }
export interface HealthState { config: HealthConfig; worker: HealthWorker; collectorAlive: boolean; stale: boolean; freshness: "missing" | "invalid" | "future" | "stale" | "fresh"; latest: HealthSample | null; history: HealthSample[]; issues: HealthIssue[]; events: HealthEvent[]; analyses: Array<{ id: string; time: string; text: string }>; kb: HealthArticle[]; totalSamples: number; }
