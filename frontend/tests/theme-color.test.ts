import { readFileSync } from "node:fs";
import { expect, it, beforeEach } from "bun:test";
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

it("switches all browser chrome colors from the initial page to the saved theme", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  document.head.innerHTML = new window.DOMParser().parseFromString(html, "text/html").head.innerHTML;
  const themeColors = document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]');
  for (const media of ["light", "dark", ""] as const) {
    const query = media ? `(prefers-color-scheme: ${media})` : "";
    const meta = Array.from(themeColors).find((item) => (item.getAttribute("media") ?? "") === query);
    const theme = getTheme(media ? `original-${media}` : undefined);
    expect(meta?.content).toBe(`hsl(${theme.colors["background"]})`);
  }
  for (const id of ["strata-amoled", "original-light"]) {
    applyTheme(id);
    expect(document.documentElement.style.colorScheme).toBe(getTheme(id).mode);
    for (const meta of themeColors) expect(meta.content).toBe(`hsl(${getTheme(id).colors["background"]})`);
  }
});
