import { afterEach, expect, test } from "bun:test";
import { fireEvent, render, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";

import { Layout } from "../src/components/Layout";
import { AdminDashboard } from "../src/views/AdminDashboard";
import AuthenticationSettings from "../src/views/admin/authentication-settings";
import { isRecord, isString } from "../src/lib/type-guards";
import type { JsonObject, JsonValue } from "../src/lib/json";

const originalFetch = globalThis.fetch;
const admin = "/api/v2/admin";
const samlPem = "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n";
const certificates = `${admin}/saml-settings/idp-certificates`;
const signingKeys = `${admin}/oidc-settings/workload-identity-keys`;

afterEach((): void => {
  globalThis.fetch = originalFetch;
});

// React loads before jsdom in this suite. Its onChange fallback observes
// text edits on the focused field's keyup.
function typeInput(element: HTMLInputElement, value: string) {
  fireEvent.focusIn(element);
  fireEvent.change(element, { target: { value } });
  fireEvent.keyUp(element, { key: "a" });
}

function serve(handler: (url: string, method: string, init: RequestInit) => Response, siteAdmin = true) {
  const reads: string[] = [];
  const writes: string[] = [];
  const fetchMock = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = init.method ?? "GET";
    if (method === "GET") {
      reads.push(url);
      if (url === "/api/v2/account/details")
        return Response.json({ data: { attributes: { username: "alice", "is-site-admin": siteAdmin } } });
      if (url === "/api/v2/organizations?page[size]=100") return Response.json({ data: [] });
    } else writes.push(`${method} ${url}`);
    return handler(url, method, init);
  };
  globalThis.fetch = Object.assign(fetchMock, originalFetch);
  return { reads, writes };
}

function serveAuth() {
  const settings = new Map<string, JsonObject>([
    ["general-settings", { "local-auth-enabled": true }],
    [
      "saml-settings",
      {
        enabled: false,
        "idp-cert": samlPem,
        "acs-consumer-url": "http://localhost/users/saml/auth",
        "metadata-url": "http://localhost/users/saml/metadata",
      },
    ],
    ["oidc-settings", { enabled: false, "client-secret-set": true, scopes: "openid profile email" }],
    [
      "ldap-settings",
      {
        enabled: false,
        host: "ldap.example.com",
        port: 389,
        encryption: "plain",
        "bind-password-set": true,
        "base-dn": "dc=example,dc=com",
        "user-filter": "(uid={{username}})",
      },
    ],
  ]);
  const patches: JsonObject[] = [];
  const { reads, writes } = serve((url, method, init) => {
    if (method === "GET" && (url === certificates || url === signingKeys || url.startsWith(`${admin}/users`)))
      return Response.json({ data: [] });
    const type = url.slice(admin.length + 1);
    const current = settings.get(type);
    if (current === undefined || !url.startsWith(`${admin}/`)) throw new Error(`Unexpected request: ${method} ${url}`);
    if (method === "PATCH") {
      if (!isString(init.body)) throw new Error("Missing settings payload");
      const body: JsonValue = JSON.parse(init.body);
      if (!isRecord(body)) throw new Error("Missing settings document");
      const { data } = body;
      if (!isRecord(data)) throw new Error("Missing settings resource");
      const { type: resourceType, attributes } = data;
      if (resourceType !== type || !isRecord(attributes)) throw new Error(`Invalid ${type} resource`);
      patches.push(attributes);
      // Reload persisted values without reflecting write-only credentials.
      const { "client-secret": secret, "bind-password": password, ...visible } = attributes;
      const saved = { ...current, ...visible };
      if (secret !== undefined) saved["client-secret-set"] = isString(secret);
      if (password !== undefined) saved["bind-password-set"] = isString(password);
      settings.set(type, saved);
    }
    return Response.json({ data: { id: type, type, attributes: settings.get(type) } });
  });
  return { reads, writes, patches };
}

