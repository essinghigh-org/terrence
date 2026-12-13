import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { validateExternalUrl } from "../../src/lib/utils";
import { resolveExternalUrl, validateExternalUrlResolved, type HostResolver } from "../../src/lib/url-safety";

/**
 * Fuzz coverage for the outbound URL validators (review item 22.5).
 *
 * fast-check generates adversarial URLs from a grammar covering the
 * review's list: IPv4 odd
 * forms, IPv6, IPv4-mapped IPv6, encoded hostnames, userinfo, plus
 * trailing dots, scheme variants and DNS-rebinding wrapper domains.
 *
 * Properties asserted on every generated URL:
 *   - validateExternalUrl never throws,
 *   - scheme-valid URLs with private/loopback literal hosts are REJECTED,
 *   - scheme-valid URLs with public literal hosts are ACCEPTED,
 *   - allowPrivate=true accepts private literals but still rejects
 *     non-http(s) schemes and unparseable URLs,
 *   - blocked results only use the documented error messages.
 */

const PRIVATE_V4 = [
  "127.0.0.1",
  "127.0.0.2",
  "127.1.2.3",
  "10.0.0.1",
  "10.255.255.255",
  "172.16.0.1",
  "172.31.255.255",
  "192.168.1.1",
  "192.168.254.254",
  "169.254.169.254",
  "169.254.0.1",
  "100.64.0.1",
  "100.127.255.254",
  "0.0.0.0",
  "192.0.2.1",
  "198.18.0.1",
  "198.19.255.254",
  "198.51.100.7",
  "203.0.113.9",
  "224.0.0.1",
  "240.0.0.1",
  "255.255.255.255",
  "192.0.0.1",
];
const PUBLIC_V4 = ["8.8.8.8", "1.1.1.1", "93.184.216.34", "172.32.0.1", "128.0.0.1", "11.0.0.1"];
// Odd IPv4 forms: the WHATWG parser normalizes these to dotted quads, so
// they must be rejected like their canonical equivalents.
const ODD_V4_PRIVATE = [
  "2130706433",
  "0x7f000001",
  "0X7F000001",
  "0177.0.0.1",
  "127.1",
  "127.0.1",
  "127.0.0.1.",
  "0x0a000001",
  "167772161",
  "0xC0A80101",
  "0300.0250.0001.0001",
  "10.1",
  "192.168.1",
  "%31%32%37.0.0.1",
  "127.%30.%30.1",
];
const PRIVATE_V6 = [
  "[::1]",
  "[::]",
  "[fc00::1]",
  "[fd12:3456:789a::1]",
  "[fe80::1]",
  "[ff02::1]",
  "[::ffff:127.0.0.1]",
  "[::ffff:7f00:1]",
  "[::ffff:10.0.0.1]",
  "[::ffff:a00:1]",
  "[::7f00:1]",
];
const PUBLIC_V6 = [
  "[2001:4860:4860::8888]",
  "[2606:4700::1111]",
  "[2607:f8b0:4005:808::200e]",
  "[2a00:1450:4001:82f::200e]",
  "[2600::1]",
];
const LOCALHOST = ["localhost", "localhost.", "LOCALHOST", "%6c%6f%63%61%6c%68%6f%73%74"];
// DNS-rebinding wrappers: resolve to loopback/private IPs but are not IP
// literals. The sync validator cannot classify them (documented gap); the
// resolved harness (below) catches them.
const REBINDING = [
  "127.0.0.1.nip.io",
  "10.0.0.1.xip.io",
  "127.0.0.1.sslip.io",
  "localhost.nip.io",
  "169.254.169.254.nip.io",
  "0x7f000001.nip.io",
];
const PUBLIC_HOSTS = [
  "example.com",
  "api.github.com",
  "registry.terraform.io",
  "xn--bcher-kva.example",
  "releases.hashicorp.com",
  "a.b.co.uk",
];

