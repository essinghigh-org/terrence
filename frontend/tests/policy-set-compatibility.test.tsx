import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { Link, MemoryRouter, Route, Routes } from "react-router-dom";
import { PolicySetDetail } from "../src/views/PolicySetDetail";
import { PolicySets } from "../src/views/PolicySets";

const originalFetch = globalThis.fetch;
afterEach((): void => {
  cleanup();
  globalThis.fetch = originalFetch;
});

function fixture(
  kind: string,
  logic: "any" | "all" | null = "any",
  canManage = true,
  failPatch = false,
  version = "1.17.0",
): string[] {
  const patches: string[] = [];
  let matchingLogic = logic;
  const fetchMock = mock(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    let data: unknown = [];
    if (url === "/api/v2/policy-sets/ps-1/tag-selectors" && init?.method === "POST") {
      if (typeof init.body !== "string") throw new Error("Expected a JSON request body");
      patches.push(init.body);
    }
    if (url === "/api/v2/organizations/acme") {
      data = { attributes: { permissions: { "can-manage-policies": canManage } } };
    } else if (url === "/api/v2/policy-sets/ps-1") {
      if (init?.method === "PATCH") {
        if (typeof init.body !== "string") throw new Error("Expected a JSON request body");
        patches.push(init.body);
        if (failPatch)
          return new Response(JSON.stringify({ errors: [{ detail: "Update rejected" }] }), {
            status: 422,
            headers: { "Content-Type": "application/vnd.api+json" },
          });
        const body = JSON.parse(init.body) as {
          data: { attributes: { "tag-selector-matching-logic": "any" | "all" | null } };
        };
        matchingLogic = body.data.attributes["tag-selector-matching-logic"];
      }
      data = {
        id: "ps-1",
        attributes: {
          name: "Guardrails",
          kind,
          "policy-tool-version": version,
          "tag-selector-matching-logic": matchingLogic,
          "tag-selectors": [{ "tag-key": "production", "tag-value": null, "is-exclude": false }],
        },
      };
    }
    return new Response(JSON.stringify({ data }), {
      headers: { "Content-Type": "application/vnd.api+json" },
    });
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return patches;
}

function page(section: "policies" | "tags" = "policies"): ReturnType<typeof render> {
  return render(
    <MemoryRouter initialEntries={["/app/acme/policy-sets/ps-1"]}>
      <Routes>
        <Route path="/app/:orgName/policy-sets/:policySetId" element={<PolicySetDetail section={section} />} />
      </Routes>
    </MemoryRouter>,
  );
}

// Regression: 5e1b98e 84649ec
test.each([
  ["1.17.0", "manager"],
  ["1.17.0", "reader"],
  ["managed", "manager"],
  ["managed", "reader"],
] as const)("native %s guidance stays accurate for a %s", async (version, role) => {
  fixture("tfpolicy", "any", role === "manager", false, version);
  const view = page();
  await view.findByText("Terraform policy requires a configured native runtime");
  expect(view.getByText(/This page does not verify runtime readiness/)).toBeTruthy();
  expect(view.getByText(/Native policy-set parameters are unsupported/)).toBeTruthy();
  expect(view.getByRole("note").textContent).toContain(
    "Unconfigured hosts, legacy agents and Stack deployments remain blocked",
  );
  expect(view.getByRole("link", { name: "Native runtime setup and limits" }).getAttribute("href")).toBe(
    "/app/docs/tfpolicy-runtime",
  );
  expect(view.getByText("TFPOLICY")).toBeTruthy();
  expect(view.getByText(`Configured version: ${version}`)).toBeTruthy();
  expect(view.queryByRole("button", { name: "Add policy" })).toBeNull();
  expect(view.queryByText(/Sentinel policies checked/)).toBeNull();
  const source = view.queryByText(/Managed selection requires a repository-root \.tfpolicy-version file/);
  expect(source !== null).toBe(version === "managed");
  if (version === "managed") {
    expect(view.getByText(/The resolved version must match the installed plugin pin/)).toBeTruthy();
  }
});

test("unknown policy kinds are not silently treated as Sentinel", async () => {
  fixture("future-engine");
  const view = page();
  await view.findByText("Unsupported policy engine");
  expect(view.getByRole("alert").textContent).toContain("Terrence cannot evaluate these policies");
  expect(view.queryByRole("link", { name: "Native runtime setup and limits" })).toBeNull();
  expect(view.queryByRole("button", { name: "Add policy" })).toBeNull();
});

test("Sentinel still offers its policy editor", async () => {
  fixture("sentinel");
  const view = page();
  expect(await view.findByRole("button", { name: "Add policy" })).toBeTruthy();
});

test("tag mode reflects backend semantics and persists all and disabled values", async () => {
  const patches = fixture("sentinel");
  const view = page("tags");
  const select = await view.findByLabelText("Tag matching mode");
  expect(view.getByText("key-only")).toBeTruthy();
  expect(view.getByText("Leave empty to match only a key-only tag, not arbitrary values.")).toBeTruthy();
  expect(
    view.getByText("Any include selector can include a workspace; any exclude selector can exclude it."),
  ).toBeTruthy();
  fireEvent.change(select, { target: { value: "all" } });
  await view.findByText(
    "All include selectors must match to include a workspace; all exclude selectors must match to exclude it.",
  );
  expect(patches[0]).toContain('"tag-selector-matching-logic":"all"');
  fireEvent.change(view.getByLabelText("Tag matching mode"), { target: { value: "disabled" } });
  await view.findByText("Tag selectors are ignored. Global scope and direct attachments still apply.");
  expect(patches[1]).toContain('"tag-selector-matching-logic":null');
});

test("read-only users cannot change tag matching mode", async () => {
  const patches = fixture("sentinel", null, false);
  const view = page("tags");
  await waitFor(() => {
    const select = view.getByLabelText("Tag matching mode") as HTMLSelectElement;
    expect(select.disabled).toBe(true);
    expect(select.value).toBe("disabled");
  });
  expect(patches).toHaveLength(0);
});

test("failed tag mode updates preserve the saved mode and display an error", async () => {
  fixture("sentinel", "any", true, true);
  const view = page("tags");
  fireEvent.change(await view.findByLabelText("Tag matching mode"), { target: { value: "all" } });
  await view.findByText(/Update rejected/);
  expect((view.getByLabelText("Tag matching mode") as HTMLSelectElement).value).toBe("any");
});

test("key-only duplicate selectors are rejected before submission", async () => {
  fixture("sentinel");
  const view = page("tags");
  fireEvent.input(await view.findByLabelText(/Tag key/), { target: { value: "production" } });
  fireEvent.click(view.getByRole("button", { name: "Add selector" }));
  expect(await view.findByText("That tag selector already exists.")).toBeTruthy();
});

test("tag selector creation preserves case-sensitive keys and values", async () => {
  const requests = fixture("sentinel");
  const view = page("tags");
  fireEvent.input(await view.findByLabelText(/Tag key/), { target: { value: "Production" } });
  fireEvent.input(view.getByLabelText("Tag value"), { target: { value: "US-East" } });
  fireEvent.click(view.getByRole("button", { name: "Add selector" }));
  await waitFor(() => {
    expect(requests).toHaveLength(1);
  });
  expect(JSON.parse(requests[0] ?? "{}")).toEqual({
    data: [{ "tag-key": "Production", "tag-value": "US-East", "is-exclude": false }],
  });
});

const setPath = "/api/v2/policy-sets/ps-1";
const orgPath = "/api/v2/organizations/acme";

function policy(id: string, sets: string[] = [], kind = "opa", managed = false) {
  return {
    id,
    type: "policies",
    attributes: {
      name: id,
      kind,
      policy: "package terraform",
      query: "data.terraform.allow",
      "enforcement-level": "mandatory",
      "source-managed": managed,
      "policy-set-count": sets.length,
    },
    relationships: { "policy-sets": { data: sets.map((set) => ({ id: set, type: "policy-sets" })) } },
  };
}

function policiesApi(mode: "shared" | "reader" | "versions" | "vcs" | "other-org" | "error" | "reject" = "shared") {
  const requests: URL[] = [];
  const changes: { method: string; path: string; body: unknown }[] = [];
  const members = [policy("require-tags", ["ps-1", "ps-2"]), policy("max-size", ["ps-1"])];
  const sets = [
    {
      id: "ps-1",
      attributes: {
        name: "Guardrails",
        kind: "opa",
        "allows-managed-policies": mode !== "versions",
        "vcs-repo": mode === "vcs" ? { identifier: "acme/guardrails" } : null,
      },
      relationships: {
        organization: { data: { id: mode === "other-org" ? "another-org" : "acme" } },
        policies: { data: members.map(({ id }) => ({ id })) },
      },
    },
    { id: "ps-2", attributes: { name: "Data safeguards", kind: "opa", "policy-count": 4 } },
  ];
  let failRead = mode === "error";
  const respond = (value: unknown, status = 200) =>
    new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/vnd.api+json" } });
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input, "http://localhost");
    requests.push(url);
    const path = url.pathname;
    const p = Number(url.searchParams.get("page[number]") ?? "1");
    const rows = (values: readonly unknown[]) =>
      respond({
        data: values.slice(p - 1, p),
        meta: { pagination: { "total-pages": values.length, "total-count": values.length } },
      });
    const method = init?.method ?? "GET";
    if (method !== "GET") {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
      changes.push({ path, method, body });
      if (mode === "reject") return respond({ errors: [{ detail: "Membership changed" }] }, 422);
      if (path === setPath + "/relationships/policies" && method === "DELETE")
        members.splice(
          members.findIndex((m) => m.id === body.data[0].id),
          1,
        );
      return new Response(null, { status: 204 });
    }
    if (path === orgPath)
      return respond({
        data: { attributes: { permissions: { "can-read-policies": true, "can-manage-policies": mode !== "reader" } } },
      });
    if (path === orgPath + "/policy-sets") return rows(sets);
    if (path === setPath) return respond({ data: sets[0] });
    if (path === "/api/v2/policy-sets/ps-2") return respond({ data: sets[1] });
    if (path === "/api/v2/policy-sets/ps-2/policies") return rows([policy("from-source", ["ps-2"], "opa", true)]);
    if (path === setPath + "/policies") {
      if (failRead) {
        failRead = false;
        return respond({ errors: [{ detail: "Policy list unavailable" }] }, 422);
      }
      return rows(members);
    }
    if (path === orgPath + "/policies") {
      if (url.searchParams.has("search[name]")) return rows([policy("max-budget")]);
      const candidates = [
        policy("already-here", ["ps-1"]),
        policy("other-kind", [], "sentinel"),
        policy("from-repository", [], "opa", true),
      ];
      return respond({
        data: [p === 1 ? policy("drift-budget") : policy("daily-cost"), ...candidates],
        meta: { pagination: { "total-pages": 2, "total-count": 11 } },
      });
    }
    return respond({ data: [] });
  }) as unknown as typeof fetch;
  return { requests, changes };
}

