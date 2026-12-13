---
title: Site administration
category: Administration
order: 10
description: Manage users, organizations, workspaces, runs and engine versions from the admin dashboard.
---

# Site administration

Site administration is the instance-wide management surface. Only site administrators can open it.

## Access

Site administrators are created by the bootstrap flow or by an existing administrator. The admin section appears in the sidebar for administrators.

## Sections

| Section | Manages |
|---|---|
| Security | Authentication providers, session policy, signup |
| Users | User accounts, suspension, roles |
| Organizations | All organizations and their settings |
| Workspaces | All workspaces, execution modes, locks |
| Runs | All runs, queue state, run controls |
| Versions | Installed binaries and versions |
| Compatibility | Provider compatibility surface |
| Audit | Audit log entries |
| Policy enforcement | Audited site-wide OPA and Sentinel enforcement controls |
| Auth | OIDC, SAML, LDAP configuration |
| SMTP | Outbound email |
| Appearance | Site announcements, help links, footer and avatar sources |
| SCIM | Identity provisioning |
| Operations | Maintenance mode, apply gates, runtime log levels and remote syslog destinations |
| Database | Export, migration, maintenance |

## Users

The users table lists every account. Administrators can:

- Create users.
- Grant or revoke site admin.
- Grant or revoke site auditor.
- Suspend and unsuspend.
- Impersonate for diagnostics.
- Delete accounts.

Suspension takes effect immediately, including live event streams.

## Organizations and workspaces

Administrators see every organization and workspace. The tables filter by name and status. Workspace rows expose the execution mode and lock state.

## Runs

The runs table lists every run on the instance. Administrators can cancel or force-cancel runs from any organization.

## Versions and compatibility

The versions section shows the installed Terraform and OpenTofu binaries. The provider compatibility dashboard compares the tracked `hashicorp/tfe` provider release recorded in `backend/src/data/provider_surface.json` and reports whether a newer release is available. Its resource and data-source counts describe schema fixture inclusion; named behavioral lifecycle fixtures are shown separately and are required before a family is fully exercised.

## Audit

The audit section queries the audit log. See [Audit trail](audit-trail.md).

## Settings updates

Site-admin settings are stored as one JSON object per settings group. Ordinary
read-modify-write updates are serialized by group: SQLite uses an in-process
queue, and PostgreSQL also uses the shared lease-backed `locks` table so the
same guarantee holds across backend replicas. Different keys in concurrent
PATCH requests are merged from the latest committed group state. If concurrent
requests change the same key, the last request to acquire the group lock wins.
Cache invalidation occurs after the group write commits.

## Policy enforcement

Open **Site administration → Policy enforcement** to see and change OPA and
Sentinel enforcement independently. Both engines enforce by default. These
controls apply site-wide and are separate from policy enforcement levels:
valid advisory denials remain non-blocking; an engine error is not an advisory
denial. Disabling an engine is an intentional administrator bypass, not a
successful evaluation or a conversion of policies to advisory mode.

Every change requires a site administrator, a non-blank reason (up to 2,000
characters), and the current `revision`. The change and its immutable audit
record commit together. The audit records the administrator, reason, previous
and new engine flags, and revisions. If the audit cannot be saved, the change
is rolled back. Site auditors, organization owners, and other non-admin users
cannot read or change this control.

Unlike ordinary last-writer-wins settings, a stale or concurrent update returns
`409 Conflict`. Reload, review the latest settings, and explicitly reapply the
intended change. A fresh database read at each policy gate applies changes
without restarting workers or waiting for a process-local settings cache.
Changing enforcement after a plan has been evaluated requires a new plan before
apply. Completed applies are not reversed. Invalid persisted control values
fail closed.

`GET /api/v2/admin/policy-enforcement` returns the `policy-enforcement` JSON:API
resource, whose attributes are `revision`, `opa`, and `sentinel`. To update it,
`PATCH` the same endpoint with the current revision, reason, and at least one
engine boolean:

```json
{
  "data": {
    "type": "policy-enforcement",
    "attributes": {
      "revision": 0,
      "reason": "Incident response: OPA maintenance, restore after verification",
      "opa": false
    }
  }
}
```

