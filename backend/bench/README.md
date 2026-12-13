# Benchmarks

Run from the backend dir: `bun run bench/<file>.ts [--json out.json]`
Run from the frontend dir: `bun run bench/frontend.bench.ts [--json out.json]`

The harness (`bench/harness.ts`) is a tiny warmup + median/p95 runner: this Bun
build has no `bun bench` subcommand. Most files are standalone. The registry and retention benchmarks use the test runner
for disposable SQLite and PostgreSQL databases.

## Files

| File | What it measures |
|---|---|
| `db-queries.ts` | The three hottest runs-table queries (queue scan, workspace run list, scheduled apply) at 60k rows, before/after index creation |
| `pure.bench.ts` | Security headers, url-safety, plan-json counts, notification rendering, runResource serialization, request helpers |
| `http-routes.bench.ts` | Real end-to-end HTTP: boot the app against a temp DB, time authed/unauth requests |
| `openapi.bench.ts` | First request, repeat download and conditional revalidation of the API document. |
| `run-history.bench.ts` | Authenticated run history with 10,000 additional runs, configuration versions, variables and policy diagnostics. Reports SQLite allocation, SQL count, response bytes and CPU time. |
| `run-logs.bench.ts` | Live and archived log slices, authenticated reads and polls after new output arrives. |
| `worker-poll.bench.ts` | Work selection with empty queues, future jobs, exited agents and locked workspaces. |
| `retention.bench.ts` | Cleanup of old state, configurations and runs. Run with `bun --no-env-file test ./bench/retention.bench.ts`. |
| `registry.bench.ts` | Authenticated module and provider search and provider platform resolution. |
| `state.bench.ts` | Encrypted state writes, authenticated history, downloads, resources, dependency graph, outputs and MCP reads. |
| `varsets.bench.ts` | Authenticated workspace variable set refresh with 100 sets and 1,600 variables. |
| `frontend/bench/frontend.bench.ts` | cn() patterns |
| `frontend/bench/diagnostics.bench.ts` | Extract errors and warnings from long engine logs |
| `frontend/bench/run-output.bench.ts` | Render and filter large plan and apply results in jsdom |
| `maintenance.bench.ts` | Compute scheduled maintenance windows |
| `scim-groups.bench.ts` | Change group membership through authenticated SCIM requests |
| `variables.bench.ts` | Prepare plan inputs and resolve workspace variables with overlapping sets. |
| `engine-install.bench.ts` | Install a 64 MiB inert engine ZIP, then serve eight simultaneous requests for that version. |
| `migration-digest.bench.ts` | Verify a 128 MiB SQLite source or a million-row PostgreSQL target with `--postgres`. |

## Additional request workloads (2026-12-13)

These comparisons use Bun 1.4.5 on a shared host. Each script exercises a
specific operation with synthetic inputs. Run it from `backend` with
`bun run bench/<file>`. Copy the same script to `250f830` to measure the old
handler. For the overview, use `--legacy-only` on the old revision or run
both request sequences on the current server. Times are medians and
exclude network latency and browser rendering.

| Script | Workload | Before | After | Other changes |
|---|---|---:|---:|---|
| `admin-overview.ts --users 10` | 10 users, 20 audit entries | 3.78 ms | 0.55 ms | 8 requests → 1 |
| `admin-overview.ts --users 5000` | 5,000 users, 20 audit entries | 95.62 ms | 0.69 ms | 57 requests → 1, response bodies 1,537,159 → 913 bytes |
| `admin-queue.ts` | 200 runs, 64 KiB inputs | 124.6 ms | 5.65 ms | 556 SQL statements → 11 |
| `agent-logs.bench.ts` | Signed 64 KiB upload, 4 MiB state | 8.66 ms | 1.02 ms | 26 SQL statements → 3 |
| `project-updates.bench.ts` | Update metadata on a project with 5,000 workspaces | 26.75 ms | 1.44 ms | Changing the execution mode took 27.39 → 5.76 ms |
| `vcs-status.bench.ts` | Aggregate GitHub status across 10,010 runs with offline transport | 62.5 ms | 4.95 ms | 9 SQL statements → 4 |
| `syslog.bench.ts` | Format a 512-field message | 44.26 ms | 0.43 ms | CPU-only formatting |

