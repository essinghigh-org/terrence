import { expect, test } from "bun:test";
import { THEMES } from "../src/lib/theme";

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

for (const { id, colors } of THEMES) {
  test(`workspace text meets AA contrast in ${id}`, (): void => {
    const color = (token: string): string => `hsl(${colors[token]})`;
    const check = (text: string, surface: string): void => {
      const a = luminance(text);
      const b = luminance(surface);
      const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      expect(ratio, `${text} on ${surface}`).toBeGreaterThanOrEqual(4.5);
    };

    const card = color("card");
    check(`color-mix(in srgb, ${color("foreground")} 80%, ${card})`, card);
    check(color("muted-foreground"), color("muted"));
    check(color("accent-foreground"), color("accent"));
    for (const token of ["primary", "destructive"]) {
      check(color(token), card);
      check(color(`${token}-foreground`), color(token));
    }
    for (const token of ["success", "warning"]) {
      const text = colors[`${token}-text`]?.replace(
        /var\(--([a-z-]+)\)/g,
        (_, name: string): string => colors[name] ?? "",
      );
      check(text ?? "", `color-mix(in srgb, ${color(token)} 10%, ${card})`);
    }
  });
}
