import { afterEach, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { StateHistory } from "../src/views/StateHistory";
import { isString } from "../src/lib/type-guards";
import type { JsonValue } from "../src/lib/json";

const originalFetch = globalThis.fetch;

function json(data: JsonValue, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/vnd.api+json" },
  });
}

function requestUrl(input: string | URL | Request): string {
  if (isString(input)) return input;
  return input instanceof URL ? input.toString() : input.url;
}

afterEach((): void => {
  cleanup();
  globalThis.fetch = originalFetch;
});

test("encrypted state keeps raw download available and explains unavailable inspection", async () => {
  globalThis.fetch = mock(
    async (): Promise<Response> =>
      json({ data: [{ id: "sv-encrypted", attributes: { serial: 7, "state-representation": "opentofu-encrypted" } }] }),
  ) as unknown as typeof fetch;
  const view = render(
    <MemoryRouter>
      <StateHistory workspaceId="ws-1" />
    </MemoryRouter>,
  );
  await view.findByText("sv-encrypted");
  expect((view.getByRole("button", { name: "View JSON" }) as HTMLButtonElement).disabled).toBe(true);
  expect((view.getByRole("button", { name: "Download raw state" }) as HTMLButtonElement).disabled).toBe(false);
  expect(view.getByText(/Client-encrypted state: structured inspection is unavailable/)).toBeTruthy();
  expect(view.getByText(/Raw downloads may contain secrets/)).toBeTruthy();
});

test("loads one page at a time and keeps older versions reachable without a false empty state", async () => {
  let resolveFirstPage: ((response: Response) => void) | undefined;
  const firstPage = new Promise<Response>((resolve): void => {
    resolveFirstPage = resolve;
  });
  const fetchMock = mock(async (input: string | URL | Request): Promise<Response> => {
    const url = requestUrl(input);
    if (url === "/api/v2/workspaces/ws-1/state-versions") return await firstPage;
    if (url === "/api/v2/workspaces/ws-1/state-versions?page%5Bnumber%5D=2") {
      return json({
        data: [{ id: "sv-1", attributes: { serial: 1, state: '{"name":"secondary"}' } }],
        meta: { pagination: { "next-page": null } },
      });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  const view = render(
    <MemoryRouter>
      <StateHistory workspaceId="ws-1" />
    </MemoryRouter>,
  );

  expect(view.getByRole("status").textContent).toContain("Loading state versions");
  expect(view.queryByText("No state versions recorded yet.")).toBeNull();

  await act(async (): Promise<void> => {
    resolveFirstPage?.(
      json({
        data: [{ id: "sv-2", attributes: { serial: 2, state: '{"name":"primary"}' } }],
        meta: { pagination: { "next-page": 2 } },
      }),
    );
    await firstPage;
  });

  await view.findByText("sv-2");
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(view.getByRole("button", { name: "Download raw state" })).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "View JSON" }));
  expect(view.getByRole("dialog").textContent).toContain('"name": "primary"');
  fireEvent.click(view.getByRole("button", { name: "Close" }));
  fireEvent.click(view.getByRole("button", { name: "Older versions" }));
  await view.findByText("sv-1");
  expect(view.queryByText("sv-2")).toBeNull();
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(view.getByRole("button", { name: "Download raw state" })).toBeTruthy();
  expect(view.getByRole("button", { name: "Older versions" }).hasAttribute("disabled")).toBe(true);
  fireEvent.click(view.getByRole("button", { name: "View JSON" }));
  expect(view.getByRole("dialog").textContent).toContain('"name": "secondary"');
});

