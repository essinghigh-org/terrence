import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { cursorPagination, pageRequest, pagination, type RequestWithUrl } from "../../src/lib/pagination";

function requestWithQuery(query: string): RequestWithUrl {
  return { url: `http://test.local/api/v2/organizations/acme/workspaces?${query}` };
}

const DEFAULT = { number: 1, size: 20 };

describe("pageRequest (query parser)", () => {
  test("defaults missing or invalid parameters independently", () => {
    expect(pageRequest(requestWithQuery(""))).toEqual(DEFAULT);
    for (const bad of ["", "0", "-5", "abc", "%20", "Infinity", "9007199254740992"]) {
      expect(pageRequest(requestWithQuery(`page[number]=${bad}&page[size]=10`)), bad).toEqual({ number: 1, size: 10 });
      expect(pageRequest(requestWithQuery(`page[number]=3&page[size]=${bad}`)), bad).toEqual({ number: 3, size: 20 });
    }
  });

  test("accepts positive page numbers and caps a requested size above 100", () => {
    expect(pageRequest(requestWithQuery("page[number]=1&page[size]=1"))).toEqual({ number: 1, size: 1 });
    expect(pageRequest(requestWithQuery("page[number]=1000000&page[size]=100"))).toEqual({
      number: 1_000_000,
      size: 100,
    });
    expect(pageRequest(requestWithQuery("page[number]=2&page[size]=101"))).toEqual({ number: 2, size: 100 });
  });

  test("accepts a leading positive integer in a legacy page parameter", () => {
    expect(pageRequest(requestWithQuery("page[number]=3.5"))).toEqual({ number: 3, size: 20 });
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
      }),
      { numRuns: 256, seed: 22_07 },
    );
  });
});

// Regression: a91fabe
test("metadata and links agree for empty, full, partial and out-of-range pages", () => {
  for (const { count, page, last, prev, next } of [
    { count: 0, page: 1, last: 1, prev: null, next: null },
    { count: 21, page: 1, last: 3, prev: null, next: 2 },
    { count: 21, page: 2, last: 3, prev: 1, next: 3 },
    { count: 21, page: 3, last: 3, prev: 2, next: null },
    { count: 20, page: 2, last: 2, prev: 1, next: null },
    { count: 5, page: 3, last: 1, prev: 2, next: null },
  ]) {
    const request = requestWithQuery(`filter[tag]=a&filter[tag]=b&page[number]=${page}&page[size]=10`);
    const { links, meta } = pagination(request, page, 10, count);
    expect(meta["pagination"], request.url).toEqual({
      "current-page": page,
      "page-size": 10,
      "total-count": count,
      "total-pages": last,
      "prev-page": prev,
      "next-page": next,
    });
    expect(links["self"]).toBe(request.url);
    for (const [key, target] of Object.entries({ first: 1, last, prev, next })) {
      if (target === null) {
        expect(links[key], key).toBeNull();
        continue;
      }
      const url = new URL(links[key]!);
      expect(url.pathname).toBe("/api/v2/organizations/acme/workspaces");
      expect(url.searchParams.getAll("filter[tag]")).toEqual(["a", "b"]);
      expect(pageRequest({ url: url.href }), key).toEqual({ number: target, size: 10 });
    }
  }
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
  for (const [count, size] of [
    [0, 20],
    [1, 1],
    [41, 20],
    [200, 100],
    [101, 1],
  ] as const) {
    const items = Array.from({ length: count }, (_, index) => index);
    const collected: number[] = [];
    let url = requestWithQuery(`page[size]=${size}`).url;
    for (let page = 1; ; page++) {
      const request = { url };
      const parsed = pageRequest(request);
      expect(parsed).toEqual({ number: page, size });
      const start = (parsed.number - 1) * parsed.size;
      collected.push(...items.slice(start, start + parsed.size));
      const next = pagination(request, parsed.number, parsed.size, count).links["next"];
      if (next === null) break;
      expect(collected.length).toBeLessThan(count);
      url = next!;
    }
    expect(collected).toEqual(items);
  }
});
