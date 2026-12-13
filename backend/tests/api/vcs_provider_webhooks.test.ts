import { createHmac } from "node:crypto";
import { beforeAll, beforeEach, afterAll, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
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
import { handleBitbucketWebhook, refetchConfigurationVersion, reportRunVcsStatus } from "../../src/lib/webhooks";

const orgId = "org-provider-webhooks";
const gitlabWorkspaceId = "ws-provider-gitlab";
const bitbucketWorkspaceId = "ws-provider-bitbucket";
const bitbucketReleaseWorkspaceId = "ws-provider-bitbucket-release";
const bitbucketTagWorkspaceId = "ws-provider-bitbucket-tag";
const gitlabTokenId = "ot-provider-gitlab";
const bitbucketTokenId = "ot-provider-bitbucket";
const originalFetch = globalThis.fetch;
const originalGitlabSecret = process.env["GITLAB_WEBHOOK_SECRET"];
const originalBitbucketSecret = process.env["BITBUCKET_WEBHOOK_SECRET"];
const fetches: { authorization: string | null; url: string }[] = [];
const requestBodies: { body: string; url: string }[] = [];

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

async function waitForUploaded(workspaceId: string): Promise<typeof configurationVersions.$inferSelect | undefined> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const version = await db.query.configurationVersions.findFirst({
      where: eq(configurationVersions.workspaceId, workspaceId),
    });
    if (version?.status === "uploaded" || version?.status === "errored") return version;
    await Bun.sleep(10);
  }
  return db.query.configurationVersions.findFirst({
    where: eq(configurationVersions.workspaceId, workspaceId),
  });
}

function bitbucketSignature(rawBody: string): string {
  return `sha256=${createHmac("sha256", "bitbucket-secret").update(rawBody).digest("hex")}`;
}

