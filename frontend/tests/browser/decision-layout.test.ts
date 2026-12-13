import { expect, test } from "bun:test";
import { createBrowser } from "./helpers/browser";
import { startTestServer } from "./helpers/server";
import { authInitStorage } from "./helpers/auth";
import { TEST_PATHS } from "./helpers/fixture";

test("confirmation sidebar keeps text readable and scrolls with its context", async () => {
  const server = await startTestServer();
  const page = await createBrowser({ width: 1440, height: 900 });
  try {
    await page.addInitScript(() => {
      const original = window.fetch.bind(window);
      window.fetch = Object.assign(async (...args: Parameters<typeof fetch>) => {
        const response = await original(...args);
        const url = new URL(args[0] instanceof Request ? args[0].url : args[0], window.location.origin);
        if (!/^\/api\/v2\/runs\/[^/]+$/.test(url.pathname)) return response;
        const body = await response.clone().json();
        body.data.attributes.status = "planned";
        body.data.attributes.actions["is-confirmable"] = true;
        body.data.attributes.actions["is-discardable"] = true;
        return new Response(JSON.stringify(body), { headers: response.headers });
      }, original);
    });
    await page.goto(`${server.baseUrl}${TEST_PATHS.runDetail}`, {
      initStorage: authInitStorage(),
      waitUntil: "networkidle",
    });
    await page.waitForSelector("[data-decision-rail]");
    const layout = await page.evaluate<{
      textWidth: number;
      buttonsBelow: boolean;
      sticky: boolean;
      overflows: boolean;
    }>(`(() => {
      const panel = document.querySelector('[data-decision-rail]');
      const heading = panel.querySelector('h2');
      const detail = heading.nextElementSibling;
      const button = panel.querySelector('button');
      return {
        textWidth: heading.getBoundingClientRect().width,
        buttonsBelow: button.getBoundingClientRect().top >= detail.getBoundingClientRect().bottom,
        sticky: getComputedStyle(panel.parentElement).position === 'sticky',
        overflows: panel.scrollWidth > panel.clientWidth,
      };
    })()`);
    expect(layout.textWidth).toBeGreaterThan(180);
    expect(layout.buttonsBelow).toBe(true);
    expect(layout.sticky).toBe(false);
    expect(layout.overflows).toBe(false);
    await Bun.write("/tmp/terrence-run-layout.png", await page.screenshot());
  } finally {
    page.close();
    await server.close();
  }
}, 30000);

test("workspace status and the search shortcut fit their controls at each layout", async () => {
  const server = await startTestServer();
  try {
    for (const width of [320, 768, 1202, 1440]) {
      const page = await createBrowser({ width, height: 900 });
      try {
        await page.goto(`${server.baseUrl}${TEST_PATHS.orgWorkspaces}`, {
          initStorage: authInitStorage(),
          waitUntil: "networkidle",
        });
        await page.waitForSelector('table[aria-label="Workspaces"] tbody tr');
        const measurements = await page.evaluate<{
          label: string;
          fits: boolean;
          shortcutFits: boolean;
          shortcutAligned: boolean;
        }>(`(async () => {
          await document.fonts.ready;
          const cell = document.querySelector('table[aria-label="Workspaces"] tbody tr').cells[1];
          const label = cell.querySelector('span.truncate');
          const rect = label.getBoundingClientRect();
          const badge = label.parentElement.getBoundingClientRect();
          const search = document.querySelector('button[aria-keyshortcuts]');
          const shortcut = search.querySelector('kbd');
          const prompt = search.querySelector('span');
          const baseline = el => {
            const range = new Range();
            range.selectNodeContents(el);
            return range.getBoundingClientRect().bottom;
          };
          return {
            label: label.textContent,
            fits: label.scrollWidth <= label.clientWidth &&
              rect.height <= parseFloat(getComputedStyle(label).lineHeight) + 1 &&
              badge.right <= cell.getBoundingClientRect().right,
            shortcutFits: shortcut.offsetWidth === 0 ? prompt.offsetWidth === 1 :
              shortcut.getBoundingClientRect().right <= search.getBoundingClientRect().right &&
              prompt.scrollWidth <= prompt.clientWidth + 1,
            shortcutAligned: shortcut.offsetWidth === 0 || Math.abs(baseline(shortcut) - baseline(prompt)) < 1,
          };
        })()`);
        expect(measurements, `viewport width ${width}`).toEqual({
          label: "Plan complete",
          fits: true,
          shortcutFits: true,
          shortcutAligned: true,
        });
      } finally {
        page.close();
      }
    }
  } finally {
    await server.close();
  }
}, 30000);

