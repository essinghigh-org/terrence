---
title: Compatibility version policy
category: Compatibility
order: 10
description: How Terrence tracks Terraform/OpenTofu remote-workflow compatibility.
---

# Compatibility version policy

Terrence tracks support for each Terraform Enterprise workflow through versioned tests. Check the provider release, CLI matrix and feature limits together.

## Contracts

- Terraform and OpenTofu remote workflows are tested as CLI behavior.
- The official `hashicorp/tfe` provider is tested against the released version recorded in `backend/src/data/provider_surface.json`.
- Terrence-native product behavior is tested by the normal API and WebUI suites.

See [Compatibility contracts](compatibility.md) for the ownership model and current limits.

## Discovery version

The single source of truth for the remote-workflow discovery version is the `COMPATIBILITY_VERSION` constant in `backend/src/lib/constants.ts`:

```ts
export const COMPATIBILITY_VERSION =
  process.env.TERRENCE_COMPATIBILITY_VERSION?.trim() ||
  process.env.TERRENCE_TFE_COMPATIBILITY_VERSION?.trim() ||
  "2.5.0";
```

This constant drives the discovery headers emitted by the server:

- `TFE-Version`
- `X-TFE-Version`
- `X-TFE-Current-Version`

These names are preserved because Terraform clients read them. They identify a wire-level interoperability value, not a claim that Terrence is Terraform Enterprise or HCP Terraform.

## Release gate

A provider-surface change is release-worthy only after all of the following are true:

1. The catalog was generated from the targeted provider schema.
2. Resource and data-source counts and schema hashes are internally consistent.
3. Provider E2E coverage is green for Terraform and OpenTofu.
4. Remote-workflow tests remain green.

A newly released provider is not automatically supported merely because schema generation succeeds. Compatibility is claimed only after functional E2E coverage is green.

## Extensions

Terrence-native extensions must not change the default behavior of supported remote workflows. Features such as policies, run tasks, notifications, Landlock, and integrations are maintained according to the ownership manifest and their own tests.

## Provider lifecycle evidence

The provider catalog records schema inventory separately from behavioral proof. The checked-in `backend/src/data/provider_lifecycle_contract.json` names the priority-family fixtures and their required behaviors. A family is fully exercised only when its evidence reports every required behavior as passed; a schema entry cannot promote itself to that status.

A green provider job emits `provider-lifecycle-results` JSON artifacts with the actual CLI/provider versions, database, sandbox profile, normalized state digests and named fixture claims. A failed workflow emits a redacted failure artifact with the contract version and failed stage, while no success record is published for that combination. State comparisons remove generated IDs, serials and timestamps and redact sensitive-looking values before hashing.

The priority fixtures verify creation, reads, two consecutive unchanged plans, an unchanged apply and an empty state after destroy. The tests check the stored variable set description and organization default agent pool after changing and clearing them. They also exercise bounded list pagination and denied tokens for workspaces, variable sets, teams, projects, policies, notifications and registry objects.

A second, independent state adopts 13 existing objects with minimal configuration. The CLI must import each original ID and produce a plan with no changes. The evidence names each address explicitly because a successful import does not establish that other instances of the same type will work.

| Objects | Import identifier |
| --- | --- |
| Team and both workspaces | Organization name and object name |
| Project, variable set, managed policy set | Object ID |
| Workspace settings and HYOK setting | Workspace ID |
| Variable set attached to a workspace | Organization name, workspace name and set name |
| Variable set attached to a project | Organization name, project ID and set name |
| Two non-sensitive variables | Organization name, workspace name or variable set ID, and variable ID |
| Private registry provider | Organization name, registry name, namespace and provider name |

The provider keeps `force_delete` in local configuration. The import check excludes it on both workspaces. On the workspace with global state sharing, the provider also leaves the deprecated `remote_state_consumer_ids` attribute unknown. The test checks sharing through `tfe_workspace_settings` instead, then reads both workspaces through the API to verify that only the intended one shares state globally.

The CLI joins the fields in each row with `/`. The original state owns deletion. The test discards the second state without deleting shared objects. Terraform and OpenTofu exercise these checks on SQLite and PostgreSQL. CI also repeats the Terraform fixture with required sandboxing. Further import formats, legacy IDs and optional fields need separate verification. Headless API/provider resources remain valid without a dedicated UI editor.

## Pinned CLI matrix and canaries

[The generated CLI results page](cli-compatibility-results.md) lists the tested floor/current combinations and binary digests. Pins live in `backend/tests/e2e/cli_matrix.json`; the provider stays at the version in the tracked provider catalog. Set `TERRENCE_E2E_CLI=terraform|tofu` and `TERRENCE_E2E_TIER=floor|current` to reproduce a row. An exact `TERRENCE_E2E_TERRAFORM_VERSION` or `TERRENCE_E2E_TOFU_VERSION` overrides the selected pin for local investigation. The named `sqlite-cli`, `postgres-cli`, and `sandbox` profiles reject simulated execution and record the selected pin and `TERRENCE_E2E_SEED` in their redacted profile artifact.

CI runs all four pinned combinations and publishes `cli-compatibility-report` only after the complete matrix succeeds. The generated Markdown and underlying successful JSON reports are the publication inputs; refresh the checked-in release snapshot with `bun backend/scripts/report-cli-compatibility.ts RESULTS_DIR backend/docs/cli-compatibility-results.md` after downloading that artifact. Never regenerate a support claim from only the passing subset of a failed matrix.

The weekly scheduled run selects `TERRENCE_E2E_TIER=canary`, which resolves the latest stable CLI independently of the pins. Its provider fixtures also cover variables, policies and registry objects. Failure creates a deduplicated review issue with a link to the run and redacted CLI stdout/stderr artifacts. Canary results are experimental, do not satisfy a missing pinned row, and never rewrite the support floor. Browser-based CLI login, agent protocol negotiation and encrypted-state compatibility remain separate contracts.

## Public plan projection

Public plan JSON carries `public_plan_version: 1` alongside the engine's `format_version`. It excludes raw variables, configuration and state; sensitivity masks govern exposed change values. An absent value remains absent, distinct from explicit `null`. Ordered known action names are retained; unknown action names are replaced by `unsupported` rather than copied or silently dropped. The plan viewer keeps unsupported operations visible and asks the reviewer to consult the CLI plan. `forget` means removal from state without destruction; a `delete` remains destruction regardless of its reason. This is a partial compatibility contract; a complete real-engine fixture corpus and unknown-extension adapters remain tracked in issue #719.

### Weekly provider refresh review

`refresh-provider-surface.ts` emits `src/data/provider_refresh_review.md` alongside
both schema catalogs. The refresh PR body is updated from this report on every
regeneration. It lists added/removed entries, changed existing schemas and their
JSON paths, plus upstream production Go/dependency files changed between the two
release tags. Source comparison failure stops the refresh before catalog writes;
GitHub's 300-file comparison cap is explicitly flagged.

The inventory's `covered` status is retained only as fixture bookkeeping. It does
not approve the new schema or upstream implementation. Review release notes and
the complete source comparison even when no schemas changed: provider validators,
defaults, read normalization and destroy semantics are not fully represented by
`terraform providers schema -json`. Update real-provider lifecycle evidence and
run the release gates above before claiming compatibility. Put implementation
fixes on a separate branch because automation regenerates its refresh branch.
