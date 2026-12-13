import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { NATIVE_AGENT_CAPABILITY } from "../../src/lib/agent-protocol";

const read = (path: string): string => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
const runtime = read("backend/docs/tfpolicy-runtime.md");

// Regression: 5e1b98e
test("published policy setup uses the negotiated capability and the server and agent profile names", () => {
  for (const source of [runtime, read("backend/docs/compatibility.md"), read("tools/tfpolicy-supervisor/README.md")]) {
    expect([...new Set(source.match(/operation\.native-policy\.v\d+/g))]).toEqual([NATIVE_AGENT_CAPABILITY]);
  }
  for (const source of [runtime, read(".env.example")]) {
    expect(source).toContain("TERRENCE_TFPOLICY_RUNTIME_PROFILE");
    expect(source).toContain("TERRENCE_AGENT_NATIVE_POLICY_PROFILE");
  }
});

test("the bundled recovery and qualification links resolve to sections of the operator handoff", () => {
  // The docs UI treats relative paths as bundled slugs. These targets live outside backend/docs.
  const handoff = read("tools/tfpolicy-engine/HANDOFF.md");
  const base = "https://github.com/essinghigh-org/terrence/blob/master/tools/tfpolicy-engine/HANDOFF.md";
  const html = Bun.markdown.html(runtime);
  expect(html).toContain(`href="${base}#release-and-recovery"`);
  expect(handoff).toMatch(/^## Release and recovery$/m);
  expect(html).toContain(`href="${base}#official-plugin-ci"`);
  expect(handoff).toMatch(/^### Official-plugin CI$/m);
  const integration = read("tools/tfpolicy-supervisor/integration/README.md");
  expect(integration).toContain("../../tfpolicy-engine/HANDOFF.md#official-plugin-ci");
  for (const source of [runtime, integration]) expect(source).toContain("admitted: false");
});
