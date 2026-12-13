import "./src/lib/validate-runtime-config";
import { validatePersistedConfiguration } from "./src/lib/settings";
import { integerSetting, integrationSetting, listenerSetting } from "./src/lib/runtime-config";
import { assertStorageWritable, bootstrapInitialAdmin, resetAdminPassword } from "./src/lib/bootstrap";
import { refreshTrustedClientIpHeaders } from "./src/lib/client-ip";
import { applyPgMigrations, isPostgres } from "./src/db";
import {
  handleControlPlaneLeadershipLost,
  reconcileInterruptedLocalRuns,
  startCoordinatorWorkerQueue,
  startDurableWorkerQueue,
  startWorkerQueue,
  stopWorkerQueue,
  terminateActiveRunExecutions,
  waitForWorkerDrain,
} from "./src/worker";
import { sweepUploadTemps } from "./src/lib/upload-sweep";
import { storageDir } from "./src/db/driver";
import { shutdownLogging } from "./src/lib/log";
import { waitForVcsStatusReports } from "./src/lib/webhooks";
import {
  assertClusterCompatibility,
  assertPreMigrationClusterCompatibility,
  claimControlPlaneNodeIdentity,
  markControlPlaneNodeDraining,
  startControlPlaneHeartbeat,
  stopControlPlaneHeartbeat,
} from "./src/routes/health";
import { validateRunSandboxConfig } from "./src/lib/sandbox";
import { importLegacyGitHubAppConfiguration } from "./src/lib/github-app-config";
import { assertHaConfiguration, controlPlaneNodeId, haEnabled } from "./src/lib/ha-config";
import {
  isControlPlaneCoordinatorLeader,
  startControlPlaneCoordinator,
  stopControlPlaneCoordinator,
} from "./src/lib/control-plane-coordinator";
import { startDistributedEventBus, stopDistributedEventBus } from "./src/lib/event-bus";
import {
  reconcileRecordedDrainRequest,
  requestNodeDrain,
  startNodeDrainWatch,
  stopNodeDrainWatch,
} from "./src/lib/node-drain";

// SEC-10: a misspelled TERRENCE_RUN_NET_POLICY must fail boot, not surface
// at the first run execution.
validateRunSandboxConfig();

const port = integerSetting("PORT");
const systemPort = integerSetting("SYSTEM_API_PORT");
const systemHost = listenerSetting("SYSTEM_API_HOST");
const systemTlsCertPath = listenerSetting("SYSTEM_API_TLS_CERT") ?? undefined;
const systemTlsKeyPath = listenerSetting("SYSTEM_API_TLS_KEY") ?? undefined;
const systemTls =
  systemTlsCertPath !== undefined && systemTlsKeyPath !== undefined
    ? {
        cert: Bun.file(systemTlsCertPath),
        key: Bun.file(systemTlsKeyPath),
      }
    : undefined;
if (
  systemTls !== undefined &&
  (!(await systemTls.cert.exists()) ||
    !(await systemTls.key.exists()) ||
    systemTls.cert.size === 0 ||
    systemTls.key.size === 0)
) {
  throw new Error("SYSTEM_API_TLS_CERT and SYSTEM_API_TLS_KEY must point to non-empty files.");
}

async function reconcileInterruptedWork(prefix: string): Promise<void> {
  try {
    const reconciled = await reconcileInterruptedLocalRuns();
    if (
      reconciled.requeued > 0 ||
      reconciled.errored > 0 ||
      reconciled.assessmentsErrored > 0 ||
      reconciled.rearmed > 0
    ) {
      console.log(
        `[terrence] ${prefix} reconciliation: ${reconciled.requeued} run(s) requeued, ` +
          `${reconciled.errored} run(s) errored, ${reconciled.assessmentsErrored} assessment(s) errored, ` +
          `${reconciled.rearmed} apply(s) re-armed for dispatch`,
      );
    }
  } catch (error: unknown) {
    console.error(`[terrence] ${prefix} reconciliation failed; interrupted work may remain blocked`, error);
  }
}

async function sweepSharedUploadTemps(prefix: string): Promise<void> {
  try {
    const swept = await sweepUploadTemps(storageDir);
    const sweptTotal =
      swept.stateUploads +
      swept.cvTemps +
      swept.unclaimedArchives +
      swept.invalidExports +
      swept.orphanedModuleArchives;
    if (sweptTotal > 0) {
      console.log(
        `[terrence] ${prefix} upload sweep: removed ${sweptTotal} leftover file(s) ` +
          `(state-uploads: ${swept.stateUploads}, cv-temps: ${swept.cvTemps}, ` +
          `unclaimed-archives: ${swept.unclaimedArchives}, invalid-exports: ${swept.invalidExports}, ` +
          `orphaned-module-archives: ${swept.orphanedModuleArchives})`,
      );
    }
  } catch (error: unknown) {
    console.error(`[terrence] ${prefix} upload sweep failed; leftover temp files remain for the next pass`, error);
  }
}

