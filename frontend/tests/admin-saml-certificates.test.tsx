import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { SamlCertificates } from "../src/views/admin/saml-certificates";

const originalFetch = globalThis.fetch;
const certificate = (id: string, role = "managed") => ({
  id,
  type: "saml-idp-certificates",
  attributes: {
    "display-name": id,
    "cert-role": role,
    fingerprint: "AA:BB",
    "expires-at": "2028-01-01T00:00:00.000Z",
    issuer: "CN=Example",
  },
});
afterEach((): void => {
  cleanup();
  globalThis.fetch = originalFetch;
});

test("lists trust metadata, keeps legacy settings separate, and renames without rotating", async () => {
  let body = "";
  globalThis.fetch = (async (_input: unknown, init?: RequestInit): Promise<Response> => {
    if (init?.method === "PATCH") body = typeof init.body === "string" ? init.body : "";
    return Response.json({ data: [certificate("managed"), certificate("legacy", "legacy_primary")] });
  }) as typeof fetch;
  const view = render(<SamlCertificates refreshKey={false} />);
  await waitFor((): void => {
    expect(view.getByRole("button", { name: "Edit managed" })).toBeTruthy();
  });
  expect(view.getAllByText("AA:BB").length).toBe(2);
  expect(view.getByRole("button", { name: "Revoke and delete legacy" })).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Edit managed" }));
  fireEvent.input(view.getByLabelText("Certificate display name"), { target: { value: "New name" } });
  fireEvent.click(view.getByRole("button", { name: "Save certificate" }));
  await waitFor((): void => {
    expect(body).toContain('"display-name":"New name"');
  });
  expect(body).not.toContain('"cert":');
});

test("adding requires explicit trust confirmation and preserves errors", async () => {
  let writes = 0;
  globalThis.fetch = (async (_input: unknown, init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST") {
      writes += 1;
      return Response.json({ errors: [{ detail: "Certificate is already trusted" }] }, { status: 422 });
    }
    return Response.json({ data: [] });
  }) as typeof fetch;
  const view = render(<SamlCertificates refreshKey={false} />);
  await waitFor((): void => {
    expect(view.getByText("No trusted certificates configured.")).toBeTruthy();
  });
  fireEvent.input(view.getByLabelText("Certificate display name"), { target: { value: "IdP" } });
  fireEvent.input(view.getByLabelText("Certificate PEM"), { target: { value: "PEM" } });
  fireEvent.click(view.getByRole("button", { name: "Add certificate" }));
  expect(writes).toBe(0);
  fireEvent.click(await view.findByRole("button", { name: "Trust certificate" }));
  await waitFor((): void => {
    expect(view.getByRole("alert").textContent).toContain("Certificate is already trusted");
  });
  expect(writes).toBe(1);
});

test("delete requires confirmation and surfaces server lockout protection", async () => {
  let deletes = 0;
  globalThis.fetch = (async (_input: unknown, init?: RequestInit): Promise<Response> => {
    if (init?.method === "DELETE") {
      deletes += 1;
      return Response.json(
        { errors: [{ detail: "Cannot remove the last trusted certificate while SAML is enabled" }] },
        { status: 422 },
      );
    }
    return Response.json({ data: [certificate("current")] });
  }) as typeof fetch;
  const view = render(<SamlCertificates refreshKey={false} />);
  fireEvent.click(await view.findByRole("button", { name: "Revoke and delete current" }));
  expect(deletes).toBe(0);
  const dialog = within(await view.findByRole("dialog"));
  expect(dialog.getByText("current")).toBeTruthy();
  expect(dialog.getByText("AA:BB")).toBeTruthy();
  fireEvent.click(await view.findByRole("button", { name: "Revoke and delete" }));
  await waitFor((): void => {
    expect(view.getByRole("alert").textContent).toContain("last trusted certificate");
  });
  expect(deletes).toBe(1);
});

test("revoking legacy primary synchronizes the settings editor only after success", async () => {
  let removed = false;
  let synchronized = false;
  globalThis.fetch = (async (_input: unknown, init?: RequestInit): Promise<Response> => {
    if (init?.method === "DELETE") {
      removed = true;
      return new Response(null, { status: 204 });
    }
    return Response.json({ data: removed ? [] : [certificate("legacy", "legacy_primary")] });
  }) as typeof fetch;
  const view = render(
    <SamlCertificates
      refreshKey={false}
      onLegacyPrimaryRemoved={(): void => {
        synchronized = true;
      }}
    />,
  );
  fireEvent.click(await view.findByRole("button", { name: "Revoke and delete legacy" }));
  expect(synchronized).toBe(false);
  fireEvent.click(await view.findByRole("button", { name: "Revoke and delete" }));
  await waitFor((): void => {
    expect(synchronized).toBe(true);
  });
  expect(await view.findByText("No trusted certificates configured.")).toBeTruthy();
});

