import { expect, test } from "bun:test";
import { normalizeProviderState, normalizedStateDigest } from "../../src/lib/provider-lifecycle";

test("normalizes generated IDs, timestamps, serials and secrets while preserving behavior", () => {
  const first = {
    serial: 4,
    values: {
      id: "ws-first",
      name: "workspace",
      "created-at": "2026-09-06T10:00:00.000Z",
      variable_id: "var-first",
      token: "secret-first",
      tags: [{ id: "tag-first", key: "environment", value: "test" }],
    },
  };
  const second = {
    serial: 7,
    values: {
      id: "ws-second",
      name: "workspace",
      "created-at": "2026-09-07T10:00:00.000Z",
      variable_id: "var-second",
      token: "secret-second",
      tags: [{ id: "tag-second", key: "environment", value: "test" }],
    },
  };
  expect(normalizedStateDigest(first)).not.toBe(
    normalizedStateDigest({ ...first, values: { ...first.values, name: "other" } }),
  );
  expect(normalizedStateDigest(first)).toBe(normalizedStateDigest(second));
  expect(normalizeProviderState(first)).toEqual({
    values: { name: "workspace", tags: [{ key: "environment", value: "test" }], token: "[redacted]" },
  });
});