The database workloads use temporary SQLite files. The overview replaces
full account, audit and provider lists with counts and a short event list.
The detailed collections are still available on their own pages.

### Private registry

From `backend`, run `TERRENCE_QUERY_COUNT=1 bun --no-env-file test ./bench/registry.bench.ts`.
Use the same benchmark on `c447688` for the baseline. The test harness defaults
to temporary SQLite. For PostgreSQL, supply a disposable test server through
`DATABASE_URL` as described in the test setup.

These are the medians of five alternating pairs on Bun 1.4.5, with one warmup
and 15 measured requests per operation. SQLite and local PostgreSQL 19 ran
side by side. The synthetic catalog had 50 providers, 50 published modules
and one Linux platform per release. All modules used the same local archive
path. Timings include auth and response decoding and exclude network latency.

| Operation | SQLite (ms) | PostgreSQL (ms) | SQL statements on either database |
|---|---:|---:|---:|
| Search 50 modules | 5.36 → 0.91 | 5.19 → 1.14 | 53 → 3 |
| Search 50 providers | 3.32 → 0.92 | 2.80 → 1.01 | 53 → 3 |
| Platforms for 100 provider releases | 4.69 → 0.73 | 4.16 → 0.79 | 104 → 3 |

The server now applies visibility before the search limit and groups releases
per page. A namespace listing over 500 modules uses additional batches.
Published module listings still check local archive availability.

### API discovery

Run `bun --no-env-file backend/bench/openapi.bench.ts` from the repository
root. Copy the benchmark and the same `backend/openapi.json` to `7d67e9a`
to compare handlers without changing the document. Each trial starts a
fresh process with isolated SQLite storage, requests gzip, consumes the
body, tries a conditional request, then warms up ten times and times 100
ordinary downloads. The values below are medians of five paired trials
on the shared host, excluding network time.

| GET /openapi.json | Before | After |
|---|---:|---:|
| First request | 12.53 ms | 17.14 ms |
| Warm request | 2.032 ms | 0.036 ms |
| Process CPU for 100 warm requests | 225.23 ms | 11.51 ms |
| Body with gzip accepted | 732,632 bytes | 25,976 bytes |
| Conditional request | 200, 732,632 bytes | 304, no body |

The first request now creates both representations. The process keeps those
bytes until restart. Identity and gzip have separate validators. Clients
without gzip support still receive the compact JSON.

### Managed tool installation

Run `bun run bench/managed-tool.bench.ts` from `backend` in a fresh process
for each trial. Copy the script to the baseline revision. It streams a
synthetic 64 MiB OPA response into an empty cache in 64 KiB chunks, checks
the installed size and deletes the fixture. It never runs the executable.

Across five paired trials on Linux, median cold installation time fell
from 161.2 to 86.3 ms, process CPU time from 179.2 to 114.9 ms, and peak
process RSS from 313,064 to 69,364 KiB. RSS includes Bun startup and the
mock. Both revisions verify the digest. The new installer streams to a
staging file and verifies it before publication. Network time is excluded.

For engine installs, run `bun --no-env-file bench/engine-install.bench.ts`
in a fresh process under `backend`. It needs `zip` and `unzip`. Copy the
script to `b09761f` to repeat the comparison. The fixture streams an
uncompressed ZIP from a local file in 64 KiB chunks, verifies the release
checksum, unpacks the file and checks the installed bytes. It uses an empty
private cache and never runs the fixture.

Five paired Linux trials with Bun 1.4.5 gave the following medians.

| Engine operation | Before | After |
|---|---:|---:|
| Cold install | 348.4 ms | 289.1 ms |
| Bun process CPU during install | 184.8 ms | 120.5 ms |
| Peak Bun RSS through installation | 322,028 KiB | 82,440 KiB |
| Eight simultaneous requests for the installed version | 315.6 ms | 41.1 ms |

Wall time includes extraction. Process CPU and RSS exclude the external
ZIP utilities. Overlapping requests share the same verification. A later
request checks the file again. The installer now writes the ZIP to private
staging while hashing it, so a rejected response can use temporary disk
space up to the 100 MiB download limit.

### SQLite migration verification

Run `bun run bench/migration-digest.bench.ts` from `backend`. For the
comparison, copy the same script to `751bb81`. The parent process seeds
4,096 rows of approximately 32 KiB. A fresh process hashes them in primary
key order and checks the row count and digest against the original fixture.

