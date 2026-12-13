import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";

import { Projects } from "../src/views/Projects";
import { isString } from "../src/lib/type-guards";
import type { JsonValue } from "../src/lib/json";

const originalFetch = globalThis.fetch;

function json(data: JsonValue, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/vnd.api+json" } });
}

function urlOf(input: string | URL | Request): string {
  return isString(input) ? input : input instanceof URL ? input.toString() : input.url;
}

afterEach((): void => {
  cleanup();
  globalThis.fetch = originalFetch;
});

test("assigns a workspace to another project via the workspace assignment dialog", async () => {
  const fetchMock = mock(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = urlOf(input);
    const method = init?.method ?? "GET";
    if (url === "/api/v2/organizations/acme/projects?page%5Bsize%5D=100" && method === "GET") {
      return json({
        data: [
          { id: "prj-1", attributes: { name: "Default" } },
          { id: "prj-2", attributes: { name: "Platform" } },
        ],
      });
    }
    if (url.startsWith("/api/v2/organizations/acme/workspaces?page%5Bsize%5D=10") && method === "GET") {
      return json({
        data: [
          {
            id: "ws-1",
            attributes: { name: "production" },
            relationships: { project: { data: { id: "prj-1", type: "projects" } } },
          },
        ],
      });
    }
    if (url === "/api/v2/organizations/acme" && method === "GET") {
      return json({
        data: { attributes: { permissions: { "can-manage-projects": true } } },
      });
    }
    if (url === "/api/v2/workspaces/ws-1" && method === "PATCH") {
      // SAFETY: the request body was JSON.stringify'd by the caller before fetch.
      const body = JSON.parse(init?.body as string) as {
        data?: { relationships?: { project?: { data?: { id?: string } } } };
      };
      expect(body.data?.relationships?.project?.data?.id).toBe("prj-2");
      return json({
        data: { id: "ws-1", attributes: { name: "production" } },
      });
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  const view = render(
    <MemoryRouter initialEntries={["/app/acme/projects"]}>
      <Routes>
        <Route path="/app/:orgName/projects" element={<Projects />} />
      </Routes>
    </MemoryRouter>,
  );

  await waitFor((): void => {
    expect(view.getByText("Platform")).toBeTruthy();
  });

  fireEvent.click(view.getByRole("button", { name: "Assign workspaces" }));
  await waitFor((): void => {
    expect(view.getByLabelText("Project for production")).toBeTruthy();
  });

  fireEvent.change(view.getByLabelText("Project for production"), { target: { value: "prj-2" } });

  await waitFor((): void => {
    const patchCall = fetchMock.mock.calls.find(
      ([callUrl, callInit]): boolean =>
        // SAFETY: the fixture field is a string per the API contract.
        urlOf(callUrl as string | URL | Request) === "/api/v2/workspaces/ws-1" && callInit?.method === "PATCH",
    );
    expect(patchCall).toBeTruthy();
  });
});

test("does not allow workspace assignment without manage-project permission", async () => {
  const fetchMock = mock(async (input: string | URL | Request, _init?: RequestInit): Promise<Response> => {
    const url = urlOf(input);
    if (url === "/api/v2/organizations/acme/projects?page%5Bsize%5D=100") {
      return json({ data: [{ id: "prj-1", attributes: { name: "Default" } }] });
    }
    if (url.startsWith("/api/v2/organizations/acme/workspaces?page%5Bsize%5D=10")) {
      return json({ data: [{ id: "ws-1", attributes: { name: "production" } }] });
    }
    if (url === "/api/v2/organizations/acme") {
      return json({ data: { attributes: { permissions: { "can-manage-projects": false } } } });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  const view = render(
    <MemoryRouter initialEntries={["/app/acme/projects"]}>
      <Routes>
        <Route path="/app/:orgName/projects" element={<Projects />} />
      </Routes>
    </MemoryRouter>,
  );

  await waitFor((): void => {
    expect(view.getByText("Default")).toBeTruthy();
  });
  expect(view.queryByRole("button", { name: "Assign workspaces" })).toBeNull();
  expect(
    fetchMock.mock.calls.some(
      ([callUrl]): boolean =>
        // SAFETY: the fixture field is a string per the API contract.
        urlOf(callUrl as string | URL | Request) === "/api/v2/workspaces/ws-1",
    ),
  ).toBeFalse();
});

test("uses server counts across pages and loads only the requested assignment page", async () => {
  const org = "/api/v2/organizations/acme";
  const calls: string[] = [];
  globalThis.fetch = mock(async (input: string | URL | Request): Promise<Response> => {
    const url = new URL(urlOf(input), "https://terrence.test");
    const page = url.searchParams.get("page[number]") ?? "1";
    calls.push(`${url.pathname}/${page}`);
    if (url.pathname === org) return json({ data: { attributes: { permissions: { "can-manage-projects": true } } } });
    if (url.pathname === `${org}/projects`) {
      return page === "1"
        ? json({
            data: [{ id: "prj-1", attributes: { name: "Personal", "workspace-count": 134 } }],
            meta: { pagination: { "next-page": 2 } },
          })
        : json({
            data: [{ id: "prj-2", attributes: { name: "Network", description: "My router", "workspace-count": 1 } }],
          });
    }
    if (url.pathname === `${org}/workspaces`) {
      if (url.searchParams.get("search[query]") === "dns") return json({ data: [] });
      return json({
        data: [
          {
            id: `ws-${page}`,
            attributes: { name: `lab-${page}` },
            relationships: { project: { data: { id: "prj-1" } } },
          },
        ],
        meta: { pagination: { "total-pages": 14 } },
      });
    }
    throw new Error(`Unexpected request: ${url.pathname}`);
  }) as unknown as typeof fetch;
  const view = render(
    <MemoryRouter initialEntries={["/app/acme/projects"]}>
      <Routes>
        <Route path="/app/:orgName/projects" element={<Projects />} />
      </Routes>
    </MemoryRouter>,
  );

  expect(await view.findByText("134 workspaces")).toBeTruthy();
  expect(calls.filter((path): boolean => path.includes("/workspaces/"))).toEqual([]);
  fireEvent.input(view.getByRole("searchbox", { name: "Search projects" }), { target: { value: "router" } });
  expect(view.queryByText("Personal")).toBeNull();
  expect(view.getByText("Network")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Assign workspaces" }));
  expect(await view.findByLabelText("Project for lab-1")).toBeTruthy();
  expect(view.getByRole("option", { name: "Personal" })).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Next" }));
  expect(await view.findByLabelText("Project for lab-2")).toBeTruthy();
  fireEvent.input(view.getByRole("searchbox", { name: "Find a workspace by name or tag" }), {
    target: { value: "dns" },
  });
  expect(await view.findByText("No matching workspaces")).toBeTruthy();
  expect(calls.filter((path): boolean => path.includes("/workspaces/"))).toEqual([
    `${org}/workspaces/1`,
    `${org}/workspaces/2`,
    `${org}/workspaces/1`,
  ]);
});
