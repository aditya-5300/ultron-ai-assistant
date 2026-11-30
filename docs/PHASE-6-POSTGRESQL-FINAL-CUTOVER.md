# ULTRON — Phase 6 & 7A: Final Cutover Safety Runbook & GO/NO-GO Gates

- **Current Status**: `R6E HOLD` active; SQLite (`ULTRON_HEALTH_DB=sqlite`) remains production/default; Capture OFF; Shadow Inference disabled.
- **Scope**: `health.sqlite` (5 core tables + 9 `shadow_*` tables = **14 tables**) → Local Windows PostgreSQL 19 (`127.0.0.1:5432`). `memory.sqlite` (`lib/assistantStore.ts`) remains on SQLite.

---

## 1. Production PostgreSQL Provisioning (Isolated from `ultron_health_dev`)
Run interactively as superuser only when authorized for cutover. **Do not** alter `ultron_health_dev` or its schema/privileges.
1. Verify existing restricted role `ultron_health` has no elevated privileges (`rolsuper = false`, `rolcreatedb = false`, `rolcreaterole = false`):
   ```sql
   SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolcanlogin
   FROM pg_roles WHERE rolname = 'ultron_health';
   ```
   *(If provisioning on a fresh host where `ultron_health` does not exist yet: `CREATE ROLE ultron_health WITH LOGIN PASSWORD '<interactive-secret>' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;`)*
2. Create dedicated production database `ultron_health` without touching `ultron_health_dev`:
   ```sql
   CREATE DATABASE ultron_health OWNER ultron_health;
   \c ultron_health
   REVOKE ALL ON SCHEMA public FROM PUBLIC;
   GRANT ALL ON SCHEMA public TO ultron_health;
   ```
3. Confirm `D:\pg17\data\postgresql.conf` has `listen_addresses = '127.0.0.1'` and `pg_hba.conf` enforces `scram-sha-256` on `127.0.0.1/32` and `::1/128`.
4. Store runtime config only in gitignored `.env.local` (never logged or committed).

---

## 2. Secure Temporary Credentials (No `--pg-url` CLI/History/Log Exposure)
**Never** pass password-bearing `--pg-url` arguments on the command line (visible in shell history and process lists). Load `ULTRON_PG_URL` temporarily into process memory via `Read-Host -AsSecureString` and clear it in `finally`:
```powershell
$secure = Read-Host "Enter ultron_health password" -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
    $pw = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
    $env:ULTRON_PG_URL = "postgresql://ultron_health:$([uri]::EscapeDataString($pw))@127.0.0.1:5432/ultron_health"
}
finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    Remove-Variable pw, secure, bstr -ErrorAction SilentlyContinue
}
```
Clear `$env:ULTRON_PG_URL` immediately after the migration command finishes (`Remove-Item Env:\ULTRON_PG_URL -ErrorAction SilentlyContinue`).

---

## 3. Worker Stop, Ownership & WAL-Safe Offline Backup
1. **Stop All SQLite Writers (`NO-GO` until confirmed)**:
   - Request stop via `POST /api/monitor` (`action: "stop"`).
   - Confirm `.ultron/health-worker.lock` is removed (`Test-Path .\.ultron\health-worker.lock` is `False`).
   - If a stale lockfile remains, inspect its JSON `{ pid, nonce }` and verify no `health-worker.cjs` Node process is alive before manual cleanup; never start a second writer while `pid` is alive.
   - Confirm `health.sqlite-wal` is no longer changing (`LastWriteTime` stable). **Never** copy `health.sqlite` while a writer is active.
2. **Offline Backup & WAL Checkpoint (on the offline copy)**:
   - Copy `health.sqlite`, `health.sqlite-wal`, and `health.sqlite-shm` (all 3 if present) together into `.ultron/backups/health-precutover-<TS>/`.
   - Run `PRAGMA wal_checkpoint(TRUNCATE); PRAGMA integrity_check;` on the **backup copy** (preserving the original `.ultron/health.sqlite` untouched) and verify `integrity_check === 'ok'`.

