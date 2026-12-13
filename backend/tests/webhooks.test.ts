import { createHmac, createHash, generateKeyPairSync } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";
import { app } from "../src/app";
import { db } from "../src/db";
import { setExternalUrlTransportForTests } from "../src/lib/url-safety";
import { handleGithubWebhook, reportRunVcsStatus, waitForVcsStatusReports } from "../src/lib/webhooks";
import {
  apiTokens,
  configurationVersions,
  githubAppInstallations,
  githubWebhookDeliveries,
  oauthClients,
  oauthTokens,
  organizationMemberships,
  organizations,
  runs,
  runProvenanceCapsules,
  users,
  workspaces,
} from "../src/db/schema";

const orgId = "org-webhook-test";
const orgName = "webhook-org-test";
const workspaceId = "ws-webhook-test";
const secondWorkspaceId = "ws-webhook-test-2";
const crossProviderWorkspaceId = "ws-webhook-cross-provider";
const crossProviderClientId = "oauthc-webhook-cross-provider";
const crossProviderTokenId = "oautht-webhook-cross-provider";
const crossProviderConfigurationId = "cv-webhook-cross-provider";
const crossProviderRunId = "run-webhook-cross-provider";
const crossHostWorkspaceId = "ws-webhook-cross-host";
const crossHostClientId = "oauthc-webhook-cross-host";
const crossHostTokenId = "oautht-webhook-cross-host";
const crossOrgId = "org-webhook-cross-tenant";
const userId = "usr-webhook-test";
const authToken = "webhook-test-token";
const installationId = `ghain-${crypto.randomUUID()}`;
const secondaryInstallationId = "ghain-webhook-test-2";
const originalSecret = process.env["GITHUB_WEBHOOK_SECRET"];
const originalAppId = process.env["GITHUB_APP_ID"];
const originalPrivateKey = process.env["GITHUB_APP_PRIVATE_KEY"];
const originalAppApiUrl = process.env["GITHUB_APP_API_URL"];
let redirectTarball = false;
let paginatePullRequestFiles = false;
let pullRequestFileRequests = 0;
let defaultBranchResponse: string | undefined;
let defaultBranchRequests = 0;
const tarballRequests: { url: string; authorization: string | null }[] = [];
const redirectedTarballRequests: { url: string; authorization: string | null }[] = [];
const commitStatuses: Record<string, unknown>[] = [];

function restoreEnvironment(name: string, value: string | undefined): void {
  if (value === undefined) Reflect.deleteProperty(process.env, name);
  else process.env[name] = value;
}

const pushPayload = {
  ref: "refs/heads/main",
  after: "1234567890abcdef1234567890abcdef12345678",
  head_commit: {
    message: "Update Terraform\n\nInclude the latest provider changes",
    url: "https://github.com/hashicorp/terraform/commit/1234567890abcdef1234567890abcdef12345678",
    author: { username: "commit-author" },
    committer: { username: "web-flow" },
  },
  sender: { login: "octocat", avatar_url: "https://avatars.githubusercontent.com/u/110120257?v=4" },
  repository: {
    full_name: "hashicorp/terraform",
    clone_url: "https://github.com/hashicorp/terraform.git",
  },
  installation: { id: 12345 },
  commits: [{ added: ["src/new-file.ts"] }],
};

const githubRepo = {
  identifier: pushPayload.repository.full_name,
  branch: "main",
  githubAppInstallationId: installationId,
};

function pullRequestPayload(action = "opened", headRepo: number | null = 123, baseRepo = 123) {
  return {
    action,
    number: 42,
    pull_request: {
      head: {
        ref: "feature/network",
        sha: "abcdef123abcdef123abcdef123abcdef123abcd",
        repo: headRepo === null ? null : { id: headRepo },
      },
      base: { ref: "main", repo: { id: baseRepo } },
      title: "New feature",
      html_url: "https://github.com/hashicorp/terraform/pull/42",
    },
    sender: { login: "octocat" },
    repository: {
      id: 123,
      full_name: "hashicorp/terraform",
      clone_url: "https://github.com/hashicorp/terraform.git",
    },
    installation: { id: 12345 },
  };
}

function workspaceRuns() {
  return db.query.runs.findMany({ where: eq(runs.workspaceId, workspaceId) });
}

