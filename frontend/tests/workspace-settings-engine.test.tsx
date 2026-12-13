import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";

import { WorkspaceSettings } from "../src/components/WorkspaceSettings";
import { isString } from "../src/lib/type-guards";
import type { JsonObject, JsonValue } from "../src/lib/json";

const originalFetch = globalThis.fetch;

const json = (data: JsonValue, status = 200): Response =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/vnd.api+json" },
  });

const getUrl = (input: string | URL | Request): string =>
  isString(input) ? input : input instanceof URL ? input.toString() : input.url;

afterEach((): void => {
  cleanup();
  localStorage.clear();
  globalThis.fetch = originalFetch;
});

function mockOrgDefault(value: string | null): void {
  const fetchMock = mock(async (input: string | URL | Request): Promise<Response> => {
    const url = getUrl(input);
    if (url === "/api/v2/organizations/acme") {
      return json({ data: { attributes: value === null ? {} : { "default-iac-binary": value } } });
    }
    return json({ data: [] }, 404);
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
}

// Issue #600. An agent with no workspace engine ignores the organization
// default, but an explicit workspace choice must always win.
// Regression: fb375b4
test.each([
  ["agent", null, "tofu", "Terraform (agent execution default)", true],
  ["agent", null, "terraform", "Terraform (agent execution default)", false],
  ["agent", "terraform", "tofu", "Terraform (this workspace)", false],
  ["agent", "tofu", "terraform", "OpenTofu (this workspace)", false],
  ["remote", null, "tofu", "OpenTofu (organization default)", false],
  ["remote", "terraform", "tofu", "Terraform (this workspace)", false],
  ["local", "tofu", "terraform", "OpenTofu (this workspace)", false],
  ["local", null, null, "Terraform (built-in default)", false],
] as const)("shows %s engine with workspace %s and organization %s", async (mode, explicit, org, expected, warning) => {
  mockOrgDefault(org);
  const workspace = {
    id: "ws-engine",
    attributes: {
      name: "engine",
      ...(explicit === null ? {} : { "iac-binary": explicit }),
      "execution-mode": mode,
      "setting-overwrites": { "execution-mode": true },
      permissions: { "can-update": false },
    },
  };
  const view = render(<WorkspaceSettings orgName="acme" workspace={workspace} onSaved={mock()} />);
  await view.findByText(`Effective engine: ${expected}.`);
  const message = "Agent runs will use Terraform.";
  if (warning) await view.findByText(message);
  else expect(view.queryByText(message)).toBeNull();
  expect((view.getByLabelText("Execution engine") as HTMLSelectElement).value).toBe(explicit ?? "");
  expect(view.queryByRole("button", { name: "Save settings" })).toBeNull();
});

test("structured output defaults on and is read-only without workspace update access", () => {
  const workspace = {
    id: "ws-output",
    attributes: { name: "logs", "iac-binary": "tofu", permissions: { "can-update": false } },
  };
  const view = render(<WorkspaceSettings orgName="acme" workspace={workspace} onSaved={mock()} />);
  const checkbox = view.getByRole("checkbox", { name: "Structured run output" });
  expect(checkbox.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(checkbox);
  expect(checkbox.getAttribute("aria-checked")).toBe("true");
});

test("only saves structured output changes when edited and preserves the saved preference on discard", async () => {
  const workspace = {
    id: "ws-output",
    attributes: {
      name: "logs",
      "iac-binary": "tofu",
      "global-remote-state": true,
      "structured-run-output-enabled": true,
      permissions: { "can-update": true },
    },
  };
  const changes: JsonObject[] = [];
  let saved: JsonObject = workspace.attributes;
  const fetchMock = mock(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (getUrl(input) !== "/api/v2/workspaces/ws-output" || init?.method !== "PATCH" || !isString(init.body)) {
      throw new Error("Expected a workspace PATCH");
    }
    const { data } = JSON.parse(init.body) as { data: { attributes: JsonObject } };
    changes.push(data.attributes);
    saved = { ...saved, ...data.attributes };
    return json({ data: { ...workspace, attributes: saved } });
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  const view = render(<WorkspaceSettings orgName="acme" workspace={workspace} onSaved={mock()} />);
  const checkbox = view.getByRole("checkbox", { name: "Structured run output" });
  fireEvent.click(checkbox);
  fireEvent.click(view.getByRole("button", { name: "Discard" }));
  expect(checkbox.getAttribute("aria-checked")).toBe("true");
  expect(changes).toHaveLength(0);

  for (const enabled of [false, true]) {
    fireEvent.click(checkbox);
    fireEvent.click(view.getByRole("button", { name: "Save settings" }));
    await view.findByText("Settings saved.");
    expect(changes.at(-1)?.["structured-run-output-enabled"]).toBe(enabled);
    expect(checkbox.getAttribute("aria-checked")).toBe(String(enabled));
  }
  fireEvent.input(view.getByLabelText("Description"), { target: { value: "Changed" } });
  fireEvent.click(view.getByRole("button", { name: "Save settings" }));
  await view.findByText("Settings saved.");
  expect(changes).toHaveLength(3);
  expect(changes.at(-1)).not.toHaveProperty("structured-run-output-enabled");
});
