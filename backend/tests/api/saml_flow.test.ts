import { createHash, createSign } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { and, eq, inArray, like } from "drizzle-orm";
import { app } from "../../src/app";
import { db } from "../../src/db";
import { clearSsoChallenges } from "../../src/lib/sso-challenges";
import { invalidateSettingsCache } from "../../src/lib/settings";
import {
  adminSettings,
  apiTokens,
  organizationMemberships,
  organizations,
  samlSettings,
  teamMemberships,
  teams,
  users,
} from "../../src/db/schema";
import {
  ACS_URL,
  ATTR_EMAIL,
  ATTR_GROUPS,
  ATTR_SITE_ADMIN,
  ATTR_USERNAME,
  ENTITY_ID,
  IDP_CERT,
  IDP_KEY,
  IDP_ENTITY_ID,
  IDP_OLD_CERT,
  IDP_OLD_KEY,
  buildSignedLogoutRequest,
  buildSignedSamlResponse,
  inflateAndDecode,
  samlAcsRequest,
  type SamlResponseOptions,
} from "./saml_helpers";

describe("SAML SSO flow", () => {
  const suffix = crypto.randomUUID();
  const adminId = `usr-samlflow-admin-${suffix}`;
  const orgUserId = `usr-samlflow-local-${suffix}`;
  const orgId = `org-samlflow-${suffix}`;
  const orgName = `samlflow-${suffix}`;
  const adminToken = `samlflow-admin-${suffix}`;
  let originalSaml: typeof samlSettings.$inferSelect | undefined;
  let originalSamlLink: typeof adminSettings.$inferSelect | undefined;

  const request = (method: string, path: string, token?: string, body?: unknown): Promise<Response> =>
    app.handle(
      new Request(`https://terrence.test${path}`, {
        method,
        headers: {
          ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
          ...(body === undefined ? {} : { "Content-Type": "application/vnd.api+json" }),
        },
        body: body === undefined ? null : JSON.stringify(body),
      }),
    );

  const cookieValue = (response: Response, name: string): string => {
    const prefix = `${name}=`;
    const pair = response.headers
      .getSetCookie()
      .map((value): string => value.split(";")[0] ?? "")
      .find((value): boolean => value.startsWith(prefix));
    return pair?.slice(prefix.length) ?? "";
  };

  const beginSamlLogin = async (
    relayState?: string,
    authHeaders: Record<string, string> = {},
  ): Promise<{ requestId: string; state: string }> => {
    const auth = await app.handle(
      new Request(
        `https://terrence.test/users/saml/auth${relayState === undefined ? "" : `?RelayState=${encodeURIComponent(relayState)}`}`,
        {
          headers: authHeaders,
        },
      ),
    );
    const location = new URL(auth.headers.get("Location") ?? "");
    const state = cookieValue(auth, "terrence_saml_state");
    if (state === "") throw new Error("SAML auth response has no state cookie");
    const requestId = /\bID="([^"]+)"/.exec(inflateAndDecode(location.searchParams.get("SAMLRequest") ?? ""))?.[1];
    if (requestId === undefined) throw new Error("SAML AuthnRequest has no ID");
    return { requestId, state };
  };

  const validAcs = async (
    options: SamlResponseOptions = {},
    relayState?: string,
    authHeaders: Record<string, string> = {},
    acsHeaders: Record<string, string> = authHeaders,
  ): Promise<Response> => {
    const { requestId, state } = await beginSamlLogin(relayState, authHeaders);
    const response = buildSignedSamlResponse({ ...options, inResponseTo: requestId });
    return app.handle(samlAcsRequest(response, relayState, { ...acsHeaders, Cookie: `terrence_saml_state=${state}` }));
  };

  beforeAll(async () => {
    originalSaml = await db.query.samlSettings.findFirst({ where: eq(samlSettings.id, "saml") });
    originalSamlLink = await db.query.adminSettings.findFirst({ where: eq(adminSettings.id, "saml") });
    await db.insert(users).values([
      { id: adminId, username: adminId, passwordHash: "unused", isSiteAdmin: true },
      // Local account used for conflict/link tests.
      { id: orgUserId, username: `local-${suffix}`, email: "conflict@example.com", passwordHash: "unused" },
    ]);
    await db
      .insert(organizations)
      .values({ id: orgId, name: orgName, samlEnabled: true, ownersTeamSamlRoleId: "admins" });
    await db.insert(teams).values({ id: `team-dev-${suffix}`, orgId, name: "developers", ssoTeamId: "developers" });
    await db.insert(apiTokens).values({
      id: `api-samlflow-${suffix}`,
      token: createHash("sha256").update(adminToken).digest("hex"),
      userId: adminId,
    });
    const samlValues = {
      id: "saml",
      enabled: true,
      debug: true,
      idpCert: IDP_CERT,
      idpEntityId: IDP_ENTITY_ID,
      ssoEndpointUrl: "https://idp.example.test/sso",
      sloEndpointUrl: "https://idp.example.test/slo",
      attrUsername: ATTR_USERNAME,
      attrEmail: ATTR_EMAIL,
      attrGroups: ATTR_GROUPS,
      attrSiteAdmin: ATTR_SITE_ADMIN,
      siteAdminRole: "site-admins",
      ssoApiTokenSessionTimeout: 3600,
      updatedAt: Date.now(),
    };
    const { id: _samlId, ...samlUpdate } = samlValues;
    // Upsert so a row left behind by a crashed parallel suite cannot fail the
    // whole file's setup.
    await db.insert(samlSettings).values(samlValues).onConflictDoUpdate({ target: samlSettings.id, set: samlUpdate });
    await db
      .insert(adminSettings)
      .values({ id: "saml", values: { "link-by-email": true }, updatedAt: Date.now() })
      .onConflictDoUpdate({
        target: adminSettings.id,
        set: { values: { "link-by-email": true }, updatedAt: Date.now() },
      });
    invalidateSettingsCache();
  });

  afterAll(async () => {
    await clearSsoChallenges("saml-authn");
    await clearSsoChallenges("saml-assertion");
    await clearSsoChallenges("saml-logout");
    const provisioned = await db.query.users.findMany({
      where: like(users.username, `%-${suffix}`),
    });
    const ids = [adminId, orgUserId, ...provisioned.map((row): string => row.id)];
    await db.delete(samlSettings).where(eq(samlSettings.id, "saml"));
    if (originalSaml !== undefined) await db.insert(samlSettings).values(originalSaml);
    if (originalSamlLink === undefined) {
      await db.delete(adminSettings).where(eq(adminSettings.id, "saml"));
    } else {
      await db
        .update(adminSettings)
        .set({ values: originalSamlLink.values, updatedAt: Date.now() })
        .where(eq(adminSettings.id, "saml"));
    }
    invalidateSettingsCache();
    await db.delete(apiTokens).where(inArray(apiTokens.userId, ids));
    // Delete team memberships by organization, not by user or by a single
    // team ID, so group-mapped rows cannot remain and trip the FK on teams.
    const orgTeams = await db.query.teams.findMany({ where: eq(teams.orgId, orgId) });
    if (orgTeams.length > 0) {
      await db.delete(teamMemberships).where(
        inArray(
          teamMemberships.teamId,
          orgTeams.map((row): string => row.id),
        ),
      );
    }
    await db.delete(teams).where(eq(teams.orgId, orgId));
    await db.delete(organizationMemberships).where(eq(organizationMemberships.orgId, orgId));
    await db.delete(organizations).where(eq(organizations.id, orgId));
    await db.delete(users).where(inArray(users.id, ids));
  });

  test("exposes SP metadata with the ACS URL and entity ID", async () => {
    const response = await app.handle(new Request("https://terrence.test/users/saml/metadata"));
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("application/xml");
    const body = await response.text();
    expect(body).toContain(ENTITY_ID);
    expect(body).toContain(ACS_URL);
    expect(body).toContain("SingleLogoutService");
  });

  test("redirects SP-initiated auth to the IdP over the HTTP-Redirect binding", async () => {
    const response = await app.handle(new Request("https://terrence.test/users/saml/auth?RelayState=api"));
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("Location") ?? "");
    expect(location.origin + location.pathname).toBe("https://idp.example.test/sso");
    expect(location.searchParams.has("SAMLRequest")).toBeTrue();
    const authnRequest = inflateAndDecode(location.searchParams.get("SAMLRequest") ?? "");
    // The AuthnRequest must target the IdP SSO endpoint, not an empty
    // Destination — strict IdPs reject requests with a missing/mismatched one.
    expect(authnRequest).toContain(`Destination="https://idp.example.test/sso"`);
    expect(authnRequest).toContain(`ProtocolBinding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST"`);
    expect(location.searchParams.get("RelayState")).toBe("api");
    const stateCookie = response.headers
      .getSetCookie()
      .find((value): boolean => value.startsWith("terrence_saml_state="));
    expect(stateCookie).toContain("HttpOnly");
    expect(stateCookie).toContain("SameSite=None");
    expect(stateCookie).toContain("Secure");
  });

  test("rejects browser SAML redirects over plain HTTP", async () => {
    const response = await app.handle(new Request("http://terrence.test/users/saml/auth"));
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("HTTPS");
    expect(
      response.headers.getSetCookie().some((value): boolean => value.startsWith("terrence_saml_state=")),
    ).toBeFalse();
  });

  test("returns 404 for the auth endpoint when SAML is disabled", async () => {
    const disabled = await request("PATCH", "/api/v2/admin/saml-settings", adminToken, {
      data: { type: "saml-settings", attributes: { enabled: false } },
    });
    expect(disabled.status).toBe(200);
    try {
      const response = await app.handle(new Request("https://terrence.test/users/saml/auth"));
      expect(response.status).toBe(404);
    } finally {
      const restored = await request("PATCH", "/api/v2/admin/saml-settings", adminToken, {
        data: { type: "saml-settings", attributes: { enabled: true } },
      });
      expect(restored.status).toBe(200);
    }
  });

  test("authenticates using a managed IdP certificate without a legacy primary", async () => {
    const certificatePath = "/api/v2/admin/saml-settings/idp-certificates";
    // Remove legacy trust first, then install the certificate using the provider API.
    await db.update(samlSettings).set({ idpCert: null, oldIdpCert: null }).where(eq(samlSettings.id, "saml"));
    let certificateId: string | undefined;
    try {
      const created = await request("POST", certificatePath, adminToken, {
        data: { type: "saml-idp-certificates", attributes: { "display-name": "managed login", cert: IDP_CERT } },
      });
      expect(created.status).toBe(201);
      certificateId = (await created.json()).data.id;
      const username = `managed-saml-${suffix}`;
      const response = await validAcs({ username, email: `${username}@example.com` });
      expect(response.status).toBe(200);
      const logout = await app.handle(
        new Request("https://terrence.test/users/saml/logout", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ SAMLRequest: buildSignedLogoutRequest(username) }).toString(),
        }),
      );
      expect(logout.status).toBe(302);
    } finally {
      await db.update(samlSettings).set({ idpCert: IDP_CERT, oldIdpCert: null }).where(eq(samlSettings.id, "saml"));
      if (certificateId)
        expect((await request("DELETE", `${certificatePath}/${certificateId}`, adminToken)).status).toBe(204);
    }
  });

  test("rejects an assertion delivered to a browser that did not start the flow", async () => {
    const { requestId: firstRequestId, state: firstState } = await beginSamlLogin();
    const { state: secondState } = await beginSamlLogin();
    const username = `csrf-${suffix}`;
    const assertion = buildSignedSamlResponse({
      username,
      email: `${username}@example.com`,
      inResponseTo: firstRequestId,
    });
    // Regression: 144e6d8
    // A different pending flow must neither provision nor consume the
    // original assertion, regardless of unrelated cookies in the request.
    const browserState = `terrence_saml_state=${secondState}`;
    const cookies = [browserState, "theme=blue", "lang=en"];
    await fc.assert(
      fc.asyncProperty(fc.shuffledSubarray(cookies, { minLength: cookies.length }), async (parts) => {
        const mismatched = await app.handle(samlAcsRequest(assertion, undefined, { Cookie: parts.join("; ") }));
        expect(mismatched.status).toBe(400);
        expect(await mismatched.text()).toContain("browser");
        expect(await db.query.users.findFirst({ where: eq(users.username, username) })).toBeUndefined();
      }),
      { seed: 0x144e6d8, numRuns: 5, examples: [[[browserState]]] },
    );

    const matched = await app.handle(
      samlAcsRequest(assertion, undefined, {
        Cookie: `terrence_saml_state=${firstState}`,
      }),
    );
    expect(matched.status).toBe(200);
    expect(await matched.text()).toContain("You are signed in");
    expect(await db.query.users.findFirst({ where: eq(users.username, username) })).not.toBeUndefined();
  });

  test("fails closed instead of deriving SAML trust URLs from Host in production", async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    const previousPublicUrl = process.env["PUBLIC_URL"];
    try {
      process.env.NODE_ENV = "production";
      delete process.env["PUBLIC_URL"];
      const response = await app.handle(new Request("https://spoofed.example.test/users/saml/auth"));
      expect(response.status).toBe(421);
      expect(response.headers.get("set-cookie")).toBeNull();
    } finally {
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
      if (previousPublicUrl === undefined) delete process.env["PUBLIC_URL"];
      else process.env["PUBLIC_URL"] = previousPublicUrl;
    }
  });

  test("accepts a valid signed response, provisions a user, and issues a browser session", async () => {
    const response = await validAcs({
      username: `alice-${suffix}`,
      email: `alice-${suffix}@example.com`,
    });
    expect(response.status).toBe(200);
    expect(response.headers.has("Set-Cookie")).toBe(true);
    expect(
      response.headers.getSetCookie().some((value): boolean => value.startsWith("terrence_saml_state=;")),
    ).toBeTrue();
    expect(await response.text()).toContain("You are signed in");

    const created = await db.query.users.findFirst({
      where: eq(users.username, `alice-${suffix}`),
    });
    expect(created).not.toBeUndefined();
    expect(created?.ssoProvider).toBe("saml");
    expect(created?.ssoSubject).toBe(`alice-${suffix}`);

    // The issued browser session is usable.
    const refreshToken = cookieValue(response, "terrence_refresh");
    const refreshResponse = await app.handle(
      new Request("https://terrence.test/api/v2/users/refresh", {
        method: "POST",
        headers: { Cookie: `terrence_refresh=${refreshToken}` },
      }),
    );
    expect(refreshResponse.status).toBe(200);
    const session = (await refreshResponse.json()) as { data: { attributes: { token: string } } };
    expect(session.data.attributes.token).toMatch(/^user-/);
  });

  // Regression: 9d95ef0
  test("rejects malformed SAML XML without issuing a session or consuming the login", async () => {
    const { requestId, state } = await beginSamlLogin();
    const username = `xml-${suffix}`;
    const signed = buildSignedSamlResponse({ username, email: `${username}@example.com`, inResponseTo: requestId });
    const xml = Buffer.from(signed, "base64").toString("utf8").trimEnd();
    const submit = (value: string) =>
      app.handle(samlAcsRequest(value, undefined, { Cookie: `terrence_saml_state=${state}` }));
    const rejectXml = async (broken: string) => {
      const response = await submit(Buffer.from(broken).toString("base64"));
      expect(response.status).toBe(400);
      expect(await response.text()).toContain("could not be parsed");
      expect(cookieValue(response, "terrence_refresh")).toBe("");
      expect(await db.query.users.findFirst({ where: eq(users.username, username) })).toBeUndefined();
    };
    await rejectXml(xml.replaceAll("samlp:Response", "samlp:LogoutResponse"));
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: xml.length - 1 }), async (end) => rejectXml(xml.slice(0, end))),
      { seed: 0x9d95ef0, numRuns: 8, examples: [[1], [xml.length - 1]] },
    );
    const valid = await submit(signed);
    expect(valid.status).toBe(200);
    expect(cookieValue(valid, "terrence_refresh")).not.toBe("");
  });

  test("rejects a replayed assertion", async () => {
    const { requestId, state } = await beginSamlLogin();
    const assertionId = `_replay_${suffix}`;
    const assertion = buildSignedSamlResponse({
      username: `replay-${suffix}`,
      email: `replay-${suffix}@example.com`,
      inResponseTo: requestId,
      assertionId,
    });
    const first = await app.handle(samlAcsRequest(assertion, undefined, { Cookie: `terrence_saml_state=${state}` }));
    expect(first.status).toBe(200);
    const { requestId: secondRequestId, state: secondState } = await beginSamlLogin();
    const replayAssertion = buildSignedSamlResponse({
      username: `replay-${suffix}`,
      email: `replay-${suffix}@example.com`,
      inResponseTo: secondRequestId,
      assertionId,
    });
    const replay = await app.handle(
      samlAcsRequest(replayAssertion, undefined, { Cookie: `terrence_saml_state=${secondState}` }),
    );
    expect(replay.status).toBe(400);
    expect(await replay.text()).toContain("already been used");
  });

  test("rejects an unsigned second assertion", async () => {
    const signed = buildSignedSamlResponse({
      username: `wrapped-${suffix}`,
      email: `wrapped-${suffix}@example.com`,
      inResponseTo: "_not-used",
    });
    const xml = Buffer.from(signed, "base64")
      .toString("utf8")
      .replace("</samlp:Response>", '<saml:Assertion ID="_unsigned" Version="2.0"></saml:Assertion></samlp:Response>');
    const response = await app.handle(samlAcsRequest(Buffer.from(xml, "utf8").toString("base64")));
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("exactly one Assertion");
  });

  test("rejects a response-level signature instead of accepting an unsigned assertion", async () => {
    const response = await validAcs({
      username: `response-signature-${suffix}`,
      email: `response-signature-${suffix}@example.com`,
      signatureTarget: "response",
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("signature");
  });

  test("issues a short-lived API token for the CLI flow via RelayState", async () => {
    const response = await validAcs(
      { username: `cli-${suffix}`, email: `cli-${suffix}@example.com` },
      "api",
      { Accept: "application/json" },
      { Accept: "text/html" },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("application/vnd.api+json");
    const json = (await response.json()) as { data: { attributes: { token: string } } };
    expect(json.data.attributes.token).toMatch(/^user-/);
    const completedAt = Date.now();

    const user = await db.query.users.findFirst({ where: eq(users.username, `cli-${suffix}`) });
    expect(user).not.toBeUndefined();
    const tokenRow = await db.query.apiTokens.findFirst({
      where: and(eq(apiTokens.userId, user!.id), eq(apiTokens.description, "SSO login token")),
    });
    expect(tokenRow).not.toBeUndefined();
    expect(tokenRow!.expiresAt).not.toBeNull();
    expect(tokenRow!.expiresAt! - completedAt).toBeGreaterThan(3_500_000);
    expect(tokenRow!.expiresAt! - completedAt).toBeLessThanOrEqual(3_650_000);
  });

  test("does not render an API token when a browser supplies RelayState=api", async () => {
    const username = `browser-api-${suffix}`;
    const response = await validAcs({ username, email: `${username}@example.com` }, "api");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).not.toContain("sso-token");
    expect(html).toContain("/app");

    const user = await db.query.users.findFirst({ where: eq(users.username, username) });
    expect(user).not.toBeUndefined();
    const tokenRows = await db.query.apiTokens.findMany({
      where: and(eq(apiTokens.userId, user!.id), eq(apiTokens.description, "SSO login token")),
    });
    expect(tokenRows).toHaveLength(0);
  });

  test("does not render an API token when JSON is explicitly unacceptable", async () => {
    const username = `browser-api-q-zero-${suffix}`;
    const response = await validAcs(
      { username, email: `${username}@example.com` },
      "api",
      { Accept: "application/json;q=0" },
      { Accept: "application/json" },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("text/html");
    const html = await response.text();
    expect(html).not.toContain("sso-token");
    expect(html).toContain("/app");
  });

  test("returns JSON token when the AuthnRequest requests an API response", async () => {
    const response = await validAcs(
      { username: `json-${suffix}`, email: `json-${suffix}@example.com` },
      "cli",
      { Accept: "application/json" },
      { Accept: "text/html" },
    );
    expect(response.status).toBe(200);
    expect(
      response.headers.getSetCookie().some((value): boolean => value.startsWith("terrence_saml_state=;")),
    ).toBeTrue();
    const json = (await response.json()) as { data: { attributes: { token: string; "expired-at": string } } };
    expect(json.data.attributes.token).toMatch(/^user-/);
    expect(json.data.attributes["expired-at"]).toBeDefined();
  });

  test("links an existing local account by matching email", async () => {
    const response = await validAcs({
      username: `local-${suffix}`,
      email: "conflict@example.com",
    });
    expect(response.status).toBe(200);
    const linked = await db.query.users.findFirst({ where: eq(users.id, orgUserId) });
    expect(linked?.ssoProvider).toBe("saml");
    expect(linked?.ssoSubject).toBe(`local-${suffix}`);
    expect(linked?.username).toBe(`local-${suffix}`);
  });

  test("blocks provisioning when the username belongs to a different local account", async () => {
    await db.insert(users).values({
      id: `usr-samlflow-other-${suffix}`,
      username: `other-${suffix}`,
      email: `other-${suffix}@example.com`,
      passwordHash: "unused",
    });
    const response = await validAcs({
      username: `other-${suffix}`,
      email: `ssonew-${suffix}@example.com`,
    });
    expect(response.status).toBe(409);
    expect(await response.text()).toContain("already in use");
    const notTakenOver = await db.query.users.findFirst({ where: eq(users.email, `ssonew-${suffix}@example.com`) });
    expect(notTakenOver).toBeUndefined();
  });

  test("rejects an invalid signature", async () => {
    const response = await validAcs({
      username: `bad-sig-${suffix}`,
      email: `bad-sig-${suffix}@example.com`,
      privateKey: IDP_OLD_KEY,
      publicCert: IDP_OLD_CERT,
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("signature");
  });

  test("rejects an IdP logout signed by an unconfigured certificate", async () => {
    const response = await app.handle(
      new Request("https://terrence.test/users/saml/logout", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          SAMLRequest: buildSignedLogoutRequest(`wrong-cert-${suffix}`, {
            privateKey: IDP_OLD_KEY,
            publicCert: IDP_OLD_CERT,
          }),
        }).toString(),
      }),
    );
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("signature");
  });

  test("verifies with the previous certificate during rotation", async () => {
    // Current cert is the NEW one; responses signed with the OLD cert must
    // still verify because the old cert is retained during rotation.
    await db
      .update(samlSettings)
      .set({ idpCert: IDP_CERT, oldIdpCert: IDP_OLD_CERT, updatedAt: Date.now() })
      .where(eq(samlSettings.id, "saml"));
    try {
      const response = await validAcs({
        username: `rotate-${suffix}`,
        email: `rotate-${suffix}@example.com`,
        privateKey: IDP_OLD_KEY,
        publicCert: IDP_OLD_CERT,
      });
      expect(response.status).toBe(200);
    } finally {
      // Restore so later tests that sign with the old key still reject.
      await db.update(samlSettings).set({ oldIdpCert: null, updatedAt: Date.now() }).where(eq(samlSettings.id, "saml"));
    }
  });

  test("rejects an expired assertion", async () => {
    const minutesAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const response = await validAcs({
      username: `expired-${suffix}`,
      email: `expired-${suffix}@example.com`,
      notBefore: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
      notOnOrAfter: minutesAgo,
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("expired");
  });

  test("rejects an assertion for a different audience", async () => {
    const response = await validAcs({
      username: `aud-${suffix}`,
      email: `aud-${suffix}@example.com`,
      audience: "https://other.example.com/metadata",
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("audience");
  });

  test("rejects an unsolicited assertion without signed InResponseTo", async () => {
    const response = await app.handle(
      samlAcsRequest(
        buildSignedSamlResponse({
          username: `unsolicited-${suffix}`,
          email: `unsolicited-${suffix}@example.com`,
        }),
      ),
    );
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("confirmation");
  });

  test("requires explicit group mapping before admitting a user to an organization", async () => {
    const otherOrg = `org-unmapped-${suffix}`;
    const username = `unmapped-${suffix}`;
    await db.insert(organizations).values({ id: otherOrg, name: otherOrg, samlEnabled: true });
    await db.insert(teams).values({ id: otherOrg, orgId: otherOrg, name: "developers" });
    try {
      const response = await validAcs({ username, email: `${username}@example.com`, groups: ["developers"] });
      expect(response.status).toBe(200);
      const user = await db.query.users.findFirst({ where: eq(users.username, username) });
      expect(user).toBeDefined();
      expect(
        await db.query.organizationMemberships.findFirst({
          where: and(eq(organizationMemberships.orgId, otherOrg), eq(organizationMemberships.userId, user!.id)),
        }),
      ).toBeUndefined();
      expect(
        await db.query.teamMemberships.findFirst({
          where: and(eq(teamMemberships.teamId, otherOrg), eq(teamMemberships.userId, user!.id)),
        }),
      ).toBeUndefined();
      expect(
        await db.query.organizationMemberships.findFirst({
          where: and(eq(organizationMemberships.orgId, orgId), eq(organizationMemberships.userId, user!.id)),
        }),
      ).toBeDefined();
    } finally {
      await db.delete(organizations).where(eq(organizations.id, otherOrg));
    }
  });

  test("an empty group assertion creates no organization memberships", async () => {
    const username = `no-groups-${suffix}`;
    expect((await validAcs({ username, email: `${username}@example.com`, groups: [] })).status).toBe(200);
    const user = await db.query.users.findFirst({ where: eq(users.username, username) });
    expect(user).toBeDefined();
    expect(
      await db.query.organizationMemberships.findMany({ where: eq(organizationMemberships.userId, user!.id) }),
    ).toEqual([]);
  });

  test("maps groups to teams and the owners role", async () => {
    const response = await validAcs({
      username: `grouped-${suffix}`,
      email: `grouped-${suffix}@example.com`,
      groups: ["admins", "developers"],
    });
    expect(response.status).toBe(200);
    const grouped = await db.query.users.findFirst({ where: eq(users.username, `grouped-${suffix}`) });
    expect(grouped).not.toBeUndefined();
    const membership = await db.query.organizationMemberships.findFirst({
      where: and(eq(organizationMemberships.orgId, orgId), eq(organizationMemberships.userId, grouped!.id)),
    });
    expect(membership?.role).toBe("owner");
    const teamMembership = await db.query.teamMemberships.findFirst({
      where: and(eq(teamMemberships.teamId, `team-dev-${suffix}`), eq(teamMemberships.userId, grouped!.id)),
    });
    expect(teamMembership).not.toBeUndefined();
  });

  test("removes SAML-sourced memberships when a later login omits the groups attribute", async () => {
    const groupedUsername = `group-removal-${suffix}`;
    // First login maps the groups attribute to teams and the owners role.
    const first = await validAcs({
      username: groupedUsername,
      email: `${groupedUsername}@example.com`,
      groups: ["admins", "developers"],
    });
    expect(first.status).toBe(200);
    const grouped = await db.query.users.findFirst({ where: eq(users.username, groupedUsername) });
    expect(grouped).not.toBeUndefined();
    expect(
      await db.query.organizationMemberships.findFirst({
        where: and(eq(organizationMemberships.orgId, orgId), eq(organizationMemberships.userId, grouped!.id)),
      }),
    ).not.toBeUndefined();
    expect(
      await db.query.teamMemberships.findFirst({
        where: and(eq(teamMemberships.teamId, `team-dev-${suffix}`), eq(teamMemberships.userId, grouped!.id)),
      }),
    ).not.toBeUndefined();

    // Next login omits the groups attribute; the empty-group synchronization
    // prunes both SAML-sourced team and organization membership.
    const second = await validAcs({
      username: groupedUsername,
      email: `${groupedUsername}@example.com`,
    });
    expect(second.status).toBe(200);
    expect(
      await db.query.teamMemberships.findFirst({
        where: and(eq(teamMemberships.teamId, `team-dev-${suffix}`), eq(teamMemberships.userId, grouped!.id)),
      }),
    ).toBeUndefined();
    const membershipAfter = await db.query.organizationMemberships.findFirst({
      where: and(eq(organizationMemberships.orgId, orgId), eq(organizationMemberships.userId, grouped!.id)),
    });
    expect(membershipAfter).toBeUndefined();
  });

  test("falls back to the default email attributes when attrEmail is cleared", async () => {
    const username = `noattremail-${suffix}`;
    // The admin API rejects an empty attr-email, so clear it directly; the
    // ACS must fall back to the standard email attribute names.
    await db.update(samlSettings).set({ attrEmail: "", updatedAt: Date.now() }).where(eq(samlSettings.id, "saml"));
    try {
      const response = await validAcs({ username, email: `${username}@example.com` });
      expect(response.status).toBe(200);
      const created = await db.query.users.findFirst({ where: eq(users.username, username) });
      expect(created?.email).toBe(`${username}@example.com`);
    } finally {
      await db
        .update(samlSettings)
        .set({ attrEmail: "email", updatedAt: Date.now() })
        .where(eq(samlSettings.id, "saml"));
    }
  });

  test("promotes a user to site admin when the site-admin attribute matches", async () => {
    const response = await validAcs({
      username: `siteadmin-${suffix}`,
      email: `siteadmin-${suffix}@example.com`,
      siteAdmin: "site-admins",
    });
    expect(response.status).toBe(200);
    const promoted = await db.query.users.findFirst({ where: eq(users.username, `siteadmin-${suffix}`) });
    expect(promoted?.isSiteAdmin).toBeTrue();
    expect(promoted?.ssoSiteAdmin).toBeTrue();
  });

  test("demotes a SAML-sourced site admin when the attribute stops matching", async () => {
    const adminUsername = `revoked-${suffix}`;
    // First login includes the site-admin attribute and elevates the account.
    const first = await validAcs({
      username: adminUsername,
      email: `${adminUsername}@example.com`,
      siteAdmin: "site-admins",
    });
    expect(first.status).toBe(200);
    let admin = await db.query.users.findFirst({ where: eq(users.username, adminUsername) });
    expect(admin?.isSiteAdmin).toBeTrue();

    // Next login omits the attribute; the SAML-sourced grant must be revoked.
    const second = await validAcs({
      username: adminUsername,
      email: `${adminUsername}@example.com`,
    });
    expect(second.status).toBe(200);
    admin = await db.query.users.findFirst({ where: eq(users.username, adminUsername) });
    expect(admin?.isSiteAdmin).toBeFalse();
    expect(admin?.ssoSiteAdmin).toBeFalse();
  });

  test("keeps a locally-granted site admin despite a SAML login without the attribute", async () => {
    const localAdminId = `usr-saml-localadmin-${suffix}`;
    const localAdminUsername = `localadmin-${suffix}`;
    await db.insert(users).values({
      id: localAdminId,
      username: localAdminUsername,
      email: `${localAdminUsername}@example.com`,
      passwordHash: "unused",
      isSiteAdmin: true,
    });
    try {
      // Email-links to the existing local admin. Even a matching SAML role
      // must not claim ownership of a pre-existing manual grant.
      const response = await validAcs({
        username: localAdminUsername,
        email: `${localAdminUsername}@example.com`,
        siteAdmin: "site-admins",
      });
      expect(response.status).toBe(200);
      let localAdmin = await db.query.users.findFirst({ where: eq(users.id, localAdminId) });
      expect(localAdmin?.isSiteAdmin).toBeTrue();
      expect(localAdmin?.ssoSiteAdmin).toBeFalse();

      const withoutRole = await validAcs({
        username: localAdminUsername,
        email: `${localAdminUsername}@example.com`,
      });
      expect(withoutRole.status).toBe(200);
      localAdmin = await db.query.users.findFirst({ where: eq(users.id, localAdminId) });
      expect(localAdmin?.isSiteAdmin).toBeTrue();
      expect(localAdmin?.ssoSiteAdmin).toBeFalse();
    } finally {
      await db.delete(users).where(eq(users.id, localAdminId));
    }
  });

  test("resumes a signed-out Terraform PKCE login after SAML authentication", async () => {
    const verifier = "saml-terraform-login-verifier-0123456789-abcdefghijklmnopqrstuvwxyz";
    const cliState = `saml-cli-state-${suffix}`;
    const redirectUri = "http://localhost:10000/login";
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const authorization = new URLSearchParams({
      client_id: "terraform-cli",
      code_challenge: challenge,
      code_challenge_method: "S256",
      redirect_uri: redirectUri,
      response_type: "code",
      state: cliState,
    });
    const oauthBegin = await app.handle(
      new Request(`https://terrence.test/oauth/authorization?${authorization.toString()}`),
    );
    expect(oauthBegin.status).toBe(302);
    const oauthState = cookieValue(oauthBegin, "terraform_oauth_state");
    expect(oauthState).not.toBe("");

    const samlAuth = await app.handle(
      new Request(`https://terrence.test/users/saml/auth?oauth_state=${encodeURIComponent(oauthState)}`, {
        headers: { Cookie: `terraform_oauth_state=${oauthState}` },
      }),
    );
    expect(samlAuth.status).toBe(302);
    const samlLocation = new URL(samlAuth.headers.get("Location") ?? "");
    const samlState = cookieValue(samlAuth, "terrence_saml_state");
    const requestId = /\bID="([^"]+)"/.exec(inflateAndDecode(samlLocation.searchParams.get("SAMLRequest") ?? ""))?.[1];
    if (requestId === undefined || samlState === "") throw new Error("SAML continuation did not issue browser state");

    const assertion = buildSignedSamlResponse({
      username: `cli-saml-${suffix}`,
      email: `cli-saml-${suffix}@example.com`,
      inResponseTo: requestId,
    });
    const samlCallback = await app.handle(
      samlAcsRequest(assertion, undefined, {
        Cookie: `terrence_saml_state=${samlState}; terraform_oauth_state=${oauthState}`,
      }),
    );
    expect(samlCallback.status).toBe(200);
    const html = await samlCallback.text();
    expect(html).toContain(`/oauth/authorization/complete?oauth_state=${oauthState}`);

    const refreshCookie = cookieValue(samlCallback, "terrence_refresh");
    expect(refreshCookie).not.toBe("");
    const complete = await app.handle(
      new Request(`https://terrence.test/oauth/authorization/complete?oauth_state=${encodeURIComponent(oauthState)}`, {
        headers: {
          Cookie: `terraform_oauth_state=${oauthState}; terrence_refresh=${refreshCookie}`,
        },
      }),
    );
    expect(complete.status).toBe(302);
    const cliCallback = new URL(complete.headers.get("Location") ?? "");
    expect(cliCallback.origin + cliCallback.pathname).toBe(redirectUri);
    expect(cliCallback.searchParams.get("state")).toBe(cliState);
    const code = cliCallback.searchParams.get("code");
    expect(code).not.toBeNull();

    const exchange = await app.handle(
      new Request("https://terrence.test/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: "terraform-cli",
          code: code ?? "",
          redirect_uri: redirectUri,
          code_verifier: verifier,
        }).toString(),
      }),
    );
    expect(exchange.status).toBe(200);
    expect(typeof (await exchange.json()).access_token).toBe("string");
  });

  test("preserves a validated app deep link through SAML and rejects an untrusted destination", async () => {
    const deepLink = await app.handle(new Request("https://terrence.test/users/saml/auth?returnTo=%2Fapp%2Faccount"));
    expect(deepLink.status).toBe(302);
    const location = new URL(deepLink.headers.get("Location") ?? "");
    const state = cookieValue(deepLink, "terrence_saml_state");
    const requestId = /\bID="([^"]+)"/.exec(inflateAndDecode(location.searchParams.get("SAMLRequest") ?? ""))?.[1];
    if (requestId === undefined || state === "") throw new Error("SAML deep-link flow did not issue browser state");
    const response = buildSignedSamlResponse({
      username: `deep-saml-${suffix}`,
      email: `deep-saml-${suffix}@example.com`,
      inResponseTo: requestId,
    });
    const callback = await app.handle(samlAcsRequest(response, undefined, { Cookie: `terrence_saml_state=${state}` }));
    expect(await callback.text()).toContain("/app/account");

    const untrusted = await app.handle(
      new Request("https://terrence.test/users/saml/auth?returnTo=https%3A%2F%2Fevil.example"),
    );
    expect(untrusted.status).toBe(400);
  });

  test("unions SAML and SCIM site-admin provenance so either source can be removed independently", async () => {
    const mixedId = `usr-saml-scim-admin-${suffix}`;
    const mixedUsername = `saml-scim-admin-${suffix}`;
    await db.insert(users).values({
      id: mixedId,
      username: mixedUsername,
      email: `${mixedUsername}@example.com`,
      passwordHash: "unused",
      isSiteAdmin: true,
      scimSiteAdmin: true,
    });
    try {
      const withSamlRole = await validAcs({
        username: mixedUsername,
        email: `${mixedUsername}@example.com`,
        siteAdmin: "site-admins",
      });
      expect(withSamlRole.status).toBe(200);
      let mixed = await db.query.users.findFirst({ where: eq(users.id, mixedId) });
      expect(mixed?.isSiteAdmin).toBeTrue();
      expect(mixed?.scimSiteAdmin).toBeTrue();
      expect(mixed?.ssoSiteAdmin).toBeTrue();

      const withoutSamlRole = await validAcs({
        username: mixedUsername,
        email: `${mixedUsername}@example.com`,
      });
      expect(withoutSamlRole.status).toBe(200);
      mixed = await db.query.users.findFirst({ where: eq(users.id, mixedId) });
      expect(mixed?.isSiteAdmin).toBeTrue();
      expect(mixed?.scimSiteAdmin).toBeTrue();
      expect(mixed?.ssoSiteAdmin).toBeFalse();
    } finally {
      await db.delete(users).where(eq(users.id, mixedId));
    }
  });

  test("routes SLO to the IdP single logout endpoint", async () => {
    const username = `sp-slo-${suffix}`;
    const login = await validAcs({ username, email: `${username}@example.com` });
    const refreshToken = cookieValue(login, "terrence_refresh");
    const response = await app.handle(
      new Request("https://terrence.test/users/saml/slo", {
        headers: { Cookie: `terrence_refresh=${refreshToken}`, "Sec-Fetch-Site": "same-origin" },
      }),
    );
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("Location") ?? "");
    expect(location.origin + location.pathname).toBe("https://idp.example.test/slo");
    expect(location.searchParams.has("SAMLRequest")).toBeTrue();
    const logoutRequest = inflateAndDecode(location.searchParams.get("SAMLRequest") ?? "");
    expect(logoutRequest).toContain('Destination="https://idp.example.test/slo"');
    expect(logoutRequest).toContain(
      `<saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified">${username}</saml:NameID>`,
    );
  });

  test("rejects an SP-initiated SLO request from a cross-site caller", async () => {
    const username = `cross-slo-${suffix}`;
    const login = await validAcs({ username, email: `${username}@example.com` });
    const refreshToken = cookieValue(login, "terrence_refresh");
    // A cross-site request cannot start an SP-initiated logout: the browser
    // binding guard rejects it instead of redirecting to the IdP.
    const response = await app.handle(
      new Request("https://terrence.test/users/saml/slo", {
        headers: { Cookie: `terrence_refresh=${refreshToken}`, "Sec-Fetch-Site": "cross-site" },
      }),
    );
    expect(response.status).toBe(400);
    expect(response.headers.get("Location")).toBeNull();
  });

  test("handles an IdP-initiated redirect-binding logout", async () => {
    const username = `redirect-slo-${suffix}`;
    const login = await validAcs({ username, email: `${username}@example.com` });
    const refreshToken = cookieValue(login, "terrence_refresh");
    const logoutXml = Buffer.from(buildSignedLogoutRequest(username), "base64").toString("utf8");
    const encodedRequest = Buffer.from(deflateRawSync(Buffer.from(logoutXml, "utf8"))).toString("base64");
    const relayState = "return";
    const sigAlg = "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256";
    const encodedRelayState = encodeURIComponent(relayState);
    const encodedSigAlg = encodeURIComponent(sigAlg);
    const signedInput = `SAMLRequest=${encodeURIComponent(encodedRequest)}&RelayState=${encodedRelayState}&SigAlg=${encodedSigAlg}`;
    const signature = createSign("RSA-SHA256").update(signedInput).sign(IDP_KEY).toString("base64");
    const logoutUrl = `https://terrence.test/users/saml/slo?${signedInput}&Signature=${encodeURIComponent(signature)}`;
    const response = await app.handle(
      new Request(logoutUrl, { headers: { Cookie: `terrence_refresh=${refreshToken}` } }),
    );
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("Location") ?? "");
    expect(location.origin + location.pathname).toBe("https://idp.example.test/slo");
    expect(location.searchParams.get("RelayState")).toBe(relayState);
    expect(inflateAndDecode(location.searchParams.get("SAMLResponse") ?? "")).toContain("LogoutResponse");
    const replay = await app.handle(
      new Request(logoutUrl, { headers: { Cookie: `terrence_refresh=${refreshToken}` } }),
    );
    expect(replay.status).toBe(400);
  });

  test("revokes the local session on IdP-initiated logout", async () => {
    // Sign in first to get a browser refresh session.
    const options = { username: `slo-${suffix}`, email: `slo-${suffix}@example.com` };
    const login = await validAcs(options);
    expect(login.status).toBe(200);
    const refreshToken = cookieValue(login, "terrence_refresh");
    expect(refreshToken).not.toBe("");

    const refresh = await app.handle(
      new Request("https://terrence.test/api/v2/users/refresh", {
        method: "POST",
        headers: { Cookie: `terrence_refresh=${refreshToken}` },
      }),
    );
    expect(refresh.status).toBe(200);
    const activeRefreshToken = cookieValue(refresh, "terrence_refresh");
    expect(activeRefreshToken).not.toBe("");

    // An IdP-initiated LogoutRequest (signed) clears the session.
    const logoutResponse = await app.handle(
      new Request("https://terrence.test/users/saml/logout", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: `terrence_refresh=${activeRefreshToken}`,
        },
        body: new URLSearchParams({ SAMLRequest: buildSignedLogoutRequest(options.username) }).toString(),
      }),
    );
    expect(logoutResponse.status).toBe(302);
    const logoutLocation = new URL(logoutResponse.headers.get("Location") ?? "");
    expect(logoutLocation.origin + logoutLocation.pathname).toBe("https://idp.example.test/slo");
    const logoutXml = inflateAndDecode(logoutLocation.searchParams.get("SAMLResponse") ?? "");
    expect(logoutXml).toContain("LogoutResponse");
    expect(logoutXml).toContain('InResponseTo="_logout_');
    expect(logoutXml).toContain("urn:oasis:names:tc:SAML:2.0:status:Success");

    const revokedRefresh = await app.handle(
      new Request("https://terrence.test/api/v2/users/refresh", {
        method: "POST",
        headers: { Cookie: `terrence_refresh=${activeRefreshToken}` },
      }),
    );
    expect(revokedRefresh.status).toBe(401);
  });
});
