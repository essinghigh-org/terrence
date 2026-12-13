import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fc from "fast-check";
import { prepareStateIndex } from "../../src/lib/state-output-index";
import { encryptStatePayload } from "../../src/lib/validation";
import {
  stateOutputResources,
  stateOutputById,
  stateOutputPage,
  stateVersionResource,
  type StateParam,
} from "../../src/lib/response";

describe("state version outputs", () => {
  test("preserves go-tfe output IDs and links and masks only sensitive values on redacted reads", () => {
    // Known wire IDs for (sv-1, plain) and (sv-1, flagged). Keep them independent
    // of the index and serializer, which share the same ID generator.
    const plain = "wsout-ab1da941fa72e1d5a65567147e55821772944457cff7a6be7138a37c3a467e17";
    const flagged = "wsout-664d9d5a1daf9e9e8568643f92d96b13432da46ede14f995f6a08f5d496ff80e";
    const statePayload = JSON.stringify({
      outputs: { plain: { value: "public" }, flagged: { value: "secret", sensitive: true } },
    });
    const state = { id: "sv-1", statePayload };
    const expected = [
      {
        id: plain,
        type: "state-version-outputs",
        attributes: { name: "plain", value: "public", sensitive: false, type: "string", "detailed-type": "string" },
        links: { self: `/api/v2/state-version-outputs/${plain}` },
      },
      {
        id: flagged,
        type: "state-version-outputs",
        attributes: { name: "flagged", value: "secret", sensitive: true, type: "string", "detailed-type": "string" },
        links: { self: `/api/v2/state-version-outputs/${flagged}` },
      },
    ] as const;
    expect(stateOutputResources(state)).toEqual([...expected]);
    expect(stateOutputPage(state, null, true)).toEqual({
      data: [expected[0], { ...expected[1], attributes: { ...expected[1].attributes, value: null } }],
      total: 2,
    });
    expect(stateOutputById({ id: "sv-2", statePayload }, plain, "plain")).toBeNull();
  });

  // Regression: 7beb891
  test("history index, detail references and outputs agree across stored state representations", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uuid(),
        fc.dictionary(
          fc.string({ minLength: 1, maxLength: 24 }),
          fc.record({ value: fc.jsonValue(), sensitive: fc.boolean() }),
          { maxKeys: 6 },
        ),
        fc.boolean(),
        fc.boolean(),
        async (id, outputs, base64, encrypted) => {
          const payload = ` { "version": 4, "serial": 1, "lineage": "test", "resources": [], "wide":9007199254740993, "outputs": ${JSON.stringify(outputs)} }\n`;
          // JSON normalizes numbers such as -0 before the state reaches the server.
          const uploaded = JSON.parse(payload) as { outputs: typeof outputs };
          const encoded = base64 ? Buffer.from(payload).toString("base64") : payload;
          const stored = encrypted ? (await encryptStatePayload(encoded))! : encoded;
          const { columns, rows } = prepareStateIndex(id, "workspace", stored, null);
          expect(columns.uploadSha256).toBe(createHash("sha256").update(payload).digest("hex"));
          expect(JSON.parse(columns.stateSummary!)).toMatchObject({
            outputCount: Object.keys(outputs).length,
            size: Buffer.byteLength(payload),
          });
          const state = { id, statePayload: stored, createdAt: 0 } as StateParam;
          const detail = stateVersionResource(state, { url: "http://terrence.test" }, true);
          expect(detail["attributes"]).toMatchObject({
            state: payload,
            md5: createHash("md5").update(payload).digest("hex"),
          });
          expect(rows.map((row) => row.name)).toEqual(Object.keys(outputs));
          const refs = rows.map((row) => ({ id: row.outputId, type: "state-version-outputs" }));
          expect(detail["relationships"]).toMatchObject({ outputs: { data: refs } });
          const all = stateOutputResources(state);
          expect(all.map(({ id, type }) => ({ id, type }))).toEqual(refs);
          for (const [index, row] of rows.entries()) {
            expect(all[index]!["attributes"]).toMatchObject({ name: row.name, ...uploaded.outputs[row.name] });
            expect(stateOutputById(state, row.outputId, row.name)).toEqual(all[index]!);
            expect(stateOutputById(state, row.outputId)).toEqual(all[index]!);
            expect(stateOutputById(state, row.outputId, `${row.name}-wrong`)).toBeNull();
            expect(stateOutputPage(state, { number: index + 1, size: 1 }, false)).toEqual({
              data: [all[index]!],
              total: all.length,
            });
          }
          expect(stateOutputPage(state, { number: all.length + 1, size: 1 }, false)).toEqual({
            data: [],
            total: all.length,
          });
        },
      ),
      { numRuns: 64, seed: 38769747 },
    );
  });

  test("omitted, missing or malformed output maps yield no resources", () => {
    for (const statePayload of [null, "{}", '{"outputs":[1,2]}']) {
      expect(stateOutputResources({ id: "sv-1", statePayload })).toEqual([]);
    }
  });
});
