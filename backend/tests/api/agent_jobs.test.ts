import { expect, test } from "bun:test";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

async function runAgentProtocolScript(script: string): Promise<Record<string, unknown>> {
  const testDir = await mkdtemp(join(tmpdir(), "terrence-agent-jobs-"));
  try {
    const child = Bun.spawn([Bun.which("bun")!, "-e", script], {
      cwd: join(import.meta.dir, "../.."),
      env: {
        ...Bun.env,
        DATABASE_URL: `file:${join(testDir, "terrence.db")}`,
        STORAGE_DIR: join(testDir, "storage"),
        TEST_DIR: testDir,
        NODE_ENV: "test",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (exitCode !== 0) throw new Error(stderr || stdout);
    return JSON.parse(stdout.trim().split("\n").at(-1)!) as Record<string, unknown>;
  } finally {
    await rm(testDir, { recursive: true, force: true });
  }
}

test("agent handoff refuses legacy PR configuration before releasing execution credentials", async () => {
  const result = await runAgentProtocolScript(`
    const { eq } = await import("drizzle-orm");
    const { app } = await import("./src/app.ts");
    const { db } = await import("./src/db/index.ts");
    const { organizations, workspaces, configurationVersions, runs, agentPools, agentPoolTokens, agents, agentJobs, runTokens } = await import("./src/db/schema.ts");
    const { hashAuthenticationToken } = await import("./src/lib/token-service.ts");
    await db.insert(organizations).values({ id: "org", name: "org" });
    await db.insert(agentPools).values({ id: "pool", orgId: "org", name: "pool", organizationScoped: true });
    await db.insert(agentPoolTokens).values({ id: "token", agentPoolId: "pool", token: hashAuthenticationToken("agent-fixture-token") });
    await db.insert(agents).values({ id: "agent", agentPoolId: "pool", name: "agent", status: "idle" });
    await db.insert(workspaces).values({ id: "ws", orgId: "org", name: "ws", executionMode: "agent", agentPoolId: "pool" });
    await db.insert(configurationVersions).values({ id: "cv", workspaceId: "ws", status: "uploaded", source: "github", speculative: true, ingressAttributes: { pullRequestNumber: 1 } });
    await db.insert(runs).values({ id: "run", workspaceId: "ws", configurationVersionId: "cv", status: "plan_queued", planOnly: true, createdAt: 1 });
    await db.insert(agentJobs).values({ id: "job", runId: "run", agentPoolId: "pool", phase: "plan", status: "queued" });
    const response = await app.handle(new Request("http://localhost/api/v2/agents/agent/jobs/poll", { method: "POST", headers: { Authorization: "Bearer agent-fixture-token" } }));
    console.log(JSON.stringify({ status: response.status, job: await db.query.agentJobs.findFirst({ where: eq(agentJobs.id, "job") }), tokens: await db.query.runTokens.findMany({ where: eq(runTokens.runId, "run") }) }));
  `);
  expect(result["status"]).toBe(204);
  expect(result["job"]).toMatchObject({
    status: "errored",
    errorMessage: "Pull-request configuration lacks trusted repository admission",
  });
  expect(result["tokens"]).toEqual([]);
});

test("dispatches agent runs through authenticated atomic claim, logs, and completion", async () => {
  const result = await runAgentProtocolScript(`
    const { createHash } = await import("node:crypto");
    const { join } = await import("path");
    const { mkdir, writeFile } = await import("fs/promises");
    const { and, asc, eq } = await import("drizzle-orm");
    const { app } = await import("./src/app.ts");
    const { db } = await import("./src/db/index.ts");
    const {
      agentJobs,
      agentPoolTokens,
      agentPools,
      agents,
      apiTokens,
      configurationVersions,
      logs,
      organizationMemberships,
      organizations,
      projects,
      runs,
      stateVersions,
      users,
      workspaces,
    } = await import("./src/db/schema.ts");
    const { pollWorkerQueue } = await import("./src/worker.ts");
    const { decodeStatePayload } = await import("./src/lib/validation.ts");
    const { hashAuthenticationToken } = await import("./src/lib/token-service.ts");

    const poolToken = "agent-primary-token";
    const otherPoolToken = "agent-other-token";
    const userToken = "user-token";
    const archivePath = join(process.env.TEST_DIR, "configuration.tar.gz");
    const archiveDirectory = join(process.env.TEST_DIR, "configuration");
    await mkdir(archiveDirectory, { recursive: true });
    await writeFile(join(archiveDirectory, "main.tf"), "terraform {}");
    const archiveProcess = Bun.spawn(["tar", "-czf", archivePath, "-C", archiveDirectory, "."], { stdout: "pipe", stderr: "pipe" });
    if (await archiveProcess.exited !== 0) throw new Error("could not create configuration archive");

    await db.insert(users).values({ id: "user", username: "user", passwordHash: "unused" });
    await db.insert(organizations).values({ id: "org", name: "org" });
    await db.insert(organizationMemberships).values({
      id: "membership",
      orgId: "org",
      userId: "user",
      role: "owner",
    });
    await db.insert(apiTokens).values({ id: "user-token-id", token: hashAuthenticationToken(userToken), userId: "user" });
    await db.insert(projects).values({ id: "project", orgId: "org", name: "project" });
    await db.insert(agentPools).values([
      { id: "pool", orgId: "org", name: "pool", organizationScoped: true },
      { id: "other-pool", orgId: "org", name: "other", organizationScoped: true },
      { id: "restricted-pool", orgId: "org", name: "restricted", organizationScoped: false },
    ]);
    await db.insert(agentPoolTokens).values([
      {
        id: "pool-token",
        agentPoolId: "pool",
        token: createHash("sha256").update(poolToken).digest("hex"),
      },
      {
        id: "other-pool-token",
        agentPoolId: "other-pool",
        token: createHash("sha256").update(otherPoolToken).digest("hex"),
      },
    ]);
    await db.insert(agents).values([
      { id: "agent-a", agentPoolId: "pool", name: "agent-a", status: "idle" },
      { id: "agent-b", agentPoolId: "pool", name: "agent-b", status: "idle" },
    ]);
    await db.insert(workspaces).values([
      {
        id: "workspace",
        orgId: "org",
        projectId: "project",
        name: "workspace",
        executionMode: "agent",
        agentPoolId: "pool",
      },
      {
        id: "restricted-workspace",
        orgId: "org",
        projectId: "project",
        name: "restricted",
        executionMode: "agent",
        agentPoolId: "restricted-pool",
      },
    ]);
    await db.insert(configurationVersions).values({
      id: "cv",
      workspaceId: "workspace",
      status: "uploaded",
      archivePath,
    });
    await db.insert(stateVersions).values({
      id: "state-3",
      workspaceId: "workspace",
      serial: 3,
      statePayload: JSON.stringify({ version: 4, serial: 3 }),
      jsonState: JSON.stringify({ version: 4, serial: 3 }),
      status: "finalized",
    });
    await db.insert(runs).values([
      {
        id: "run",
        workspaceId: "workspace",
        configurationVersionId: "cv",
        status: "pending",
        autoApply: true,
        variables: [{ key: "region", value: "eu-west-2" }],
        createdAt: 1,
      },
      {
        id: "restricted-run",
        workspaceId: "restricted-workspace",
        status: "pending",
        createdAt: 2,
      },
    ]);

    const request = (agentId, path, {
      method = "POST",
      body,
      token = poolToken,
      fencingToken,
    } = {}) => app.handle(new Request("http://terrence.test/api/v2/agents/" + agentId + path, {
      method,
      headers: {
        Authorization: "Bearer " + token,
        ...(fencingToken === undefined ? {} : { "tfc-agent-fencing-token": String(fencingToken) }),
        ...(body === undefined ? {} : { "Content-Type": "application/vnd.api+json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));

    const dispatched = await pollWorkerQueue();
    const queuedRun = await db.query.runs.findFirst({ where: eq(runs.id, "run") });
    const restrictedRun = await db.query.runs.findFirst({ where: eq(runs.id, "restricted-run") });
    const queuedJobs = await db.query.agentJobs.findMany({
      where: eq(agentJobs.runId, "run"),
      orderBy: [asc(agentJobs.createdAt)],
    });

    const missingAuth = await app.handle(new Request(
      "http://terrence.test/api/v2/agents/agent-a/jobs/poll",
      { method: "POST" },
    ));
    const crossPoolAuth = await request("agent-a", "/jobs/poll", { token: otherPoolToken });

    const claims = await Promise.all([
      request("agent-a", "/jobs/poll"),
      request("agent-b", "/jobs/poll"),
    ]);
    const claimStatuses = claims.map(response => response.status);
    const winnerIndex = claimStatuses.findIndex(status => status === 200);
    const loserIndex = winnerIndex === 0 ? 1 : 0;
    const winnerAgentId = winnerIndex === 0 ? "agent-a" : "agent-b";
    const loserAgentId = loserIndex === 0 ? "agent-a" : "agent-b";
    const claimData = (await claims[winnerIndex].json()).data;
    const fencingToken = claimData.attributes["fencing-token"];
    const jobId = claimData.id;

    const configurationResponse = await request(
      winnerAgentId,
      "/jobs/" + jobId + "/configuration",
      { method: "GET", fencingToken },
    );
    const configurationBody = await configurationResponse.text();
    const stateResponse = await request(
      winnerAgentId,
      "/jobs/" + jobId + "/state",
      { method: "GET", fencingToken },
    );
    const inputStateBody = await stateResponse.text();

    const logResponse = await request(winnerAgentId, "/jobs/" + jobId + "/logs", {
      fencingToken,
      body: {
        data: {
          type: "agent-job-logs",
          attributes: { "output-text": "Plan: 2 to import, 0 to add, 0 to change, 0 to destroy." },
        },
      },
    });
    const wrongAgentCompletion = await request(loserAgentId, "/jobs/" + jobId + "/complete", {
      fencingToken,
      body: {
        data: {
          type: "agent-jobs",
          attributes: { status: "completed" },
        },
      },
    });
    const invalidPlanJsonCompletion = await request(winnerAgentId, "/jobs/" + jobId + "/complete", {
      fencingToken,
      body: {
        data: {
          type: "agent-jobs",
          attributes: { status: "completed", "plan-json": [] },
        },
      },
    });
    const structuredPlanJson = {
      format_version: "1.2",
      resource_changes: [{
        address: "terraform_data.imported_one",
        mode: "managed",
        change: { actions: ["no-op"], importing: { id: "existing-one" } },
      }, {
        address: "terraform_data.imported_two",
        mode: "managed",
        change: { actions: ["no-op"], importing: { id: "existing-two" } },
      }],
    };
    const planCompletion = await request(winnerAgentId, "/jobs/" + jobId + "/complete", {
      fencingToken,
      body: {
        data: {
          type: "agent-jobs",
          attributes: {
            status: "completed",
            "plan-json": structuredPlanJson,
            result: { "plan-handle": "saved-plan" },
          },
        },
      },
    });
    const afterPlan = await db.query.runs.findFirst({ where: eq(runs.id, "run") });
    const jobsAfterPlan = await db.query.agentJobs.findMany({
      where: eq(agentJobs.runId, "run"),
      orderBy: [asc(agentJobs.createdAt)],
    });

    const applyClaim = await request(loserAgentId, "/jobs/poll");
    const applyData = (await applyClaim.json()).data;
    const applyFencingToken = applyData.attributes["fencing-token"];
    const applyLog = await request(loserAgentId, "/jobs/" + applyData.id + "/logs", {
      fencingToken: applyFencingToken,
      body: {
        data: {
          type: "agent-job-logs",
          attributes: { "output-text": "Apply complete! Resources: 2 imported, 0 added, 0 changed, 0 destroyed." },
        },
      },
    });
    const appliedState = JSON.stringify({ version: 4, serial: 4, lineage: "agent-lineage" });
    const invalidApplyPlanJsonCompletion = await request(loserAgentId, "/jobs/" + applyData.id + "/complete", {
      fencingToken: applyFencingToken,
      body: {
        data: {
          type: "agent-jobs",
          attributes: { status: "completed", "plan-json": structuredPlanJson },
        },
      },
    });
    const encryptedCompletion = await request(loserAgentId, "/jobs/" + applyData.id + "/complete", {
      fencingToken: applyFencingToken,
      body: { data: { type: "agent-jobs", attributes: { status: "completed", state: JSON.stringify({ encryption_version: "v0", encrypted_data: "synthetic" }) } } },
    });
    const jobAfterEncrypted = await db.query.agentJobs.findFirst({ where: eq(agentJobs.id, applyData.id) });
    const applyCompletion = await request(loserAgentId, "/jobs/" + applyData.id + "/complete", {
      fencingToken: applyFencingToken,
      body: {
        data: {
          type: "agent-jobs",
          attributes: {
            status: "completed",
            "resource-additions": 0,
            "resource-changes": 0,
            "resource-destructions": 0,
            "resource-imports": 2,
            state: appliedState,
            "json-state-outputs": JSON.stringify({ outputs: {} }),
          },
        },
      },
    });
    const replayedCompletion = await request(loserAgentId, "/jobs/" + applyData.id + "/complete", {
      fencingToken: applyFencingToken,
      body: { data: { type: "agent-jobs", attributes: { status: "completed" } } },
    });
    const emptyPoll = await request(loserAgentId, "/jobs/poll");
    await db.insert(runs).values({
      id: "manual-run",
      workspaceId: "workspace",
      configurationVersionId: "cv",
      agentPoolId: "pool",
      status: "planned",
      createdAt: 3,
    });
    const manualApply = await app.handle(new Request(
      "http://terrence.test/api/v2/runs/manual-run/actions/apply",
      {
        method: "POST",
        headers: { Authorization: "Bearer " + userToken },
      },
    ));
    const manualRun = await db.query.runs.findFirst({ where: eq(runs.id, "manual-run") });
    const manualJob = await db.query.agentJobs.findFirst({
      where: and(eq(agentJobs.runId, "manual-run"), eq(agentJobs.phase, "apply")),
    });
    await db.insert(runs).values({
      id: "errored-run",
      workspaceId: "workspace",
      agentPoolId: "pool",
      status: "planning",
      logToken: "errored-log-token",
      createdAt: 4,
    });
    await db.insert(agentJobs).values({
      id: "errored-job",
      runId: "errored-run",
      agentPoolId: "pool",
      agentId: "agent-a",
      phase: "plan",
      status: "claimed",
      createdAt: 4,
    });
    const oversizedErrorCompletion = await request("agent-a", "/jobs/errored-job/complete", {
      fencingToken: 0,
      body: {
        data: {
          type: "agent-jobs",
          attributes: { status: "errored", "error-message": "x".repeat(16_385) },
        },
      },
    });
    const erroredCompletion = await request("agent-a", "/jobs/errored-job/complete", {
      fencingToken: 0,
      body: {
        data: {
          type: "agent-jobs",
          attributes: { status: "errored", "error-message": "Provider authentication failed" },
        },
      },
    });
    const erroredRun = await db.query.runs.findFirst({ where: eq(runs.id, "errored-run") });
    const errorLogResponse = await app.handle(new Request(
      (await import("./src/lib/utils")).runLogURL(erroredRun, "plan", { url: "http://terrence.test" }),
    ));
    const errorLogText = await errorLogResponse.text();

    const [
      finalRun,
      finalState,
      finalLogs,
      finalAgents,
      runResponse,
      planResponse,
      applyResponse,
      planJsonResponse,
    ] = await Promise.all([
      db.query.runs.findFirst({ where: eq(runs.id, "run") }),
      db.query.stateVersions.findFirst({
        where: eq(stateVersions.workspaceId, "workspace"),
        orderBy: [asc(stateVersions.serial)],
        offset: 1,
      }),
      db.query.logs.findMany({ where: eq(logs.runId, "run"), orderBy: [asc(logs.createdAt)] }),
      db.query.agents.findMany({ where: eq(agents.agentPoolId, "pool"), orderBy: [asc(agents.id)] }),
      app.handle(new Request("http://terrence.test/api/v2/runs/run", {
        headers: { Authorization: "Bearer " + userToken },
      })),
      app.handle(new Request("http://terrence.test/api/v2/plans/plan-run", {
        headers: { Authorization: "Bearer " + userToken },
      })),
      app.handle(new Request("http://terrence.test/api/v2/applies/apply-run", {
        headers: { Authorization: "Bearer " + userToken },
      })),
      app.handle(new Request("http://terrence.test/api/v2/plans/plan-run/json-output", {
        headers: { Authorization: "Bearer " + userToken },
      })),
    ]);
    const runResource = (await runResponse.json()).data;
    const planResource = (await planResponse.json()).data;
    const applyResource = (await applyResponse.json()).data;
    const persistedPlanJson = await planJsonResponse.json();

    console.log(JSON.stringify({
      dispatched,
      queuedStatus: queuedRun?.status,
      restrictedStatus: restrictedRun?.status,
      queuedJobCount: queuedJobs.length,
      queuedJobStatus: queuedJobs[0]?.status,
      missingAuth: missingAuth.status,
      crossPoolAuth: crossPoolAuth.status,
      claimStatuses: claimStatuses.sort((a, b) => a - b),
      claimPhase: claimData.attributes.phase,
      claimRunId: claimData.relationships.run.data.id,
      claimVariables: claimData.attributes.run.variables,
      configurationStatus: configurationResponse.status,
      configurationBody: configurationResponse.status === 200 ? "served" : configurationBody,
      stateStatus: stateResponse.status,
      inputStateBody,
      logStatus: logResponse.status,
      wrongAgentCompletion: wrongAgentCompletion.status,
      invalidPlanJsonCompletion: invalidPlanJsonCompletion.status,
      planCompletion: planCompletion.status,
      afterPlanStatus: afterPlan?.status,
      afterPlanTimestamps: afterPlan?.statusTimestamps,
      jobsAfterPlan: jobsAfterPlan.map(job => [job.phase, job.status]),
      applyClaimStatus: applyClaim.status,
      applyPhase: applyData.attributes.phase,
      applyPlanResult: applyData.attributes["plan-result"],
      applyLogStatus: applyLog.status,
      invalidApplyPlanJsonCompletion: invalidApplyPlanJsonCompletion.status,
      encryptedCompletion: encryptedCompletion.status,
      jobAfterEncrypted: jobAfterEncrypted?.status,
      applyCompletion: applyCompletion.status,
      replayedCompletion: replayedCompletion.status,
      emptyPoll: emptyPoll.status,
      manualApply: manualApply.status,
      manualRunStatus: manualRun?.status,
      manualJobStatus: manualJob?.status,
      oversizedErrorCompletion: oversizedErrorCompletion.status,
      erroredCompletion: erroredCompletion.status,
      erroredRunStatus: erroredRun?.status,
      errorLogStatus: errorLogResponse.status,
      errorLogText,
      finalRunStatus: finalRun?.status,
      finalRunAgentId: finalRun?.agentId,
      finalRunPoolId: finalRun?.agentPoolId,
      finalRunPlanImports: finalRun?.planResourceImports,
      finalRunApplyImports: finalRun?.applyResourceImports,
      finalStateSerial: finalState?.serial,
      finalStatePayload: finalState?.statePayload === null || finalState?.statePayload === undefined
        ? finalState?.statePayload
        : decodeStatePayload(finalState.statePayload),
      finalLogs: finalLogs.map(log => [log.phase, log.outputText]),
      finalAgentStatuses: finalAgents.map(agent => [agent.id, agent.status]),
      runRelationshipAgent: runResource.relationships.agent.data.id,
      runRelationshipPool: runResource.relationships["agent-pool"].data.id,
      runHasChanges: runResource.attributes["has-changes"],
      runResourceImports: runResource.attributes["resource-imports"],
      planResourceImports: planResource.attributes["resource-imports"],
      applyResourceImports: applyResource.attributes["resource-imports"],
      planJsonStatus: planJsonResponse.status,
      persistedPlanJson,
    }));
    process.exit(0);
  `);

  expect(result).toMatchObject({
    dispatched: expect.arrayContaining(["run", "restricted-run"]),
    queuedStatus: "plan_queued",
    restrictedStatus: "unreachable",
    queuedJobCount: 1,
    queuedJobStatus: "queued",
    missingAuth: 401,
    crossPoolAuth: 401,
    claimStatuses: [200, 204],
    claimPhase: "plan",
    claimRunId: "run",
    claimVariables: [{ key: "region", value: "eu-west-2" }],
    configurationStatus: 200,
    configurationBody: "served",
    stateStatus: 200,
    inputStateBody: JSON.stringify({ version: 4, serial: 3 }),
    logStatus: 201,
    wrongAgentCompletion: 409,
    invalidPlanJsonCompletion: 422,
    planCompletion: 200,
    afterPlanStatus: "apply_queued",
    afterPlanTimestamps: {
      "planned-at": expect.any(String),
      "apply-queued-at": expect.any(String),
    },
    jobsAfterPlan: [
      ["plan", "completed"],
      ["apply", "queued"],
    ],
    applyClaimStatus: 200,
    applyPhase: "apply",
    applyPlanResult: { "plan-handle": "saved-plan" },
    applyLogStatus: 201,
    invalidApplyPlanJsonCompletion: 422,
    encryptedCompletion: 422,
    jobAfterEncrypted: "claimed",
    applyCompletion: 200,
    replayedCompletion: 409,
    emptyPoll: 204,
    manualApply: 202,
    manualRunStatus: "apply_queued",
    manualJobStatus: "queued",
    oversizedErrorCompletion: 422,
    erroredCompletion: 200,
    erroredRunStatus: "errored",
    errorLogStatus: 200,
    errorLogText: "[agent error] Provider authentication failed",
    finalRunStatus: "applied",
    finalRunPoolId: "pool",
    finalRunPlanImports: 2,
    finalRunApplyImports: 2,
    finalStateSerial: 4,
    finalStatePayload: JSON.stringify({ version: 4, serial: 4, lineage: "agent-lineage" }),
    finalLogs: [
      ["plan", "Plan: 2 to import, 0 to add, 0 to change, 0 to destroy."],
      ["apply", "Apply complete! Resources: 2 imported, 0 added, 0 changed, 0 destroyed."],
    ],
    finalAgentStatuses: [
      ["agent-a", "idle"],
      ["agent-b", "idle"],
    ],
    runRelationshipPool: "pool",
    runHasChanges: true,
    runResourceImports: 2,
    planResourceImports: 2,
    applyResourceImports: 2,
    planJsonStatus: 200,
    persistedPlanJson: {
      format_version: "1.2",
      resource_changes: [
        {
          address: "terraform_data.imported_one",
          mode: "managed",
          change: { actions: ["no-op"], importing: { id: "existing-one" } },
        },
        {
          address: "terraform_data.imported_two",
          mode: "managed",
          change: { actions: ["no-op"], importing: { id: "existing-two" } },
        },
      ],
    },
  });
  expect(["agent-a", "agent-b"]).toContain(result["finalRunAgentId"] as string);
  expect(result["runRelationshipAgent"]).toBe(result["finalRunAgentId"]);
}, 30_000);

test("requeues a claimed job when its agent heartbeat expires", async () => {
  const result = await runAgentProtocolScript(`
    const { eq } = await import("drizzle-orm");
    const { db } = await import("./src/db/index.ts");
    const {
      agentJobs,
      agentPools,
      agents,
      organizations,
      runs,
      workspaces,
    } = await import("./src/db/schema.ts");
    const { claimAgentJob } = await import("./src/lib/agent-jobs.ts");
    const { pollWorkerQueue } = await import("./src/worker.ts");

    process.env.AGENT_HEARTBEAT_TIMEOUT_MS = "1000";
    const now = Date.now();
    await db.insert(organizations).values({ id: "org", name: "org" });
    await db.insert(agentPools).values({
      id: "pool",
      orgId: "org",
      name: "pool",
      organizationScoped: true,
    });
    await db.insert(workspaces).values({
      id: "workspace",
      orgId: "org",
      name: "workspace",
      executionMode: "agent",
      agentPoolId: "pool",
    });
    await db.insert(agents).values([
      {
        id: "stale-agent",
        agentPoolId: "pool",
        name: "stale",
        status: "busy",
        lastPingAt: now - 2000,
      },
      {
        id: "replacement-agent",
        agentPoolId: "pool",
        name: "replacement",
        status: "idle",
        lastPingAt: now,
      },
    ]);
    await db.insert(runs).values({
      id: "run",
      workspaceId: "workspace",
      agentPoolId: "pool",
      agentId: "stale-agent",
      status: "planning",
      createdAt: now,
    });
    await db.insert(agentJobs).values({
      id: "job",
      runId: "run",
      agentPoolId: "pool",
      agentId: "stale-agent",
      phase: "plan",
      status: "claimed",
      claimedAt: now - 2000,
      createdAt: now - 2000,
    });

    await pollWorkerQueue();
    const [staleAgent, recoveredJob, recoveredRun, replacementAgent] = await Promise.all([
      db.query.agents.findFirst({ where: eq(agents.id, "stale-agent") }),
      db.query.agentJobs.findFirst({ where: eq(agentJobs.id, "job") }),
      db.query.runs.findFirst({ where: eq(runs.id, "run") }),
      db.query.agents.findFirst({ where: eq(agents.id, "replacement-agent") }),
    ]);
    const claimed = await claimAgentJob(replacementAgent);
    const [reclaimedJob, reclaimedRun] = await Promise.all([
      db.query.agentJobs.findFirst({ where: eq(agentJobs.id, "job") }),
      db.query.runs.findFirst({ where: eq(runs.id, "run") }),
    ]);

    console.log(JSON.stringify({
      staleStatus: staleAgent?.status,
      recoveredJob: [
        recoveredJob?.status,
        recoveredJob?.agentId,
        recoveredJob?.claimedAt,
      ],
      recoveredRun: [recoveredRun?.status, recoveredRun?.agentId],
      claimedJobId: claimed?.job.id,
      reclaimedJob: [reclaimedJob?.status, reclaimedJob?.agentId],
      reclaimedRun: [reclaimedRun?.status, reclaimedRun?.agentId],
    }));
    process.exit(0);
  `);

  expect(result).toEqual({
    staleStatus: "unknown",
    recoveredJob: ["queued", null, null],
    recoveredRun: ["plan_queued", null],
    claimedJobId: "job",
    reclaimedJob: ["claimed", "replacement-agent"],
    reclaimedRun: ["planning", "replacement-agent"],
  });
}, 30_000);

test("releases only the recovered run-owned workspace lock", async () => {
  const result = await runAgentProtocolScript(`
    const { and, eq } = await import("drizzle-orm");
    const { db } = await import("./src/db/index.ts");
    const { agentJobs, agentPools, agents, organizations, runs, workspaces } = await import("./src/db/schema.ts");
    const { claimAgentJob, recoverStaleAgentJobs } = await import("./src/lib/agent-jobs.ts");

    process.env.AGENT_HEARTBEAT_TIMEOUT_MS = "1000";
    const now = Date.now();
    await db.insert(organizations).values({ id: "org", name: "org" });
    await db.insert(agentPools).values({ id: "pool", orgId: "org", name: "pool", organizationScoped: true });
    await db.insert(workspaces).values([
      {
        id: "workspace",
        orgId: "org",
        name: "workspace",
        executionMode: "agent",
        agentPoolId: "pool",
        locked: true,
        lockedReason: "Run run is applying",
        lockOwnerType: "agent-run",
        lockOwnerId: "run",
      },
      {
        id: "manual-workspace",
        orgId: "org",
        name: "manual-workspace",
        executionMode: "agent",
        agentPoolId: "pool",
        locked: true,
        lockedReason: "Operator lock",
        lockOwnerType: "manual",
        lockOwnerId: "operator",
      },
    ]);
    await db.insert(agents).values([
      { id: "stale-agent", agentPoolId: "pool", name: "stale", status: "busy", lastPingAt: now - 2000 },
      { id: "replacement-agent", agentPoolId: "pool", name: "replacement", status: "idle", lastPingAt: now },
    ]);
    await db.insert(runs).values([
      { id: "run", workspaceId: "workspace", agentPoolId: "pool", agentId: "stale-agent", status: "applying", createdAt: now - 3000 },
      { id: "manual-run", workspaceId: "manual-workspace", agentPoolId: "pool", agentId: "stale-agent", status: "applying", createdAt: now - 2000 },
    ]);
    await db.insert(agentJobs).values([
      { id: "job", runId: "run", agentPoolId: "pool", agentId: "stale-agent", phase: "apply", status: "claimed", claimedAt: now - 3000, createdAt: now - 3000 },
      { id: "manual-job", runId: "manual-run", agentPoolId: "pool", agentId: "stale-agent", phase: "apply", status: "claimed", claimedAt: now - 2000, createdAt: now - 2000 },
    ]);

    const recovered = await recoverStaleAgentJobs(now);
    const [recoveredJob, recoveredRun, recoveredWorkspace, manualWorkspace] = await Promise.all([
      db.query.agentJobs.findFirst({ where: eq(agentJobs.id, "job") }),
      db.query.runs.findFirst({ where: eq(runs.id, "run") }),
      db.query.workspaces.findFirst({ where: eq(workspaces.id, "workspace") }),
      db.query.workspaces.findFirst({ where: eq(workspaces.id, "manual-workspace") }),
    ]);
    const replacement = await db.query.agents.findFirst({ where: eq(agents.id, "replacement-agent") });
    const reclaimed = await claimAgentJob(replacement);
    const [reclaimedJob, reclaimedRun, reclaimedWorkspace] = await Promise.all([
      db.query.agentJobs.findFirst({ where: eq(agentJobs.id, "job") }),
      db.query.runs.findFirst({ where: eq(runs.id, "run") }),
      db.query.workspaces.findFirst({ where: eq(workspaces.id, "workspace") }),
    ]);
    console.log(JSON.stringify({
      recovered: recovered.sort(),
      recoveredJob: [recoveredJob?.status, recoveredJob?.agentId],
      recoveredRun: [recoveredRun?.status, recoveredRun?.agentId],
      recoveredWorkspace: [recoveredWorkspace?.locked, recoveredWorkspace?.lockOwnerType, recoveredWorkspace?.lockOwnerId],
      manualWorkspace: [manualWorkspace?.locked, manualWorkspace?.lockOwnerType, manualWorkspace?.lockOwnerId],
      reclaimedJobId: reclaimed?.job.id,
      reclaimedJob: [reclaimedJob?.status, reclaimedJob?.agentId],
      reclaimedRun: [reclaimedRun?.status, reclaimedRun?.agentId],
      reclaimedWorkspace: [reclaimedWorkspace?.locked, reclaimedWorkspace?.lockOwnerType, reclaimedWorkspace?.lockOwnerId],
    }));
    process.exit(0);
  `);

  expect(result).toEqual({
    recovered: ["job", "manual-job"],
    recoveredJob: ["queued", null],
    recoveredRun: ["apply_queued", null],
    recoveredWorkspace: [false, null, null],
    manualWorkspace: [true, "manual", "operator"],
    reclaimedJobId: "job",
    reclaimedJob: ["claimed", "replacement-agent"],
    reclaimedRun: ["applying", "replacement-agent"],
    reclaimedWorkspace: [true, "agent-run", "run"],
  });
}, 30_000);

test("evaluates agent-enabled Sentinel policies in the claimed plan job", async () => {
  const result = await runAgentProtocolScript(`
    const { createHash } = await import("node:crypto");
    const { asc, eq } = await import("drizzle-orm");
    const { app } = await import("./src/app.ts");
    const { db } = await import("./src/db/index.ts");
    const {
      agentJobs,
      agentPoolTokens,
      agentPools,
      agents,
      organizations,
      policies,
      policyChecks,
      policySetParameters,
      policySets,
      policySetWorkspaces,
      policySetTagSelectors,
      policySetProjectExclusions,
      projects,
      workspaceTags,
      runs,
      workspaces,
    } = await import("./src/db/schema.ts");

    const token = "agent-policy-token";
    await db.insert(organizations).values({ id: "org", name: "org" });
    await db.insert(agentPools).values({
      id: "pool",
      orgId: "org",
      name: "pool",
      organizationScoped: true,
    });
    await db.insert(agentPoolTokens).values({
      id: "token",
      agentPoolId: "pool",
      token: createHash("sha256").update(token).digest("hex"),
    });
    await db.insert(agents).values({
      id: "agent",
      agentPoolId: "pool",
      name: "agent",
      status: "idle",
    });
    await db.insert(projects).values({ id: "project", orgId: "org", name: "project" });
    await db.insert(workspaces).values({
      projectId: "project",
      id: "workspace",
      orgId: "org",
      name: "workspace",
      executionMode: "agent",
      agentPoolId: "pool",
    });
    await db.insert(policySets).values([
      {
        id: "agent-set",
        orgId: "org",
        name: "agent policies",
        kind: "sentinel",
        agentEnabled: true,
        policyToolVersion: "0.40.0",
        overridable: true,
      },
      {
        id: "platform-set",
        orgId: "org",
        name: "platform policies",
        kind: "sentinel",
        agentEnabled: false,
      },
    ]);
    await db.insert(policySets).values({ id: "excluded-set", orgId: "org", name: "excluded global policies", global: true, kind: "sentinel", agentEnabled: true });
    await db.insert(policySetProjectExclusions).values([{ id: "excluded-project", policySetId: "excluded-set", projectId: "project" }, { id: "platform-exclusion", policySetId: "platform-set", projectId: "project" }]);
    await db.insert(policies).values({ id: "excluded-policy", policySetId: "excluded-set", name: "must not run", enforcementLevel: "hard-mandatory", source: "main = rule { false }" });
    await db.insert(policySetWorkspaces).values([
      {
        id: "platform-link",
        policySetId: "platform-set",
        workspaceId: "workspace",
      },
    ]);
    await db.insert(workspaceTags).values({ id: "scope-tag", workspaceId: "workspace", key: "env", value: "prod" });
    await db.insert(policySetTagSelectors).values({ id: "scope-selector", policySetId: "agent-set", key: "env", value: "prod", isExclude: false });
    await db.insert(policies).values([
      {
        id: "hard-policy",
        policySetId: "agent-set",
        name: "hard policy",
        enforcementLevel: "hard-mandatory",
        source: "main = rule { false }",
        createdAt: 1,
      },
      {
        id: "soft-policy",
        policySetId: "agent-set",
        name: "soft policy",
        enforcementLevel: "soft-mandatory",
        source: "main = rule { true }",
        createdAt: 2,
      },
      {
        id: "platform-policy",
        policySetId: "platform-set",
        name: "platform policy",
        enforcementLevel: "hard-mandatory",
        source: "main = rule { false }",
        createdAt: 3,
      },
    ]);
    await db.insert(policySetParameters).values({
      id: "parameter",
      policySetId: "agent-set",
      key: "environment",
      value: "production",
      sensitive: true,
      hcl: false,
    });
    await db.insert(runs).values({
      id: "run",
      workspaceId: "workspace",
      agentPoolId: "pool",
      status: "plan_queued",
      autoApply: true,
      createdAt: 1,
    });
    await db.insert(agentJobs).values({
      id: "job",
      runId: "run",
      agentPoolId: "pool",
      phase: "plan",
      status: "queued",
      createdAt: 1,
    });

    const request = (path, body, fencingToken) => app.handle(new Request(
      "http://terrence.test/api/v2/agents/agent" + path,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer " + token,
          ...(fencingToken === undefined ? {} : { "tfc-agent-fencing-token": String(fencingToken) }),
          ...(body === undefined ? {} : { "Content-Type": "application/vnd.api+json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
    ));
    const claimResponse = await request("/jobs/poll");
    const claim = (await claimResponse.json()).data;
    const fencingToken = claim.attributes["fencing-token"];
    const policyEvaluation = claim.attributes["policy-evaluation"];
    const claimedRun = await db.query.runs.findFirst({ where: eq(runs.id, "run") });

    const completionResponse = await request("/jobs/job/complete", {
      data: {
        type: "agent-jobs",
        attributes: {
          status: "completed",
          "resource-additions": 1,
          "resource-changes": 0,
          "resource-destructions": 0,
          result: {
            "plan-handle": "saved-plan",
            "policy-checks": [{
              "policy-id": "hard-policy",
              status: "failed",
              result: { passed: false, reason: "denied by agent" },
            }, {
              "policy-id": "soft-policy",
              status: "passed",
              result: { passed: true },
            }],
          },
        },
      },
    }, fencingToken);
    const [completedRun, completedJobs, checks, completedAgent] = await Promise.all([
      db.query.runs.findFirst({ where: eq(runs.id, "run") }),
      db.query.agentJobs.findMany({
        where: eq(agentJobs.runId, "run"),
        orderBy: [asc(agentJobs.createdAt)],
      }),
      db.query.policyChecks.findMany({
        where: eq(policyChecks.runId, "run"),
        orderBy: [asc(policyChecks.policyId)],
      }),
      db.query.agents.findFirst({ where: eq(agents.id, "agent") }),
    ]);

    console.log(JSON.stringify({
      claimStatus: claimResponse.status,
      claimedRun: [claimedRun?.status, claimedRun?.agentId],
      policySetIds: policyEvaluation["policy-sets"].map(policySet => policySet.id),
      policyToolVersion: policyEvaluation["policy-sets"][0]["policy-tool-version"],
      policyIds: policyEvaluation["policy-sets"][0].policies.map(policy => policy.id),
      policyLevels: policyEvaluation["policy-sets"][0].policies.map(
        policy => policy["enforcement-level"],
      ),
      parameters: policyEvaluation["policy-sets"][0].parameters,
      containsCostData: JSON.stringify(policyEvaluation).includes("cost-estimate"),
      completionStatus: completionResponse.status,
      completedRunStatus: completedRun?.status,
      statusKeys: Object.keys(completedRun?.statusTimestamps ?? {}),
      completedJobs: completedJobs.map(job => [job.phase, job.status]),
      checks: checks.filter(check => !check.result?.["policy-evaluation-checkpoint"]).map(check => { const { policyEvaluationId, ...result } = check.result ?? {}; return [check.policyId, check.status, result]; }),
      checkpointStatus: checks.find(check => check.result?.["policy-evaluation-checkpoint"])?.status,
      outcomesBound: checks.filter(check => check.policyId !== null).every(check => check.result?.policyEvaluationId === checks.find(row => row.result?.["policy-evaluation-checkpoint"])?.id),
      completedAgentStatus: completedAgent?.status,
    }));
    process.exit(0);
  `);

  expect(result).toEqual({
    claimStatus: 200,
    claimedRun: ["planning", "agent"],
    policySetIds: ["agent-set"],
    policyToolVersion: "0.40.0",
    policyIds: ["hard-policy", "soft-policy"],
    policyLevels: ["hard-mandatory", "soft-mandatory"],
    parameters: [
      {
        key: "environment",
        value: "production",
        sensitive: true,
        hcl: false,
      },
    ],
    containsCostData: false,
    completionStatus: 200,
    completedRunStatus: "policy_soft_failed",
    statusKeys: ["planning-at", "planned-at", "policy-checking-at", "policy-override-at", "policy-soft-failed-at"],
    completedJobs: [["plan", "completed"]],
    checks: [
      ["hard-policy", "soft_failed", { passed: false, reason: "denied by agent" }],
      ["soft-policy", "passed", { passed: true }],
    ],
    completedAgentStatus: "idle",
    checkpointStatus: "passed",
    outcomesBound: true,
  });
}, 30_000);

test("routes agent jobs by declared iac-binaries capability", async () => {
  const result = await runAgentProtocolScript(`
    const { createHash } = await import("node:crypto");
    const { asc, eq } = await import("drizzle-orm");
    const { app } = await import("./src/app.ts");
    const { db } = await import("./src/db/index.ts");
    const {
      agentJobs,
      agentPoolTokens,
      agentPools,
      agents,
      organizations,
      runs,
      workspaces,
    } = await import("./src/db/schema.ts");
    const { pollWorkerQueue } = await import("./src/worker.ts");

    const poolToken = "agent-capability-token";
    await db.insert(organizations).values({ id: "org", name: "org" });
    await db.insert(agentPools).values({
      id: "pool",
      orgId: "org",
      name: "pool",
      organizationScoped: true,
    });
    await db.insert(agentPoolTokens).values({
      id: "pool-token",
      agentPoolId: "pool",
      token: createHash("sha256").update(poolToken).digest("hex"),
    });
    await db.insert(agents).values([
      {
        id: "tf-agent",
        agentPoolId: "pool",
        name: "tf-agent",
        status: "idle",
        iacBinaries: ["terraform"],
      },
      {
        id: "tf-agent-2",
        agentPoolId: "pool",
        name: "tf-agent-2",
        status: "idle",
        iacBinaries: ["terraform"],
      },
      {
        id: "tofu-agent",
        agentPoolId: "pool",
        name: "tofu-agent",
        status: "idle",
        iacBinaries: ["tofu"],
      },
    ]);
    await db.insert(workspaces).values([
      {
        id: "tf-workspace",
        orgId: "org",
        name: "tf-workspace",
        executionMode: "agent",
        agentPoolId: "pool",
        iacBinary: "terraform",
      },
      {
        id: "tofu-workspace",
        orgId: "org",
        name: "tofu-workspace",
        executionMode: "agent",
        agentPoolId: "pool",
        iacBinary: "tofu",
      },
    ]);
    await db.insert(runs).values([
      {
        id: "tf-run",
        workspaceId: "tf-workspace",
        agentPoolId: "pool",
        status: "pending",
        createdAt: 1,
      },
      {
        id: "tofu-run",
        workspaceId: "tofu-workspace",
        agentPoolId: "pool",
        status: "pending",
        createdAt: 2,
      },
    ]);

    await pollWorkerQueue();
    const jobs = await db.query.agentJobs.findMany({ orderBy: [asc(agentJobs.createdAt)] });

    const poll = (agentId) => app.handle(new Request(
      "http://terrence.test/api/v2/agents/" + agentId + "/jobs/poll",
      {
        method: "POST",
        headers: { Authorization: "Bearer " + poolToken },
      },
    ));

    // The terraform-only agent can only see the terraform job.
    const tfClaim = await poll("tf-agent");
    const tfClaimData = tfClaim.status === 200 ? (await tfClaim.json()).data : null;
    // An agent re-polling while holding a claimed job resumes its in-flight
    // job (protocol contract), so the tofu job's invisibility is proven with
    // a second terraform-only agent: it must get 204.
    const tfResumePoll = await poll("tf-agent");
    const tfResumeData = tfResumePoll.status === 200 ? (await tfResumePoll.json()).data : null;
    const tfAgent2Poll = await poll("tf-agent-2");

    // The tofu-capable agent claims the tofu job.
    const tofuClaim = await poll("tofu-agent");
    const tofuClaimData = (await tofuClaim.json()).data;

    const [tfRun, tofuRun, claimedTfJob, claimedTofuJob] = await Promise.all([
      db.query.runs.findFirst({ where: eq(runs.id, "tf-run") }),
      db.query.runs.findFirst({ where: eq(runs.id, "tofu-run") }),
      db.query.agentJobs.findFirst({ where: eq(agentJobs.id, tfClaimData?.id ?? "") }),
      db.query.agentJobs.findFirst({ where: eq(agentJobs.id, tofuClaimData?.id ?? "") }),
    ]);

    console.log(JSON.stringify({
      queuedJobBinaries: jobs.map((job) => [job.runId, job.iacBinary]).sort((a, b) => a[0].localeCompare(b[0])),
      tfClaimStatus: tfClaim.status,
      tfClaimRunId: tfClaimData?.relationships?.run?.data?.id ?? null,
      tfResumePoll: tfResumePoll.status,
      tfResumeRunId: tfResumeData?.relationships?.run?.data?.id ?? null,
      tfAgent2Poll: tfAgent2Poll.status,
      tofuClaimStatus: tofuClaim.status,
      tofuClaimRunId: tofuClaimData?.relationships?.run?.data?.id ?? null,
      claimedTfBy: claimedTfJob?.agentId,
      claimedTofuBy: claimedTofuJob?.agentId,
      tfRunStatus: tfRun?.status,
      tofuRunStatus: tofuRun?.status,
    }));
    process.exit(0);
  `);

  expect(result).toEqual({
    queuedJobBinaries: [
      ["tf-run", "terraform"],
      ["tofu-run", "tofu"],
    ],
    tfClaimStatus: 200,
    tfClaimRunId: "tf-run",
    tfResumePoll: 200,
    tfResumeRunId: "tf-run",
    tfAgent2Poll: 204,
    tofuClaimStatus: 200,
    tofuClaimRunId: "tofu-run",
    claimedTfBy: "tf-agent",
    claimedTofuBy: "tofu-agent",
    tfRunStatus: "planning",
    tofuRunStatus: "planning",
  });
}, 30_000);

// Regression: ca87fa8 7664c57
test("stale agent recovery drains the oldest leases in bounded batches and fences each exactly once", async () => {
  const result = await runAgentProtocolScript(`
    const { db } = await import("./src/db/index.ts");
    const { eq } = await import("drizzle-orm");
    const { organizations, agentPools, agents, workspaces, runs, agentJobs } = await import("./src/db/schema.ts");
    const { recoverStaleAgentJobs, findClaimedAgentJob } = await import("./src/lib/agent-jobs.ts");
    const now = Date.now();
    await db.insert(organizations).values({ id: "org", name: "org" });
    await db.insert(agentPools).values({ id: "pool", orgId: "org", name: "pool", organizationScoped: true });
    await db.insert(agents).values({ id: "agent", agentPoolId: "pool", name: "agent", status: "exited", lastPingAt: now - (2 * 60_000) });
    const ids = Array.from({length: 103}, (_, i) => "lease-" + i);
    await db.insert(workspaces).values(ids.map(id => ({
      id, orgId:"org", name:id, executionMode:"agent", agentPoolId:"pool", locked:true, lockOwnerType:"agent-run", lockOwnerId:id,
    })));
    await db.insert(runs).values(ids.map((id,i) => ({
      id, workspaceId:id, agentPoolId:"pool", status:i%2===0?"planning":"applying", createdAt:now,
    })));
    await db.insert(agentJobs).values(ids.map((id,i) => ({
      id,runId:id,agentPoolId:"pool",agentId:"agent",phase:i%2===0?"plan":"apply",status:"claimed",claimedAt:i+1,fencingToken:i+7,
    })).reverse());
    const batches = [await recoverStaleAgentJobs(now),await recoverStaleAgentJobs(now),await recoverStaleAgentJobs(now)];
    const staleLookup = await findClaimedAgentJob("agent",ids[0],7);
    const jobs = await db.query.agentJobs.findMany();
    const states = await db.query.runs.findMany();
    const unlocked = (await db.query.workspaces.findMany({where:eq(workspaces.locked,false)})).map(ws=>ws.id);
    console.log(JSON.stringify({batches,staleLookup:staleLookup===undefined,unlocked,
      jobs:Object.fromEntries(jobs.map(job=>[job.id,[job.status,job.fencingToken]])),
      states:Object.fromEntries(states.map(run=>[run.id,run.status])),
    }));
  `);
  const ids = Array.from({ length: 103 }, (_, i) => `lease-${i}`);
  expect(result["batches"]).toEqual([ids.slice(0, 100), ids.slice(100), []]);
  expect(result["staleLookup"]).toBeTrue();
  expect(new Set(result["unlocked"] as string[])).toEqual(new Set(ids.filter((_, i) => i % 2 === 1)));
  expect(result["jobs"]).toEqual(Object.fromEntries(ids.map((id, i) => [id, ["queued", i + 8]])));
  expect(result["states"]).toEqual(
    Object.fromEntries(ids.map((id, i) => [id, i % 2 === 0 ? "plan_queued" : "apply_queued"])),
  );
}, 30_000);

test("cancel holds the workspace lock while a claimed agent job is outstanding (issue #617)", async () => {
  const result = await runAgentProtocolScript(`
    const { eq } = await import("drizzle-orm");
    const { db } = await import("./src/db/index.ts");
    const { agentJobs, agentPools, agents, organizations, runs, workspaces } = await import("./src/db/schema.ts");
    const { cancelAgentJobsForRun, completeAgentJob } = await import("./src/lib/agent-jobs.ts");

    const now = Date.now();
    await db.insert(organizations).values({ id: "org", name: "org" });
    await db.insert(agentPools).values({ id: "pool", orgId: "org", name: "pool", organizationScoped: true });
    await db.insert(agents).values({ id: "agent", agentPoolId: "pool", name: "agent", status: "busy", lastPingAt: now });
    await db.insert(workspaces).values({
      id: "workspace", orgId: "org", name: "workspace", executionMode: "agent", agentPoolId: "pool",
      locked: true, lockedReason: "Run run is applying", lockOwnerType: "agent-run", lockOwnerId: "run",
    });
    await db.insert(runs).values({ id: "run", workspaceId: "workspace", agentPoolId: "pool", agentId: "agent", status: "applying", createdAt: now });
    await db.insert(agentJobs).values({
      id: "job", runId: "run", agentPoolId: "pool", agentId: "agent",
      phase: "apply", status: "claimed", fencingToken: 0, createdAt: now,
    });

    await db.update(runs).set({ status: "canceled" }).where(eq(runs.id, "run"));
    await cancelAgentJobsForRun("run");
    const jobAfterCancel = await db.query.agentJobs.findFirst({ where: eq(agentJobs.id, "job") });
    const wsAfterCancel = await db.query.workspaces.findFirst({ where: eq(workspaces.id, "workspace") });

    // The agent's terminal report for the canceled job acknowledges the stop.
    const ack = await completeAgentJob("agent", "job", 0, {
      status: "errored", errorMessage: "canceled", resourceAdditions: null, resourceChanges: null,
      resourceDestructions: null, resourceImports: null, planJson: null, statePayload: null,
      jsonState: null, jsonStateOutputs: null, result: {},
    });
    const wsAfterAck = await db.query.workspaces.findFirst({ where: eq(workspaces.id, "workspace") });
    const agentAfterAck = await db.query.agents.findFirst({ where: eq(agents.id, "agent") });
    const runAfterAck = await db.query.runs.findFirst({ where: eq(runs.id, "run") });
    console.log(JSON.stringify({
      jobStatus: jobAfterCancel?.status,
      heldLocked: wsAfterCancel?.locked,
      heldOwner: wsAfterCancel?.lockOwnerId,
      acked: ack !== undefined,
      ackRunStatus: ack?.runStatus,
      unlocked: wsAfterAck?.locked,
      agentIdle: agentAfterAck?.status,
      runStatus: runAfterAck?.status,
    }));
    process.exit(0);
  `);
  expect(result).toEqual({
    jobStatus: "canceled",
    heldLocked: true,
    heldOwner: "run",
    acked: true,
    ackRunStatus: "canceled",
    unlocked: false,
    agentIdle: "idle",
    runStatus: "canceled",
  });
}, 30_000);

test("cancel releases the workspace lock when only queued agent jobs existed (issue #617)", async () => {
  const result = await runAgentProtocolScript(`
    const { eq } = await import("drizzle-orm");
    const { db } = await import("./src/db/index.ts");
    const { agentJobs, agentPools, agents, organizations, runs, workspaces } = await import("./src/db/schema.ts");
    const { cancelAgentJobsForRun } = await import("./src/lib/agent-jobs.ts");

    const now = Date.now();
    await db.insert(organizations).values({ id: "org", name: "org" });
    await db.insert(agentPools).values({ id: "pool", orgId: "org", name: "pool", organizationScoped: true });
    await db.insert(agents).values({ id: "agent", agentPoolId: "pool", name: "agent", status: "idle", lastPingAt: now });
    await db.insert(workspaces).values({
      id: "workspace", orgId: "org", name: "workspace", executionMode: "agent", agentPoolId: "pool",
      locked: true, lockedReason: "Run run is applying", lockOwnerType: "agent-run", lockOwnerId: "run",
    });
    await db.insert(runs).values({ id: "run", workspaceId: "workspace", agentPoolId: "pool", status: "apply_queued", createdAt: now });
    await db.insert(agentJobs).values({
      id: "job", runId: "run", agentPoolId: "pool", phase: "apply", status: "queued", createdAt: now,
    });

    await db.update(runs).set({ status: "canceled" }).where(eq(runs.id, "run"));
    await cancelAgentJobsForRun("run");
    const job = await db.query.agentJobs.findFirst({ where: eq(agentJobs.id, "job") });
    const ws = await db.query.workspaces.findFirst({ where: eq(workspaces.id, "workspace") });
    console.log(JSON.stringify({ jobStatus: job?.status, locked: ws?.locked, owner: ws?.lockOwnerId }));
    process.exit(0);
  `);
  expect(result).toEqual({ jobStatus: "canceled", locked: false, owner: null });
}, 30_000);

// Regression: c5af8a6
test("stale sweep releases a cancel-held lock only after the heartbeat lease expires (issue #617)", async () => {
  const result = await runAgentProtocolScript(`
    process.env.AGENT_HEARTBEAT_TIMEOUT_MS = "1000";
    const { eq } = await import("drizzle-orm");
    const { db } = await import("./src/db/index.ts");
    const { agentJobs, agentPools, agents, organizations, runs, workspaces } = await import("./src/db/schema.ts");
    const { recoverStaleAgentJobs } = await import("./src/lib/agent-jobs.ts");

    const now = Date.now();
    await db.insert(organizations).values({ id: "org", name: "org" });
    await db.insert(agentPools).values({ id: "pool", orgId: "org", name: "pool", organizationScoped: true });
    await db.insert(agents).values([
      { id: "dead-agent", agentPoolId: "pool", name: "dead", status: "busy", lastPingAt: now - 5000 },
      { id: "live-agent", agentPoolId: "pool", name: "live", status: "busy", lastPingAt: now },
    ]);
    await db.insert(workspaces).values([
      {
        id: "dead-workspace", orgId: "org", name: "dead-workspace", executionMode: "agent", agentPoolId: "pool",
        locked: true, lockedReason: "Run dead-run is applying", lockOwnerType: "agent-run", lockOwnerId: "dead-run",
      },
      {
        id: "live-workspace", orgId: "org", name: "live-workspace", executionMode: "agent", agentPoolId: "pool",
        locked: true, lockedReason: "Run live-run is applying", lockOwnerType: "agent-run", lockOwnerId: "live-run",
      },
    ]);
    await db.insert(runs).values([
      { id: "dead-run", workspaceId: "dead-workspace", agentPoolId: "pool", agentId: "dead-agent", status: "canceled", createdAt: now - 4000 },
      { id: "live-run", workspaceId: "live-workspace", agentPoolId: "pool", agentId: "live-agent", status: "canceled", createdAt: now - 4000 },
    ]);
    await db.insert(agentJobs).values([
      { id: "dead-job", runId: "dead-run", agentPoolId: "pool", agentId: "dead-agent", phase: "apply", status: "canceled", createdAt: now - 4000 },
      { id: "live-job", runId: "live-run", agentPoolId: "pool", agentId: "live-agent", phase: "apply", status: "canceled", createdAt: now - 4000 },
    ]);

    await recoverStaleAgentJobs(now);
    const deadWs = await db.query.workspaces.findFirst({ where: eq(workspaces.id, "dead-workspace") });
    const liveWs = await db.query.workspaces.findFirst({ where: eq(workspaces.id, "live-workspace") });
    const timeline = [];
    for (const age of [1, 999, 1001, 5000]) {
      await recoverStaleAgentJobs(now + age);
      timeline.push((await db.query.workspaces.findFirst({where:eq(workspaces.id,"live-workspace")})).locked);
    }
    console.log(JSON.stringify({ deadLocked: deadWs?.locked, liveLocked: liveWs?.locked, timeline }));
    process.exit(0);
  `);
  expect(result).toEqual({ deadLocked: false, liveLocked: true, timeline: [true, true, false, false] });
}, 30_000);

test.each([
  ["initial claim", "tfpolicy"],
  ["redelivery", "tfpolicy"],
  ["state download", "tfpolicy"],
  ["redelivery", "canceled"],
  ["state download", "canceled"],
])("agent %s rejects %s before handing off execution data", async (stage, refusal) => {
  const result = await runAgentProtocolScript(`
    const stage = ${JSON.stringify(stage)};
    const refusal = ${JSON.stringify(refusal)};
    const { eq } = await import("drizzle-orm");
    const { app } = await import("./src/app.ts");
    const { db } = await import("./src/db/index.ts");
    const { organizations, workspaces, runs, stateVersions, agentPools, agentPoolTokens, agents, agentJobs, policySets, policySetWorkspaces } = await import("./src/db/schema.ts");
    const { hashAuthenticationToken } = await import("./src/lib/token-service.ts");
    await db.insert(organizations).values({ id: "org", name: "org" });
    await db.insert(agentPools).values({ id: "pool", orgId: "org", name: "pool", organizationScoped: true });
    await db.insert(agentPoolTokens).values({ id: "token", agentPoolId: "pool", token: hashAuthenticationToken("agent-fixture-token") });
    await db.insert(agents).values({ id: "agent", agentPoolId: "pool", name: "agent", status: "idle" });
    await db.insert(workspaces).values({ id: "ws", orgId: "org", name: "ws", executionMode: "agent", agentPoolId: "pool" });
    await db.insert(stateVersions).values({ id: "state", workspaceId: "ws", serial: 1, status: "finalized", statePayload: JSON.stringify({ secret: "must-not-be-delivered" }) });
    await db.insert(policySets).values({ id: "tfpolicy-set", orgId: "org", name: "tfpolicy", kind: "tfpolicy" });
    const attachPolicy = () => db.insert(policySetWorkspaces).values({ id: "link", policySetId: "tfpolicy-set", workspaceId: "ws" });
    if (stage === "initial claim") await attachPolicy();
    await db.insert(runs).values({ id: "run", workspaceId: "ws", agentPoolId: "pool", autoApply: true, status: "plan_queued", createdAt: 1 });
    await db.insert(agentJobs).values({ id: "job", runId: "run", agentPoolId: "pool", phase: "plan", status: "queued" });
    const headers = { Authorization: "Bearer agent-fixture-token" };
    const poll = () => app.handle(new Request("http://terrence.test/api/v2/agents/agent/jobs/poll", { method: "POST", headers }));
    const claim = await poll();
    let response = claim;
    if (stage !== "initial claim") {
      const claimed = (await claim.json()).data;
      if (refusal === "tfpolicy") await attachPolicy();
      else await db.update(runs).set({ status: "canceled" }).where(eq(runs.id, "run"));
      response = stage === "redelivery"
        ? await poll()
        : await app.handle(new Request("http://terrence.test/api/v2/agents/agent/jobs/job/state", {
          headers: { ...headers, "tfc-agent-fencing-token": String(claimed.attributes["fencing-token"]) },
        }));
    }
    const run = await db.query.runs.findFirst({ where: eq(runs.id, "run") });
    const agent = await db.query.agents.findFirst({ where: eq(agents.id, "agent") });
    const job = await db.query.agentJobs.findFirst({ where: eq(agentJobs.id, "job") });
    console.log(JSON.stringify({ claim: claim.status, response: response.status, body: await response.text(), status: run.status, agentStatus: agent.status, jobStatus: job.status, error: job.errorMessage }));
  `);
  expect(result["claim"]).toBe(stage === "initial claim" ? 204 : 200);
  expect(result["response"]).toBe(stage === "state download" ? 404 : 204);
  expect(result["status"]).toBe(refusal === "canceled" ? "canceled" : "errored");
  expect(result["agentStatus"]).toBe("idle");
  expect(result["jobStatus"]).toBe("errored");
  expect(result["error"]).toContain(
    refusal === "canceled" ? "not associated with an active run" : "tfpolicy runtime is not supported",
  );
  expect(result["body"]).not.toContain("must-not-be-delivered");
});

test("agent completion blocks unsupported tfpolicy sets with no individual policies", async () => {
  const result = await runAgentProtocolScript(`
    const { eq } = await import("drizzle-orm");
    const { app } = await import("./src/app.ts");
    const { db } = await import("./src/db/index.ts");
    const { organizations, workspaces, runs, agentPools, agentPoolTokens, agents, agentJobs, policySets, policySetWorkspaces, policyChecks } = await import("./src/db/schema.ts");
    const { hashAuthenticationToken } = await import("./src/lib/token-service.ts");
    await db.insert(organizations).values({ id: "org", name: "org" });
    await db.insert(agentPools).values({ id: "pool", orgId: "org", name: "pool", organizationScoped: true });
    await db.insert(agentPoolTokens).values({ id: "token", agentPoolId: "pool", token: hashAuthenticationToken("agent-fixture-token") });
    await db.insert(agents).values({ id: "agent", agentPoolId: "pool", name: "agent", status: "idle" });
    await db.insert(workspaces).values({ id: "ws", orgId: "org", name: "ws", executionMode: "agent", agentPoolId: "pool" });
    await db.insert(policySets).values({ id: "tfpolicy-set", orgId: "org", name: "tfpolicy", kind: "tfpolicy" });
    await db.insert(runs).values({ id: "run", workspaceId: "ws", agentPoolId: "pool", autoApply: true, status: "plan_queued", createdAt: 1 });
    await db.insert(agentJobs).values({ id: "job", runId: "run", agentPoolId: "pool", phase: "plan", status: "queued" });
    const request = (path, body, fencingToken) => app.handle(new Request("http://terrence.test/api/v2/agents/agent" + path, {
      method: "POST", headers: { Authorization: "Bearer agent-fixture-token", "Content-Type": "application/vnd.api+json", ...(fencingToken === undefined ? {} : { "tfc-agent-fencing-token": String(fencingToken) }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
    const claim = await request("/jobs/poll");
    const claimed = (await claim.json()).data;
    // Policy scope changed after admission; completion must still fail closed.
    await db.insert(policySetWorkspaces).values({ id: "link", policySetId: "tfpolicy-set", workspaceId: "ws" });
    const completion = await request("/jobs/job/complete", { data: { type: "agent-jobs", attributes: {
      status: "completed", "resource-additions": 1, result: { "plan-handle": "saved-plan" },
    } } }, claimed.attributes["fencing-token"]);
    const run = await db.query.runs.findFirst({ where: eq(runs.id, "run") });
    const checks = await db.query.policyChecks.findMany({ where: eq(policyChecks.runId, "run") });
    const jobs = await db.query.agentJobs.findMany({ where: eq(agentJobs.runId, "run") });
    console.log(JSON.stringify({ claim: claim.status, completion: completion.status, status: run.status, checks: checks.filter(check => !check.result?.["policy-evaluation-checkpoint"]), phases: jobs.map(job => job.phase) }));
  `);
  expect(result["claim"]).toBe(200);
  expect(result["completion"]).toBe(200);
  expect(result["status"]).toBe("errored");
  expect(result["phases"]).toEqual(["plan"]);
  expect(result["checks"]).toEqual([]);
});

test("agent policy results fail closed while preserving advisory and authorized override semantics", async () => {
  const cases = [
    ...(
      [
        ["pass", "apply_queued"],
        ["allow-override", "policy_soft_failed"],
        ["hard-denial", "errored"],
        ["missing", "errored"],
        ["duplicate", "errored"],
        ["unexpected", "errored"],
        ["ambiguous", "errored"],
        ["detached", "errored"],
        ["inconsistent", "errored"],
      ] as const
    ).map(([shared, expected]) => ({
      name: `shared-${shared}`,
      shared,
      level: "hard-mandatory",
      expected,
    })),
    { name: "passed", level: "advisory", status: "passed", result: { passed: true }, expected: "apply_queued" },
    {
      name: "advisory-denial",
      level: "advisory",
      status: "failed",
      result: { passed: false },
      expected: "apply_queued",
    },
    {
      name: "soft-denial",
      level: "soft-mandatory",
      status: "failed",
      result: { passed: false },
      expected: "policy_soft_failed",
    },
    { name: "hard-denial", level: "hard-mandatory", status: "failed", result: { passed: false }, expected: "errored" },
    {
      name: "explicit-hard-override",
      level: "hard-mandatory",
      overridable: true,
      status: "failed",
      result: { passed: false },
      expected: "policy_soft_failed",
    },
    {
      name: "engine-error",
      level: "advisory",
      status: "errored",
      result: { error: "runtime failed" },
      expected: "errored",
    },
    {
      name: "contradictory-pass",
      level: "advisory",
      status: "passed",
      result: { passed: true, error: "runtime failed" },
      expected: "errored",
    },
    { name: "missing-denial", level: "advisory", status: "failed", result: {}, expected: "errored" },
    {
      name: "contradictory-decision",
      level: "advisory",
      status: "passed",
      result: { passed: false },
      expected: "errored",
    },
    {
      name: "duplicate-result",
      level: "advisory",
      duplicate: true,
      status: "passed",
      result: { passed: true },
      expected: "errored",
    },
    {
      name: "omitted-result",
      level: "advisory",
      omit: true,
      status: "passed",
      result: { passed: true },
      expected: "errored",
    },
    {
      name: "changed-in-flight",
      level: "advisory",
      changed: true,
      status: "passed",
      result: { passed: true },
      expected: "errored",
    },
    {
      name: "opa-on-agent",
      kind: "opa",
      level: "advisory",
      status: "passed",
      result: { passed: true },
      expected: "errored",
    },
    {
      name: "platform-sentinel-on-agent",
      agentEnabled: false,
      level: "advisory",
      status: "passed",
      result: { passed: true },
      expected: "errored",
    },
    {
      name: "changed-before-apply-claim",
      level: "advisory",
      changedBeforeApply: true,
      status: "passed",
      result: { passed: true },
      expected: "errored",
    },
    {
      name: "malformed-duplicate",
      level: "advisory",
      malformedDuplicate: true,
      status: "passed",
      result: { passed: true },
      expected: "errored",
    },
    {
      name: "invalid-settings-before-dispatch",
      level: "advisory",
      invalidSettingsBeforeApply: true,
      status: "passed",
      result: { passed: true },
      expected: "errored",
    },
    {
      name: "changed-after-admission",
      level: "advisory",
      changedAfterAdmission: true,
      status: "passed",
      result: { passed: true },
      expected: "applying",
    },
  ];
  const result = await runAgentProtocolScript(`
    const { eq } = await import("drizzle-orm");
    const { app } = await import("./src/app.ts");
    const { db } = await import("./src/db/index.ts");
    const { organizations, workspaces, runs, agentPools, agentPoolTokens, agents, agentJobs, policies, policySets, policySetWorkspaces, policyChecks, policySetParameters, policySetPolicies, adminSettings } = await import("./src/db/schema.ts");
    const { hashAuthenticationToken } = await import("./src/lib/token-service.ts");
    const cases = ${JSON.stringify(cases)};
    const results = [];
    for (const entry of cases) {
      const id = entry.name;
      await db.insert(organizations).values({ id, name: id });
      await db.insert(agentPools).values({ id, orgId: id, name: id, organizationScoped: true });
      await db.insert(agentPoolTokens).values({ id, agentPoolId: id, token: hashAuthenticationToken("agent-policy-fixture-" + id) });
      await db.insert(agents).values({ id, agentPoolId: id, name: id, status: "idle" });
      await db.insert(workspaces).values({ id, orgId: id, name: id, executionMode: "agent", agentPoolId: id });
      await db.insert(policySets).values({ id, orgId: id, name: id, kind: entry.kind ?? "sentinel", agentEnabled: entry.agentEnabled !== false, overridable: entry.overridable === true });
      await db.insert(policySetWorkspaces).values({ id, policySetId: id, workspaceId: id });
      await db.insert(policies).values({ id, orgId: id, policySetId: id, name: id, kind: entry.kind ?? "sentinel", enforcementLevel: entry.level, source: "main = rule { true }" });
      const secondary = id + "-secondary";
      if (entry.shared) {
        await db.insert(policySets).values({ id: secondary, orgId: id, name: secondary, kind: "sentinel", agentEnabled: true, overridable: true, global: true });
        await db.insert(policySetPolicies).values({ id, policyId: id, policySetId: secondary });
        await db.insert(policySetParameters).values([id, secondary].map(key => ({ id: key, policySetId: key, key: "scope", value: key })));
      }
      await db.insert(runs).values({ id, workspaceId: id, agentPoolId: id, autoApply: true, status: "plan_queued", createdAt: 1 });
      await db.insert(agentJobs).values({ id, runId: id, agentPoolId: id, phase: "plan", status: "queued" });
      const request = (path, body, fencingToken) => app.handle(new Request("http://terrence.test/api/v2/agents/" + id + path, {
        method: "POST", headers: { Authorization: "Bearer agent-policy-fixture-" + id, "Content-Type": "application/vnd.api+json", ...(fencingToken === undefined ? {} : { "tfc-agent-fencing-token": String(fencingToken) }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }));
      const claimedResponse = await request("/jobs/poll");
      const claimBody = await claimedResponse.json();
      const claim = claimBody.data;
      if (!claim) throw new Error(entry.name + " claim failed: " + claimedResponse.status + " " + JSON.stringify(claimBody));
      if (entry.changed) await db.update(policies).set({ source: "main = rule { false }" }).where(eq(policies.id, id));
      const check = { "policy-id": id, status: entry.status, result: entry.result };
      let checks = entry.omit ? [] : entry.malformedDuplicate ? [{ "policy-id": id, status: "skipped", result: {} }, check] : entry.duplicate ? [check, check] : [check];
      if (entry.shared) {
        const sets = claim.attributes["policy-evaluation"]["policy-sets"];
        if (sets.length !== 2 || !sets.every(s => s.policies.length === 1 && s.parameters[0].value === s.id)) throw new Error("Shared policy parameters lost");
        const reportIds = sets.map(s => s.policies[0].id);
        if (new Set(reportIds).size !== 2 || reportIds.includes(id)) throw new Error("Ambiguous policy result IDs");
        const replay = await (await request("/jobs/poll")).json();
        const replayIds = replay.data.attributes["policy-evaluation"]["policy-sets"].map(s => s.policies[0].id);
        if (JSON.stringify(reportIds) !== JSON.stringify(replayIds)) throw new Error("Report IDs changed on redelivery");
        checks = sets.map(s => {
          const passed = s.id === secondary ? entry.shared !== "allow-override" : entry.shared !== "hard-denial";
          return { "policy-id": s.policies[0].id, status: passed ? "passed" : "failed", result: { passed } };
        }).reverse();
        if (entry.shared === "missing") checks.pop();
        if (entry.shared === "duplicate") checks.push(checks[0]);
        if (entry.shared === "unexpected") checks.push({ ...checks[0], "policy-id": "unknown" });
        if (entry.shared === "ambiguous") checks = [{ ...checks[0], "policy-id": id }];
        if (entry.shared === "detached") await db.delete(policySetPolicies).where(eq(policySetPolicies.id, id));
        if (entry.shared === "inconsistent") await db.update(policySets).set({ kind: "opa" }).where(eq(policySets.id, secondary));
      }
      const completion = await request("/jobs/" + id + "/complete", { data: { type: "agent-jobs", attributes: {
        status: "completed", "resource-additions": 1, result: { "plan-handle": "saved-plan", "policy-checks": checks },
      } } }, claim.attributes["fencing-token"]);
      let applyClaimStatus;
      let firstApplyClaimStatus;
      if (entry.invalidSettingsBeforeApply) {
        await db.insert(adminSettings).values({ id: "policy-enforcement", values: { revision: 0, opa: "invalid", sentinel: true } }).onConflictDoUpdate({ target: adminSettings.id, set: { values: { revision: 0, opa: "invalid", sentinel: true } } });
        firstApplyClaimStatus = (await request("/jobs/poll")).status;
        await db.delete(adminSettings).where(eq(adminSettings.id, "policy-enforcement"));
        applyClaimStatus = (await request("/jobs/poll")).status;
      }
      if (entry.changedAfterAdmission) {
        firstApplyClaimStatus = (await request("/jobs/poll")).status;
        await db.update(policies).set({ source: "main = rule { false }" }).where(eq(policies.id, id));
        applyClaimStatus = (await request("/jobs/poll")).status;
      }
      if (entry.changedBeforeApply) {
        await db.update(policies).set({ source: "main = rule { false }" }).where(eq(policies.id, id));
        applyClaimStatus = (await request("/jobs/poll")).status;
      }
      const run = await db.query.runs.findFirst({ where: eq(runs.id, id) });
      const jobs = await db.query.agentJobs.findMany({ where: eq(agentJobs.runId, id) });
      const workspace = await db.query.workspaces.findFirst({ where: eq(workspaces.id, id) });
      if (entry.shared && !["detached", "inconsistent"].includes(entry.shared)) {
        const saved = await db.query.policyChecks.findMany({ where: eq(policyChecks.policyId, id) });
        if (saved.length !== 2 || ![id, secondary].every(setId => saved.some(row => row.policySetId === setId))) throw new Error("Policy checks lost their original IDs");
        if (entry.shared === "allow-override" && saved.find(row => row.policySetId === secondary).status !== "soft_failed") throw new Error("Wrong set received the denial");
        if (entry.shared === "hard-denial" && saved.find(row => row.policySetId === id).status !== "failed") throw new Error("Mandatory denial lost");
      }
      results.push({ name: id, claim: claimedResponse.status, completion: completion.status, status: run.status, applyClaimStatus, firstApplyClaimStatus, locked: workspace.locked, lockOwnerId: workspace.lockOwnerId, activeApplyJobs: jobs.filter(job => job.phase === "apply" && ["queued", "claimed"].includes(job.status)).length });
    }
    console.log(JSON.stringify({ results }));
  `);
  const results = result["results"] as {
    name: string;
    claim: number;
    completion: number;
    status: string;
    applyClaimStatus?: number;
    firstApplyClaimStatus?: number;
    locked: boolean;
    lockOwnerId: string | null;
    activeApplyJobs: number;
  }[];
  expect(results).toHaveLength(cases.length);
  for (const [index, row] of results.entries()) {
    expect(row.name).toBe(cases[index]!.name);
    expect(row.claim).toBe(200);
    expect(row.completion).toBe(200);
    expect(row.status).toBe(cases[index]!.expected);
    if (!["apply_queued", "applying"].includes(row.status)) expect(row.activeApplyJobs).toBe(0);
    if (row.name === "changed-before-apply-claim") expect(row.applyClaimStatus).toBe(204);
    if (row.name === "invalid-settings-before-dispatch") {
      expect(row.firstApplyClaimStatus).toBe(204);
      expect(row.applyClaimStatus).toBe(204);
      expect(row.locked).toBe(false);
    }
    if (row.name === "changed-after-admission") {
      expect(row.firstApplyClaimStatus).toBe(200);
      expect(row.applyClaimStatus).toBe(200);
      expect(row.locked).toBe(true);
      expect(row.lockOwnerId).toBe(row.name);
      expect(row.activeApplyJobs).toBe(1);
    }
  }
}, 30_000);

// Regression: 5dfaa6c 3b79a61
test("missing apply state never publishes a success and stops requeueing after three attempts", async () => {
  const result = await runAgentProtocolScript(`
    const { eq } = await import("drizzle-orm");
    const { db } = await import("./src/db/index.ts");
    const s = await import("./src/db/schema.ts");
    const { completeAgentJob } = await import("./src/lib/agent-jobs.ts");
    await db.insert(s.organizations).values({id:"org",name:"org"});
    await db.insert(s.agentPools).values({id:"pool",orgId:"org",name:"pool"});
    await db.insert(s.agents).values({id:"agent",agentPoolId:"pool",name:"agent",status:"busy"});
    const outcomes = [];
    for (const attempts of [0,1,2]) {
      const id = "apply-" + attempts;
      await db.insert(s.workspaces).values({id,orgId:"org",name:id,locked:true,lockOwnerType:"agent-run",lockOwnerId:id});
      await db.insert(s.runs).values({id,workspaceId:id,agentId:"agent",status:"applying",createdAt:Date.now()});
      await db.insert(s.agentJobs).values({id,runId:id,agentPoolId:"pool",agentId:"agent",phase:"apply",status:"claimed",fencingToken:7,requeueAttempts:attempts});
      const accepted = await completeAgentJob("agent",id,7,{status:"completed",errorMessage:null,resourceAdditions:1,resourceChanges:0,resourceDestructions:0,resourceImports:0,planJson:null,statePayload:null,jsonState:null,jsonStateOutputs:null,result:{}});
      const job = await db.query.agentJobs.findFirst({where:eq(s.agentJobs.id,id)});
      const run = await db.query.runs.findFirst({where:eq(s.runs.id,id)});
      outcomes.push([accepted !== undefined,job.status,run.status,job.requeueAttempts]);
    }
    console.log(JSON.stringify({outcomes,states:(await db.query.stateVersions.findMany()).length}));
  `);
  expect(result).toEqual({
    outcomes: [
      [false, "queued", "apply_queued", 1],
      [false, "queued", "apply_queued", 2],
      [false, "canceled", "errored", 3],
    ],
    states: 0,
  });
});

// Regression: 03a91cd
test("native apply lease loss holds the workspace until returned state is durably recovered", async () => {
  const result = await runAgentProtocolScript(`
    const { eq } = await import("drizzle-orm");
    const { db } = await import("./src/db/index.ts");
    const s = await import("./src/db/schema.ts");
    const { recoverStaleAgentJobs, completeAgentJob, isLiveRunLock } = await import("./src/lib/agent-jobs.ts");
    const { decryptStatePayload } = await import("./src/lib/validation.ts");
    await db.insert(s.organizations).values({id:"org",name:"org"});
    await db.insert(s.agentPools).values({id:"pool",orgId:"org",name:"pool",organizationScoped:true});
    await db.insert(s.agents).values({id:"agent",agentPoolId:"pool",name:"native",status:"busy",lastPingAt:1});
    await db.insert(s.workspaces).values({id:"ws",orgId:"org",name:"ws",executionMode:"agent",agentPoolId:"pool",locked:true,lockOwnerType:"agent-run",lockOwnerId:"run"});
    await db.insert(s.runs).values({id:"run",workspaceId:"ws",agentId:"agent",status:"applying",createdAt:Date.now()});
    await db.insert(s.agentJobs).values({id:"job",runId:"run",agentPoolId:"pool",agentId:"agent",phase:"apply",status:"claimed",fencingToken:7,claimedAt:1,result:{nativePolicyEvaluationId:"eval",policyApplyAdmissionToken:7}});
    await recoverStaleAgentJobs(Date.now());
    const job=await db.query.agentJobs.findFirst({where:eq(s.agentJobs.id,"job")});
    const run=await db.query.runs.findFirst({where:eq(s.runs.id,"run")});
    const workspace=await db.query.workspaces.findFirst({where:eq(s.workspaces.id,"ws")});
    const held=await isLiveRunLock(workspace);
    const completion={status:"completed",errorMessage:null,resourceAdditions:1,resourceChanges:0,resourceDestructions:0,resourceImports:0,planJson:null,statePayload:null,jsonState:null,jsonStateOutputs:null,result:{}};
    const missing=await completeAgentJob("agent","job",7,completion);
    const wrong=[];
    for (const fence of [1,6,8,999]) {
      const answer=await completeAgentJob("agent","job",fence,{...completion,statePayload:'{"version":4,"serial":1,"lineage":"proof","resources":[]}'});
      wrong.push(answer===undefined);
    }
    const payload='{"version":4,"serial":1,"lineage":"proof","resources":[]}';
    const recovered=await completeAgentJob("agent","job",7,{...completion,statePayload:payload});
    const replay=await completeAgentJob("agent","job",7,{...completion,statePayload:payload});
    const states=await db.query.stateVersions.findMany({where:eq(s.stateVersions.workspaceId,"ws")});
    const after=await db.query.workspaces.findFirst({where:eq(s.workspaces.id,"ws")});
    console.log(JSON.stringify({jobStatus:job.status,runStatus:run.status,fence:job.fencingToken,recovery:job.result.nativeRecoveryRequired,held,locked:workspace.locked,missing:missing===undefined,wrong,recovered:recovered?.runStatus,replay:replay?.runStatus,states:states.length,payload:decryptStatePayload(states[0].statePayload),unlocked:!after.locked}));
  `);
  expect(result).toEqual({
    jobStatus: "errored",
    runStatus: "errored",
    fence: 7,
    recovery: true,
    held: true,
    locked: true,
    missing: true,
    wrong: [true, true, true, true],
    recovered: "errored",
    replay: "errored",
    states: 1,
    payload: '{"version":4,"serial":1,"lineage":"proof","resources":[]}',
    unlocked: true,
  });
});

test("canceled native apply retains its lock after heartbeat expiry until state acknowledgment", async () => {
  const result = await runAgentProtocolScript(`
    const { eq } = await import("drizzle-orm");
    const { db } = await import("./src/db/index.ts");
    const s = await import("./src/db/schema.ts");
    const { recoverStaleAgentJobs, completeAgentJob, isLiveRunLock } = await import("./src/lib/agent-jobs.ts");
    await db.insert(s.organizations).values({id:"org",name:"org"});
    await db.insert(s.agentPools).values({id:"pool",orgId:"org",name:"pool",organizationScoped:true});
    await db.insert(s.agents).values({id:"agent",agentPoolId:"pool",name:"native",status:"unknown",lastPingAt:1});
    await db.insert(s.workspaces).values({id:"ws",orgId:"org",name:"ws",locked:true,lockOwnerType:"agent-run",lockOwnerId:"run"});
    await db.insert(s.runs).values({id:"run",workspaceId:"ws",agentId:"agent",status:"canceled",createdAt:Date.now()});
    await db.insert(s.agentJobs).values({id:"job",runId:"run",agentPoolId:"pool",agentId:"agent",phase:"apply",status:"canceled",fencingToken:3,result:{nativePolicyEvaluationId:"eval",policyApplyAdmissionToken:3}});
    await recoverStaleAgentJobs(Date.now());
    const before=await db.query.workspaces.findFirst({where:eq(s.workspaces.id,"ws")});
    const held=await isLiveRunLock(before);
    const completion={status:"errored",errorMessage:"canceled",resourceAdditions:null,resourceChanges:null,resourceDestructions:null,resourceImports:null,planJson:null,statePayload:null,jsonState:null,jsonStateOutputs:null,result:{}};
    const missing=await completeAgentJob("agent","job",3,completion);
    const recovered=await completeAgentJob("agent","job",3,{...completion,statePayload:'{"version":4,"serial":2,"lineage":"proof","resources":[]}'});
    const after=await db.query.workspaces.findFirst({where:eq(s.workspaces.id,"ws")});
    const states=await db.query.stateVersions.findMany({where:eq(s.stateVersions.workspaceId,"ws")});
    console.log(JSON.stringify({locked:before.locked,held,missing:missing===undefined,recovered:recovered?.runStatus,unlocked:!after.locked,states:states.length}));
  `);
  expect(result).toEqual({ locked: true, held: true, missing: true, recovered: "canceled", unlocked: true, states: 1 });
});

test("stale recovery observes admission committed after its scan and skips replacement leases", async () => {
  const result = await runAgentProtocolScript(`
    const { eq } = await import("drizzle-orm");
    const { db } = await import("./src/db/index.ts");
    const s = await import("./src/db/schema.ts");
    const { recoverStaleAgentJobs } = await import("./src/lib/agent-jobs.ts");
    await db.insert(s.organizations).values({id:"org",name:"org"});
    await db.insert(s.agentPools).values({id:"pool",orgId:"org",name:"pool",organizationScoped:true});
    await db.insert(s.agents).values({id:"agent",agentPoolId:"pool",name:"native",status:"busy",lastPingAt:1});
    for (const [index, id] of ["first", "admitted", "replaced"].entries()) {
      const apply = id !== "first";
      await db.insert(s.workspaces).values({id,orgId:"org",name:id,locked:apply,lockOwnerType:apply?"agent-run":null,lockOwnerId:apply?id:null});
      await db.insert(s.runs).values({id,workspaceId:id,agentId:"agent",status:apply?"applying":"planning",createdAt:Date.now()});
      await db.insert(s.agentJobs).values({id,runId:id,agentPoolId:"pool",agentId:"agent",phase:apply?"apply":"plan",status:"claimed",fencingToken:7,claimedAt:index+1});
    }
    // Commit admission and a replacement lease on a second connection after
    // the candidate scan and just before the first recovery transaction.
    const { Database } = await import("bun:sqlite");
    const { drizzle } = await import("drizzle-orm/bun-sqlite");
    const peer = new Database(process.env.DATABASE_URL.slice("file:".length), {readwrite:true});
    const other = drizzle(peer);
    const { spyOn } = await import("bun:test");
    const transaction = db.transaction.bind(db);
    const recovery = spyOn(db, "transaction").mockImplementation(async (...args) => {
      recovery.mockRestore();
      await other.update(s.agentJobs).set({result:{nativePolicyEvaluationId:"eval",policyApplyAdmissionToken:7,payloadDeliveryToken:7}}).where(eq(s.agentJobs.id,"admitted"));
      await other.update(s.agentJobs).set({fencingToken:8}).where(eq(s.agentJobs.id,"replaced"));
      return transaction(...args);
    });
    const recovered = await recoverStaleAgentJobs(Date.now()).finally(() => peer.close());
    const outcome = {};
    for (const id of ["admitted", "replaced"]) {
      const job = await db.query.agentJobs.findFirst({where:eq(s.agentJobs.id,id)});
      const run = await db.query.runs.findFirst({where:eq(s.runs.id,id)});
      const workspace = await db.query.workspaces.findFirst({where:eq(s.workspaces.id,id)});
      outcome[id] = {job:job.status,run:run.status,fence:job.fencingToken,locked:workspace.locked,recovery:job.result?.nativeRecoveryRequired??false};
    }
    console.log(JSON.stringify({recovered,...outcome}));
  `);
  expect(result).toEqual({
    recovered: ["first", "admitted"],
    admitted: { job: "errored", run: "errored", fence: 7, locked: true, recovery: true },
    replaced: { job: "claimed", run: "applying", fence: 8, locked: true, recovery: false },
  });
});

test("native apply rejects malformed recovery state without unlocking or losing returned bytes", async () => {
  const result = await runAgentProtocolScript(`
    const { eq } = await import("drizzle-orm");
    const { db } = await import("./src/db/index.ts");
    const s = await import("./src/db/schema.ts");
    const { completeAgentJob } = await import("./src/lib/agent-jobs.ts");
    const { inspectRecoveryCopy } = await import("./src/lib/recovery-files.ts");
    await db.insert(s.organizations).values({id:"org",name:"org"});
    await db.insert(s.agentPools).values({id:"pool",orgId:"org",name:"pool",organizationScoped:true});
    await db.insert(s.agents).values({id:"agent",agentPoolId:"pool",name:"native",status:"busy"});
    const completion={status:"errored",errorMessage:"interrupted",resourceAdditions:null,resourceChanges:null,resourceDestructions:null,resourceImports:null,planJson:null,statePayload:null,jsonState:null,jsonStateOutputs:null,result:{}};
    const outcomes=[];
    for (const status of ["claimed","errored","canceled"]) {
      await db.insert(s.workspaces).values({id:status,orgId:"org",name:status,locked:true,lockOwnerType:"agent-run",lockOwnerId:status});
      await db.insert(s.runs).values({id:status,workspaceId:status,agentId:"agent",status:status==="claimed"?"applying":status,createdAt:Date.now()});
      await db.insert(s.agentJobs).values({id:status,runId:status,agentPoolId:"pool",agentId:"agent",phase:"apply",status,fencingToken:7,result:{nativePolicyEvaluationId:"eval",policyApplyAdmissionToken:7,...(status==="errored"?{nativeRecoveryRequired:true}:{})}});
      for (const statePayload of ["{}","null","[]",JSON.stringify({version:4,serial:1,lineage:"proof",resources:[{}]})]) {
        const accepted=await completeAgentJob("agent",status,7,{...completion,statePayload});
        const job=await db.query.agentJobs.findFirst({where:eq(s.agentJobs.id,status)});
        const workspace=await db.query.workspaces.findFirst({where:eq(s.workspaces.id,status)});
        const states=await db.query.stateVersions.findMany({where:eq(s.stateVersions.workspaceId,status)});
        const copy=await inspectRecoveryCopy(process.env.STORAGE_DIR,status);
        outcomes.push({accepted:accepted!==undefined,locked:workspace.locked,recovered:job.result.nativeStateRecovered===true,states:states.length,copy:copy.status});
      }
    }
    console.log(JSON.stringify({outcomes}));
  `);
  expect(result["outcomes"]).toEqual(
    Array(12).fill({ accepted: false, locked: true, recovered: false, states: 0, copy: "invalid" }),
  );
});

test("agent completion preserves server-owned native admission and delivery metadata", async () => {
  const result = await runAgentProtocolScript(`
    const { eq } = await import("drizzle-orm");
    const { db } = await import("./src/db/index.ts");
    const s = await import("./src/db/schema.ts");
    const { completeAgentJob } = await import("./src/lib/agent-jobs.ts");
    await db.insert(s.organizations).values({id:"org",name:"org"});
    await db.insert(s.agentPools).values({id:"pool",orgId:"org",name:"pool",organizationScoped:true});
    await db.insert(s.agents).values({id:"agent",agentPoolId:"pool",name:"native",status:"busy"});
    await db.insert(s.workspaces).values({id:"ws",orgId:"org",name:"ws"});
    await db.insert(s.runs).values({id:"run",workspaceId:"ws",agentId:"agent",status:"planning",createdAt:Date.now()});
    const owned={nativePolicyEvaluationId:"eval",nativeRecoveryRequired:false,nativeStateRecovered:false,policyApplyAdmissionToken:7,payloadDeliveryToken:7,payloadDeliveryTrackingToken:7};
    await db.insert(s.agentJobs).values({id:"job",runId:"run",agentPoolId:"pool",agentId:"agent",phase:"plan",status:"claimed",fencingToken:7,result:owned});
    const completion={status:"errored",errorMessage:"fixture",resourceAdditions:null,resourceChanges:null,resourceDestructions:null,resourceImports:null,planJson:null,statePayload:null,jsonState:null,jsonStateOutputs:null,result:{...Object.fromEntries(Object.keys(owned).map(key=>[key,"forged"])),agentMessage:"retained"}};
    const done=await completeAgentJob("agent","job",7,completion);
    const job=await db.query.agentJobs.findFirst({where:eq(s.agentJobs.id,"job")});
    console.log(JSON.stringify({accepted:done!==undefined,result:job.result}));
  `);
  expect(result).toEqual({
    accepted: true,
    result: {
      nativePolicyEvaluationId: "eval",
      nativeRecoveryRequired: false,
      nativeStateRecovered: false,
      policyApplyAdmissionToken: 7,
      payloadDeliveryToken: 7,
      payloadDeliveryTrackingToken: 7,
      agentMessage: "retained",
    },
  });
});

test("cancellation racing missing native state retains its terminal status and recovery lock", async () => {
  const result = await runAgentProtocolScript(`
    const { eq } = await import("drizzle-orm");
    const { db } = await import("./src/db/index.ts");
    const s = await import("./src/db/schema.ts");
    const { completeAgentJob, cancelAgentJobsForRun, recoverStaleAgentJobs } = await import("./src/lib/agent-jobs.ts");
    await db.insert(s.organizations).values({id:"org",name:"org"});
    await db.insert(s.agentPools).values({id:"pool",orgId:"org",name:"pool",organizationScoped:true});
    await db.insert(s.agents).values({id:"agent",agentPoolId:"pool",name:"native",status:"busy",lastPingAt:1});
    const completion={status:"errored",errorMessage:"interrupted",resourceAdditions:null,resourceChanges:null,resourceDestructions:null,resourceImports:null,planJson:null,statePayload:null,jsonState:null,jsonStateOutputs:null,result:{}};
    const outcomes=[];
    for (const [index, status] of ["canceled","force_canceled","canceled","force_canceled"].entries()) {
      const lateCancel = index >= 2;
      const id="run"+index;
      await db.insert(s.workspaces).values({id,orgId:"org",name:id,locked:true,lockOwnerType:"agent-run",lockOwnerId:id});
      await db.insert(s.runs).values({id,workspaceId:id,agentId:"agent",status:lateCancel?"applying":status,createdAt:Date.now()});
      await db.insert(s.agentJobs).values({id,runId:id,agentPoolId:"pool",agentId:"agent",phase:"apply",status:"claimed",fencingToken:7,result:{nativePolicyEvaluationId:"eval",policyApplyAdmissionToken:7,payloadDeliveryToken:7}});
      // Cancellation persists the run first, then cancels the remote job.
      // An incomplete completion can arrive in between those real operations.
      const missing=await completeAgentJob("agent",id,7,completion);
      if(lateCancel)await db.update(s.runs).set({status}).where(eq(s.runs.id,id));
      await cancelAgentJobsForRun(id);
      await recoverStaleAgentJobs(Date.now());
      const job=await db.query.agentJobs.findFirst({where:eq(s.agentJobs.id,id)});
      const run=await db.query.runs.findFirst({where:eq(s.runs.id,id)});
      const workspace=await db.query.workspaces.findFirst({where:eq(s.workspaces.id,id)});
      const recovered=await Promise.all([1,2].map(()=>completeAgentJob("agent",id,7,{...completion,statePayload:'{"version":4,"serial":1,"lineage":"proof","resources":[]}'})));
      const after=await db.query.workspaces.findFirst({where:eq(s.workspaces.id,id)});
      const states=await db.query.stateVersions.findMany({where:eq(s.stateVersions.workspaceId,id)});
      outcomes.push({missing:missing===undefined,job:job.status,run:run.status,locked:workspace.locked,recovery:job.result.nativeRecoveryRequired,recovered:recovered.map(value=>value?.runStatus),unlocked:!after.locked,states:states.length});
    }
    console.log(JSON.stringify({outcomes}));
  `);
  expect(result["outcomes"]).toEqual(
    ["canceled", "force_canceled", "canceled", "force_canceled"].map((status, index) => ({
      missing: true,
      job: index >= 2 ? "errored" : "canceled",
      run: status,
      locked: true,
      recovery: true,
      recovered: [status, status],
      unlocked: true,
      states: 1,
    })),
  );
});

test("valid native state survives cancellation and malformed completion without replaying apply", async () => {
  const result = await runAgentProtocolScript(`
    const { eq } = await import("drizzle-orm");
    const { db } = await import("./src/db/index.ts");
    const s = await import("./src/db/schema.ts");
    const { completeAgentJob, cancelAgentJobsForRun } = await import("./src/lib/agent-jobs.ts");
    await db.insert(s.organizations).values({id:"org",name:"org"});
    await db.insert(s.agentPools).values({id:"pool",orgId:"org",name:"pool",organizationScoped:true});
    await db.insert(s.agents).values({id:"agent",agentPoolId:"pool",name:"native",status:"busy"});
    const completion={status:"errored",errorMessage:"interrupted",resourceAdditions:null,resourceChanges:null,resourceDestructions:null,resourceImports:null,planJson:null,statePayload:'{"version":4,"serial":1,"lineage":"proof","resources":[]}',jsonState:null,jsonStateOutputs:null,result:{}};
    const outcomes=[];
    for(const id of ["canceled","force_canceled","invalid-result","invalid-plan"]){
      const canceled=id==="canceled"||id==="force_canceled";
      await db.insert(s.workspaces).values({id,orgId:"org",name:id,locked:true,lockOwnerType:"agent-run",lockOwnerId:id});
      await db.insert(s.runs).values({id,workspaceId:id,agentId:"agent",status:canceled?id:"applying",createdAt:Date.now()});
      await db.insert(s.agentJobs).values({id,runId:id,agentPoolId:"pool",agentId:"agent",phase:"apply",status:"claimed",fencingToken:7,result:{nativePolicyEvaluationId:"eval",policyApplyAdmissionToken:7,payloadDeliveryToken:7}});
      const first=await completeAgentJob("agent",id,7,{...completion,...(id==="invalid-result"?{result:[]}:{ }),...(id==="invalid-plan"?{planJson:{}}:{})});
      if(canceled)await cancelAgentJobsForRun(id);
      const job=await db.query.agentJobs.findFirst({where:eq(s.agentJobs.id,id)});
      const workspace=await db.query.workspaces.findFirst({where:eq(s.workspaces.id,id)});
      const beforeStates=await db.query.stateVersions.findMany({where:eq(s.stateVersions.workspaceId,id)});
      const retry=await completeAgentJob("agent",id,7,completion);
      const after=await db.query.workspaces.findFirst({where:eq(s.workspaces.id,id)});
      const states=await db.query.stateVersions.findMany({where:eq(s.stateVersions.workspaceId,id)});
      outcomes.push({first:first?.runStatus??null,job:job.status,owner:job.agentId,fence:job.fencingToken,locked:workspace.locked,beforeStates:beforeStates.length,retry:retry?.runStatus,unlocked:!after.locked,states:states.length});
    }
    console.log(JSON.stringify({outcomes}));
  `);
  expect(result["outcomes"]).toEqual(
    ["canceled", "force_canceled", "invalid-result", "invalid-plan"].map((id) => {
      const canceled = id === "canceled" || id === "force_canceled";
      return {
        first: canceled ? id : null,
        job: canceled ? "canceled" : "errored",
        owner: "agent",
        fence: 7,
        locked: !canceled,
        beforeStates: canceled ? 1 : 0,
        retry: canceled ? id : "errored",
        unlocked: true,
        states: 1,
      };
    }),
  );
});

// Regression: 491d069 03a91cd
test("stale native recovery distinguishes undelivered leases from possible and older deliveries", async () => {
  const result = await runAgentProtocolScript(`
    const { eq }=await import("drizzle-orm");
    const { db }=await import("./src/db/index.ts"),s=await import("./src/db/schema.ts");
    const { recoverStaleAgentJobs, markAgentJobPayloadDelivered }=await import("./src/lib/agent-jobs.ts");
    const { mintRunToken }=await import("./src/lib/run-token.ts");
    await db.insert(s.organizations).values({id:"org",name:"org"});
    await db.insert(s.agentPools).values({id:"pool",orgId:"org",name:"pool",organizationScoped:true});
    await db.insert(s.agents).values({id:"agent",agentPoolId:"pool",name:"native",status:"busy",lastPingAt:1});
    const cases=["undelivered","wrong-fence","possible","recovery","older","prior-tracking"];
    for(const id of cases){
      await db.insert(s.workspaces).values({id,orgId:"org",name:id,locked:true,lockOwnerType:"agent-run",lockOwnerId:id});
      await db.insert(s.runs).values({id,workspaceId:id,agentId:"agent",status:"applying",createdAt:Date.now()});
      await db.insert(s.agentJobs).values({id,runId:id,agentPoolId:"pool",agentId:"agent",phase:"apply",status:"claimed",fencingToken:7,claimedAt:1,result:{nativePolicyEvaluationId:"eval",policyApplyAdmissionToken:7,...(id!=="older"?{payloadDeliveryTrackingToken:id==="prior-tracking"?6:7}:{}),...(id==="wrong-fence"?{payloadDeliveryToken:6}:{}),...(id==="recovery"?{nativeRecoveryRequired:true}:{})}});
      await mintRunToken(id,id,"org");
      if(id==="possible")await markAgentJobPayloadDelivered(await db.query.agentJobs.findFirst({where:eq(s.agentJobs.id,id)}),true);
    }
    await recoverStaleAgentJobs(Date.now());
    const outcomes=[];
    for(const id of cases){
      const job=await db.query.agentJobs.findFirst({where:eq(s.agentJobs.id,id)}),run=await db.query.runs.findFirst({where:eq(s.runs.id,id)}),workspace=await db.query.workspaces.findFirst({where:eq(s.workspaces.id,id)});
      const tokens=await db.query.runTokens.findMany({where:eq(s.runTokens.runId,id)});
      let lateDelivery=false;
      try{await markAgentJobPayloadDelivered(job,true);lateDelivery=true;}catch{}
      outcomes.push({id,job:job.status,run:run.status,fence:job.fencingToken,locked:workspace.locked,recovery:job.result.nativeRecoveryRequired===true,lateDelivery,activeTokens:tokens.filter(token=>token.revokedAt===null).length});
    }
    console.log(JSON.stringify({outcomes}));
  `);
  expect(result["outcomes"]).toEqual(
    ["undelivered", "wrong-fence", "possible", "recovery", "older", "prior-tracking"].map((id) => ({
      id,
      job: "errored",
      run: "errored",
      fence: 7,
      locked: !["undelivered", "wrong-fence"].includes(id),
      recovery: !["undelivered", "wrong-fence"].includes(id),
      lateDelivery: false,
      activeTokens: 0,
    })),
  );
});

test("canceled native lock sweep releases only tracked undelivered jobs even with a live agent", async () => {
  const result = await runAgentProtocolScript(`
    const { eq }=await import("drizzle-orm");
    const { db }=await import("./src/db/index.ts"),s=await import("./src/db/schema.ts");
    const { recoverStaleAgentJobs, isLiveRunLock }=await import("./src/lib/agent-jobs.ts");
    await db.insert(s.organizations).values({id:"org",name:"org"});
    await db.insert(s.agentPools).values({id:"pool",orgId:"org",name:"pool",organizationScoped:true});
    await db.insert(s.agents).values({id:"agent",agentPoolId:"pool",name:"native",status:"busy",lastPingAt:Date.now()});
    for(const id of ["undelivered","possible","recovery","older"]){
      await db.insert(s.workspaces).values({id,orgId:"org",name:id,locked:true,lockOwnerType:"agent-run",lockOwnerId:id});
      await db.insert(s.runs).values({id,workspaceId:id,agentId:"agent",status:"force_canceled",createdAt:Date.now()});
      await db.insert(s.agentJobs).values({id,runId:id,agentPoolId:"pool",agentId:"agent",phase:"apply",status:"canceled",fencingToken:7,result:{nativePolicyEvaluationId:"eval",policyApplyAdmissionToken:7,...(id!=="older"?{payloadDeliveryTrackingToken:7}:{}),...(id==="possible"?{payloadDeliveryToken:7}:{}),...(id==="recovery"?{nativeRecoveryRequired:true}:{})}});
    }
    const before={};
    for(const id of ["undelivered","possible","recovery","older"])before[id]=await isLiveRunLock({lockOwnerType:"agent-run",lockOwnerId:id});
    await recoverStaleAgentJobs(Date.now());
    const locks=await db.query.workspaces.findMany();
    console.log(JSON.stringify({before,after:Object.fromEntries(locks.map(row=>[row.id,row.locked]))}));
  `);
  expect(result).toEqual({
    before: { undelivered: false, possible: true, recovery: true, older: true },
    after: { undelivered: false, possible: true, recovery: true, older: true },
  });
});

for (const scenario of ["active", "canceled", "force_canceled", "lost-lease", "native-recovery"]) {
  // Regression: e07309a
  test(`delivery failure reports only its committed run status (${scenario})`, async () => {
    const result = await runAgentProtocolScript(`
      const { spyOn } = await import("bun:test");
      const { eq } = await import("drizzle-orm");
      const { db } = await import("./src/db/index.ts");
      const s = await import("./src/db/schema.ts");
      const { failAgentJobDelivery } = await import("./src/lib/agent-jobs.ts");
      const notifications = await import("./src/lib/notifications.ts");
      const webhooks = await import("./src/lib/webhooks.ts");
      const scenario = ${JSON.stringify(scenario)}, native = scenario === "native-recovery";
      const initialStatus = scenario === "canceled" || scenario === "force_canceled" ? scenario : "applying";
      await db.insert(s.organizations).values({id:"org",name:"org"});
      await db.insert(s.agentPools).values({id:"pool",orgId:"org",name:"pool",organizationScoped:true});
      await db.insert(s.agents).values({id:"agent",agentPoolId:"pool",name:"agent",status:"busy",lastPingAt:Date.now()});
      await db.insert(s.workspaces).values({id:"ws",orgId:"org",name:"ws",locked:true,lockOwnerType:"agent-run",lockOwnerId:"run"});
      await db.insert(s.runs).values({id:"run",workspaceId:"ws",agentId:"agent",status:initialStatus,createdAt:Date.now()});
      await db.insert(s.agentJobs).values({id:"job",runId:"run",agentPoolId:"pool",agentId:"agent",phase:"apply",status:"claimed",fencingToken:7,result:native?{nativePolicyEvaluationId:"eval",payloadDeliveryToken:7}:null});
      const claimed = await db.query.agentJobs.findFirst({where:eq(s.agentJobs.id,"job")});
      if(scenario === "lost-lease")await db.update(s.agentJobs).set({fencingToken:8}).where(eq(s.agentJobs.id,"job"));
      const queued = [], vcs = [];
      spyOn(notifications,"queueRunNotification").mockImplementation((...args)=>{queued.push(args);});
      spyOn(webhooks,"reportRunVcsStatus").mockImplementation(async (...args)=>{vcs.push(args);});
      await failAgentJobDelivery(claimed,"payload failed");
      await failAgentJobDelivery(claimed,"late replay");
      const run = await db.query.runs.findFirst({where:eq(s.runs.id,"run")});
      const job = await db.query.agentJobs.findFirst({where:eq(s.agentJobs.id,"job")});
      const workspace = await db.query.workspaces.findFirst({where:eq(s.workspaces.id,"ws")});
      console.log(JSON.stringify({queued,vcs,run:run.status,job:job.status,locked:workspace.locked,recovery:job.result?.nativeRecoveryRequired===true}));
    `);
    const canceled = scenario === "canceled" || scenario === "force_canceled";
    const lostLease = scenario === "lost-lease";
    const status = canceled ? scenario : "errored";
    expect(result).toEqual({
      queued: canceled || lostLease ? [] : [["run", "run:errored", "errored"]],
      vcs: lostLease ? [] : [["run", status]],
      run: lostLease ? "applying" : status,
      job: lostLease ? "claimed" : canceled ? "canceled" : "errored",
      locked: lostLease || scenario === "native-recovery",
      recovery: scenario === "native-recovery",
    });
  });
}
