import { describe, expect, it } from "bun:test";
import {
  decodeStatePayload,
  encryptStatePayload,
  isUniqueConstraintError,
  parseStatePayload,
  parseTerraformStatePayload,
  tokenExpiry,
  validVariableAttributes,
  validVariableSetVariableAttributes,
  validVariableSetAttributes,
} from "../../src/lib/validation";

describe("state payload helpers", () => {
  it("decodes a base64 JSON payload after the plain JSON parse fails", () => {
    const encoded = Buffer.from(JSON.stringify({ serial: 3 })).toString("base64");
    expect(decodeStatePayload(encoded)).toBe('{"serial":3}');
  });

  it("decodes encrypted JSON and legacy base64 JSON through the same state contract", async () => {
    const state = '{"version":4,"serial":3,"lineage":"state-fixture","resources":[]}';
    for (const payload of [state, Buffer.from(state).toString("base64")]) {
      const encrypted = await encryptStatePayload(payload);
      expect(decodeStatePayload(encrypted)).toBe(state);
      expect(parseStatePayload(encrypted)).toMatchObject({ serial: 3, lineage: "state-fixture" });
    }
    const invalid = await encryptStatePayload("invalid-state");
    expect(() => decodeStatePayload(invalid)).toThrow();
    expect(parseStatePayload(invalid)).toBeNull();
  });

  it("keeps an undecodable payload unchanged", () => {
    expect(decodeStatePayload("not-json-or-base64")).toBe("not-json-or-base64");
  });

  it("returns null when the parsed payload is not an object", () => {
    expect(parseStatePayload("not-json")).toBeNull();
    expect(parseStatePayload("[]")).toBeNull();
  });
});

describe("workspace and variable set inputs", () => {
  const region = { key: "region", value: "eu-west-2" };

  it("requires a value for a new workspace variable and allows a set variable without one", () => {
    expect(validVariableAttributes({ key: "region" })).toBe(false);
    expect(validVariableSetVariableAttributes({ key: "region" })).toBe(true);
  });

  for (const [name, validate] of [
    ["workspace", validVariableAttributes],
    ["variable set", validVariableSetVariableAttributes],
  ] as const) {
    it(`accepts ${name} variables and nonempty partial updates`, () => {
      expect(validate({ ...region, category: "terraform", sensitive: false, hcl: true, description: "Region" })).toBe(
        true,
      );
      expect(
        validate({ key: "API_KEY", value: "test", category: "env", sensitive: true, hcl: false, description: null }),
      ).toBe(true);
      expect(validate({ value: "eu-west-1" }, true)).toBe(true);
      expect(validate({ sensitive: true }, true)).toBe(true);
      expect(validate({}, true)).toBe(false);
    });

    it(`rejects invalid ${name} fields on both create and update`, () => {
      for (const attrs of [
        null,
        [],
        { ...region, key: "" },
        { ...region, key: "123invalid" },
        { ...region, value: 1 },
        { ...region, category: "other" },
        { ...region, sensitive: "false" },
        { ...region, hcl: "true" },
        { ...region, description: 42 },
        { ...region, unknownField: true },
      ]) {
        expect(validate(attrs), JSON.stringify(attrs)).toBe(false);
        expect(validate(attrs, true), JSON.stringify(attrs)).toBe(false);
      }
    });
  }

  it("requires a set name on creation and permits selective updates", () => {
    expect(
      validVariableSetAttributes({ name: "Production", description: "Shared config", global: false, priority: true }),
    ).toBe(true);
    expect(validVariableSetAttributes({ name: "Production", description: null })).toBe(true);
    expect(validVariableSetAttributes({ global: true })).toBe(false);
    expect(validVariableSetAttributes({ global: true }, true)).toBe(true);
    expect(validVariableSetAttributes({}, true)).toBe(false);
    for (const attrs of [null, {}, { name: " " }, { name: "x", global: "yes" }, { name: "x", unknownField: true }]) {
      expect(validVariableSetAttributes(attrs), JSON.stringify(attrs)).toBe(false);
    }
  });
});

describe("isUniqueConstraintError", () => {
  it("recognizes SQLite and PostgreSQL unique violations directly and through driver errors", () => {
    for (const error of [
      { code: "SQLITE_CONSTRAINT_UNIQUE" },
      { code: "23505" },
      new Error("UNIQUE constraint failed: workspaces.name"),
      new Error("duplicate key value violates unique constraint"),
    ]) {
      expect(isUniqueConstraintError(error)).toBe(true);
      expect(isUniqueConstraintError(new Error("Failed query", { cause: error }))).toBe(true);
    }
  });

  it("rejects unrelated errors and values", () => {
    expect(isUniqueConstraintError(new Error("no such table: workspaces"))).toBeFalse();
    expect(isUniqueConstraintError({ code: "SQLITE_CONSTRAINT_FOREIGNKEY" })).toBeFalse();
    expect(isUniqueConstraintError({ code: "23503" })).toBeFalse();
    expect(isUniqueConstraintError(null)).toBeFalse();
    expect(isUniqueConstraintError("boom")).toBeFalse();
    expect(isUniqueConstraintError(undefined)).toBeFalse();
  });
});