test("linking existing policies pages and searches on demand without copying code or moving policies", async () => {
  const api = policiesApi();
  const view = page();
  await view.findByText("require-tags");
  expect(api.requests.map((r) => r.pathname).sort()).toEqual([orgPath, setPath, setPath + "/policies"].sort());
  fireEvent.click(view.getByRole("button", { name: "Link existing" }));
  const dialog = within(await view.findByRole("dialog"));
  fireEvent.click(await dialog.findByRole("checkbox", { name: "drift-budget" }));
  expect(dialog.queryByText(/already-here|other-kind|from-repository/)).toBeNull();
  fireEvent.click(dialog.getByRole("button", { name: "Next" }));
  fireEvent.click(await dialog.findByRole("checkbox", { name: "daily-cost" }));
  fireEvent.input(dialog.getByLabelText("Search available policies"), { target: { value: "max & budget" } });
  await dialog.findByText("max-budget");
  const urls = api.requests.filter((r) => r.pathname === orgPath + "/policies");
  expect(urls.map((r) => r.searchParams.get("page[number]"))).toEqual(["1", "2", "1"]);
  expect(urls[2]?.searchParams.get("search[name]")).toBe("max & budget");
  for (const { searchParams } of urls) {
    expect(searchParams.get("filter[kind]")).toBe("opa");
    expect(searchParams.get("filter[available-for-policy-set]")).toBe("ps-1");
  }
  fireEvent.click(dialog.getByRole("button", { name: "Link 2 policies" }));
  await waitFor(() => {
    expect(view.queryByRole("dialog")).toBeNull();
  });
  expect(api.changes).toEqual([
    {
      path: setPath + "/relationships/policies",
      method: "POST",
      body: {
        data: [
          { id: "drift-budget", type: "policies" },
          { id: "daily-cost", type: "policies" },
        ],
      },
    },
  ]);
});

