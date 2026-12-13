import { afterEach, expect, test } from "bun:test";
import type { JsonValue } from "../src/lib/json";
import { isRecord, isString } from "../src/lib/type-guards";
import {
  ApiError,
  bootstrapAuth,
  consumeAuthExpiry,
  expireAuthSession,
  extractFieldErrors,
  fetchAllApiPages,
  MAX_PAGINATED_PAGES,
  fetchApi,
  fetchApiBlob,
  fetchRunLogTail,
  getAuthToken,
  getAuthTokenExpiry,
  isRefreshableSession,
  logoutAuthSession,
  readResponseBody,
  setAuthToken,
  streamExplain,
} from "../src/lib/api";

const originalFetch = globalThis.fetch;
const refreshUrl = "/api/v2/users/refresh";
const logoutUrl = "/api/v2/users/logout";

afterEach((): void => {
  globalThis.fetch = originalFetch;
  expireAuthSession();
  consumeAuthExpiry();
});

function serve(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: string[] = [];
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push(url);
    return handler(url, init);
  }, originalFetch);
  return calls;
}

async function rejection(request: Promise<unknown>): Promise<Error> {
  try {
    await request;
  } catch (error) {
    if (error instanceof Error) return error;
    throw new Error("Expected an Error", { cause: error });
  }
  throw new Error("Expected the request to fail");
}

async function apiFailure(request: Promise<unknown>): Promise<ApiError> {
  const error = await rejection(request);
  if (error instanceof ApiError) return error;
  throw new Error("Expected an ApiError", { cause: error });
}

function tokenResponse(token: string): Response {
  return Response.json({ data: { attributes: { token, "expired-at": new Date(Date.now() + 60_000).toISOString() } } });
}

function unauthorized(): Response {
  return Response.json(
    { errors: [{ status: "401", title: "Unauthorized", detail: "Token expired" }] },
    { status: 401 },
  );
}

// Cookie writes are queued. Wait for fetch itself so a new login cannot cancel
// the operation before its request even leaves the queue.
function holdRequest(path: string) {
  const started = Promise.withResolvers<undefined>();
  const response = Promise.withResolvers<Response>();
  const calls = serve((url) => {
    if (url === path) {
      started.resolve(undefined);
      return response.promise;
    }
    if (url === logoutUrl) return new Response(null, { status: 204 });
    return unauthorized();
  });
  return { calls, started: started.promise, respond: response.resolve };
}

test("reads JSON, text, and empty API responses", async () => {
  expect(await readResponseBody(new Response(null, { status: 204 }))).toBeNull();
  expect(
    await readResponseBody(
      new Response('{"ok":true}', {
        headers: { "Content-Type": "application/vnd.api+json" },
      }),
    ),
  ).toEqual({ ok: true });
  expect(await readResponseBody(new Response("plain text"))).toBe("plain text");
});

test("rejects repeated pages instead of silently returning incomplete data", async () => {
  const pages: string[] = [];
  serve((url) => {
    const page = new URL(url, "http://localhost").searchParams.get("page[number]") ?? "1";
    pages.push(page);
    return Response.json({ data: [{ id: `run-${page}` }], meta: { pagination: { "next-page": 2 } } });
  });
  expect(await rejection(fetchAllApiPages("/workspaces/ws-1/runs"))).toMatchObject({
    message: expect.stringContaining("repeated a page"),
  });
  expect(pages).toEqual(["1", "2"]);
});

test("fetchAllApiPages stops at its page budget", async () => {
  let pages = 0;
  serve(() => {
    pages++;
    return Response.json({ data: [{ id: `item-${pages}` }], meta: { pagination: { "next-page": pages + 1 } } });
  });
  expect(await rejection(fetchAllApiPages("/items"))).toMatchObject({
    message: expect.stringContaining(`exceeds ${MAX_PAGINATED_PAGES} pages`),
  });
  expect(pages).toBe(MAX_PAGINATED_PAGES);
});