---

## 4. Preflight, Migration & 14-Table Verification
1. **Dry-Run (Default, Zero PG Writes)**:
   ```powershell
   node scripts/migrate-health-sqlite-to-pg.cjs --source .\.ultron\backups\health-precutover-<TS>\health.sqlite
   ```
   Record `summary.counts` and `summary.digests` across all **14 tables** (`health_samples`, `health_settings`, `health_events`, `health_issues`, `health_analyses`, plus 9 `shadow_*` tables) and verify `targetPreflight.nonEmptyTables` is `[]`.
2. **PG Pre-Cutover Backup**:
   ```powershell
   & "D:\pg17\bin\pg_dump.exe" -Fc -h 127.0.0.1 -p 5432 -U ultron_health -d ultron_health -f .\.ultron\backups\ultron-pg-precutover-<TS>.dump
   ```
3. **One-Shot Transactional Migration (`--execute`)**:
   ```powershell
   node scripts/migrate-health-sqlite-to-pg.cjs --source .\.ultron\backups\health-precutover-<TS>\health.sqlite --execute
   ```
   Confirm `verification` `actualCount === expectedCount` and `digest` matches dry-run for all 14 tables (`ROLLBACK` occurs automatically on any mismatch).

---

## 5. Explicit GO / NO-GO Gates
| Gate | Pass Criteria (`GO`) | Fail Criteria (`NO-GO` → Rollback) |
|---|---|---|
| **Writer Quiescence** | `.ultron/health-worker.lock` absent; no `health-worker.cjs` process; WAL stable | Active writer or stale lock unverified |
| **Data Integrity (14 Tables)** | All 14 tables match dry-run `counts` and `canonicalRecordHash` digests; `schema_migrations` v1+v2 valid | Any count/hash mismatch or `TARGET_NOT_EMPTY` |
| **Worker Health** | New `.ultron/health-worker.lock` acquired; `worker.status === 'running'`; 0 `collector-error` events | Lock conflict, crash, or unhandled PG error |
| **30s Polling & 10s Heartbeat** | `worker.heartbeat` updates every ~10s without overlap; `lastSample` advances every ~30s | Stalled heartbeat (>45s) or missed 30s polls |
| **API Correctness** | `POST /api/monitor` `state` returns `totalSamples`, `latest`, `history`, `issues` | `500`/`503` errors or missing fields |
| **Rollback Readiness** | Pre-cutover `.ultron/health.sqlite` preserved untouched | `.ultron/health.sqlite` modified or missing |

---

## 6. Rollback & Post-Cutover PG-Only Delta Reconciliation
- **Not Instant Lossless**: Rolling back to `ULTRON_HEALTH_DB=sqlite` restores pre-cutover history cleanly up to `$preCutoverMaxTime`, **but any samples, events, issues, or analyses written only to PostgreSQL after cutover are NOT automatically present in `.ultron/health.sqlite`**.
- **Rollback Steps**:
  1. Stop `health-worker.cjs` and confirm `.ultron/health-worker.lock` is removed.
  2. Preserve PG-only records before any PG changes:
     ```powershell
     & "D:\pg17\bin\pg_dump.exe" -Fc -h 127.0.0.1 -p 5432 -U ultron_health -d ultron_health -f .\.ultron\backups\ultron-pg-postrollback-<TS>.dump
     ```
  3. Set `ULTRON_HEALTH_DB=sqlite` (or remove it from `.env.local`) and restart monitoring.
  4. **Delta Reconciliation**: Query PG-only rows (`WHERE time > $preCutoverMaxTime ORDER BY time ASC, id ASC` for `health_samples`, `health_events`, `health_analyses`; `WHERE last_seen > $preCutoverMaxTime` for `health_issues`) from PostgreSQL or the post-rollback dump for offline archival or controlled reconciliation without overwriting pre-cutover SQLite records.
