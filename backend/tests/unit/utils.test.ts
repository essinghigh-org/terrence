import { describe, expect, expectTypeOf, it, spyOn } from "bun:test";
import { workspaceRelationshipIds } from "../../src/lib/resource-relationships";
import type { DeepReadonly } from "../../src/lib/types";
import { signedApiURL, validSignedApiURL } from "../../src/lib/utils";

describe("signed API URLs", () => {
  const origin = { url: "https://terrence.test" };
  const path = "/api/v2/state-versions/sv-1/upload";

  it("expires an otherwise valid upload link after its signed lifetime", () => {
    const issued = 1_700_000_000_000;
    const clock = spyOn(Date, "now").mockReturnValue(issued);
    try {
      const request = { url: signedApiURL(origin, path, "PUT", 60) };
      clock.mockReturnValue(issued + 59_000);
      expect(validSignedApiURL(request, path, "PUT")).toBe(true);
      clock.mockReturnValue(issued + 61_000);
      expect(validSignedApiURL(request, path, "PUT")).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  it("binds the signature to the method, resource and expiration", () => {
    const request = { url: signedApiURL(origin, path, "PUT", 60) };
    expect(validSignedApiURL(request, path, "PUT")).toBe(true);
    expect(validSignedApiURL(request, path, "GET")).toBe(false);
    expect(validSignedApiURL(request, "/api/v2/state-versions/sv-2/upload", "PUT")).toBe(false);

    const params = new URL(request.url).searchParams;
    const signature = params.get("signature")!;
    const extended = String(Number(params.get("expires")) + 3600);
    const changed = (signature.startsWith("0") ? "1" : "0") + signature.slice(1);
    for (const [key, replacement] of [
      ["expires", null],
      ["expires", "invalid"],
      ["expires", extended],
      ["signature", null],
      ["signature", signature.slice(1)],
      ["signature", changed],
    ] as const) {
      const url = new URL(request.url);
      if (replacement === null) url.searchParams.delete(key);
      else url.searchParams.set(key, replacement);
      expect(validSignedApiURL({ url: url.href }, path, "PUT"), `changed ${key}`).toBe(false);
    }
  });
});

describe("workspaceRelationshipIds", () => {
  const workspace = { id: "ws-1", type: "workspaces" };

  it("deduplicates IDs in request order and accepts an explicit empty list", () => {
    expect(workspaceRelationshipIds({ data: [workspace, { id: "ws-2", type: "workspaces" }, workspace] })).toEqual([
      "ws-1",
      "ws-2",
    ]);
    expect(workspaceRelationshipIds({ data: [] })).toEqual([]);
  });

  it("rejects missing lists and malformed entries without partially applying the request", () => {
    for (const payload of [
      null,
      {},
      { data: workspace },
      { data: [workspace, { id: "proj-1", type: "projects" }] },
      { data: [workspace, { id: "", type: "workspaces" }] },
    ]) {
      expect(workspaceRelationshipIds(payload), JSON.stringify(payload)).toBeUndefined();
    }
  });
});

// These contracts are checked by TypeScript. Reading the value at runtime
// would succeed even if the array were mutable or the callback type were lost.
type Handler = (value: string) => number;
expectTypeOf<DeepReadonly<{ items: string[]; handler: Handler }>>().toEqualTypeOf<{
  readonly items: readonly string[];
  readonly handler: Handler;
}>();
