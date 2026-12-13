---
title: Database
category: Administration
order: 50
description: SQLite and PostgreSQL backends, migrations, and the migration wizard.
---

# Database

## Supported deployment topology

Standalone deployments run exactly **one active Terrence control-plane process**, with either SQLite or PostgreSQL. SQLite remains single-process only. PostgreSQL alone does not enable high availability.

With `TERRENCE_HA_ENABLED=true`, Terrence supports multiple active PostgreSQL-backed API/control-plane replicas and elects a scheduler coordinator through database leases. Each replica must use shared artifact storage and encryption/token/signed-URL secrets, a common public URL, and a unique explicit node ID. Follow the [HA prerequisites and topology](high-availability.md) before adding replicas; remote agents add execution capacity to either deployment model.

Keep the database, artifact storage and encryption/token secrets together in the backup and restore procedure. Standalone failover must stop or fence the old control plane before starting its replacement. HA failover and rolling upgrades use the [coordinator and node-drain procedures](high-availability.md), within the supported application and protocol version window; PostgreSQL replicas serialize migration work. A restore/cutover must fence every old replica before using the restored database, storage and secrets. Follow the [upgrade and recovery procedure](upgrading.md) and [operations guide](operations.md).

Terrence supports two database backends. The backend is selected by `DATABASE_URL`.

## SQLite

The default backend. The database is a file:

```text
DATABASE_URL=file:./storage/terrence.db
```

SQLite runs in WAL mode with foreign keys enforced. The single process shares one connection, which serializes writes.

## PostgreSQL

Set `DATABASE_URL` to a PostgreSQL connection string. Terrence applies its schema migrations at startup. Concurrent PostgreSQL replicas serialize migration work with a session advisory lock, so only one process migrates or verifies a fresh/upgraded schema at a time.

PostgreSQL is recommended when the dataset outgrows SQLite or when you need the database tooling ecosystem, and it is required for [high-availability control-plane deployments](high-availability.md). SQLite remains single-process only.

## Migrations

Schema migrations are generated with Drizzle tooling. Migrations apply:

- At module load for SQLite.
- Explicitly at startup for PostgreSQL.

Do not write migrations by hand. Generate them with the project tooling.

## Migration wizard

The administration database section includes a migration wizard. The wizard moves data between instances or database backends:

1. Export the source database.
2. Restore into the target.
3. Verify the migration.

The wizard handles the schema and the data. Storage artifacts must move separately.

## Boot configuration file

The wizard switches the database backend from inside the UI, but a container cannot permanently change an environment variable. The wizard therefore writes `storage/terrence.json`:

```json
{
  "database": {
    "driver": "postgres",
    "urlSecret": "database-url"
  }
}
```

Precedence (highest wins):

1. `DATABASE_URL` environment variable (never written back to the file). Setting it silently overrides the wizard: after migrating via the wizard, exporting `DATABASE_URL` for SQLite reverts the instance to SQLite on next boot.
2. The boot configuration file.
3. Default: SQLite at `<storage>/terrence.db`.

`urlSecret` names an encrypted blob under `storage/secrets/`; the file never carries the URL in plaintext. A plaintext `url` key is also accepted for deployments that manage the URL out of band. Back up `terrence.json` with the storage directory, and restore it alongside the encryption key and salt: without the matching key, the secret cannot be decrypted.

## Export format

The Postgres-to-SQLite export is a background job (see [Operations](operations.md) for the endpoint list). The export artifact is a SQLite database file built with the source schema and copied rows, verified against the source snapshot (row counts, invariants, content hashes) before the job completes. Content hashing is full-table up to the full-digest limit (5000 rows by default, raisable per export via the 'full-digest-limit' attribute) for tables with a primary key; tables without one always use sampled coverage. Beyond the limit (or without a key) a first-rows sample is hashed (size via 'sample-limit', 1000 by default); the verification report states per-table coverage 'full' or 'sample' with the rows hashed, so a pass on a sampled table is never mistaken for full coverage. There is no import endpoint: feed the file to the migration wizard, which restores from it. The export does not include storage artifacts; move those separately.

## Integrity

The doctor script checks SQLite integrity with the built-in integrity check. See [Operations](operations.md).

## GC and retention

The garbage collector prunes soft-deleted runs and expired data according to the retention policy. `GC_GRACE_PERIOD_DAYS` controls the grace period for deleted runs. Archival (306) is covered by data-retention policies; very large run/audit/log tables (307) are not partitioned today — partitioning is future work.

## Maintenance

Scheduled `ANALYZE` (308) runs via the database's own autovacuum/autovacuum-analyze; no in-app periodic `ANALYZE` is scheduled. `VACUUM` (309) is operator-managed: `VACUUM` on PostgreSQL and SQLite `VACUUM` are not run automatically and are documented as out-of-band maintenance.

## WAL

SQLite WAL growth (310) is bounded by periodic checkpointing (311): `PRAGMA wal_checkpoint(TRUNCATE)` runs at GC intervals. Pathological WAL size (312) is surfaced via database metrics and the storage health check with a configurable threshold.

## Observability

DB write latency (313) is tracked via the pool metrics window. SQLite busy/lock events (314) are latched in `db-pool-metrics` and exposed via `/metrics` as contention signals; WAL work is single-writer, so such events indicate contention rather than corruption.

## Scale limits

SQLite scale limit (315): single-writer, WAL, no replication; recommended for small teams and dev installs. Migrate to PostgreSQL when concurrent write contention or dataset size grows. The migration wizard handles the move.

Consider PostgreSQL when database lock waits increase, WAL checkpoints slow down or backups and restores take too long.

