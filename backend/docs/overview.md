---
title: Overview
category: Getting started
order: 10
description: Run Terraform and OpenTofu on your own hardware, from the first plan to a state backup.
---

# Overview

Terrence gives each part of your homelab its own [workspace](workspaces.md). Keep local DNS in one workspace, your hypervisor in another and backups in a third. Each has a separate state history, set of variables and record of who ran what.

## Start here

1. [Install Terrence](installation.md) with Docker or Compose. One container serves the web interface and API and runs the worker. SQLite comes built in.
2. [Set up HTTPS](reverse-proxy.md) so the CLI, webhooks and sign-in callbacks can reach your instance.
3. [Run a first plan](quickstart.md) with Terraform or OpenTofu. The example previews a DNS record without connecting to a DNS server.

## Follow a change

Say you want to move Grafana behind a reverse proxy. Open the workspace that owns `grafana.home.arpa`. Start a run from your terminal or connect a [Git repository](vcs.md) to preview a pull request.

Open the [run](runs.md) to check the old and new addresses. A preview stops after planning. A run that includes an apply can wait for your approval, subject to the workspace’s settings and [policies](policies.md). After the apply, check the [state version](state.md) and verify the record on your resolver.

## Choose where runs execute

- **Remote** runs Terraform or OpenTofu on the Terrence server. Server-side execution uses the [Linux Landlock sandbox](execution.md#the-run-sandbox) by default.
- **Agent** sends runs to a registered [agent pool](execution.md). Use one when the controller cannot reach a private network.
- **Local** runs the CLI on your computer with Terrence providing remote state storage.

## Keep the installation recoverable

[Back up the storage volume](operations.md#backups), including encryption keys, and rehearse a restore before [upgrading](upgrading.md). If you use [PostgreSQL](database.md), include a consistent database backup.

## Find a reference

- [Core concepts](concepts.md) explains organizations, projects, workspaces and runs.
- [Configuration](configuration.md) covers settings and environment variables.
- [Compatibility](compatibility.md) describes supported Terraform Enterprise workflows, the `hashicorp/tfe` provider and known limits.
- [API access](api.md) and [AI assistants](ai-assistants.md) cover automation and read-only MCP access.
