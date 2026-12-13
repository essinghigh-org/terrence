---
title: Registry
category: Registry and VCS
order: 10
description: The private module and provider registry.
---

# Registry

The registry hosts private modules and providers for the organization. Terraform resolves `source` references against the registry during runs and local plans.

## Modules

Modules are versioned bundles of Terraform configuration. Publish a module version by uploading an archive or by connecting a repository.

### Publishing by upload

The API accepts a module version with an archive:

1. Create the module.
2. Create a version.
3. Upload the archive to the version.
4. Terrence ingests the archive and stores the metadata.

### Publishing from a repository

A repository can publish through the registry-tag webhook:

1. Connect the module to a repository.
2. Tag the repository with a version.
3. The webhook tells Terrence to fetch and publish the version.

See [Webhooks](webhooks.md) for the webhook configuration.

### Module structure

A module archive contains:

- The root module.
- Optional submodules under `modules/`.
- Optional examples under `examples/`.

Terrence extracts metadata per section: inputs, outputs, resources, and dependencies. The module page shows the metadata and the README for each section.

### Versioning

Module versions follow semantic versioning. Version status is tracked per version. A failed ingestion shows the error and can be retried.

### Deleting versions

Deletion is immediate and permanent: the version row and its archive file are removed. Runs pinned to a deleted version fail when they fetch it.

Prefer revocation over deletion. `POST /api/v2/registry-module-versions/:version_id/actions/revoke` marks the version revoked and deprecated; fetches then 404 while the row and archive stay, and `.../actions/revert-revocation` restores it (staying deprecated). Deleting a whole module (`DELETE /api/v2/registry-modules/:module_id` or the by-name route) removes the module row plus every version row and archive.

Prefer publishing a new version over deleting a bad one; delete only to remove something that must never be fetched (for example leaked secrets), then tell consumers to move.

### Provider-managed no-code resource

Manage `tfe_no_code_module` through the provider. Publish a private registry module version first. New entries default to enabled. A partial edit keeps the selected version until you change the pin.

The provider sends a complete list of variable choices with its registry module reference. Numeric and Boolean choices can arrive as strings. An empty choice list allows free text. API clients can also patch individual choices by ID. Changes to the module and its choices commit together.

## Providers

Providers follow the same registry model. Publish provider versions with metadata:

- Namespace and name.
- Version.
- Platform-specific archives.
- Signing key.

For a signed release, register the public key in the provider's namespace and save its key ID, checksum file URL and detached signature URL on the version. Each platform needs its archive URL, SHA-256 and the exact filename listed in the checksum file. Terrence returns these fields to the [provider registry client](https://developer.hashicorp.com/terraform/internals/provider-registry-protocol#find-a-provider-package) for verification. The publisher hosts the files and signs the checksum list. A legacy record missing the signing material can still appear in the catalog but may fail during installation.

## Artifact tags

Module and provider detail pages include an **Artifact tags** card for key/value metadata. These tags describe the artifact, not a particular version, and are separate from Git tags used to publish module releases.

Users who can read the artifact can see its tags. Module managers (`manage-modules`) and provider managers (`manage-providers`) can select **Edit tags** to add, change, or remove tags. Keys must be unique and nonempty; values are optional. **Save tags** replaces the artifact's tag set, including clearing all tags when every row is removed. **Cancel** discards unsaved edits. Publication settings and versions are unaffected.

The same bindings are available through `tfe_registry_artifact_tag` and `tfe_registry_artifact_tags`. If Terraform manages the tags, reconcile UI edits with that configuration to avoid the next apply reverting them. Registry component tag bindings remain API/provider-managed because components do not currently have a detail page in the registry UI.

## Resolution in runs

During a run, Terraform resolves registry references against the instance hostname. The run token authenticates the resolution. Private modules and providers are available only to runs and users with access.

Local `terraform init` resolves the same way, using the credentials from `terraform login`.

### Sharing between organizations

An instance administrator can let other organizations install from a producer's registry. Choose sharing for modules and providers independently. For example, you can share network modules across your lab and reserve a provider for just one other organization.

- Use a partnership for named consumers. The admin API accepts `PUT /api/v2/admin/organizations/:org_name/registry-partnerships` with `module_consumers` and `provider_consumers` in `data.attributes`. Each list contains organization names.
- Global sharing covers the organizations on this instance. Enabling it clears named partnerships for that artifact type. Anonymous visitors cannot browse or install global releases.

Runs use their workspace's organization for installation. A team token uses the team's organization. Personal credentials need active membership or site administration rights. For a scoped user token, include the producer in its organizations and grant `registry:read`. Sharing allows installs without granting publication rights, access to no-code settings or access to private registry components.

Removing a partnership prevents new downloads through that grant. An already issued signed module URL can still be used until its short expiration. Revoke the release to stop downloads through outstanding links as well.

## Registry compatibility

The registry serves the standard discovery paths:

- `/v1/modules/` module endpoints.
- `/v1/providers/` provider endpoints.

The `terraform` CLI and `tofu` work without extra configuration.

## API surface

- `GET /api/v2/organizations/:org_name/registry-modules`
- `POST /api/v2/organizations/:org_name/registry-modules`
- `POST /api/v2/registry-modules/:id/versions`
- `POST /api/v2/registry-modules/:id/versions/:version/upload`
- `GET /api/v2/organizations/:org_name/registry-providers`
- `POST /api/v2/registry-providers/:id/versions`


### Azure DevOps Git submodules

VCS modules may opt in to `vcs-repo.ingress-submodules` on creation or settings updates. The default is `false`. The option is supported only for Azure DevOps Services connections and appears in publication/settings UI. Only pinned gitlinks to repositories in the same Azure organization are expanded; the PAT must have read access to each repository. Unsafe or unavailable submodules fail publication rather than producing a partial module archive.

Changing this setting affects future publications only. Existing versions and their archives remain immutable. This is a Terrence extension, not a field currently exposed by the upstream `tfe_registry_module` provider resource.
