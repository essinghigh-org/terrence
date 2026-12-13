<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="frontend/public/brand/banner-dark.svg">
    <img src="frontend/public/brand/banner.svg" width="100%" alt="Terrence">
  </picture>
</h1>

<p align="center">
  <strong>Self-hosted Terraform and OpenTofu for your homelab.</strong><br>
  Run plans from your terminal or Git, review changes in the browser and keep state on your own hardware.
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="backend/docs/overview.md">Documentation</a> ·
  <a href="#compatibility">Compatibility</a> ·
  <a href="https://github.com/essinghigh-org/terrence/releases">Releases</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/images/workspaces-dark.png">
  <img src=".github/images/workspaces.png" width="100%" alt="Seven homelab workspaces in Terrence. A DNS plan has finished, Proxmox is planning a VM resize and a Home Assistant run needs attention.">
</picture>

Each **workspace** has its own configuration, variables, run history and state. To move `grafana.home.arpa` behind a reverse proxy, open the plan in `dns-records`, check the old and new addresses, then approve the change. Your VM and backup workspaces stay untouched.

## Quick start

One container runs the web interface, API and worker. SQLite is built in. For a local trial, run this in Bash with Docker installed. Choose an initial password of at least 10 characters.

```bash
(
  read -rsp "Initial admin password: " ADMIN_PASSWORD
  echo
  export ADMIN_PASSWORD
  docker run -d --name terrence --init --stop-timeout 30 \
    -p 127.0.0.1:3000:3000 \
    -e ADMIN_PASSWORD \
    -v terrence-storage:/app/backend/storage \
    ghcr.io/essinghigh-org/terrence:latest
)
```

1. Open [localhost:3000](http://localhost:3000), sign in as `admin` and change the initial password.
2. In the `default` organization, choose **New workspace**. Pick Terraform or OpenTofu and leave **CLI or CI pipeline** selected.
3. [Set up HTTPS](backend/docs/reverse-proxy.md) before connecting the CLI or exposing Terrence beyond localhost. Then [run your first plan](backend/docs/quickstart.md).

The named volume holds your database, encryption keys and run files. [Back up the whole volume](backend/docs/operations.md#backups) before upgrading. Server-side runs require [Linux Landlock](backend/docs/execution.md#the-run-sandbox) by default.

[Docker Compose and image tags](backend/docs/installation.md) · [Configuration](backend/docs/configuration.md) · [PostgreSQL](backend/docs/database.md) · [Troubleshooting](backend/docs/troubleshooting.md)

## Working with Terrence

- **Preview a pull request.** Connect [GitHub, GitLab, Bitbucket](backend/docs/vcs.md) or [Azure DevOps Services](backend/docs/azure-devops.md) to run a plan when the code changes.
- **Trace a change.** Follow [live runs](backend/docs/runs.md), inspect a resource diff and look up previous [state versions](backend/docs/state.md).
- **Reuse configuration.** Share [variable sets](backend/docs/variable-sets.md) across workspaces and publish modules and providers to your [private registry](backend/docs/registry.md).
- **Reach a private network.** Run [terrence-agent](https://github.com/essinghigh-org/terrence-agent) on a machine that can reach your hypervisor or DNS server.
- **Control who can apply.** Set [team permissions](backend/docs/teams.md), enforce [policies](backend/docs/policies.md) and add [run tasks](backend/docs/run-tasks.md).
- **Automate routine checks.** Use the [API](backend/docs/api.md) or [read-only MCP adapter](backend/docs/ai-assistants.md) to find locked workspaces and failed runs.

## Compatibility

Terrence supports remote Terraform and OpenTofu workflows and the official `hashicorp/tfe` provider. If you’re moving from Terraform Enterprise, check the [tested versions](backend/docs/compatibility-version.md) and [feature limits](backend/docs/compatibility.md). Some provider resources store settings without running the corresponding service.

## Development

Use the Bun version pinned in [package.json](package.json). The [contributing guide](CONTRIBUTING.md) covers local setup, tests and pull requests.

[MIT license](LICENSE) · [Security policy](SECURITY.md) · [Brand assets](frontend/src/components/brand/README.md)
