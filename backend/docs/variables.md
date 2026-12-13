---
title: Variables
category: Workspaces and runs
order: 30
description: Workspace variables, categories, sensitive values, and precedence.
---

# Variables

Workspace variables supply values to runs. Each workspace has its own variable set. Organization-level values live in variable sets instead. See [Variable sets](variable-sets.md).

## Categories

| Category | Purpose |
|---|---|
| Terraform | Input variables for the configuration. Local workers use private variable files. Agents receive `TF_VAR_` environment variables. |
| Environment | Variables exported to the run process. Available to providers and provisioners. |

A variable in the Terraform category has a key, a value, and optionally a description and an HCL flag. Leave HCL off for plain strings. For example, a local plan passes `s3://${BUCKET}/backups` through literally, including the dollar sign and braces. Enable HCL for an expression such as `["nas", "router"]` (a list) or `{ network = "lab" }` (a map).

Environment variables require an uppercase key.

## Sensitive values

Mark a variable sensitive to encrypt its stored value. The API returns `null` for the value, including in the creation response. The worker decrypts the winning value for the run.

Changing a sensitive value marks the workspace as needing a new run. Terrence offers to queue a plan after variable changes.

## Precedence

When several sources define the same category and key, exactly one value wins, in this order:

1. Non-priority variable sets (workspace, project, and organization scope).
2. Workspace variables.
3. Inputs supplied for this run.
4. Priority variable sets.

Later sources override earlier ones. [Variable sets](variable-sets.md) explains scope and tie-breaking. The effective-values endpoint names the winning set on every inherited row before run inputs are applied.

## Editing and deletion

Edit a variable to change its value. Deleting a variable removes it from future runs. Variable changes do not retroactively change past runs.

## Variable reads

Reading variable values requires the `read-variable` permission. The web interface shows values only to users with that permission.

## Runtime behavior

At run time, the worker collects:

- Workspace variables.
- Variable-set variables attached to the workspace, its project, and the organization.

The values are written into the run environment and passed to Terraform. Sensitive values are never written to the run log.

## API surface

- `GET /api/v2/workspaces/:id/vars`
- `GET /api/v2/workspaces/:id/all-vars` includes inherited values.
- `POST /api/v2/workspaces/:id/vars`
- `PATCH /api/v2/workspaces/:id/vars/:var_id`
- `DELETE /api/v2/workspaces/:id/vars/:var_id`
