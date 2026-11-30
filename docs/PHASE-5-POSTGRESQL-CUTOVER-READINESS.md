# ULTRON — Phase 5: PostgreSQL Cutover Readiness Runbook

- **Status**: Cutover-ready architecture (`ULTRON_HEALTH_DB=sqlite|postgres`, default `sqlite`). Shadow inference disabled; Capture OFF; `R6E HOLD`.
- **Scope**: `health.sqlite` (5 core tables + 9 `shadow_*` tables) including `shadow/scheduler.cjs`, `shadow/thread.cjs`, and `shadow/job-pg.cjs`. `memory.sqlite` (`lib/assistantStore.ts`) stays on SQLite.

---

## 1. Pre-Cutover Provisioning (Loopback-Only, Least Privilege)
1. Confirm PostgreSQL 19 is bound to loopback only (`listen_addresses = '127.0.0.1'` in `D:\pg17\data\postgresql.conf`).
2. Provision dedicated production database `ultron_health` owned by restricted role `ultron_health` (`scram-sha-256` auth; no superuser privilege; credentials stored only in gitignored `.env.local`).
3. Apply versioned migrations (`schema_migrations` v1 + v2) via `store.init()` or `migrate-health-sqlite-to-pg.cjs --execute`.

---

## 2. Offline Backup Procedure
1. Stop monitoring (`enabled: false`) and confirm `worker.status === 'stopped'` and `.ultron/health-worker.lock` is removed.
2. Back up SQLite: copy `.ultron/health.sqlite` (+ `-wal` / `-shm` if present) to `.ultron/backups/health-precutover-<YYYYMMDD-HHMMSS>.sqlite`.
3. Back up PostgreSQL target (once initialized):
   ```powershell
   pg_dump -Fc -h 127.0.0.1 -p 5432 -U ultron_health -d ultron_health -f .ultron/backups/ultron-pg-precutover-<YYYYMMDD-HHMMSS>.dump
   ```

---

## 3. One-Shot Migration & Hash/Count Verification
1. Dry-run (default, zero PG writes):
   ```powershell
   node scripts/migrate-health-sqlite-to-pg.cjs --source <path-to-backup-or-health.sqlite> --pg-url $env:ULTRON_PG_URL
   ```
2. Execute transactional import + in-transaction per-row SHA256 (`canonicalRecordHash`) & count verification:
   ```powershell
   node scripts/migrate-health-sqlite-to-pg.cjs --source <path-to-backup-or-health.sqlite> --pg-url $env:ULTRON_PG_URL --execute
   ```
3. Confirm `verification` digests and `actualCount` match dry-run `summary` for all 14 tables (`health_*` + `shadow_*`).

---

## 4. Controlled Cutover & Post-Cutover Rollback / Reconciliation
- **Cutover**: Set `ULTRON_HEALTH_DB=postgres` and `ULTRON_PG_URL` in `.env.local`, start monitoring, and verify `/api/monitor` (`state`), `health-worker.cjs` 10s heartbeat / 30s sample persistence, and training export (`12`-field JSONL + SHA256 manifest).
- **Immediate Rollback**: Stop `health-worker.cjs`, switch `ULTRON_HEALTH_DB=sqlite`, and restart. Pre-cutover `.ultron/health.sqlite` remains untouched and authoritative for pre-cutover history.
- **Post-Cutover Delta Reconciliation**: Capture a post-rollback `pg_dump -Fc` snapshot, then query PostgreSQL rows with `time > $preCutoverMaxTime` (`ORDER BY time ASC, id ASC`) to archive or reconcile samples/events/issues recorded only during the PostgreSQL window.
