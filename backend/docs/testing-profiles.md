# Deterministic local test profiles

The repository has five named operational profiles. They allocate their own
temporary root and use a stable fixture seed, so a failed run does not depend
on the normal Terrence instance under `backend/storage`.

```bash
bun run test:profile:list
bun run test:profile -- unit-api
bun run test:profile -- sqlite-cli --seed eng21 --keep-artifacts
bun run test:profile -- postgres-cli --artifact-dir ./test-artifacts
bun run test:profile -- sandbox
bun run test:profile -- browser
```

`unit-api` runs simulated jobs. `browser` runs the frontend WebView journeys
with an ephemeral server port. The CLI profiles reject `SIMULATED_RUNS=true`.
The SQLite and PostgreSQL profiles run both engines by default. Set
`TERRENCE_E2E_CLI=terraform` or `TERRENCE_E2E_CLI=tofu` to select one.
`sandbox` always runs Terraform and requires the production Landlock helper.

The CLI profiles use the `current` versions in `backend/tests/e2e/cli_matrix.json`.
Set `TERRENCE_E2E_TIER=floor` for the minimum versions or `canary` for the
latest releases. Set `TERRENCE_E2E_SEED` or pass `--seed` to reproduce CLI
fixture names. The default seed is `eng21`.

The PostgreSQL profile expects a local disposable PostgreSQL service. Set
`DATABASE_URL` to an administrative `postgres://` URL to override the local
default. The provider harness creates and drops an isolated test database.

## Saving and replaying a run

`--keep-artifacts` retains the temporary directory. `--artifact-dir <path>`
or `TERRENCE_E2E_RESULTS_DIR` also copies reports there with a profile and
seed prefix.

The printed command and `reproduce.sh` restore the profile, seed, and CLI
engine selection and tier. The script changes to the original checkout.
To replay elsewhere, run the printed command from the same revision and
supply any required settings such as `DATABASE_URL` separately. Canary runs
resolve the latest releases again.

`profile.json` records the command, paths, status, and CLI version selection.
Its `environment` field contains only settings chosen by the runner. The child
still inherits credentials it needs. The runner masks common credentials in
saved stdout and stderr, limits each to 200,000 bytes, and includes the same
logs in `failure.json` on failure. It forwards live output and copies files
produced by the suite unchanged. Review those before sharing.
