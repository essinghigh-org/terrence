import { afterEach, expect, jest, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";

import { RegistrySettingsRedirect } from "../src/App";
import { clearProviderIconCacheForTests, ProviderIcon } from "../src/components/ProviderIcon";
import { Registry } from "../src/views/Registry";
import { RegistryModuleDetail } from "../src/views/RegistryModuleDetail";
import { RegistryProviderDetail } from "../src/views/RegistryProviderDetail";
import {
  compareRegistryVersions,
  highestUsableRegistryVersion,
  registryModuleVersionFromResource,
} from "../src/lib/registry";
import { isString } from "../src/lib/type-guards";
import type { JsonValue } from "../src/lib/json";

const originalFetch = globalThis.fetch;
const json = (data: JsonValue, status = 200): Response =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/vnd.api+json" },
  });
const urlOf = (input: string | URL | Request): string =>
  isString(input) ? input : input instanceof URL ? input.toString() : input.url;

function changeInput(element: HTMLElement, value: string): void {
  fireEvent.input(element, { target: { value } });
  fireEvent.change(element, { target: { value } });
}

function LocationProbe(): React.JSX.Element {
  const location = useLocation();
  return (
    <span data-testid="location">
      {location.pathname}
      {location.search}
    </span>
  );
}

const moduleResource = (canManage = false) => ({
  id: "mod-network",
  type: "registry-modules",
  attributes: {
    name: "network",
    namespace: "acme",
    provider: "aws",
    "provider-source": "hashicorp/aws",
    description: "Reusable network foundations.",
    status: "setup_complete",
    "publishing-mechanism": "vcs",
    "publishing-workflow": "tag",
    "created-at": "2026-08-01T12:00:00.000Z",
    "updated-at": "2026-08-02T12:00:00.000Z",
    "last-successful-sync-at": "2026-08-02T12:00:00.000Z",
    "version-statuses": [
      { version: "2.0.0", status: "ok", deprecated: false, revoked: false },
      { version: "1.0.0", status: "ok", deprecated: false, revoked: false },
    ],
    "vcs-repo": {
      identifier: "acme/terraform-network",
      "display-identifier": "acme/terraform-network",
      "repository-url": "https://github.com/acme/terraform-network",
      "source-directory": "modules/network",
      "tag-prefix": "network-v",
    },
    permissions: { "can-delete": canManage, "can-resync": canManage, "can-retry": canManage },
  },
});

const section = (path: string, readme: string) => ({
  path,
  readme,
  description: "Network module",
  inputs: [
    { name: "region", type: "string", description: "AWS region", required: true, sensitive: false, nullable: false },
    {
      name: "zones",
      type: "list(string)",
      description: "Availability zones",
      defaultValue: ["a", "b"],
      required: false,
      sensitive: false,
      nullable: true,
    },
  ],
  outputs: [{ name: "vpc_id", description: "VPC identifier", sensitive: false }],
  providers: [{ name: "aws", source: "hashicorp/aws", versionConstraint: ">= 5.0" }],
  modules: [{ name: "labels", source: "terraform-aws-modules/label/null", versionConstraint: "1.0.0" }],
  resources: [
    { name: "main", type: "aws_vpc", mode: "managed" },
    { name: "current", type: "aws_caller_identity", mode: "data" },
  ],
});

const versionResource = (id: string, version: string, readme: string) => ({
  id,
  type: "registry-module-versions",
  attributes: {
    version,
    status: "ok",
    deprecated: false,
    revoked: false,
    "published-at": "2026-08-02T12:00:00.000Z",
    tag: `network-v${version}`,
    "commit-sha": "0123456789abcdef",
    metadata: {
      ...section(".", readme),
      submodules: [section("modules/child", "# Child docs")],
      examples: [section("examples/basic", "# Basic example")],
      diagnostics: [],
    },
  },
});

afterEach((): void => {
  cleanup();
  clearProviderIconCacheForTests();
  globalThis.fetch = originalFetch;
});

test("orders registry releases by SemVer and skips revoked releases", () => {
  expect(compareRegistryVersions("1.10.0", "1.9.0")).toBeGreaterThan(0);
  expect(compareRegistryVersions("100000000000000000000.0.0", "99999999999999999999.0.0")).toBeGreaterThan(0);
  expect(compareRegistryVersions("2.0.0-rc.1", "2.0.0")).toBeLessThan(0);
  expect(
    highestUsableRegistryVersion([
      { version: "10.0.0", status: "ok", deprecated: false, revoked: true },
      { version: "2.0.0", status: "ok", deprecated: true, revoked: false },
      { version: "1.0.0", status: "ok", deprecated: false, revoked: false },
    ])?.version,
  ).toBe("2.0.0");
});

