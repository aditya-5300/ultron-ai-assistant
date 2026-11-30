# ULTRON — Phase 7C: Final Migration Execution Plan (Maintenance Window)

- **Accepted Baseline**:
  - `ultron_health` provisioned & verified (`ok: true`, `owner: ultron_health`, `14` application tables, `27` indexes, `v1/v2` checksums valid, all `rowCounts: 0`).
  - Hardened staged cutover runner available at `scripts/execute-pg-cutover.cjs` (graceful shutdown without broad `Stop-Process -Force`, `.env.local` backup, 14-table baseline verification, non-secret `cutover-state-*.json` checkpoints, and automatic `.env.local` rollback on post-switch failure).
  - Real PG tests sequential `17/17 PASS`, parallel `17/17 PASS`; `TSC PASS`.
  - Current live state: SQLite active (`health.sqlite`), Capture OFF, Shadow disabled, `R6E HOLD`.

---

## Stage 1 — Stop & Quiesce All SQLite Writers (`NO-GO` until all pass)
Every process that can write `health.sqlite` must be stopped: `scripts/health-worker.cjs` (background or standalone), the Next.js server (`app/api/monitor/route.ts` and `lib/health/actions.ts`), and `shadow/thread.cjs` (disabled).
1. Stop monitoring via UI or loopback API:
   ```powershell
   Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:3000/api/monitor" -ContentType "application/json" -Body '{"action":"stop"}'
   ```
2. Wait for the in-flight query (up to 45s) to exit, then **stop the Next.js server** (`npm run dev` / `npm run start`) so API routes cannot write to `health.sqlite` and so Next.js will reload `.env.local` cleanly on restart.
3. Verify zero SQLite writers remain:
   ```powershell
   Test-Path D:\Codex\ultron-ai-assistant\.ultron\health-worker.lock   # Must be False
   Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'health-worker\.cjs|next' } | Select-Object ProcessId, CommandLine  # Must be empty
   Get-Item D:\Codex\ultron-ai-assistant\.ultron\health.sqlite* | Select-Object Name, Length, LastWriteTime  # Confirm -wal size & timestamp are static
   ```
   **Stop-on-Failure Gate**: If `health-worker.lock` exists or any `health-worker.cjs` / `next` process is still running, **DO NOT** proceed.

---

## Stage 2 — Offline SQLite Backup, WAL Checkpoint & Integrity Check
Create a timestamped backup directory and copy `health.sqlite`, `-wal`, and `-shm` **together** without modifying the original `.ultron/health.sqlite`:
```powershell
Set-Location D:\Codex\ultron-ai-assistant
$ts = Get-Date -Format "yyyyMMdd-HHmmss"
$bakDir = ".\.ultron\backups\health-precutover-$ts"
New-Item -ItemType Directory -Force -Path $bakDir | Out-Null
foreach ($sfx in @("", "-wal", "-shm")) {
  $src = ".\.ultron\health.sqlite$sfx"
  if (Test-Path $src) { Copy-Item $src (Join-Path $bakDir "health.sqlite$sfx") }
}
node -e "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.argv[1]); db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); const r = db.prepare('PRAGMA integrity_check').get(); db.close(); if (r.integrity_check !== 'ok') throw new Error('INTEGRITY_FAIL'); console.log('BACKUP_INTEGRITY=ok');" (Join-Path $bakDir "health.sqlite")
```
**Stop-on-Failure Gate**: Must print `BACKUP_INTEGRITY=ok`.

---

## Stage 3 — Load Temporary Credentials, Dry-Run Baseline & PG Pre-Cutover Dump
Load `ULTRON_PG_URL` into process memory only (never pass `--pg-url` on CLI):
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
1. **Dry-run (zero PG writes)**:
   ```powershell
   node .\scripts\migrate-health-sqlite-to-pg.cjs --source (Join-Path $bakDir "health.sqlite")
   ```
   Save `summary.counts` and `summary.digests` for all 14 tables; verify `targetPreflight.nonEmptyTables` is `[]`.
2. **PG pre-cutover dump** (`pg_dump` prompts or reads `PGPASSWORD` interactively; never pass password on CLI):
   ```powershell
   & "D:\pg17\bin\pg_dump.exe" -Fc -h 127.0.0.1 -p 5432 -U ultron_health -d ultron_health -f ".\.ultron\backups\ultron-pg-precutover-$ts.dump"
   ```

