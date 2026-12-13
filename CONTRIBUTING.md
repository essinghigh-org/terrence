# Contributing to Terrence

## Getting Started

1. Clone the repository
2. Install the exact Bun version pinned in `package.json` (`packageManager`)
3. Run `bun install` at the project root (this also installs the pre-commit hook)
4. Build the frontend: `(cd frontend && bun run build)`
5. Run `(cd backend && bun run index.ts)` to start the server
6. Open `http://localhost:3000` to access the UI

## Development Workflow

### Pre-commit Hook

A pre-commit hook keeps the database schema and its migrations in lockstep. It is automatically installed via `bun run prepare` upon `bun install`, or can be linked manually:

```bash
ln -sf ../../scripts/pre-commit .git/hooks/pre-commit
```

### Code Style

- **TypeScript strict mode** is enforced. Run `bun run typecheck` from the repo root before committing (it typechecks backend and frontend).
- **ESLint** handles linting for backend, frontend, and scripts. Run `bun run lint:budget`; the enforced budget is zero errors and zero warnings.
- **Biome** handles formatting only; its linter and assists (including import organization) are disabled. Run `bun run format` to format supported files, or `bun run format:check` for a read-only repository check. CI enforces this check across the repository. For a focused change, use `bun run biome format --write path/to/file.ts` and `bun run biome format path/to/file.ts`. Style uses two spaces, double quotes, semicolons, LF endings, and a 120-column target.
- Generated migrations, generated assets, runtime data, and fixtures are excluded in `biome.json`. Markdown, YAML, and other unsupported languages are not formatted.
- Use the Biome editor extension for formatting, but keep ESLint diagnostics enabled. Do not enable Biome lint fixes or import organization.
- Keep bulk formatting separate from functional changes. Formatting-only commits are listed in `.git-blame-ignore-revs`; use `git config blame.ignoreRevsFile .git-blame-ignore-revs` locally. Preserve those commits when merging, or update the ignore file to the resulting squash commit afterward.
- The existing pre-commit hook still only handles migration generation; it does not run Biome or rewrite staged files.

### Testing

- All code changes must maintain or improve test coverage.
- For deterministic local reproduction, see [named test profiles](backend/docs/testing-profiles.md).
- Run `bun run test` at the repository root before opening a PR. Use `bun run test:changed` to run affected tests against `master` with each workspace's own setup.
- For a focused backend run, use `(cd backend && bun test tests/unit/env-docs.test.ts)`. The backend preload replaces inherited SQLite and storage paths with temporary ones. A PostgreSQL `DATABASE_URL` selects a disposable database on that server and requires permission to create and drop databases.
- Direct root invocations such as `bun test backend/tests/db/domain-invariants.test.ts` also isolate storage. Run backend and frontend tests separately to select the intended database and load the matching fixtures.
- Write tests alongside new features.
- Existing test patterns:
  - **Backend**: Elysia route tests using `bun:test` with `app.handle()`
  - **Frontend**: React Testing Library with mocked `fetch` via `bun:test-mock`
  - **Flow tests**: `frontend/tests/flows.test.tsx` — integration-level UI flows

### API reference

After changing a route, run `bun --no-env-file backend/scripts/generate-openapi.ts`
from the repository root and review the changes to `backend/openapi.json`.
Run `bun --no-env-file backend/scripts/generate-openapi.ts --check` to compare
both listeners against the checked-in document without writing it. Generation
uses disposable SQLite storage. The check uses relative server URLs.

When a helper sets a response status outside the route handler, add that
method and path to the generator's `delegated` table and exercise the response
in a route test. A shared write handler can return different statuses for
creation, updates and deletion.

### Regression history

Run `bun backend/scripts/regression-history.ts --summary` in a full clone to
check links between past fixes and current property tests. `--gaps` prints
candidate fixes without links. Omit both flags to inspect every non-merge
commit reachable from HEAD, including its changed source and test paths.
The report is JSON and uses tests in the working tree.

Place a line such as `// Regression: 01ea597 fb4cfbe` above a property or
exhaustive test to link it to one or more fixes. Use at least seven hex digits
per commit. Ambiguous or missing links fail the command in a full clone.
The subject filter is a triage aid. A single commit can fix several bugs, and
tests changed alongside a fix may exercise different behavior. Inspect the
linked assertion and run its suite before treating the invariant as verified.

### Compatibility ownership

The ownership manifest in `backend/src/data/compatibility_ownership.json` is the source of truth for major surfaces:

- `core` is first-class Terrence product functionality.
- `provider` is backend/API behavior retained for the official `hashicorp/tfe` provider and does not imply a WebUI.
- `cli` is behavior required by Terraform/OpenTofu remote workflows.
- `internal` covers operation, security, administration, and integration infrastructure.