// Regression: f5e9683
test("the latest usable release is independent of input order and ignores unpublished releases", () => {
  const candidates = ["2.0.0-rc.10", "2.0.0-rc.2", "2.0.0-alpha", "2.0.0-BETA", "1.9.0"];
  const excluded = [
    { version: "4.0.0", status: "ok", revoked: true },
    { version: "3.0.0", status: "pending", revoked: false },
  ];
  for (const a of candidates)
    for (const b of candidates)
      for (const c of candidates) {
        const input = [a, b, c];
        const releases = input.map((version) => ({ version, status: "ok", revoked: false }));
        const highest = candidates.find((version): boolean => input.includes(version));
        expect(highestUsableRegistryVersion([...excluded, ...releases])?.version).toBe(highest);
      }
  expect(highestUsableRegistryVersion(excluded)).toBeUndefined();
});

test("reads both registry metadata spellings and preserves explicit null and falsy defaults", () => {
  for (const value of [false, 0, "", null, ["one", "two"]]) {
    for (const camelCase of [true, false]) {
      const version = registryModuleVersionFromResource({
        attributes: {
          metadata: {
            inputs: [{ name: "settings", type: "any", [camelCase ? "defaultValue" : "default-value"]: value }],
            modules: [{ name: "network", [camelCase ? "versionConstraint" : "version-constraint"]: "~> 1.0" }],
          },
        },
      });
      expect(version.metadata?.inputs[0]?.defaultValue).toEqual(value);
      expect(version.metadata?.modules[0]?.versionConstraint).toBe("~> 1.0");
    }
  }
});