Across five alternating trials on Linux with Bun 1.4.5, median elapsed
time fell from 172.3 to 110.0 ms, CPU time from 179.7 to 139.9 ms and
peak process RSS from 385,656 to 72,668 KiB. Reading the source through
a cursor keeps the verifier from holding the entire table in memory.
This measures SQLite verification alone. It excludes the PostgreSQL
copy, network and file checks.

### PostgreSQL migration verification

From `backend`, set `PG_TEST_ADMIN_URL` to a disposable service and run
`bun --no-env-file bench/migration-digest.bench.ts --postgres`. For the
baseline, copy the same script to `1dacdc2`. Each process seeds a temporary
table of one million synthetic log lines and checks the resulting SHA-256.
Timing covers the ordered read and hashing, excluding fixture setup, copying
and the SQLite source. The CPU figure only covers Bun.

| Median of five alternating pairs, Bun 1.4.5 and PostgreSQL 19 on loopback | Before | After |
|---|---:|---:|
| Verification time | 21,147 ms | 712 ms |
| Client CPU | 771 ms | 508 ms |
| Index fetches | 251,500,000 | 1,000,512 |

A forward-only cursor skips the first batch once. The old query scanned
each preceding batch again on every request. Small tables fit in one
query. Mixed-case text keys use the same byte ordering on both engines,
which may require a sort if the PostgreSQL index uses another collation.
Fetch counts depend on the selected query plan.

### Sign-in traffic

Build each revision with `bun run build` and serve the production assets
through the backend. In a clean Chromium profile open `/login`, wait for
the fonts and form, then open it again in the same profile. Count static
HTTP responses including headers and 304s, excluding API requests.

In a loopback replay with Chromium 159, the initial visit transferred
about 246 KB, down from 853 KB. The warm visit transferred 1,339 bytes,
down from 2,808. The two fonts total 48 KB on first load. Keeping
gzip copies beside the assets adds about 698 KB on disk. Bundle hashes
and exact totals vary by build.

## Workspace variable sets (2026-12-13)

Run `bun run bench/varsets.bench.ts` from `backend`. For the baseline, copy
the benchmark to revision `250f830`. It requests `include=vars`, falls back
to one read per set when the response contains only IDs, and verifies all
1,600 values. It measures in-process HTTP handlers and JSON decoding on a
temporary SQLite database. Network latency and browser rendering are excluded.

| Metric | Baseline | Updated |
|---|---:|---:|
| Median refresh time | 43.60 ms | 5.37 ms |
| Requests per refresh | 101 | 1 |
| SQL statements per refresh | 906 | 10 |
| Response body bytes per refresh | 699,916 | 590,106 |
| Process CPU per trial | 1,633 ms | 254 ms |

These are medians across three alternating trials on Bun 1.4.5. Each trial
ran 20 refreshes after three warmups. CPU time includes warmups. The fixture
used an organization owner and raised the test rate limit for the baseline's
101 requests.

## Run history (2026-12-13)

Run `bun run bench/run-history.bench.ts` from `backend`. For the baseline,
copy just that benchmark file into a checkout of `250f830`. Both versions use
the same temporary SQLite fixture and real request handling. The benchmark
creates synthetic data and never invokes an IaC engine.

Each cell below shows the median across three alternating trials on the same
host using Bun 1.4.5. Each trial measures 20 requests after three warmups.
The CPU totals include warmups. All requests return 50 runs.

| Request | Median before → after | CPU before → after | SQL statements before → after |
|---|---|---|---|
| Workspace, first page | 21.08 → 5.17 ms | 541 → 168 ms | 19 → 18 |
| Workspace, page 150 | 69.25 → 4.67 ms | 1,672 → 161 ms | 17 → 16 |
| Organization, first page | 23.39 → 4.78 ms | 597 → 166 ms | 18 → 17 |
| Organization with includes | 23.73 → 5.13 ms | 577 → 172 ms | 21 → 17 |

The workspace history index covers the default sort across statuses,
including the run ID tie-breaker. The fixture used about 824 KiB more
SQLite space (+4%, excluding WAL). Response sizes stayed the same.
These numbers describe this workload on a shared host. PostgreSQL has
the same index and API contract tests, but these timings cover SQLite only.