test("removes expired tokens before they are used", () => {
  setAuthToken("expired-token", Date.now() - 1);
  expect(getAuthToken()).toBeNull();
  expect(getAuthTokenExpiry()).toBeNull();
  expect(consumeAuthExpiry()).toBeTrue();
  expect(consumeAuthExpiry()).toBeFalse();
});

test("invalidates an authenticated session after a 401 response", async () => {
  setAuthToken("invalid-token");
  const calls = serve(unauthorized);
  expect((await apiFailure(fetchApi("/account/details"))).message).toBe("Token expired");
  expect(calls).toEqual(["/api/v2/account/details"]);
  expect(getAuthToken()).toBeNull();
  expect(consumeAuthExpiry()).toBeTrue();
});

test("uses absolute /api/* endpoints verbatim instead of double-prefixing", async () => {
  const calls = serve(() => Response.json({ version: "test", build: "unknown" }));
  await fetchApi("/api/v1/metadata");
  expect(calls).toEqual(["/api/v1/metadata"]);
});

test("lets fetch infer content types for binary bodies", async () => {
  const contentTypes: (string | null)[] = [];
  serve((_url, init) => {
    contentTypes.push(new Headers(init.headers).get("Content-Type"));
    return Response.json({ data: {} });
  });
  await fetchApi("/binary", { method: "PUT", body: new Blob(["archive"]) });
  await fetchApi("/json", { method: "POST", body: "{}" });
  await fetchApi("/custom", { method: "POST", body: "{}", headers: { "Content-Type": "application/json" } });
  expect(contentTypes).toEqual([null, "application/vnd.api+json", "application/json"]);
});

test("rotates an expired browser session before sending the API request", async () => {
  setAuthToken("expired-access", Date.now() - 1, true);
  const requests: { url: string; authorization: string | null; credentials: RequestCredentials | undefined }[] = [];
  serve((url, init) => {
    requests.push({
      url,
      authorization: new Headers(init.headers).get("Authorization"),
      credentials: init.credentials,
    });
    return url === refreshUrl ? tokenResponse("rotated-access") : Response.json({ data: { id: "user-1" } });
  });
  expect(await fetchApi("/account/details")).toEqual({ data: { id: "user-1" } });
  expect(requests).toEqual([
    { url: refreshUrl, authorization: null, credentials: "same-origin" },
    { url: "/api/v2/account/details", authorization: "Bearer rotated-access", credentials: undefined },
  ]);
  expect(getAuthToken()).toBe("rotated-access");
  expect(isRefreshableSession()).toBeTrue();
});

test("shares one refresh rotation across concurrent API retries", async () => {
  const bothStarted = Promise.withResolvers<undefined>();
  const oldRequests: string[] = [];
  const retries: string[] = [];
  setAuthToken("old-access", Date.now() + 60_000, true);
  const calls = serve(async (url, init) => {
    if (url === refreshUrl) {
      await bothStarted.promise;
      return tokenResponse("shared-access");
    }
    const authorization = new Headers(init.headers).get("Authorization");
    if (authorization === "Bearer old-access") {
      oldRequests.push(url);
      if (oldRequests.length === 2) bothStarted.resolve(undefined);
      return unauthorized();
    }
    if (authorization !== "Bearer shared-access") return unauthorized();
    retries.push(url);
    return Response.json({ data: { id: url } });
  });
  const results = await Promise.all([fetchApi("/one"), fetchApi("/two")]);
  const paths = ["/api/v2/one", "/api/v2/two"];
  expect(results).toEqual([{ data: { id: "/api/v2/one" } }, { data: { id: "/api/v2/two" } }]);
  expect(oldRequests.sort()).toEqual(paths);
  expect(retries.sort()).toEqual(paths);
  expect(calls.filter((url) => url === refreshUrl)).toHaveLength(1);
});