test("browses and filters registry rows with distinct module permissions", async () => {
  const requests: string[] = [];
  // SAFETY: the mock's handling mirrors the backend contract for this test.
  globalThis.fetch = mock(async (input: string | URL | Request): Promise<Response> => {
    const url = urlOf(input);
    requests.push(url);
    if (url.startsWith("/api/v2/provider-icons?"))
      return json({
        data: [
          {
            id: "hashicorp/aws",
            type: "provider-icons",
            attributes: { "icon-url": "/icons/providers/hashicorp-aws.svg" },
          },
          {
            id: "acme/sendgrid",
            type: "provider-icons",
            attributes: { "icon-url": "/icons/providers/acme-sendgrid.svg" },
          },
        ],
      });
    if (url === "/api/v2/organizations/acme")
      return json({
        data: { attributes: { permissions: { "can-manage-providers": true, "can-manage-modules": false } } },
      });
    if (url.startsWith("/api/v2/organizations/acme/registry-modules?"))
      return json({
        data: [moduleResource()],
        meta: { pagination: { "total-pages": 2, "total-count": 1 }, providers: ["aws", "azurerm"] },
      });
    if (url === "/api/v2/organizations/acme/registry-providers")
      return json({
        data: [
          {
            id: "provider-sendgrid",
            attributes: {
              name: "sendgrid",
              namespace: "acme",
              "registry-name": "private",
              "created-at": "2026-08-01T12:00:00.000Z",
            },
          },
        ],
      });
    throw new Error(`Unexpected request: ${url}`);
  }) as unknown as typeof fetch;

  const view = render(
    <MemoryRouter initialEntries={["/app/acme/registry"]}>
      <Routes>
        <Route
          path="/app/:orgName/registry"
          element={
            <>
              <Registry />
              <LocationProbe />
            </>
          }
        />
      </Routes>
    </MemoryRouter>,
  );
  expect(view.getByRole("heading", { name: "Private registry" })).toBeTruthy();
  expect(view.getByRole("link", { name: "Modules" }).getAttribute("aria-current")).toBe("page");
  const title = await view.findByText("network");
  expect(title.closest("a")?.getAttribute("href")).toBe("/app/acme/registry/modules/acme/network/aws");
  expect(view.getByText("acme/terraform-network")).toBeTruthy();
  expect(view.getByText("Git tag")).toBeTruthy();
  expect(view.getByText(/Ready · Synced/)).toBeTruthy();
  await waitFor((): void => {
    expect(view.getByAltText("aws provider logo")).toBeTruthy();
  });
  const moduleIconRequest = requests.find((url): boolean => url.startsWith("/api/v2/provider-icons?"));
  const moduleIconNames = new URL(moduleIconRequest ?? "", "http://terrence.test").searchParams.getAll("provider-name");
  expect(moduleIconNames).toContain("hashicorp/aws");
  expect(moduleIconNames).not.toContain("aws");
  expect(view.queryByRole("button", { name: "Publish module" })).toBeNull();
  expect(view.getByRole("option", { name: "azurerm" })).toBeTruthy();

  changeInput(view.getByRole("searchbox", { name: "Search registry" }), "net");
  fireEvent.change(view.getByRole("combobox", { name: "Filter by provider" }), { target: { value: "aws" } });
  fireEvent.change(view.getByRole("combobox", { name: "Filter by publishing type" }), { target: { value: "vcs" } });
  fireEvent.change(view.getByRole("combobox", { name: "Sort registry" }), { target: { value: "name" } });
  await waitFor((): void => {
    const latest = new URL(
      requests.filter((url): boolean => url.includes("registry-modules?")).at(-1) ?? "",
      "http://localhost",
    );
    expect(latest.searchParams.get("q")).toBe("net");
    expect(latest.searchParams.get("filter[provider]")).toBe("aws");
    expect(latest.searchParams.get("filter[publishing_mechanism]")).toBe("vcs");
    expect(latest.searchParams.get("sort")).toBe("name");
    const location = new URL(view.getByTestId("location").textContent ?? "", "http://localhost");
    expect(location.pathname).toBe("/app/acme/registry");
    expect(location.searchParams.get("q")).toBe("net");
    expect(location.searchParams.get("provider")).toBe("aws");
    expect(location.searchParams.get("publishing")).toBe("vcs");
    expect(location.searchParams.get("sort")).toBe("name");
  });
  fireEvent.click(view.getByRole("button", { name: "Next" }));
  await waitFor((): void => {
    expect(requests.some((url): boolean => url.includes("page%5Bnumber%5D=2"))).toBeTrue();
  });

  fireEvent.click(view.getByRole("link", { name: "Providers" }));
  changeInput(view.getByRole("searchbox", { name: "Search registry" }), "");
  const provider = await view.findByText("sendgrid");
  expect(provider.closest("a")?.getAttribute("href")).toBe("/app/acme/registry/providers/acme/sendgrid");
  expect(view.queryByAltText("sendgrid provider logo")).toBeNull();
  changeInput(view.getByRole("searchbox", { name: "Search registry" }), "missing");
  await view.findByText("No providers match your filters");
  fireEvent.click(view.getByRole("button", { name: "Clear filters" }));
  await view.findByText("sendgrid");
  fireEvent.change(view.getByRole("combobox", { name: "Sort providers" }), { target: { value: "name" } });
  expect(requests.filter((url): boolean => url.endsWith("/registry-providers"))).toHaveLength(1);
  expect(requests.filter((url): boolean => url.startsWith("/api/v2/provider-icons?")).length).toBe(1);
});

test("renders the provider icon fallback after artwork loading fails", async () => {
  // SAFETY: the mock's handling mirrors the provider-icon endpoint contract.
  globalThis.fetch = mock(async (input: string | URL | Request): Promise<Response> => {
    const url = urlOf(input);
    if (url.startsWith("/api/v2/provider-icons?"))
      return json({
        data: [
          {
            id: "example/widget",
            type: "provider-icons",
            attributes: { "icon-url": "/icons/providers/missing.svg" },
          },
        ],
      });
    throw new Error(`Unexpected request: ${url}`);
  }) as unknown as typeof fetch;

  const view = render(
    <ProviderIcon
      alt="widget provider logo"
      fallback={<span data-testid="provider-icon-fallback">Provider icon fallback</span>}
      providerName="example/widget"
    />,
  );
  const image = await view.findByAltText("widget provider logo");
  fireEvent.error(image);
  await waitFor((): void => {
    expect(view.getByTestId("provider-icon-fallback")).toBeTruthy();
  });
});

