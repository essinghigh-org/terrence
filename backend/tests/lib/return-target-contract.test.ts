import { expect, test } from "bun:test";
import { resolveSsoReturnTarget } from "../../src/lib/return-target";
import { loginPathWithReturnTo, resolveReturnTarget, ssoContinuationQuery } from "../../../frontend/src/lib/return-to";

test("backend SSO and frontend login accept the same return-target contract", () => {
  const cases: readonly unknown[] = [
    "/app",
    "/app?search=prod",
    "/app#filters",
    "/app/account",
    "/app/account?tab=security",
    null,
    undefined,
    "",
    "https://evil.example/app",
    "//evil.example/app",
    "/app/../admin",
    "/app/account\r\nSet-Cookie: x",
    42,
  ];
  for (const value of cases) {
    expect(resolveSsoReturnTarget(value) ?? "/app").toBe(resolveReturnTarget(value));
  }
});

// Regression: c41062b 589a65b d739c9e
test("login and SSO only carry destinations inside the app after URL normalization", () => {
  for (const path of ["/app", "/app/account", "/app/workspaces/ws"]) {
    for (const suffix of ["", "?q=../", "#activity"]) {
      const target = path + suffix;
      expect(resolveSsoReturnTarget(target)).toBe(target);
      for (const parent of ["..", ".%2e", "%2E.", "%2e%2E"]) {
        const invalid = path + "/" + parent + suffix;
        expect(resolveSsoReturnTarget(invalid)).toBeUndefined();
        expect(resolveReturnTarget(invalid)).toBe("/app");
        expect(ssoContinuationQuery(null, invalid)).toBe("");
        expect(loginPathWithReturnTo(path + "/" + parent, suffix, "")).toBe("/login");
      }
    }
  }
});
