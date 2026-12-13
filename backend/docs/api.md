---
title: API reference
category: Reference
order: 20
description: The JSON:API contract, authentication, errors, events, and the MCP server.
---

# API reference

The API serves Terrence's WebUI and supported Terraform/OpenTofu remote workflows. It also implements the endpoints required by the official `hashicorp/tfe` provider. See [Compatibility contracts](compatibility.md) for the supported Terraform Enterprise workflows and limitations.

Request `GET /openapi.json` from your Terrence host for the OpenAPI 3.1 document.
It lists operations for the application and System API listeners. Some request
and response schemas are partial. Clients can request gzip and revalidate the
same representation with `If-None-Match`.

## Base and format

- Base path: `/api/v2`.
- Format: JSON:API (`application/vnd.api+json`).
- Every response wraps resources in `data` with `id`, `type`, and `attributes`.
- Relationships appear under `relationships`.
- Collections paginate with `?page[number]=1&page[size]=20` and carry `meta.pagination`.

A few endpoints are exceptions to the JSON:API format:

- Upload and download endpoints use plain request and response bodies.
- The events stream is server-sent events (`text/event-stream`).
- The documentation endpoints return markdown.
- The metrics endpoint returns JSON or Prometheus text.

## Authentication

Send the token in the Authorization header:

```text
Authorization: Bearer <token>
```

Supported token types: user tokens, organization tokens, team tokens, run tokens, and browser session tokens. See [Tokens](tokens.md).

Unauthenticated requests receive a 401 JSON error.

## Errors

Errors follow the JSON:API error shape:

```json
{
  "errors": [
    { "status": "404", "title": "Not Found" }
  ]
}
```

Common status codes:

| Code | Meaning |
|---|---|
| 400 | Bad request |
| 401 | Missing or invalid token |
| 403 | Insufficient permission |
| 404 | Resource not found |
| 409 | Conflict (duplicate name, state lock) |
| 413 | Body too large |
| 422 | Validation failed, with detail pointers |
| 429 | Rate limit exceeded |
| 500 | Internal error |
| 503 | Maintenance or degraded storage |

Non-API paths return branded HTML 404 pages. Upload and download endpoints use plain bodies.

## Discovery

`GET /api/v2/meta` returns a JSON:API `meta` resource (`id: "meta"`) with the `run-sandbox` status under `data.attributes`. `GET /api/v2/capabilities` returns a JSON:API `capabilities` resource (`id: "capabilities"`) with version and kebab-case rate-limit attributes. `GET /api/v2/ping` is a lightweight liveness probe.

The authenticated System API node endpoints use JSON:API node resources: `GET /api/v1/nodes` returns node identifiers under `data`, and `GET /api/v1/nodes/readiness` returns node status and checks under each resource's `attributes`. The dedicated `/api/v1/readiness` and `/healthz` probes retain their operational health-document formats.

## Terraform protocol endpoints

The CLI uses these endpoints directly:

- `POST /api/v2/runs` with an uploaded configuration archive.
- `GET /api/v2/runs/:id` and the plan/apply log endpoints.
- `GET /api/v2/plans/:id/json-output` for the structured plan.
- `POST /api/v2/state-versions` and the upload endpoints.
- `GET /api/v2/state-versions/:id/download`.
- `POST /api/v2/workspaces/:id/actions/lock` and `unlock`.

The plan JSON output endpoint follows the availability contract: 204 while the plan is still planning, 404 when the artifact will never exist, 200 when planning is complete.

## Registry protocol endpoints

The registry serves the standard discovery paths:

- `/v1/modules/:namespace/:name/:provider/:version/...`
- `/v1/providers/:namespace/:name/:version/...`

Runs authenticate registry resolution with the run token.

## Events stream

`GET /api/v2/events` opens a server-sent events stream:

```text
event: connected
data: {"heartbeatMs":15000}
```

Topics:

| Topic | Payload | Purpose |
|---|---|---|
| `run.status` | run-id, workspace-id, org-id, status, at | Run transitions |
| `plan.output.ready` | run-id, workspace-id, org-id, plan-id | Plan JSON available |
| `comment.created` | run-id, workspace-id, org-id, comment-id | New run comment |

Heartbeats (`ping`) arrive every 15 seconds. Streams are capped at 50 connections and 5 per user. The stream ends after one hour; clients reconnect and re-resolve permissions.

Revocation closes streams immediately. See [Security](security.md).

## MCP server

For a read-only connection that works with local clients using either MCP handshake style, see [Connect an AI assistant](ai-assistants.md).

Terrence exposes a stateless Model Context Protocol `2026-07-28` server at `POST /mcp`. The older `initialize` handshake, protocol sessions, `Mcp-Session-Id`, and standalone `GET /mcp` SSE transport are not supported.

Send JSON-RPC 2.0 with `Content-Type: application/json` and
`Accept: application/json, text/event-stream`. The OpenAPI document lists
the required request metadata and routing headers.

Clients authenticate each request with a bearer token and send the modern per-request `_meta` envelope plus the `MCP-Protocol-Version` and `Mcp-Method` routing headers (`Mcp-Name` is also required for `tools/call`). `server/discover` advertises the supported protocol revision and server capabilities. Tool discovery is filtered by the token's grants, and each tool reports MCP read-only, destructive, idempotent, and open-world annotations.

`tools/list` responses are private and non-cacheable because the visible tool set depends on the authenticating token. Tool calls return both text content and structured JSON content; expected tool/application failures use `isError: true` rather than a JSON-RPC protocol error.

For status dashboards, pass `"summary": true` in the `get_run` tool arguments to omit free-form run messages from both representations. This works for a single run and for a page of runs. Omit the flag to preserve the full response.

## Rate limits

Login, registration, and password endpoints are rate limited per address. Exceeding the limit returns 429.

## Versioning

The API is additive within the retained Terrence product, provider, and CLI compatibility contracts. New endpoints and attributes are added without changing those supported behaviors; retired non-contract product surfaces are not restored. Attribute names use the contract's kebab-case convention.

## Documentation endpoints

The bundled documentation is served to authenticated users:

- `GET /api/v2/docs` lists the documentation index.
- `GET /api/v2/docs/:slug` returns one document in markdown.