describe("GitLab and Bitbucket webhooks", () => {
  beforeAll(async () => {
    process.env["GITLAB_WEBHOOK_SECRET"] = "gitlab-secret";
    process.env["BITBUCKET_WEBHOOK_SECRET"] = "bitbucket-secret";
    const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = input instanceof Request ? input.url : input.toString();
      const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
      fetches.push({ authorization: headers.get("authorization"), url });
      const body = init?.body;
      requestBodies.push({
        body: body instanceof URLSearchParams ? body.toString() : typeof body === "string" ? body : "",
        url,
      });
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    };
    setExternalUrlTransportForTests(async (target, init): Promise<Response> => {
      const requestInit: RequestInit = { method: init.method };
      if (init.headers !== undefined) requestInit.headers = init.headers;
      if (init.body !== undefined) requestInit.body = init.body;
      return mockFetch(target.url, requestInit);
    });
    globalThis.fetch = Object.assign(mockFetch, { preconnect: originalFetch.preconnect });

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

  beforeEach(async () => {
    fetches.length = 0;
    requestBodies.length = 0;
    await db.delete(runs).where(eq(runs.workspaceId, gitlabWorkspaceId));
    await db.delete(runs).where(eq(runs.workspaceId, bitbucketWorkspaceId));
    await db.delete(runs).where(eq(runs.workspaceId, bitbucketReleaseWorkspaceId));
    await db.delete(runs).where(eq(runs.workspaceId, bitbucketTagWorkspaceId));
    await db.delete(configurationVersions).where(eq(configurationVersions.workspaceId, gitlabWorkspaceId));
    await db.delete(configurationVersions).where(eq(configurationVersions.workspaceId, bitbucketWorkspaceId));
    await db.delete(configurationVersions).where(eq(configurationVersions.workspaceId, bitbucketReleaseWorkspaceId));
    await db.delete(configurationVersions).where(eq(configurationVersions.workspaceId, bitbucketTagWorkspaceId));
  });

  afterAll(() => {
    setExternalUrlTransportForTests(undefined);
    globalThis.fetch = originalFetch;
    process.env["GITLAB_WEBHOOK_SECRET"] = originalGitlabSecret;
    process.env["BITBUCKET_WEBHOOK_SECRET"] = originalBitbucketSecret;
  });

  test("validates GitLab token, parses a push, queues a run, and downloads configuration", async () => {
    const rawBody = JSON.stringify(gitlabPayload);
    const response = await app.handle(
      new Request("http://127.0.0.1/api/webhooks/gitlab", {
        method: "POST",
        headers: {
          "Content-Type": "application/vnd.api+json",
          "x-gitlab-event": "Push Hook",
          "x-gitlab-token": "gitlab-secret",
        },
        body: rawBody,
      }),
    );
    expect(response.status).toBe(200);
    const version = await waitForUploaded(gitlabWorkspaceId);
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
    expect(fetches).toContainEqual({
      authorization: "Bearer gitlab-token",
      url: `https://gitlab.example/api/v4/projects/platform%2Finfrastructure/repository/archive.tar.gz?sha=${gitlabPayload.checkout_sha}`,
    });
    await reportRunVcsStatus(run.id, "applied");
    expect(
      requestBodies.some(
        ({ body, url }): boolean =>
          url.includes(`/statuses/${gitlabPayload.checkout_sha}`) &&
          new URLSearchParams(body).get("state") === "success",
      ),
    ).toBe(true);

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
      await handleBitbucketWebhook("pullrequest:created", payload);
      const created = await db.query.runs.findMany({ where: eq(runs.workspaceId, bitbucketWorkspaceId) });
      expect(created).toHaveLength(sourceId === repositoryId ? 1 : 0);
      if (sourceId === repositoryId) {
        const configuration = await db.query.configurationVersions.findFirst({
          where: eq(configurationVersions.id, created[0]!.configurationVersionId!),
        });
        expect(configuration?.ingressAttributes?.trustedPullRequest).toBe(true);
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
          const headers =
            provider === "gitlab"
              ? { "x-gitlab-event": "Push Hook", "x-gitlab-token": "gitlab-secret", "x-gitlab-event-uuid": uuid }
              : { "x-event-key": "repo:push", "x-hub-signature": bitbucketSignature(body), "x-request-uuid": uuid };
          const send = async () => {
            const response = await app.handle(
              new Request(`http://127.0.0.1/api/webhooks/${provider}`, {
                method: "POST",
                headers: { "Content-Type": "application/vnd.api+json", ...headers },
                body,
              }),
            );
            expect(response.status).toBe(200);
          };
          const deliveries = () =>
            db.query.runs.findMany({ columns: { id: true }, where: eq(runs.workspaceId, workspaceId) });
          const before = new Set((await deliveries()).map(({ id }) => id));
          await Promise.all(Array.from({ length: copies }, send));
          await send();
          expect((await db.query.githubWebhookDeliveries.findFirst({ where: delivery }))?.status).toBe("processed");
          const created = (await deliveries()).filter(({ id }) => !before.has(id));
          expect(created).toHaveLength(1);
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
    const send = async (changes: readonly unknown[]) => {
      const body = JSON.stringify({ ...bitbucketPayload, push: { changes } });
      return app.handle(
        new Request("http://127.0.0.1/api/webhooks/bitbucket", {
          method: "POST",
          headers: {
            "Content-Type": "application/vnd.api+json",
            "x-event-key": "repo:push",
            "x-hub-signature": bitbucketSignature(body),
            "x-request-uuid": "retry-oversized",
          },
          body,
        }),
      );
    };
    expect((await send(Array.from({ length: 33 }, () => ({})))).ok).toBe(false);
    expect(
      (
        await db.query.githubWebhookDeliveries.findFirst({
          where: eq(githubWebhookDeliveries.id, "bitbucket:retry-oversized"),
        })
      )?.status,
    ).toBe("queued");
    expect((await send(bitbucketPayload.push.changes)).status).toBe(200);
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
    const response = await app.handle(
      new Request("http://127.0.0.1/api/webhooks/gitlab", {
        method: "POST",
        headers: {
          "Content-Type": "application/vnd.api+json",
          "x-gitlab-event": "Push Hook",
          "x-gitlab-token": "gitlab-secret",
          "x-gitlab-event-uuid": "empty-commit",
        },
        body: rawBody,
      }),
    );
    expect(response.status).toBe(200);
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
    expect(fetches).toHaveLength(0);
  });

  test("rejects an invalid GitLab token without creating a run", async () => {
    const response = await app.handle(
      new Request("http://127.0.0.1/api/webhooks/gitlab", {
        method: "POST",
        headers: {
          "Content-Type": "application/vnd.api+json",
          "x-gitlab-event": "Push Hook",
          "x-gitlab-token": "wrong",
        },
        body: JSON.stringify(gitlabPayload),
      }),
    );
    expect(response.status).toBe(401);
    expect(await db.query.runs.findMany({ where: eq(runs.workspaceId, gitlabWorkspaceId) })).toHaveLength(0);
  });

  test("validates Bitbucket HMAC, parses a push, queues a run, and downloads configuration", async () => {
    const rawBody = JSON.stringify(bitbucketPayload);
    const response = await app.handle(
      new Request("http://127.0.0.1/api/webhooks/bitbucket", {
        method: "POST",
        headers: {
          "Content-Type": "application/vnd.api+json",
          "x-event-key": "repo:push",
          "x-hub-signature": bitbucketSignature(rawBody),
        },
        body: rawBody,
      }),
    );
    expect(response.status).toBe(200);
    const version = await waitForUploaded(bitbucketWorkspaceId);
    const run = await db.query.runs.findFirst({ where: eq(runs.workspaceId, bitbucketWorkspaceId) });
    expect(version).toMatchObject({
      source: "bitbucket",
      status: "uploaded",
      ingressAttributes: {
        branch: "main",
        commitSha: "abcdef1234567890abcdef1234567890abcdef12",
        senderUsername: "bitbucket-user",
      },
    });
    expect(run?.planOnly).toBe(false);
    expect(fetches).toContainEqual({
      authorization: "Bearer bitbucket-token",
      url: "https://api.bitbucket.org/2.0/repositories/platform/infrastructure/src/abcdef1234567890abcdef1234567890abcdef12.tar.gz",
    });
    if (run === undefined) throw new Error("Expected Bitbucket run");
    await reportRunVcsStatus(run.id, "errored");
    expect(
      requestBodies.some(({ body, url }): boolean => {
        if (!url.endsWith("/statuses/build")) return false;
        const parsed = JSON.parse(body) as { state?: unknown };
        return parsed.state === "FAILED";
      }),
    ).toBe(true);
  });

  // Regression: 9952f23
  test("rejects an oversized delivery before issuing source requests", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 33, max: 256 }), async (length) => {
        const payload = { ...bitbucketPayload, push: { changes: Array.from({ length }, () => ({})) } };
        const rejection = await handleBitbucketWebhook("repo:push", payload).catch((error: unknown) => error);
        expect(rejection).toBeInstanceOf(Error);
        expect((rejection as Error).message).toContain("ref changes");
        expect(fetches).toHaveLength(0);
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
    const rawBody = JSON.stringify(payload);
    const response = await app.handle(
      new Request("http://127.0.0.1/api/webhooks/bitbucket", {
        method: "POST",
        headers: {
          "Content-Type": "application/vnd.api+json",
          "x-event-key": "repo:push",
          "x-hub-signature": bitbucketSignature(rawBody),
        },
        body: rawBody,
      }),
    );
    expect(response.status).toBe(200);

    const [mainVersion, releaseVersion, tagVersion] = await Promise.all([
      waitForUploaded(bitbucketWorkspaceId),
      waitForUploaded(bitbucketReleaseWorkspaceId),
      waitForUploaded(bitbucketTagWorkspaceId),
    ]);
    expect(fetches.filter((entry) => entry.url.endsWith(`${mainSha}.tar.gz`))).toHaveLength(1);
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

  test("rejects an invalid Bitbucket signature without creating a run", async () => {
    const response = await app.handle(
      new Request("http://127.0.0.1/api/webhooks/bitbucket", {
        method: "POST",
        headers: {
          "Content-Type": "application/vnd.api+json",
          "x-event-key": "repo:push",
          "x-hub-signature": "sha256=wrong",
        },
        body: JSON.stringify(bitbucketPayload),
      }),
    );
    expect(response.status).toBe(401);
    expect(await db.query.runs.findMany({ where: eq(runs.workspaceId, bitbucketWorkspaceId) })).toHaveLength(0);
  });

  // Regression: the Bitbucket HMAC must verify against the exact bytes on the
  // wire. Clients (e.g. python-requests with a dict body) commonly send
  // pretty-printed JSON; re-serializing the parsed object compactly before
  // computing the HMAC rejected every non-canonical delivery.
  test("verifies a Bitbucket signature over a pretty-printed (non-canonical) body", async () => {
    const rawBody = JSON.stringify(bitbucketPayload, null, 2);
    const response = await app.handle(
      new Request("http://127.0.0.1/api/webhooks/bitbucket", {
        method: "POST",
        headers: {
          "Content-Type": "application/vnd.api+json",
          "x-event-key": "repo:push",
          "x-hub-signature": bitbucketSignature(rawBody),
        },
        body: rawBody,
      }),
    );
    expect(response.status).toBe(200);
    const version = await waitForUploaded(bitbucketWorkspaceId);
    expect(version).toMatchObject({
      source: "bitbucket",
      status: "uploaded",
      ingressAttributes: {
        branch: "main",
        commitSha: "abcdef1234567890abcdef1234567890abcdef12",
        senderUsername: "bitbucket-user",
      },
    });
  });

  test("rejects a Bitbucket signature computed over a different serialization", async () => {
    // Signature over the compact form, delivery in pretty-printed form: the
    // bytes differ, so the signature MUST NOT verify.
    const prettyBody = JSON.stringify(bitbucketPayload, null, 2);
    const compactSignature = bitbucketSignature(JSON.stringify(bitbucketPayload));
    const response = await app.handle(
      new Request("http://127.0.0.1/api/webhooks/bitbucket", {
        method: "POST",
        headers: {
          "Content-Type": "application/vnd.api+json",
          "x-event-key": "repo:push",
          "x-hub-signature": compactSignature,
        },
        body: prettyBody,
      }),
    );
    expect(response.status).toBe(401);
    expect(await db.query.runs.findMany({ where: eq(runs.workspaceId, bitbucketWorkspaceId) })).toHaveLength(0);
  });
});