## Worker polls and run logs (2026-12-13)

Run these commands from `backend`. To reproduce the comparison, copy the
two scripts into the same directory at `e684499`. That revision already
includes the earlier query and agent upload changes.

```sh
bun --no-env-file bench/worker-poll.bench.ts
bun --no-env-file bench/run-logs.bench.ts
bun --no-env-file bench/run-logs.bench.ts --agent-chunks
```

The tables show medians across five paired trials, alternating which
revision ran first. Each script used a temporary SQLite database on a
shared host with Bun 1.4.5. The fixtures used synthetic inputs, disabled
background workers and no external network.

| Work selection | Before | After |
|---|---:|---:|
| Empty queue, three durable claims plus run and schedule checks | 721 µs | 33 µs |
| Process CPU per empty cycle | 844 µs | 54 µs |
| Claim with 10,000 jobs due in the future | 122 µs | 4 µs |
| Check for stale work with 1,000 exited agents | 1,416 µs | 43 µs |
| Check 50 pending runs on a locked workspace | 3,267 µs | 164 µs |

The empty cycle used 2,500 timed iterations per trial. These figures
measure the poll functions directly. The check interval and lease
deadlines are unchanged. Whole-server CPU savings depend on how often the
queues are empty.

| Log read | Before | After |
|---|---:|---:|
| Live, authenticated 4 KiB request, 10,000 × 2 KiB rows | 45.208 ms | 0.897 ms |
| Live, authenticated 4 KiB request, 1,000 × 64 KiB chunks | 78.600 ms | 0.917 ms |
| Live, internal 4 KiB read on those agent chunks | 75.331 ms | 0.050 ms |
| Append one 64 KiB chunk and read the new output | 77.536 ms | 8.693 ms |
| Archive, first internal read, 10,000 rows | 4.016 ms | 4.913 ms |
| Archive, warm authenticated 4 KiB request, 10,000 rows | 2.332 ms | 0.972 ms |
| Archive, warm authenticated 20-row page, 64 KiB chunks | 5.537 ms | 5.581 ms |

Each warm measurement used 20 timed samples per trial, moving the
requested window between reads. Authenticated measurements include
request handling and reading the body in process. They exclude network
transit and browser rendering. Reusing offsets speeds up repeated reads
of an unchanged log. The first archive read pays for building the index.
The live optimization applies to SQLite logs of at most 16,384 rows.
PostgreSQL uses its existing live query.

## Retention (2026-12-13)

Run `bun --no-env-file test ./bench/retention.bench.ts` from `backend`.
SQLite is the default. For PostgreSQL, use a disposable test server and
supply `DATABASE_URL` in the environment. The test preload creates and
drops a separate database. Copy the script to `5ff073b` for the baseline.

The first workspace has 10,000 versions each of state and configuration,
plus 10,000 discarded runs. Only five runs have a log row. This models a
backlog with many superseded runs. A first sweep applies an age limit of
20 days to 30-day-old data. Times include compression and file writes
but exclude seeding, application startup and database teardown.

| Median across five alternating pairs on Linux, Bun 1.4.5 | SQLite before | SQLite after | PostgreSQL 19 before | PostgreSQL 19 after |
|---|---:|---:|---:|---:|
| No policy, no outstanding cleanup | 14.89 ms | 2.55 ms | 15.38 ms | 3.41 ms |
| Count limit, nothing to expire | 14.46 ms | 3.08 ms | 14.65 ms | 4.60 ms |
| First sweep with the age limit | 189.89 ms | 37.72 ms | 578.53 ms | 268.02 ms |
| SQL statements in that sweep | 10,022 | 23 | 10,022 | 21 |
| Application CPU in that sweep | 356.16 ms | 42.21 ms | 460.72 ms | 15.38 ms |
| Repeat before the grace period ends | 16.28 ms | 8.54 ms | 15.34 ms | 15.32 ms |

The first two rows use each process’s last four samples. Each sweep runs
once per process. CPU excludes the separate PostgreSQL server. SQLite
shares the application process. Databases and archives used temporary
storage on the same host. Log-heavy runs still require individual archives.

