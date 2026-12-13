import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import fc from "fast-check";
import { app } from "../../src/app";
import { db, getQueryCount, resetQueryCount } from "../../src/db";
import { agentJobs, agentPools, agents, logs, organizations, runs, workspaces } from "../../src/db/schema";
import { buildAgentJobPayload } from "../../src/lib/agent-api";
import { readRunLogs } from "../../src/lib/run-logs";
import { signedApiURL } from "../../src/lib/utils";

// Regression: 46e7d0e 90cc661
test("signed log uploads store each sequence once per lease across replays and repeated output", async () => {
  const id = crypto.randomUUID();
  const priorCount = process.env["TERRENCE_QUERY_COUNT"];
  try {
    process.env["TERRENCE_QUERY_COUNT"] = "1";
    await db.insert(organizations).values({ id, name: id });
    await db.insert(agentPools).values({ id, orgId: id, name: id });
    await db.insert(agents).values({ id, agentPoolId: id, name: id });
    const [workspace] = await db.insert(workspaces).values({ id, orgId: id, name: id, agentPoolId: id }).returning();
    const [run] = await db
      .insert(runs)
      .values({
        id,
        workspaceId: id,
        agentId: id,
        status: "planning",
        createdAt: Date.now(),
      })
      .returning();
    await db
      .insert(agentJobs)
      .values({ id, runId: id, agentId: id, agentPoolId: id, phase: "plan", status: "claimed" });
    if (workspace === undefined || run === undefined) throw new Error("Missing job fixture");

    const sign = async (fencingToken: number): Promise<string> => {
      const [job] = await db.update(agentJobs).set({ fencingToken }).where(eq(agentJobs.id, id)).returning();
      if (job === undefined) throw new Error("Missing lease");
      const payload = await buildAgentJobPayload(
        { job, workspace, run, configuration: null, organizationName: id },
        "http://localhost",
        "fixture",
        { version: "1.9.5", url: "", checksum: "" },
        {},
        {},
      );
      return String((payload["data"] as Record<string, unknown>)["terraform_log_url"]);
    };
    const send = async (url: string, sequence: string, text: string, method = "PATCH", fence?: string) => {
      const response = await app.fetch(
        new Request(url, {
          method,
          headers: {
            "content-type": "application/octet-stream",
            "tfc-agent-log-protocol-version": "1",
            "tfc-agent-log-sequence": sequence,
            ...(fence === undefined ? {} : { "tfc-agent-fencing-token": fence }),
          },
          body: text + (method === "PUT" ? "\x03" : "\x02"),
        }),
      );
      return [response.status, response.headers.get("tfc-agent-log-ack")];
    };
    const output = async (): Promise<string[]> => (await readRunLogs(id)).map((row) => row.outputText);

    const first = await sign(1);
    const tick = "Still creating...\n";
    resetQueryCount();
    expect(await send(first, "1", tick)).toEqual([200, "1"]);
    expect(getQueryCount()).toBeGreaterThan(0);
    expect(getQueryCount()).toBeLessThanOrEqual(5);
    const second = await sign(2);
    expect(await send(first, "1", tick)).toEqual([401, null]);
    expect(await send(first, "1", tick, "PATCH", "2")).toEqual([401, null]);
    const changed = new URL(first);
    changed.searchParams.set("fencing_token", "2");
    expect(await send(changed.href, "1", tick)).toEqual([401, null]);
    expect(await send(second, "1", tick)).toEqual([200, "1"]);
    expect(await send(second, "1", "conflict")).toEqual([409, null]);
    expect(await output()).toEqual([tick, tick]);
    // In-flight signed URLs from a previous controller remain usable.
    const previousUrl = new URL(signedApiURL({ url: first }, changed.pathname, "*"));
    previousUrl.searchParams.set("fencing_token", "2");
    expect(await send(previousUrl.href, "1", tick)).toEqual([200, "1"]);

    const tooLarge = "界".repeat(349526);
    expect(await send(second, "2", tooLarge)).toEqual([422, null]);
    expect(await send(second, "2", "\x1b[0m")).toEqual([200, "2"]);
    expect(await send(second, "2", "different")).toEqual([409, null]);
    const legacy = await app.fetch(
      new Request(second, {
        method: "PATCH",
        headers: { "content-type": "application/octet-stream" },
        body: tooLarge,
      }),
    );
    expect(legacy.status).toBe(200);
    expect(legacy.headers.has("tfc-agent-log-ack")).toBe(false);
    expect(await output()).toContain("界".repeat(349525));
    for (const invalid of ["-1", "1.1", "01", "18446744073709551616"]) {
      expect(await send(second, invalid, tick)).toEqual([422, null]);
    }
    await fc.assert(
      fc.asyncProperty(
        fc.bigInt({ min: 1n, max: 2n ** 64n - 9n }),
        fc.array(fc.constantFrom(tick, "Plan: 1 to add\n", "香港\n", "  \n"), { minLength: 2, maxLength: 8 }),
        fc.nat(),
        async (start, chunks, retry) => {
          await db.delete(logs).where(eq(logs.runId, id));
          const seq = (index: number) => String(start + BigInt(index));
          for (const [index, chunk] of chunks.entries()) {
            expect(await send(second, seq(index), chunk)).toEqual([200, seq(index)]);
          }
          // A lost ACK can trigger a delayed retry after newer output. The
          // final PUT also repeats the last PATCH with a different marker.
          const index = retry % chunks.length;
          const last = chunks.length - 1;
          const responses = await Promise.all([
            send(second, seq(index), chunks[index]!),
            send(second, seq(last), chunks[last]!, "PUT"),
          ]);
          expect(responses).toEqual([
            [200, seq(index)],
            [200, seq(last)],
          ]);
          // Model a fast upload where all chunks share a millisecond.
          await db.update(logs).set({ createdAt: 1 }).where(eq(logs.runId, id));
          expect(await output()).toEqual(chunks);
        },
      ),
      {
        seed: 617,
        numRuns: 12,
        examples: [
          [9007199254740992n, [tick, tick], 0],
          [9n, [tick, "second"], 1],
        ],
      },
    );
  } finally {
    if (priorCount === undefined) delete process.env["TERRENCE_QUERY_COUNT"];
    else process.env["TERRENCE_QUERY_COUNT"] = priorCount;
    await db.delete(organizations).where(eq(organizations.id, id));
  }
}, 30_000);