const PRIVATE_POOLS: readonly string[][] = [PRIVATE_V4, ODD_V4_PRIVATE, PRIVATE_V6, LOCALHOST];
const PUBLIC_POOLS: readonly string[][] = [PUBLIC_V4, PUBLIC_V6, PUBLIC_HOSTS];
const SCHEMES = ["http", "https", "ftp", "file", "javascript", "ws"] as const;
const PATHS = ["", "/", "/path/to/resource", "/%2e%2e/x?q=1#frag", "?a=b&c=d", "/:8080"] as const;
const USERINFOS = ["", "user:pass@", "admin@", "%75ser@"] as const;

type GenUrl = {
  url: string;
  /** Expected at the sync level (scheme + literal-host classification). */
  expectBlocked: boolean;
};

const privateHostArbitrary = fc.oneof(...PRIVATE_POOLS.map((pool) => fc.constantFrom(...pool)));
const publicHostArbitrary = fc.oneof(...PUBLIC_POOLS.map((pool) => fc.constantFrom(...pool)));
const hostArbitrary: fc.Arbitrary<{ host: string; hostPrivate: boolean }> = fc.oneof(
  privateHostArbitrary.map((host) => ({ host, hostPrivate: true })),
  publicHostArbitrary.map((host) => ({ host, hostPrivate: false })),
  fc.constantFrom(...REBINDING).map((host) => ({ host, hostPrivate: false })),
);
const portArbitrary = fc
  .option(fc.integer({ min: 0, max: 65_534 }), { nil: undefined })
  .map((port) => (port === undefined ? "" : `:${port}`));

const generatedUrlArbitrary: fc.Arbitrary<GenUrl> = fc
  .tuple(
    fc.constantFrom(...SCHEMES),
    fc.constantFrom(...USERINFOS),
    hostArbitrary,
    portArbitrary,
    fc.constantFrom(...PATHS),
  )
  .map(([scheme, userinfo, { host, hostPrivate }, port, path]) => ({
    url: `${scheme}://${userinfo}${host}${port}${path}`,
    expectBlocked: (scheme !== "http" && scheme !== "https") || hostPrivate,
  }));

