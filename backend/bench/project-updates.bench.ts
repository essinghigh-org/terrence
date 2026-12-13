// Exercise provider-style metadata changes and inherited defaults through the
// authenticated HTTP API. No existing database or workspace files are used.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { report, suite } from "./harness";

const root = await mkdtemp(join(tmpdir(), "terrence-project-updates-"));
process.env["DATABASE_URL"] = `file:${join(root, "bench.db")}`;
process.env["STORAGE_DIR"] = join(root, "storage");
process.env.NODE_ENV = "test";
process.env["TERRENCE_DISABLE_WORKER"] = "1";

try {
  const { db } = await import("../src/db");
  const { app } = await import("../src/app");
  const { apiTokens, organizationMemberships, organizations, projects, users, workspaces } = await import(
    "../src/db/schema"
  );
  const { hashAuthenticationToken } = await import("../src/lib/token-service");
  const orgId = "org-bench";
  const userId = "user-bench";
  const projectId = "prj-bench";
  const token = `user-token-${crypto.randomUUID()}`;
  await db.insert(organizations).values({ id: orgId, name: "bench" });
  await db.insert(users).values({ id: userId, username: "bench", passwordHash: "unused" });
  await db.insert(organizationMemberships).values({ id: "oum-bench", userId, orgId, role: "owner" });
  await db.insert(apiTokens).values({ id: "tok-bench", token: hashAuthenticationToken(token), userId });
  await db.insert(projects).values({ id: projectId, name: "Infra", orgId });
  const batch = 100;
  const total = 5000;
  for (let start = 0; start < total; start += batch) {
    await db.insert(workspaces).values(
      Array.from({ length: batch }, (_, index) => ({
        id: `ws-${start + index}`,
        orgId,
        projectId,
        name: `lab-${start + index}`,
        executionMode: "remote",
        settingOverwrites: { "execution-mode": index % 4 === 0 },
      })),
    );
  }
  async function patch(attributes: Readonly<Record<string, string>>): Promise<void> {
    const response = await app.handle(
      new Request(`http://localhost/api/v2/projects/${projectId}`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/vnd.api+json" },
        body: JSON.stringify({ data: { type: "projects", attributes } }),
      }),
    );
    if (response.status !== 200) throw new Error(`Project patch: ${response.status} ${await response.text()}`);
    const document = (await response.json()) as { data: { attributes: { "workspace-count": number } } };
    if (document.data.attributes["workspace-count"] !== total) throw new Error("Missing workspaces");
  }

  let iteration = 0;
  await suite(
    "project-patch-5000",
    {
      "description only": () => patch({ description: `revision ${iteration++}` }),
      "change inherited mode": () => patch({ "default-execution-mode": iteration++ % 2 === 0 ? "local" : "remote" }),
    },
    11,
  );
  report();
} finally {
  await rm(root, { recursive: true, force: true });
}
process.exit(0);
