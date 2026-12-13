import { expect, setSystemTime, test } from "bun:test";
import { eq } from "drizzle-orm";
import { app } from "../../src/app";
import { db } from "../../src/db";
import { users } from "../../src/db/schema";
import { generateTotpCode } from "../../src/lib/totp";

const origin = "http://localhost";
const redirectUri = "http://localhost:10000/login";
const password = "Sup3rS3cret!pass";
const verifier = "1yQ_5r6WfSi0vYjM2iB8YJn3k4v5x6z7w8a9b0c1d2e3f4g5h6i7j8";
const authorization = new URLSearchParams({
  response_type: "code",
  client_id: "terraform-cli",
  code_challenge: "Dp9vmwEa1tgqNwqxEUYnh-u6ZyVojZJx8h9f6xhE18A",
  code_challenge_method: "S256",
  redirect_uri: redirectUri,
  state: "st-12345",
});

function cookie(response: Response, name: string): string {
  const value = response.headers.getSetCookie().find((part) => part.startsWith(`${name}=`));
  if (!value) throw new Error(`Missing ${name} cookie`);
  return value.split(";", 1)[0]!;
}

function post(path: string, attributes: Record<string, unknown>, token?: string) {
  return app.handle(
    new Request(`${origin}/api/v2/${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/vnd.api+json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ data: { ...(path === "users" ? { type: "users" } : {}), attributes } }),
    }),
  );
}

async function signIn(username: string) {
  const response = await post("users/login", { username, password, "browser-session": true });
  expect(response.status).toBe(200);
  return response;
}

async function register(username: string) {
  const registered = await post("users", { username, password, email: `${username}@example.test` });
  expect(registered.status).toBe(201);
  return (await registered.json()).data.id as string;
}

async function authorize(session?: string, site?: string) {
  const response = await app.handle(
    new Request(`${origin}/oauth/authorization?${authorization}`, {
      headers: {
        ...(session ? { Cookie: session } : {}),
        ...(site ? { "Sec-Fetch-Site": site } : {}),
      },
    }),
  );
  expect(response.status).toBe(302);
  return response;
}

function pendingLogin(response: Response) {
  const location = response.headers.get("Location") ?? "";
  expect(location).toStartWith("/login?oauth_state=");
  const state = new URL(location, origin).searchParams.get("oauth_state");
  expect(state).toBeTruthy();
  const stateCookie = cookie(response, "terraform_oauth_state");
  expect(stateCookie).toBe(`terraform_oauth_state=${state}`);
  expect(response.headers.get("Set-Cookie")?.toLowerCase()).toContain("httponly");
  return (session?: string) =>
    app.handle(
      new Request(`${origin}/oauth/authorization/complete?oauth_state=${state}`, {
        headers: { Cookie: session ? `${stateCookie}; ${session}` : stateCookie },
      }),
    );
}

async function exchangeCode(response: Response, userId: string) {
  expect(response.status).toBe(302);
  const callback = new URL(response.headers.get("Location") ?? "");
  expect(callback.host).toBe("localhost:10000");
  expect(callback.pathname).toBe("/login");
  expect(callback.searchParams.get("state")).toBe("st-12345");
  const code = callback.searchParams.get("code") ?? "";
  expect(code).not.toBe("");
  const exchange = await app.handle(
    new Request(`${origin}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        redirect_uri: redirectUri,
        client_id: "terraform-cli",
      }).toString(),
    }),
  );
  expect(exchange.status).toBe(200);
  const result = await exchange.json();
  expect(result.token_type.toLowerCase()).toBe("bearer");
  expect(result.access_token).toMatch(/^user-[A-Za-z0-9_-]{43}$/);
  const account = await app.handle(
    new Request(`${origin}/api/v2/account/details`, { headers: { Authorization: `Bearer ${result.access_token}` } }),
  );
  expect(account.status).toBe(200);
  expect((await account.json()).data.id).toBe(userId);
}

test("login.v1 discovers the CLI endpoints, resumes after sign-in and reuses a valid browser session", async () => {
  const discovery = await app.handle(new Request(`${origin}/.well-known/terraform.json`));
  expect(discovery.status).toBe(200);
  expect((await discovery.json())["login.v1"]).toMatchObject({ authz: "/oauth/authorization", token: "/oauth/token" });

  const complete = pendingLogin(await authorize());
  const anonymous = await complete();
  expect(anonymous.status).toBe(302);
  expect(anonymous.headers.get("Location")).toBe("/login");

  const username = `tfuser-${crypto.randomUUID()}`;
  const userId = await register(username);
  try {
    const session = cookie(await signIn(username), "terrence_refresh");
    await exchangeCode(await complete(session), userId);
    await exchangeCode(await authorize(session, "none"), userId);
  } finally {
    await db.delete(users).where(eq(users.id, userId));
  }
});

// Regression: 19825f1 5c1c054
test("login.v1 requires MFA per browser session for both resumed and direct authorization", async () => {
  const username = `tfmfa-${crypto.randomUUID()}`;
  const userId = await register(username);
  try {
    const initial = await signIn(username);
    const oldSession = cookie(initial, "terrence_refresh");
    const token = (await initial.json()).data.attributes.token;
    // Enroll through the API without sending the old browser's session cookie.
    const enrollment = await post("account/mfa/enroll", { "current-password": password }, token);
    expect(enrollment.status).toBe(200);
    const secret = (await enrollment.json()).data.attributes.secret;
    const start = Date.now();
    setSystemTime(start);
    const verification = await post("account/mfa/verify", { code: generateTotpCode(secret) }, token);
    expect(verification.status).toBe(200);

    const complete = pendingLogin(await authorize(oldSession));
    const denied = await complete(oldSession);
    expect(denied.status).toBe(400);
    expect(await denied.text()).toBe("Multi-factor authentication required. Please run 'terraform login' again.");

    setSystemTime(start + 30_000);
    const login = await signIn(username);
    const attrs = (await login.json()).data.attributes;
    expect(attrs["mfa-required"]).toBe(true);
    expect(attrs["mfa-challenge-token"]).toBeTruthy();
    const verified = await post("users/login/mfa", {
      "challenge-token": attrs["mfa-challenge-token"],
      code: generateTotpCode(secret),
      "browser-session": true,
    });
    expect(verified.status).toBe(200);
    const session = cookie(verified, "terrence_refresh");
    await exchangeCode(await complete(session), userId);

    // Exhaust the supported navigation contexts for both sessions on the same account.
    for (const site of ["same-origin", "same-site", "none"]) {
      const resume = pendingLogin(await authorize(oldSession, site));
      await exchangeCode(await resume(session), userId);
      await exchangeCode(await authorize(session, site), userId);
    }
  } finally {
    setSystemTime();
    await db.delete(users).where(eq(users.id, userId));
  }
});
