import { describe, expect, it } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertStorageWritable } from "../../src/lib/bootstrap";
import { isolatedProcess } from "../isolated-process";

// First-admin election requires an empty instance. The shared fixture migrates
// once and gives every test its own storage and a private copy of that schema.
const isolated = isolatedProcess({
  ADMIN_USERNAME: "admin",
  ADMIN_ORGANIZATION: "default",
  ADMIN_EMAIL: "",
  ADMIN_PASSWORD: "",
  IACT_TOKEN: "",
  IACT_QUERY_TOKEN_ENABLED: "0",
  TERRENCE_ADMIN_PASSWORD_RESET: "0",
  TERRENCE_PASSWORD_MIN_LENGTH: "10",
  TERRENCE_PASSWORD_REQUIRE_UPPER: "0",
  TERRENCE_PASSWORD_REQUIRE_LOWER: "0",
  TERRENCE_PASSWORD_REQUIRE_DIGIT: "0",
  TERRENCE_PASSWORD_REQUIRE_SYMBOL: "0",
  TERRENCE_PASSWORD_DISALLOW_USERNAME: "0",
});

const probe = (steps: string, env: Record<string, string>) =>
  isolated(
    `
    const { db, closeDatabase } = await import("./src/db");
    const { app } = await import("./src/app");
    const { bootstrapInitialAdmin, resetAdminPassword } = await import("./src/lib/bootstrap");
    const request = (method, path, body, headers = {}) => app.handle(new Request("http://localhost" + path, {
      method,
      headers: {
        ...headers,
        ...(body ? { "Content-Type": path.startsWith("/admin/") ? "application/json" : "application/vnd.api+json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }));
    const auth = token => ({ Authorization: "Bearer " + token });
    const login = (password, browser = false) => request("POST", "/api/v2/users/login", {
      data: { attributes: { username: "admin", password, "browser-session": browser } },
    });
    const details = token => request("GET", "/api/v2/account/details", undefined, auth(token));
    const organizations = token => request("GET", "/api/v2/organizations", undefined, auth(token));
    const rotatePassword = (token, current, password) => request("PATCH", "/api/v2/account/password", {
      data: { type: "password", attributes: { current_password: current, password, password_confirmation: password } },
    }, auth(token));
    const installer = (token, body, query = false) => request(
      "POST", "/admin/initial-admin-user" + (query ? "?token=" + encodeURIComponent(token) : ""), body,
      query ? {} : { "x-iact-token": token },
    );
    const ownership = async () => {
      const users = await db.query.users.findMany();
      const orgs = await db.query.organizations.findMany();
      const memberships = await db.query.organizationMemberships.findMany();
      return {
        users: users.map(({ username, isSiteAdmin }) => ({ username, isSiteAdmin })),
        organizations: orgs.map(org => org.name),
        memberships: memberships.map(({ role, userId, orgId }) => ({
          role, correctUser: userId === users[0]?.id, correctOrg: orgId === orgs[0]?.id,
        })),
      };
    };
    const result = await (async () => { ${steps} })();
    await closeDatabase();
    console.log(JSON.stringify(result));
  `,
    env,
  );

const oneOwner = {
  users: [{ username: "admin", isSiteAdmin: true }],
  organizations: ["default"],
  memberships: [{ role: "owner", correctUser: true, correctOrg: true }],
};

