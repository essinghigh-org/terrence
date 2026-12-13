---
title: Comments
category: Workspaces and runs
order: 90
description: Discuss a plan, follow its timeline and remove a comment.
---

# Comments

Open a run to see the discussion alongside its activity. Readers can view comments. Posting requires permission to plan in the workspace. The author or a workspace administrator can delete a comment. Terrence records the deletion in the audit trail.

## Follow the discussion through the API

| Request | Result |
|---|---|
| `GET /api/v2/runs/:id/comments` | A page of comments in creation order |
| `POST /api/v2/runs/:id/comments` | The new comment, including its author and creation time |
| `GET /api/v2/comments/:id` | One comment and its link to the run event |
| `GET /api/v2/runs/:id/run-events` | Comments interleaved with run activity |
| `GET /api/v2/run-events/:id` | The same event a reader sees in the timeline |
| `DELETE /api/v2/comments/:id` | An empty response with status 204 |

Follow `data.relationships.run-event.links.related` on a comment to retrieve its event. The event references the comment ID. Read the comment itself for the text. A deleted comment and its event both return 404. A token needs `runs:read` for the workspace to follow either link.

The web interface listens for `comment.created` on the event stream. Comments attached to approval and other run actions appear in the same discussion.
