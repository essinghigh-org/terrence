import { afterEach, expect, mock, test } from "bun:test";
import { logoutAuthSession, setAuthToken } from "../src/lib/api";
import { fetchNavigationData } from "../src/lib/navigation-data";
import { getActiveUserId } from "../src/lib/storage-identity";

const originalFetch = globalThis.fetch;

afterEach(async (): Promise<void> => {
  globalThis.fetch = originalFetch;
  await logoutAuthSession();
});

function pendingReads() {
  const requests: { signal: AbortSignal | null | undefined; finish: (value: string) => void }[] = [];
  // SAFETY: this transport intentionally permits a response to arrive after abort.
  globalThis.fetch = mock(
    (_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((resolve): void => {
        requests.push({
          signal: init?.signal,
          finish: (value): void => {
            resolve(Response.json(value));
          },
        });
      }),
  ) as unknown as typeof fetch;
  return requests;
}

const path = "/organizations/acme";

// Regression: 16611c0
test("logout or replacement login before account bootstrap clears a cold tab's previous identity", async () => {
  for (const transition of ["logout", "login"]) {
    sessionStorage.setItem("terrence-active-user-id", "previous");
    if (transition === "login") setAuthToken("new-login");
    else await logoutAuthSession();
    expect(getActiveUserId()).toBeNull();
    expect(sessionStorage.getItem("terrence-active-user-id")).toBeNull();
  }
});

test("every cancellation subset preserves exactly the live readers and cancels orphaned transports", async () => {
  const size = 4;
  for (let mask = 0; mask < 2 ** size; mask++) {
    const requests = pendingReads();
    const readers = Array.from({ length: size }, () => new AbortController());
    const results = readers.map(({ signal }) =>
      fetchNavigationData<string>(path, { signal }).catch((error: unknown) =>
        error instanceof DOMException ? error.name : "unexpected error",
      ),
    );
    expect(requests).toHaveLength(1);
    for (const [index, reader] of readers.entries()) {
      if (mask & (1 << index)) reader.abort();
    }
    expect(requests[0]?.signal?.aborted).toBe(readers.every(({ signal }): boolean => signal.aborted));
    requests[0]?.finish("ok");
    expect(await Promise.all(results)).toEqual(readers.map(({ signal }) => (signal.aborted ? "AbortError" : "ok")));
  }
});

test("a retired request cannot dislodge its replacement or deliver data to another login", async () => {
  const requests = pendingReads();
  setAuthToken("first-login");
  const stale = fetchNavigationData(path).catch((error: unknown) => error);
  setAuthToken("second-login");
  const current = fetchNavigationData(path);
  expect(requests).toHaveLength(2);
  requests[0]?.finish("old");
  expect(await stale).toMatchObject({ name: "AbortError" });

  const joined = fetchNavigationData(path);
  expect(requests).toHaveLength(2);
  requests[1]?.finish("new");
  expect(await Promise.all([current, joined])).toEqual(["new", "new"]);
  const later = fetchNavigationData(path);
  expect(requests).toHaveLength(3);
  requests[2]?.finish("updated");
  expect(await later).toBe("updated");
});