A second workspace has 65,540 versions and keeps two. All five baseline
PostgreSQL runs exceeded the parameter limit before completing. Each
updated run expired and later purged all 65,538 eligible versions. The
median times were 506 ms and 193 ms. On SQLite the two operations fell
from 131 ms and 157 ms to 50 ms and 75 ms.

## Encrypted state (2026-12-13)

Run `bun run bench/state.bench.ts` from `backend`. The benchmark uses temporary
SQLite storage and real request handlers with 20 synthetic state versions.
Each contains 128 subnets, 4,096 interfaces and one output. For baseline
`250f830`, copy the benchmark over and use that revision's `encryptStatePayload`
separately on the raw state, identical JSON state and serialized outputs.

These are medians across five alternating pairs of runs on Bun 1.4.5,
with both processes restricted to the same four performance cores of an
i9-13900K. Each request has three warmups and nine timed samples per run.
Write times are means per version within each run and include serialization,
encryption and indexing. The host was shared.

| Operation | Wall time before → after (ms) | CPU before → after (ms) |
|---|---|---|
| Write a state version | 40.11 → 13.56 | 42.34 → 14.58 |
| List 20 versions | 29.41 → 12.21 | 30.93 → 13.85 |
| Read current version | 28.51 → 14.51 | 34.86 → 18.87 |
| List outputs | 14.14 → 5.01 | 15.80 → 5.95 |
| Look up an indexed output | 8.54 → 5.72 | 8.63 → 6.19 |
| Look up a missing output ID | 180.95 → 0.47 | 181.33 → 1.14 |
| Download with gzip accepted | 6.93 → 8.57 | 9.10 → 9.46 |
| Read state over MCP | 22.81 → 10.33 | 25.52 → 10.78 |

An output miss used to decrypt each candidate. This fixture has an index
for every version. Older installations may still need the bounded legacy
probe. Gzip reduced the download from 1,392,064 to 69,045 bytes at a cost
of 1.64 ms per request. The database after checkpoint went from 80,080,896
to 76,369,920 bytes. Peak process RSS including setup went from 460,612 to
342,968 KiB. PostgreSQL has separate functional tests and query plans.

### Repeated state downloads (2026-12-13)

From `backend`, run `bun run bench/state.bench.ts --transfers` for 20 versions
with 128 subnets and 4,096 interfaces each. Use `--large` for two versions with
1,024 subnets and 32,768 interfaces each. Copy the same script to `9d2aa83`
for the baseline. Each fixture stores identical encrypted raw and JSON state.
The first warmup checks the downloaded document against the original SHA-256.

These are median times in milliseconds across five alternating pairs on a
shared host with Bun 1.4.5 pinned to four cores. Each operation had three
warmups and 21 timed samples using real handlers and temporary SQLite files.
The last row includes decoding the current-version response and following its
signed URL without a bearer token. Network latency is excluded.

| Operation | 1.39 MB wall | 1.39 MB CPU | 11.24 MB wall | 11.24 MB CPU |
|---|---:|---:|---:|---:|
| Raw state | 4.74 → 2.50 | 5.49 → 3.47 | 31.92 → 16.07 | 33.45 → 17.18 |
| Raw state with gzip | 5.68 → 3.67 | 6.46 → 4.21 | 40.59 → 24.51 | 41.76 → 24.97 |
| JSON state with gzip | 6.14 → 4.64 | 6.79 → 5.33 | 48.48 → 32.26 | 50.95 → 33.24 |
| Current version and signed gzip download | 20.28 → 17.24 | 21.47 → 19.22 | 165.06 → 144.09 | 170.57 → 155.49 |

Raw gzip responses stayed at 69,045 and 549,771 bytes. Median process peak RSS
including setup rose from 321,900 to 339,712 KiB on the smaller workload and
from 799,172 to 820,732 KiB on the larger one.

Each download still checks access, authenticates the current ciphertext and
records an audit event. The process remembers up to 512 fingerprints tying
successful JSON validation to a workspace, version, nonce and authentication
tag. It retains no state bytes in that cache. The first read still parses
the document. Legacy plaintext, base64 and opaque states keep their existing
decoding rules.

## Results (2026-08-15)

### DB queries (60k runs, 200 workspaces) — the headline win

