import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { db } from "../../src/db";
import { workspaces } from "../../src/db/schema";
import { cleanupSeed, jsonHeaders, persistSeed, request, seedOrg } from "./compat_contract_helpers";

describe("Webhook verification and delivery diagnostics", () => {
  const seed = seedOrg("webhooks");
  const workspaceId = `ws-${seed.suffix}`;
  const previousAllowPrivate = process.env["TERRENCE_ALLOW_PRIVATE_URLS"];
  const marker = `private-${seed.suffix}`;
  const privateHeaders = [
    "Set-Cookie",
    "Authorization",
    "Proxy-Authenticate",
    "Proxy-Authorization",
    "WWW-Authenticate",
    "Cookie",
    "X-Api-Key",
    "Server",
    "X-Powered-By",
    "Forwarded",
    "Via",
    "Traceparent",
    "Tracestate",
    "X-Request-Id",
    "X-Forwarded-For",
    "X-Real-Ip",
  ];
  const posts: { notification_configuration_id: string; ownership_challenge?: string; embeds?: unknown[] }[] = [];
  let server: ReturnType<typeof Bun.serve>;
  const api = (path: string, method = "GET", attributes?: Record<string, unknown>) =>
    request(`/api/v2/${path}`, {
      method,
      headers: jsonHeaders(seed.token),
      ...(attributes && { body: JSON.stringify({ data: { type: "notification-configurations", attributes } }) }),
    });

  beforeAll(async () => {
    await persistSeed(seed);
    await db.insert(workspaces).values({ id: workspaceId, name: "network", orgId: seed.orgId });
    process.env["TERRENCE_ALLOW_PRIVATE_URLS"] = "true";
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = await req.json();
        posts.push(body);
        switch (new URL(req.url).pathname) {
          case "/echo":
            return Response.json(body);
          case "/owner":
            return new Response(null, {
              status: 204,
              headers: { "X-Terrence-Ownership-Challenge": body.ownership_challenge },
            });
          case "/denied":
            return new Response(marker, { status: 403 });
          case "/discord":
            return new Response(null, { status: 204 });
          default:
            return new Response("accepted", {
              status: 202,
              headers: {
                ...Object.fromEntries(privateHeaders.map((name) => [name, marker])),
                "X-Delivery-Id": "delivery-123",
              },
            });
        }
      },
    });
  });

  beforeEach(() => {
    posts.length = 0;
  });

  afterAll(async () => {
    await server?.stop(true);
    if (previousAllowPrivate === undefined) delete process.env["TERRENCE_ALLOW_PRIVATE_URLS"];
    else process.env["TERRENCE_ALLOW_PRIVATE_URLS"] = previousAllowPrivate;
    await cleanupSeed(seed);
  });

  async function create(endpoint: string, attributes: Record<string, unknown> = {}) {
    const url = new URL(endpoint, server.url).href;
    const response = await api(`workspaces/${workspaceId}/notification-configurations`, "POST", {
      name: endpoint.slice(1),
      "destination-type": "generic",
      url,
      ...attributes,
    });
    expect(response.status).toBe(201);
    const { data } = await response.json();
    return { path: `notification-configurations/${data.id}`, id: data.id as string, url };
  }

  async function read(path: string) {
    const response = await api(path);
    expect(response.status).toBe(200);
    return (await response.json()).data.attributes;
  }

  // Regression: 71364a4
  it("creates and renames a webhook without probing, then returns sanitized verification diagnostics", async () => {
    const { path, id, url } = await create("/generic");
    expect((await api(path, "PATCH", { name: "Renamed" })).status).toBe(200);
    expect(await read(path)).toMatchObject({
      name: "Renamed",
      enabled: true,
      triggers: [],
      "delivery-responses": [],
      "last-delivery": null,
    });
    expect(posts).toHaveLength(0);

    const verified = await api(`${path}/actions/verify`, "POST");
    expect(verified.status).toBe(200);
    expect(posts).toMatchObject([{ notification_configuration_id: id, run_id: "test-notification" }]);
    const body = await verified.json();
    expect(JSON.stringify(body)).not.toContain(marker);
    const diagnostics = body.meta.verification;
    expect(diagnostics).toMatchObject({
      successful: true,
      code: "202",
      body: "accepted",
      url,
      headers: { "x-delivery-id": ["delivery-123"] },
    });
    expect(new Date(diagnostics["sent-at"]).toISOString()).toBe(diagnostics["sent-at"]);
    for (const name of privateHeaders) expect(diagnostics.headers[name.toLowerCase()]).toEqual(["[redacted]"]);
    expect(body.data.attributes["delivery-responses"]).toEqual([diagnostics]);
    expect((await read(path))["last-delivery"]).toEqual({
      successful: true,
      code: "202",
      "sent-at": diagnostics["sent-at"],
      error: null,
    });
  });

  it("requires the ownership challenge in the header, even when a generic echo returns it in the body", async () => {
    for (const endpoint of ["/echo", "/owner"]) {
      const { path, id } = await create(endpoint, { enabled: false });
      expect((await read(`${path}/ownership-verified`))["ownership-verified"]).toBe(false);
      const response = await api(`${path}/actions/verify-ownership`, "POST");
      const received = posts.at(-1);
      expect(received?.notification_configuration_id).toBe(id);
      expect(received?.ownership_challenge).toBeTruthy();
      const accepted = endpoint === "/owner";
      expect(response.status).toBe(accepted ? 200 : 400);
      const body = await response.json();
      if (accepted) expect(body.data.attributes["ownership-verified"]).toBe(true);
      else
        expect(body.errors[0]).toMatchObject({
          title: "Ownership Not Verified",
          meta: { "ownership-verified": false },
        });
      expect((await read(`${path}/ownership-verified`))["ownership-verified"]).toBe(accepted);
    }
    expect(posts).toHaveLength(2);
    expect(posts[0]?.ownership_challenge).not.toEqual(posts[1]?.ownership_challenge);
  });

  it("sends a Discord embed and reports the result on the configuration", async () => {
    const { path } = await create("/discord", { "destination-type": "discord", triggers: ["run:errored"] });
    expect(await read(path)).toMatchObject({
      "destination-type": "discord",
      triggers: ["run:errored"],
      "last-delivery": null,
    });
    expect((await api(`${path}/actions/verify`, "POST")).status).toBe(200);
    expect(posts).toMatchObject([{ content: expect.any(String), embeds: [{ title: "Run Errored" }] }]);
    expect((await read(path))["last-delivery"]).toMatchObject({ successful: true, code: "204", error: null });
  });

  it("reports a rejected webhook without reflecting the destination's response body", async () => {
    const { path } = await create("/denied");
    const verified = await api(`${path}/actions/verify`, "POST");
    expect(verified.status).toBe(400);
    expect(await verified.text()).not.toContain(marker);
    expect(posts).toHaveLength(1);
    const attributes = await read(path);
    expect(attributes["last-delivery"]).toMatchObject({
      successful: false,
      code: "403",
      error: expect.stringContaining("403"),
    });
    expect(JSON.stringify(attributes)).not.toContain(marker);
  });
});