test("shows a retryable error separately from the empty state", async () => {
  let attempt = 0;
  const fetchMock = mock(async (input: string | URL | Request): Promise<Response> => {
    const url = requestUrl(input);
    if (url !== "/api/v2/workspaces/ws-1/state-versions") {
      throw new Error(`Unexpected request: ${url}`);
    }
    attempt += 1;
    return attempt === 1
      ? json({ errors: [{ status: "503", detail: "State service unavailable" }] }, 503)
      : json({ data: [], meta: { pagination: { "next-page": null } } });
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  const view = render(
    <MemoryRouter>
      <StateHistory workspaceId="ws-1" />
    </MemoryRouter>,
  );

  await waitFor((): void => {
    expect(view.getByRole("alert").textContent).toContain("State service unavailable");
  });
  expect(view.queryByText("No state versions recorded yet.")).toBeNull();

  fireEvent.click(view.getByRole("button", { name: "Try again" }));

  await waitFor((): void => {
    expect(view.getByText("No state versions recorded yet.")).toBeTruthy();
  });
  expect(view.queryByRole("alert")).toBeNull();
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

test("uploads a Terraform state file and adds the new state version", async () => {
  const uploadedState = JSON.stringify({ version: 4, serial: 17, lineage: "lineage", resources: [] });
  const fetchMock = mock(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = requestUrl(input);
    if (url === "/api/v2/workspaces/ws-1/state-versions")
      return json({ data: [], meta: { pagination: { "next-page": null } } });
    if (url === "/api/v2/workspaces/ws-1/state-versions/upload") {
      expect(init?.method).toBe("POST");
      expect(init?.body).toBe(uploadedState);
      return json({ data: { id: "sv-uploaded", attributes: { serial: 1, status: "Finalized" } } }, 201);
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  const view = render(
    <MemoryRouter>
      <StateHistory workspaceId="ws-1" />
    </MemoryRouter>,
  );
  await waitFor((): void => {
    expect(view.getByText("No state versions recorded yet.")).toBeTruthy();
  });

  const file = new File([uploadedState], "terraform.tfstate", { type: "application/json" });
  fireEvent.change(view.getByLabelText("Upload Terraform/OpenTofu state"), { target: { files: [file] } });

  await waitFor((): void => {
    expect(view.getByRole("heading", { name: "Upload state version?" })).toBeTruthy();
  });
  fireEvent.click(within(view.getByRole("dialog")).getByRole("button", { name: "Upload state" }));

  await waitFor((): void => {
    expect(view.getByText("sv-uploaded")).toBeTruthy();
  });
  expect(view.getByRole("button", { name: "Upload state" })).toBeTruthy();
});

test("rollback explains provenance and promotes an older state as a new version", async () => {
  const calls: { url: string; method: string }[] = [];
  const original = {
    id: "sv-old",
    attributes: {
      serial: 4,
      lineage: "lineage-1",
      "created-at": "2026-08-01T10:00:00.000Z",
      "summary-status": "ready",
      status: "finalized",
    },
    relationships: { run: { data: { id: "run-old", type: "runs" } } },
  };
  const promoted = {
    id: "sv-promoted",
    attributes: {
      serial: 5,
      lineage: "lineage-1",
      "created-at": "2026-09-01T10:00:00.000Z",
      "summary-status": "ready",
      status: "finalized",
    },
  };
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = requestUrl(input);
    calls.push({ url, method: init?.method ?? "GET" });
    if (url === "/api/v2/workspaces/ws-1/state-versions") {
      return json({ data: [original], meta: { pagination: { "next-page": null } } });
    }
    if (url === "/api/v2/state-versions/sv-old/actions/rollback" && init?.method === "POST") {
      return json({ data: promoted }, 201);
    }
    throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${url}`);
  }) as unknown as typeof fetch;

  const view = render(
    <MemoryRouter>
      <StateHistory workspaceId="ws-1" canRollback />
    </MemoryRouter>,
  );
  await waitFor((): void => {
    expect(view.getByText("sv-old")).toBeTruthy();
  });
  fireEvent.click(view.getByRole("button", { name: "Rollback as new current" }));

  const dialog = await view.findByRole("dialog");
  expect(dialog.textContent).toContain("Lineage: lineage-1");
  expect(dialog.textContent).toContain("Source run: run-old");
  expect(dialog.textContent).toContain("does not change cloud resources");
  expect(dialog.textContent).toContain("locked by you");
  fireEvent.click(within(dialog).getByLabelText(/I understand that promotion changes/));
  fireEvent.click(within(dialog).getByRole("button", { name: "Rollback as new current" }));

  await waitFor((): void => {
    expect(view.getByText("sv-promoted")).toBeTruthy();
  });
  expect(calls).toContainEqual({ url: "/api/v2/state-versions/sv-old/actions/rollback", method: "POST" });
});

test("unreadable state files error without opening the confirm dialog", async () => {
  const seen: string[] = [];
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = requestUrl(input);
    seen.push(`${init?.method ?? "GET"} ${url}`);
    if (url === "/api/v2/workspaces/ws-1/state-versions")
      return json({ data: [], meta: { pagination: { "next-page": null } } });
    throw new Error(`Unexpected request: ${url}`);
  }) as unknown as typeof fetch;

  const view = render(
    <MemoryRouter>
      <StateHistory workspaceId="ws-1" />
    </MemoryRouter>,
  );
  await waitFor((): void => {
    expect(view.getByText("No state versions recorded yet.")).toBeTruthy();
  });

  const file = new File(["unreadable"], "terraform.tfstate", { type: "application/json" });
  Object.defineProperty(file, "text", {
    value: (): Promise<string> => Promise.reject(new Error("disk gone")),
    configurable: true,
  });
  fireEvent.change(view.getByLabelText("Upload Terraform/OpenTofu state"), { target: { files: [file] } });

  await view.findByRole("button", { name: "Upload state" });
  expect(view.queryByRole("dialog")).toBeNull();
  expect(seen.some((entry: string): boolean => entry.includes("state-versions/upload"))).toBe(false);
});

test("falls back to the raw state payload when the fetched state JSON cannot be parsed", async () => {
  const fetchMock = mock(async (input: string | URL | Request): Promise<Response> => {
    const url = requestUrl(input);
    if (url === "/api/v2/workspaces/ws-1/state-versions") {
      // The list item carries no embedded `state`, so View JSON fetches it.
      return json({ data: [{ id: "sv-raw", attributes: { serial: 1 } }], meta: { pagination: { "next-page": null } } });
    }
    if (url === "/api/v2/state-versions/sv-raw") {
      // Malformed state content to force the JSON.parse fallback branch.
      return json({ data: { attributes: { state: "{not-valid-json" } } });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  const view = render(
    <MemoryRouter>
      <StateHistory workspaceId="ws-1" />
    </MemoryRouter>,
  );
  await waitFor((): void => {
    expect(view.getByText("sv-raw")).toBeTruthy();
  });

  fireEvent.click(view.getByRole("button", { name: "View JSON" }));

  await waitFor((): void => {
    const dialog = view.getByRole("dialog");
    expect(dialog.textContent).toContain("{not-valid-json");
  });
});

test("uses the canonical run status label in state history", async () => {
  globalThis.fetch = mock(async (input: string | URL | Request): Promise<Response> => {
    expect(requestUrl(input)).toBe("/api/v2/workspaces/ws-1/state-versions");
    return json({
      data: [
        {
          id: "sv-run",
          attributes: {
            serial: 1,
            status: "finalized",
            "run-message": "Awaiting confirmation",
            "run-status": "planned",
          },
          relationships: { run: { data: { id: "run-1", type: "runs" } } },
        },
      ],
      meta: { pagination: { "next-page": null } },
    });
  }) as unknown as typeof fetch;

  const view = render(
    <MemoryRouter>
      <StateHistory workspaceId="ws-1" orgName="acme" workspaceName="production" />
    </MemoryRouter>,
  );

  await waitFor((): void => {
    expect(view.getByText("Needs confirmation")).toBeTruthy();
  });
  expect(view.queryByText("Planned")).toBeNull();
});

test("distinguishes the current snapshot from the serial used to validate an upload", async () => {
  globalThis.fetch = mock(
    async (): Promise<Response> =>
      json({
        data: [
          { id: "sv-discarded", attributes: { serial: 10, status: "discarded", intermediate: false } },
          { id: "sv-temporary", attributes: { serial: 9, status: "finalized", intermediate: true, lineage: "lab" } },
          {
            id: "sv-current",
            attributes: { serial: 8, status: "finalized", intermediate: false, lineage: "lab", "resource-count": 0 },
          },
          { id: "sv-old", attributes: { serial: 7, status: "finalized", intermediate: false, lineage: "lab" } },
        ],
      }),
  ) as unknown as typeof fetch;
  const view = render(
    <MemoryRouter>
      <StateHistory workspaceId="ws-1" workspaceName="storage" canRollback />
    </MemoryRouter>,
  );
  await view.findByText("sv-current");
  expect(view.getByText("Current").closest("li")?.textContent).toContain("sv-current");
  expect(view.getByText("0 resources")).toBeTruthy();
  expect(view.getByText("State data unavailable").closest("li")?.querySelector("button")).toBeNull();

  const raw = JSON.stringify({ version: 4, serial: 11, lineage: "somewhere-else", resources: [] });
  const file = new File([raw], "terraform.tfstate", { type: "application/json" });
  fireEvent.change(view.getByLabelText("Upload Terraform/OpenTofu state"), { target: { files: [file] } });
  const dialog = await view.findByRole("dialog");
  expect(dialog.textContent).toContain("storage");
  expect(dialog.textContent).toContain("next serial in this history is 10");
  expect(dialog.textContent).toContain("lineage does not match");
});

test("switching workspaces discards the preview immediately and keeps large identifiers exact", async () => {
  const raw = '{"customer":12345678901234567890}';
  globalThis.fetch = mock(
    async (input: string | URL | Request): Promise<Response> =>
      requestUrl(input).includes("/ws-a/")
        ? json({ data: [{ id: "sv-a", attributes: { serial: 5, state: raw } }] })
        : json({ data: [] }),
  ) as unknown as typeof fetch;
  const renderWorkspace = (workspaceId: string): React.JSX.Element => (
    <MemoryRouter>
      <StateHistory workspaceId={workspaceId} />
    </MemoryRouter>
  );
  const view = render(renderWorkspace("ws-a"));
  fireEvent.click(await view.findByRole("button", { name: "View JSON" }));
  expect(view.getByRole("dialog").textContent).toContain("12345678901234567890");
  view.rerender(renderWorkspace("ws-b"));
  expect(view.queryByRole("dialog")).toBeNull();
  expect(view.queryByText("sv-a")).toBeNull();
  await view.findByText("No state versions recorded yet.");
});

test("an older page failure preserves the previous results and retries only that page", async () => {
  let attempts = 0;
  const requests: string[] = [];
  globalThis.fetch = mock(async (input: string | URL | Request): Promise<Response> => {
    const url = requestUrl(input);
    requests.push(url);
    if (url === "/api/v2/workspaces/ws-1/state-versions") {
      return json({
        data: [{ id: "sv-a", attributes: { serial: 2 } }],
        meta: { pagination: { "next-page": 2, "total-pages": 2 } },
      });
    }
    attempts += 1;
    if (attempts === 1) return json({ errors: [{ status: "503", detail: "Unavailable" }] }, 503);
    return json({
      data: [{ id: "sv-b", attributes: { serial: 1 } }],
      meta: { pagination: { "next-page": null, "total-pages": 2 } },
    });
  }) as unknown as typeof fetch;
  const view = render(
    <MemoryRouter>
      <StateHistory workspaceId="ws-1" />
    </MemoryRouter>,
  );
  fireEvent.click(await view.findByRole("button", { name: "Older versions" }));
  await view.findByRole("alert");
  expect(view.getByText("sv-a")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Try again" }));
  await view.findByText("sv-b");
  expect(view.queryByRole("alert")).toBeNull();
  expect(requests).toHaveLength(3);
  expect(requests[1]).toBe(requests[2]);
  fireEvent.click(view.getByRole("button", { name: "Newer versions" }));
  await view.findByText("sv-a");
  expect(requests[3]).toBe(requests[0]);
});

test("uncertain promotion prevents a second write until history has been reconciled", async () => {
  let writes = 0;
  globalThis.fetch = mock(async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST") {
      writes += 1;
      throw new Error("Connection closed");
    }
    return json({ data: [{ id: "sv-saved", attributes: { serial: 4, status: "finalized", intermediate: false } }] });
  }) as unknown as typeof fetch;

  const view = render(
    <MemoryRouter>
      <StateHistory workspaceId="ws-1" canRollback />
    </MemoryRouter>,
  );
  const promote = await view.findByRole("button", { name: "Rollback as new current" });
  fireEvent.click(promote);
  const dialog = within(await view.findByRole("dialog"));
  fireEvent.click(dialog.getByRole("checkbox"));
  fireEvent.click(dialog.getByRole("button", { name: "Rollback as new current" }));
  await view.findByText("State promotion needs reconciliation");
  expect(promote.hasAttribute("disabled")).toBe(true);
  expect(view.getByRole("button", { name: "Upload state" }).hasAttribute("disabled")).toBe(true);
  fireEvent.click(view.getByRole("button", { name: "Refresh state history" }));
  await waitFor((): void => {
    expect(promote.hasAttribute("disabled")).toBe(false);
  });
  expect(writes).toBe(1);
});

test("jumping to a distant page does not traverse intermediate versions or replace the upload baseline", async () => {
  const requests: number[] = [];
  globalThis.fetch = mock(async (input: string | URL | Request): Promise<Response> => {
    const page = Number(new URL(requestUrl(input), "http://localhost").searchParams.get("page[number]") ?? "1");
    requests.push(page);
    return json({
      data: [
        {
          id: `sv-page-${page}`,
          attributes: { status: "finalized", intermediate: false, serial: 501 - page, lineage: "home" },
        },
      ],
      meta: { pagination: { "next-page": page === 500 ? null : page + 1, "total-pages": 500 } },
    });
  }) as unknown as typeof fetch;
  const view = render(
    <MemoryRouter>
      <StateHistory workspaceId="ws-1" />
    </MemoryRouter>,
  );
  await view.findByText("sv-page-1");
  for (const page of [0, 501, 2.5, 500, 4, 237]) {
    const field = view.getByRole("spinbutton", { name: "Jump to history page" });
    fireEvent.focus(field);
    fireEvent.input(field, { target: { value: String(page) } });
    fireEvent.keyDown(field, { key: "Enter" });
    if (Number.isInteger(page) && page >= 1 && page <= 500) {
      await view.findByText(`sv-page-${page}`);
      expect(view.queryByText("Current")).toBeNull();
    }
  }
  expect(requests).toEqual([1, 500, 4, 237]);
  const raw = JSON.stringify({ version: 4, serial: 501, lineage: "home", resources: [] });
  const file = new File([raw], "terraform.tfstate", { type: "application/json" });
  fireEvent.change(view.getByLabelText("Upload Terraform/OpenTofu state"), { target: { files: [file] } });
  const dialog = await view.findByRole("dialog");
  expect(dialog.textContent).toContain("Last saved serial 500");
  expect(dialog.textContent).not.toContain("next serial in this history");
});
