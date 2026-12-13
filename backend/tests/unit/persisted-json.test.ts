import { describe, expect, test } from "bun:test";
import {
  parsePersistedArtifact,
  parsePersistedJobPayload,
  parsePersistedRunInputs,
  parsePersistedStatusMetadata,
} from "../../src/lib/validation";
import { PersistedJsonValidationError } from "../../src/lib/db-json";

function persistedError(action: () => unknown): PersistedJsonValidationError {
  try {
    action();
  } catch (error: unknown) {
    if (error instanceof PersistedJsonValidationError) return error;
    throw error;
  }
  throw new Error("expected persisted JSON validation to fail");
}

describe("versioned persisted JSON adapters", () => {
  test("upgrades the oldest raw run input representation and isolates extensions", () => {
    const value = parsePersistedRunInputs(
      {
        targetAddrs: [],
        replaceAddrs: null,
        invokeActionAddrs: null,
        variables: [{ key: "region", value: "eu", futureFlag: true }],
        extensions: { declared: true },
        futureField: { retained: true },
      },
      0,
      "run-legacy",
    );

    expect(value.targetAddrs).toEqual([]);
    expect(value.variables?.[0]).toEqual({
      key: "region",
      value: "eu",
      category: "terraform",
      sensitive: false,
      extensions: { futureFlag: true },
    });
    expect(value.extensions).toEqual({ declared: true, futureField: { retained: true } });
  });

  test("distinguishes missing, null, and empty values", () => {
    expect(
      persistedError(() =>
        parsePersistedRunInputs({ replaceAddrs: [], invokeActionAddrs: [], variables: [] }, 1, "run-missing"),
      ),
    ).toMatchObject({ code: "missing", field: "runs.targetAddrs", rowId: "run-missing" });
    expect(persistedError(() => parsePersistedStatusMetadata(null, 1, "status-null", false))).toMatchObject({
      code: "null",
      field: "statusTimestamps",
    });
    expect(
      parsePersistedRunInputs({ targetAddrs: [], replaceAddrs: [], invokeActionAddrs: [], variables: [] }, 1).variables,
    ).toEqual([]);
  });

  test("job extensions cannot supply or replace the workspace selected for execution", () => {
    const extensions = { workspaceId: "ws-other" };
    for (const version of [0, 1]) {
      expect(
        parsePersistedJobPayload("explorer-inventory", { workspaceId: "ws-1", extensions, extra: true }, version),
      ).toEqual({ workspaceId: "ws-1", extensions: { ...extensions, extra: true } });
      expect(
        persistedError(() => parsePersistedJobPayload("explorer-inventory", { extensions }, version, "job-1")),
      ).toMatchObject({ field: "durableJobs.explorer-inventory.payload.workspaceId", rowId: "job-1" });
    }
  });

  test("assessment reads preserve opaque artifact fields and reject malformed records", () => {
    const artifact = { resources: [], futureArtifact: { value: 1 } };
    expect(parsePersistedArtifact(artifact, 1)).toEqual(artifact);
    expect(parsePersistedArtifact(null, 1)).toBeNull();
    expect(persistedError(() => parsePersistedArtifact([], 1, "assessment-1"))).toMatchObject({
      code: "type",
      field: "assessmentResults.artifact",
      rowId: "assessment-1",
    });
  });

  test("reports unsupported stored schema versions with row context", () => {
    const error = persistedError(() =>
      parsePersistedRunInputs(
        { targetAddrs: [], replaceAddrs: [], invokeActionAddrs: [], variables: [] },
        99,
        "run-old",
      ),
    );
    expect(error).toMatchObject({ code: "version", field: "runs.inputs", rowId: "run-old", schemaVersion: 99 });
  });
});
