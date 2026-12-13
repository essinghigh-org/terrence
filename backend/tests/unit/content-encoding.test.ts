import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { preferredEncoding } from "../../src/lib/content-encoding";

describe("gzip negotiation", () => {
  it("sends identity when gzip was not requested or was explicitly excluded", () => {
    for (const value of [null, "", "br", "compress", "xgzip", "gzip;q=0,*", "gzip;q=invalid", "gzip;q=1.1"]) {
      expect(preferredEncoding(value)).toBe("identity");
    }
    expect(preferredEncoding("gzip", false)).toBe("identity");
    expect(preferredEncoding("identity;q=0", false)).toBeNull();
    expect(preferredEncoding("*;q=0")).toBeNull();
    expect(preferredEncoding("identity, *;q=0")).toBe("identity");
    expect(preferredEncoding("*")).toBe("gzip");
    expect(preferredEncoding("br, x-gzip;q=0.5")).toBe("gzip");
  });

  it("honors explicit quality weights regardless of ordering, case and wildcard", () => {
    const weight = fc.integer({ min: 0, max: 1000 }).map((n) => n / 1000);
    fc.assert(
      fc.property(weight, weight, weight, (gzip, identity, wildcard) => {
        const values = [`GZip; q=${gzip}`, `Identity;Q=${identity}`, `*;q=${wildcard}`];
        const want = gzip > 0 && gzip >= identity ? "gzip" : identity > 0 ? "identity" : null;
        expect(preferredEncoding(values.join(","))).toBe(want);
        expect(preferredEncoding(values.reverse().join(", "))).toBe(want);
        expect(preferredEncoding(`${values.join(", ")}, gzip;q=0`)).not.toBe("gzip");
      }),
    );
  });
});