test("logs out browser sessions server-side without treating API tokens as refreshable", async () => {
  const requests: RequestInit[] = [];
  const calls = serve((_url, init) => {
    requests.push(init);
    return new Response(null, { status: 204 });
  });
  setAuthToken("browser-access", Date.now() + 60_000, true);
  await logoutAuthSession();
  expect(calls).toEqual([logoutUrl]);
  expect(requests[0]).toMatchObject({ method: "POST", credentials: "same-origin" });
  expect(getAuthToken()).toBeNull();

  setAuthToken("api-token");
  await logoutAuthSession();
  expect(calls).toEqual([logoutUrl]);
  expect(getAuthToken()).toBeNull();
});

test("a refresh that finishes after logout cannot restore the browser session", async () => {
  expireAuthSession();
  const refresh = holdRequest(refreshUrl);
  const bootstrap = bootstrapAuth();
  await refresh.started;
  const logout = logoutAuthSession();
  refresh.respond(tokenResponse("logged-out-access"));
  expect(await bootstrap).toBeNull();
  await logout;
  expect(refresh.calls).toEqual([refreshUrl, logoutUrl]);
  expect(getAuthToken()).toBeNull();
  expect(isRefreshableSession()).toBeFalse();
});

test("a refresh from a previous login cannot overwrite the new session", async () => {
  expireAuthSession();
  const refresh = holdRequest(refreshUrl);
  const bootstrap = bootstrapAuth();
  await refresh.started;
  setAuthToken("new-login", Date.now() + 60_000, true);
  refresh.respond(tokenResponse("old-login"));
  expect(await bootstrap).toBeNull();
  expect(refresh.calls).toEqual([refreshUrl]);
  expect(getAuthToken()).toBe("new-login");
  expect(isRefreshableSession()).toBeTrue();
});

test("a delayed logout response cannot clear a later login", async () => {
  setAuthToken("logging-out", Date.now() + 60_000, true);
  const pending = holdRequest(logoutUrl);
  const logout = logoutAuthSession();
  const tokenDuringLogout = getAuthToken();
  await pending.started;
  setAuthToken("new-login", Date.now() + 60_000, true);
  pending.respond(new Response(null, { status: 204 }));
  await logout;
  expect(tokenDuringLogout).toBeNull();
  expect(pending.calls).toEqual([logoutUrl]);
  expect(getAuthToken()).toBe("new-login");
  expect(isRefreshableSession()).toBeTrue();
});

test.each(["GET", "POST"])(
  "a superseded %s request cannot reuse its old refresh or expire a new login",
  async (method) => {
    const refresh = holdRequest(refreshUrl);
    setAuthToken("expired-session", Date.now() - 1, true);
    const request = fetchApi("/account/details", { method });
    await refresh.started;
    setAuthToken("new-personal-token", Date.now() + 60_000);
    refresh.respond(tokenResponse("superseded-refresh"));
    expect(await rejection(request)).toMatchObject({ name: "AbortError" });
    expect(refresh.calls).toEqual([refreshUrl]);
    expect(getAuthToken()).toBe("new-personal-token");
  },
);

function runRequest(transport: string) {
  if (transport === "log") return fetchRunLogTail("run-auth", "plan", 0);
  if (transport === "explanation") return streamExplain("run-auth", "plan", false, (): undefined => undefined);
  return fetchApi("/runs", { method: "POST", body: "{}" });
}

test.each(["api", "log", "explanation"])("a late %s 401 cannot refresh or expire another login", async (transport) => {
  const started = Promise.withResolvers<undefined>();
  const response = Promise.withResolvers<Response>();
  const calls = serve(() => {
    started.resolve(undefined);
    return response.promise;
  });
  setAuthToken("old-session", Date.now() + 60_000, true);
  const request = runRequest(transport);
  await started.promise;
  setAuthToken("new-session", Date.now() + 60_000, true);
  response.resolve(unauthorized());

  expect(await rejection(request)).toMatchObject({ name: "AbortError" });
  expect(calls).toHaveLength(1);
  expect(getAuthToken()).toBe("new-session");
  expect(isRefreshableSession()).toBeTrue();
});