A successful response returns the next revision and both effective flags.
Re-enable enforcement through the same audited workflow when maintenance ends.
The existing `site.opa-enabled` and `site.sentinel-enabled` feature settings do
not authorize this enforcement bypass. No `tfpolicy` switch or runtime is
introduced by these controls; see [tfpolicy runtime status](tfpolicy-runtime.md).

## Logging and remote syslog

The Operations page and `GET/PATCH /api/v2/admin/logging-settings` configure
runtime logging without a restart. The settings are stored in the `logging`
group. Local and remote levels accept `error`, `warn`, `info`, or `debug`.
Set `enabled` to false to disable remote delivery even when environment
variables specify a destination.
Remote destinations are one `udp://host:port` or `tcp://host:port` value per
entry, with up to 16 entries. Syslog delivery is best effort and fans out to
every configured destination; a failed collector does not block other
collectors or the application logger.

Environment variables remain the bootstrap fallback when the corresponding
Site Admin value is unset:

- `LOG_LEVEL` controls local logging.
- `TERRENCE_SYSLOG_TARGET` controls one remote destination.
- `TERRENCE_SYSLOG_TARGETS` controls comma/newline-separated destinations and
  takes precedence over the singular variable when non-empty.
- `TERRENCE_SYSLOG_LEVEL`, `TERRENCE_SYSLOG_HOSTNAME`, and
  `TERRENCE_SYSLOG_APP` control remote level and identity.
- `TERRENCE_SYSLOG_FORMAT` selects the message shape: `rfc5424` (default,
  meta as dotted structured-data params) or `json` (one bare JSON object
  per message with no syslog envelope, auto-extracted by JSON-aware collectors
  such as Splunk with the `_json` sourcetype: one object per UDP datagram,
  newline-delimited objects over TCP).

A persisted non-null Site Admin value overrides its environment fallback. An
explicit empty `syslog-targets` array disables environment-configured remote
sinks. Existing environment-only deployments continue to work. Running
replicas re-read the persisted logging group periodically, so a PATCH reaches
each replica without a restart (the PATCH-serving replica applies it
immediately).

## API surface

- `GET /api/v2/admin/users`
- `PATCH /api/v2/admin/users/:id`
- `POST /api/v2/admin/users/:id/actions/suspend`
- `POST /api/v2/admin/users/:id/actions/grant_admin`
- `POST /api/v2/admin/users/:id/actions/revoke_admin`
- `GET /api/v2/admin/organizations`
- `GET /api/v2/admin/workspaces`
- `GET /api/v2/admin/runs`
- `GET /api/v2/admin/provider-surface`
- `GET/PATCH /api/v2/admin/logging-settings`
- `GET/PATCH /api/v2/admin/policy-enforcement`

## Appearance and announcements

Open **Site administration → Appearance** to manage the same settings exposed by
`tfe_admin_customization_settings` and `tfe_admin_banner`.

Announcements support create, edit and confirmed deactivation. Only one
non-deactivated announcement may exist. A banner can target signed-in users or
everyone, including sign-in and registration pages. Scheduled publication and
expiry fields are entered in UTC; the IANA timezone is retained with the schedule.
The server excludes unpublished and expired banners, and open pages refresh
presentation settings every 30 seconds. The browser also removes a displayed
banner at its expiry time. The editor preview does not wait for publication.
Banner bodies support `strong`, `em` and absolute HTTP/HTTPS links. Both storage
and display exclude executable HTML; titles are plain text.

Customization maps to the product as follows:

- Sign-in help appears on the sign-in form; new-account help appears on registration.
- Error help appears on the application error screen.
- Footer text and public support links appear on public and authenticated pages.
- Internal support, documentation and tutorial links appear only after sign-in.
- Gravatar can be disabled. Account avatars then use initials, and the server
  refuses proxied Gravatar requests without contacting Gravatar. VCS avatars and
  provider icons are unaffected. Previously downloaded images may remain in a
  browser's cache until their existing cache lifetime ends.

Help and footer text are rendered as plain text. Links require HTTP/HTTPS URLs;
a bare public support hostname is treated as HTTPS. Unsafe protocols are never
rendered as links. The public
`GET /api/v2/site-presentation` endpoint returns an explicit presentation-only
allowlist, with no internal links or authenticated-only announcements for
anonymous visitors. Its responses are not cached. Administrators can clear text
fields and disable avatar sources without editing Terraform configuration.
