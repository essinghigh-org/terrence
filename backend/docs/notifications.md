---
title: Notifications
category: Administration
order: 30
description: Send run and assessment updates through email or webhooks.
---

# Notifications

Set up a notification on a workspace or project to send run and assessment
updates. Choose SMTP email, a generic webhook, Slack, Microsoft Teams, or
Discord. The API also supports team notifications.

## SMTP setup

Configure SMTP in the administration settings:

| Setting | Purpose |
|---|---|
| Host and port | The SMTP server |
| Encryption | `starttls`, implicit `tls`, or explicitly insecure `plain` |
| Username and password | Authentication |
| From address | The sender shown to recipients |

`starttls` is the default for non-465 ports. Terrence sends `STARTTLS` after
the initial `EHLO` and fails delivery if the server does not accept the
upgrade; it never sends `AUTH` after a rejected or unsupported STARTTLS
response. `tls` starts an encrypted connection before the SMTP greeting and is
the normal choice for port 465.

`plain` disables STARTTLS and sends the SMTP session without transport
encryption. It is an explicit insecure opt-in for trusted local relays only;
credentials are not protected in transit. Existing settings without an
encryption value retain implicit TLS on port 465 and use required STARTTLS on
other ports.

For anonymous relays, select `None` as the authentication type. Terrence then
sends no `AUTH` command, while the transport still requires STARTTLS unless
`plain` is explicitly selected.

A test message confirms the configuration.

## Email recipients

Use `email_user_ids` in the TFE provider to select organization users, or
set `data.relationships.users.data` in the API. Terrence checks active
organization membership again at delivery and skips suspended accounts.
Direct addresses in `email_addresses` (API attribute `email-addresses`)
remain independent of membership. An address shared by both lists receives
one copy.

| Scope | Default when both lists are empty |
|---|---|
| Workspace | A recipient is required. |
| Team | Active members of the team. |
| Project | Organization owners and active members of teams assigned to the project. |

To narrow a team or project notification, supply the selected recipients.
Clearing both lists restores the default audience. A partial update that
omits recipient fields leaves the audience unchanged. The API accepts
`email-all-members` or `email_all_members` to control the default explicitly.
Selected user IDs always take precedence over a group broadcast.

## Events

Run events include:

- Run planning started.
- Run completed (applied).
- Run errored.
- Run needs attention (planned, awaiting confirmation).
- Policy soft failure.

Assessment events report completed and errored assessments.

## Workspace webhook destinations

Workspace, project, and team webhook notification configurations post destination-native payloads: generic raw event JSON, Slack blocks, Discord embeds, or Microsoft Teams MessageCards. Email notification configurations deliver to configured recipient addresses through SMTP. A failing destination trips a per-configuration circuit breaker after three consecutive failures (one-minute cooldown); deliveries retry twice on timeouts and 5xx.

Post a fixture event without enabling anything with the verify action (`POST /api/v2/notification-configurations/:id/actions/verify`); `?preview=true` returns the exact body that would be sent. Every send records a last-delivery outcome (`last-delivery` on the configuration resource, null until the first send) so failures surface on the notifications tab instead of living only in server logs.

## Delivery

Run lifecycle notifications use a transactional outbox. The run status change,
the outbox record, and its durable delivery job commit together, so a process
restart after the status commit can resume the notification. Delivery leases
are reclaimed after a crash, retries are bounded to three attempts, and a
permanently failing event is retained with `dead_letter` status and its last
error. A stable `event_id` is included in each destination payload so receivers
can make replayed requests idempotent. One dead-lettered event does not prevent
other durable jobs from running.

The authenticated SSE stream remains a best-effort UI hint. `run.status`,
`plan.output.ready`, and `comment.created` are published in memory; clients
must reconnect and refetch the resource when a stream is interrupted. The
notification outbox and the existing VCS webhook durable jobs are operational
obligations and remain recoverable from the database.

## API surface

- `GET /api/v2/admin/smtp-settings`
- `PATCH /api/v2/admin/smtp-settings`
- `POST /api/v2/admin/smtp-settings/test`
- `GET` and `POST /api/v2/workspaces/:workspace_id/notification-configurations`
- `GET` and `POST /api/v2/projects/:project_id/notification-configurations`
- `GET` and `POST /api/v2/teams/:team_id/notification-configurations`
- `GET /api/v2/notification-configurations/:id`
- `PATCH /api/v2/notification-configurations/:id`
- `DELETE /api/v2/notification-configurations/:id`
