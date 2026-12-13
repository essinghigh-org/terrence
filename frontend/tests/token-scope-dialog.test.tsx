import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";

import { summarizeTokenScopes, TokenScopeDialog } from "../src/components/TokenScopeDialog";
import { isString } from "../src/lib/type-guards";
import type { JsonObject, JsonValue } from "../src/lib/json";

const originalFetch = globalThis.fetch;

function json(data: JsonValue, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/vnd.api+json" },
  });
}

function requestUrl(input: string | URL | Request): string {
  return isString(input) ? input : input instanceof URL ? input.toString() : input.url;
}

type MockOrg = Readonly<{ id: string; externalId: string }>;
type MockChild = Readonly<{ id: string; name: string }>;

/** JSON:API create-token body captured by the fetch mock. */
type PostedBody = {
  data: { type: string; attributes: JsonObject; relationships?: JsonObject };
} | null;

/** Token resource passed to onCreated. */
type CreatedToken = { id: string; type: string; attributes: JsonObject };

function mockApi(options: { orgs?: MockOrg[]; projects?: MockChild[]; workspaces?: MockChild[] } = {}) {
  const orgs: MockOrg[] = options.orgs ?? [{ id: "acme-org", externalId: "org-111" }];
  const projects: MockChild[] = options.projects ?? [];
  const workspaces: MockChild[] = options.workspaces ?? [];
  let posted: PostedBody = null;
  const fetchMock = mock(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = requestUrl(input);
    const orgName = url.split("/")[4] ?? "";
    const org = orgs.find((o): boolean => o.id === orgName);
    if (url === "/api/v2/organizations?page[size]=100") {
      return json({
        data: orgs.map((o) => ({
          id: o.id,
          type: "organizations",
          attributes: { name: o.id, "external-id": o.externalId },
        })),
      });
    }
    if (org !== undefined && url === `/api/v2/organizations/${orgName}/projects?page[size]=100`) {
      return json({
        data: projects.map((p) => ({ id: p.id, type: "projects", attributes: { name: p.name } })),
      });
    }
    if (
      org !== undefined &&
      url === `/api/v2/organizations/${orgName}/workspaces?page[size]=100&fields[workspaces]=name`
    ) {
      return json({
        data: workspaces.map((w) => ({ id: w.id, type: "workspaces", attributes: { name: w.name } })),
      });
    }
    if (url === "/api/v2/tokens" && init?.method === "POST") {
      // SAFETY: the request body was JSON.stringify'd by the caller before fetch.
      posted = JSON.parse(init.body as string);
      return json({ data: { id: "tok-1", type: "tokens", attributes: { token: "secret", scopes: null } } });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  return { postedBody: (): PostedBody => posted, fetchMock };
}

/** Testid anchors the root group plus every nested group (see TokenScopeDialog). */
function tagGroupQueries(dialog: HTMLElement) {
  const groups = (): HTMLElement[] => within(dialog).getAllByTestId("tag-group");
  const root = (): HTMLElement => groups()[0]!;
  const nested = (): HTMLElement | null => groups()[1] ?? null;
  const outsideNested = (els: HTMLElement[]): HTMLElement[] =>
    els.filter((el): boolean => !(nested()?.contains(el) ?? false));
  const inNested = (): HTMLElement[] => {
    const n = nested();
    return n === null ? [] : within(n).getAllByLabelText("Tag key");
  };
  return {
    rootKeys: (): HTMLElement[] => outsideNested(within(root()).getAllByLabelText("Tag key")),
    nestedKeys: inNested,
    rootCombinator: (): HTMLElement => outsideNested(within(root()).getAllByLabelText("Combine with"))[0]!,
    nestedCombinator: (): HTMLElement =>
      nested()!
        ? within(nested()!).getByLabelText("Combine with")
        : (() => {
            throw new Error("no nested group");
          })(),
    rootAddCondition: (): HTMLElement =>
      outsideNested(within(root()).getAllByRole("button", { name: "Add condition" }))[0]!,
    nestedAddCondition: (): HTMLElement =>
      nested()!
        ? within(nested()!).getByRole("button", { name: "Add condition" })
        : (() => {
            throw new Error("no nested group");
          })(),
  };
}

async function openFineGrainedDialog(): Promise<HTMLElement> {
  const view = render(
    <TokenScopeDialog
      open
      onOpenChange={(): void => {
        /* noop */
      }}
      onCreated={(): void => {
        /* noop */
      }}
    />,
  );
  const dialog = await view.findByRole("dialog");
  fireEvent.click(within(dialog).getByText("Fine-grained"));
  return dialog;
}

afterEach((): void => {
  cleanup();
  globalThis.fetch = originalFetch;
});

test("lists organizations from JSON:API attributes and scopes the token to the real org id", async () => {
  const { postedBody, fetchMock } = mockApi({
    orgs: [
      { id: "zorg", externalId: "org-222" },
      { id: "acme-org", externalId: "org-111" },
    ],
    projects: [{ id: "prj-1", name: "payments" }],
    workspaces: [{ id: "ws-1", name: "prod-us" }],
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  let created: CreatedToken | null = null;
  const view = render(
    <TokenScopeDialog
      open
      onOpenChange={(): void => {
        /* noop */
      }}
      onCreated={(token): void => {
        created = token;
      }}
    />,
  );

  const dialog = await view.findByRole("dialog");
  fireEvent.click(within(dialog).getByText("Fine-grained"));
  // SAFETY: the component renders this element type for the queried role/label.
  const orgSelect = within(dialog).getByLabelText("Organization") as HTMLSelectElement;
  await waitFor((): void => {
    expect(orgSelect.options.length).toBe(2);
  });
  // Sorted by display name; the option value is the DB id, not the JSON:API id.
  expect(orgSelect.options[0]?.textContent).toBe("acme-org");
  expect(orgSelect.options[0]?.value).toBe("org-111");
  expect(orgSelect.options[1]?.textContent).toBe("zorg");
  expect(orgSelect.options[1]?.value).toBe("org-222");
  expect(orgSelect.value).toBe("org-111");

  // Projects + workspaces parse name from attributes.
  await waitFor((): void => {
    expect(within(dialog).getByText("payments")).toBeTruthy();
    expect(within(dialog).getByText("prod-us")).toBeTruthy();
  });

  // Select a couple of the expanded permission grants.
  fireEvent.click(within(dialog).getByText("Lock and unlock workspaces"));
  fireEvent.click(within(dialog).getByText("Read organization audit logs"));
  fireEvent.click(within(dialog).getByText("Apply plans to planned runs"));

  fireEvent.click(within(dialog).getByRole("button", { name: "Create token" }));

  await waitFor((): void => {
    expect(postedBody()).not.toBeNull();
  });
  // SAFETY: the fixture matches the JSON:API envelope the component consumes.
  const attributes = postedBody()!.data.attributes;
  expect(attributes["scopes"]).toEqual({
    version: 1,
    orgs: ["org-111"],
    projects: null,
    workspaces: null,
    tags: null,
    permissions: {
      "workspaces:lock": true,
      "audit-logs:read": true,
      "runs:apply": true,
    },
  });
  expect(created!).toEqual({ id: "tok-1", type: "tokens", attributes: { token: "secret", scopes: null } });
});

test("fixed organization creates an organization-owned token without an organization selector", async () => {
  const { postedBody, fetchMock } = mockApi({
    orgs: [{ id: "acme-org", externalId: "org-111" }],
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  const view = render(
    <TokenScopeDialog
      open
      fixedOrganization={{ id: "org-111", name: "acme-org" }}
      onOpenChange={(): void => {
        /* noop */
      }}
      onCreated={(): void => {
        /* noop */
      }}
    />,
  );

  const dialog = await view.findByRole("dialog");
  expect(within(dialog).getByText("Create organization API token")).toBeTruthy();
  expect(within(dialog).getByText(/owned by acme-org/i)).toBeTruthy();
  expect(within(dialog).queryByRole("combobox", { name: "Organization" })).toBeNull();

  fireEvent.click(within(dialog).getByRole("button", { name: "Create token" }));
  await waitFor((): void => {
    expect(postedBody()).not.toBeNull();
  });
  expect(postedBody()!.data.relationships).toEqual({
    organization: { data: { id: "org-111", type: "organizations" } },
  });
});

// Regression: 2d13a31
test("removing any preceding condition preserves the remaining tag editors and their values", async () => {
  globalThis.fetch = mockApi().fetchMock as unknown as typeof fetch;
  const dialog = await openFineGrainedDialog();
  const q = tagGroupQueries(dialog);
  for (let i = 0; i < 3; i++) fireEvent.click(q.rootAddCondition());
  const keys = q.rootKeys();
  keys.forEach((key, index) => {
    fireEvent.input(key, { target: { value: "scope-" + index } });
  });
  for (const index of [1, 0, 0]) {
    fireEvent.click(within(dialog).getAllByRole("button", { name: "Remove condition" })[index]!);
    keys.splice(index, 1);
    const current = q.rootKeys();
    expect(current).toHaveLength(keys.length);
    for (const [position, field] of keys.entries()) expect(current[position]).toBe(field);
    expect(current.at(-1)?.getAttribute("value")).toBe("scope-3");
  }
});

test("builds a (foo=bar AND baz=bing) OR xyz=abc tag rule", async () => {
  const { postedBody, fetchMock } = mockApi();
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  const dialog = await openFineGrainedDialog();
  await waitFor((): void => {
    // SAFETY: the component renders this element type for the queried role/label.
    expect((within(dialog).getByLabelText("Organization") as HTMLSelectElement).options.length).toBe(1);
  });
  const q = tagGroupQueries(dialog);

  // First condition: foo=bar at the root.
  fireEvent.input(q.rootKeys()[0]!, { target: { value: "foo" } });
  fireEvent.input(within(dialog).getAllByLabelText("Tag value")[0]!, { target: { value: "bar" } });

  // Wrap it into a nested group, then switch that group to AND.
  fireEvent.click(within(dialog).getByRole("button", { name: "group" }));
  await waitFor((): void => {
    expect(within(dialog).getAllByTestId("tag-group").length).toBe(2);
  });
  fireEvent.change(q.nestedCombinator(), { target: { value: "AND" } });

  // Add a condition inside the nested group: baz=bing.
  fireEvent.click(q.nestedAddCondition());
  await waitFor((): void => {
    expect(q.nestedKeys().length).toBe(2);
  });
  fireEvent.input(q.nestedKeys()[1]!, { target: { value: "baz" } });
  fireEvent.input(within(dialog).getAllByLabelText("Tag value")[1]!, { target: { value: "bing" } });

  // Add a sibling condition at the root: xyz=abc. (foo=bar was wrapped into
  // the nested group, so the root has exactly one key row again.)
  fireEvent.click(q.rootAddCondition());
  await waitFor((): void => {
    expect(q.rootKeys().length).toBe(1);
  });
  fireEvent.input(q.rootKeys()[0]!, { target: { value: "xyz" } });
  fireEvent.input(within(dialog).getAllByLabelText("Tag value")[2]!, { target: { value: "abc" } });

  // Live label renders the nested expression.
  await waitFor((): void => {
    expect(within(dialog).getByText("(foo=bar AND baz=bing) OR xyz=abc")).toBeTruthy();
  });

  fireEvent.click(within(dialog).getByRole("button", { name: "Create token" }));
  await waitFor((): void => {
    expect(postedBody()).not.toBeNull();
  });
  // SAFETY: the fixture matches the JSON:API envelope the component consumes.
  const attributes = postedBody()!.data.attributes;
  expect(attributes["scopes"]).toEqual({
    version: 1,
    orgs: ["org-111"],
    projects: null,
    workspaces: null,
    tags: {
      combinator: "OR",
      rules: [
        {
          combinator: "AND",
          rules: [
            { key: "foo", value: "bar" },
            { key: "baz", value: "bing" },
          ],
        },
        { key: "xyz", value: "abc" },
      ],
    },
    permissions: {},
  });
});

test("root combinator changes leave nested groups untouched, and empty rows are pruned", async () => {
  const { postedBody, fetchMock } = mockApi();
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  const dialog = await openFineGrainedDialog();
  await waitFor((): void => {
    // SAFETY: the component renders this element type for the queried role/label.
    expect((within(dialog).getByLabelText("Organization") as HTMLSelectElement).options.length).toBe(1);
  });
  const q = tagGroupQueries(dialog);

  // Build foo=bar OR baz=bing inside a nested group (default OR), then flip
  // the ROOT to AND: the payload must show root AND + nested OR. If a bug
  // made nested groups follow the root combinator, the nested OR would
  // silently become AND and the assertion would fail.
  fireEvent.input(q.rootKeys()[0]!, { target: { value: "foo" } });
  fireEvent.input(within(dialog).getAllByLabelText("Tag value")[0]!, { target: { value: "bar" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "group" }));
  await waitFor((): void => {
    expect(within(dialog).getAllByTestId("tag-group").length).toBe(2);
  });
  fireEvent.click(q.nestedAddCondition());
  await waitFor((): void => {
    expect(q.nestedKeys().length).toBe(2);
  });
  fireEvent.input(q.nestedKeys()[1]!, { target: { value: "baz" } });
  fireEvent.input(within(dialog).getAllByLabelText("Tag value")[1]!, { target: { value: "bing" } });

  fireEvent.change(q.rootCombinator(), { target: { value: "AND" } });

  // The empty root row (added below) must be pruned from the payload.
  fireEvent.click(q.rootAddCondition());
  await waitFor((): void => {
    expect(q.rootKeys().length).toBe(1);
  });

  fireEvent.click(within(dialog).getByRole("button", { name: "Create token" }));
  await waitFor((): void => {
    expect(postedBody()).not.toBeNull();
  });
  // SAFETY: the fixture matches the JSON:API envelope the component consumes.
  const attributes = postedBody()!.data.attributes;
  expect(attributes["scopes"]).toEqual({
    version: 1,
    orgs: ["org-111"],
    projects: null,
    workspaces: null,
    tags: {
      combinator: "AND",
      rules: [
        {
          combinator: "OR",
          rules: [
            { key: "foo", value: "bar" },
            { key: "baz", value: "bing" },
          ],
        },
      ],
    },
    permissions: {},
  });
});

test("supports permission presets (Read-only, All, Clear) and search filtering", async () => {
  const { postedBody, fetchMock } = mockApi({
    projects: [
      { id: "prj-1", name: "payments" },
      { id: "prj-2", name: "auth" },
    ],
    workspaces: [
      { id: "ws-1", name: "prod-us" },
      { id: "ws-2", name: "staging" },
    ],
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  const dialog = await openFineGrainedDialog();
  await waitFor((): void => {
    expect((within(dialog).getByLabelText("Organization") as HTMLSelectElement).options.length).toBe(1);
  });
  await waitFor((): void => {
    expect(within(dialog).getByText("payments")).toBeTruthy();
  });

  // Click Read-only preset button
  fireEvent.click(within(dialog).getByRole("button", { name: "Select read-only permissions" }));
  expect(within(dialog).getByText("Read workspace metadata and settings")).toBeTruthy();

  // Filter permissions with search input
  const permSearch = within(dialog).getByPlaceholderText("Search permissions by action or resource…");
  fireEvent.input(permSearch, { target: { value: "audit" } });
  expect(within(dialog).getByText("Read organization audit logs")).toBeTruthy();
  expect(within(dialog).queryByText("Lock and unlock workspaces")).toBeNull();

  // Clear search
  fireEvent.input(permSearch, { target: { value: "" } });

  // Clear all permissions
  fireEvent.click(within(dialog).getByRole("button", { name: "Clear all permissions" }));

  // Quick select all projects
  fireEvent.click(within(dialog).getByRole("button", { name: "Select all projects" }));

  // Select read-only again before submission
  fireEvent.click(within(dialog).getByRole("button", { name: "Select read-only permissions" }));

  fireEvent.click(within(dialog).getByRole("button", { name: "Create token" }));
  await waitFor((): void => {
    expect(postedBody()).not.toBeNull();
  });

  const attributes = postedBody()!.data.attributes;
  const scopes = attributes["scopes"] as { projects: string[]; permissions: Record<string, boolean> };
  expect(scopes.projects).toEqual(["prj-1", "prj-2"]);
  expect(scopes.permissions["workspaces:read"]).toBe(true);
  expect(scopes.permissions["workspaces:write"]).toBeUndefined();
  expect(scopes.permissions["runs:read"]).toBe(true);
  expect(scopes.permissions["runs:apply"]).toBeUndefined();
});

test("plan preset keeps its explicit grants in the visible and stored summaries", async () => {
  const { postedBody, fetchMock } = mockApi();
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  const dialog = await openFineGrainedDialog();
  await waitFor((): void => {
    expect((within(dialog).getByLabelText("Organization") as HTMLSelectElement).options.length).toBe(1);
  });

  fireEvent.click(within(dialog).getByRole("button", { name: "Select plan automation permissions" }));
  const summary = within(dialog).getByTestId("token-scope-summary");
  expect(summary.textContent).toContain("actions: runs:plan, runs:read, state:read, variables:read, workspaces:read");
  expect(summary.textContent).toContain("expiry: account policy");

  fireEvent.click(within(dialog).getByRole("button", { name: "Create token" }));
  await waitFor((): void => {
    expect(postedBody()).not.toBeNull();
  });
  const scopes = postedBody()!.data.attributes["scopes"];
  expect(summary.textContent).toContain(summarizeTokenScopes(scopes));
  expect(summarizeTokenScopes(scopes, null)).toContain("expires: never");
});

test("AI assistant replaces broad grants and preserves the selected workspace", async () => {
  const { postedBody, fetchMock } = mockApi({ workspaces: [{ id: "ws-dns", name: "dns" }] });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  const dialog = within(await openFineGrainedDialog());
  const workspace = await dialog.findByText("dns");
  const summary = dialog.getByTestId("token-scope-summary");
  expect(summary.textContent).toContain("all workspaces");
  fireEvent.click(workspace);
  fireEvent.click(dialog.getByRole("button", { name: "Select apply automation permissions" }));
  const assistant = dialog.getByRole("button", { name: "Select AI assistant permissions" });
  expect(assistant.getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(assistant);
  expect(assistant.getAttribute("aria-pressed")).toBe("true");
  expect(summary.textContent).toContain("1 selected workspace");
  expect(summary.textContent).not.toContain("all projects");
  fireEvent.click(dialog.getByRole("button", { name: "Create token" }));
  await waitFor((): void => {
    expect(postedBody()?.data.attributes["scopes"]).toEqual({
      version: 1,
      orgs: ["org-111"],
      projects: null,
      workspaces: ["ws-dns"],
      tags: null,
      permissions: { "workspaces:read": true, "runs:read": true },
    });
  });
});

test("an explicitly empty selector never describes a token as having access to all workspaces", () => {
  expect(summarizeTokenScopes({ orgs: ["org-111"], workspaces: [] })).toContain("no workspaces");
  expect(summarizeTokenScopes({ orgs: ["org-111"], projects: [], workspaces: null })).toContain("no workspaces");
});
