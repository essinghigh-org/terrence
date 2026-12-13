import axe from "axe-core";
import type { BrowserPage } from "./browser";
import { expect } from "bun:test";

type AxeNodeResult = {
  html: string;
  target: string[];
  failureSummary?: string;
};

type AxeViolation = {
  id: string;
  impact?: "minor" | "moderate" | "serious" | "critical" | null;
  description: string;
  help: string;
  helpUrl: string;
  nodes: AxeNodeResult[];
};

async function injectAxe(page: BrowserPage): Promise<void> {
  const isAxeLoaded = await page.evaluate<boolean>("typeof window.axe !== 'undefined'").catch((): boolean => false);
  if (!isAxeLoaded) {
    await page.evaluate(`
      (() => {
        ${axe.source}
      })()
    `);
  }
}

export async function expectNoA11yViolations(page: BrowserPage): Promise<void> {
  await injectAxe(page);
  // Include every input, including placeholder contrast.
  const violations = await page.evaluate<AxeViolation[]>(`(async () => {
    await document.fonts.ready;
    const results = await window.axe.run(document, {
      runOnly: {type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa"]},
      resultTypes: ["violations"],
    });
    return results.violations;
  })()`);
  if (violations.length > 0) {
    const formatted = violations
      .map((v) => {
        const targets = v.nodes
          .map((n) => `  Target: ${n.target.join(" > ")}\n  HTML: ${n.html}\n  Summary: ${n.failureSummary ?? ""}`)
          .join("\n");
        return `[${v.impact?.toUpperCase() ?? "UNKNOWN"}] ${v.id}: ${v.help} (${v.helpUrl})\n${targets}`;
      })
      .join("\n\n");

    throw new Error(`Accessibility violations found (${violations.length}):\n\n${formatted}`);
  }

  expect(violations).toEqual([]);
}
