import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { cursorPagination, pageRequest, pagination, type RequestWithUrl } from "../../src/lib/pagination";

function requestWithQuery(query: string): RequestWithUrl {
  return { url: `http://test.local/api/v2/organizations/acme/workspaces?${query}` };
}

const DEFAULT = { number: 1, size: 20 };

describe("pageRequest (query parser)", () => {
  test("absent parameters fall back to defaults", () => {
    expect(pageRequest(requestWithQuery(""))).toEqual(DEFAULT);
    expect(pageRequest(requestWithQuery("filter[status]=running"))).toEqual(DEFAULT);
    expect(pageRequest(requestWithQuery("page[number]="))).toEqual(DEFAULT);
    expect(pageRequest(requestWithQuery("page[size]="))).toEqual(DEFAULT);
    expect(pageRequest(requestWithQuery("page[number]=&page[size]="))).toEqual(DEFAULT);
  });

  test("valid values round-trip", () => {
    expect(pageRequest(requestWithQuery("page[number]=3&page[size]=50"))).toEqual({ number: 3, size: 50 });
    expect(pageRequest(requestWithQuery("page[number]=1&page[size]=1"))).toEqual({ number: 1, size: 1 });
    expect(pageRequest(requestWithQuery("page[number]=1000000&page[size]=100"))).toEqual({
      number: 1_000_000,
      size: 100,
    });
  });

  test("size above the 100 cap is clamped, never rejected", () => {
    expect(pageRequest(requestWithQuery("page[size]=101")).size).toBe(100);
    expect(pageRequest(requestWithQuery("page[size]=999999")).size).toBe(100);
    expect(pageRequest(requestWithQuery("page[number]=2&page[size]=101"))).toEqual({ number: 2, size: 100 });
  });

  test("invalid values fall back to defaults", () => {
    const bad = [
      "page[number]=0",
      "page[number]=-5",
      "page[number]=abc",
      "page[number]=%20",
      "page[size]=0",
      "page[size]=-1",
      "page[size]=abc",
      "page[number]=1&page[size]=-20",
      "page[number]=NaN",
      "page[number]=Infinity",
      // beyond MAX_SAFE_INTEGER (Number.isSafeInteger rejects)
      "page[number]=9007199254740992",
      "page[size]=9007199254740993",
    ];
    for (const query of bad) {
      expect(pageRequest(requestWithQuery(query))).toEqual(DEFAULT);
    }
  });

  test("parseInt truncation is pinned behavior, not a fallback", () => {
    // Number.parseInt truncates decimals and trailing junk; the parser keeps
    // whatever parses to a positive safe integer. Pin that so a future
    // strict-mode change is a deliberate decision.
    expect(pageRequest(requestWithQuery("page[number]=1.5"))).toEqual({ number: 1, size: 20 });
    expect(pageRequest(requestWithQuery("page[size]=2.75"))).toEqual({ number: 1, size: 2 });
    expect(pageRequest(requestWithQuery("page[number]=12abc"))).toEqual({ number: 12, size: 20 });
    expect(pageRequest(requestWithQuery("page[size]=1e2"))).toEqual({ number: 1, size: 1 });
  });

  test("fuzz: random query strings never throw and never exceed the cap", () => {
    const token = fc.oneof(
      fc.constantFrom("", "0", "1", "-3", "12abc", "1e2", "abc", "100", "101", "99999999999999999999", " 5 ", "%00"),
      fc.string(),
    );
    fc.assert(
      fc.property(token, token, (numberToken, sizeToken) => {
        const params = new URLSearchParams({ "page[number]": numberToken, "page[size]": sizeToken });
        const parsed = pageRequest(requestWithQuery(params.toString()));
        expect(Number.isSafeInteger(parsed.number)).toBe(true);
        expect(parsed.number).toBeGreaterThanOrEqual(1);
        expect(Number.isSafeInteger(parsed.size)).toBe(true);
        expect(parsed.size).toBeGreaterThanOrEqual(1);
        expect(parsed.size).toBeLessThanOrEqual(100);
        if (sizeToken === "100" || sizeToken === "101") expect(parsed.size).toBe(100);
      }),
      { numRuns: 2000, seed: 22_07 },
    );
  });
});