test.each(["log", "explanation"])("%s requests keep ownership while preparing their token", async (transport) => {
  const calls = serve(unauthorized);
  setAuthToken("old-session", Date.now() + 60_000, true);
  const request = runRequest(transport);
  // The transport has not resumed from its await yet. A new login still
  // invalidates the prepared token before it can be sent.
  setAuthToken("new-session", Date.now() + 60_000, true);
  expect(await rejection(request)).toMatchObject({ name: "AbortError" });
  expect(calls).toEqual([]);
  expect(getAuthToken()).toBe("new-session");
});

test("preparing a log request clears an expired personal token before taking its ownership snapshot", async () => {
  const authorization: (string | null)[] = [];
  serve((_url, init) => {
    authorization.push(new Headers(init.headers).get("Authorization"));
    return new Response("log output", { headers: { "Content-Type": "text/plain" } });
  });
  setAuthToken("expired-personal-token", Date.now() - 1);
  expect((await fetchRunLogTail("run-auth", "plan", 0)).chunk).toBe("log output");
  expect(authorization).toEqual([null]);
  expect(getAuthToken()).toBeNull();
});

test.each(["/users/login", "/users/login/mfa"])(
  "a stale %s response cannot replace the accepted refresh cookie",
  async (endpoint) => {
    let cookieJar = "prior-cookie";
    const staleResponse = Promise.withResolvers<undefined>();
    const started = Promise.withResolvers<undefined>();
    const commits: string[] = [];
    const receive = (response: Response, init?: RequestInit): Response => {
      // Browsers process Set-Cookie before resolving fetch, and ignore it when
      // credentials is omit. Model that ordering rather than setting it in JS
      // after the API client's generation check.
      const cookie = response.headers.get("Set-Cookie");
      if (init?.credentials !== "omit" && cookie !== null) cookieJar = cookie.split("=", 2)[1]?.split(";", 1)[0] ?? "";
      return response;
    };
    const loginResponse = (subject: string, init?: RequestInit): Response => {
      const staged = new Headers(init?.headers).get("X-Terrence-Session-Mode") === "staged";
      return receive(
        Response.json(
          { data: { attributes: staged ? { "session-commit-token": subject } : { token: `${subject}-access` } } },
          {
            // Even an older/misbehaving server's header cannot affect a staged fetch.
            headers: { "Set-Cookie": `terrence_refresh=${subject}-cookie; HttpOnly; Path=/` },
          },
        ),
        init,
      );
    };
    const calls = serve(async (url, init) => {
      if (url === refreshUrl) return tokenResponse(`${cookieJar}-refreshed`);
      if (!isString(init.body)) throw new Error("Missing login payload");
      const body: JsonValue = JSON.parse(init.body);
      if (!isRecord(body)) throw new Error("Missing login document");
      const { data } = body;
      if (!isRecord(data)) throw new Error("Missing login resource");
      const { attributes } = data;
      if (!isRecord(attributes)) throw new Error("Missing login attributes");
      const { username, "challenge-token": challenge, "session-commit-token": subject } = attributes;
      if (username === "old" || challenge === "old") {
        started.resolve(undefined);
        await staleResponse.promise;
        return loginResponse("old", init);
      }
      if (url.endsWith("/users/login/complete")) {
        if (!isString(subject)) throw new Error("Missing commit token");
        commits.push(subject);
        return receive(
          Response.json(
            { data: { attributes: { token: `${subject}-access` } } },
            {
              headers: { "Set-Cookie": `terrence_refresh=${subject}-cookie; HttpOnly; Path=/` },
            },
          ),
          init,
        );
      }
      return loginResponse("new", init);
    });
    try {
      expireAuthSession();
      const stale = rejection(
        fetchApi(endpoint, {
          method: "POST",
          body: JSON.stringify({
            data: {
              attributes: {
                username: "old",
                "challenge-token": "old",
                password: "password",
                code: "123456",
                "browser-session": true,
              },
            },
          }),
        }),
      );
      await started.promise;
      const winner = await fetchApi<{ data: { attributes: { token: string } } }>("/users/login", {
        method: "POST",
        body: JSON.stringify({
          data: { attributes: { username: "new", password: "password", "browser-session": true } },
        }),
      });
      setAuthToken(winner.data.attributes.token, null, true);
      expect(cookieJar).toBe("new-cookie");
      staleResponse.resolve(undefined);
      expect(await stale).toMatchObject({ name: "AbortError" });
      expect(getAuthToken()).toBe("new-access");
      expect(cookieJar).toBe("new-cookie");
      expect(commits).toEqual(["new"]);
      expect(calls).toEqual([`/api/v2${endpoint}`, "/api/v2/users/login", "/api/v2/users/login/complete"]);
      expireAuthSession();
      expect(await bootstrapAuth()).toBe("new-cookie-refreshed");
    } finally {
      staleResponse.resolve(undefined);
    }
  },
);