test("uses provider dependency sources without guessing namespaces", async () => {
  const requests: string[] = [];
  globalThis.fetch = mock(async (input: string | URL | Request): Promise<Response> => {
    const url = urlOf(input);
    requests.push(url);
    if (url.startsWith("/api/v2/provider-icons?")) {
      const parsed = new URL(url, "http://terrence.test");
      const names = parsed.searchParams.getAll("provider-name");
      return json({
        data: names.map((name) => ({
          id: name,
          type: "provider-icons",
          attributes: {
            "icon-url": name.startsWith("registry.opentofu.org/")
              ? null
              : `/api/v2/provider-icons/${name.startsWith("registry.terraform.io/") ? name : `registry.terraform.io/${name}`}`,
          },
        })),
      });
    }
    throw new Error(`Unexpected request: ${url}`);
  }) as unknown as typeof fetch;

  const view = render(
    <div>
      <ProviderIcon alt="cloudflare provider logo" providerName="  REGISTRY.TERRAFORM.IO/Cloudflare/Cloudflare  " />
      <ProviderIcon alt="github provider logo" providerName="registry.terraform.io/integrations/github" />
      <ProviderIcon alt="tfe provider logo" providerName="registry.terraform.io/hashicorp/tfe" />
      <ProviderIcon alt="community provider logo" providerName="acme/widgets" />
      <ProviderIcon alt="opentofu provider logo" providerName="registry.opentofu.org/acme/widgets" />
    </div>,
  );

  await waitFor((): void => {
    expect(requests).toHaveLength(1);
  });
  const requestUrl = new URL(requests[0] ?? "", "http://terrence.test");
  expect(requestUrl.searchParams.getAll("provider-name").sort()).toEqual([
    "acme/widgets",
    "registry.opentofu.org/acme/widgets",
    "registry.terraform.io/cloudflare/cloudflare",
    "registry.terraform.io/hashicorp/tfe",
    "registry.terraform.io/integrations/github",
  ]);
  expect(requests[0]).not.toContain("hashicorp%2Fcloudflare");
  expect(requests[0]).not.toContain("hashicorp%2Fgithub");

  await waitFor((): void => {
    expect(view.getByAltText("cloudflare provider logo").getAttribute("src")).toBe(
      "/api/v2/provider-icons/registry.terraform.io/cloudflare/cloudflare",
    );
    expect(view.getByAltText("github provider logo").getAttribute("src")).toBe(
      "/api/v2/provider-icons/registry.terraform.io/integrations/github",
    );
    expect(view.getByAltText("tfe provider logo").getAttribute("src")).toBe(
      "/api/v2/provider-icons/registry.terraform.io/hashicorp/tfe",
    );
    expect(view.getByAltText("community provider logo").getAttribute("src")).toBe(
      "/api/v2/provider-icons/registry.terraform.io/acme/widgets",
    );
  });
  expect(view.queryByAltText("opentofu provider logo")).toBeNull();
});

test("shows loading, retryable errors, and an honest empty state", async () => {
  let attempts = 0;
  let resolveFirst!: (response: Response) => void;
  const first = new Promise<Response>((resolve): void => {
    resolveFirst = resolve;
  });
  // SAFETY: the mock's handling mirrors the backend contract for this test.
  globalThis.fetch = mock(async (input: string | URL | Request): Promise<Response> => {
    const url = urlOf(input);
    if (url === "/api/v2/organizations/acme")
      return json({ data: { attributes: { permissions: { "can-manage-modules": true } } } });
    if (url.startsWith("/api/v2/organizations/acme/registry-modules?")) {
      attempts += 1;
      if (attempts === 1) return first;
      return json({ data: [], meta: { pagination: { "total-pages": 1 }, providers: [] } });
    }
    throw new Error(`Unexpected request: ${url}`);
  }) as unknown as typeof fetch;

  const view = render(
    <MemoryRouter initialEntries={["/app/acme/registry"]}>
      <Routes>
        <Route path="/app/:orgName/registry" element={<Registry />} />
      </Routes>
    </MemoryRouter>,
  );
  expect(view.getByRole("status").textContent).toContain("Loading registry");
  resolveFirst(json({ errors: [{ detail: "Registry service unavailable" }] }, 503));
  await view.findByText("Registry service unavailable");
  fireEvent.click(view.getByRole("button", { name: "Try again" }));
  await view.findByText("No private modules");
  expect(view.getByRole("button", { name: "Publish module" })).toBeTruthy();
});