---

## Stage 4 — Transactional Migration (`--execute`) & Parity Gate
```powershell
node .\scripts\migrate-health-sqlite-to-pg.cjs --source (Join-Path $bakDir "health.sqlite") --execute
```
- **Gate**: Every one of the **14 tables** (`health_samples`, `health_settings`, `health_events`, `health_issues`, `health_analyses`, plus 9 `shadow_*` tables) must show `actualCount === expectedCount` and identical `digest` to Stage 3 dry-run.
- Any mismatch automatically executes `ROLLBACK` in PostgreSQL; on failure, **ABORT** and clear `$env:ULTRON_PG_URL` (`Remove-Item Env:\ULTRON_PG_URL`).

---

## Stage 5 — Switch Config, Restart Next.js Server & Start Worker
1. Add `ULTRON_HEALTH_DB=postgres` and `ULTRON_PG_URL=<value>` to gitignored `.env.local` (preserving `AI_PROVIDER`, `GEMINI_API_KEY`, `GEMINI_MODEL`).
2. Clear the temporary shell variable: `Remove-Item Env:\ULTRON_PG_URL -ErrorAction SilentlyContinue`.
3. **Start the Next.js server** (`npm run dev` or `npm run start`) so it loads the updated `.env.local` into `process.env` (which is inherited by `spawn(..., "scripts/health-worker.cjs")` in `app/api/monitor/route.ts`).
   *(Note: if ever launching `health-worker.cjs` standalone without Next.js, use `node --env-file=.env.local scripts/health-worker.cjs`, because `health-worker.cjs` does not parse `.env.local` on its own.)*
4. Start monitoring via API:
   ```powershell
   Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:3000/api/monitor" -ContentType "application/json" -Body '{"action":"start"}'
   ```

---

## Stage 6 — Post-Cutover Smoke Tests (`GO / NO-GO`)
1. Confirm `.ultron/health-worker.lock` is present (`Test-Path .\.ultron\health-worker.lock` is `True`).
2. Poll `POST /api/monitor` (`{"action":"state"}`) twice (~35s apart) and verify:
   - `worker.status === 'running'` and `worker.heartbeat` advances (~10s cadence).
   - `latest.time` advances (~30s cadence) and `totalSamples` increments.
   - `events` contains no `collector-error` entries.
   - `issues`, `history`, and `config` render cleanly.

---

## Stage 7 — Immediate Abort / Rollback & PG-Only Delta Reconciliation
- **Not Lossless for Post-Cutover Writes**: Rolling back to `ULTRON_HEALTH_DB=sqlite` restores pre-cutover `.ultron/health.sqlite` up to `$preCutoverMaxTime`. **Any samples, events, issues, or analyses written only to PostgreSQL after cutover are NOT in `.ultron/health.sqlite`.**
- **Rollback Procedure**:
  1. Stop `health-worker.cjs` (`action: "stop"`), wait for `.ultron/health-worker.lock` removal, and stop the Next.js server.
  2. Capture PG-only delta before touching PostgreSQL:
     ```powershell
     & "D:\pg17\bin\pg_dump.exe" -Fc -h 127.0.0.1 -p 5432 -U ultron_health -d ultron_health -f ".\.ultron\backups\ultron-pg-postrollback-$ts.dump"
     ```
  3. Set `ULTRON_HEALTH_DB=sqlite` (or remove `ULTRON_HEALTH_DB` and `ULTRON_PG_URL` from `.env.local`), **restart the Next.js server** (to clear stale PG env), and start monitoring.
  4. **Reconcile PG-Only Records**: Export rows with `time > $preCutoverMaxTime` (`ORDER BY time ASC, id ASC`) from PostgreSQL or the post-rollback dump for offline archival or controlled reconciliation.

---

## Residual Risks
- **PG Service Outage**: If `postgresql-x64-19` stops post-cutover, `health-worker.cjs` degrades cleanly without crashing, but samples during the outage are not buffered to SQLite.
- **Unquiesced SQLite Copy**: Copying `health.sqlite` without completing Stage 1 will drop in-flight WAL frames.
- **Credential Hygiene**: Never commit `.env.local` or pass passwords via `--pg-url`.