| Query | Before (no index) | After (indexed) | Speedup |
|---|---|---|---|
| pending queue scan (pollWorkerQueue) | 4.14 ms | 0.02 ms | ~207x |
| workspace run list | 3.59 ms | 0.10 ms | ~36x |
| scheduled apply (applyDueScheduledRuns) | 0.15 ms | 0.04 ms | ~4x |

Indexes added: `runs(workspace_id, status, created_at)`,
`runs(status, created_at)`, and `runs(status, scheduled_at)`.

### HTTP end-to-end (temp DB, real app)

| Request | median |
|---|---|
| GET /api/v2/ping (unauth) | 0.084 ms |
| GET /readyz | 0.344 ms |
| GET workspace runs list (50/page, authed) | 3.94 ms |

### Pure functions

Security headers ~0.002 ms/response (CSP memoized; was rebuilt per response),
url-safety corpus 0.023 ms/24 hosts, planJsonResourceCounts(1000) 0.073 ms,
runResource 0.008 ms/run, signedApiURL 0.012 ms.

### Frontend

cn() ~0.75 us/call (twMerge floor), measured across repeated, conditional,
and variant-heavy class lists.

## Dead ends (measured, not assumed)

- **cn() memoization reverted**: a bounded LRU keyed on serialized inputs was
  9-17% SLOWER on realistic conditional-heavy call patterns. Key building +
  Map lookups cost ~0.23 us/call while twMerge itself costs ~0.6 us; the win
  only appeared on pure-string repeated calls. Documented at the cn() call
  site in `frontend/src/lib/utils.ts`.
- runResource, pagination, privateHostReason, notification rendering were all
  measured at microseconds and left untouched.

## Workspace lists (2026-12-13)

From `backend`, run the following on the current source and on `250f830` with the
same `bench/run.ts`, `bench/seed.ts` and `bench/scenarios.ts`.

```sh
bun run bench/run.ts --scenario workspace.dashboard --long-history --memory --iterations 30 --warmup 5
bun run bench/run.ts --scenario workspace.names --memory --iterations 150 --warmup 20
```

Each number is the median of three alternating trials on the same shared host with
Bun 1.4.5 and a fresh SQLite database. Both scenarios exercise authenticated
requests for a team member with access to 50 synthetic workspaces. The dashboard
includes current runs and summary counts across 60,000 runs. The picker requests
only names in an organization with 150 runs. The old server ignores sparse fields.
HTTP status mismatches stop the benchmark.

| Scenario | Median ms | p95 ms | Process CPU ms per request | SQL per request | Uncompressed bytes |
|---|---|---|---|---|---|
| Dashboard | 63.62 → 2.64 | 102.16 → 3.63 | 81.99 → 5.05 | 63 → 12 | 135,526 → 49,676 |
| Picker | 4.03 → 1.08 | 6.32 → 2.03 | 6.57 → 2.53 | 61 → 10 | 115,244 → 9,744 |

The dashboard benefits from the same additional run index as run history.
Memory sampled after seeding includes the fixture and runtime. Peak RSS
was 353 → 346 MiB on the dashboard and 186 → 178 MiB on the picker.

## Access to a large project

From `backend`, run `TERRENCE_QUERY_COUNT=1 bun --no-env-file test ./bench/access.bench.ts`.
For PostgreSQL, point the test harness at a disposable test server. Copy the
same benchmark into `c199919` for the baseline. Each trial creates 5,000
workspaces in a shared project and checks the returned IDs or page size and
total. The table reports the median of five alternating pairs of trials on
the same host. Each trial measured nine requests after one warmup.

| Authenticated request | SQLite before → after | PostgreSQL before → after | SQL statements |
|---|---:|---:|---:|
| Team token, one workspace | 26.29 → 1.37 ms | 26.52 → 1.62 ms | 11 → 9 |
| Team member, first 50 workspaces | 39.75 → 2.86 ms | 48.29 → 3.83 ms | 13 → 10 |
| Tag-scoped token, one workspace | 14.80 → 1.09 ms | 22.04 → 1.01 ms | 28 → 8 |
| Team token, exact MCP name lookup | 20.56 → 0.95 ms | 19.48 → 0.92 ms | 9 → 7 |

The server keeps project grants as project IDs. Single-workspace reads
inspect only that workspace's tags. Lists still evaluate the token's tag
expression across the organization before pagination.