test("replacement is explicit and cancellation sends no request", async () => {
  let writes = 0;
  let body = "";
  globalThis.fetch = (async (_input: unknown, init?: RequestInit): Promise<Response> => {
    if (init?.method === "PATCH") {
      writes += 1;
      body = typeof init.body === "string" ? init.body : "";
    }
    return Response.json({ data: [certificate("current")] });
  }) as typeof fetch;
  const view = render(<SamlCertificates refreshKey={false} />);
  fireEvent.click(await view.findByRole("button", { name: "Edit current" }));
  fireEvent.input(view.getByLabelText("Replacement certificate PEM (leave blank to keep)"), {
    target: { value: "NEW PEM" },
  });
  fireEvent.click(view.getByRole("button", { name: "Save certificate" }));
  const dialog = within(await view.findByRole("dialog"));
  expect(dialog.getByText("AA:BB")).toBeTruthy();
  expect(dialog.getByText("Preview unavailable")).toBeTruthy();
  fireEvent.click(await view.findByRole("button", { name: "Cancel" }));
  expect(writes).toBe(0);
  fireEvent.click(view.getByRole("button", { name: "Save certificate" }));
  fireEvent.click(await view.findByRole("button", { name: "Trust certificate" }));
  await waitFor((): void => {
    expect(writes).toBe(1);
  });
  expect(body).toContain('"cert":"NEW PEM"');
});

test("trust preview hashes the certificate bytes independently of PEM line breaks", async () => {
  let writes = 0;
  globalThis.fetch = (async (_input: unknown, init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST") writes += 1;
    return Response.json({ data: [] });
  }) as typeof fetch;
  const view = render(<SamlCertificates refreshKey={false} />);
  fireEvent.input(await view.findByLabelText("Certificate display name"), { target: { value: "Lab" } });
  for (const newline of ["\n", "\r\n"]) {
    // Known SHA-256 test vector "abc", split across PEM lines.
    const pem = ["-----BEGIN CERTIFICATE-----", "YW", "Jj", "-----END CERTIFICATE-----"].join(newline);
    fireEvent.input(view.getByLabelText("Certificate PEM"), { target: { value: pem } });
    fireEvent.click(view.getByRole("button", { name: "Add certificate" }));
    const dialog = within(await view.findByRole("dialog"));
    expect(dialog.getByText("Lab")).toBeTruthy();
    expect(
      await dialog.findByText(
        "BA:78:16:BF:8F:01:CF:EA:41:41:40:DE:5D:AE:22:23:B0:03:61:A3:96:17:7A:9C:B4:10:FF:61:F2:00:15:AD",
      ),
    ).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  }
  expect(writes).toBe(0);
});

test("a SAML save fetches the list once after completion and cannot submit a stale edit", async () => {
  let reads = 0;
  globalThis.fetch = (async (_input: unknown): Promise<Response> => {
    const item = certificate("current");
    if (++reads > 1) item.attributes.fingerprint = "CC:DD";
    return Response.json({ data: [item] });
  }) as typeof fetch;
  const view = render(<SamlCertificates refreshKey={false} />);
  fireEvent.click(await view.findByRole("button", { name: "Edit current" }));
  view.rerender(<SamlCertificates refreshKey />);
  expect(reads).toBe(1);
  expect(view.queryByText("AA:BB")).toBeNull();
  view.rerender(<SamlCertificates refreshKey={false} />);
  expect(await view.findByText("CC:DD")).toBeTruthy();
  expect(reads).toBe(2);
  expect(view.getByRole("alert").textContent).toContain("changed");
  expect(view.getByRole("button", { name: "Save certificate" }).hasAttribute("disabled")).toBeTrue();
  fireEvent.click(view.getByRole("button", { name: "Cancel editing" }));
  expect(view.queryByRole("alert")).toBeNull();
});

test("a failed refresh hides stale trust and never reports an empty list until a successful retry", async () => {
  let reads = 0;
  globalThis.fetch = (async (_input: unknown): Promise<Response> => {
    reads += 1;
    if (reads === 2) return Response.json({ errors: [{ detail: "Read failed" }] }, { status: 500 });
    return Response.json({ data: reads === 1 ? [certificate("current")] : [] });
  }) as typeof fetch;
  const view = render(<SamlCertificates refreshKey={false} />);
  expect(await view.findByText("AA:BB")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Refresh certificates" }));
  expect((await view.findByRole("alert")).textContent).toContain("Read failed");
  expect(view.queryByText("AA:BB")).toBeNull();
  expect(view.queryByText("No trusted certificates configured.")).toBeNull();
  expect(view.queryByRole("button", { name: "Add certificate" })).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Refresh certificates" }));
  expect(await view.findByText("No trusted certificates configured.")).toBeTruthy();
  expect(view.queryByRole("alert")).toBeNull();
});
