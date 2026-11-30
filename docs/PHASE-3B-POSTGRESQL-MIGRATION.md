# ULTRON — Phase 3B: SQLite → PostgreSQL Migration & Cutover Runbook

- **Status**: Migration tooling implemented and tested against synthetic SQLite fixtures. SQLite remains production/default; Capture OFF; `R6E HOLD`.
- **Scope**: `health.sqlite` (5 core tables + 9 `shadow_*` tables). `memory.sqlite` remains on SQLite.

---

## 1. Schema & Field Mapping
| SQLite Table | PostgreSQL Table | Key / Type Transformations |
|---|---|---|
| `samples(id, time, data)` | `health_samples(id, time, data)` | `time` TEXT → `TIMESTAMPTZ` (UTC); `data` TEXT → `JSONB` |
| `settings(key, value)` | `health_settings(key, value)` | `value` TEXT → `JSONB` |
| `events(id, time, kind, detail)` | `health_events(id, time, kind, detail)` | `time` TEXT → `TIMESTAMPTZ` (UTC) |
| `issues(key, data)` | `health_issues(key, last_seen, data)` | `last_seen` extracted from `data.lastSeen \|\| data.firstSeen` → `TIMESTAMPTZ`; `data` → `JSONB` |
| `analyses(id, time, text)` | `health_analyses(id, time, text)` | `time` TEXT → `TIMESTAMPTZ` (UTC) |
| `shadow_status`, `shadow_attempts`, `shadow_checkpoint`, `shadow_findings`, `shadow_consumed`, `shadow_transitions` (v1) | Identical names | `at`/`created_at`/`updated_at` → `BIGINT`; `data` → `JSONB`; `shadow_attempts.id` sequence reset via `setval()` |
| `shadow_runs`, `shadow_eligibility`, `shadow_rebase_guard` (v2) | Identical names | `metrics` → `JSONB`; `shadow_runs.id` sequence reset via `setval()` |

---

## 2. Migration CLI Usage (`scripts/migrate-health-sqlite-to-pg.cjs`)
- **Explicit source required**: `--source <sqlite-path>` is mandatory; production `.ultron/health.sqlite` is never opened implicitly.
- **Read-only source**: Opened with `{ readOnly: true }` inside a `BEGIN ... COMMIT` snapshot transaction.
- **Dry-run by default**: Pass `--execute` to write to PostgreSQL.
- **Non-empty target safety**: Refuses non-empty target tables (`TARGET_NOT_EMPTY`) unless `--on-non-empty=upsert` is explicitly passed.
- **In-transaction verification**: Verifies exact row counts, UTC timestamps, JSON parity, deterministic ordering, and per-row `canonicalRecordHash()` SHA256 digests before `COMMIT`; any mismatch triggers `ROLLBACK`.

---

## 3. Controlled Future Cutover Procedure (Phase 4+, Not Active)
1. **Stop writer**: Set monitoring `enabled: false` and stop `health-worker.cjs`; confirm `worker.status === 'stopped'`.
2. **Backup both stores**:
   - Copy `.ultron/health.sqlite` (+ `-wal`/`-shm` if present) to `.ultron/backups/health-<timestamp>.sqlite`.
   - Run `pg_dump -Fc -h 127.0.0.1 -p 5432 -U ultron_health -d ultron_health -f .ultron/backups/ultron-pg-precutover-<timestamp>.dump`.
3. **Dry-run migration**: Run `migrate-health-sqlite-to-pg.cjs --source <path> --pg-url $env:ULTRON_PG_URL` (no `--execute`) and record per-table counts and SHA256 digests.
4. **Execute migration**: Re-run with `--execute` against the empty target DB; confirm `verification` digests match dry-run digests.
5. **Switch & verify**: Enable PG store (`ULTRON_HEALTH_DB=postgres`), start worker, and verify `/api/monitor` reads and new sample writes.

---

## 4. Post-Cutover Rollback & Data Reconciliation
- **Immediate rollback**: Stop `health-worker.cjs`, switch `ULTRON_HEALTH_DB=sqlite`, and restart. Because `.ultron/health.sqlite` is preserved untouched during cutover, pre-cutover history is immediately intact.
- **Post-cutover delta reconciliation**: Any samples/events/issues written *only* to PostgreSQL after cutover (where `time > maxSqliteTime`) will not exist in `.ultron/health.sqlite`. Before or after rolling back, export post-cutover PG rows (`WHERE time > $preCutoverMaxTime` ordered by `time ASC, id ASC`) and replay or archive them from `.ultron/backups/ultron-pg-postrollback-<timestamp>.dump` if continuity is required.