describe("pagination (link/meta builder)", () => {
  test("empty collection still yields a valid link graph", () => {
    const p = pagination(requestWithQuery(""), 1, 20, 0);
    const meta = p.meta["pagination"] as Record<string, unknown>;
    // Empty collections expose a single, empty page so metadata and links
    // agree on the page-1 range.
    expect(meta).toEqual({
      "current-page": 1,
      "page-size": 20,
      "prev-page": null,
      "next-page": null,
      "total-pages": 1,
      "total-count": 0,
    });
    expect(p.links["prev"]).toBeNull();
    expect(p.links["next"]).toBeNull();
    expect(p.links["self"]).toBe(requestWithQuery("").url);
    expect(p.links["first"]).toContain("page%5Bnumber%5D=1");
    expect(p.links["last"]).toContain("page%5Bnumber%5D=1");
  });

  test("exact page boundary: no next link on the last full page", () => {
    // 40 items at size 20 -> exactly 2 pages
    const request = requestWithQuery("page[number]=2&page[size]=20");
    const p = pagination(request, 2, 20, 40);
    const meta = p.meta["pagination"] as Record<string, unknown>;
    expect(meta["total-pages"]).toBe(2);
    expect(p.links["next"]).toBeNull();
    expect(p.links["prev"]).not.toBeNull();
    expect(p.links["last"]).toContain("page%5Bnumber%5D=2");
    expect(p.links["self"]).toBe(request.url);
  });

  test("last partial page is reachable and reported", () => {
    // 21 items at size 10 -> page 3 holds 1 item
    const p = pagination(requestWithQuery(""), 3, 10, 21);
    const meta = p.meta["pagination"] as Record<string, unknown>;
    expect(meta["total-pages"]).toBe(3);
    expect(meta["total-count"]).toBe(21);
    expect(p.links["next"]).toBeNull();
    expect(p.links["prev"]).not.toBeNull();
  });

  test("over-page requests keep the link graph consistent", () => {
    const p = pagination(requestWithQuery(""), 99, 20, 5);
    const meta = p.meta["pagination"] as Record<string, unknown>;
    expect(meta["current-page"]).toBe(99);
    expect(meta["total-pages"]).toBe(1);
    expect(p.links["next"]).toBeNull();
    // self echoes the request; first/last point at the real range
    expect(p.links["self"]).toBe(requestWithQuery("").url);
    expect(p.links["first"]).not.toBeNull();
    expect(p.links["last"]).toBe(p.links["first"]);
  });

  test("self preserves the exact request URI", () => {
    const request = requestWithQuery("filter[status]=pending&page[size]=10&page[number]=2");
    const p = pagination(request, 2, 10, 25);
    expect(p.links["self"]).toBe(request.url);
  });

  // Regression: a91fabe
  test("metadata and links agree for empty, populated and out-of-range pages", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 5000 }),
        fc.integer({ min: 1, max: 100 }),
        fc.integer({ min: 1, max: 5005 }),
        (count, size, pick) => {
          const last = Math.max(1, Math.ceil(count / size));
          const page = 1 + (pick % (last + 5));
          const request = requestWithQuery(`filter[status]=pending&page[number]=${page}&page[size]=${size}`);
          const { links, meta } = pagination(request, page, size, count);
          const prev = page > 1 ? page - 1 : null;
          const next = page < last ? page + 1 : null;
          expect(meta["pagination"]).toEqual({
            "current-page": page,
            "page-size": size,
            "total-count": count,
            "total-pages": last,
            "prev-page": prev,
            "next-page": next,
          });
          expect(links["self"]).toBe(request.url);
          for (const [key, target] of Object.entries({ first: 1, last, prev, next })) {
            if (target === null) {
              expect(links[key]).toBeNull();
              continue;
            }
            const url = new URL(links[key] ?? "");
            expect(url.searchParams.get("filter[status]")).toBe("pending");
            expect(pageRequest({ url: url.href })).toEqual({ number: target, size });
          }
        },
      ),
      { numRuns: 5000, seed: 0x5eed },
    );
  });
});

// Regression: 3590d4b
test("cursor links round-trip opaque values and repeated filters, and terminate without a successor", () => {
  const request = requestWithQuery("page[cursor]=old&page[cursor]=duplicate&page[size]=1&filter[tag]=a&filter[tag]=b");
  const cursor = fc.option(fc.oneof(fc.string({ unit: "binary" }), fc.constant("a+b/#?%&=")));
  fc.assert(
    fc.property(cursor, fc.boolean(), fc.integer({ min: 1, max: 100 }), (value, hasMore, size) => {
      const { links, meta } = cursorPagination(request, value, size, hasMore);
      expect(links["self"]).toBe(request.url);
      expect(meta["pagination"]).toEqual({
        "page-size": size,
        "next-cursor": hasMore ? value : null,
        cursor: value,
      });
      if (value === null || !hasMore) {
        expect(links["next"]).toBeNull();
        return;
      }
      const params = new URL(links["next"] ?? "").searchParams;
      expect(params.getAll("page[cursor]")).toEqual([value]);
      expect(params.getAll("page[size]")).toEqual([String(size)]);
      expect(params.getAll("filter[tag]")).toEqual(["a", "b"]);
    }),
    { numRuns: 500, seed: 0x3590d4b },
  );
});

// Regression: a91fabe
test("walking real next links visits every item once and stops after the final page", () => {
  for (let count = 0; count <= 40; count++) {
    const items = Array.from({ length: count }, (_, index) => index);
    for (let size = 1; size <= 20; size++) {
      const collected: number[] = [];
      let url: string | null | undefined = requestWithQuery(`page[size]=${size}`).url;
      for (let page = 1; page <= Math.max(1, Math.ceil(count / size)); page++) {
        const request: RequestWithUrl = { url: url ?? "" };
        const parsed = pageRequest(request);
        expect(parsed).toEqual({ number: page, size });
        const start = (parsed.number - 1) * parsed.size;
        collected.push(...items.slice(start, start + parsed.size));
        url = pagination(request, parsed.number, parsed.size, count).links["next"];
      }
      expect(url).toBeNull();
      expect(collected).toEqual(items);
    }
  }
});
