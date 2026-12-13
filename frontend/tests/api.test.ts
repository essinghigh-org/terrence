import { expect, test } from "bun:test";
import { isString } from "../src/lib/type-guards";
import type { JsonObject } from "../src/lib/json";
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

function requestUrl(input: string | URL | Request): string {
  if (isString(input)) return input;
  if (input instanceof URL) return input.toString();
  return input.url;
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
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  // SAFETY: the mock's handling mirrors the backend contract for this test.
  globalThis.fetch = (async (input: string | URL | Request): Promise<Response> => {
    const url = requestUrl(input);
    calls.push(url);
    return Response.json(
      url.includes("page%5Bnumber%5D=2")
        ? { data: [{ id: "run-2" }], meta: { pagination: { "next-page": 2 } } }
        : { data: [{ id: "run-1" }], meta: { pagination: { "next-page": 2 } } },
    );
  }) as typeof fetch;

  try {
    expect(
      await fetchAllApiPages<{ id: string }>("/workspaces/ws-1/runs").catch((error: unknown): unknown => error),
    ).toMatchObject({ message: expect.stringContaining("repeated a page") });
    expect(calls).toHaveLength(2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("fetchAllApiPages respects MAX_PAGINATED_PAGES budget and halts safely", async () => {
  const originalFetch = globalThis.fetch;
  let pageCounter = 1;
  globalThis.fetch = (async (): Promise<Response> => {
    pageCounter += 1;
    return Response.json({
      data: [{ id: `item-${pageCounter}` }],
      meta: { pagination: { "next-page": pageCounter } },
    });
  }) as unknown as typeof fetch;

  try {
    expect(await fetchAllApiPages<{ id: string }>("/items").catch((error: unknown): unknown => error)).toMatchObject({
      message: expect.stringContaining("exceeds 100 pages"),
    });
    expect(pageCounter).toBe(MAX_PAGINATED_PAGES + 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("removes expired tokens before they are used", () => {
  setAuthToken("expired-token", Date.now() - 1);

  expect(getAuthToken()).toBeNull();
  expect(getAuthTokenExpiry()).toBeNull();
  expect(consumeAuthExpiry()).toBeTrue();
  expect(consumeAuthExpiry()).toBeFalse();
});

test("invalidates an authenticated session after a 401 response", async () => {
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  setAuthToken("invalid-token");
  // SAFETY: the mock's handling mirrors the backend contract for this test.
  globalThis.fetch = (async (input: string | URL | Request): Promise<Response> => {
    calls.push(requestUrl(input));
    return Response.json(
      { errors: [{ status: "401", title: "Unauthorized", detail: "Token expired" }] },
      { status: 401 },
    );
  }) as typeof fetch;

  try {
    let errorMessage = "";
    try {
      await fetchApi("/account/details");
    } catch (error: unknown) {
      errorMessage = error instanceof Error ? error.message : String(error);
    }
    expect(errorMessage).toBe("Token expired");
    expect(calls).toEqual(["/api/v2/account/details"]);
    expect(getAuthToken()).toBeNull();
    expect(consumeAuthExpiry()).toBeTrue();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("uses absolute /api/* endpoints verbatim instead of double-prefixing", async () => {
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  // SAFETY: the mock's handling mirrors the backend contract for this test.
  globalThis.fetch = (async (input: string | URL | Request): Promise<Response> => {
    calls.push(requestUrl(input));
    return Response.json({ version: "test", build: "unknown" });
  }) as typeof fetch;

  try {
    await fetchApi("/api/v1/metadata");
    expect(calls).toEqual(["/api/v1/metadata"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("lets fetch infer content types for binary bodies", async () => {
  const originalFetch = globalThis.fetch;
  const contentTypes: (string | null)[] = [];
  // SAFETY: the mock's handling mirrors the backend contract for this test.
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    contentTypes.push(new Headers(init?.headers).get("Content-Type"));
    return Response.json({ data: {} });
  }) as typeof fetch;

  try {
    await fetchApi("/binary", { method: "PUT", body: new Blob(["archive"]) });
    await fetchApi("/json", { method: "POST", body: "{}" });
    await fetchApi("/custom", { method: "POST", body: "{}", headers: { "Content-Type": "application/json" } });
    expect(contentTypes).toEqual([null, "application/vnd.api+json", "application/json"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("rotates an expired browser session before sending the API request", async () => {
  const originalFetch = globalThis.fetch;
  const calls: { url: string; authorization: string | null; credentials?: RequestCredentials }[] = [];
  setAuthToken("expired-access", Date.now() - 1, true);
  // SAFETY: the mock's handling mirrors the backend contract for this test.
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = requestUrl(input);
    calls.push({
      url,
      authorization: new Headers(init?.headers).get("Authorization"),
      ...(init?.credentials === undefined ? {} : { credentials: init.credentials }),
    });
    if (url.endsWith("/users/refresh")) {
      return Response.json({
        data: {
          attributes: {
            token: "rotated-access",
            "expired-at": new Date(Date.now() + 60_000).toISOString(),
          },
        },
      });
    }
    if (new Headers(init?.headers).get("Authorization") === "Bearer rotated-access") {
      return Response.json({ data: { id: "user-1" } });
    }
    return Response.json(
      { errors: [{ status: "401", title: "Unauthorized", detail: "Token expired" }] },
      { status: 401 },
    );
  }) as typeof fetch;

  try {
    expect(await fetchApi<{ data: { id: string } }>("/account/details")).toEqual({ data: { id: "user-1" } });
    expect(calls).toEqual([
      { url: "/api/v2/users/refresh", authorization: null, credentials: "same-origin" },
      { url: "/api/v2/account/details", authorization: "Bearer rotated-access" },
    ]);
    expect(getAuthToken()).toBe("rotated-access");
    expect(isRefreshableSession()).toBeTrue();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("shares one refresh rotation across concurrent API retries", async () => {
  const originalFetch = globalThis.fetch;
  let oldAccessCalls = 0;
  let refreshCalls = 0;
  let releaseRefresh: (() => void) | undefined;
  const bothRequestsStarted = new Promise<void>((resolve): void => {
    releaseRefresh = resolve;
  });
  setAuthToken("old-access", Date.now() + 60_000, true);
  // SAFETY: the mock's handling mirrors the backend contract for this test.
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = requestUrl(input);
    const authorization = new Headers(init?.headers).get("Authorization");
    if (url.endsWith("/users/refresh")) {
      refreshCalls += 1;
      await bothRequestsStarted;
      return Response.json({
        data: {
          attributes: {
            token: "shared-access",
            "expired-at": new Date(Date.now() + 60_000).toISOString(),
          },
        },
      });
    }
    if (authorization === "Bearer old-access") {
      oldAccessCalls += 1;
      if (oldAccessCalls === 2) releaseRefresh?.();
      return Response.json({ errors: [{ status: "401", title: "Unauthorized" }] }, { status: 401 });
    }
    return Response.json({ data: { id: url } });
  }) as typeof fetch;

  try {
    const results = await Promise.all([fetchApi("/one"), fetchApi("/two")]);
    expect(results).toEqual([{ data: { id: "/api/v2/one" } }, { data: { id: "/api/v2/two" } }]);
    expect(oldAccessCalls).toBe(2);
    expect(refreshCalls).toBe(1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("logs out browser sessions server-side without treating API tokens as refreshable", async () => {
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  // SAFETY: the mock's handling mirrors the backend contract for this test.
  globalThis.fetch = (async (input: string | URL | Request): Promise<Response> => {
    calls.push(requestUrl(input));
    return new Response(null, { status: 204 });
  }) as typeof fetch;

  try {
    setAuthToken("browser-access", Date.now() + 60_000, true);
    await logoutAuthSession();
    expect(calls).toEqual(["/api/v2/users/logout"]);
    expect(getAuthToken()).toBeNull();

    setAuthToken("api-token");
    await logoutAuthSession();
    expect(calls).toEqual(["/api/v2/users/logout"]);
    expect(getAuthToken()).toBeNull();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a refresh that finishes after logout cannot restore the browser session", async () => {
  const originalFetch = globalThis.fetch;
  let releaseRefresh: ((response: Response) => void) | undefined;
  const refreshResponse = new Promise<Response>((resolve): void => {
    releaseRefresh = resolve;
  });
  // SAFETY: the mock's handling mirrors the backend contract for this test.
  globalThis.fetch = (async (input: string | URL | Request): Promise<Response> => {
    return requestUrl(input).endsWith("/users/refresh") ? refreshResponse : new Response(null, { status: 204 });
  }) as typeof fetch;

  try {
    expireAuthSession();
    const bootstrap = bootstrapAuth();
    const logout = logoutAuthSession();
    releaseRefresh?.(
      Response.json({ data: { attributes: { token: "logged-out-access", "expired-at": Date.now() + 60_000 } } }),
    );

    expect(await bootstrap).toBeNull();
    await logout;
    expect(getAuthToken()).toBeNull();
    expect(isRefreshableSession()).toBeFalse();
  } finally {
    releaseRefresh?.(new Response(null, { status: 401 }));
    globalThis.fetch = originalFetch;
  }
});

test("a refresh from a previous login cannot overwrite the new session", async () => {
  const originalFetch = globalThis.fetch;
  let releaseRefresh: ((response: Response) => void) | undefined;
  const refreshResponse = new Promise<Response>((resolve): void => {
    releaseRefresh = resolve;
  });
  globalThis.fetch = (async (_input: string | URL | Request): Promise<Response> => refreshResponse) as typeof fetch;

  try {
    expireAuthSession();
    const bootstrap = bootstrapAuth();
    setAuthToken("new-login", Date.now() + 60_000, true);
    releaseRefresh?.(
      Response.json({ data: { attributes: { token: "old-login", "expired-at": Date.now() + 60_000 } } }),
    );

    expect(await bootstrap).toBeNull();
    expect(getAuthToken()).toBe("new-login");
    expect(isRefreshableSession()).toBeTrue();
  } finally {
    releaseRefresh?.(new Response(null, { status: 401 }));
    globalThis.fetch = originalFetch;
  }
});

test("a delayed logout response cannot clear a later login", async () => {
  const originalFetch = globalThis.fetch;
  let releaseLogout: ((response: Response) => void) | undefined;
  const logoutResponse = new Promise<Response>((resolve): void => {
    releaseLogout = resolve;
  });
  globalThis.fetch = (async (_input: string | URL | Request): Promise<Response> => logoutResponse) as typeof fetch;

  try {
    setAuthToken("logging-out", Date.now() + 60_000, true);
    const logout = logoutAuthSession();
    expect(getAuthToken()).toBeNull();
    setAuthToken("new-login", Date.now() + 60_000, true);
    releaseLogout?.(new Response(null, { status: 204 }));
    await logout;

    expect(getAuthToken()).toBe("new-login");
    expect(isRefreshableSession()).toBeTrue();
  } finally {
    releaseLogout?.(new Response(null, { status: 204 }));
    globalThis.fetch = originalFetch;
  }
});

test.each(["GET", "POST"])(
  "a superseded %s request cannot reuse its old refresh or expire a new login",
  async (method) => {
    const originalFetch = globalThis.fetch;
    let releaseRefresh: ((response: Response) => void) | undefined;
    const refreshResponse = new Promise<Response>((resolve): void => {
      releaseRefresh = resolve;
    });
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve): void => {
      markStarted = resolve;
    });
    const calls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request): Promise<Response> => {
      const url = requestUrl(input);
      calls.push(url);
      markStarted?.();
      return url.endsWith("/users/refresh")
        ? refreshResponse
        : Response.json({ errors: [{ status: "401", title: "Unauthorized" }] }, { status: 401 });
    }) as typeof fetch;

    try {
      setAuthToken("expired-session", Date.now() - 1, true);
      const request = fetchApi("/account/details", { method }).catch((error: unknown): unknown => error);
      await started;
      setAuthToken("new-personal-token", Date.now() + 60_000);
      releaseRefresh?.(Response.json({ data: { attributes: { token: "superseded-refresh" } } }));

      expect(await request).toMatchObject({ name: "AbortError" });
      expect(calls).toEqual(["/api/v2/users/refresh"]);
      expect(getAuthToken()).toBe("new-personal-token");
    } finally {
      releaseRefresh?.(new Response(null, { status: 401 }));
      globalThis.fetch = originalFetch;
    }
  },
);

test.each(["api", "log", "explanation"])("a late %s 401 cannot refresh or expire another login", async (transport) => {
  const originalFetch = globalThis.fetch;
  let releaseResponse: ((response: Response) => void) | undefined;
  const response = new Promise<Response>((resolve): void => {
    releaseResponse = resolve;
  });
  let markStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve): void => {
    markStarted = resolve;
  });
  const calls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request): Promise<Response> => {
    calls.push(requestUrl(input));
    markStarted?.();
    return response;
  }) as typeof fetch;

  try {
    setAuthToken("old-session", Date.now() + 60_000, true);
    const request = (
      transport === "log"
        ? fetchRunLogTail("run-auth", "plan", 0)
        : transport === "explanation"
          ? streamExplain("run-auth", "plan", false, (): undefined => undefined)
          : fetchApi("/runs", { method: "POST", body: "{}" })
    ).catch((error: unknown): unknown => error);
    await started;
    setAuthToken("new-session", Date.now() + 60_000, true);
    releaseResponse?.(Response.json({ errors: [{ status: "401", title: "Unauthorized" }] }, { status: 401 }));

    expect(await request).toMatchObject({ name: "AbortError" });
    expect(calls).toHaveLength(1);
    expect(getAuthToken()).toBe("new-session");
    expect(isRefreshableSession()).toBeTrue();
  } finally {
    releaseResponse?.(new Response(null, { status: 401 }));
    globalThis.fetch = originalFetch;
  }
});

test.each(["log", "explanation"])("%s requests keep ownership while preparing their token", async (transport) => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = (async (_input: string | URL | Request): Promise<Response> => {
    requests += 1;
    return new Response(null, { status: 401 });
  }) as typeof fetch;

  try {
    setAuthToken("old-session", Date.now() + 60_000, true);
    const request = (
      transport === "log"
        ? fetchRunLogTail("run-auth", "plan", 0)
        : streamExplain("run-auth", "plan", false, (): undefined => undefined)
    ).catch((error: unknown): unknown => error);
    // prepareAuthToken has returned a fulfilled promise, but the transport's
    // await has not resumed yet. A new login still invalidates that snapshot.
    setAuthToken("new-session", Date.now() + 60_000, true);

    expect(await request).toMatchObject({ name: "AbortError" });
    expect(requests).toBe(0);
    expect(getAuthToken()).toBe("new-session");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("preparing a log request clears an expired personal token before taking its ownership snapshot", async () => {
  const originalFetch = globalThis.fetch;
  let authorization: string | null = null;
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    authorization = new Headers(init?.headers).get("Authorization");
    return new Response("log output", { headers: { "Content-Type": "text/plain" } });
  }) as typeof fetch;

  try {
    setAuthToken("expired-personal-token", Date.now() - 1);
    expect((await fetchRunLogTail("run-auth", "plan", 0)).chunk).toBe("log output");
    expect(authorization).toBeNull();
    expect(getAuthToken()).toBeNull();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test.each(["/users/login", "/users/login/mfa"])(
  "a stale %s response cannot replace the accepted refresh cookie",
  async (endpoint) => {
    const originalFetch = globalThis.fetch;
    let cookieJar = "prior-cookie";
    let releaseStale: (() => void) | undefined;
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve): void => {
      markStarted = resolve;
    });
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
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = requestUrl(input);
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        data?: { attributes?: Record<string, string> };
      };
      const attrs = body.data?.attributes;
      if (attrs?.["username"] === "old" || attrs?.["challenge-token"] === "old") {
        markStarted?.();
        return new Promise<Response>((resolve): void => {
          releaseStale = (): void => {
            resolve(loginResponse("old", init));
          };
        });
      }
      if (url.endsWith("/users/login/complete")) {
        const subject = attrs?.["session-commit-token"] ?? "missing";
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
      if (url.endsWith("/users/refresh"))
        return Response.json({ data: { attributes: { token: `${cookieJar}-refreshed` } } });
      return loginResponse("new", init);
    }) as typeof fetch;
    try {
      expireAuthSession();
      const stale = fetchApi(endpoint, {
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
      }).catch((error: unknown): unknown => error);
      await started;
      const winner = await fetchApi<{ data: { attributes: { token: string } } }>("/users/login", {
        method: "POST",
        body: JSON.stringify({
          data: { attributes: { username: "new", password: "password", "browser-session": true } },
        }),
      });
      setAuthToken(winner.data.attributes.token, null, true);
      expect(cookieJar).toBe("new-cookie");
      releaseStale?.();
      expect(await stale).toMatchObject({ name: "AbortError" });
      expect(getAuthToken()).toBe("new-access");
      expect(cookieJar).toBe("new-cookie");
      expect(commits).toEqual(["new"]);
      expireAuthSession();
      expect(await bootstrapAuth()).toBe("new-cookie-refreshed");
    } finally {
      releaseStale?.();
      expireAuthSession();
      globalThis.fetch = originalFetch;
    }
  },
);

test("logout waits for a pending first login cookie and then clears it", async () => {
  const originalFetch = globalThis.fetch;
  let cookie = "";
  let releaseCommit: (() => void) | undefined;
  let markStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve): void => {
    markStarted = resolve;
  });
  const calls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request): Promise<Response> => {
    const url = requestUrl(input);
    calls.push(url);
    if (url.endsWith("/users/login"))
      return Response.json({ data: { attributes: { "session-commit-token": "pending" } } });
    if (url.endsWith("/users/login/complete")) {
      markStarted?.();
      return new Promise<Response>((resolve): void => {
        releaseCommit = (): void => {
          cookie = "pending-cookie";
          resolve(Response.json({ data: { attributes: { token: "pending-access" } } }));
        };
      });
    }
    if (url.endsWith("/users/logout")) {
      cookie = "";
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected request: ${url}`);
  }) as typeof fetch;
  try {
    expireAuthSession();
    const login = fetchApi("/users/login", {
      method: "POST",
      body: JSON.stringify({ data: { attributes: { username: "new", password: "test", "browser-session": true } } }),
    }).catch((error: unknown): unknown => error);
    await started;
    expect(isRefreshableSession()).toBeFalse();
    const logout = logoutAuthSession();
    expect(calls).not.toContain("/api/v2/users/logout");
    releaseCommit?.();
    expect(await login).toMatchObject({ name: "AbortError" });
    await logout;
    expect(cookie).toBe("");
    expect(getAuthToken()).toBeNull();
    expect(calls.at(-1)).toBe("/api/v2/users/logout");
  } finally {
    releaseCommit?.();
    expireAuthSession();
    globalThis.fetch = originalFetch;
  }
});

test("bootstrapAuth recovers a browser session through the refresh cookie", async () => {
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  // SAFETY: the mock's handling mirrors the backend contract for this test.
  globalThis.fetch = (async (input: string | URL | Request): Promise<Response> => {
    const url = requestUrl(input);
    calls.push(url);
    if (url.endsWith("/users/refresh")) {
      return Response.json({
        data: {
          attributes: {
            token: "bootstrapped-access",
            "expired-at": new Date(Date.now() + 60_000).toISOString(),
          },
        },
      });
    }
    throw new Error(`Unexpected request: ${url}`);
  }) as typeof fetch;

  try {
    expireAuthSession();
    expect(await bootstrapAuth()).toBe("bootstrapped-access");
    expect(calls).toEqual(["/api/v2/users/refresh"]);
    expect(getAuthToken()).toBe("bootstrapped-access");
    expect(isRefreshableSession()).toBe(true);
    // A second bootstrap reuses the in-memory token without another refresh.
    expect(await bootstrapAuth()).toBe("bootstrapped-access");
    expect(calls).toHaveLength(1);
  } finally {
    globalThis.fetch = originalFetch;
    expireAuthSession();
  }
});

// Regression: 2eb50d4
test.each([
  { refreshable: true, offset: 60_000 },
  { refreshable: false, offset: 60_000 },
  { refreshable: true, offset: -60_000 },
  { refreshable: false, offset: -60_000 },
])("bootstrapAuth purges legacy tokens (refreshable=$refreshable, expiry=$offset)", async ({ refreshable, offset }) => {
  const originalFetch = globalThis.fetch;
  let refreshed = 0;
  // SAFETY: the mock's handling mirrors the backend contract for this test.
  globalThis.fetch = (async (input: string | URL | Request): Promise<Response> => {
    const url = requestUrl(input);
    if (url.endsWith("/users/refresh")) {
      refreshed += 1;
      return Response.json({ errors: [{ status: "401", title: "Unauthorized" }] }, { status: 401 });
    }
    throw new Error(`Unexpected request: ${url}`);
  }) as typeof fetch;

  try {
    expireAuthSession();
    localStorage.setItem("tfe_token", "legacy-token");
    localStorage.setItem("tfe_refreshable_session", String(refreshable));
    localStorage.setItem("tfe_token_expires_at", String(Date.now() + offset));
    // Legacy tokens are no longer adopted; bootstrap goes to the refresh
    // cookie and the stale tfe_token keys are purged without being used.
    expect(await bootstrapAuth()).toBeNull();
    expect(getAuthToken()).toBeNull();
    expect(localStorage.getItem("tfe_token")).toBeNull();
    expect(localStorage.getItem("tfe_token_expires_at")).toBeNull();
    expect(localStorage.getItem("tfe_refreshable_session")).toBeNull();
    expect(refreshed).toBe(1);
  } finally {
    globalThis.fetch = originalFetch;
    expireAuthSession();
    localStorage.removeItem("tfe_token");
    localStorage.removeItem("tfe_token_expires_at");
    localStorage.removeItem("tfe_refreshable_session");
  }
});

test("bootstrapAuth returns null when no refresh session exists", async () => {
  const originalFetch = globalThis.fetch;
  let refreshed = 0;
  // SAFETY: the mock's handling mirrors the backend contract for this test.
  globalThis.fetch = (async (input: string | URL | Request): Promise<Response> => {
    const url = requestUrl(input);
    if (url.endsWith("/users/refresh")) {
      refreshed += 1;
      return Response.json({ errors: [{ status: "401", title: "Unauthorized" }] }, { status: 401 });
    }
    throw new Error(`Unexpected request: ${url}`);
  }) as typeof fetch;

  try {
    expireAuthSession();
    expect(await bootstrapAuth()).toBeNull();
    expect(getAuthToken()).toBeNull();
    expect(refreshed).toBe(1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("extractFieldErrors maps JSON:API source.pointer entries to fields (26.9)", () => {
  // SAFETY: the fixture entries match the JSON:API error document shape.
  const rawErrors = [
    {
      status: "422",
      title: "Unprocessable Entity",
      detail: "Name is required",
      source: { pointer: "/data/attributes/name" },
    },
    {
      status: "422",
      title: "Unprocessable Entity",
      detail: "URL must be valid",
      source: { pointer: "/data/attributes/url" },
    },
    // An entry with a pointer and detail is surfaced regardless of status
    { status: "404", title: "Not Found", detail: "gone", source: { pointer: "/data/attributes/repo" } },
    // No pointer - the generic title/detail path carries it, not field errors
    { status: "422", title: "X", detail: "no-pointer" },
  ] as JsonObject[];

  expect(extractFieldErrors(rawErrors)).toEqual({
    name: "Name is required",
    url: "URL must be valid",
    repo: "gone",
  });
});

test("extractFieldErrors ignores malformed pointers and empty details", () => {
  // SAFETY: the fixture entries match the JSON:API error document shape.
  expect(
    extractFieldErrors([
      { detail: "d", source: { pointer: "/data/attributes/ok" } },
      { detail: "", source: { pointer: "/data/attributes/empty" } },
      { detail: "no pointer" },
    ] as JsonObject[]),
  ).toEqual({ ok: "d" });
});

test("fetchApi surfaces field-level 422 details on ApiError", async () => {
  const originalFetch = globalThis.fetch;
  // SAFETY: the mock's handling mirrors the backend contract for this test.
  globalThis.fetch = (async (): Promise<Response> =>
    new Response(
      JSON.stringify({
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
      }),
      { status: 422, headers: { "Content-Type": "application/vnd.api+json" } },
    )) as unknown as typeof fetch;

  try {
    setAuthToken("tk", Date.now() + 60_000);
    // SAFETY: the endpoint contract returns the JSON:API envelope with this data shape.
    const caught = (await fetchApi("/notification-configurations").catch((e: unknown) => e)) as ApiError;
    expect(caught).toBeInstanceOf(ApiError);
    expect(caught.status).toBe(422);
    expect(caught.message).toBe("Name is required");
    expect(caught.fieldErrors).toEqual({ name: "Name is required", url: "Bad URL" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("normalizes stable error codes and request references for UI diagnostics", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (): Promise<Response> =>
    new Response(
      JSON.stringify({
        errors: [{ status: "409", code: "STATE_SERIAL_CONFLICT", detail: "State changed before promotion" }],
      }),
      {
        status: 409,
        headers: { "Content-Type": "application/vnd.api+json", "X-Request-Id": "req-state-123" },
      },
    )) as unknown as typeof fetch;
  try {
    let failure: unknown;
    try {
      await fetchApi("/state-versions/sv-1/actions/rollback", { method: "POST" });
    } catch (error: unknown) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(ApiError);
    expect((failure as ApiError).code).toBe("STATE_SERIAL_CONFLICT");
    expect((failure as ApiError).requestId).toBe("req-state-123");
    expect((failure as ApiError).status).toBe(409);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// Regression: fe33401
test("workspace retry eligibility follows the path independently of query parameters", async () => {
  const originalFetch = globalThis.fetch;
  const refresh = "/api/v2/users/refresh";
  try {
    for (const [path, firstStatus, shouldRefresh] of [
      ["readme", 404, false],
      ["readme", 401, true],
      ["runs?page[size]=1", 404, true],
      ["resources", 404, true],
      ["resources?filter%5Bname%5D=app%20west&include=workspace", 404, true],
      ["vars?source=/readme", 404, true],
      ["readme?source=/vars", 404, false],
    ] as const) {
      const endpoint = `/workspaces/ws-test/${path}`;
      const url = `/api/v2${endpoint}`;
      const requests: string[] = [];
      setAuthToken("current-access", Date.now() + 60_000, true);
      globalThis.fetch = (async (input): Promise<Response> => {
        requests.push(requestUrl(input));
        if (requestUrl(input) === refresh) return Response.json({ data: { attributes: { token: "new-access" } } });
        if (requests.length === 1) return Response.json({ errors: [] }, { status: firstStatus });
        return Response.json({ data: [] });
      }) as typeof fetch;
      const result = await fetchApi(endpoint).catch((error: unknown): unknown => error);
      expect(requests).toEqual(shouldRefresh ? [url, refresh, url] : [url]);
      expect(getAuthToken()).toBe(shouldRefresh ? "new-access" : "current-access");
      if (shouldRefresh) expect(result).toEqual({ data: [] });
      else expect(result).toMatchObject({ status: 404 });
    }
  } finally {
    globalThis.fetch = originalFetch;
    setAuthToken("");
  }
});

test("workspace 404 refresh recovery never replays mutations", async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const method of ["POST", "PATCH", "DELETE"]) {
      setAuthToken("current-access", Date.now() + 60_000, true);
      const calls: string[] = [];
      globalThis.fetch = (async (input): Promise<Response> => {
        calls.push(requestUrl(input));
        return Response.json({ errors: [{ status: "404", title: "Not Found" }] }, { status: 404 });
      }) as typeof fetch;
      let failure: unknown;
      try {
        await fetchApi("/workspaces/ws-test/vars", { method });
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(ApiError);
      expect(calls).toEqual(["/api/v2/workspaces/ws-test/vars"]);
    }
  } finally {
    globalThis.fetch = originalFetch;
    setAuthToken("");
  }
});

test("raw downloads preserve JSON bytes and use the authenticated API error path", async () => {
  const originalFetch = globalThis.fetch;
  const bytes = '{  "large": 123456789012345678901234567890, "label": "☃" }\n';
  try {
    setAuthToken("download-token");
    globalThis.fetch = (async (_input: string | URL | Request, options?: RequestInit): Promise<Response> => {
      expect(new Headers(options?.headers).get("Authorization")).toBe("Bearer download-token");
      return new Response(bytes, { headers: { "Content-Type": "application/json" } });
    }) as unknown as typeof fetch;
    const blob = await fetchApiBlob("/state-versions/sv-1/download");
    expect(await blob.text()).toBe(bytes);
    globalThis.fetch = (async (): Promise<Response> =>
      new Response(JSON.stringify({ errors: [{ detail: "State download is unavailable" }] }), {
        status: 422,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;
    let failure: unknown;
    try {
      await fetchApiBlob("/state-versions/sv-1/download");
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(ApiError);
    expect((failure as Error).message).toBe("State download is unavailable");
  } finally {
    setAuthToken("");
    globalThis.fetch = originalFetch;
  }
});

test("explicit traversal enforces its record budget and stops after cancellation or an authorization failure", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  const controller = new AbortController();
  try {
    globalThis.fetch = (async () => {
      calls++;
      return Response.json({ data: [{ id: "a" }, { id: "b" }], meta: { pagination: { "next-page": 2 } } });
    }) as unknown as typeof fetch;
    expect(
      await fetchAllApiPages("/items", undefined, { maxRecords: 1 }).catch((error: unknown): unknown => error),
    ).toMatchObject({ message: expect.stringContaining("exceeds 1 records") });
    expect(calls).toBe(1);
    expect(
      await fetchAllApiPages("/items", controller.signal, {
        onProgress: () => {
          controller.abort();
        },
      }).catch((error: unknown): unknown => error),
    ).toBeInstanceOf(Error);
    expect(calls).toBe(2);
    const seen: number[] = [];
    globalThis.fetch = (async () => {
      calls++;
      return calls === 3
        ? Response.json({ data: [{ id: "a" }], meta: { pagination: { "next-page": 2 } } })
        : Response.json({ errors: [{ detail: "Permission revoked" }] }, { status: 403 });
    }) as unknown as typeof fetch;
    expect(
      await fetchAllApiPages("/items", undefined, {
        onProgress: (count) => {
          seen.push(count);
        },
      }).catch((error: unknown): unknown => error),
    ).toMatchObject({ message: expect.stringContaining("Permission revoked") });
    expect(calls).toBe(4);
    expect(seen).toEqual([1]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("explicit traversal retries throttled pages without duplication and bounds maintenance retries", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  try {
    globalThis.fetch = (async (): Promise<Response> => {
      calls++;
      return calls === 1
        ? new Response("{}", { status: 429, headers: { "Retry-After": "0" } })
        : Response.json({ data: [{ id: "one" }] });
    }) as unknown as typeof fetch;
    expect(await fetchAllApiPages("/workspaces")).toEqual([{ id: "one" }]);
    expect(calls).toBe(2);
    calls = 0;
    globalThis.fetch = (async (): Promise<Response> => {
      calls++;
      return new Response("{}", { status: 503, headers: { "Retry-After": "0" } });
    }) as unknown as typeof fetch;
    expect(await fetchAllApiPages("/workspaces").catch((error: unknown): unknown => error)).toBeInstanceOf(ApiError);
    expect(calls).toBe(4);
    calls = 0;
    globalThis.fetch = (async (): Promise<Response> => {
      calls++;
      return new Response("{}", { status: 429, headers: { "Retry-After": "120" } });
    }) as unknown as typeof fetch;
    expect(await fetchAllApiPages("/workspaces").catch((error: unknown): unknown => error)).toBeInstanceOf(ApiError);
    expect(calls).toBe(1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
