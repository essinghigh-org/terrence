import { expect, test } from "bun:test";
import { getTheme, THEMES } from "../src/lib/theme";

// WCAG 2.2 SC 1.4.3, relative luminance in linear sRGB.
function linear(byte: number): number {
  const value = byte / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function luminance(css: string): number {
  const rgb = Bun.color(css, "[rgb]");
  if (rgb === null) throw new Error(`Invalid theme color ${css}`);
  return 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2]);
}

test("Strata keeps sky blue activity and rose errors distinct from terracotta actions", (): void => {
  for (const { colors, mode } of [getTheme("original-light"), getTheme("original-dark"), getTheme("strata-amoled")]) {
    const hue = (key: string): number => Number.parseFloat(colors[key] ?? "");
    for (const [key, min, max] of [
      ["primary", 5, 18],
      ["info", 195, 215],
      ["destructive", 330, 350],
      ["attention", 330, 350],
    ] as const) {
      expect(hue(key)).toBeGreaterThanOrEqual(min);
      expect(hue(key)).toBeLessThanOrEqual(max);
    }
    for (const key of ["secondary", "border", "muted"]) {
      const [red, green, blue] = Bun.color(`hsl(${colors[key]})`, "[rgb]")!;
      expect(red).toBeGreaterThan(green);
      expect(green).toBeGreaterThan(blue);
      expect(red - blue).toBeLessThanOrEqual(mode === "light" ? 8 : 20);
    }
  }
});

for (const { id, colors } of THEMES) {
  test(`workspace text meets AA contrast in ${id}`, (): void => {
    const color = (token: string): string => `hsl(${colors[token]})`;
    const resolved = (token: string): string =>
      colors[token]?.replace(/var\(--([a-z-]+)\)/g, (_, name: string): string => colors[name] ?? "") ?? "";
    const check = (text: string, surface: string, minimum = 4.5): void => {
      const a = luminance(text);
      const b = luminance(surface);
      const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      expect(ratio, `${text} on ${surface}`).toBeGreaterThanOrEqual(minimum);
    };

    const card = color("card");
    check(`color-mix(in srgb, ${color("foreground")} 80%, ${card})`, card);
    for (const token of [
      "primary",
      "secondary",
      "accent",
      "muted",
      "destructive",
      "success",
      "warning",
      "card",
      "popover",
      "topbar",
    ]) {
      check(color(`${token}-foreground`), color(token));
    }
    check(resolved("success-text"), resolved("success-surface"));
    for (const base of [card, color("background")]) {
      const tint = (token: string, percentage: number): string =>
        `color-mix(in srgb, ${color(token)} ${percentage}%, ${base})`;
      check(color("input"), base, 3); // Control boundaries, WCAG 2.2 SC 1.4.11.
      check(color("ring"), base, 3);
      check(color("primary"), base);
      check(color("muted-foreground"), base);
      check(color("info-foreground"), tint("info", 10));
      check(resolved("success-text"), tint("success", 10));
      check(resolved("warning-text"), tint("warning", 15));
      check(color("destructive"), tint("destructive", 15));
      check(color("attention"), tint("destructive", 10), id === "original-dark" || id === "strata-amoled" ? 9 : 4.5);
      check(color("attention"), base);
    }
    const roles = ["primary", "success", "info", "warning", "destructive"].map((token) =>
      Bun.color(color(token), "hex"),
    );
    expect(new Set(roles).size).toBe(roles.length);
  });
}
