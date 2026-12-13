import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { app } from "../../src/app";
import { db } from "../../src/db";
import {
  apiTokens,
  oauthClients,
  oauthTokens,
  organizationMemberships,
  organizations,
  registryModules,
  registryModuleVersions,
  users,
} from "../../src/db/schema";
import { encryptSecret } from "../../src/lib/secrets";
import { setExternalUrlTransportForTests } from "../../src/lib/url-safety";
import { makeRegistryModuleArchive } from "../registry-module-helpers";
import { syncRegistryModulesForTag } from "../../src/lib/webhooks";
import { vcsSourceIdentity } from "../../src/lib/vcs-source";

describe("VCS-backed registry modules", () => {
  type VcsPayload = { data: { type: string; attributes: Record<string, unknown> } };
  type VersionResource = { id: string; attributes: Record<string, unknown> };
  const suffix = crypto.randomUUID();
  const orgId = `registry-vcs-org-${suffix}`;
  const orgName = `registry-vcs-${suffix}`;
  const ownerId = `registry-vcs-owner-${suffix}`;
  const readerId = `registry-vcs-reader-${suffix}`;
  const ownerToken = `registry-vcs-owner-token-${suffix}`;
  const readerToken = `registry-vcs-reader-token-${suffix}`;
  const oauthClientId = `registry-vcs-client-${suffix}`;
  const oauthTokenId = `registry-vcs-oauth-token-${suffix}`;

  let directory = "";
  let archiveBytes = new Uint8Array();
  let repositoryStatus = 200;
  let tags = [
    { name: "networking-v1.2.3", commit: { sha: "sha-123" } },
    { name: "networking-v1.2", commit: { sha: "bad-short" } },
    { name: "v9.0.0", commit: { sha: "wrong-prefix" } },
  ];

  function request(path: string, method = "GET", body?: unknown, token = ownerToken): Promise<Response> {
    return app.handle(
      new Request(`http://terrence.test${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "Content-Type": "application/vnd.api+json" }),
        },
        body: body === undefined ? null : JSON.stringify(body),
      }),
    );
  }

  function vcsPayload(name: string, extra: Record<string, unknown> = {}): VcsPayload {
    return {
      data: {
        type: "registry-modules",
        attributes: {
          "module-name": name,
          "module-provider": "aws",
          "vcs-repo": {
            identifier: "acme/terraform-aws-networking",
            "display-identifier": "acme/terraform-aws-networking",
            "oauth-token-id": oauthTokenId,
          },
          ...extra,
        },
      },
    };
  }

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "terrence-registry-vcs-"));
    const archive = join(directory, "repository.tar.gz");
    await makeRegistryModuleArchive(archive);
    archiveBytes = new Uint8Array(await Bun.file(archive).arrayBuffer());

    await db.insert(users).values([
      { id: ownerId, username: ownerId, passwordHash: "unused" },
      { id: readerId, username: readerId, passwordHash: "unused" },
    ]);
    await db.insert(organizations).values({ id: orgId, name: orgName });
    await db.insert(organizationMemberships).values([
      { id: crypto.randomUUID(), userId: ownerId, orgId, role: "owner", status: "active" },
      { id: crypto.randomUUID(), userId: readerId, orgId, role: "member", status: "active" },
    ]);
    await db.insert(apiTokens).values([
      { id: crypto.randomUUID(), userId: ownerId, token: createHash("sha256").update(ownerToken).digest("hex") },
      { id: crypto.randomUUID(), userId: readerId, token: createHash("sha256").update(readerToken).digest("hex") },
    ]);
    await db.insert(oauthClients).values({
      id: oauthClientId,
      orgId,
      name: "GitHub Enterprise",
      serviceProvider: "github_enterprise",
      apiUrl: "https://github.example/api/v3",
      httpUrl: "https://github.example",
      createdAt: Date.now(),
    });
    await db.insert(oauthTokens).values({
      id: oauthTokenId,
      oauthClientId,
      token: await encryptSecret("private-vcs-token"),
      createdAt: Date.now(),
    });

    setExternalUrlTransportForTests(async (target): Promise<Response> => {
      const url = new URL(target.url);
      if (["/api/v3/repos/acme/terraform-aws-networking", "/api/v3/repos/acme/alternate"].includes(url.pathname)) {
        return Response.json({ full_name: url.pathname.slice("/api/v3/repos/".length) }, { status: repositoryStatus });
      }
      if (url.pathname.endsWith("/tags")) return Response.json(tags);
      if (url.pathname.includes("/branches/")) return Response.json({ commit: { sha: "sha-branch" } });
      if (url.pathname.includes("/tarball/")) {
        return new Response(archiveBytes.slice(), {
          status: 200,
          headers: { "Content-Type": "application/gzip", "Content-Length": String(archiveBytes.byteLength) },
        });
      }
      throw new Error(`Unexpected VCS request: ${url}`);
    });
  });

  afterAll(async () => {
    setExternalUrlTransportForTests(undefined);
    const modules = await db.query.registryModules.findMany({ where: eq(registryModules.orgId, orgId) });
    const versions = await Promise.all(
      modules.map((module) =>
        db.query.registryModuleVersions.findMany({
          where: eq(registryModuleVersions.moduleId, module.id),
        }),
      ),
    );
    await db.delete(organizations).where(eq(organizations.id, orgId));
    await db.delete(users).where(eq(users.id, ownerId));
    await db.delete(users).where(eq(users.id, readerId));
    await Promise.allSettled(
      versions
        .flat()
        .flatMap((version): Promise<void>[] =>
          version.archivePath === null ? [] : [rm(version.archivePath, { force: true })],
        ),
    );
    await rm(directory, { recursive: true, force: true });
  });

  test("authorizes publication and rejects invalid repositories or connections before persistence", async () => {
    expect(
      (
        await request(
          `/api/v2/organizations/${orgName}/registry-modules/vcs`,
          "POST",
          vcsPayload("denied"),
          readerToken,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await request(`/api/v2/organizations/${orgName}/registry-modules/vcs`, "POST", {
          data: {
            type: "registry-modules",
            attributes: {
              ...vcsPayload("bad-repo").data.attributes,
              "vcs-repo": { identifier: "not-a-repository", "oauth-token-id": oauthTokenId },
            },
          },
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await request(`/api/v2/organizations/${orgName}/registry-modules/vcs`, "POST", {
          data: {
            type: "registry-modules",
            attributes: {
              ...vcsPayload("dot-repo").data.attributes,
              "vcs-repo": { identifier: "acme/..", "oauth-token-id": oauthTokenId },
            },
          },
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await request(`/api/v2/organizations/${orgName}/registry-modules/vcs`, "POST", {
          data: {
            type: "registry-modules",
            attributes: {
              ...vcsPayload("bad-connection").data.attributes,
              "vcs-repo": { identifier: "acme/terraform-aws-networking", "oauth-token-id": "missing" },
            },
          },
        })
      ).status,
    ).toBe(422);
    expect(
      await db.query.registryModules.findFirst({ where: eq(registryModules.name, "bad-connection") }),
    ).toBeUndefined();
  });

  test("publishes OAuth modules through go-tfe and persists nested provider updates without rewriting releases", async () => {
    const createPath = "/api/v2/registry-modules";
    const address = `/api/v2/organizations/${orgName}/registry-modules/private/${orgName}/sdk-network/aws`;
    // go-tfe v1 posts OAuth tag modules here with an empty GitHub App identifier.
    const repo = {
      identifier: "acme/terraform-aws-networking",
      "display-identifier": "acme/terraform-aws-networking",
      "organization-name": orgName,
      "oauth-token-id": oauthTokenId,
      "github-app-installation-id": "",
      "tag-prefix": "sdk-",
      tags: true,
    };
    const payload = (vcs: Record<string, unknown>) => ({
      data: { type: "registry-modules", attributes: { name: "sdk-network", provider: "aws", "vcs-repo": vcs } },
    });
    const patch = (vcs: Record<string, unknown>) => ({ data: { attributes: { "vcs-repo": vcs } } });
    expect((await request(createPath, "POST", payload(repo), readerToken)).status).toBe(404);
    expect((await request(createPath, "POST", payload({ ...repo, "organization-name": "other" }))).status).toBe(404);
    const created = await request(createPath, "POST", payload(repo));
    expect(created.status).toBe(201);
    const { data } = await created.json();
    expect(data.attributes["vcs-repo"]).toMatchObject({
      "repository-http-url": "https://github.example/acme/terraform-aws-networking",
      "oauth-token-id": oauthTokenId,
      tags: true,
    });
    expect(data.attributes["vcs-repo"]["github-app-installation-id"]).toBeUndefined();
    expect(data.relationships.organization.data.id).toBe(orgName);
    // The v2 client sends data.attributes.vcs-repo without a resource type.
    const fields = {
      identifier: repo.identifier,
      "oauth-token-id": oauthTokenId,
      "source-directory": "modules/subnet",
      "tag-prefix": "networking-",
      tags: true,
    };
    expect((await request(address, "PATCH", patch(fields), readerToken)).status).toBe(404);
    for (const invalid of [
      { "source-directory": "../invalid" },
      { "tag-prefix": "x".repeat(129) },
      { "oauth-token-id": "unknown" },
      { branch: "conflict", tags: true },
    ]) {
      expect((await request(address, "PATCH", patch({ ...fields, ...invalid }))).status).toBe(422);
      expect((await (await request(address)).json()).data).toEqual(data);
    }
    const updated = await request(address, "PATCH", patch(fields));
    expect(updated.status).toBe(200);
    const { data: current } = await updated.json();
    expect(current.attributes["vcs-repo"]).toMatchObject(fields);
    for (const read of [address, `/api/v2/registry-modules/${data.id}`]) {
      expect((await (await request(read)).json()).data).toEqual(current);
    }
    expect((await (await request(address, "PATCH", patch(fields))).json()).data).toEqual(current);
    const resync = await request(`/api/v2/registry-modules/${data.id}/actions/resync`, "POST");
    expect(resync.status).toBe(200);
    expect((await resync.json()).meta.versions).toContain("1.2.3");
    const versionsPath = `/api/v2/registry-modules/${data.id}/versions`;
    const versions = (await (await request(versionsPath)).json()).data;
    expect(versions[0].attributes["source-directory"]).toBe("modules/subnet");
    const tag = { type: "tag-bindings", attributes: { key: "team", value: "network" } };
    const tagged = await request(address, "PATCH", {
      data: { type: "registry-modules", relationships: { "tag-bindings": { data: [tag] } } },
    });
    expect(tagged.status).toBe(200);
    // v1 emits an empty tag relationship even when only settings were supplied.
    const clear = await request(address, "PATCH", {
      data: {
        type: "registry-modules",
        attributes: { "vcs-repo": { "source-directory": "", "tag-prefix": "" } },
        relationships: { "tag-bindings": { data: [] } },
      },
    });
    expect((await clear.json()).data.attributes["vcs-repo"]).toMatchObject({
      "source-directory": "",
      "tag-prefix": "",
    });
    const tagsResponse = await request(`/api/v2/registry-modules/${data.id}/tag-bindings`);
    expect((await tagsResponse.json()).data).toMatchObject([tag]);
    const changed = await request(
      address,
      "PATCH",
      patch({ identifier: "acme/alternate", branch: "main", tags: false }),
    );
    expect((await changed.json()).data.attributes).toMatchObject({
      "publishing-workflow": "branch",
      "vcs-repo": {
        identifier: "acme/alternate",
        "repository-http-url": "https://github.example/acme/alternate",
        "oauth-token-id": oauthTokenId,
        branch: "main",
        tags: false,
      },
      permissions: { "can-resync": false },
    });
    const restored = await request(address, "PATCH", patch(fields));
    expect((await restored.json()).data.attributes["vcs-repo"]).toMatchObject({ ...fields, branch: "" });
    expect((await (await request(versionsPath)).json()).data).toEqual(versions);
    expect((await request(address, "DELETE")).status).toBe(204);
    expect((await request(address)).status).toBe(404);
  });

  test("imports prefixed tags from a source directory and resyncs idempotently", async () => {
    const created = await request(
      `/api/v2/organizations/${orgName}/registry-modules/vcs`,
      "POST",
      vcsPayload("networking", {
        "source-directory": "modules/subnet",
        "tag-prefix": "networking-",
      }),
    );
    expect(created.status).toBe(201);
    const document = await created.json();
    const moduleId = document.data.id as string;
    expect(JSON.stringify(document)).not.toContain("private-vcs-token");
    expect(document.data.attributes.status).toBe("setup_complete");
    expect(document.data.attributes["vcs-repo"]).toMatchObject({
      "display-identifier": "acme/terraform-aws-networking",
      "repository-url": "https://github.example/acme/terraform-aws-networking",
      "source-directory": "modules/subnet",
      "tag-prefix": "networking-",
    });

    const versionsResponse = await request(`/api/v2/registry-modules/${moduleId}/versions`);
    const firstVersions = (await versionsResponse.json()).data as VersionResource[];
    expect(firstVersions).toHaveLength(1);
    const firstVersion = firstVersions[0];
    expect(firstVersion).toBeDefined();
    expect(firstVersion!.attributes).toMatchObject({
      version: "1.2.3",
      status: "ok",
      tag: "networking-v1.2.3",
      "commit-sha": "sha-123",
      "source-directory": "modules/subnet",
    });
    const metadata = firstVersion!.attributes["metadata"] as Record<string, unknown>;
    expect(metadata["readme"]).toContain("Subnet submodule");
    const stored = await db.query.registryModuleVersions.findFirst({
      where: eq(registryModuleVersions.id, firstVersion!.id),
    });
    const listing = Bun.spawn(["tar", "-tzf", stored!.archivePath!], { stdout: "pipe" });
    const listed = await new Response(listing.stdout).text();
    expect(await listing.exited).toBe(0);
    expect(listed).toContain("./main.tf");
    expect(listed).not.toContain("examples/");

    const unchanged = await request(`/api/v2/registry-modules/${moduleId}/actions/resync`, "POST");
    expect(unchanged.status).toBe(200);
    expect((await unchanged.json()).meta.imported).toBe(0);

    tags = [...tags, { name: "networking-v1.3.0", commit: { sha: "sha-130" } }];
    const updated = await request(`/api/v2/registry-modules/${moduleId}/actions/resync`, "POST");
    expect(updated.status).toBe(200);
    expect((await updated.json()).meta).toMatchObject({ imported: 1, versions: ["1.3.0"] });
    expect(
      await db.query.registryModuleVersions.findMany({ where: eq(registryModuleVersions.moduleId, moduleId) }),
    ).toHaveLength(2);

    tags = [...tags, { name: "networking-v1.4.0", commit: { sha: "sha-140" } }];
    const concurrent = await Promise.all([
      request(`/api/v2/registry-modules/${moduleId}/actions/resync`, "POST"),
      request(`/api/v2/registry-modules/${moduleId}/actions/resync`, "POST"),
    ]);
    expect(concurrent.map(({ status }): number => status)).toEqual([200, 200]);
    expect((await concurrent[0]!.json()).meta).toMatchObject({ imported: 1, versions: ["1.4.0"] });
    expect((await concurrent[1]!.json()).meta).toMatchObject({ imported: 1, versions: ["1.4.0"] });
    expect(
      await db.query.registryModuleVersions.findMany({ where: eq(registryModuleVersions.moduleId, moduleId) }),
    ).toHaveLength(3);
  });

  test("publishes an immutable branch revision with an initial version", async () => {
    const payload = vcsPayload("branch-networking", { version: "2.0.0" });
    const vcsRepo = payload.data.attributes["vcs-repo"] as Record<string, unknown>;
    vcsRepo["branch"] = "release";
    vcsRepo["github-app-installation-id"] = "";
    const created = await request(`/api/v2/organizations/${orgName}/registry-modules/vcs`, "POST", payload);
    expect(created.status).toBe(201);
    const module = (await created.json()).data;
    expect(module.attributes["vcs-repo"]).toMatchObject({ tags: false, branch: "release" });
    const moduleId = module.id as string;
    const versions = await request(`/api/v2/registry-modules/${moduleId}/versions`);
    expect((await versions.json()).data[0].attributes).toMatchObject({
      version: "2.0.0",
      branch: "release",
      "commit-sha": "sha-branch",
      status: "ok",
    });
  });

  test("rejects source archives above the network download limit", async () => {
    const goodArchive = archiveBytes;
    archiveBytes = new Uint8Array(1 * 1024 * 1024 + 1);
    let failed: Response | undefined;
    try {
      failed = await request(
        `/api/v2/organizations/${orgName}/registry-modules/vcs`,
        "POST",
        vcsPayload("oversized-download"),
      );
    } finally {
      archiveBytes = goodArchive;
    }
    expect(failed?.status).toBe(201);
    const oversized = await db.query.registryModules.findFirst({
      where: eq(registryModules.name, "oversized-download"),
    });
    expect(oversized?.lastSyncError).toContain("too large");
  });

  test("keeps a failed ingest explicitly errored and out of protocol discovery", async () => {
    const goodArchive = archiveBytes;
    archiveBytes = new TextEncoder().encode("not a tar archive");
    const failed = await request(
      `/api/v2/organizations/${orgName}/registry-modules/vcs`,
      "POST",
      vcsPayload("broken", {
        "tag-prefix": "networking-",
      }),
    );
    archiveBytes = goodArchive;
    expect(failed.status).toBe(201);
    const broken = await db.query.registryModules.findFirst({ where: eq(registryModules.name, "broken") });
    expect(broken).toMatchObject({ status: "errored" });
    expect(broken?.lastSyncError).toMatch(/gzip|archive|header/i);
    expect(
      await db.query.registryModuleVersions.findMany({ where: eq(registryModuleVersions.moduleId, broken!.id) }),
    ).toHaveLength(0);
    const protocol = await request(`/api/registry/v1/modules/${orgName}/broken/aws/versions`);
    expect(protocol.status).toBe(200);
    expect((await protocol.json()).modules[0].versions).toEqual([]);

    const recovered = await request(`/api/v2/registry-modules/${broken!.id}/actions/resync`, "POST");
    expect(recovered.status).toBe(200);
    expect(await db.query.registryModules.findFirst({ where: eq(registryModules.id, broken!.id) })).toMatchObject({
      status: "setup_complete",
      lastSyncError: null,
    });
  });

  test("inaccessible repositories leave no row and creation can be retried", async () => {
    const payload = vcsPayload(`retry-${suffix}`, { "tag-prefix": "networking-" });
    for (const status of [401, 403, 404]) {
      repositoryStatus = status;
      try {
        const failed = await request(`/api/v2/organizations/${orgName}/registry-modules/vcs`, "POST", payload);
        expect(failed.status).toBe(422);
        expect((await failed.json()).errors[0].detail).toContain(`HTTP ${status}`);
        expect(
          await db.query.registryModules.findFirst({ where: eq(registryModules.name, `retry-${suffix}`) }),
        ).toBeUndefined();
      } finally {
        repositoryStatus = 200;
      }
    }
    expect((await request(`/api/v2/organizations/${orgName}/registry-modules/vcs`, "POST", payload)).status).toBe(201);
    const duplicate = await request(`/api/v2/organizations/${orgName}/registry-modules/vcs`, "POST", payload);
    expect(duplicate.status).toBe(422);
    expect((await duplicate.json()).errors[0].detail).toContain("already exists");
  });

  // Regression: b9f4f8e
  test("registration stays pending when no tag can publish the selected module", async () => {
    const originalTags = tags;
    let iteration = 0;
    try {
      await fc.assert(
        fc.asyncProperty(fc.array(fc.nat(999), { maxLength: 8 }), async (versions) => {
          tags = versions.flatMap((n) => [
            { name: `other-v${n}.0.0`, commit: { sha: "unrelated" } },
            { name: `networking-v${n}.0`, commit: { sha: "partial" } },
          ]);
          const response = await request(
            `/api/v2/organizations/${orgName}/registry-modules/vcs`,
            "POST",
            vcsPayload(`pending-${++iteration}`, { "tag-prefix": "networking-" }),
          );
          expect(response.status).toBe(201);
          const { data } = await response.json();
          expect(data.attributes.status).toBe("pending");
          expect(
            await db.query.registryModuleVersions.findFirst({ where: eq(registryModuleVersions.moduleId, data.id) }),
          ).toBeUndefined();
        }),
        { seed: 863, numRuns: 6, examples: [[[]], [[0, 1]]] },
      );
    } finally {
      tags = originalTags;
    }
  });

  test("registers an empty repo and ingests its first valid tag after content is fixed", async () => {
    const originalTags = tags;
    const goodArchive = archiveBytes;
    try {
      tags = [];
      const created = await request(
        `/api/v2/organizations/${orgName}/registry-modules/vcs`,
        "POST",
        vcsPayload("bootstrap", { "tag-prefix": "bootstrap-" }),
      );
      expect(created.status).toBe(201);
      const document = await created.json();
      const moduleId = document.data.id as string;
      expect(document.data.attributes.status).toBe("pending");
      const read = await request(`/api/v2/organizations/${orgName}/registry-modules/private/${orgName}/bootstrap/aws`);
      expect(read.status).toBe(200);
      expect((await read.json()).data.id).toBe(moduleId);
      const emptySync = await request(`/api/v2/registry-modules/${moduleId}/actions/resync`, "POST");
      expect(emptySync.status).toBe(200);
      expect((await emptySync.json()).meta.imported).toBe(0);
      expect(
        await db.query.registryModuleVersions.findMany({ where: eq(registryModuleVersions.moduleId, moduleId) }),
      ).toHaveLength(0);

      const source = vcsSourceIdentity("github", "https://github.example/acme/terraform-aws-networking");
      if (source === undefined) throw new Error("Expected valid source identity");
      tags = [{ name: "bootstrap-v0.1.0", commit: { sha: "empty-commit" } }];
      const emptyArchive = join(directory, "empty.tar.gz");
      const emptyDirectory = await mkdtemp(join(directory, "empty-"));
      await Bun.write(join(emptyDirectory, "README.md"), "Module coming soon");
      const tar = Bun.spawn(["tar", "-czf", emptyArchive, "-C", emptyDirectory, "."], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(await tar.exited).toBe(0);
      archiveBytes = new Uint8Array(await Bun.file(emptyArchive).arrayBuffer());
      await syncRegistryModulesForTag("acme/terraform-aws-networking", "bootstrap-v0.1.0", source);
      expect(await db.query.registryModules.findFirst({ where: eq(registryModules.id, moduleId) })).toMatchObject({
        status: "errored",
        lastSyncError: "Selected source directory does not contain a Terraform module",
      });
      expect(
        await db.query.registryModuleVersions.findMany({ where: eq(registryModuleVersions.moduleId, moduleId) }),
      ).toHaveLength(0);

      archiveBytes = goodArchive;
      tags = [{ name: "bootstrap-v0.1.0", commit: { sha: "module-commit" } }];
      await syncRegistryModulesForTag("acme/terraform-aws-networking", "bootstrap-v0.1.0", source);
      await syncRegistryModulesForTag("acme/terraform-aws-networking", "bootstrap-v0.1.0", source);
      expect(await db.query.registryModules.findFirst({ where: eq(registryModules.id, moduleId) })).toMatchObject({
        status: "setup_complete",
        lastSyncError: null,
      });
      const versions = await db.query.registryModuleVersions.findMany({
        where: eq(registryModuleVersions.moduleId, moduleId),
      });
      expect(versions).toHaveLength(1);
      expect(versions[0]).toMatchObject({ version: "0.1.0", commitSha: "module-commit", status: "ok" });
      const protocol = await request(`/api/registry/v1/modules/${orgName}/bootstrap/aws/versions`);
      expect((await protocol.json()).modules[0].versions).toEqual([{ version: "0.1.0" }]);
    } finally {
      tags = originalTags;
      archiveBytes = goodArchive;
    }
  });
});
