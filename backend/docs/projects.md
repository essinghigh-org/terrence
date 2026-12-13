---
title: Projects
category: Organizations and access
order: 20
description: Group workspaces, manage inherited settings and share access.
---

# Projects

A project groups workspaces inside one organization. Terrence creates a default project for every new organization. Start there if you manage one lab. Create another project when a group of workspaces needs different team access, variables, policies or execution settings.

## Create a project

Open **Projects** in the organization and choose a name unique to that organization. If you use the API, send the following body to `POST /api/v2/organizations/:org_name/projects`.

```json
{
  "data": {
    "type": "projects",
    "attributes": { "name": "Home network" },
    "relationships": {
      "tag-bindings": {
        "data": [
          { "type": "tag-bindings", "attributes": { "key": "environment", "value": "lab" } }
        ]
      }
    }
  }
}
```

When creating a workspace, omit the project relationship to use the default project. The API returns `is-default` on projects so integrations can recognize the default even after a rename.

## Inheritance

Workspaces inherit the project's execution mode, agent pool and inactivity period for automatic destruction unless they override those settings. Moving a workspace changes which project settings, tags, variable sets and policies apply. Check [team permissions](teams.md) and [auto-destroy settings](auto-destroy.md) before moving workspaces.

With `hashicorp/tfe`, manage the project and its tags in `tfe_project`. Use `tfe_project_settings` to select a default execution mode and, for agent execution, a pool allowed for that project. Clearing the provider overrides restores the organization's current execution mode and applicable pool.

## Query projects and tags

- `GET /api/v2/organizations/:org_name/projects?q=network` searches names without regard to case. Exact `filter[names]` values take precedence over `q`.
- `filter[tagged][0][key]=environment&filter[tagged][0][value]=lab` matches the key and value on the same tag. Increment the index to require further matches.
- Add `include=effective_tag_bindings` to the list or `GET /api/v2/projects/:id` to return the tags in the same response.

A project can have up to ten unique tag keys. To add or update individual tags, use `PATCH /api/v2/projects/:id/tag-bindings`. To **replace all tags**, send `relationships.tag-bindings.data` in a project PATCH as shown in the create example. An empty array clears every tag. Omitting the relationship leaves tags unchanged.

## Delete a project

Move all workspaces to another project first. `DELETE /api/v2/projects/:id` returns a conflict for a nonempty project or the default project. Deleting a project never deletes its workspaces.
