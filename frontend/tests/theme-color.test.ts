import { describe, expect, it, beforeEach } from "bun:test";
import { applyTheme, getTheme } from "../src/lib/theme";

beforeEach((): void => {
  document.head.innerHTML = "";
  window.localStorage.clear();
});

it("preserves the saved default theme IDs when applying the Strata colors", (): void => {
  for (const [id, color] of [
    ["original-light", "#bd351f"],
    ["original-dark", "#ff9b87"],
  ] as const) {
    window.localStorage.setItem("terrence-theme", id);
    expect(applyTheme()).toBe(id);
    expect(getTheme(id).label).toBe("Strata");
    const { colors } = getTheme(id);
    expect(colors["ring"]).not.toBe(colors["primary"]);
    expect(colors["ring"]).not.toBe(colors["destructive"]);
    for (const token of ["primary", "accent-foreground"]) {
      const value = document.documentElement.style.getPropertyValue(`--${token}`);
      expect(Bun.color(`hsl(${value})`, "hex")).toBe(color);
    }
  }
});

describe("theme-color meta synchronisation", (): void => {
  it("updates the meta theme-color to the applied theme's background", (): void => {
    document.head.innerHTML = '<meta name="theme-color" content="hsl(220 23% 95%)" />';
    applyTheme("original-dark");
    const meta = document.querySelector('meta[name="theme-color"]');
    expect(meta?.getAttribute("content")).toBe("hsl(24 13.5% 7.25%)");
  });

  it("reflects an original-light theme background", (): void => {
    document.head.innerHTML = '<meta name="theme-color" />';
    applyTheme("original-light");
    const meta = document.querySelector('meta[name="theme-color"]');
    expect(meta?.getAttribute("content")).toBe("hsl(40 20% 97%)");
  });

  it("sets the document color-scheme to the theme mode", (): void => {
    applyTheme("original-dark");
    expect(document.documentElement.style.colorScheme).toBe("dark");
  });

  it("is a no-op when the theme-color meta is absent", (): void => {
    // Should not throw.
    expect(() => applyTheme("original-light")).not.toThrow();
  });

  it("updates every theme-color meta (not just the first)", (): void => {
    document.head.innerHTML = [
      '<meta name="theme-color" media="(prefers-color-scheme: light)" content="hsl(40 20% 97%)" />',
      '<meta name="theme-color" media="(prefers-color-scheme: dark)" content="hsl(24 13.5% 7.25%)" />',
      '<meta name="theme-color" content="hsl(40 20% 97%)" />',
    ].join("");
    applyTheme("original-dark");
    const metas = [...document.querySelectorAll('meta[name="theme-color"]')];
    expect(metas).toHaveLength(3);
    for (const meta of metas) expect(meta.getAttribute("content")).toBe("hsl(24 13.5% 7.25%)");
  });
});