test("suppresses provider browse controls for a confirmed empty collection", async () => {
  // SAFETY: the mock's handling mirrors the backend contract for this test.
  globalThis.fetch = mock(async (input: string | URL | Request): Promise<Response> => {
    const url = urlOf(input);
    if (url === "/api/v2/organizations/acme")
      return json({ data: { attributes: { permissions: { "can-manage-modules": true } } } });
    if (url === "/api/v2/organizations/acme/registry-providers") return json({ data: [], meta: { "total-count": 0 } });
    throw new Error(`Unexpected request: ${url}`);
  }) as unknown as typeof fetch;

  const view = render(
    <MemoryRouter initialEntries={["/app/acme/registry?tab=providers"]}>
      <Routes>
        <Route path="/app/:orgName/registry" element={<Registry />} />
      </Routes>
    </MemoryRouter>,
  );
  await view.findByText("No private providers");
  expect(view.getByRole("link", { name: "Read the registry guide" }).getAttribute("href")).toBe("/app/docs/registry");
  expect(view.queryByRole("searchbox", { name: "Search registry" })).toBeNull();
  expect(view.queryByRole("region", { name: "Registry browse controls" })).toBeNull();
});

test("renders version-specific module documentation, usage, lifecycle, and keyboard tabs", async () => {
  const requests: Readonly<{ method: string; url: string }>[] = [];
  // SAFETY: the mock's handling mirrors the backend contract for this test.
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = urlOf(input);
    const method = init?.method ?? "GET";
    requests.push({ method, url });
    if (url === "/api/v2/organizations/acme/registry-modules/private/acme/network/aws")
      return json({ data: moduleResource(true) });
    if (url.endsWith("/registry-modules/mod-network/tag-bindings"))
      return json({
        data: [{ id: "tagb-team", type: "tag-bindings", attributes: { key: "team", value: "platform" } }],
      });
    if (url === "/api/v2/registry-modules/mod-network/versions")
      return json({
        data: [
          versionResource("version-2", "2.0.0", "# Version two"),
          versionResource("version-1", "1.0.0", "# Root docs"),
        ],
      });
    if (url === "/api/v2/registry-module-versions/version-1" && method === "PATCH")
      return json({ data: versionResource("version-1", "1.0.0", "# Root docs") });
    throw new Error(`Unexpected request: ${method} ${url}`);
  }) as unknown as typeof fetch;

  const view = render(
    <MemoryRouter initialEntries={["/app/acme/registry/modules/acme/network/aws?version=1.0.0"]}>
      <Routes>
        <Route path="/app/:orgName/registry/modules/:namespace/:name/:provider" element={<RegistryModuleDetail />} />
      </Routes>
    </MemoryRouter>,
  );
  await view.findByRole("heading", { name: "Root docs" });
  expect(view.getByText(/localhost\/acme\/network\/aws/)).toBeTruthy();
  expect(view.getByText(/<TERRAFORM_API_TOKEN>/)).toBeTruthy();
  expect(view.getByRole("button", { name: "Settings" })).toBeTruthy();
  await view.findByText("team: platform");
  expect(view.getByRole("button", { name: "Edit tags" })).toBeTruthy();

  fireEvent.click(view.getByRole("tab", { name: /Inputs/ }));
  expect(view.getByText("Required")).toBeTruthy();
  expect(view.getByText("Optional")).toBeTruthy();
  expect(view.getByText('["a","b"]')).toBeTruthy();
  expect(view.getByRole("tabpanel", { name: /Inputs/ })).toBeTruthy();
  fireEvent.click(view.getByRole("tab", { name: /Outputs/ }));
  expect(view.getByText("vpc_id")).toBeTruthy();
  fireEvent.click(view.getByRole("tab", { name: /Dependencies/ }));
  expect(view.getByText("hashicorp/aws")).toBeTruthy();
  expect(view.getByText(">= 5.0")).toBeTruthy();
  expect(view.getByText("labels")).toBeTruthy();
  fireEvent.click(view.getByRole("tab", { name: /Resources/ }));
  expect(view.getByText("aws_vpc.main")).toBeTruthy();
  expect(view.getByText("Data source")).toBeTruthy();
  const resourcesTab = view.getByRole("tab", { name: /Resources/ });
  resourcesTab.focus();
  fireEvent.keyDown(resourcesTab, { key: "ArrowLeft" });
  expect(view.getByRole("tab", { name: /Dependencies/ }).getAttribute("aria-selected")).toBe("true");
  fireEvent.keyDown(view.getByRole("tab", { name: /Dependencies/ }), { key: "Home" });
  expect(document.activeElement).toBe(view.getByRole("tab", { name: "README" }));
  fireEvent.keyDown(view.getByRole("tab", { name: "README" }), { key: "End" });
  expect(document.activeElement).toBe(resourcesTab);

  fireEvent.change(view.getByLabelText("Documentation section"), { target: { value: "modules/child" } });
  fireEvent.click(view.getByRole("tab", { name: "README" }));
  expect(view.getByRole("heading", { name: "Child docs" })).toBeTruthy();
  expect(view.getByText(/localhost\/acme\/network\/aws\/\/modules\/child/)).toBeTruthy();
  fireEvent.change(view.getByRole("combobox", { name: "Select module version" }), { target: { value: "2.0.0" } });
  expect(view.getByRole("heading", { name: "Version two" })).toBeTruthy();
  expect(view.queryByText(/aws\/\/modules\/child/)).toBeNull();

  fireEvent.change(view.getByRole("combobox", { name: "Select module version" }), { target: { value: "1.0.0" } });
  fireEvent.click(view.getByRole("button", { name: "Deprecate" }));
  await waitFor((): void => {
    expect(
      requests.some(
        (request): boolean => request.method === "PATCH" && request.url.endsWith("/registry-module-versions/version-1"),
      ),
    ).toBeTrue();
  });
});