test("removing the last item on a page only unlinks that membership and reopens the previous page", async () => {
  const api = policiesApi();
  const view = page();
  fireEvent.click(await view.findByRole("button", { name: "Next" }));
  fireEvent.click(await view.findByRole("button", { name: "Remove from set, max-size" }));
  expect(api.changes).toHaveLength(0);
  expect(view.getByRole("dialog").textContent).toContain("stays in this organization");
  fireEvent.click(within(view.getByRole("dialog")).getByRole("button", { name: "Remove from set" }));
  await view.findByText("require-tags");
  expect(view.queryByRole("button", { name: "Next" })).toBeNull();
  expect(api.changes).toEqual([
    {
      method: "DELETE",
      path: setPath + "/relationships/policies",
      body: { data: [{ id: "max-size", type: "policies" }] },
    },
  ]);
});

test("editing shared policy code identifies the scope and preserves the OPA query", async () => {
  const api = policiesApi();
  const view = page();
  await view.findByText("Used in 2 sets");
  fireEvent.click(view.getByRole("button", { name: "Edit require-tags" }));
  expect(view.getByRole("dialog").textContent).toContain("shared by 2 sets");
  fireEvent.input(view.getByLabelText("Description"), { target: { value: "Enforce owner tags" } });
  fireEvent.click(view.getByRole("button", { name: "Save for all sets" }));
  await waitFor(() => {
    expect(view.queryByRole("dialog")).toBeNull();
  });
  expect(api.changes).toEqual([
    {
      method: "PATCH",
      path: "/api/v2/policies/require-tags",
      body: {
        data: {
          type: "policies",
          attributes: {
            name: "require-tags",
            description: "Enforce owner tags",
            kind: "opa",
            "enforcement-level": "mandatory",
            query: "data.terraform.allow",
            policy: "package terraform",
          },
        },
      },
    },
  ]);
});