## Verify the copy and switch databases

Keep SQLite and the destination quiet from the start of the copy through the restart. Stop external writers and wait for active work to drain. Leave the destination dedicated to this migration. The wizard takes a snapshot and checks it again before switching. It cannot mirror later writes.

1. Start with an empty PostgreSQL database. The wizard encrypts the saved connection with the storage key and displays only the destination. Keep a backup of the source, keys and artifact storage together.
2. Review the report. Terrence compares row counts, ordered content digests, foreign keys and the target migration journal. A primary key or a non-null, non-partial unique index supplies a stable order. The report identifies any legacy table checked only by count and foreign keys. Encrypted values are compared as stored. The round-trip test separately checks decryption of a representative secret.
3. Restore any missing archives before resuming. The wizard checks configuration, policy set, registry module and module test archives. The report and manifest show counts without disclosing file paths or contents.
4. Remove any `DATABASE_URL` override before selecting **Switch to PostgreSQL**. Terrence pauses SQLite writes, reserves the writer slot and repeats the data, journal and archive checks. The comparison ignores only the API token's last-use timestamp and the controller's heartbeat timestamp. Credential changes still block the switch. If verification or the boot file update fails, the old process resumes writes.
5. Restart Terrence immediately. The running process stays on read-only SQLite after the boot file changes. New write requests receive HTTP 503 with `Retry-After`. Status and the admin restart action remain available with an existing session. If the session expires, restart the service manually. Confirm **PostgreSQL is active** before restoring external writers or sending traffic to the instance.

After an interruption, resume with the saved connection. A retry can insert missing rows, but it leaves existing target rows intact. If a changed or deleted row prevents verification, cancel and copy to a new empty destination. Cancellation keeps both databases intact. Older jobs can still contain a plaintext connection in `migration-wizard.json` until resumed. Protect that file and all backups.

## Portable invariant inventory

CI runs the same domain and upgrade fixtures on both database backends. Test names identify the backend actually used. A separate cross-database step starts the application on SQLite with `PG_TEST_ADMIN_URL` pointing to a disposable PostgreSQL service; explicit PostgreSQL setup failures fail that step.

| Invariant | Executable evidence |
| --- | --- |
| Tables, column defaults, uniqueness, indexes and foreign-key endpoints/actions agree | `tests/db/schema-parity.test.ts` |
| Unique and missing-relationship constraints return redacted conflicts; asynchronous transactions roll back | `tests/db/domain-invariants.test.ts` |
| Baseline and previous bundled migration upgrades preserve identities and constraints; replay is idempotent | `tests/db/upgrade-invariants.test.ts` |
| JSON order, booleans, nulls, millisecond timestamps, membership roles, token hashes and sensitive envelopes survive SQLite → PostgreSQL → SQLite export | `tests/api/db-migration.test.ts` |
| Missing archive references prevent switching; repair and interrupted-state resume repeat verification | `tests/api/db-migration.test.ts`, `tests/unit/migration-artifacts.test.ts` |
| Export snapshot counts, relationships and declared hash coverage match | `tests/api/db-export.test.ts`, `tests/unit/db-transfer-verify.test.ts` |

Run the cross-database fixture from `backend/` with `PG_TEST_ADMIN_URL` set and `DATABASE_URL` absent:

```sh
bun test tests/api/db-migration.test.ts tests/api/db-export.test.ts --max-concurrency=1 --no-orphans
```

The fixture creates and drops disposable target databases. Run `tests/db/domain-invariants.test.ts` and `tests/db/upgrade-invariants.test.ts` once with SQLite defaults and once with a PostgreSQL `DATABASE_URL` to exercise both implementations.

## Performance

Hot paths are indexed:

- Run queue scans by status and creation time.
- Workspace run lists.
- Scheduled applies.
- Workspace listings per organization.

Adding an index to a hot path is a schema change and goes through the migration tooling.

## API surface

- `POST /api/v2/admin/db-export/test-connection`
- `POST /api/v2/admin/db-export`
- `GET /api/v2/admin/db-export/jobs/:job_id`
- `GET /api/v2/admin/db-export`
- `GET /api/v2/admin/db-export/files/:file_name`
- `DELETE /api/v2/admin/db-export/files/:file_name`

## Provider compatibility database checks

`bun test tests/e2e/provider_e2e.test.ts` from `backend` uses isolated SQLite databases by default. With a PostgreSQL `DATABASE_URL`, each provider workflow creates a fresh PostgreSQL database, starts the real server against it, verifies the server's database mode, and drops it after stopping the server. The PostgreSQL account needs permission to create and drop these test databases. An unavailable target fails; the harness does not fall back to SQLite. The regular PostgreSQL CI job includes this workflow for both Terraform and OpenTofu.

The test prints its engine, database kind and sandbox profile, and writes `profile.json` beside its server log. `TERRENCE_E2E_KEEP_WORKDIR=1` retains these artifacts. Database credentials are excluded from the profile. Temporary PostgreSQL databases are always dropped, including when storage is retained for debugging. Fresh-server boot migrates the schema before admin bootstrap and route/background-worker initialization.

The default test security profile is `disabled`. To verify production sandboxing, build `backend/bin/build-landlock-runner.sh` from the repository root, then run the provider test with `TERRENCE_E2E_SECURITY_PROFILE=required`. The Linux host must support Landlock. This profile sandboxes both server-side runs and the actual provider CLI/child processes, using the production helper and filesystem policy. Provider installs stay inside the test workdir. A missing helper or unavailable sandbox fails the test instead of disabling protection. The provider compatibility CI job runs this profile with Terraform.