// Worker-disabled routes process deliveries inline. Commit statuses are asynchronous.
async function sendWebhook(eventName: string, payload: Readonly<Record<string, unknown>>, copies = 1) {
  const body = JSON.stringify(payload);
  const deliveryId = crypto.randomUUID();
  const signature = `sha256=${createHmac("sha256", "test-secret").update(body).digest("hex")}`;
  const send = () =>
    app.handle(
      new Request("http://127.0.0.1/api/webhooks/github", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-github-event": eventName,
          "x-github-delivery": deliveryId,
          "x-hub-signature-256": signature,
        },
        body,
      }),
    );
  const responses = await Promise.all(Array.from({ length: copies }, send));
  if (copies > 1) responses.push(await send());
  expect(await waitForVcsStatusReports(2000)).toBeTrue();
  for (const response of responses) expect(response.status).toBe(200);
  const delivered = await db
    .delete(githubWebhookDeliveries)
    .where(eq(githubWebhookDeliveries.id, deliveryId))
    .returning({ status: githubWebhookDeliveries.status });
  expect(delivered).toEqual([{ status: "processed" }]);
}

describe("GitHub Webhooks", () => {
  beforeAll(async () => {
    process.env["GITHUB_WEBHOOK_SECRET"] = "test-secret";
    process.env["GITHUB_APP_ID"] = "12345";
    process.env["GITHUB_APP_PRIVATE_KEY"] = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    }).privateKey;
    setExternalUrlTransportForTests(async ({ url }, init) => {
      if (url.includes("/access_tokens")) {
        return Response.json({ token: url.includes("/67891/") ? "secondary-token" : "test-token" });
      }
      if (url.includes("/pulls/42/files")) {
        pullRequestFileRequests += 1;
        if (!paginatePullRequestFiles) return Response.json([{ filename: "src/main.tf" }]);
        const page = new URL(url).searchParams.get("page");
        if (page === "2") return Response.json([{ filename: "src/main.tf" }]);
        return Response.json([{ filename: "docs/readme.md" }], {
          headers: {
            Link: '<https://api.github.com/repos/hashicorp/terraform/pulls/42/files?per_page=100&page=2>; rel="next"',
          },
        });
      }
      if (url.endsWith("/repos/hashicorp/terraform")) {
        defaultBranchRequests += 1;
        return defaultBranchResponse === undefined
          ? new Response(null, { status: 503 })
          : Response.json({ default_branch: defaultBranchResponse });
      }
      if (url.includes("codeload.example")) {
        redirectedTarballRequests.push({ url, authorization: new Headers(init.headers).get("authorization") });
        return new Response(new Uint8Array([1, 2, 3]));
      }
      if (url.includes("/tarball/")) {
        tarballRequests.push({ url, authorization: new Headers(init.headers).get("authorization") });
        if (redirectTarball)
          return new Response(null, {
            status: 302,
            headers: { Location: "https://codeload.example/hashicorp/terraform.tar.gz" },
          });
        return new Response(new Uint8Array([1, 2, 3]));
      }
      if (url.includes("/statuses/")) {
        const body = typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : {};
        if (body !== null && typeof body === "object" && !Array.isArray(body)) {
          commitStatuses.push(body as Record<string, unknown>);
        }
        return Response.json({});
      }
      throw new Error(`Unexpected outbound request: ${url}`);
    });

    await db.transaction(async (tx) => {
      await tx.delete(users).where(eq(users.id, userId));
      await tx.delete(organizations).where(inArray(organizations.id, [orgId, crossOrgId]));
      await tx.insert(organizations).values({ id: orgId, name: orgName });
      await tx.insert(users).values({ id: userId, username: `webhook-user-${Date.now()}`, passwordHash: "unused" });
      await tx.insert(organizationMemberships).values({ id: "orgmem-webhook-test", userId, orgId, role: "owner" });
      await tx.insert(apiTokens).values({
        id: "token-webhook-test",
        token: createHash("sha256").update(authToken).digest("hex"),
        userId,
        createdAt: Date.now(),
      });
      await tx.insert(githubAppInstallations).values({
        id: installationId,
        orgId,
        name: "webhook-install",
        installationId: 12345,
      });
    });
  });

  beforeEach(async () => {
    redirectTarball = false;
    paginatePullRequestFiles = false;
    pullRequestFileRequests = 0;
    defaultBranchResponse = "main";
    defaultBranchRequests = 0;
    tarballRequests.length = 0;
    redirectedTarballRequests.length = 0;
    commitStatuses.length = 0;
    await db.transaction(async (tx) => {
      // Deleting the fixture workspaces cascades to their runs and configurations.
      await tx.delete(workspaces).where(eq(workspaces.orgId, orgId));
      await tx.delete(organizations).where(eq(organizations.id, crossOrgId));
      await tx.delete(oauthClients).where(eq(oauthClients.orgId, orgId));
      await tx.delete(githubAppInstallations).where(eq(githubAppInstallations.id, secondaryInstallationId));
      await tx
        .update(organizations)
        .set({
          aggregatedCommitStatusEnabled: true,
          defaultIacBinary: "terraform",
          sendPassingStatusesForUntriggeredSpeculativePlans: false,
        })
        .where(eq(organizations.id, orgId));
      await tx.insert(workspaces).values({
        id: workspaceId,
        orgId,
        name: "webhook-ws",
        vcsRepo: githubRepo,
        fileTriggersEnabled: true,
        triggerPrefixes: ["src/"],
        speculativeEnabled: true,
        queueAllRuns: true,
      });
    });
  });

  afterAll(async () => {
    setExternalUrlTransportForTests(undefined);
    restoreEnvironment("GITHUB_WEBHOOK_SECRET", originalSecret);
    restoreEnvironment("GITHUB_APP_ID", originalAppId);
    restoreEnvironment("GITHUB_APP_PRIVATE_KEY", originalPrivateKey);
    restoreEnvironment("GITHUB_APP_API_URL", originalAppApiUrl);
    await db.delete(organizations).where(inArray(organizations.id, [orgId, crossOrgId]));
    await db.delete(users).where(eq(users.id, userId));
  });

  test("organization owners can register and use a scoped installation", async () => {
    const registerResponse = await app.handle(
      new Request(`http://127.0.0.1/api/v2/organizations/${orgName}/github-app/installations`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${authToken}`,
          "Content-Type": "application/vnd.api+json",
        },
        body: JSON.stringify({
          data: {
            type: "github-app-installations",
            attributes: { name: "secondary-installation", "installation-id": 67890 },
          },
        }),
      }),
    );
    expect(registerResponse.status).toBe(201);
    const registered = (await registerResponse.json()) as { data: { id: string } };

    const createWorkspaceResponse = await app.handle(
      new Request(`http://127.0.0.1/api/v2/organizations/${orgName}/workspaces`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${authToken}`,
          "Content-Type": "application/vnd.api+json",
        },
        body: JSON.stringify({
          data: {
            type: "workspaces",
            attributes: {
              name: "scoped-installation-workspace",
              "vcs-repo": {
                identifier: "hashicorp/terraform",
                "github-app-installation-id": registered.data.id,
              },
            },
          },
        }),
      }),
    );
    expect(createWorkspaceResponse.status).toBe(201);
    const workspaceResponse = (await createWorkspaceResponse.json()) as {
      data: { attributes: { "vcs-repo": { "github-app-installation-id": string } } };
    };
    expect(workspaceResponse.data.attributes["vcs-repo"]["github-app-installation-id"]).toBe(registered.data.id);
  });

  test("missing and incorrect signatures cannot queue a delivery", async () => {
    for (const signature of [undefined, "sha256=invalid"]) {
      const deliveryId = crypto.randomUUID();
      const response = await app.handle(
        new Request("http://127.0.0.1/api/webhooks/github", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-github-event": "push",
            "x-github-delivery": deliveryId,
            ...(signature === undefined ? {} : { "x-hub-signature-256": signature }),
          },
          body: JSON.stringify(pushPayload),
        }),
      );
      expect(response.status).toBe(401);
      expect(
        await db.query.githubWebhookDeliveries.findFirst({ where: eq(githubWebhookDeliveries.id, deliveryId) }),
      ).toBeUndefined();
    }
    expect(await workspaceRuns()).toHaveLength(0);
  });

  test("a push pins Terraform for unset agent engines without changing explicit or local defaults", async () => {
    await db.update(organizations).set({ defaultIacBinary: "tofu" }).where(eq(organizations.id, orgId));
    const pinned = "ws-webhook-pinned";
    await db.insert(workspaces).values(
      [secondWorkspaceId, pinned].map((id) => ({
        id,
        orgId,
        name: id,
        vcsRepo: githubRepo,
        queueAllRuns: true,
        executionMode: "agent",
        iacBinary: id === pinned ? "tofu" : null,
      })),
    );
    await sendWebhook("push", pushPayload);
    const manifests = await db
      .select({ workspaceId: runs.workspaceId, manifest: runProvenanceCapsules.publicManifest })
      .from(runs)
      .innerJoin(runProvenanceCapsules, eq(runProvenanceCapsules.runId, runs.id))
      .where(inArray(runs.workspaceId, [workspaceId, secondWorkspaceId, pinned]));
    expect(manifests).toHaveLength(3);
    for (const row of manifests) {
      const binary = row.workspaceId === secondWorkspaceId ? "terraform" : "tofu";
      expect(row.manifest).toMatchObject({ engine: { binary } });
    }
  });

  test("a squash merge attributes the run and events to the sender and reports its outcome", async () => {
    await sendWebhook("push", pushPayload);
    const runList = await workspaceRuns();
    expect(runList).toMatchObject([{ planOnly: false }]);
    const [run] = runList;
    if (run === undefined) return;
    expect(run.id).toMatch(/^run-[a-f0-9]{14}$/);
    expect(run.configurationVersionId).toMatch(
      /^cv-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
    );
    expect(run.message).toBe("Update Terraform");
    expect(run.createdBy).toBeNull();
    const capsule = await db.query.runProvenanceCapsules.findFirst({
      where: eq(runProvenanceCapsules.runId, run.id),
    });
    expect(capsule?.publicManifest).toMatchObject({
      configuration: { commitSha: pushPayload.after, source: "github" },
      runId: run.id,
    });
    const runResponse = await app.handle(
      new Request(`http://127.0.0.1/api/v2/runs/${run.id}`, {
        headers: { Authorization: `Bearer ${authToken}` },
      }),
    );
    const runDocument = (await runResponse.json()) as {
      data: { attributes: Record<string, unknown> };
    };
    expect(runDocument.data.attributes).toMatchObject({
      "triggered-by": "octocat",
      "triggered-by-avatar-url": expect.stringMatching(/^\/api\/v2\/avatars\/[0-9a-f]{64}$/),
    });
    expect(runDocument.data.attributes["provenance"]).toMatchObject({
      "schema-version": 1,
      "manifest-url": `/api/v2/runs/${run.id}/provenance`,
    });
    const eventResponse = await app.handle(
      new Request(`http://127.0.0.1/api/v2/runs/${run.id}/run-events`, {
        headers: { Authorization: `Bearer ${authToken}` },
      }),
    );
    const eventDocument = (await eventResponse.json()) as {
      data: { attributes: Record<string, unknown> }[];
    };
    expect(eventDocument.data[0]?.attributes).toMatchObject({
      "actor-username": "octocat",
      "actor-avatar-url": expect.stringMatching(/^\/api\/v2\/avatars\/[0-9a-f]{64}$/),
    });
    expect(tarballRequests).toHaveLength(1);
    await db.update(runs).set({ status: "errored" }).where(eq(runs.id, run.id));
    await reportRunVcsStatus(run.id, "errored");
    expect(commitStatuses).toMatchObject([
      { context: "terrence", state: "pending" },
      { context: "terrence", state: "failure" },
    ]);
  });

  test("disabling aggregation reports status in the workspace context", async () => {
    await db.update(organizations).set({ aggregatedCommitStatusEnabled: false }).where(eq(organizations.id, orgId));
    await sendWebhook("push", pushPayload);
    expect(commitStatuses).toMatchObject([{ context: "terrence/webhook-ws", state: "pending" }]);
  });

  // Regression: 43ff209 587eb9a
  for (const action of ["opened", "reopened"]) {
    test(`${action} pull requests require matching repository IDs and plan the head against the target branch`, async () => {
      const outbound = pullRequestPayload(action);
      outbound.pull_request.head.ref = "main";
      outbound.pull_request.base.ref = "release";
      for (const payload of [
        outbound,
        pullRequestPayload(action, null),
        pullRequestPayload(action, 999),
        pullRequestPayload(action, 123, 999),
        pullRequestPayload(action, 999, 999),
      ]) {
        await handleGithubWebhook("pull_request", payload);
      }
      expect(await waitForVcsStatusReports(2000)).toBeTrue();
      expect(await workspaceRuns()).toHaveLength(0);
      expect(pullRequestFileRequests).toBe(0);
      expect(tarballRequests).toHaveLength(0);
      expect(commitStatuses).toHaveLength(0);

      paginatePullRequestFiles = true;
      const payload = pullRequestPayload(action);
      await sendWebhook("pull_request", payload);
      expect(pullRequestFileRequests).toBe(2);
      expect(await workspaceRuns()).toMatchObject([{ planOnly: true }]);
      expect(tarballRequests).toHaveLength(1);
      expect(tarballRequests[0]?.url).toEndWith(`/tarball/${payload.pull_request.head.sha}`);
      expect(
        await db.query.configurationVersions.findMany({ where: eq(configurationVersions.workspaceId, workspaceId) }),
      ).toMatchObject([
        {
          speculative: true,
          ingressAttributes: { branch: "feature/network", pullRequestNumber: 42, trustedPullRequest: true },
        },
      ]);
    });
  }

  test("can pass unaffected pull requests when non-aggregated statuses are enabled", async () => {
    await db
      .update(organizations)
      .set({
        aggregatedCommitStatusEnabled: false,
        sendPassingStatusesForUntriggeredSpeculativePlans: true,
      })
      .where(eq(organizations.id, orgId));
    await db
      .update(workspaces)
      .set({ triggerPrefixes: ["infra/"] })
      .where(eq(workspaces.id, workspaceId));
    await sendWebhook("pull_request", pullRequestPayload());
    expect(await workspaceRuns()).toHaveLength(0);
    expect(commitStatuses.find((status) => status["state"] === "success")).toMatchObject({
      state: "success",
    });
  });

  // Regression: 1e02449
  test("only matching branches run as a repository changes its default and recovers from an outage", async () => {
    await db.insert(workspaces).values({
      id: secondWorkspaceId,
      orgId,
      name: "follows-default",
      vcsRepo: { identifier: pushPayload.repository.full_name, githubAppInstallationId: installationId },
      fileTriggersEnabled: true,
      triggerPrefixes: ["src/"],
      queueAllRuns: true,
    });
    // Finish far enough in the past for the final entry to expire before restoring real time.
    const start = Date.now() - 200_000;
    async function pushAt(elapsed: number, branch: string, lookups: number, ...targets: string[]) {
      setSystemTime(start + elapsed);
      const downloads = tarballRequests.length;
      await handleGithubWebhook("push", {
        ...pushPayload,
        ref: `refs/heads/${branch}`,
        after: elapsed.toString(16).padStart(40, "a"),
      });
      expect(await waitForVcsStatusReports(2000)).toBeTrue();
      expect(defaultBranchRequests).toBe(lookups);
      expect(tarballRequests).toHaveLength(downloads + (targets.length > 0 ? 1 : 0));
      const created = await db
        .select({
          workspace: runs.workspaceId,
          planOnly: runs.planOnly,
          configuration: configurationVersions.status,
        })
        .from(runs)
        .leftJoin(configurationVersions, eq(configurationVersions.id, runs.configurationVersionId))
        .where(and(inArray(runs.workspaceId, [workspaceId, secondWorkspaceId]), eq(runs.createdAt, start + elapsed)))
        .orderBy(runs.workspaceId);
      expect(created).toEqual(targets.map((workspace) => ({ workspace, planOnly: false, configuration: "uploaded" })));
    }
    try {
      await pushAt(0, "main/feature", 1);
      await pushAt(1, "main", 1, workspaceId, secondWorkspaceId);
      defaultBranchResponse = "release/v2";
      await pushAt(59_999, "release/v2", 1);
      await pushAt(60_000, "release/v2", 2, secondWorkspaceId);
      await pushAt(60_001, "release/v2-hotfix", 2);

      defaultBranchResponse = undefined;
      await pushAt(120_000, "release/v2", 3);
      defaultBranchResponse = "release/v2";
      await pushAt(124_999, "main", 3, workspaceId);
      await pushAt(125_000, "release/v2", 4, secondWorkspaceId);
    } finally {
      setSystemTime();
    }
  });

  test("tag-only triggers accept matching releases regardless of which files changed", async () => {
    await db
      .update(workspaces)
      .set({ vcsRepo: { ...githubRepo, tagsRegex: "^v\\d+\\.\\d+\\.\\d+$" } })
      .where(eq(workspaces.id, workspaceId));
    await sendWebhook("push", pushPayload);
    await sendWebhook("push", { ...pushPayload, ref: "refs/tags/preview" });
    expect(await workspaceRuns()).toHaveLength(0);
    expect(tarballRequests).toHaveLength(0);

    for (const [tag, commits] of [
      ["v1.2.3", [{ modified: ["docs/readme.md"] }]],
      ["v2.3.4", []],
    ] as const) {
      await sendWebhook("push", { ...pushPayload, ref: `refs/tags/${tag}`, commits });
    }
    const configurations = await db.query.configurationVersions.findMany({
      where: eq(configurationVersions.workspaceId, workspaceId),
      columns: { ingressAttributes: true },
    });
    expect(configurations.map(({ ingressAttributes }) => ingressAttributes?.tag).sort()).toEqual(["v1.2.3", "v2.3.4"]);
    for (const { ingressAttributes } of configurations) expect(ingressAttributes?.branch).toBeUndefined();
    expect(await workspaceRuns()).toMatchObject([
      { planOnly: false, message: "Update Terraform" },
      { planOnly: false, message: "Update Terraform" },
    ]);
    expect(tarballRequests).toHaveLength(2);
  });

  test("an invalid tag pattern cannot create a run", async () => {
    await db
      .update(workspaces)
      .set({ vcsRepo: { ...githubRepo, tagsRegex: "[" } })
      .where(eq(workspaces.id, workspaceId));
    await sendWebhook("push", { ...pushPayload, ref: "refs/tags/v1.2.3" });
    expect(await workspaceRuns()).toHaveLength(0);
  });

  test("empty commits and changes outside the trigger directory create no run or configuration", async () => {
    await sendWebhook("push", { ...pushPayload, commits: [{ modified: ["src-sibling/main.tf", "docs/readme.md"] }] });
    await sendWebhook("push", {
      ...pushPayload,
      commits: [{ added: [], modified: [], removed: [] }],
    });
    expect(await workspaceRuns()).toHaveLength(0);
    expect(
      await db.query.configurationVersions.findFirst({ where: eq(configurationVersions.workspaceId, workspaceId) }),
    ).toBeUndefined();
    expect(tarballRequests).toHaveLength(0);
    expect(commitStatuses).toHaveLength(0);
  });

  test("trigger patterns use repository-root glob matching", async () => {
    await db
      .update(workspaces)
      .set({ triggerPatterns: ["/**/networking/*.tf"] })
      .where(eq(workspaces.id, workspaceId));
    await sendWebhook("push", {
      ...pushPayload,
      commits: [{ modified: ["environments/dev/networking/main.tf"] }],
    });
    const runList = await workspaceRuns();
    expect(runList).toHaveLength(1);
  });

  test("disabled speculative runs create no pull request run", async () => {
    await db
      .update(workspaces)
      .set({ speculativeEnabled: false, queueAllRuns: true })
      .where(eq(workspaces.id, workspaceId));
    await sendWebhook("pull_request", pullRequestPayload());
    expect(await workspaceRuns()).toHaveLength(0);
  });

  test("duplicate delivery IDs create only one run", async () => {
    await sendWebhook("push", pushPayload, 2);
    const runList = await workspaceRuns();
    expect(runList).toHaveLength(1);
    expect(tarballRequests).toHaveLength(1);
    expect(commitStatuses).toHaveLength(1);
  });

  // Regression: 0e4e9b8 5dc9b22 8ae7c9a
  test("aggregates same-commit runs across distinct GitHub installations", async () => {
    await db.insert(githubAppInstallations).values({
      id: secondaryInstallationId,
      orgId,
      name: "webhook-install-2",
      installationId: 67891,
    });
    await db.insert(workspaces).values({
      id: secondWorkspaceId,
      orgId,
      name: "webhook-ws-2",
      vcsRepo: { ...githubRepo, githubAppInstallationId: secondaryInstallationId },
      fileTriggersEnabled: true,
      triggerPrefixes: ["src/"],
      queueAllRuns: true,
    });

    await sendWebhook("push", pushPayload);
    await sendWebhook("push", { ...pushPayload, installation: { id: 67891 } });
    const matchingRuns = await db.query.runs.findMany({
      where: inArray(runs.workspaceId, [workspaceId, secondWorkspaceId]),
    });
    expect(matchingRuns).toHaveLength(2);
    expect(tarballRequests.map((request) => request.authorization).sort()).toEqual([
      "Bearer secondary-token",
      "Bearer test-token",
    ]);
    const primaryRun = matchingRuns.find((run): boolean => run.workspaceId === workspaceId);
    const secondaryRun = matchingRuns.find((run): boolean => run.workspaceId === secondWorkspaceId);
    expect(primaryRun).toBeDefined();
    expect(secondaryRun).toBeDefined();
    if (primaryRun === undefined || secondaryRun === undefined) return;

    // Keep an older failed attempt and a *newer* failure on an unrelated
    // revision. Neither may displace the selected commit's latest attempt.
    await db.update(runs).set({ status: "errored" }).where(eq(runs.id, primaryRun.id));
    await db.update(runs).set({ status: "applied" }).where(eq(runs.id, secondaryRun.id));
    await db.insert(configurationVersions).values({
      id: "cv-other-revision",
      workspaceId,
      source: "github",
      ingressAttributes: { commitSha: "f".repeat(40) },
    });
    await db.insert(runs).values([
      {
        id: "run-other",
        workspaceId,
        configurationVersionId: "cv-other-revision",
        status: "errored",
        createdAt: primaryRun.createdAt + 3,
      },
      {
        id: "run-a",
        workspaceId,
        configurationVersionId: primaryRun.configurationVersionId,
        status: "errored",
        createdAt: primaryRun.createdAt + 1,
      },
      {
        id: "run-z",
        workspaceId,
        configurationVersionId: primaryRun.configurationVersionId,
        status: "pending",
        createdAt: primaryRun.createdAt + 2,
      },
    ]);
    // The applied attempt shares a timestamp with run-a. The higher ID wins that tie.
    for (const [status, state] of [
      ["errored", "failure"],
      ["discarded", "failure"],
      ["canceled", "failure"],
      ["force_canceled", "failure"],
      ["planning", "pending"],
      ["applied", "success"],
      ["planned_and_finished", "success"],
    ] as const) {
      await db
        .update(runs)
        .set({ status, createdAt: primaryRun.createdAt + (status === "applied" ? 1 : 2) })
        .where(eq(runs.id, "run-z"));
      commitStatuses.length = 0;
      await reportRunVcsStatus(secondaryRun.id, "applied");
      expect(commitStatuses).toMatchObject([
        {
          state,
          context: "terrence",
          description: `2 workspace runs: ${state}`,
        },
      ]);
    }
  });

  test("does not route a GitHub event to a non-GitHub workspace with the same identifier", async () => {
    await db.insert(oauthClients).values({
      id: crossProviderClientId,
      orgId,
      name: "cross-provider-gitlab",
      serviceProvider: "gitlab",
      apiUrl: "https://gitlab.example/api/v4",
      httpUrl: "https://gitlab.example",
      key: "test-key",
      secret: "test-secret",
    });
    await db.insert(oauthTokens).values({
      id: crossProviderTokenId,
      oauthClientId: crossProviderClientId,
      token: "cross-provider-token",
      createdAt: Date.now(),
    });
    await db.insert(workspaces).values({
      id: crossProviderWorkspaceId,
      orgId,
      name: "cross-provider-workspace",
      vcsRepo: { identifier: "hashicorp/terraform", branch: "main", oauthTokenId: crossProviderTokenId },
      fileTriggersEnabled: true,
      triggerPrefixes: ["src/"],
      queueAllRuns: true,
    });

    await sendWebhook("push", pushPayload);
    const githubRun = await db.query.runs.findFirst({ where: eq(runs.workspaceId, workspaceId) });
    expect(githubRun).toBeDefined();
    if (githubRun === undefined) return;
    await db.insert(configurationVersions).values({
      id: crossProviderConfigurationId,
      workspaceId: crossProviderWorkspaceId,
      status: "uploaded",
      source: "gitlab",
      ingressAttributes: { commitSha: pushPayload.after },
    });
    await db.insert(runs).values({
      id: crossProviderRunId,
      workspaceId: crossProviderWorkspaceId,
      configurationVersionId: crossProviderConfigurationId,
      status: "applied",
      createdAt: Date.now(),
    });
    await db.update(runs).set({ status: "applied" }).where(eq(runs.id, githubRun.id));
    commitStatuses.length = 0;
    await reportRunVcsStatus(githubRun.id, "applied");

    expect(commitStatuses.at(-1)).toMatchObject({
      state: "success",
      context: "terrence",
      description: "1 workspace run: success",
    });
    expect(await db.query.runs.findMany({ where: eq(runs.workspaceId, crossProviderWorkspaceId) })).toHaveLength(1);
    expect(tarballRequests).toHaveLength(1);
  });

  test("does not route a GitHub event to the same repository on another GitHub host", async () => {
    await db.insert(oauthClients).values({
      id: crossHostClientId,
      orgId,
      name: "cross-host-github",
      serviceProvider: "github",
      apiUrl: "https://github-enterprise.example/api/v3",
    });
    await db.insert(oauthTokens).values({
      id: crossHostTokenId,
      oauthClientId: crossHostClientId,
      token: "unused-cross-host-token",
    });
    await db.insert(workspaces).values({
      id: crossHostWorkspaceId,
      orgId,
      name: "cross-host-workspace",
      vcsRepo: { identifier: "hashicorp/terraform", branch: "main", oauthTokenId: crossHostTokenId },
      fileTriggersEnabled: true,
      triggerPrefixes: ["src/"],
      queueAllRuns: true,
    });

    await sendWebhook("push", pushPayload);

    expect(await workspaceRuns()).toHaveLength(1);
    expect(await db.query.runs.findMany({ where: eq(runs.workspaceId, crossHostWorkspaceId) })).toHaveLength(0);
  });

  test("uses the configured GitHub Enterprise API URL", async () => {
    const enterpriseApiUrl = "https://github-enterprise.example/api/v3";
    const previousApiUrl = process.env["GITHUB_APP_API_URL"];
    process.env["GITHUB_APP_API_URL"] = enterpriseApiUrl;
    try {
      await sendWebhook("push", {
        ...pushPayload,
        repository: {
          ...pushPayload.repository,
          clone_url: "https://github-enterprise.example/hashicorp/terraform.git",
        },
      });
      expect(tarballRequests).toHaveLength(1);
      expect(tarballRequests[0]?.url).toBe(
        `${enterpriseApiUrl}/repos/hashicorp/terraform/tarball/${pushPayload.after}`,
      );
      expect(tarballRequests[0]?.authorization).toBe("Bearer test-token");
    } finally {
      if (previousApiUrl === undefined) delete process.env["GITHUB_APP_API_URL"];
      else process.env["GITHUB_APP_API_URL"] = previousApiUrl;
    }
  });

  test("follows one archive redirect and strips credentials across origins", async () => {
    redirectTarball = true;
    await sendWebhook("push", pushPayload);

    expect(tarballRequests).toHaveLength(1);
    expect(tarballRequests[0]?.authorization).toBe("Bearer test-token");
    expect(redirectedTarballRequests).toHaveLength(1);
    expect(redirectedTarballRequests[0]?.authorization).toBeNull();
  });

  test("missing token leaves the run and marks its configuration version errored", async () => {
    const privateKey = process.env["GITHUB_APP_PRIVATE_KEY"];
    process.env["GITHUB_APP_PRIVATE_KEY"] = "";
    try {
      await sendWebhook("push", pushPayload);
      const run = (await workspaceRuns())[0];
      expect(run).toBeDefined();
      const configurationVersion = await db.query.configurationVersions.findFirst({
        where: eq(configurationVersions.id, run?.configurationVersionId ?? ""),
      });
      expect(configurationVersion?.status).toBe("errored");
      expect(tarballRequests).toHaveLength(0);
    } finally {
      process.env["GITHUB_APP_PRIVATE_KEY"] = privateKey;
    }
  });

  test("scopes a GitHub App delivery to its installation organization", async () => {
    await db.insert(organizations).values({ id: crossOrgId, name: `cross-org-scoped-${Date.now()}` });
    await db.insert(workspaces).values({
      id: secondWorkspaceId,
      orgId: crossOrgId,
      name: "cross-org-scoped-workspace",
      vcsRepo: githubRepo,
      fileTriggersEnabled: true,
      triggerPrefixes: ["src/"],
      queueAllRuns: true,
    });
    await sendWebhook("push", { ...pushPayload, installation: { id: 12345 } });

    expect(await workspaceRuns()).toHaveLength(1);
    expect(await db.query.runs.findMany({ where: eq(runs.workspaceId, secondWorkspaceId) })).toHaveLength(0);
  });
});
