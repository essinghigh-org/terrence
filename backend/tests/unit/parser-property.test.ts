import { describe, expect, it } from "bun:test";
import { throws } from "node:assert/strict";
import {
  parseTerraformVariablesJson,
  parseTerraformVariablesWithDiagnostics,
  TERRAFORM_VARIABLE_PARSER_LIMITS,
  TerraformVariableParseError,
} from "../../src/lib/terraform-variables";
import parserSeeds from "../fixtures/property-model/parser-seeds.json";

describe("variable metadata scanner", () => {
  it("never publishes partial variables or declarations inside comments and heredocs", () => {
    for (const seed of parserSeeds) {
      if (seed.name === "json-prefix") continue;
      const source = seed.source.trimEnd();
      const name = seed.name === "heredoc-and-comment-truncation" ? "real" : "service";
      for (let end = 0; end < source.length; end++) {
        const parsed = parseTerraformVariablesWithDiagnostics(source.slice(0, end));
        expect(parsed.variables, `${seed.name} at ${end}`).toEqual([]);
        expect(parsed.skipped.length).toBeLessThanOrEqual(1);
      }
      expect(parseTerraformVariablesWithDiagnostics(source)).toMatchObject({ variables: [{ name }], skipped: [] });
    }
  });

  it("rejects every truncated JSON prefix without reporting the default value", () => {
    const source = parserSeeds.find((seed) => seed.name === "json-prefix")!.source;
    for (let end = 0; end < source.length; end++) {
      throws(
        () => parseTerraformVariablesJson(source.slice(0, end)),
        (error: unknown) => {
          expect(error, `JSON at ${end}`).toBeInstanceOf(TerraformVariableParseError);
          expect(error).toMatchObject({ code: "invalid-json" });
          expect(String(error)).not.toContain("eu-west-2");
          return true;
        },
      );
    }
    expect(
      parseTerraformVariablesJson(source)
        .map(({ name }) => name)
        .sort(),
    ).toEqual(["count", "region"]);
  });

  it("reports diagnostics up to the limit and rejects the first excess block", () => {
    const { maxDiagnostics } = TERRAFORM_VARIABLE_PARSER_LIMITS;
    const invalid = 'variable "\\uZZZZ" {}\n';
    const atLimit = invalid.repeat(maxDiagnostics);
    expect(parseTerraformVariablesWithDiagnostics(atLimit).skipped).toHaveLength(maxDiagnostics);
    throws(() => parseTerraformVariablesWithDiagnostics(atLimit + invalid), {
      name: "TerraformVariableParseError",
      code: "output-too-large",
    });
  });
});
