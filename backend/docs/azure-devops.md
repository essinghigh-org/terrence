---
title: Azure DevOps Services
category: Registry and VCS
order: 35
description: Connect Azure Repos, configure service hooks and rotate credentials.
---

# Azure DevOps Services

Use an organization-scoped personal access token (PAT) to connect a Git repository on `dev.azure.com`. Terrence can read source archives and report run status on commits. Workspaces, policy sets, stacks and private registry modules can share the connection.

## Connect a repository

1. In Azure DevOps, create a PAT for one organization with **Code (Read)** and **Code (Status)**. Record its expiry date.
2. Generate a separate random webhook secret of at least 32 characters. Save it in your password manager. You will need it again for each subscription.
3. In Terrence, open the organization’s **Settings → VCS integrations → Add VCS Provider**. Choose **Azure DevOps Services (PAT)** and enter the organization name, PAT and webhook secret.
4. Open the repository picker in a workspace or module and select the saved connection. Find your repository and check that Terrence can read its branches. Configure VCS-backed policy sets through the API.

**PAT configured** confirms that Terrence stored a credential. Repository discovery and a real run check the permissions. For an existing API connection marked **Not connected**, use **Add PAT**.

## Set up service hooks

Saving the connection leaves subscription setup to you. Azure DevOps must be able to reach Terrence over [HTTPS](reverse-proxy.md).

1. Open **Service hook setup** on the saved connection in Terrence.
2. In each Azure DevOps project, open **Project settings → Service hooks**. Create a **Web Hooks** subscription for each event below. Select the connected repository and include full resource details.
3. Use the endpoint and Basic authentication settings below for all three subscriptions. Keep both credentials out of URLs.
4. Test each subscription in Azure DevOps. Open a pull request and check for a plan in Terrence and a status on the commit.

| Event | Purpose |
|---|---|
| Code pushed | Notify Terrence of branch and tag changes. |
| Pull request created | Plan the proposed change. |
| Pull request updated | Check the latest revision. |

| Web Hooks setting | Value |
|---|---|
| Method | POST |
| URL | `https://<terrence-host>/api/webhooks/azure-devops/<oauth-client-id>` |
| Basic authentication username | The OAuth client ID shown in Terrence |
| Basic authentication password | The separate webhook secret. Keep the PAT in Terrence. |

## Rotate credentials

Use **Rotate PAT** before expiry or after revocation. Replacing the PAT on the same connection preserves its token ID and existing repository references when the Azure organization stays the same. Leave the optional webhook secret blank to keep it. A replacement secret takes effect immediately, so update every subscription that uses it.

Terrence encrypts the PAT and webhook secret at rest and omits both from API responses. Azure DevOps controls access and expiry. This connection does not use OAuth redirects or Entra ID token refresh.

## API settings

| Field | Value |
|---|---|
| `service-provider` | `ado_services` |
| `ado-org-name` | Azure DevOps organization name |
| `oauth-token` | The PAT, including when rotating it with PATCH |
| `secret` | Webhook secret |
| Repository identifier | `organization/project/_git/repository` |

Use `https://dev.azure.com` or the exact HTTPS base URL of the configured organization. If the provider, endpoint or organization changes during a credential update, Terrence returns HTTP 409. Reload the connection and check the destination before retrying.

Legacy `visualstudio.com` endpoints and Azure DevOps Server repositories are unsupported. Terrence can store `ado_server` and `azure_devops_server` connections for API compatibility only.

## Git submodules

In workspace version control settings, select **Include Azure DevOps Git submodules**. The workspace and VCS policy set APIs use `ingress-submodules`. For [stacks](stacks.md) and [registry modules](registry.md), the Terrence UI and API also support `vcs-repo.ingress-submodules`. It defaults to `false`. The upstream `tfe_stack` and `tfe_registry_module` resources omit this extension. Changing it affects future publications only. Published archives stay immutable.

- Keep all repositories in the same Azure DevOps organization and give the PAT read access to each one. Use relative URLs or `https://dev.azure.com/organization/project/_git/repository` in `.gitmodules`.
- Terrence fetches the exact commits recorded by Git. Branch and update settings cannot override them. Custom commands never run.
- Cross-organization, external and SSH URLs, links, special files, ambiguous or unsupported Git configuration, cycles and incomplete API responses stop ingestion.
- Limits include eight nested submodule levels, 64 tree levels, 10,000 tree members, ten minutes and cumulative transfer and expanded-file budgets. Large repositories require additional REST requests.
- Azure commit diffs report only the submodule path. With recursive ingestion enabled, workspaces and policy sets process every push to the matching branch, even when a file pattern would otherwise skip it.