assertHaConfiguration();
assertStorageWritable();
// PostgreSQL schema migrations are async (the sqlite migrator runs
// synchronously at module load inside src/db). Fresh postgres databases
// must be migrated before the server accepts traffic.
if (isPostgres) {
  // Check live peers before applying a schema change. The preflight reads only
  // HA-2-era node columns and treats absent protocol columns as protocol 1, so
  // it also works for the first HA-3 rolling upgrade.
  await assertPreMigrationClusterCompatibility();
  await applyPgMigrations();
}
await validatePersistedConfiguration();
try {
  const githubAppBootstrap = await importLegacyGitHubAppConfiguration();
  if (githubAppBootstrap.imported) {
    console.log("[terrence] Imported the legacy GitHub App environment configuration into encrypted site settings");
  } else if (
    githubAppBootstrap.reason !== "legacy-environment-incomplete" &&
    githubAppBootstrap.reason !== "bootstrap-consumed"
  ) {
    console.warn(
      `[terrence] Legacy GitHub App environment import skipped: ${githubAppBootstrap.reason ?? "unknown reason"}`,
    );
  }
} catch (error: unknown) {
  // A bad or unreachable legacy App must never prevent the control plane from
  // starting. Site admins can retry the import explicitly after correcting it.
  console.warn("[terrence] Legacy GitHub App environment import failed; no credentials were persisted", error);
}
await resetAdminPassword();
await bootstrapInitialAdmin();
await refreshTrustedClientIpHeaders();
// Check live peer compatibility before registering this process as a cluster node.
await assertClusterCompatibility();
await claimControlPlaneNodeIdentity();
// Route initialization starts background work, so load it only after schema and bootstrap.
const { app, systemApiApp } = await import("./src/app");
await startDistributedEventBus();
// The drain watch must be listening before any work is claimed, so an
// in-flight rolling upgrade can cordon this node the moment it comes up.
startNodeDrainWatch();
if (haEnabled()) {
  // A node can be started already cordoned (TERRENCE_NODE_STATUS=draining),
  // or be replacing a node an operator drained moments ago. Honour both
  // before the worker queues start rather than claiming work and stopping.
  if (["draining", "maintenance"].includes(integrationSetting("TERRENCE_NODE_STATUS"))) {
    const requested = await requestNodeDrain(controlPlaneNodeId(), { reason: "TERRENCE_NODE_STATUS" });
    if (requested !== "requested") throw new Error("Unable to persist startup node drain request");
  }
  await reconcileRecordedDrainRequest().catch((error: unknown): void => {
    console.warn("[terrence] Unable to reconcile a recorded node drain request", error);
  });
}

if (haEnabled()) {
  startDurableWorkerQueue();
  await startControlPlaneCoordinator({
    onLeadershipAcquired: async (fencingEpoch): Promise<void> => {
      console.log(`[terrence] Coordinator activation started (epoch ${fencingEpoch})`);
      await reconcileInterruptedWork("Coordinator");
      if (!isControlPlaneCoordinatorLeader(fencingEpoch)) return;
      await sweepSharedUploadTemps("Coordinator");
      if (!isControlPlaneCoordinatorLeader(fencingEpoch)) return;
      startCoordinatorWorkerQueue();
      console.log(`[terrence] Coordinator scheduler active (epoch ${fencingEpoch})`);
    },
    // Coordinator ownership fences scheduler/discovery work only. Active
    // Terraform/OpenTofu runs hold independent run/workspace execution leases
    // and self-fence if those leases can no longer be renewed.
    onLeadershipLost: handleControlPlaneLeadershipLost,
  });
} else {
  // Single-node compatibility preserves the conservative recovery semantics,
  // but worker claiming begins only after reconciliation and shared-file sweep.
  await reconcileInterruptedWork("Startup");
  await sweepSharedUploadTemps("Startup");
  startWorkerQueue();
}
startControlPlaneHeartbeat();

app.listen({
  port,
  // Reject request bodies larger than the 100 MiB configuration-version
  // upload limit before Elysia buffers them into memory (memory DoS guard).
  maxRequestBodySize: 100 * 1024 * 1024,
});
systemApiApp.listen({
  // The System API is an administrative surface (node inventory, diagnostics,
  // support-bundle downloads). Bind it to loopback by default so it is not
  // reachable from other hosts on the same network; override with
  // SYSTEM_API_HOST when a remote agent pool needs to call it directly.
  hostname: systemHost,
  port: systemPort,
  maxRequestBodySize: 100 * 1024 * 1024,
  ...(systemTls === undefined ? {} : { tls: systemTls }),
});

console.log(`🦊 Backend is running at ${String(app.server?.hostname)}:${String(app.server?.port)}`);
console.log(
  `[terrence] System API is running at ${String(systemApiApp.server?.hostname)}:${String(systemApiApp.server?.port)}${systemTls === undefined ? " (HTTP loopback)" : " (TLS)"}`,
);

