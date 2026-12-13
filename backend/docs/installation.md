---
title: Install Terrence
category: Getting started
order: 15
description: Choose an image, keep storage persistent and start Terrence with Docker or Compose.
---

# Install Terrence

The [README](https://github.com/essinghigh-org/terrence#quick-start) has a local Docker quick start that binds port 3000 to loopback. One container includes the API, web interface and worker. It uses SQLite unless you configure [PostgreSQL](database.md).

## Docker Compose

The repository includes a Compose file with a named volume, a read-only container filesystem and a 30-second shutdown window. **The default Compose file publishes port 3000 on all host interfaces.** For a local trial, change its port mapping to `127.0.0.1:3000:3000` before starting. Keep the administrative port on loopback.

```bash
git clone https://github.com/essinghigh-org/terrence.git
cd terrence
```

Choose a unique password of at least 10 characters. Run the following in Bash from the checkout.

```bash
(
  read -rsp "Initial admin password: " ADMIN_PASSWORD
  echo
  export ADMIN_PASSWORD
  docker compose up -d
)
docker compose ps
```

Open [localhost:3000](http://localhost:3000), sign in as `admin` and change the password. The first boot creates the `default` organization. Changing `ADMIN_PASSWORD` on a later restart does not reset the account. See [configuration](configuration.md) for recovery.

Container administrators can inspect environment variables. After bootstrap, recreate the container without `ADMIN_PASSWORD`, keeping the same storage. With Compose, run `docker compose up -d` again with the variable unset.

## Storage

Persist `/app/backend/storage`. An empty Docker named volume picks up the image’s directory ownership. For a bind mount, create a dedicated directory writable by UID and GID 65532. On a Linux host using the default Docker user mapping, prepare it with the following commands.

```bash
mkdir -p ./storage
sudo chown 65532:65532 ./storage
```

Mount that directory with `-v "$PWD/storage:/app/backend/storage"` in place of the named volume. Keep the database, key and salt files together. [Back up the full installation](operations.md#backups) before upgrading.

## Image tags

- `ghcr.io/essinghigh-org/terrence:latest` follows the published release image.
- `ghcr.io/essinghigh-org/terrence:nightly` tracks successful builds on `master`. Use a separate volume when trying a nightly build. Database migrations are forward-only.
- For repeatable installations, [pin a release and digest](upgrading.md) and review the upgrade steps.

## Before your first plan

Set up [HTTPS](reverse-proxy.md) for CLI login, callbacks and any access beyond localhost. Server-side execution requires a Linux kernel with [Landlock](execution.md#the-run-sandbox) enabled by default. You can also [run jobs on a separate agent](execution.md) in a private network.

Continue with [your first plan](quickstart.md).
