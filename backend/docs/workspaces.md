---
title: Workspaces
category: Workspaces and runs
order: 10
description: Choose a configuration source and execution mode, manage locks and schedule destruction.
---

# Workspaces

A workspace is the unit of Terraform execution. It owns a configuration source, variables, runs, and state.

## Create a workspace

Create a workspace from the web interface, the API, or the CLI. The minimum requirement is a name. Names must be unique within the organization.

Workspaces belong to a project. A workspace without a project lives at the organization level.

## Configuration source

Choose a source when you create the workspace.

- **CLI or CI pipeline.** The CLI uploads the configuration during `terraform plan` or `terraform apply`. The API can upload archives directly.
- **Directory on the server.** Mount the configuration at the path shown by the workspace form. This source is separate from [local execution](execution.md#local-execution).
- **Git repository.** Connect the workspace to a repository in a VCS integration. Pushes to the repository create runs.

A VCS-connected workspace refuses applies from the CLI. The server executes the repository checkout instead. See [VCS integrations](vcs.md).

## Working directory

The working directory selects the subdirectory Terraform runs in. It must be a relative path without traversal, and — when the workspace has an uploaded configuration — it must match a directory in the latest configuration version; otherwise saving the workspace fails naming the available top-level entries. A directory that stops matching later (the configuration changed after saving) still fails at plan time with the directory named.

## Execution modes

Workspaces run in one of three modes:

- Remote. The Terrence worker executes the run inside the sandbox.
- Agent. An agent from a registered pool executes the run. Use this when runs must reach networks the server cannot.
- Local. The CLI executes the apply. The CLI must run with a user token that has apply permission for the workspace.

The mode is stored per workspace. See [Execution](execution.md) for the agent model and sandbox.

## Variables

Each workspace carries variables. Terraform variables feed the configuration. Environment variables are exported to the run process. Sensitive values are masked in API responses after creation.

See [Variables](variables.md) for the details.

## Runs and results

Runs appear on the workspace page. Each run produces a plan, and optionally an apply, policy results, cost estimates, and assessment results.

The workspace shows the current state version and the run history. Run logs stream in real time. The State History and Configuration Versions sections expose the timestamps and status of state and configuration changes, while run details expose the event timeline. **Workspace → Insights** adds retained state comparison, resource history, drift review, effective-access/input-impact views, and review-only import/upgrade/dependency tools; see [Workspace and run insights](insights.md). Authorized organization and site administrators can review audit events through the audit log.

## Locking

Lock a workspace to prevent new runs. A locked workspace keeps existing runs but refuses new claims. Locks are manual and do not expire.

Workspace locks are separate from state locks. Terraform state locking still protects concurrent writes.

## Destroying workspaces

Deleting a workspace removes its runs, state versions, and variables. The operation requires the appropriate permission.

Workspace data deletion is irreversible. Export state before deleting a workspace you may need again.

## Auto-destroy

Workspaces can destroy themselves automatically:

- Scheduled: set an explicit destruction time.
- Inactivity: destroy after a period without activity.

Auto-destroy creates a destroy run with auto-apply enabled. The scan runs every 30 seconds by default. See [Auto-destroy](auto-destroy.md).

## Terraform version

Choose an engine and a version when creating the workspace. You can also set **Engine version** in the workspace settings. The same values work with the API’s `terraform-version` field for either engine.

| Version | Release selection |
| --- | --- |
| `latest` | The latest release known to the selected engine. |
| `1.6.10` | Only that version. Use an exact pin for a prerelease. |
| `~> 1.6.0` | The newest stable patch in the 1.6 series. |
| `~> 1.6` | The newest stable 1.x release starting at 1.6. |
| `>= 1.6, < 2.0, != 1.7.0` | The newest stable release satisfying every condition. |

Terrence uses the engine’s cached release list for ranges. See [binary management](execution.md#binary-management) for download behavior and the [Terraform workspace API](https://developer.hashicorp.com/terraform/cloud-docs/api-docs/workspaces) for the provider-facing setting.

## Tags

Workspaces accept tags. Tags filter workspaces in listings and can scope fine-grained token rules.

## Listing and exporting

The workspace list loads 50 rows at a time. Name/tag search, project and run-status filters, locking, and name sorting run on the server before pagination. The matching count follows the query; summary tiles count all workspaces the current credential can access in the organization. Pinned workspaces appear first within the current page.

**Export matching workspaces** explicitly traverses the current query and downloads workspace metadata as JSON. It reports progress and supports cancellation. Each page checks authorization again; a failed or cancelled export never downloads a partial file. Exports stop at 100 pages or 10,000 records; narrow the query for larger organizations. Rate-limit and temporary-unavailable responses are retried up to three times per page, honoring `Retry-After` waits of up to 30 seconds.

### Smaller API responses

On `GET /api/v2/organizations/{organization}/workspaces`, use `fields[workspaces]` to request only the attributes and relationships your client displays. To include the latest run for each workspace, add `include=current_run` and select its fields with `fields[runs]`.

```http
GET /api/v2/organizations/homelab/workspaces?include=current_run&fields[workspaces]=name,current-run&fields[runs]=status
```

Omitting a field list preserves the full response. An empty list keeps resource identifiers and links. Pagination, access checks, and summary counts are independent of the fields selected.

### Reproducing the list benchmark

Build the frontend, then run from `backend` on a host with the browser test dependencies:

```sh
WORKSPACE_SCALE=1 TERRENCE_QUERY_COUNT=1 xvfb-run -a bun test tests/api/workspace_list_scale.test.ts
```

The opt-in test creates an isolated test database with 10,000 workspaces and 20,000 runs, opens the built UI in a real browser, and reports request duration, query count, response bytes, first useful render and post-GC browser heap. Ordinary tests skip this fixture. `WORKSPACE_SCALE_REPORT` optionally saves the JSON result.

A local SQLite comparison on 2026-09-06 against `e6365cfa` measured:

| Measurement | Before | Bounded list |
| --- | ---: | ---: |
| Workspace requests | 100 | 1 |
| Response bytes | 26,828,639 | 133,733 |
| First useful render | 6,052 ms | 639 ms |
| Total workspace request time | 1,187 ms | 24 ms |
| UI database queries | 10,738 | 88 |
| JavaScript heap after GC | 151,803,208 bytes | 5,413,272 bytes |
| Rendered rows | 10,000 | 50 |

These are single-run local measurements, not latency guarantees. Request time includes authorization, database work and serialization, rather than isolated SQL execution. Both builds explicitly selected production React; the baseline build otherwise bundled development React. Both completed measurements used `RATE_LIMIT_MAX=10000`: with the default rate limit the baseline's eager traversal failed before rendering, while the bounded list also passed at the default limit. Functional query tests run against SQLite and PostgreSQL.

### Database query baseline

The backend query benchmark uses a 60,000-row `runs` table spread across 200 workspaces and 30 iterations per query. On 2026-09-06, local SQLite medians and p95 latencies were:

| Query | No index median / p95 | With the three benchmark indexes median / p95 |
| --- | ---: | ---: |
| Pending worker queue | 1.44 / 2.88 ms | 0.01 / 0.02 ms |
| Workspace run list | 1.27 / 1.48 ms | 0.04 / 0.04 ms |
| Confirmed scheduled runs | 0.05 / 0.06 ms | 0.02 / 0.02 ms |

Run `bun run backend/bench/db-queries.ts` to refresh this fixture. The Explorer export and index budgets default to one and two concurrent operations respectively; saturation, queue depth, cancellation, query latency and SQLite busy/locked writes are exposed through `/metrics`.