test("apply labels and durations share a baseline and stay centered on the icon", async () => {
  const server = await startTestServer();
  const page = await createBrowser({ width: 1440, height: 900 });
  try {
    await page.addInitScript(() => {
      const original = window.fetch.bind(window);
      window.fetch = Object.assign(async (...args: Parameters<typeof fetch>) => {
        const url = new URL(args[0] instanceof Request ? args[0].url : args[0], window.location.origin);
        if (url.pathname.endsWith("/json-output")) {
          return Response.json({
            resource_changes: ["dns", "proxy"].map((name) => ({
              type: "terraform_data",
              address: `terraform_data.${name}`,
              change: { actions: ["create"], before: null, after: {} },
            })),
          });
        }
        if (url.pathname.endsWith("/apply/log")) {
          return new Response(
            "terraform_data.dns: Creation complete after 1s [id=dns]\nterraform_data.proxy: Still creating... [1m10s elapsed]\n",
          );
        }
        return original(...args);
      }, original);
    });
    await page.goto(`${server.baseUrl}${TEST_PATHS.runDetail}`, {
      initStorage: authInitStorage(),
      waitUntil: "networkidle",
    });
    await page.waitForSelector('[aria-label^="Apply details for"] svg');
    const result = await page.evaluate<string[]>(`(async () => {
      await document.fonts.ready;
      return Array.from(document.querySelectorAll('[aria-label^="Apply details for"] .rounded-full'), badge => {
        const icon = badge.querySelector('svg').getBoundingClientRect();
        const center = r => r.top + r.height / 2;
        const texts = document.createTreeWalker(badge, NodeFilter.SHOW_TEXT);
        const range = new Range();
        const lines = new Set();
        for (let node = texts.nextNode(); node; node = texts.nextNode()) {
          if (!node.textContent.trim()) continue;
          range.selectNodeContents(node);
          const rect = range.getBoundingClientRect();
          lines.add([rect.top, rect.bottom].join(','));
        }
        if (lines.size !== 1 || Math.abs(center(icon) - center(badge.getBoundingClientRect())) > .5)
          return "misaligned";
        return badge.textContent;
      });
    })()`);
    expect(result).toEqual(["created (1s)", "creating… [1m10s]"]);
  } finally {
    page.close();
    await server.close();
  }
}, 30000);

test("workspace tags stay on one line and the entire row highlights when a preview opens", async () => {
  const server = await startTestServer();
  const page = await createBrowser({ width: 1440, height: 900 });
  try {
    await page.addInitScript(() => {
      const original = window.fetch.bind(window);
      window.fetch = Object.assign(async (...args: Parameters<typeof fetch>) => {
        const response = await original(...args);
        const url = new URL(args[0] instanceof Request ? args[0].url : args[0], window.location.origin);
        if (!url.pathname.endsWith("/workspaces")) return response;
        const body = await response.json();
        const tags = [
          [],
          ["dns"],
          ["home", "monitoring"],
          ["a".repeat(100), "tag", "core", "backend"],
          Array.from({ length: 126 }, (_, index) => "tag-" + index),
        ];
        body.data = tags.map((names, index) => ({
          ...body.data[0],
          id: "ws-" + index,
          attributes: { ...body.data[0].attributes, name: "lab-" + index, "tag-names": names },
        }));
        body.included[0].attributes["created-at"] = "2026-01-01T00:00:00.000Z";
        return Response.json(body);
      }, original);
    });
    await page.goto(`${server.baseUrl}${TEST_PATHS.orgWorkspaces}`, {
      initStorage: authInitStorage(),
      waitUntil: "networkidle",
    });
    const trigger = 'button[aria-label="Tags for lab-4"]';
    await page.waitForSelector(trigger);
    await page.click(trigger);
    await page.waitForSelector('[role="dialog"]');
    const result = await page.evaluate<string[]>(`(async () => {
      await document.fonts.ready;
      const rows = Array.from(document.querySelectorAll('table[aria-label="Workspaces"] tbody tr'));
      const height = rows[0].getBoundingClientRect().height;
      const errors = [];
      for (const row of rows) {
        if (Math.abs(row.getBoundingClientRect().height - height) > .5) errors.push('row height');
        for (const cell of row.cells) {
          if (getComputedStyle(cell).backgroundColor !== 'rgba(0, 0, 0, 0)') errors.push('masked row');
          if (cell.scrollWidth > cell.clientWidth + 1) errors.push('overflow');
        }
      }
      if (!rows[2].innerText.includes('+1') || !rows[3].innerText.includes('+3')) errors.push('more count');
      if (!document.querySelector('[role="dialog"]').textContent.includes('tag-125')) errors.push('preview');
      const filters = Array.from(document.querySelectorAll('main select')).filter(el => el.clientWidth > 0);
      if (filters.length !== 3) errors.push('missing filters');
      for (const el of filters) {
        const control = el.getBoundingClientRect();
        const arrow = el.nextElementSibling.getBoundingClientRect();
        const inset = control.right - arrow.right;
        if (inset < 8 || inset > 16 || Math.abs(control.top + control.height/2 - arrow.top - arrow.height/2) > .5)
          errors.push('chevron alignment');
        if (parseFloat(getComputedStyle(el).paddingRight) < inset + arrow.width + 4) errors.push('label overlap');
      }
      return errors;
    })()`);
    expect(result).toEqual([]);
    const keyboard = await page.evaluate<boolean>(`(async () => {
      const button = document.querySelector('${trigger}');
      const popup = document.querySelector('[role="dialog"]');
      const press = key => document.activeElement.dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
      );
      button.focus();
      press('Enter');
      if (document.activeElement !== popup || popup.scrollHeight <= popup.clientHeight) return false;
      press('Escape');
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      return document.activeElement === button && button.getAttribute('aria-expanded') === 'false';
    })()`);
    expect(keyboard).toBe(true);
    await page.waitForSelector('[role="dialog"]', { state: "hidden" });
  } finally {
    page.close();
    await server.close();
  }
}, 30000);
