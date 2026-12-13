import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  deleteCostEstimateArtifact,
  emptyCostEstimate,
  readCostEstimateArtifact,
  writeCostEstimateArtifact,
} from "../../src/lib/cost-estimate";

const original = process.env["STORAGE_DIR"];
const times = { "queued-at": "2026-01-01T00:00:00Z", "pending-at": null, "finished-at": null };
const queued = emptyCostEstimate("queued", times);
let storage: string;
beforeEach(async () => {
  storage = await mkdtemp(join(tmpdir(), "cost-artifact-"));
  process.env["STORAGE_DIR"] = storage;
});

afterEach(async () => {
  if (original === undefined) delete process.env["STORAGE_DIR"];
  else process.env["STORAGE_DIR"] = original;
  await rm(storage, { recursive: true, force: true });
});

test("a worker that loses its lease cannot replace a published estimate or leave a partial file", async () => {
  const id = "run-estimate";
  await writeCostEstimateArtifact(id, queued);
  const failed = emptyCostEstimate("errored", times, "pricing unavailable");
  const denied = writeCostEstimateArtifact(id, failed, async () => {
    throw new Error("lease lost");
  });
  expect(denied).rejects.toThrow("lease lost");
  expect(await readCostEstimateArtifact(id)).toEqual(queued);
  expect(await deleteCostEstimateArtifact(id)).toBe(true);
  expect(await readCostEstimateArtifact(id)).toBeUndefined();
  expect(await deleteCostEstimateArtifact(id)).toBe(false);
  expect(await readdir(join(storage, "cost-estimates"))).toEqual([]);
});

test("a corrupt estimate is reported separately from a missing estimate", async () => {
  await writeCostEstimateArtifact("run-corrupt", queued);
  for (const body of ['{"status":', "[]"]) {
    await writeFile(join(storage, "cost-estimates", "run-corrupt.json"), body);
    expect(readCostEstimateArtifact("run-corrupt")).rejects.toThrow(body === "[]" ? /must be an object/ : SyntaxError);
  }
});