test.each(["reader", "versions", "vcs"] as const)(
  "%s leaves policies visible without writing controls",
  async (mode) => {
    const api = policiesApi(mode);
    const view = page();
    await view.findByText("require-tags");
    expect(
      view.queryByRole("button", { name: /^(Link existing|Add policy|Edit require-tags|Remove from set)/ }),
    ).toBeNull();
    expect(api.changes).toHaveLength(0);
  },
);

test("another organization's set cannot open a membership picker or request policy contents", async () => {
  const api = policiesApi("other-org");
  const view = page();
  await view.findByText("Policy set not found in this organization.");
  expect(api.requests.map((r) => r.pathname).sort()).toEqual([orgPath, setPath].sort());
});

test("failed membership reads cannot masquerade as an empty set", async () => {
  policiesApi("error");
  const view = page();
  await view.findByText("Could not load policies");
  expect(view.queryByText("No policies in this set.")).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Retry" }));
  await view.findByText("require-tags");
});

test("a rejected unlink keeps the policy and the confirmation accessible", async () => {
  policiesApi("reject");
  const view = page();
  fireEvent.click(await view.findByRole("button", { name: "Remove from set, require-tags" }));
  const dialog = within(view.getByRole("dialog"));
  fireEvent.click(dialog.getByRole("button", { name: "Remove from set" }));
  expect((await dialog.findByRole("alert")).textContent).toContain("Membership changed");
  fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  expect(view.getByText("require-tags")).toBeTruthy();
});

function policyIndex() {
  return render(
    <MemoryRouter initialEntries={["/app/acme/settings/policy-sets"]}>
      <Routes>
        <Route path="/app/:orgName/settings/policy-sets" element={<PolicySets />} />
      </Routes>
    </MemoryRouter>,
  );
}

test("the set index pages and warns that deleting a set preserves manual policies", async () => {
  policiesApi();
  const view = policyIndex();
  await view.findByRole("link", { name: "Guardrails" });
  fireEvent.click(view.getByRole("button", { name: "Next" }));
  await view.findByRole("link", { name: "Data safeguards" });
  expect(view.getByText("4")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Delete Data safeguards" }));
  expect(view.getByRole("dialog").textContent).toContain("stay in the organization");
});

test("creating an OPA set leaves global scope and mandatory overrides opt-in", async () => {
  const api = policiesApi();
  const view = policyIndex();
  fireEvent.click(await view.findByRole("button", { name: "Create policy set" }));
  const dialog = within(view.getByRole("dialog"));
  fireEvent.input(dialog.getByLabelText("Name"), { target: { value: "Data safeguards" } });
  fireEvent.change(dialog.getByLabelText("Framework"), { target: { value: "opa" } });
  fireEvent.click(dialog.getByRole("button", { name: "Create policy set" }));
  await waitFor(() => {
    expect(api.changes).toHaveLength(1);
  });
  expect(api.changes[0]?.body).toEqual({
    data: {
      type: "policy-sets",
      attributes: {
        kind: "opa",
        name: "Data safeguards",
        description: null,
        global: false,
        overridable: false,
      },
    },
  });
});

test("switching sets closes old editors and a source-owned policy cannot be edited or removed", async () => {
  const api = policiesApi();
  const view = render(
    <MemoryRouter initialEntries={["/app/acme/policy-sets/ps-1"]}>
      <Link to="/app/acme/policy-sets/ps-2">Second policy set</Link>
      <Routes>
        <Route path="/app/:orgName/policy-sets/:policySetId" element={<PolicySetDetail section="policies" />} />
      </Routes>
    </MemoryRouter>,
  );
  const next = view.getByRole("link", { name: "Second policy set" });
  fireEvent.click(await view.findByRole("button", { name: "Edit require-tags" }));
  expect(view.getByRole("dialog")).toBeTruthy();
  fireEvent.click(next);
  await view.findByText("from-source");
  expect(view.queryByRole("dialog")).toBeNull();
  expect(view.queryByRole("button", { name: /Edit from-source|Remove from set/ })).toBeNull();
  expect(api.changes).toHaveLength(0);
  expect(api.requests.filter((request) => request.pathname === orgPath)).toHaveLength(1);
});
