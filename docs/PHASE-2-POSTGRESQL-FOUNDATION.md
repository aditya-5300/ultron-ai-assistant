# ULTRON — Phase 2: Local PostgreSQL Foundation

- **Decision**: Migrate `health.sqlite` (including `shadow_*` tables) to local PostgreSQL (`127.0.0.1:5432`); keep `memory.sqlite` (`lib/assistantStore.ts`) unchanged on SQLite.
- **Current Default**: SQLite (`lib/health/core.cjs`) remains production/default; zero production files were modified in Phase 2.

---

## 1. Versioned PostgreSQL Schema (`lib/health/postgres/schema.cjs`)
- **Migration v1 (`core-health-v1`)**: `schema_migrations`, `health_samples` (`JSONB`, `(time, id)` index), `health_settings` (`JSONB`), `health_events` (`time DESC`), `health_issues` (`last_seen DESC`, `JSONB`), `health_analyses` (`time DESC`).
- **Migration v2 (`shadow-observability-v2`)**: `shadow_status`, `shadow_attempts`, `shadow_checkpoint`, `shadow_findings` (`JSONB`), `shadow_consumed`, `shadow_transitions` (`JSONB`), `shadow_runs` (`JSONB`), `shadow_eligibility`, `shadow_rebase_guard`.

---

## 2. Async Store Interface & Caller Compatibility Plan (`lib/health/postgres/store-pg.cjs`)
- **Localhost-only security**: `assertLocalPgConfig()` restricts `host` to `127.0.0.1` / `localhost` / `::1`, `max <= 10`, `connectionTimeoutMillis <= 5000`, `statement_timeout <= 5000`, `ssl: false`.
- **Unavoidable Phase 4 Refactors (Sync → Async)**:
  - `app/api/monitor/route.ts` & `lib/health/actions.ts`: `await` all store calls; replace `store.db.prepare("SELECT COUNT(*) ...")` with `await store.historyBounds()`.
  - `scripts/health-worker.cjs`: `await` store calls in `main()`, `stepTrainingExport()`, and `acquire()`/`heartbeat()` (guarding `pulse` against overlapping async calls).
  - `lib/health/training-export.cjs`: `await store.historyPage(...)`, `await store.historyBounds(...)`, `await store.latest()`.
  - `lib/health/shadow/store.cjs`, `thread.cjs`, `observe.cjs`, `export.cjs`: Convert `consume()`, `checkpoint()`, `status()`, `exportReplay()` to async PG transactions.

---

## 3. Migration Verification, Service Outage, Credentials, Backup & Rollback
- **Migration Verification (Phase 3)**: Read `health.sqlite` (`readOnly: true`, worker stopped), batch-insert into PG inside `BEGIN ... COMMIT`, then verify per-table row counts, `MIN(time)`/`MAX(time)`, and `canonicalRecordHash(table, record)` parity.
- **Service Outage Behavior**: If Windows PostgreSQL service is stopped (`ECONNREFUSED`), `health-worker.cjs` logs `collector-error` cleanly without crashing Next.js or touching `health.sqlite`.
- **Credentials & Backup**: Least-privilege local role `ultron_health` (`scram-sha-256`), `ULTRON_PG_URL` in `.env.local` (never logged/committed). Offline `pg_dump -Fc` backups in `.ultron/backups/`.
- **Rollback**: Keep `.ultron/health.sqlite` intact after cutover; rolling back sets `ULTRON_HEALTH_DB=sqlite` (note: samples collected *only* in PostgreSQL post-cutover would need a reverse export or remain in PG).

---

## 4. GO / HOLD for Installing Local PostgreSQL
- **GO** for installing local PostgreSQL (Windows x64) + `pg` npm package in Phase 3, once you authorize installation.