describe("initial administrator bootstrap", () => {
  it("consumes an unsafe password without leaving a partial account or organization", async () => {
    const result = await probe(
      `
      let error;
      try { await bootstrapInitialAdmin(); } catch (caught) { error = caught.message; }
      return { error, consumed: process.env.ADMIN_PASSWORD === undefined, ...await ownership() };
    `,
      { ADMIN_PASSWORD: "too-short" },
    );
    expect(result).toEqual({
      error: "ADMIN_PASSWORD must be at least 10 characters",
      consumed: true,
      users: [],
      organizations: [],
      memberships: [],
    });
  });

  it("creates one owner and limits the temporary password to recovery until it is changed", async () => {
    const result = await probe(
      `
      const temporary = process.env.ADMIN_PASSWORD;
      const first = await bootstrapInitialAdmin();
      const consumed = process.env.ADMIN_PASSWORD === undefined;
      process.env.ADMIN_PASSWORD = "ignored-second-password";
      const repeated = await bootstrapInitialAdmin();
      const loginResponse = await login(temporary);
      const account = (await loginResponse.json()).data.attributes;
      const other = (await (await login(temporary)).json()).data.attributes.token;
      const before = await details(account.token);
      const blocked = await organizations(account.token);
      const permanent = "permanent-admin-password";
      const changed = await rotatePassword(account.token, temporary, permanent);
      return {
        first, consumed, repeated, ...await ownership(),
        login: loginResponse.status,
        loginRequiresChange: account["must-change-password"],
        details: before.status,
        detailsRequireChange: (await before.json()).data.attributes["must-change-password"],
        blocked: blocked.status,
        blockedReason: (await blocked.json()).errors[0].title,
        change: changed.status,
        stillSignedIn: (await organizations(account.token)).status,
        previousSession: (await details(other)).status,
        oldPassword: (await login(temporary)).status,
        newPasswordRequiresChange: (await (await login(permanent)).json()).data.attributes["must-change-password"],
      };
    `,
      { ADMIN_PASSWORD: "temporary-admin-password" },
    );
    expect(result).toEqual({
      first: "created",
      consumed: true,
      repeated: "skipped",
      ...oneOwner,
      login: 200,
      loginRequiresChange: true,
      details: 200,
      detailsRequireChange: true,
      blocked: 403,
      blockedReason: "Password Change Required",
      change: 200,
      stillSignedIn: 200,
      previousSession: 401,
      oldPassword: 401,
      newPasswordRequiresChange: false,
    });
  }, 10_000);

  it.each(["header", "opt-in query"])("accepts the IACT %s only before an administrator exists", async (transport) => {
    const result = await probe(
      `
      const token = process.env.IACT_TOKEN;
      const query = process.env.IACT_QUERY_TOKEN_ENABLED === "1";
      const body = { username: "admin", email: "owner@example.test", password: "chosen-admin-password" };
      const queryByDefault = query ? null : (await installer(token, body, true)).status;
      const denied = await installer("wrong", body, query);
      const invalid = await installer(token, { username: "admin" }, query);
      const created = await installer(token, body, query);
      const response = await created.json();
      const consumed = process.env.IACT_TOKEN === undefined;
      process.env.IACT_TOKEN = token;
      const repeated = await installer(token, body, query);
      return {
        queryByDefault, denied: denied.status, invalid: invalid.status,
        created: created.status, result: response.status, consumed,
        details: (await details(response.token)).status, repeated: repeated.status,
        ...await ownership(),
      };
    `,
      { IACT_TOKEN: "initial-admin-token", IACT_QUERY_TOKEN_ENABLED: transport === "header" ? "0" : "1" },
    );
    expect(result).toEqual({
      queryByDefault: transport === "header" ? 404 : null,
      denied: 404,
      invalid: 422,
      created: 200,
      result: "created",
      consumed: true,
      details: 200,
      repeated: 404,
      ...oneOwner,
    });
  });

  it("recovers a solo admin once and honors the consumed marker across process restarts (#631)", async () => {
    // Use the same database, storage and recovery configuration in two fresh
    // processes. Startup performs recovery before initial-admin election.
    const startup = `
      const { assertStorageWritable, bootstrapInitialAdmin, resetAdminPassword } = await import("./src/lib/bootstrap");
      const { closeDatabase } = await import("./src/db");
      assertStorageWritable();
      const reset = await resetAdminPassword();
      const bootstrap = await bootstrapInitialAdmin();
      await closeDatabase();
      console.log(JSON.stringify({ reset, bootstrap, consumed: process.env.ADMIN_PASSWORD === undefined }));
    `;
    const result = await probe(
      `
      const { join } = await import("node:path");
      const { putOAuthHandshakeState, peekOAuthHandshakeState } = await import("./src/lib/oauth-handshake");
      const recovery = process.env.ADMIN_PASSWORD;
      const restart = async () => {
        const child = Bun.spawn([process.execPath, "--no-env-file", "-e", ${JSON.stringify(startup)}], {
          env: { ...process.env, TERRENCE_ADMIN_PASSWORD_RESET: "1", ADMIN_PASSWORD: recovery },
          stdout: "pipe", stderr: "pipe",
        });
        const [status, stdout, stderr] = await Promise.all([
          child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
        ]);
        if (status !== 0) throw new Error(stderr || stdout);
        return JSON.parse(stdout.trim().split("\\n").at(-1));
      };

      // The installer creates an ordinary, fully activated admin. Recovery
      // must turn on the password-change requirement and revoke both access
      // credentials and the existing browser refresh cookie.
      const original = "original-admin-password";
      const install = await installer(process.env.IACT_TOKEN, {
        username: "admin", email: "owner@example.test", password: original,
      });
      const apiToken = (await install.json()).token;
      const admin = (await (await details(apiToken)).json()).data;
      const browser = await login(original, true);
      const cookie = browser.headers.get("set-cookie").split(";", 1)[0];
      const browserToken = (await browser.json()).data.attributes.token;
      await putOAuthHandshakeState("tf-code:owner", Date.now() + 60000, { userId: admin.id });
      await putOAuthHandshakeState("tf-code:other", Date.now() + 60000, { userId: "other" });
      const withoutFlag = await resetAdminPassword();
      const before = (await organizations(browserToken)).status;
      const first = await restart();
      const marker = await Bun.file(join(process.env.STORAGE_DIR, ".admin-password-reset-consumed")).exists();
      // Check here because changing the password also invalidates outstanding codes.
      const codeRemoved = (await peekOAuthHandshakeState("tf-code:owner")) === undefined;
      const unrelatedCode = (await peekOAuthHandshakeState("tf-code:other"))?.payload.userId;
      const previousApi = (await details(apiToken)).status;
      const previousBrowser = (await details(browserToken)).status;
      const previousRefresh = await request("POST", "/api/v2/users/refresh", undefined, { Cookie: cookie });
      const oldLogin = await login(original);
      const recovered = await login(recovery);
      const account = (await recovered.json()).data.attributes;
      const changed = await rotatePassword(account.token, recovery, "permanent-admin-password");
      const repeated = await restart();
      return {
        withoutFlag, before, first, repeated, marker, codeRemoved, unrelatedCode,
        previousApi, previousBrowser, previousRefresh: previousRefresh.status,
        oldLogin: oldLogin.status, newLogin: recovered.status, forcedChange: account["must-change-password"],
        changed: changed.status, stillSignedIn: (await organizations(account.token)).status,
        permanentLogin: (await login("permanent-admin-password")).status,
      };
    `,
      { IACT_TOKEN: "initial-admin-token", ADMIN_PASSWORD: "recovery-admin-password" },
    );
    expect(result).toEqual({
      withoutFlag: "disabled",
      before: 200,
      first: { reset: "reset", bootstrap: "disabled", consumed: true },
      repeated: { reset: "disabled", bootstrap: "skipped", consumed: true },
      marker: true,
      previousApi: 401,
      previousBrowser: 401,
      previousRefresh: 401,
      codeRemoved: true,
      unrelatedCode: "other",
      oldLogin: 401,
      newLogin: 200,
      forcedChange: true,
      changed: 200,
      stillSignedIn: 200,
      permanentLogin: 200,
    });
  }, 15_000);
});

it("checks storage with a removable file and gives an actionable ownership error for an invalid path (#631)", async () => {
  const root = await mkdtemp(join(tmpdir(), "terrence-bootstrap-storage-"));
  try {
    assertStorageWritable(root);
    expect(await readdir(root)).toEqual([]);
    const invalid = join(root, "file");
    await writeFile(invalid, "unrelated data");
    const check = () => {
      assertStorageWritable(invalid);
    };
    expect(check).toThrow(`STORAGE_DIR is not writable: ${invalid}`);
    expect(check).toThrow("chown -R");
    expect(await Bun.file(invalid).text()).toBe("unrelated data");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
