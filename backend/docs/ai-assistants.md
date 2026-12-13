---
title: Connect an AI assistant
category: Getting started
order: 40
description: Set up a read-only MCP client for workspace locks, run status and recent activity.
---

# Connect an AI assistant

Ask “Which workspaces in my home lab are locked?” or “Did any of the last three runs for dns fail?” The local adapter gives a Model Context Protocol (MCP) client access to a small set of Terrence metadata. It returns creation times and current statuses. For completion times and failure details, open the run in Terrence.

## Create a dedicated token

1. In your account, open **API tokens** and choose **New token**. Enable **Fine-grained**, choose **AI assistant**, then select the organization you want to share.
2. For a single workspace, select just that workspace. Adding a project or tag rule can widen access.
3. The preset grants **Read workspace metadata and settings** (`workspaces:read`) and **Read run history, plans, and logs** (`runs:read`). Clear the second grant if you only need workspace lookups. Review the access summary, then choose **Create token**.
4. Save the token in your client's secret store. Pass it to the adapter process as `TERRENCE_MCP_TOKEN`. Keep the token out of chat, command arguments and checked-in files.

The token itself can read more than the adapter returns. Use a trusted client. Your client may send organization and workspace names, IDs, lock status, run status and timestamps to its model provider. Keep secrets out of names.

## Configure the client

Install Bun on the machine running the assistant and use a trusted checkout of Terrence. The adapter runs directly from source. It needs no database, package installation or listening port.

Add a stdio server in your MCP client. For clients with an `mcpServers` configuration, replace the script path and hostname below. Ensure the client also passes `TERRENCE_MCP_TOKEN` to this process. Some clients filter inherited environment variables.

```json
{
  "mcpServers": {
    "terrence": {
      "command": "bun",
      "args": ["--no-env-file", "/absolute/path/to/terrence/backend/scripts/mcp-stdio.ts"],
      "env": { "TERRENCE_MCP_URL": "https://terrence.example.com/mcp" }
    }
  }
}
```

Use the final HTTPS address. The adapter refuses redirects and URLs containing credentials, a query or a fragment. For a local development server, HTTP works on `127.0.0.1` and `[::1]`.

## Verify access

To check the connection before opening your assistant, set the two environment variables for a terminal session and run this from the repository root. It lists the available tool schemas without fetching any workspace data.

```bash
bun --no-env-file backend/scripts/mcp-stdio.ts --check
```

Reconnect the client and ask it to list organizations. It should show just the organizations accessible to your token. If you enabled run access, ask for the last three runs of a workspace by name.

| Tool | Example arguments | Returns |
|---|---|---|
| `list_organizations` | `{}` | Organization IDs and names |
| `get_workspace` | `{"org":"default","name":"dns"}` | Workspace ID, name, organization ID, lock status and creation time |
| `get_run` | `{"workspace_id":"ws-example","limit":3}` | Run ID, workspace ID, status and creation time |

Omit `name` to list workspaces or use `search` for a substring. Add `run_id` for one run. Workspace and run pages accept `limit` (default 10, maximum 50) and `offset` (default 0). For a complete list, advance `offset` by `limit` until you receive a short page. Results appear in `structuredContent.items` and as equivalent JSON text. Times use UTC.

The adapter excludes writes, run messages, logs, plans, variables, state and outputs. It supports [stateless MCP over stdio](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/stdio) and clients that [initialize a session](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle) using `2025-11-25` or `2025-06-18`. Terrence checks the token for each request to the native [HTTP endpoint](api.md).

If a tool is missing, check the grants above and reconnect the client. For an HTTP 401, check the token's expiry and the client's environment. The adapter limits each reply to 2 MiB and waits up to ten seconds. Try a smaller page for unusually large results. Revoke the token from your account to disconnect the adapter.