test("keeps module management hidden from a read-only detail viewer", async () => {
  // SAFETY: the mock's handling mirrors the backend contract for this test.
  globalThis.fetch = mock(async (input: string | URL | Request): Promise<Response> => {
    const url = urlOf(input);
    if (url.endsWith("/organizations/acme/registry-modules/private/acme/network/aws"))
      return json({ data: moduleResource(false) });
    if (url.endsWith("/registry-modules/mod-network/tag-bindings"))
      return json({
        data: [{ id: "tagb-team", type: "tag-bindings", attributes: { key: "team", value: "platform" } }],
      });
    if (url.endsWith("/registry-modules/mod-network/versions"))
      return json({ data: [versionResource("version-1", "1.0.0", "# Root docs")] });
    throw new Error(`Unexpected request: ${url}`);
  }) as unknown as typeof fetch;
  const view = render(
    <MemoryRouter initialEntries={["/app/acme/registry/modules/acme/network/aws?version=1.0.0"]}>
      <Routes>
        <Route path="/app/:orgName/registry/modules/:namespace/:name/:provider" element={<RegistryModuleDetail />} />
      </Routes>
    </MemoryRouter>,
  );
  await view.findByRole("heading", { name: "Root docs" });
  await view.findByText("team: platform");
  expect(view.queryByRole("button", { name: "Edit tags" })).toBeNull();
  expect(view.queryByRole("button", { name: "Settings" })).toBeNull();
  expect(view.queryByRole("button", { name: "Add version" })).toBeNull();
  expect(view.queryByText("Manage version")).toBeNull();
});

test("keeps legacy registry settings URLs as redirects", async () => {
  const modules = render(
    <MemoryRouter initialEntries={["/app/acme/settings/registry-modules"]}>
      <Routes>
        <Route path="/app/:orgName/settings/registry-modules" element={<RegistrySettingsRedirect tab="modules" />} />
        <Route path="/app/:orgName/registry" element={<LocationProbe />} />
      </Routes>
    </MemoryRouter>,
  );
  await modules.findByText("/app/acme/registry");
  modules.unmount();

  const providers = render(
    <MemoryRouter initialEntries={["/app/acme/settings/registry-providers"]}>
      <Routes>
        <Route
          path="/app/:orgName/settings/registry-providers"
          element={<RegistrySettingsRedirect tab="providers" />}
        />
        <Route path="/app/:orgName/registry" element={<LocationProbe />} />
      </Routes>
    </MemoryRouter>,
  );
  await providers.findByText("/app/acme/registry?tab=providers");
});

test("Azure module settings restore and save submodule ingress without republishing existing versions", async () => {
  let patch: JsonValue | undefined;
  const resource = moduleResource(true);
  const azureResource = {
    ...resource,
    attributes: {
      ...resource.attributes,
      "vcs-repo": {
        ...resource.attributes["vcs-repo"],
        "repository-url": "https://dev.azure.com/acme/project/_git/terraform-aws-network",
        "ingress-submodules": true,
      },
    },
  };
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = urlOf(input);
    if (url === "/api/v2/organizations/acme/registry-modules/private/acme/network/aws") {
      if (init?.method === "PATCH") patch = JSON.parse(init.body as string) as JsonValue;
      return json({ data: azureResource });
    }
    if (url.endsWith("/tag-bindings")) return json({ data: [] });
    if (url === "/api/v2/registry-modules/mod-network/versions")
      return json({ data: [versionResource("v1", "1.0.0", "# Module docs")] });
    throw new Error(`Unexpected request ${url}`);
  }) as unknown as typeof fetch;
  const view = render(
    <MemoryRouter initialEntries={["/app/acme/registry/modules/acme/network/aws"]}>
      <Routes>
        <Route path="/app/:orgName/registry/modules/:namespace/:name/:provider" element={<RegistryModuleDetail />} />
      </Routes>
    </MemoryRouter>,
  );
  fireEvent.click(await view.findByRole("button", { name: "Settings" }));
  const checkbox = await view.findByLabelText("Include Azure DevOps Git submodules");
  expect(checkbox.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(checkbox);
  fireEvent.click(view.getByRole("button", { name: "Save" }));
  await waitFor((): void => {
    expect(patch).toMatchObject({ data: { attributes: { "vcs-repo": { "ingress-submodules": false } } } });
  });
});

