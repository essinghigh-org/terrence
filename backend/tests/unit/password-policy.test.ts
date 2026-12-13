import { expect, test } from "bun:test";
import { checkPasswordPolicy, loadPasswordPolicy, type PasswordPolicyRules } from "../../src/lib/password-policy";

const settings = [
  "TERRENCE_PASSWORD_MIN_LENGTH",
  "TERRENCE_PASSWORD_REQUIRE_UPPER",
  "TERRENCE_PASSWORD_REQUIRE_LOWER",
  "TERRENCE_PASSWORD_REQUIRE_DIGIT",
  "TERRENCE_PASSWORD_REQUIRE_SYMBOL",
  "TERRENCE_PASSWORD_DISALLOW_USERNAME",
] as const;

function policy(overrides: Partial<Record<(typeof settings)[number], string>> = {}): PasswordPolicyRules {
  const original = settings.map((key) => [key, process.env[key]] as const);
  try {
    for (const key of settings) Reflect.deleteProperty(process.env, key);
    Object.assign(process.env, overrides);
    return loadPasswordPolicy();
  } finally {
    for (const [key, value] of original) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
  }
}

test("default policy requires ten characters and caps passwords at 72 UTF-8 bytes", () => {
  const rules = policy();
  expect(checkPasswordPolicy(rules, "123456789").ok).toBeFalse();
  for (const password of ["1234567890", "abcdefghij", "a".repeat(72), "😀".repeat(18)]) {
    expect(checkPasswordPolicy(rules, password).ok).toBeTrue();
  }
  for (const password of ["a".repeat(73), "😀".repeat(18) + "a"]) {
    expect(checkPasswordPolicy(rules, password)).toEqual({
      ok: false,
      errors: ["Password must be at most 72 bytes when encoded as UTF-8"],
    });
  }
});

test("configured character classes each reject a missing class and report combined failures", () => {
  const rules = policy({
    TERRENCE_PASSWORD_REQUIRE_UPPER: "true",
    TERRENCE_PASSWORD_REQUIRE_LOWER: "true",
    TERRENCE_PASSWORD_REQUIRE_DIGIT: "1",
    TERRENCE_PASSWORD_REQUIRE_SYMBOL: "1",
  });
  expect(checkPasswordPolicy(rules, "Abcdef1!xyz")).toEqual({ ok: true, errors: [] });
  for (const [password, missing] of [
    ["ABCDEF1!XYZ", "lowercase letter"],
    ["abcdef1!xyz", "uppercase letter"],
    ["Abcdef!xyz", "digit"],
    ["Abcdef1xyz", "symbol"],
  ] as const) {
    expect(checkPasswordPolicy(rules, password)).toEqual({
      ok: false,
      errors: [`Password must contain at least one ${missing}`],
    });
  }
  expect(checkPasswordPolicy(rules, "abcdef").errors).toHaveLength(4);
});

test("a custom minimum and case-insensitive username exclusion apply independently", () => {
  const rules = policy({ TERRENCE_PASSWORD_MIN_LENGTH: "16", TERRENCE_PASSWORD_DISALLOW_USERNAME: "true" });
  expect(checkPasswordPolicy(rules, "123456789012345").ok).toBeFalse();
  expect(checkPasswordPolicy(rules, "1234567890123456").ok).toBeTrue();
  for (const password of ["henry-auth-token-123", "HENRY-auth-token-123"]) {
    expect(checkPasswordPolicy(rules, password, "henry").errors).toEqual(["Password must not contain the username"]);
    expect(checkPasswordPolicy(policy(), password, "henry").ok).toBeTrue();
  }
});