if (isPostgres && !haEnabled()) {
  console.warn(
    "[terrence] PostgreSQL is configured but HA mode is disabled. " +
      "Run one control-plane replica, or configure the shared HA prerequisites and set TERRENCE_HA_ENABLED=true.",
  );
}

// Generated links (uploads, downloads, private registry, email) fall back
// to proxy headers and finally the connection address without it (issue
// #576). Warn once so reverse-proxy deployments set it.
if (typeof process.env["PUBLIC_URL"] !== "string" || process.env["PUBLIC_URL"] === "") {
  console.warn(
    "[terrence] PUBLIC_URL is not set. DNS hostnames require TERRENCE_ALLOWED_HOSTS. Generated upload/download URLs and private " +
      "registry resolution fall back to proxy headers, then localhost. Set PUBLIC_URL " +
      "to the outward address (for example https://terraform.example.com) when serving " +
      "behind a reverse proxy or using the private registry.",
  );
}

// Graceful shutdown: Docker/systemd send SIGTERM; a WAL checkpoint here
// means the main DB file is complete the moment the process exits, so a
// backup taken right after stop never misses -wal tail pages (kanban 4.17).
// Order matters: stop claiming NEW work first (drain flag), stop HTTP, wait
// for in-flight local executions up to a bounded grace, then checkpoint.
import { checkpointWal } from "./src/db";

async function shutdown(signal: "SIGTERM" | "SIGINT"): Promise<void> {
  console.log(`[terrence] ${signal} received; draining worker, stopping server, checkpointing WAL before shutdown`);
  stopWorkerQueue();
  stopNodeDrainWatch();
  // Freeze the last node heartbeat before marking it draining; otherwise the
  // 10s heartbeat loop can overwrite the durable draining marker while the
  // process waits for local execution to finish.
  stopControlPlaneHeartbeat();
  // Flush/close the remote syslog transport so in-flight frames drain
  // before process exit (no-op when TERRENCE_SYSLOG_TARGET is unset).
  shutdownLogging();
  // Bound the draining write: markControlPlaneNodeDraining performs a DB
  // write with no deadline. If the database is unreachable or slow at
  // shutdown, awaiting it here would stall before the worker drain and the
  // WAL checkpoint. Fail the write (after logging) but never block shutdown.
  await Promise.race([
    markControlPlaneNodeDraining().catch((error: unknown): void => {
      console.warn("[terrence] Failed to mark control-plane node draining", error);
    }),
    new Promise<void>((resolve): void => {
      setTimeout(resolve, 2_000);
    }),
  ]);
  let checkpointFailed = false;
  try {
    const drainGraceMs = integerSetting("TERRENCE_DRAIN_GRACE_MS");
    const drainDeadline = performance.now() + drainGraceMs;
    const drain = waitForWorkerDrain(drainGraceMs);
    const server = app.server;
    const systemServer = systemApiApp.server;
    if (server !== null) {
      // Stop accepting new connections and wait for in-flight handlers so the
      // checkpoint below sees a quiesced database. Bound the wait: if the
      // graceful stop has not completed within the deadline, force-close.
      const graceful = server.stop(false);
      const deadline = new Promise<"timeout">((resolve): void => {
        setTimeout((): void => {
          resolve("timeout");
        }, 5000);
      });
      const outcome = await Promise.race([graceful.then((): "drained" => "drained"), deadline]);
      if (outcome === "timeout") {
        console.warn("[terrence] Graceful stop timed out; forcing connection close");
        await server.stop(true);
      }
    }
    if (systemServer !== null) await systemServer.stop(true);
    // Wait for local Terraform/OpenTofu executions to finish so the
    // checkpoint cannot race a run writing its result. On timeout the
    // process exits anyway; startup reconciliation repairs the aftermath.
    const drained = await drain;
    if (!drained) {
      console.warn("[terrence] Worker drain deadline exceeded; terminating in-flight executions before exit");
      terminateActiveRunExecutions();
    }
    // Keep renewing the coordinator lease until locally owned executions have
    // drained or been killed, then release it so another replica can take over
    // without overlapping an old apply.
    await stopControlPlaneCoordinator();
    await stopDistributedEventBus();
    if (!(await waitForVcsStatusReports(Math.min(2_000, drainDeadline - performance.now())))) {
      console.warn("[terrence] Exiting with outstanding VCS status updates");
    }
    checkpointWal();
  } catch (error: unknown) {
    checkpointFailed = true;
    console.error("[terrence] WAL checkpoint failed", error);
  }
  // A failed checkpoint means the main DB file may miss recent writes; exit
  // non-zero so supervisors (systemd restart policies, Docker HEALTHCHECK)
  // can react instead of treating a flaky shutdown as success.
  process.exit(checkpointFailed ? 1 : 0);
}
process.on("SIGTERM", (): void => {
  void shutdown("SIGTERM");
});
process.on("SIGINT", (): void => {
  void shutdown("SIGINT");
});