test("logout waits for a pending first login cookie and then clears it", async () => {
  let cookie = "";
  const commit = Promise.withResolvers<undefined>();
  const started = Promise.withResolvers<undefined>();
  const calls = serve(async (url) => {
    if (url.endsWith("/users/login"))
      return Response.json({ data: { attributes: { "session-commit-token": "pending" } } });
    if (url.endsWith("/users/login/complete")) {
      started.resolve(undefined);
      await commit.promise;
      cookie = "pending-cookie";
      return tokenResponse("pending-access");
    }
    if (url.endsWith("/users/logout")) {
      cookie = "";
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  try {
    expireAuthSession();
    const login = rejection(
      fetchApi("/users/login", {
        method: "POST",
        body: JSON.stringify({ data: { attributes: { username: "new", password: "test", "browser-session": true } } }),
      }),
    );
    await started.promise;
    expect(isRefreshableSession()).toBeFalse();
    const logout = logoutAuthSession();
    expect(calls).not.toContain("/api/v2/users/logout");
    commit.resolve(undefined);
    expect(await login).toMatchObject({ name: "AbortError" });
    await logout;
    expect(cookie).toBe("");
    expect(getAuthToken()).toBeNull();
    expect(calls).toEqual(["/api/v2/users/login", "/api/v2/users/login/complete", logoutUrl]);
  } finally {
    commit.resolve(undefined);
  }
});

test("bootstrapAuth recovers the session through the refresh cookie only once", async () => {
  expireAuthSession();
  const calls = serve(() => tokenResponse("bootstrapped-access"));
  expect(await bootstrapAuth()).toBe("bootstrapped-access");
  expect(getAuthToken()).toBe("bootstrapped-access");
  expect(isRefreshableSession()).toBeTrue();
  expect(await bootstrapAuth()).toBe("bootstrapped-access");
  expect(calls).toEqual([refreshUrl]);
});

test("bootstrapAuth returns null when no refresh session exists", async () => {
  expireAuthSession();
  const calls = serve(unauthorized);
  expect(await bootstrapAuth()).toBeNull();
  expect(getAuthToken()).toBeNull();
  expect(calls).toEqual([refreshUrl]);
});

// Regression: 2eb50d4
test.each([
  { refreshable: true, offset: 60_000 },
  { refreshable: false, offset: 60_000 },
  { refreshable: true, offset: -60_000 },
  { refreshable: false, offset: -60_000 },
])("bootstrapAuth purges legacy tokens (refreshable=$refreshable, expiry=$offset)", async ({ refreshable, offset }) => {
  expireAuthSession();
  localStorage.setItem("tfe_token", "legacy-token");
  localStorage.setItem("tfe_refreshable_session", String(refreshable));
  localStorage.setItem("tfe_token_expires_at", String(Date.now() + offset));
  const authorization: (string | null)[] = [];
  const calls = serve((_url, init) => {
    authorization.push(new Headers(init.headers).get("Authorization"));
    return unauthorized();
  });
  expect(await bootstrapAuth()).toBeNull();
  expect(getAuthToken()).toBeNull();
  expect(calls).toEqual([refreshUrl]);
  expect(authorization).toEqual([null]);
  expect(localStorage.getItem("tfe_token")).toBeNull();
  expect(localStorage.getItem("tfe_token_expires_at")).toBeNull();
  expect(localStorage.getItem("tfe_refreshable_session")).toBeNull();
});

test("field errors require a nonempty pointer and detail regardless of status", () => {
  expect(
    extractFieldErrors([
      { status: "422", detail: "Name is required", source: { pointer: "/data/attributes/name" } },
      { status: "422", detail: "Bad URL", source: { pointer: "/data/attributes/url" } },
      { status: "404", detail: "gone", source: { pointer: "/data/attributes/repo" } },
      { detail: "no status", source: { pointer: "/data/attributes/ok" } },
      { detail: "", source: { pointer: "/data/attributes/empty" } },
      { detail: "no pointer" },
      { detail: "empty pointer", source: { pointer: "" } },
      { detail: "no field", source: { pointer: "/data/attributes/" } },
      { detail: "invalid pointer", source: { pointer: 42 } },
    ]),
  ).toEqual({ name: "Name is required", url: "Bad URL", repo: "gone", ok: "no status" });
});

test("fetchApi surfaces field-level 422 details on ApiError", async () => {
  serve(() =>
    Response.json(
      {
        errors: [
          {
            status: "422",
            title: "Unprocessable Entity",
            detail: "Name is required",
            source: { pointer: "/data/attributes/name" },
          },
          {
            status: "422",
            title: "Unprocessable Entity",
            detail: "Bad URL",
            source: { pointer: "/data/attributes/url" },
          },
        ],
      },
      { status: 422, headers: { "Content-Type": "application/vnd.api+json" } },
    ),
  );
  setAuthToken("tk", Date.now() + 60_000);
  expect(await apiFailure(fetchApi("/notification-configurations"))).toMatchObject({
    status: 422,
    message: "Name is required",
    fieldErrors: { name: "Name is required", url: "Bad URL" },
  });
});

test("normalizes stable error codes and request references for UI diagnostics", async () => {
  serve(() =>
    Response.json(
      {
        errors: [{ status: "409", code: "STATE_SERIAL_CONFLICT", detail: "State changed before promotion" }],
      },
      {
        status: 409,
        headers: { "Content-Type": "application/vnd.api+json", "X-Request-Id": "req-state-123" },
      },
    ),
  );
  expect(await apiFailure(fetchApi("/state-versions/sv-1/actions/rollback", { method: "POST" }))).toMatchObject({
    code: "STATE_SERIAL_CONFLICT",
    requestId: "req-state-123",
    status: 409,
  });
});

test.each([
  ["readme", 404, false],
  ["readme", 401, true],
  ["runs?page[size]=1", 404, true],
  ["resources", 404, true],
  ["resources?filter%5Bname%5D=app%20west&include=workspace", 404, true],
  ["vars?source=/readme", 404, true],
  ["readme?source=/vars", 404, false],
] as const)("workspace GET %s checks refresh eligibility on %i", async (path, status, shouldRefresh) => {
  const endpoint = `/workspaces/ws-test/${path}`;
  const url = `/api/v2${endpoint}`;
  const authorization: (string | null)[] = [];
  setAuthToken("current-access", Date.now() + 60_000, true);
  const calls = serve((requested, init) => {
    if (requested === refreshUrl) return tokenResponse("new-access");
    authorization.push(new Headers(init.headers).get("Authorization"));
    if (authorization.length === 1) return Response.json({ errors: [] }, { status });
    return Response.json({ data: [] });
  });
  if (shouldRefresh) expect(await fetchApi(endpoint)).toEqual({ data: [] });
  else expect((await apiFailure(fetchApi(endpoint))).status).toBe(404);
  expect(calls).toEqual(shouldRefresh ? [url, refreshUrl, url] : [url]);
  expect(authorization).toEqual(
    shouldRefresh ? ["Bearer current-access", "Bearer new-access"] : ["Bearer current-access"],
  );
  expect(getAuthToken()).toBe(shouldRefresh ? "new-access" : "current-access");
});

test.each(["POST", "PATCH", "DELETE"])("workspace 404 never replays %s", async (method) => {
  setAuthToken("current-access", Date.now() + 60_000, true);
  const calls = serve(() => Response.json({ errors: [{ status: "404", title: "Not Found" }] }, { status: 404 }));
  expect((await apiFailure(fetchApi("/workspaces/ws-test/vars", { method }))).status).toBe(404);
  expect(calls).toEqual(["/api/v2/workspaces/ws-test/vars"]);
  expect(getAuthToken()).toBe("current-access");
});

test("raw downloads preserve JSON bytes and use the authenticated API error path", async () => {
  const endpoint = "/state-versions/sv-1/download";
  const bytes = '{  "large": 123456789012345678901234567890, "label": "☃" }\n';
  setAuthToken("download-token");
  const authorization: (string | null)[] = [];
  serve((_url, init) => {
    authorization.push(new Headers(init.headers).get("Authorization"));
    if (authorization.length === 1) return new Response(bytes, { headers: { "Content-Type": "application/json" } });
    return Response.json({ errors: [{ detail: "State download is unavailable" }] }, { status: 422 });
  });
  const blob = await fetchApiBlob(endpoint);
  expect(await blob.text()).toBe(bytes);
  expect(await apiFailure(fetchApiBlob(endpoint))).toMatchObject({
    status: 422,
    message: "State download is unavailable",
  });
  expect(authorization).toEqual(["Bearer download-token", "Bearer download-token"]);
});

function firstPage(): Response {
  return Response.json({ data: [{ id: "a" }, { id: "b" }], meta: { pagination: { "next-page": 2 } } });
}

test("explicit traversal stops immediately on a record budget violation", async () => {
  const calls = serve(firstPage);
  expect(await rejection(fetchAllApiPages("/items", undefined, { maxRecords: 1 }))).toMatchObject({
    message: expect.stringContaining("exceeds 1 records"),
  });
  expect(calls).toHaveLength(1);
});

test("cancelling traversal after the first page prevents any more reads", async () => {
  const calls = serve(firstPage);
  const controller = new AbortController();
  expect(
    await rejection(
      fetchAllApiPages("/items", controller.signal, {
        onProgress: () => {
          controller.abort();
        },
      }),
    ),
  ).toMatchObject({ name: "AbortError" });
  expect(calls).toHaveLength(1);
});

test("a denied page stops traversal and reports only completed progress", async () => {
  const seen: number[] = [];
  const calls = serve((url) =>
    url === "/api/v2/items"
      ? firstPage()
      : Response.json({ errors: [{ detail: "Permission revoked" }] }, { status: 403 }),
  );
  const error = await apiFailure(
    fetchAllApiPages("/items", undefined, {
      onProgress: (count) => {
        seen.push(count);
      },
    }),
  );
  expect(error).toMatchObject({ status: 403, message: "Permission revoked" });
  expect(calls).toHaveLength(2);
  expect(seen).toEqual([2]);
});

test("retrying a throttled second page does not duplicate results", async () => {
  const pages: string[] = [];
  serve((url) => {
    const page = new URL(url, "http://localhost").searchParams.get("page[number]") ?? "1";
    pages.push(page);
    if (page === "1") return firstPage();
    if (pages.length === 2) return new Response("{}", { status: 429, headers: { "Retry-After": "0" } });
    return Response.json({ data: [{ id: "c" }] });
  });
  expect(await fetchAllApiPages("/workspaces")).toEqual([{ id: "a" }, { id: "b" }, { id: "c" }]);
  expect(pages).toEqual(["1", "2", "2"]);
});

test.each([
  { status: 503, delay: "0", attempts: 4 },
  { status: 429, delay: "120", attempts: 1 },
])("traversal bounds retries on $status with a $delay second wait", async ({ status, delay, attempts }) => {
  const calls = serve(() => new Response("{}", { status, headers: { "Retry-After": delay } }));
  expect((await apiFailure(fetchAllApiPages("/workspaces"))).status).toBe(status);
  expect(calls).toHaveLength(attempts);
});