describe("fuzz: outbound URL validator", () => {
  // Regression: 7dfaeaf
  it("rejects private literals and accepts public literals across 3000 generated URLs", (): void => {
    fc.assert(
      fc.property(generatedUrlArbitrary, ({ url, expectBlocked }) => {
        const result = validateExternalUrl(url);
        if (expectBlocked) {
          expect(result, `expected ${url} to be blocked`).not.toBeNull();
        } else {
          expect(result, `expected ${url} to be accepted`).toBeNull();
        }
      }),
      { numRuns: 3000, seed: 0x5eed225 },
    );
  });

  it("never throws and only uses the documented error messages", (): void => {
    const known = new Set([
      "Only http and https URLs are allowed",
      "URL points to a private or loopback address",
      "Invalid URL",
    ]);
    fc.assert(
      fc.property(generatedUrlArbitrary, ({ url }) => {
        const result = validateExternalUrl(url);
        expect(result === null || typeof result === "string", `unexpected result type for ${url}`).toBe(true);
        if (result !== null) expect(known.has(result), `unexpected message for ${url}: ${result}`).toBe(true);
      }),
      { numRuns: 2000, seed: -559038737 },
    );
  });

  it("allowPrivate=true still rejects non-http schemes and unparseable URLs", (): void => {
    fc.assert(
      fc.property(generatedUrlArbitrary, ({ url }) => {
        const result = validateExternalUrl(url, true);
        if (url.startsWith("http://") || url.startsWith("https://")) {
          // Private literal hosts are now allowed; only genuinely invalid
          // inputs (the URL parser rejects) stay blocked.
          expect(result, `unexpected block for ${url}`).toBeNull();
        }
      }),
      { numRuns: 1500, seed: 0x1234abcd },
    );
    expect(validateExternalUrl("ftp://example.com/", true)).toContain("http and https");
    expect(validateExternalUrl("not a url", true)).toBe("Invalid URL");
    expect(validateExternalUrl("http://", true)).toBe("Invalid URL");
  });

  it("blocks every targeted vector class from the review", (): void => {
    const vectors: string[] = [
      // IPv4 odd forms
      "http://2130706433/",
      "http://0x7f000001/",
      "http://0177.0.0.1/",
      "http://127.1/",
      "http://127.0.0.1./",
      // IPv6
      "http://[::1]/",
      "http://[fc00::1]/",
      "http://[fe80::1]/",
      "http://[ff02::1]/",
      // mapped IPv4
      "http://[::ffff:127.0.0.1]/",
      "http://[::ffff:7f00:1]/",
      // encoded hostnames
      "http://%31%32%37.0.0.1/",
      "http://127.%30.%30.1/",
      "http://%6c%6f%63%61%6c%68%6f%73%74/",
      // userinfo
      "http://user:pass@127.0.0.1/",
      "http://admin@10.0.0.1/",
      // localhost variants
      "http://localhost/",
      "http://localhost./",
      // RFC1918 / link-local / CGNAT / metadata / documentation / benchmarking
      "http://10.1.2.3/",
      "http://172.20.0.1/",
      "http://192.168.1.1/",
      "http://169.254.169.254/latest/meta-data/",
      "http://100.64.0.1/",
      "http://192.0.2.1/",
      "http://198.18.0.1/",
      "http://198.19.255.254/",
      "http://198.51.100.7/",
      "http://203.0.113.9/",
    ];
    for (const url of vectors) {
      expect(validateExternalUrl(url), `expected ${url} to be blocked`).not.toBeNull();
    }
  });

  it("accepts genuinely public endpoints", (): void => {
    for (const url of [
      "https://example.com/",
      "https://8.8.8.8/dns-query",
      "https://[2001:4860:4860::8888]/",
      "https://user:pass@api.github.com/repos",
    ]) {
      expect(validateExternalUrl(url), `expected ${url} to be accepted`).toBeNull();
    }
  });

  it("rejects DNS rebinding answers with an injectable resolver", async (): Promise<void> => {
    // Sync validator cannot see through wrapper domains...
    expect(validateExternalUrl("http://127.0.0.1.nip.io/")).toBeNull();
    expect(validateExternalUrl("http://localhost.nip.io/")).toBeNull();

    // ...but the resolved harness re-checks per resolution, so a
    // public-then-private answer sequence (the rebinding pattern) is caught
    // on the second resolution instead of being cached as safe. Answers come
    // from an explicit ordered sequence, not call parity.
    const sequence: readonly string[][] = [["93.184.216.34"], ["127.0.0.1"]];
    let call = 0;
    const rebindingResolver: HostResolver = async (hostname: string): Promise<string[]> => {
      if (!hostname.includes("nip.io")) return [];
      const answer = sequence[Math.min(call, sequence.length - 1)] ?? [];
      call += 1;
      return answer;
    };
    expect(await validateExternalUrlResolved("http://127.0.0.1.nip.io/", false, rebindingResolver)).toBeNull();
    expect(await validateExternalUrlResolved("http://127.0.0.1.nip.io/", false, rebindingResolver)).toContain(
      "private",
    );

    // Wrapper resolving straight to a private address is rejected.
    const privateResolver: HostResolver = async (): Promise<string[]> => ["10.0.0.1"];
    expect(await validateExternalUrlResolved("http://127.0.0.1.nip.io/", false, privateResolver)).toContain("private");
    // A public resolution stays accepted.
    const publicResolver: HostResolver = async (): Promise<string[]> => ["93.184.216.34"];
    expect(await validateExternalUrlResolved("http://127.0.0.1.nip.io/", false, publicResolver)).toBeNull();
    // allowPrivate=true skips the resolved check too.
    expect(await validateExternalUrlResolved("http://127.0.0.1.nip.io/", true, privateResolver)).toBeNull();

    // Raw AAAA answers arrive UNCOMPRESSED; embedded private v4 must still be
    // caught after normalization (0:0:0:0:0:ffff:7f00:1 is 127.0.0.1).
    const uncompressedResolver: HostResolver = async (): Promise<string[]> => [
      "0:0:0:0:0:ffff:127.0.0.1",
      "0:0:0:0:0:ffff:7f00:1",
      "0:0:0:0:0:ffff:8.8.8.8",
    ];
    expect(await validateExternalUrlResolved("http://127.0.0.1.nip.io/", false, uncompressedResolver)).toContain(
      "private",
    );

    // Resolver rejection fails closed instead of being treated as safe.
    const failingResolver: HostResolver = async (): Promise<string[]> => {
      throw new Error("resolver down");
    };
    expect(await validateExternalUrlResolved("http://example.com/", false, failingResolver)).toContain("resolve");
  });

  // Regression: db294587
  it("uses one outbound policy snapshot for every DNS answer during a lookup", async () => {
    const keys = ["TERRENCE_OUTBOUND_ALLOW_HOSTS", "TERRENCE_OUTBOUND_ALLOW_CIDRS"] as const;
    const saved = keys.map((key) => process.env[key]);
    const url = "https://fixture.example/hook";
    try {
      for (const [key, allow] of [
        [keys[0], "fixture.example"],
        [keys[1], "10.100.0.0/24"],
      ] as const) {
        for (const name of keys) process.env[name] = "";
        for (const enabled of [false, true]) {
          process.env[key] = enabled ? allow : "";
          const result = await resolveExternalUrl(url, false, () => {
            process.env[key] = enabled ? "" : allow;
            return Promise.resolve(["93.184.216.34", "10.100.0.25"]);
          });
          expect(result).toEqual(
            enabled
              ? { target: { address: "93.184.216.34", url } }
              : { error: "URL points to a private or loopback address" },
          );
        }
      }
    } finally {
      keys.forEach((key, i) => {
        const original = saved[i];
        if (original === undefined) Reflect.deleteProperty(process.env, key);
        else process.env[key] = original;
      });
    }
  });

  // Regression: fec60bd 17e212a 375c930 3b79a61
  it("pins the first answer after checking every address against the outbound policy", async () => {
    const saved = process.env["TERRENCE_OUTBOUND_ALLOW_CIDRS"];
    process.env["TERRENCE_OUTBOUND_ALLOW_CIDRS"] = "10.100.0.0/24";
    try {
      const allowed = ["93.184.216.34", "10.100.0.25", "2001:4860:4860::8888"];
      const answers = fc.shuffledSubarray([...allowed, "127.0.0.1", "10.100.1.25"]);
      await fc.assert(
        fc.asyncProperty(answers, async (addresses) => {
          let lookups = 0;
          const url = "https://example.com/hook";
          const result = await resolveExternalUrl(url, false, () => {
            lookups += 1;
            return Promise.resolve(addresses);
          });
          expect(lookups).toBe(1);
          if (addresses[0] === undefined) expect(result).toEqual({ error: "URL could not be resolved safely" });
          else if (addresses.every((ip) => allowed.includes(ip)))
            expect(result).toEqual({ target: { address: addresses[0], url } });
          else expect(result).toEqual({ error: "URL points to a private or loopback address" });
        }),
        { seed: 0x375c930, numRuns: 64, examples: [[["10.100.0.25", "10.100.1.25"]], [allowed]] },
      );

      for (const address of ["93.184.216.34", "10.100.0.25"]) {
        const url = `https://${address}/hook`;
        const literal = await resolveExternalUrl(url, false, () => Promise.reject(new Error("unexpected lookup")));
        expect(literal).toEqual({ target: { address, url } });
      }
    } finally {
      if (saved === undefined) delete process.env["TERRENCE_OUTBOUND_ALLOW_CIDRS"];
      else process.env["TERRENCE_OUTBOUND_ALLOW_CIDRS"] = saved;
    }
  });
});