function renderAdmin(initial = "/app/admin") {
  return render(
    <MemoryRouter initialEntries={[initial]}>
      <Routes>
        <Route path="/app" element={<Layout />}>
          <Route index element={<p>Redirect target</p>} />
          <Route path="admin" element={<AdminDashboard section="security" />} />
          <Route path="admin/users" element={<AdminDashboard section="users" />} />
          <Route path="admin/auth" element={<AdminDashboard section="auth" />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

test("navigates to users and back to authentication through the admin sidebar", async () => {
  const { reads } = serveAuth();
  const view = renderAdmin("/app/admin/auth");
  await view.findByText("SAML SSO");
  expect(view.getByRole("link", { name: "Site overview" }).getAttribute("href")).toBe("/app/admin");
  expect(view.getByRole("link", { name: "Users" }).getAttribute("href")).toBe("/app/admin/users");
  expect(view.getAllByRole("link", { name: "Organizations" }).map((link) => link.getAttribute("href"))).toContain(
    "/app/admin/organizations",
  );
  expect(view.getByRole("link", { name: "Authentication" }).getAttribute("aria-current")).toBe("page");
  fireEvent.click(view.getByRole("link", { name: "Users" }));
  await view.findByRole("heading", { name: "Registered users" });
  fireEvent.click(view.getByRole("link", { name: "Authentication" }));
  await view.findByText("SAML SSO");
  expect(view.getByRole("link", { name: "Authentication" }).getAttribute("aria-current")).toBe("page");
  expect(view.getByText("OpenID Connect")).toBeTruthy();
  expect(reads).not.toContain(certificates);
});

test("only a saved SAML provider allows turning off the last password sign-in method", async () => {
  const { reads, writes, patches } = serveAuth();
  const view = render(<AuthenticationSettings />);
  const section = view.getByRole("group", { name: "SAML SSO" });
  const saml = within(section);
  await saml.findByText("Disabled");
  expect(reads).not.toContain(certificates);
  fireEvent.click(saml.getByText("SAML SSO"));
  await saml.findByRole("button", { name: "Copy ACS consumer URL" });
  expect(saml.getByText("http://localhost/users/saml/metadata")).toBeTruthy();
  expect(reads.filter((url) => url === certificates)).toHaveLength(1);

  const enable = saml.getByLabelText<HTMLInputElement>("Enable SAML SSO");
  expect(enable.checked).toBeFalse();
  fireEvent.click(enable);
  expect(saml.getByText("Unsaved")).toBeTruthy();
  const endpoint = "https://idp.example.com/sso";
  typeInput(saml.getByLabelText<HTMLInputElement>("SSO endpoint URL"), endpoint);
  fireEvent.click(saml.getByText("SAML SSO"));
  expect(section.hasAttribute("open")).toBe(false);
  fireEvent.click(saml.getByText("SAML SSO"));
  expect(saml.getByLabelText<HTMLInputElement>("SSO endpoint URL").value).toBe(endpoint);
  expect(reads.filter((url) => url === certificates)).toHaveLength(1);

  const local = view.getByLabelText("Allow local password authentication");
  expect(local).toHaveProperty("checked", true);
  fireEvent.click(local);
  fireEvent.click(view.getByRole("button", { name: "Save sign-in settings" }));
  await view.findByText("At least one authentication method must remain enabled.");
  expect(writes).toEqual([]);

  fireEvent.click(saml.getByRole("button", { name: "Save SAML settings" }));
  await saml.findByText("Enabled");
  expect(patches[0]).toMatchObject({ enabled: true, "idp-cert": samlPem, "sso-endpoint-url": endpoint });
  fireEvent.click(view.getByRole("button", { name: "Save sign-in settings" }));
  await waitFor(() => {
    expect(writes).toEqual([`PATCH ${admin}/saml-settings`, `PATCH ${admin}/general-settings`]);
  });
  expect(patches[1]).toMatchObject({ "local-auth-enabled": false });
  expect(await view.findByLabelText("Allow local password authentication")).toHaveProperty("checked", false);
});

test("saving an OIDC issuer and client ID preserves the stored secret until the ID is cleared", async () => {
  const { writes, patches } = serveAuth();
  const view = render(<AuthenticationSettings />);
  const oidc = within(view.getByRole("group", { name: "OpenID Connect" }));
  fireEvent.click(oidc.getByText("OpenID Connect"));
  await oidc.findByText(/without a client ID removes the stored secret/);
  typeInput(oidc.getByLabelText<HTMLInputElement>("Issuer URL"), "https://accounts.example.com");
  typeInput(oidc.getByLabelText<HTMLInputElement>("Client ID"), "my-client-id");
  expect(oidc.getByText("Leave blank to keep the stored secret.")).toBeTruthy();
  fireEvent.click(oidc.getByRole("button", { name: "Save OIDC settings" }));
  await waitFor(() => {
    expect(writes).toEqual([`PATCH ${admin}/oidc-settings`]);
  });
  expect(patches[0]).toMatchObject({ issuer: "https://accounts.example.com", "client-id": "my-client-id" });
  expect(patches[0]).not.toHaveProperty("client-secret");

  const clientId = await oidc.findByLabelText<HTMLInputElement>("Client ID");
  expect(clientId.value).toBe("my-client-id");
  typeInput(clientId, "");
  fireEvent.click(oidc.getByRole("button", { name: "Save OIDC settings" }));
  await waitFor(() => {
    expect(patches[1]).toMatchObject({ "client-id": null, "client-secret": null });
  });
});

test("enabling LDAP with a bind DN keeps its stored password and warns about plain LDAP", async () => {
  const { writes, patches } = serveAuth();
  const view = render(<AuthenticationSettings />);
  const ldap = within(view.getByRole("group", { name: "LDAP" }));
  fireEvent.click(ldap.getByText("LDAP"));
  await ldap.findByText(/without a bind DN removes the stored password/);
  expect(ldap.getByText(/Plain LDAP sends passwords without encryption/)).toBeTruthy();
  expect(ldap.getByLabelText<HTMLInputElement>("LDAP host").value).toBe("ldap.example.com");
  expect(ldap.getByLabelText<HTMLInputElement>("LDAP base DN").value).toBe("dc=example,dc=com");
  const enabled = ldap.getByLabelText<HTMLInputElement>("Enable LDAP");
  expect(enabled.checked).toBeFalse();
  fireEvent.click(enabled);
  const bindDn = "cn=service,dc=example,dc=com";
  typeInput(ldap.getByLabelText<HTMLInputElement>("LDAP bind DN"), bindDn);
  expect(ldap.getByText("Leave blank to keep the stored password.")).toBeTruthy();
  fireEvent.click(ldap.getByRole("button", { name: "Save LDAP settings" }));
  await ldap.findByText("Enabled");
  expect(writes).toEqual([`PATCH ${admin}/ldap-settings`]);
  expect(patches[0]).toMatchObject({ enabled: true, "bind-dn": bindDn });
  expect(patches[0]).not.toHaveProperty("bind-password");
  expect(ldap.getByLabelText<HTMLInputElement>("LDAP bind DN").value).toBe(bindDn);
});

test("failed settings reads never expose defaults as live configuration", async () => {
  const { writes } = serve((url) => {
    if (url === signingKeys) return Response.json({ data: [] });
    if (url === `${admin}/oidc-settings`) return Response.json({ data: { attributes: { enabled: false } } });
    return Response.json({ errors: [{ detail: "Read failed" }] }, { status: 503 });
  });
  const view = render(<AuthenticationSettings />);
  for (const name of ["SAML SSO", "LDAP"]) {
    const provider = within(view.getByRole("group", { name }));
    expect((await provider.findByRole("alert")).textContent).toContain("Read failed");
    expect(provider.getByText("Unavailable")).toBeTruthy();
    expect(provider.queryByLabelText(`Enable ${name}`)).toBeNull();
    expect(provider.queryByRole("button", { name: /Save .* settings/ })).toBeNull();
  }
  expect(view.queryByLabelText("Allow local password authentication")).toBeNull();
  expect(view.queryByRole("button", { name: "Save sign-in settings" })).toBeNull();
  const oidc = within(view.getByRole("group", { name: "OpenID Connect" }));
  fireEvent.click(oidc.getByText("OpenID Connect"));
  typeInput(await oidc.findByLabelText<HTMLInputElement>("Client secret"), "temporary");
  expect(oidc.getByRole("alert").textContent).toContain("Enter a client ID");
  const save = oidc.getByRole<HTMLButtonElement>("button", { name: "Save OIDC settings" });
  expect(save.disabled).toBeTrue();
  fireEvent.click(save);
  expect(writes).toEqual([]);
});

test("redirects non-admin users without requesting site administration data", async () => {
  const { reads } = serve((url) => {
    throw new Error(`Unexpected request: ${url}`);
  }, false);
  const view = renderAdmin();
  await view.findByText("Redirect target");
  expect(view.queryByRole("link", { name: "Authentication" })).toBeNull();
  expect(view.queryByRole("link", { name: "Site overview" })).toBeNull();
  expect(view.getByRole("link", { name: "Terrence organizations" }).getAttribute("href")).toBe("/app");
  expect(reads.filter((url) => url.startsWith(`${admin}/`))).toEqual([]);
});

test("shows the security overview from existing admin controls", async () => {
  const { reads } = serve((url) => {
    if (url === `${admin}/overview`) {
      return Response.json({
        data: {
          accounts: { total: 5, admins: 2, suspended: 1 },
          events: [{ id: "audit-1", action: "user.suspend", resource: "users", createdAt: 123456 }],
          signIn: { signup: false, local: false, saml: true, oidc: false, ldap: false },
          sandbox: { enabled: true, available: true, reason: null, "net-policy": "allow", "extra-rw-allowed": false },
          database: { driver: "postgres", sizeBytes: 2048, walSizeBytes: null, journalMode: "wal" },
        },
      });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  const view = renderAdmin();
  await view.findByText("Identity providers");
  expect(view.getByRole("link", { name: "Site overview" }).getAttribute("aria-current")).toBe("page");
  const identityCard = view.getByText("Identity providers").closest<HTMLElement>('[data-slot="card"]');
  if (identityCard === null) throw new Error("Missing identity provider card");
  expect(within(identityCard).getByText("Enabled")).toBeTruthy();
  expect(view.getByText("Local account signup")).toBeTruthy();
  expect(view.getByText("Site administrators").nextElementSibling?.textContent).toBe("2");
  expect(view.getByText("Suspended users").nextElementSibling?.textContent).toBe("1");
  expect(view.getByText("Sandbox available")).toBeTruthy();
  expect(view.getByText("Available")).toBeTruthy();
  expect(view.getByText("user.suspend")).toBeTruthy();
  expect(view.getByText("PostgreSQL database")).toBeTruthy();
  expect(view.queryByText("WAL sidecar")).toBeNull();
  expect(reads.filter((url) => url.startsWith(`${admin}/`))).toEqual([`${admin}/overview`]);
});

test("trimming retired signing keys requires an explicit confirmation", async () => {
  let retired = true;
  const { writes } = serve((url, method) => {
    if (method === "POST" && url === `${admin}/oidc-settings/actions/trim-key`) retired = false;
    if (url === signingKeys)
      return Response.json({ data: retired ? [{ id: "key-1", attributes: { status: "retired" } }] : [] });
    return Response.json({ data: { attributes: { enabled: false } } });
  });
  const view = render(<AuthenticationSettings />);
  await view.findByText("key-1");
  fireEvent.click(view.getByRole("button", { name: "Trim retired keys" }));
  expect(writes).toEqual([]);
  const dialog = within(view.getByRole("dialog", { name: "Trim retired signing keys?" }));
  fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  expect(writes).toEqual([]);
  fireEvent.click(view.getByRole("button", { name: "Trim retired keys" }));
  fireEvent.click(view.getByRole("button", { name: "Trim keys" }));
  await waitFor(() => {
    expect(writes).toEqual([`POST ${admin}/oidc-settings/actions/trim-key`]);
    expect(view.queryByText("key-1")).toBeNull();
  });
});