Do not implement an HCP Terraform or Terraform Enterprise API solely for parity. A new compatibility endpoint must be justified by the official `hashicorp/tfe` provider, Terraform/OpenTofu CLI behavior, or a concrete Terrence product requirement.

### Commit Conventions

Use conventional commits:

| Prefix | Purpose |
|---|---|
| `feat:` | New feature |
| `fix:` | Bug fix |
| `chore:` | Tooling, CI, dependencies |
| `docs:` | Documentation |
| `refactor:` | Code restructuring |
| `test:` | Test additions/modifications |
| `style:` | Formatting, styling |

### Pull Request Process

1. Create a feature branch from `master`
2. Make focused, reviewable commits
3. Run `bun run typecheck` from the repo root — must produce **0 errors**
4. Run `bun run test:backend` — the full backend suite must pass
5. Run `bun run test:frontend` — the full frontend suite must pass
6. If you touched dependencies: `bun run deps:dedupe:check`, `bun run deps:audit`, `bun run knip`, and `bun run check:supply-chain` must pass; CI also enforces `check:bun-version`, `check:bundle-size`, `lint:budget`, and the dependency release-age policy (see `.github/workflows/ci.yml`).
   Release builds publish a deterministic `dependency-manifest.json`, SPDX SBOM, and dependency-change summary derived from `bun.lock`. Package overrides are recorded in [`supply-chain/dependency-exceptions.json`](supply-chain/dependency-exceptions.json) with an owner, disposition, and expiry; do not add a blanket audit or license ignore.
7. Open a PR against `master` using `.github/pull_request_template.md` — including the AI-assistance disclosure when applicable (required by `AGENTS.md`)

## Architecture Notes

### Backend

- **Framework**: [Elysia](https://elysiajs.com/) — a Bun-native HTTP framework
- **Database**: SQLite (default, `DATABASE_URL=file:...`) or PostgreSQL (`DATABASE_URL=postgres://...`) via [Drizzle ORM](https://orm.drizzle.team/) — a dedicated `backend-postgres` CI job covers the pg backend, and there are 50+ pg migrations
- **API Format**: JSON:API (compatible with the Terraform CLI remote-workflow format)
- **Auth**: Bearer token with session rotation
- **Run Execution**: Background worker using `Bun.spawn()` for OpenTofu/Terraform

Key directories:
- `backend/src/routes/` — Route handlers organized by resource
- `backend/src/db/schema.ts` — All table definitions
- `backend/src/lib/` — Shared utilities (auth, cost estimation, pagination)
- `backend/drizzle/` — Database migrations

### Frontend

- **Framework**: React 19 + TypeScript
- **Build**: Bun native bundler (`Bun.build`) with `bun-plugin-tailwind`
- **UI**: Tailwind CSS UI components (built on Base UI, `@base-ui/react`)
- **Testing**: `bun:test` + `Bun.WebView` browser testing + axe-core accessibility
- **State**: Local state with `useState`/`useEffect` — no global state manager
- **API Client**: Custom `fetchApi()` wrapper with token refresh

Key patterns:
- Views live in `frontend/src/views/` as page-level components
- Reusable UI in `frontend/src/components/`
- API calls use the `fetchApi()` helper from `frontend/src/lib/api.ts`
- Response caching is not used — every view fetches fresh data on mount

### Run Pipeline

1. User creates a run via API
2. Backend inserts a run record (status: `pending`)
3. Worker picks up the run, clones/fetches the config
4. Worker invokes OpenTofu/Terraform via `Bun.spawn()`
5. Output is streamed to run logs
6. Cost estimate is generated (via Infracost if available)
7. On completion, status transitions to `planned` / `applied` / `errored`

## Environment Setup

```bash
# Development (the example file lives at the repo root)
cp .env.example .env  # if needed
# Defaults work out of the box with SQLite

# VCS Integration (GitHub App)
export GITHUB_APP_ID="..."
export GITHUB_APP_PRIVATE_KEY="..."
export GITHUB_WEBHOOK_SECRET="..."
```

## Troubleshooting

### TypeScript Errors

```bash
cd backend && bun run typecheck
```

Should produce **0 errors** in strict mode. If you see new errors, check:
- Are you mutating a DB row directly? Use `Record<string, unknown>` for dynamic fields
- Are you using `$inferSelect`/`$inferInsert`? Cast to `Record<string, unknown>` for mutation

### Test Failures

- **Flaky tests**: Run `bun test --rerun-each 3` to detect flakiness
- **Frontend test timeouts**: Check that mock fetch handles all expected URLs
- **DB locked errors**: Ensure no other process has the SQLite DB open

### Docker Build

```bash
docker build --no-cache -t terrence .
```

If SHA256 verification fails for tofu/terraform, the binary versions may need updating. Infracost is intentionally not baked into the image — it is installed on demand at runtime into the storage directory (see `Dockerfile`), so there is no Dockerfile SHA to verify for it.
