// Run with bun run bench/vcs-status.bench.ts [--json results.json] [--check] from backend.
// Real status reporting with a disposable SQLite database and an offline GitHub transport.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { suite, report } from "./harness";

const directory = await mkdtemp(join(tmpdir(), "terrence-vcs-"));
process.env["DATABASE_URL"] = `file:${join(directory, "bench.db")}`;
process.env["STORAGE_DIR"] = join(directory, "storage");
process.env["TERRENCE_QUERY_COUNT"] = "1";
process.env.NODE_ENV = "test";

const { db, closeDatabase, getQueryCount, resetQueryCount } = await import("../src/db");
const { organizations, workspaces, configurationVersions, runs, oauthClients, oauthTokens } = await import(
  "../src/db/schema"
);
const { setExternalUrlTransportForTests } = await import("../src/lib/url-safety");
const { reportRunVcsStatus } = await import("../src/lib/webhooks");
const { encryptSecret } = await import("../src/lib/secrets");
const orgId = "org-vcs-bench";
const workspaceCount = 10;
const history = 1_000;
const commitSha = "a".repeat(40);
let posts = 0;

try {
  setExternalUrlTransportForTests(async (target, init): Promise<Response> => {
    const expected = `${workspaceCount} workspace runs: success`;
    if (target.url.endsWith(`/statuses/${commitSha}`) && init.body?.includes(expected) === true) posts++;
    return Response.json({});
  });
  await db.insert(organizations).values({ id: orgId, name: "vcs-bench", aggregatedCommitStatusEnabled: true });
  await db.insert(oauthClients).values({ id: "client", orgId, name: "github", apiUrl: "https://github.example" });
  await db.insert(oauthTokens).values({ id: "token", oauthClientId: "client", token: await encryptSecret("offline") });

  // One shared revision and a thousand earlier revisions per workspace.
  // Each status must reflect the matching commit only.
  for (let w = 0; w < workspaceCount; w++) {
    const workspaceId = `ws-${w}`;
    await db.insert(workspaces).values({
      id: workspaceId,
      name: workspaceId,
      orgId,
      vcsRepo: { identifier: "homelab/infra", oauthTokenId: "token" },
    });
    for (let offset = 0; offset <= history; offset += 100) {
      const revisions = Array.from({ length: Math.min(100, history - offset + 1) }, (_, i) => offset + i);
      await db.insert(configurationVersions).values(
        revisions.map((n) => ({
          id: `cv-${w}-${n}`,
          workspaceId,
          source: "github",
          status: "uploaded",
          ingressAttributes: {
            commitSha: n === history ? commitSha : n.toString(16).padStart(40, "0"),
            branch: "main",
            commitMessage: `Update deployment ${n}`,
          },
        })),
      );
      await db.insert(runs).values(
        revisions.map((n) => ({
          id: `run-${w}-${n}`,
          configurationVersionId: `cv-${w}-${n}`,
          workspaceId,
          createdAt: n,
          status: n === history ? "applied" : "errored",
        })),
      );
    }
  }

  const started = process.cpuUsage();
  await suite(
    "VCS",
    {
      "aggregate GitHub status, 10,010 runs": async () => {
        const before = posts;
        resetQueryCount();
        await reportRunVcsStatus(`run-0-${history}`, "applied");
        if (posts !== before + 1) throw new Error("Missing or incorrect commit status");
      },
    },
    20,
  );
  const cpu = process.cpuUsage(started);
  report();
  console.log("Queries per status", getQueryCount());
  console.log("Mean CPU ms per status including warmup", ((cpu.user + cpu.system) / 1000 / posts).toFixed(3));
  if (process.argv.includes("--check") && (getQueryCount() <= 0 || getQueryCount() > 4))
    throw new Error("Expected at most four queries for aggregate status reporting");
} finally {
  await closeDatabase();
  await rm(directory, { recursive: true, force: true });
}
