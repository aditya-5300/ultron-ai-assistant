# ULTRON — Phase 4: PostgreSQL Application Integration & Cutover Runbook

- **Status**: Application callers refactored for dual-mode (`ULTRON_HEALTH_DB=sqlite|postgres`, default `sqlite`). SQLite remains production/default; Capture OFF; `R6E HOLD`.
- **Scope**: `health-worker.cjs`, `app/api/monitor/route.ts`, `lib/health/actions.ts`, `lib/health/training-export.cjs`, `lib/health/collection-capture.cjs`, `lib/health/shadow/observe.cjs`, and `lib/health/postgres/store-pg.cjs`.

---

## 1. Dual-Mode Store Selection & Async Safety
- **Selector**: [store.cjs](file:///D:/Codex/ultron-ai-assistant/lib/health/store.cjs) (`resolveHealthDbMode`, `createHealthStore`) defaults to `sqlite` when `ULTRON_HEALTH_DB` is unset, and rejects any value other than `sqlite` or `postgres`.
- **Loopback security**: PostgreSQL connections enforce loopback-only (`127.0.0.1`, `localhost`, `::1`), bounded pool (`max <= 8`), and `statement_timeout <= 5000ms` via `assertLocalPgConfig`.
- **Non-blocking monitoring & heartbeats**: `health-worker.cjs` serializes async `heartbeat()` writes with an in-flight coalescing guard so 10s heartbeat ticks never overlap or stall the 30s collection loop during a PostgreSQL outage.
- **Direct `store.db` removal**: `app/api/monitor/route.ts` now uses `await store.historyBounds()` instead of `store.db.prepare("SELECT COUNT(*) ...")`.

---

## 2. Outage & Timeout Behavior
- If PostgreSQL stops or times out (`ECONNREFUSED` / `statement_timeout`):
  - `health-worker.cjs` catches errors inside the collection loop, calls `progress.failed()`, logs safely without crashing, and retries on the next 30s interval.
  - `app/api/monitor/route.ts` and `observe.cjs` return `503` / `ACTION_FAILED` cleanly without leaking credentials or stack traces.
  - `saveSample()` wraps sample insert, issue detection/3-miss resolution, events, and retention deletes in a single `BEGIN ... COMMIT` transaction so partial state or duplicate issues cannot occur.

---

## 3. Backup, Controlled Cutover, Rollback & Reconciliation
1. **Pre-cutover backup**:
   - Stop `health-worker.cjs` (`enabled: false`, verify `worker.status === 'stopped'`).
   - Back up `.ultron/health.sqlite` (+ `-wal`/`-shm`) to `.ultron/backups/health-<ts>.sqlite`.
   - Back up PostgreSQL target (if initialized) with `pg_dump -Fc -h 127.0.0.1 -p 5432 -U ultron_health -d ultron_health -f .ultron/backups/ultron-pg-precutover-<ts>.dump`.
2. **One-shot migration & verification**:
   - Dry-run: `node scripts/migrate-health-sqlite-to-pg.cjs --source <path> --pg-url $env:ULTRON_PG_URL`
   - Execute: `node scripts/migrate-health-sqlite-to-pg.cjs --source <path> --pg-url $env:ULTRON_PG_URL --execute`
   - Confirm per-table counts and `canonicalRecordHash()` digests match.
3. **Cutover**:
   - Set `ULTRON_HEALTH_DB=postgres` and `ULTRON_PG_URL` in `.env.local` (never committed).
   - Start monitoring and verify `/api/monitor` (`state`), `/api/monitor/shadow` (`status`), and `saveSample()` writes.
4. **Post-cutover rollback & record reconciliation**:
   - Stop `health-worker.cjs`, remove/reset `ULTRON_HEALTH_DB=sqlite`, and restart. Pre-cutover `.ultron/health.sqlite` remains intact.
   - Any rows written *only* to PostgreSQL after cutover (`time > preCutoverMaxTime`) are preserved in PostgreSQL / `pg_dump -Fc` backup (`.ultron/backups/ultron-pg-postrollback-<ts>.dump`) and can be exported in `(time ASC, id ASC)` order for reconciliation without overwriting pre-cutover SQLite history.