test("loads only the selected provider build list and retries it independently of the release history", async () => {
  const builds: string[] = [];
  let histories = 0;
  globalThis.fetch = mock(async (input: string | URL | Request): Promise<Response> => {
    const url = urlOf(input);
    if (url.endsWith("/organizations/acme")) return json({ data: { attributes: { permissions: {} } } });
    if (url.endsWith("/registry-providers/private/acme/dns")) return json({ data: { id: "dns" } });
    if (url.endsWith("/tag-bindings")) return json({ data: [] });
    if (url.endsWith("/registry-providers/dns/versions")) {
      histories += 1;
      return json({
        data: Array.from({ length: 200 }, (_, i) => ({
          id: `release-${200 - i}`,
          attributes: { version: `1.${200 - i}.0`, protocols: ["5.0"] },
        })),
      });
    }
    if (url.endsWith("/platforms")) {
      builds.push(url);
      if (builds.length === 2) return json({ errors: [{ detail: "Builds temporarily unavailable" }] }, 500);
      return json({
        data: [
          { id: "linux", attributes: { os: "linux", arch: "arm64", filename: "dns.zip", shasum: "a".repeat(64) } },
        ],
      });
    }
    throw new Error(`Unexpected request ${url}`);
  }) as unknown as typeof fetch;

  const view = render(
    <MemoryRouter initialEntries={["/app/acme/registry/providers/acme/dns?version=1.17.0"]}>
      <Routes>
        <Route
          path="/app/:orgName/registry/providers/:namespace/:name"
          element={
            <>
              <RegistryProviderDetail />
              <LocationProbe />
            </>
          }
        />
      </Routes>
    </MemoryRouter>,
  );
  await view.findByRole("button", { name: "Copy checksum for linux/arm64" });
  expect(builds).toEqual(["/api/v2/registry-provider-versions/release-17/platforms"]);
  fireEvent.change(view.getByRole("combobox", { name: "Select provider version" }), { target: { value: "1.200.0" } });
  await view.findByText("Builds temporarily unavailable");
  expect(view.getByTestId("location").textContent).toEndWith("?version=1.200.0");
  expect(view.queryByText("dns.zip")).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Retry loading builds" }));
  await view.findByText("dns.zip");
  expect(builds.slice(1)).toEqual(Array(2).fill("/api/v2/registry-provider-versions/release-200/platforms"));
  expect(histories).toBe(1);
});

test("defaults to the latest usable version but permits inspection of revoked releases", async () => {
  const revoked = versionResource("v2", "2.0.0", "# Revoked docs");
  revoked.attributes.revoked = true;
  const published = versionResource("v1", "1.0.0", "# Published docs");
  const optional = published.attributes.metadata.inputs.find((input): boolean => !input.required);
  if (optional === undefined) throw new Error("Missing optional input fixture");
  optional.sensitive = true;
  globalThis.fetch = mock(async (input: string | URL | Request): Promise<Response> => {
    const url = urlOf(input);
    if (url.endsWith("/organizations/acme/registry-modules/private/acme/network/aws"))
      return json({ data: moduleResource(false) });
    if (url.endsWith("/tag-bindings")) return json({ data: [] });
    if (url.endsWith("/versions")) return json({ data: [revoked, published] });
    throw new Error(`Unexpected request ${url}`);
  }) as unknown as typeof fetch;

  const view = render(
    <MemoryRouter initialEntries={["/app/acme/registry/modules/acme/network/aws"]}>
      <Routes>
        <Route path="/app/:orgName/registry/modules/:namespace/:name/:provider" element={<RegistryModuleDetail />} />
      </Routes>
    </MemoryRouter>,
  );
  await view.findByRole("heading", { name: "Published docs" });
  expect(view.getByRole("link", { name: "Registry modules" }).getAttribute("href")).toBe("/app/acme/registry");
  expect(view.getByRole("button", { name: "Copy configuration" })).toBeTruthy();
  fireEvent.click(view.getByRole("tab", { name: /Inputs/ }));
  expect(view.queryByText('["a","b"]')).toBeNull();
  fireEvent.click(view.getByRole("tab", { name: "README" }));
  fireEvent.change(view.getByRole("combobox", { name: "Select module version" }), { target: { value: "2.0.0" } });
  await view.findByRole("heading", { name: "Revoked docs" });
  expect(view.queryByRole("button", { name: "Copy configuration" })).toBeNull();
});

