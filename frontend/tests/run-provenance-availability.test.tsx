import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { useProvenanceManifest } from "../src/lib/use-run-aux-data";

const originalFetch = globalThis.fetch;

afterEach((): void => {
  cleanup();
  globalThis.fetch = originalFetch;
});

test("opening a legacy run clears the previous provenance without requesting a missing capsule", async () => {
  const fetchMock = mock(async (input: string | URL | Request): Promise<Response> => {
    if (input !== "/api/v2/runs/run-signed/provenance") {
      return Response.json({ errors: [{ status: "404", title: "Not Found" }] }, { status: 404 });
    }
    return Response.json({
      data: {
        attributes: {
          manifest: {
            engine: { binary: "terraform", version: "1.16.5", digest: null },
            configuration: { digest: "example" },
            inputState: {},
            variables: [],
            sandbox: {},
          },
        },
      },
    });
  });
  globalThis.fetch = Object.assign(fetchMock, originalFetch);
  const { result, rerender } = renderHook(({ id, hasProvenance }) => useProvenanceManifest(id, hasProvenance), {
    initialProps: { id: "run-signed", hasProvenance: true },
  });
  await waitFor(() => {
    expect(result.current.provenanceManifest?.engine.binary).toBe("terraform");
  });
  rerender({ id: "run-legacy", hasProvenance: false });
  expect(result.current.provenanceManifest).toBeNull();
  expect(result.current.provenanceError).toBe("");
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
