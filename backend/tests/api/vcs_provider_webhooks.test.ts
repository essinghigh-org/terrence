import { createHmac } from "node:crypto";
import { beforeAll, afterEach, afterAll, describe, expect, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";
import * as fc from "fast-check";
import { app } from "../../src/app";
import { db } from "../../src/db";
import {
  configurationVersions,
  auditLogs,
  githubWebhookDeliveries,
  oauthClients,
  oauthTokens,
  organizations,
  runs,
  runProvenanceCapsules,
  workspaces,
} from "../../src/db/schema";
import { encryptSecret } from "../../src/lib/secrets";
import { setExternalUrlTransportForTests } from "../../src/lib/url-safety";
import {
  handleBitbucketWebhook,
  refetchConfigurationVersion,
  reportRunVcsStatus,
  waitForVcsStatusReports,
} from "../../src/lib/webhooks";

const orgId = "org-provider-webhooks";
const gitlabWorkspaceId = "ws-provider-gitlab";
const bitbucketWorkspaceId = "ws-provider-bitbucket";
const bitbucketReleaseWorkspaceId = "ws-provider-bitbucket-release";
const bitbucketTagWorkspaceId = "ws-provider-bitbucket-tag";
const gitlabTokenId = "ot-provider-gitlab";
const bitbucketTokenId = "ot-provider-bitbucket";
const originalGitlabSecret = process.env["GITLAB_WEBHOOK_SECRET"];
const originalBitbucketSecret = process.env["BITBUCKET_WEBHOOK_SECRET"];
const workspaceIds = [gitlabWorkspaceId, bitbucketWorkspaceId, bitbucketReleaseWorkspaceId, bitbucketTagWorkspaceId];
const requests: { authorization: string | null; url: string; body?: string }[] = [];
const reports: string[] = [];
let holdBitbucket: Promise<void> | undefined;
let reported = Promise.withResolvers<undefined>();

const gitlabPayload = {
  object_kind: "push",
  ref: "refs/heads/main",
  checkout_sha: "1234567890abcdef1234567890abcdef12345678",
  user_username: "gitlab-user",
  project: {
    path_with_namespace: "platform/infrastructure",
    git_http_url: "https://gitlab.example/platform/infrastructure.git",
    web_url: "https://gitlab.example/platform/infrastructure",
  },
  commits: [
    {
      id: "1234567890abcdef1234567890abcdef12345678",
      message: "Update infrastructure",
      url: "https://gitlab.example/platform/infrastructure/-/commit/1234567890abcdef1234567890abcdef12345678",
      added: ["main.tf"],
      modified: [],
      removed: [],
    },
  ],
};

const bitbucketPayload = {
  actor: { nickname: "bitbucket-user" },
  repository: {
    full_name: "platform/infrastructure",
    links: {
      clone: [{ name: "https", href: "https://bitbucket.org/platform/infrastructure.git" }],
    },
  },
  push: {
    changes: [
      {
        new: {
          type: "branch",
          name: "main",
          target: {
            hash: "abcdef1234567890abcdef1234567890abcdef12",
            message: "Update infrastructure",
            links: {
              html: {
                href: "https://bitbucket.org/platform/infrastructure/commits/abcdef1234567890abcdef1234567890abcdef12",
              },
            },
          },
        },
      },
    ],
  },
};

function configuration(workspaceId: string) {
  return db.query.configurationVersions.findFirst({ where: eq(configurationVersions.workspaceId, workspaceId) });
}

type Provider = "gitlab" | "bitbucket";
function deliver(provider: Provider, body: string, headers: Readonly<Record<string, string>> = {}) {
  const authentication: Record<string, string> =
    provider === "gitlab"
      ? { "x-gitlab-event": "Push Hook", "x-gitlab-token": "gitlab-secret" }
      : { "x-event-key": "repo:push", "x-hub-signature": bitbucketSignature(body) };
  return app.handle(
    new Request(`http://127.0.0.1/api/webhooks/${provider}`, {
      method: "POST",
      headers: { "Content-Type": "application/vnd.api+json", ...authentication, ...headers },
      body,
    }),
  );
}

function bitbucketSignature(rawBody: string): string {
  return `sha256=${createHmac("sha256", "bitbucket-secret").update(rawBody).digest("hex")}`;
}

describe("GitLab and Bitbucket webhooks", () => {
  beforeAll(async () => {
    process.env["GITLAB_WEBHOOK_SECRET"] = "gitlab-secret";
    process.env["BITBUCKET_WEBHOOK_SECRET"] = "bitbucket-secret";
    setExternalUrlTransportForTests(async ({ url }, { headers, body }) => {
      const authorization = new Headers(headers).get("authorization");
      requests.push({ url, authorization, ...(body === undefined ? {} : { body }) });
      if (body !== undefined && url.includes("/statuses/")) {
        const bitbucket = url.endsWith("/statuses/build");
        if (bitbucket && holdBitbucket !== undefined) {
          const gate = holdBitbucket;
          holdBitbucket = undefined;
          await gate;
        }
        const state = bitbucket
          ? (JSON.parse(body) as { state: string }).state
          : new URLSearchParams(body).get("state");
        reports.push(state ?? "");
        reported.resolve(undefined);
        reported = Promise.withResolvers<undefined>();
      }
      return new Response(new Uint8Array([1, 2, 3]));
    });

    await db.delete(organizations).where(eq(organizations.id, orgId));
    await db.insert(organizations).values({ id: orgId, name: "provider-webhooks" });
    await db.insert(oauthClients).values([
      {
        id: "oc-provider-gitlab",
        orgId,
        name: "GitLab",
        serviceProvider: "gitlab",
        apiUrl: "https://gitlab.example/api/v4",
      },
      {
        id: "oc-provider-bitbucket",
        orgId,
        name: "Bitbucket",
        serviceProvider: "bitbucket",
      },
    ]);
    await db.insert(oauthTokens).values([
      {
        id: gitlabTokenId,
        oauthClientId: "oc-provider-gitlab",
        token: await encryptSecret("gitlab-token"),
      },
      {
        id: bitbucketTokenId,
        oauthClientId: "oc-provider-bitbucket",
        token: await encryptSecret("bitbucket-token"),
      },
    ]);
    await db.insert(workspaces).values([
      {
        id: gitlabWorkspaceId,
        orgId,
        name: "gitlab-workspace",
        vcsRepo: {
          identifier: "platform/infrastructure",
          branch: "main",
          oauthTokenId: gitlabTokenId,
        },
        queueAllRuns: true,
      },
      {
        id: bitbucketWorkspaceId,
        orgId,
        name: "bitbucket-workspace",
        vcsRepo: {
          identifier: "platform/infrastructure",
          branch: "main",
          oauthTokenId: bitbucketTokenId,
        },
        queueAllRuns: true,
      },
      {
        id: bitbucketReleaseWorkspaceId,
        orgId,
        name: "bitbucket-release-workspace",
        vcsRepo: {
          identifier: "platform/infrastructure",
          branch: "release",
          oauthTokenId: bitbucketTokenId,
        },
        queueAllRuns: true,
      },
      {
        id: bitbucketTagWorkspaceId,
        orgId,
        name: "bitbucket-tag-workspace",
        vcsRepo: {
          identifier: "platform/infrastructure",
          tagsRegex: "^v\\d+\\.\\d+\\.\\d+$",
          oauthTokenId: bitbucketTokenId,
        },
        queueAllRuns: true,
      },
    ]);
  });

  afterEach(async () => {
    holdBitbucket = undefined;
    expect(await waitForVcsStatusReports(2000)).toBeTrue();
    await db.delete(runs).where(inArray(runs.workspaceId, workspaceIds));
    await db.delete(configurationVersions).where(inArray(configurationVersions.workspaceId, workspaceIds));
    requests.length = 0;
    reports.length = 0;
  });

  afterAll(async () => {
    setExternalUrlTransportForTests(undefined);
    if (originalGitlabSecret === undefined) delete process.env["GITLAB_WEBHOOK_SECRET"];
    else process.env["GITLAB_WEBHOOK_SECRET"] = originalGitlabSecret;
    if (originalBitbucketSecret === undefined) delete process.env["BITBUCKET_WEBHOOK_SECRET"];
    else process.env["BITBUCKET_WEBHOOK_SECRET"] = originalBitbucketSecret;
    await db.delete(organizations).where(eq(organizations.id, orgId));
  });

  test("validates GitLab token, parses a push, queues a run, and downloads configuration", async () => {
    expect((await deliver("gitlab", JSON.stringify(gitlabPayload))).status).toBe(200);
    const version = await configuration(gitlabWorkspaceId);
    const run = await db.query.runs.findFirst({ where: eq(runs.workspaceId, gitlabWorkspaceId) });
    expect(version).toMatchObject({
      source: "gitlab",
      status: "uploaded",
      ingressAttributes: {
        branch: "main",
        commitSha: gitlabPayload.checkout_sha,
        senderUsername: "gitlab-user",
      },
    });
    expect(run?.planOnly).toBe(false);
    if (run === undefined || version === undefined) throw new Error("Expected GitLab run and configuration version");
    const capsule = await db.query.runProvenanceCapsules.findFirst({
      where: eq(runProvenanceCapsules.runId, run.id),
    });
    expect(capsule?.publicManifest).toMatchObject({
      configuration: { commitSha: gitlabPayload.checkout_sha, source: "gitlab" },
    });
    const runCreatedEvent = await db.query.auditLogs.findFirst({
      where: and(eq(auditLogs.resourceType, "runs"), eq(auditLogs.resourceId, run.id)),
    });
    expect(runCreatedEvent?.details).toMatchObject({
      source: "gitlab",
      triggerReason: "push",
      workspaceId: gitlabWorkspaceId,
    });
    expect(requests).toContainEqual({
      authorization: "Bearer gitlab-token",
      url: `https://gitlab.example/api/v4/projects/platform%2Finfrastructure/repository/archive.tar.gz?sha=${gitlabPayload.checkout_sha}`,
    });
    await reportRunVcsStatus(run.id, "applied");
    expect(reports).toEqual(["pending", "success"]);
    const posted = requests.filter(({ url }) => url.endsWith(`/statuses/${gitlabPayload.checkout_sha}`));
    expect(posted.map(({ body }) => new URLSearchParams(body).get("state"))).toEqual(["pending", "success"]);

    await db
      .update(configurationVersions)
      .set({ archivePath: null, status: "archived" })
      .where(eq(configurationVersions.id, version.id));
    expect(await refetchConfigurationVersion(version.id)).toBe(true);
    expect(
      (
        await db.query.configurationVersions.findFirst({
          where: eq(configurationVersions.id, version.id),
        })
      )?.status,
    ).toBe("uploaded");
  });

  test("Bitbucket PR admission requires matching source and destination repository UUIDs", async () => {
    const repositoryId = "{fixture-repository}";
    for (const sourceId of ["{other-repository}", undefined, repositoryId]) {
      const payload = {
        actor: bitbucketPayload.actor,
        repository: { ...bitbucketPayload.repository, uuid: repositoryId },
        pullrequest: {
          id: 7,
          title: "Fixture change",
          source: { repository: { uuid: sourceId }, branch: { name: "feature" }, commit: { hash: "a".repeat(40) } },
          destination: { repository: { uuid: repositoryId }, branch: { name: "main" } },
          links: { html: { href: "https://bitbucket.org/platform/infrastructure/pull-requests/7" } },
        },
      };
      expect(
        (await deliver("bitbucket", JSON.stringify(payload), { "x-event-key": "pullrequest:created" })).status,
      ).toBe(200);
      const created = await db.query.runs.findMany({ where: eq(runs.workspaceId, bitbucketWorkspaceId) });
      if (sourceId === repositoryId) {
        expect(created).toMatchObject([{ planOnly: true }]);
        expect(await configuration(bitbucketWorkspaceId)).toMatchObject({
          id: created[0]?.configurationVersionId,
          ingressAttributes: { trustedPullRequest: true },
        });
        expect(await waitForVcsStatusReports(2000)).toBeTrue();
        expect(reports).toEqual(["INPROGRESS"]);
      } else {
        expect(created).toHaveLength(0);
        expect(requests).toHaveLength(0);
      }
    }
  });

  // Regression: 9f8d7e3 fa95d43
  test("retries of each provider delivery produce one run with the original commit provenance", async () => {
    await fc.assert(
      fc.asyncProperty(fc.uuid(), fc.integer({ min: 2, max: 4 }), async (uuid, copies) => {
        for (const provider of ["gitlab", "bitbucket"] as const) {
          const delivery = eq(githubWebhookDeliveries.id, `${provider}:${uuid}`);
          await db.delete(githubWebhookDeliveries).where(delivery);
          const workspaceId = provider === "gitlab" ? gitlabWorkspaceId : bitbucketWorkspaceId;
          const body = JSON.stringify(provider === "gitlab" ? gitlabPayload : bitbucketPayload);
          const header = provider === "gitlab" ? "x-gitlab-event-uuid" : "x-request-uuid";
          const send = async () => {
            expect((await deliver(provider, body, { [header]: uuid })).status).toBe(200);
          };
          const start = reports.length;
          const deliveries = () =>
            db.query.runs.findMany({ columns: { id: true }, where: eq(runs.workspaceId, workspaceId) });
          const before = new Set((await deliveries()).map(({ id }) => id));
          await Promise.all(Array.from({ length: copies }, send));
          await send();
          expect((await db.query.githubWebhookDeliveries.findFirst({ where: delivery }))?.status).toBe("processed");
          const created = (await deliveries()).filter(({ id }) => !before.has(id));
          expect(created).toHaveLength(1);
          expect(await waitForVcsStatusReports(2000)).toBeTrue();
          expect(reports.slice(start)).toEqual([provider === "gitlab" ? "pending" : "INPROGRESS"]);
          const capsule = await db.query.runProvenanceCapsules.findFirst({
            where: eq(runProvenanceCapsules.runId, created[0]!.id),
          });
          const commitSha =
            provider === "gitlab" ? gitlabPayload.checkout_sha : bitbucketPayload.push.changes[0]!.new.target.hash;
          expect(capsule?.publicManifest).toMatchObject({ configuration: { source: provider, commitSha } });
        }
      }),
      { seed: 196, numRuns: 4 },
    );
  });

  test("a failed inline delivery can be retried with the same provider UUID", async () => {
    const send = (changes: readonly unknown[]) =>
      deliver("bitbucket", JSON.stringify({ ...bitbucketPayload, push: { changes } }), {
        "x-request-uuid": "retry-oversized",
      });
    expect((await send(Array.from({ length: 33 }, () => ({})))).ok).toBe(false);
    expect(
      (
        await db.query.githubWebhookDeliveries.findFirst({
          where: eq(githubWebhookDeliveries.id, "bitbucket:retry-oversized"),
        })
      )?.status,
    ).toBe("queued");
    expect(requests).toHaveLength(0);
    expect((await send(bitbucketPayload.push.changes)).status).toBe(200);
    expect(await waitForVcsStatusReports(2000)).toBeTrue();
    expect(await db.query.runs.findMany({ where: eq(runs.workspaceId, bitbucketWorkspaceId) })).toHaveLength(1);
  });

  test("empty-commit GitLab push creates no run", async () => {
    const rawBody = JSON.stringify({
      ...gitlabPayload,
      commits: [
        {
          id: gitlabPayload.checkout_sha,
          message: "trigger workflows",
          url: `https://gitlab.example/platform/infrastructure/-/commit/${gitlabPayload.checkout_sha}`,
          added: [],
          modified: [],
          removed: [],
        },
      ],
    });
    expect((await deliver("gitlab", rawBody, { "x-gitlab-event-uuid": "empty-commit" })).status).toBe(200);
    expect(
      (
        await db.query.githubWebhookDeliveries.findFirst({
          where: eq(githubWebhookDeliveries.id, "gitlab:empty-commit"),
        })
      )?.status,
    ).toBe("processed");
    expect(await db.query.runs.findMany({ where: eq(runs.workspaceId, gitlabWorkspaceId) })).toHaveLength(0);
    expect(
      await db.query.configurationVersions.findMany({
        where: eq(configurationVersions.workspaceId, gitlabWorkspaceId),
      }),
    ).toHaveLength(0);
    expect(requests).toHaveLength(0);
  });

  test("rejects a bad GitLab token and a Bitbucket signature for different JSON bytes before downloading", async () => {
    expect((await deliver("gitlab", JSON.stringify(gitlabPayload), { "x-gitlab-token": "wrong" })).status).toBe(401);
    const signature = bitbucketSignature(JSON.stringify(bitbucketPayload));
    expect(
      (await deliver("bitbucket", JSON.stringify(bitbucketPayload, null, 2), { "x-hub-signature": signature })).status,
    ).toBe(401);
    expect(await db.query.runs.findMany({ where: inArray(runs.workspaceId, workspaceIds) })).toHaveLength(0);
    expect(requests).toHaveLength(0);
  });

  test("a slow Bitbucket status cannot overwrite a finished run or delay a second run", async () => {
    // Sign exactly the bytes the provider supplied, including non-canonical whitespace.
    const blocked = Promise.withResolvers<undefined>();
    holdBitbucket = blocked.promise;
    let updates: Promise<void>[] = [];
    try {
      expect((await deliver("bitbucket", JSON.stringify(bitbucketPayload, null, 2))).status).toBe(200);
      const run = await db.query.runs.findFirst({ where: eq(runs.workspaceId, bitbucketWorkspaceId) });
      if (run === undefined) throw new Error("Bitbucket run missing");
      const sha = bitbucketPayload.push.changes[0]!.new.target.hash;
      expect(run.planOnly).toBe(false);
      expect(await configuration(bitbucketWorkspaceId)).toMatchObject({
        id: run.configurationVersionId,
        source: "bitbucket",
        status: "uploaded",
        ingressAttributes: { branch: "main", commitSha: sha, senderUsername: "bitbucket-user" },
      });
      expect(requests).toContainEqual({
        authorization: "Bearer bitbucket-token",
        url: `https://api.bitbucket.org/2.0/repositories/platform/infrastructure/src/${sha}.tar.gz`,
      });
      updates = ["fetching", "plan_queued", "planning", "errored"].map((status) => reportRunVcsStatus(run.id, status));
      expect((await deliver("gitlab", JSON.stringify(gitlabPayload))).status).toBe(200);
      if (reports.length === 0) await reported.promise;
      expect(reports).toEqual(["pending"]);
      expect(await waitForVcsStatusReports(1)).toBeFalse();
    } finally {
      blocked.resolve(undefined);
      await Promise.all(updates);
    }
    expect(await waitForVcsStatusReports(0)).toBeTrue();
    expect(reports).toEqual(["pending", "INPROGRESS", "FAILED"]);
    const posted = requests.filter(({ url }) => url.endsWith("/statuses/build"));
    expect(posted).toHaveLength(2);
    expect(posted[0]?.url).toEqual(posted[1]?.url);
  });

  // Regression: 9952f23
  test("rejects an oversized delivery before issuing source requests", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 33, max: 256 }), async (length) => {
        const payload = { ...bitbucketPayload, push: { changes: Array.from({ length }, () => ({})) } };
        const rejection = await handleBitbucketWebhook("repo:push", payload).catch((error: unknown) => error);
        expect(rejection).toBeInstanceOf(Error);
        expect((rejection as Error).message).toContain("ref changes");
        expect(requests).toHaveLength(0);
      }),
      { seed: 1011, examples: [[33]] },
    );
  });

  test("processes valid branch and tag changes in a multi-ref push", async () => {
    const mainSha = "1111111111111111111111111111111111111111";
    const releaseSha = mainSha;
    const tagSha = mainSha;
    const ignoredSha = "4444444444444444444444444444444444444444";
    const change = (type: string, name: string, sha: string): Record<string, unknown> => ({
      new: {
        type,
        name,
        target: {
          hash: sha,
          message: `Update ${name}`,
          links: { html: { href: `https://bitbucket.org/platform/infrastructure/commits/${sha}` } },
        },
      },
    });
    const payload = {
      ...bitbucketPayload,
      push: {
        changes: [
          change("bookmark", "ignored", ignoredSha),
          change("branch", "main", mainSha),
          change("branch", "release", releaseSha),
          change("tag", "v1.2.3", tagSha),
        ],
      },
    };
    expect((await deliver("bitbucket", JSON.stringify(payload))).status).toBe(200);
    expect(await waitForVcsStatusReports(2000)).toBeTrue();
    expect(reports).toEqual(["INPROGRESS", "INPROGRESS", "INPROGRESS"]);

    const [mainVersion, releaseVersion, tagVersion] = await Promise.all([
      configuration(bitbucketWorkspaceId),
      configuration(bitbucketReleaseWorkspaceId),
      configuration(bitbucketTagWorkspaceId),
    ]);
    expect(requests.filter((entry) => entry.url.endsWith(`${mainSha}.tar.gz`))).toHaveLength(1);
    if (!mainVersion?.archivePath || !releaseVersion?.archivePath || !tagVersion?.archivePath)
      throw new Error("Expected all revision archives");
    const { stat, unlink } = await import("node:fs/promises");
    const files = await Promise.all(
      [mainVersion.archivePath, releaseVersion.archivePath, tagVersion.archivePath].map((path) => stat(path)),
    );
    expect(new Set(files.map((file) => file.ino)).size).toBe(1);
    await unlink(mainVersion.archivePath);
    expect(await Bun.file(releaseVersion.archivePath).exists()).toBeTrue();
    expect(mainVersion).toMatchObject({ ingressAttributes: { branch: "main", commitSha: mainSha } });
    expect(releaseVersion).toMatchObject({ ingressAttributes: { branch: "release", commitSha: releaseSha } });
    expect(tagVersion).toMatchObject({ ingressAttributes: { tag: "v1.2.3", commitSha: tagSha } });
    expect(await db.query.runs.findMany({ where: eq(runs.workspaceId, bitbucketWorkspaceId) })).toHaveLength(1);
    expect(await db.query.runs.findMany({ where: eq(runs.workspaceId, bitbucketReleaseWorkspaceId) })).toHaveLength(1);
    expect(await db.query.runs.findMany({ where: eq(runs.workspaceId, bitbucketTagWorkspaceId) })).toHaveLength(1);
  });
});
