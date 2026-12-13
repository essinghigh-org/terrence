import { describe, expect, it } from "bun:test";
import { terraformVariableLine } from "../../src/lib/tfvars";

// COMP-08 covers the local tfvars serializer. The worker suite checks the files it writes.
describe("variable-transport corpus", () => {
  it("encodes ordinary strings as JSON strings", () => {
    expect(terraformVariableLine("region", "us-east-1", false)).toBe(`region = "us-east-1"`);
    expect(terraformVariableLine("empty", "", false)).toBe(`empty = ""`);
  });

  it("keeps stored scalars as strings instead of guessing types", () => {
    // "true" is the four-character string, not a boolean: typing comes from
    // configuration, never from sniffing the stored value.
    expect(terraformVariableLine("flag", "true", false)).toBe(`flag = "true"`);
    expect(terraformVariableLine("count", "3", false)).toBe(`count = "3"`);
    expect(terraformVariableLine("nothing", "null", false)).toBe(`nothing = "null"`);
  });

  it("escapes quotes, backslashes and control characters", () => {
    expect(terraformVariableLine("quoted", `say "hi"`, false)).toBe(`quoted = "say \\"hi\\""`);
    expect(terraformVariableLine("path", `C:\\temp\\new`, false)).toBe(`path = "C:\\\\temp\\\\new"`);
    expect(terraformVariableLine("multiline", "line one\nline two", false)).toBe(`multiline = "line one\\nline two"`);
  });

  it("preserves shell templates, log formatting directives and existing escapes literally", () => {
    const template = "s3://${BUCKET}/${prefix} %{id} $${env} %%{message}";
    expect(terraformVariableLine("destination", template, false)).toBe(
      'destination = "s3://$${BUCKET}/$${prefix} %%{id} $$${env} %%%{message}"',
    );
    expect(terraformVariableLine("prompt", "separator\b\f\\b\\f", false)).toBe(
      'prompt = "separator\\u0008\\u000c\\\\b\\\\f"',
    );
    expect(terraformVariableLine("expr", '"${1 + 2}"', true)).toBe('expr = "${1 + 2}"');
  });

  it("round-trips PEM-like multiline secrets byte-for-byte", () => {
    const pem = "-----BEGIN FAKE KEY-----\nAB:CD:EF:12:34\n-----END FAKE KEY-----\n";
    const line = terraformVariableLine("deploy_key", pem, false);
    expect(JSON.parse(line.split(" = ", 2)[1] ?? "null")).toBe(pem);
  });

  it("preserves Unicode without escaping to ASCII", () => {
    expect(terraformVariableLine("greeting", "héllo wörld 日本語", false)).toBe(`greeting = "héllo wörld 日本語"`);
  });

  it("passes raw HCL expressions through verbatim", () => {
    expect(terraformVariableLine("cidrs", `["10.0.0.0/8", "192.168.0.0/16"]`, true)).toBe(
      `cidrs = ["10.0.0.0/8", "192.168.0.0/16"]`,
    );
    expect(terraformVariableLine("tags", `{ Env = "prod" }`, true)).toBe(`tags = { Env = "prod" }`);
    expect(terraformVariableLine("enabled", `true`, true)).toBe(`enabled = true`);
  });

  it("preserves malformed HCL expressions verbatim", () => {
    const broken = `{ unclosed = `;
    expect(terraformVariableLine("broken", broken, true)).toBe(`broken = ${broken}`);
  });
});
