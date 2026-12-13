import { databaseConfigurationOrigin, databaseDriver } from "../../db/driver";
import { localSignupEnabled, persistedConfigurationReport } from "../../lib/settings";
import { integerSetting, runtimeConfigurationReport } from "../../lib/runtime-config";
import { Elysia } from "elysia";
import { authPlugin } from "../../auth";
import { db, databaseMetrics } from "../../db";
import { ssoSettingsSnapshot } from "../../lib/sso";
import { agents, auditLogs, users } from "../../db/schema";
import { count, desc, isNull, sql } from "drizzle-orm";
import { type Settings, getSettings } from "../../lib/settings";
import { appVersion, runSandboxMetadata } from "../health";
import type { SamlSettings } from "./helpers";
import { probeLandlockAbi, runSandboxRequired } from "../../lib/sandbox";
import { statfsSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import type { ParamCtx } from "./types";
import { activeLocalRunExecutionCount, localRunConcurrencyLimit, localRunQueueDepth } from "../../worker";
import { envFlag } from "../../lib/env";
import { currentSamlSettings } from "./helpers";
import { TOKEN_FORMAT_VERSION } from "../../lib/token-service";

async function workerSnapshot(): Promise<Record<string, number | boolean | null>> {
  return {
    enabled: !envFlag("TERRENCE_DISABLE_WORKER"),
    "drain-mode": envFlag("TERRENCE_DISABLE_WORKER"),
    "poll-interval-ms": integerSetting("TERRENCE_WORKER_POLL_MS"),
    // Issue #632: live run-concurrency surface for the admin UI.
    "run-concurrency-limit": localRunConcurrencyLimit(),
    "local-runs-executing": activeLocalRunExecutionCount(),
    "runs-queued": await localRunQueueDepth(),
  };
}

// Keep the landing page independent of the number of accounts and the size of
// audit details, credentials, deployment settings and identity provider metadata.
async function overview(): Promise<Record<string, unknown>> {
  const [accounts, events, sso, signup, storage] = await Promise.all([
    db
      .select({
        total: count(),
        admins: count(sql`case when ${users.isSiteAdmin} then 1 end`),
        suspended: count(sql`case when ${users.isSuspended} then 1 end`),
      })
      .from(users)
      .where(isNull(users.deletedAt)),
    db
      .select({
        id: auditLogs.id,
        action: auditLogs.action,
        resource: auditLogs.resourceType,
        createdAt: auditLogs.createdAt,
      })
      .from(auditLogs)
      .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
      .limit(5),
    ssoSettingsSnapshot(),
    localSignupEnabled(),
    databaseMetrics().catch(() => null),
  ]);
  return {
    data: {
      accounts: accounts[0],
      events,
      signIn: {
        local: sso.localAuthEnabled,
        saml: sso.samlEnabled,
        oidc: sso.oidcEnabled,
        ldap: sso.ldapEnabled,
        signup,
      },
      sandbox: runSandboxMetadata(),
      database:
        storage === null
          ? null
          : {
              driver: databaseDriver,
              sizeBytes: storage.sizeBytes,
              walSizeBytes: storage.walSizeBytes,
              journalMode: storage.journalMode,
            },
    },
  };
}

export const systemRoutes = new Elysia({ name: "admin-system" })
  .use(authPlugin)
  .get("/api/v2/admin/overview", async ({ user, set }: ParamCtx): Promise<unknown> => {
    if (user?.isSiteAdmin !== true) {
      (set as { status: number }).status = 404;
      return { errors: [{ status: "404", title: "Not Found" }] };
    }
    return overview();
  })
  .get("/api/v2/admin/system-info", async ({ user, set, request }: ParamCtx): Promise<unknown> => {
    if (user?.isSiteAdmin !== true) {
      (set as { status: number }).status = 404;
      return { errors: [{ status: "404", title: "Not Found" }] };
    }
    if (new URL(request.url).searchParams.get("view") === "worker") {
      return { data: { worker: await workerSnapshot() } };
    }
    const storageDir = process.env["STORAGE_DIR"] ?? join(import.meta.dir, "../../storage");
    let storage: { dir: string; "free-bytes": number | null; "total-bytes": number | null } = {
      dir: storageDir,
      "free-bytes": null,
      "total-bytes": null,
    };
    try {
      const s = statfsSync(storageDir);
      storage = { dir: storageDir, "free-bytes": s.bavail * s.bsize, "total-bytes": s.blocks * s.bsize };
    } catch {
      /* statfs unavailable (non-POSIX) — leave nulls */
    }
    const abi = probeLandlockAbi();
    const [agentRows, saml, oidc, ldap] = await Promise.all([
      db.select({ status: agents.status, n: count() }).from(agents).groupBy(agents.status),
      currentSamlSettings()
        .then((s: SamlSettings): boolean => s.enabled)
        .catch((): boolean => false),
      getSettings("oidc")
        .then((s: Settings): boolean => s["enabled"] === true)
        .catch((): boolean => false),
      getSettings("ldap")
        .then((s: Settings): boolean => s["enabled"] === true)
        .catch((): boolean => false),
    ]);
    const sandboxRequired = runSandboxRequired();
    let sandboxReason: string | null = null;
    if (abi < 1) {
      sandboxReason = process.env["TERRENCE_LANDLOCK_RUNNER"]
        ? "landlock-runner missing or Landlock not enabled in the kernel"
        : "Landlock is not available on this kernel (needs Linux >= 5.13 with CONFIG_SECURITY_LANDLOCK)";
    }
    return {
      data: {
        version: appVersion(),
        build: process.env["BUILD_SHA"] ?? "unknown",
        "uptime-seconds": Math.round(process.uptime()),
        "started-at": new Date(Date.now() - process.uptime() * 1000).toISOString(),
        platform: { os: os.platform(), arch: os.arch(), release: os.release() },
        storage,
        database: await databaseMetrics(),
        "deployment-configuration": [
          ...runtimeConfigurationReport(),
          {
            name: "database.driver",
            value: databaseDriver,
            origin: databaseConfigurationOrigin,
            restartRequired: true,
          },
          { name: "database.url", value: "[redacted]", origin: databaseConfigurationOrigin, restartRequired: true },
        ],
        "persisted-configuration": await persistedConfigurationReport(),
        worker: await workerSnapshot(),
        sandbox: {
          enabled: sandboxRequired,
          available: abi >= 1,
          abi,
          reason: sandboxReason,
        },
        integrations: {
          "signup-enabled": await localSignupEnabled(),
          "saml-enabled": saml,
          "oidc-enabled": oidc,
          "ldap-enabled": ldap,
          "github-app-configured":
            typeof process.env["GITHUB_APP_ID"] === "string" && process.env["GITHUB_APP_ID"] !== "",
        },
        agents: {
          total: agentRows.reduce((sum: number, row: { status: string; n: number }): number => sum + row.n, 0),
          "by-status": Object.fromEntries(
            agentRows.map((row: { status: string; n: number }): [string, number] => [row.status, row.n]),
          ),
        },
      },
      "token-format-version": TOKEN_FORMAT_VERSION,
    };
  });
