import { describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import * as fc from "fast-check";
import { db } from "../../src/db";
import { adminSettings } from "../../src/db/schema";
import { invalidateSettingsCache } from "../../src/lib/settings";
import { recordRequestPeer, requestBaseUrl } from "../../src/lib/utils";
import { isIPv4InCidr } from "../../src/lib/url-safety";
import {
  refreshTrustedClientIpHeaders,
  requestIsHttps,
  resolveClientIp,
  trustedClientIpForPeer,
  trustedForwardedProtocol,
} from "../../src/lib/client-ip";

// Issue #576: generated links prefer PUBLIC_URL, then proxy headers, then
// the connection address. PUBLIC_URL is read at module load, so these run
// only when it is unset (the default in test and fresh installs).
const publicUrlSet = typeof process.env["PUBLIC_URL"] === "string" && process.env["PUBLIC_URL"] !== "";

// Issue #648: forwarded-host trust is peer-gated. Tests that need a trusted
// proxy configure loopback trust, then restore the empty default.
async function withTrustedProxyCidrs(cidrs: string, fn: () => void): Promise<void> {
  const previous = process.env["TERRENCE_TRUSTED_PROXY_CIDRS"];
  process.env["TERRENCE_TRUSTED_PROXY_CIDRS"] = cidrs;
  await refreshTrustedClientIpHeaders();
  try {
    fn();
  } finally {
    if (previous === undefined) delete process.env["TERRENCE_TRUSTED_PROXY_CIDRS"];
    else process.env["TERRENCE_TRUSTED_PROXY_CIDRS"] = previous;
    await refreshTrustedClientIpHeaders();
  }
}

describe("request base URL resolution (#576, #648)", () => {
  const req = (url: string, headers?: Record<string, string>, peerAddress?: string | null) => ({
    url,
    ...(headers === undefined
      ? {}
      : { headers: { get: (name: string): string | null => headers[name.toLowerCase()] ?? null } }),
    ...(peerAddress === undefined ? {} : { peerAddress }),
  });

  // Regression: 34de3d7 01bbdf8 2a8774a 3b79a61 4b99ac8
  it("binds forwarded identity, scheme and origin to one trusted socket peer", async () => {
    const where = eq(adminSettings.id, "general");
    const previous = await db.query.adminSettings.findFirst({ where });
    try {
      const values = {
        "trusted-client-ip-cidrs": ["127.0.0.0/8"],
        "trusted-client-ip-headers": ["x-real-ip", "x-forwarded-for"],
      };
      await db
        .insert(adminSettings)
        .values({ id: "general", values })
        .onConflictDoUpdate({ target: adminSettings.id, set: { values } });
      invalidateSettingsCache();
      await refreshTrustedClientIpHeaders();
      await fc.assert(
        fc.asyncProperty(fc.ipV4(), fc.ipV4(), fc.boolean(), fc.boolean(), async (client, chain, mapped, preferred) => {
          const origin = "http://terrence:3000";
          const expectedClient = preferred ? client : chain;
          const headers = {
            "x-forwarded-host": "terraform.example.com",
            "x-forwarded-proto": "https, http",
            "x-forwarded-for": `${chain}, 127.0.0.1`,
            ...(preferred ? { "x-real-ip": client } : {}),
          };
          const prefix = mapped ? "::ffff:" : "";
          for (const [peer, trusted] of [
            [`${prefix}127.0.0.1`, true],
            [`${prefix}192.0.2.1`, false],
            [null, false],
          ] as const) {
            const request = new Request(`${origin}/x`, { headers });
            const server = peer === null ? null : { requestIP: () => ({ address: peer }) };
            recordRequestPeer(request, peer);
            expect(await resolveClientIp(request, server)).toBe(trusted ? expectedClient : peer);
            expect(trustedClientIpForPeer(request, peer)).toBe(trusted ? expectedClient : null);
            expect(trustedForwardedProtocol(request, server)).toBe(trusted ? "https" : null);
            // Without a socket peer the scheme must come from the URL alone.
            expect(requestIsHttps(request)).toBeFalse();
            if (!publicUrlSet) expect(requestBaseUrl(request)).toBe(trusted ? "https://terraform.example.com" : origin);
          }
        }),
        { seed: 0x34de3d7, numRuns: 32 },
      );
    } finally {
      if (previous === undefined) await db.delete(adminSettings).where(where);
      else await db.update(adminSettings).set({ values: previous.values }).where(where);
      invalidateSettingsCache();
      await refreshTrustedClientIpHeaders();
    }
  });

  it("falls back to the Host header", () => {
    if (publicUrlSet) return;
    expect(requestBaseUrl(req("http://127.0.0.1:3000/x", { host: "terraform.example.com" }))).toBe(
      "http://terraform.example.com",
    );
  });

  it("honors a valid forwarded proto with Host from a trusted peer", async () => {
    if (publicUrlSet) return;
    await withTrustedProxyCidrs("127.0.0.0/8", (): void => {
      expect(
        requestBaseUrl(
          req(
            "http://127.0.0.1:3000/x",
            {
              host: "terraform.example.com",
              "x-forwarded-proto": "https",
            },
            "127.0.0.1",
          ),
        ),
      ).toBe("https://terraform.example.com");
      // Garbage proto never overrides the connection scheme.
      expect(
        requestBaseUrl(
          req(
            "http://127.0.0.1:3000/x",
            {
              host: "terraform.example.com",
              "x-forwarded-proto": "gopher",
            },
            "127.0.0.1",
          ),
        ),
      ).toBe("http://terraform.example.com");
    });
  });

  it("falls back to the connection origin with no headers", () => {
    if (publicUrlSet) return;
    expect(requestBaseUrl(req("http://terrence:3000/x"))).toBe("http://terrence:3000");
  });

  it("rejects header-injection garbage", async () => {
    if (publicUrlSet) return;
    await withTrustedProxyCidrs("127.0.0.0/8", (): void => {
      expect(
        requestBaseUrl(
          req(
            "http://terrence:3000/x",
            {
              "x-forwarded-host": "evil.example.com\r\nX-Injected: 1",
              "x-forwarded-proto": "https",
            },
            "127.0.0.1",
          ),
        ),
      ).toBe("http://terrence:3000");
    });
  });
});

it("CIDR matching validates both addresses and prefix lengths", () => {
  expect(isIPv4InCidr("::ffff:127.0.0.1", "127.0.0.1")).toBe(true);
  expect(isIPv4InCidr("::FFFF:192.0.2.1", "192.0.2.0/24")).toBe(true);
  expect(isIPv4InCidr("192.0.2.255", "192.0.2.0/24")).toBe(true);
  expect(isIPv4InCidr("192.0.3.0", "192.0.2.0/24")).toBe(false);
  for (const host of ["garbage.0.0.1", "999.0.0.1", "::1", "192.0.2.1evil", "192.0.02.1"]) {
    expect(isIPv4InCidr(host, "0.0.0.0/0")).toBe(false);
  }
  for (const cidr of ["garbage.0.0.0/0", "0.0.0.0/0evil", "0.0.0.0/", "0.0.0.0/33", "0.0.0.0/-1", "0.0.0.0/1/2"]) {
    expect(isIPv4InCidr("192.0.2.1", cidr)).toBe(false);
  }
});
