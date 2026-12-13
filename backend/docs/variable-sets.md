---
title: Variable sets
category: Workspaces and runs
order: 40
description: Reuse variables across workspaces and projects with variable sets.
---

# Variable sets

A variable set is a named collection of variables that applies to many workspaces at once. Use variable sets for values that repeat across workspaces: shared account IDs, common endpoints, or standard environment settings.

## Where variable sets apply

A variable set can apply to:

- Workspaces, listed individually.
- Projects. Every workspace in the project receives the set.
- The whole organization. The set applies to every workspace.

The same set can attach to workspaces, projects, or both. The workspace view labels sets inherited from a project or the whole organization. Detach removes a direct link only. An inherited set keeps applying until its broader assignment changes.

**Project ownership limits where you can assign a set.** When you create a set with the TFE provider or `data.relationships.parent`, select individual workspaces or explicitly assign the set to its owning project. An unassigned set appears in the project list but supplies no workspace values. Moving a workspace outside the owning project stops the set from applying there.

Existing project-owned sets and sets created with only the legacy `parent-project-id` attribute still apply to every workspace in the owning project. Removing an individual link leaves that project-wide assignment in place.

## Priorities

Priority is a switch. Leave it off for shared defaults that individual workspaces or runs can override. Turn it on to enforce a value across the workspaces that receive the set.

For the same category and key, priority sets override run inputs, workspace variables and ordinary sets. A Terraform input and an environment variable can share a name.

Among ordinary sets, project-owned sets take precedence over organization-owned sets. Within each group, workspace assignments take precedence over project assignments. Global defaults come last. Priority sets reverse this order, so a global priority value wins everywhere.

If two sets still tie, Terrence picks the earliest name in Unicode code-point order, then the earliest set ID. Renaming a set can change which value wins.

## Sensitive variables

Variable sets support sensitive values exactly like workspace variables. The API masks them after creation. See [Variables](variables.md).

## Editing

Editing a variable set changes the value for every workspace that uses it. Workspaces receive the new value at their next run.

Deleting a variable set removes its variables from all attached workspaces.

## Permissions

Managing variable sets requires the organization-level permission. The organization settings page lists all sets. Workspace users see the sets applied to their workspace. Tokens scoped to workspaces or tags can only read sets applied to the selected workspaces. Tokens scoped to a project can also read the sets it owns.

## API surface

| Action | Endpoint |
| --- | --- |
| List or create sets | `GET` or `POST /api/v2/organizations/:org_name/varsets` |
| List sets for a project | `GET /api/v2/projects/:project_id/varsets` |
| List direct and inherited sets for a workspace | `GET /api/v2/workspaces/:workspace_id/varsets` |
| Read, update or delete a set | `GET`, `PATCH` or `DELETE /api/v2/varsets/:id` |
| Add or remove individual assignments | `POST` or `DELETE /api/v2/varsets/:id/relationships/:kind` |
| List or add variables | `GET` or `POST /api/v2/varsets/:id/relationships/vars` |

Use `workspaces`, `projects` or `stacks` for `:kind`. To replace all assignments of one kind, send its complete list in `data.relationships` when patching the set. An empty list clears that kind. Omitted relationships stay unchanged. The individual assignment endpoints treat empty lists as no-ops.

On creation, `data.relationships.parent.data` can name the organization or identify a project by ID. A project-owned set cannot be global or assigned to another project. The owner is fixed at creation.

List requests support `include=workspaces` to resolve readable workspace names and `include=vars` to fetch variables with each set. Variable set read access is required for expanded values. Sensitive values remain hidden.
