---
title: Compatibility contracts
category: Compatibility
order: 5
description: The supported provider and Terraform/OpenTofu remote-workflow contracts.
---

# Compatibility contracts

Terrence runs Terraform and OpenTofu on infrastructure you control. If you are moving an existing setup, start with the provider and CLI versions in the [compatibility version policy](compatibility-version.md).

## Supported contracts

- **Terrence product API** as required by the web interface and normal operation.
- **Terraform/OpenTofu remote workflows**, including discovery, authentication, workspace selection, configuration upload, runs, plans, applies, state, and locking.
- **The official `hashicorp/tfe` Terraform provider**, tracked against the explicit version recorded in `backend/src/data/provider_surface.json`.

Remote client retry and idempotency behavior is documented in [Remote client
retry contract](retry-contract.md).

The provider surface is refreshed from the provider schema and verified by provider end-to-end tests. A schema entry is not considered compatible merely because the server accepts a request: supported resources and data sources must perform their provider operations successfully.

## Importing teams and stack variable set assignments

New team, stack and variable set IDs use the 16-character Base58 suffix required by the provider's importers. Existing IDs and state remain valid. For a team with a legacy UUID, import `tfe_team` using `organization-name/team-name`. Keep existing `tfe_stack_variable_set` state if either legacy ID contains a zero. The provider rejects those `stack-id/variable-set-id` pairs before contacting Terrence.

## Terraform policy (`tfpolicy`) support and limits

The policy-set API accepts `kind = "tfpolicy"`, preserves policy-tool versions, and
rejects `agent_enabled` and `overridable`, matching the provider's configuration
contract. Native execution is opt-in for hosted runs and matching agents that
advertise `operation.native-policy.v2`. It requires an operator-managed runtime
profile, the strict Terraform 1.17.1 reference engine, a separately supplied
licensed plugin, matching catalog pins and the required Linux isolation.
Native source archives feed init, plan and saved-plan apply. Individually managed
Sentinel/OPA policy resources cannot populate Terraform policy sets.

Mandatory denials block apply. A `mandatory_overridable` denial requires approval
for the current evaluation; runtime errors and incomplete evidence cannot be
overridden. Apply-time failures can occur after resources change, so retained
state and fenced recovery are required rather than assuming rollback.

Unconfigured hosts, legacy agents, OpenTofu, stock or other Terraform versions,
and Stack deployments remain blocked when a native policy set applies. Native
policy-set parameters, targeted plans, action-only runs and deny-network
execution are unsupported. API/schema coverage does not establish execution
support for these cases. See [Terraform policy runtime status](tfpolicy-runtime.md)
for configuration, qualification evidence and the remaining limits.

## Terraform Enterprise compatibility

Terrence aims to support Terraform Enterprise workflows on a self-hosted installation, including small home labs. Compatibility varies by feature. Check the [provider lifecycle evidence](compatibility-version.md#provider-lifecycle-evidence) and the feature documentation before you migrate. A matching resource schema alone cannot establish how imports, updates, permissions, execution or deletion behave.

For example, `tfe_project` can create a project with tags, read them back, replace them, and clear them. `tfe_project_settings` can select an agent pool or reset execution settings to organization defaults. See [Projects](projects.md) for the API behavior. The HYOK flag described below has a narrower scope.

An Explorer bulk action is an API-only operation. Its durable records use the logical `explorerBulkActionRecords` model over the historical `change_requests` table, and may emit the provider-valid `team:change_request` notification shape. Terrence does not expose a Change Requests list, detail, lifecycle, or UI for these records.

## Ownership classes

- `core`: first-class Terrence product functionality.
- `provider`: backend/API behavior retained for `hashicorp/tfe` compatibility; it does not imply a WebUI.
- `cli`: behavior required by Terraform/OpenTofu remote workflows.
- `internal`: operation, security, administration, and integration infrastructure.

## Product capability guidance

The CORE product is organizations, projects, workspaces, runs, plans/applies, state, variables, VCS, the private registry, users and teams, agents, notifications, run tasks, policies, OIDC/workload identity, audit logging, and safe administration. These surfaces receive normal WebUI, documentation, and regression coverage.

PROVIDER-only resources such as HYOK, no-code module definitions, token TTL policies, audit trail tokens, module sharing, provider sets, and advanced agent-pool scoping remain headless unless a concrete product decision promotes one. CLI ownership covers Terraform/OpenTofu discovery, authentication, workspace selection, uploads, remote runs, state, and locking. INTERNAL ownership covers infrastructure needed to operate, secure, and integrate Terrence; it does not imply a user-facing feature.

## Route ownership

The manifest's `route_ownership` map covers every route module registered by `backend/src/app.ts`. A provider-only owner means the route remains for provider interoperability but must not acquire a normal-product UI by implication. For new routes, record the owning class and test the workflow that depends on each endpoint.

## Accepted-but-inert compatibility surfaces

Certain callbacks and surfaces exist solely because client protocols require an acknowledgment or schema presence, rather than altering backend execution:

- **Module artifacts callback (`POST /api/v2/runs/:run_id/modules`):** Sent by the Terraform CLI and `tfc-agent` during execution. Terrence acknowledges the payload with HTTP 201 (`{ data: { modules: [] } }`) to prevent client execution failure, while intentionally discarding the metadata rather than duplicating repository state.
- **Workspace HYOK enablement (`tfe_workspace_hyok_enabled`):** The workspace `hyok-enabled` flag persists, defaults to false, and can only move to true. Destroying the provider resource leaves the flag enabled. This is headless migration metadata; it does not configure an external KMS, wrap state keys, or change Terrence's encryption.
- **Headless provider resources (`provider-sets`, `hyok`, `token-ttl`, `admin-registry-sharing`):** Retained solely to allow `hashicorp/tfe` configuration to apply without errors when migrating existing workspace definitions.

## State representation

Managed state versions require plaintext Terraform/OpenTofu v4 state. Client-encrypted OpenTofu state is rejected, independently of Terrence storage encryption and provider-compatible HYOK resources. Existing encrypted bytes and completed recovery captures remain downloadable for manual recovery; structured inspection and promotion are unavailable. See [State: client encryption and recovery](state.md#client-encrypted-opentofu-state).