describe("tokenExpiry", () => {
  it("returns null for undefined and null", () => {
    expect(tokenExpiry(undefined)).toBeNull();
    expect(tokenExpiry(null)).toBeNull();
  });

  it("returns NaN for non-string or non-date-shaped input", () => {
    expect(tokenExpiry(12345)).toBeNaN();
    expect(tokenExpiry({})).toBeNaN();
    expect(tokenExpiry("tomorrow")).toBeNaN();
    expect(tokenExpiry("2026-12-31")).toBeNaN();
  });

  it("parses an ISO-8601 date string", () => {
    expect(tokenExpiry("2026-12-31T23:59:59Z")).toBe(Date.parse("2026-12-31T23:59:59Z"));
  });

  it("parses a date string without a timezone", () => {
    const parsed = tokenExpiry("2026-12-31T23:59:59");
    expect(parsed).not.toBeNaN();
    expect(parsed).toBe(Date.parse("2026-12-31T23:59:59"));
  });
});

describe("parseTerraformStatePayload", () => {
  const validState = {
    version: 4,
    serial: 1,
    lineage: "abc-123",
    terraform_version: "1.9.0",
    outputs: {},
    resources: [
      {
        mode: "managed",
        type: "aws_instance",
        name: "web",
        provider: 'provider["registry.terraform.io/hashicorp/aws"]',
        instances: [{ schema_version: 0, sensitive_attributes: [], dependencies: [], attributes: {} }],
      },
    ],
  };

  it("accepts a valid v4 state object", () => {
    expect(parseTerraformStatePayload(JSON.stringify(validState))).toEqual(validState);
  });

  it("accepts optional instance fields", () => {
    const state = {
      ...validState,
      resources: [
        {
          mode: "data",
          type: "aws_ami",
          name: "ubuntu",
          provider: 'provider["registry.terraform.io/hashicorp/aws"]',
          instances: [{ attributes: {} }],
        },
      ],
    };
    expect(parseTerraformStatePayload(JSON.stringify(state))).not.toBeNull();
  });

  it("rejects a state whose version is not 4", () => {
    expect(parseTerraformStatePayload(JSON.stringify({ ...validState, version: 3 }))).toBeNull();
  });

  it("rejects a non-integer or negative serial", () => {
    expect(parseTerraformStatePayload(JSON.stringify({ ...validState, serial: 1.5 }))).toBeNull();
    expect(parseTerraformStatePayload(JSON.stringify({ ...validState, serial: -1 }))).toBeNull();
  });

  it("rejects a missing or empty lineage", () => {
    expect(parseTerraformStatePayload(JSON.stringify({ ...validState, lineage: "" }))).toBeNull();
    const { lineage: _lineage, ...noLineage } = validState;
    expect(parseTerraformStatePayload(JSON.stringify(noLineage))).toBeNull();
  });

  it("rejects a non-array resources field", () => {
    expect(parseTerraformStatePayload(JSON.stringify({ ...validState, resources: {} }))).toBeNull();
  });

  it("rejects resources with invalid mode or missing fields", () => {
    expect(
      parseTerraformStatePayload(
        JSON.stringify({ ...validState, resources: [{ ...validState.resources[0], mode: "import" }] }),
      ),
    ).toBeNull();
    const { name: _name, ...resourceWithoutName } = validState.resources[0]!;
    expect(parseTerraformStatePayload(JSON.stringify({ ...validState, resources: [resourceWithoutName] }))).toBeNull();
  });

  it("rejects instances with a non-integer schema_version", () => {
    expect(
      parseTerraformStatePayload(
        JSON.stringify({
          ...validState,
          resources: [
            {
              ...validState.resources[0]!,
              instances: [{ ...validState.resources[0]!.instances[0], schema_version: "nope" }],
            },
          ],
        }),
      ),
    ).toBeNull();
  });

  it("rejects a non-string terraform_version and a non-object outputs", () => {
    expect(parseTerraformStatePayload(JSON.stringify({ ...validState, terraform_version: 42 }))).toBeNull();
    expect(parseTerraformStatePayload(JSON.stringify({ ...validState, outputs: [] }))).toBeNull();
  });

  it("rejects invalid JSON and non-object payloads", () => {
    expect(parseTerraformStatePayload("not-json")).toBeNull();
    expect(parseTerraformStatePayload(null)).toBeNull();
    expect(parseTerraformStatePayload("[]")).toBeNull();
    expect(parseTerraformStatePayload("null")).toBeNull();
    expect(parseTerraformStatePayload("1")).toBeNull();
    expect(parseTerraformStatePayload('"state"')).toBeNull();
  });
});