// Regression: 2371dff
test("debounced searches keep the latest query and filter without restarting on unrelated rerenders", async () => {
  const lookups: URLSearchParams[] = [];
  globalThis.fetch = mock(async (input: string | URL | Request): Promise<Response> => {
    const url = urlOf(input);
    if (url.endsWith("/organizations/acme")) return json({ data: { attributes: { permissions: {} } } });
    if (url.includes("/registry-modules?")) {
      lookups.push(new URL(url, "http://localhost").searchParams);
      return json({ data: [moduleResource()], meta: { providers: ["aws"] } });
    }
    if (url.includes("/provider-icons?")) return json({ data: [] });
    throw new Error(`Unexpected request ${url}`);
  }) as unknown as typeof fetch;
  const view = render(
    <MemoryRouter initialEntries={["/app/acme/registry"]}>
      <Routes>
        <Route path="/app/:orgName/registry" element={<Registry />} />
      </Routes>
    </MemoryRouter>,
  );
  await view.findByText("network");
  const search = view.getByRole("searchbox", { name: "Search registry" });
  const sort = view.getByRole("combobox", { name: "Sort registry" });
  const advance = async (ms: number): Promise<void> => {
    await act(async (): Promise<void> => {
      jest.advanceTimersByTime(ms);
      await Promise.resolve();
    });
  };
  jest.useFakeTimers();
  try {
    for (const [text, order] of [
      ["net", "name"],
      ["abc", "provider"],
      ["network", "updated"],
    ] as const) {
      changeInput(search, text.slice(0, 2));
      await advance(125);
      changeInput(search, text);
      await advance(200);
      fireEvent.change(sort, { target: { value: order } });
      await advance(49);
      expect(lookups.at(-1)?.get("q")).not.toBe(text);
      const before = lookups.length;
      await advance(1);
      expect(lookups).toHaveLength(before + 1);
      expect(lookups.at(-1)?.get("q")).toBe(text);
      expect(lookups.at(-1)?.get("sort")).toBe(order);
    }
  } finally {
    jest.useRealTimers();
  }
});

test("module owners can recover from rejected deletion even with no published versions", async () => {
  let deletions = 0;
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = urlOf(input);
    if (url.endsWith("/organizations/acme/registry-modules/private/acme/network/aws"))
      return json({ data: moduleResource(true) });
    if (url.endsWith("/tag-bindings") || url.endsWith("/versions")) return json({ data: [] });
    if (url.endsWith("/registry-modules/mod-network") && init?.method === "DELETE") {
      deletions += 1;
      return json({ errors: [{ detail: "Could not delete network" }] }, 409);
    }
    throw new Error(`Unexpected request ${url}`);
  }) as unknown as typeof fetch;
  const view = render(
    <MemoryRouter initialEntries={["/app/acme/registry/modules/acme/network/aws"]}>
      <Routes>
        <Route path="/app/:orgName/registry/modules/:namespace/:name/:provider" element={<RegistryModuleDetail />} />
      </Routes>
    </MemoryRouter>,
  );
  fireEvent.click(await view.findByRole("button", { name: "Delete module" }));
  const confirm = await view.findByRole("button", { name: "Delete" });
  expect(confirm.hasAttribute("disabled")).toBeTrue();
  changeInput(view.getByPlaceholderText("network"), "network");
  fireEvent.click(confirm);
  await view.findByText("Could not delete network");
  expect(deletions).toBe(1);
  expect(view.getByRole("button", { name: "Delete module" }).hasAttribute("disabled")).toBeFalse();
  expect(view.queryByRole("button", { name: "Delete version" })).toBeNull();
});
