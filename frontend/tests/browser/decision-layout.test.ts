import { expect, test } from "bun:test";
import { createBrowser } from "./helpers/browser";
import { startTestServer } from "./helpers/server";
import { runFixture, workspaceList, TEST_PATHS } from "./helpers/fixture";

test("confirmation sidebar keeps text readable and scrolls with its context", async () => {
  const server = await startTestServer((path) => runFixture(path, "planned"));
  const page = await createBrowser({ width: 1440, height: 900 });
  try {
    await page.goto(`${server.baseUrl}${TEST_PATHS.runDetail}`);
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
  } finally {
    page.close();
    await server.close();
  }
}, 30000);

test("workspace status and the search shortcut fit their controls at each layout", async () => {
  const server = await startTestServer((path) =>
    path.endsWith("/workspaces")
      ? workspaceList([
          { status: "planned_and_finished" },
          { status: "planning" },
          { status: "planned" },
          { status: "errored" },
          {},
        ])
      : undefined,
  );
  try {
    for (const width of [320, 768, 1202, 1440]) {
      const page = await createBrowser({ width, height: 900 });
      try {
        await page.goto(`${server.baseUrl}${TEST_PATHS.orgWorkspaces}`);
        await page.waitForSelector('table[aria-label="Workspaces"] tbody tr');
        const measurements = await page.evaluate<{
          labels: string[];
          fits: boolean;
          correctColors: boolean;
          shortcutFits: boolean;
          shortcutAligned: boolean;
        }>(`(async () => {
          await document.fonts.ready;
          const cells = Array.from(document.querySelectorAll('table[aria-label="Workspaces"] tbody tr'),row=>row.cells[1]);
          const fits = cells.every(cell => {
            const label = cell.querySelector('span span');
            if (!label) return cell.innerText === 'No runs';
            return label.scrollWidth <= label.clientWidth &&
              label.getBoundingClientRect().height <= parseFloat(getComputedStyle(label).lineHeight) + 1 &&
              label.parentElement.getBoundingClientRect().right <= cell.getBoundingClientRect().right;
          });
          const sample = document.body.appendChild(document.createElement('span'));
          const roles = ['var(--success-text)', 'hsl(var(--info-foreground))', 'var(--warning-text)', 'hsl(var(--destructive))'];
          const correctColors = roles.every((color, index) => {
            sample.style.color = color;
            return getComputedStyle(cells[index].querySelector('span span')).color === getComputedStyle(sample).color;
          });
          sample.remove();
          const search = document.querySelector('button[aria-keyshortcuts]');
          const shortcut = search.querySelector('kbd');
          const prompt = search.querySelector('span');
          const baseline = el => {
            const range = new Range();
            range.selectNodeContents(el);
            return range.getBoundingClientRect().bottom;
          };
          return {
            labels: cells.map(cell => cell.innerText.trim()),
            fits, correctColors,
            shortcutFits: shortcut.offsetWidth === 0 ? prompt.offsetWidth === 1 :
              shortcut.getBoundingClientRect().right <= search.getBoundingClientRect().right &&
              prompt.scrollWidth <= prompt.clientWidth + 1,
            shortcutAligned: shortcut.offsetWidth === 0 || Math.abs(baseline(shortcut) - baseline(prompt)) < 1,
          };
        })()`);
        expect(measurements, `viewport width ${width}`).toEqual({
          labels: ["Plan complete", "Planning", "Needs confirmation", "Failed", "No runs"],
          correctColors: true,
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

// Regression: cf85672
test("apply rows keep progress aligned and only turn the chevron on the expanded resource", async () => {
  const server = await startTestServer((path) => runFixture(path, "applying"));
  const page = await createBrowser({ width: 1440, height: 900 });
  try {
    await page.goto(`${server.baseUrl}${TEST_PATHS.runDetail}`);
    await page.waitForSelector('[aria-label^="Apply details for"] svg');
    const result = await page.evaluate<string[]>(`(async () => {
      await document.fonts.ready;
      return Array.from(document.querySelectorAll('[aria-label^="Apply details for"]'), row => {
        const progress = row.querySelector('svg:not(button *)');
        const badge = progress.parentElement;
        const icon = progress.getBoundingClientRect();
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
    expect(result).toEqual(["created (1s)", "creating… [1m10s]", "Pending"]);
    const toggle = '[aria-label^="Apply details for"] button[aria-expanded]';
    const directions = () =>
      page.evaluate<string[]>(`(async () => {
      const arrows = Array.from(document.querySelectorAll('${toggle}'), button => button.querySelector('svg path'));
      await Promise.all(arrows.flatMap(path => path.ownerSVGElement.getAnimations().map(a => a.finished)));
      return arrows.map(path => {
        const { width, height } = path.getBoundingClientRect();
        return width > height ? 'down' : height > width ? 'right' : 'missing';
      });
    })()`);
    expect(await directions()).toEqual(["right", "right", "right"]);
    const proxy = '[aria-label="Apply details for terraform_data.proxy"] button[aria-expanded]';
    await page.click(proxy);
    await page.waitForSelector(`${proxy}[aria-expanded="true"]`);
    expect(await directions()).toEqual(["right", "down", "right"]);
    await page.click(proxy);
    await page.waitForSelector(`${proxy}[aria-expanded="false"]`);
    expect(await directions()).toEqual(["right", "right", "right"]);
  } finally {
    page.close();
    await server.close();
  }
}, 30000);

test("workspace tags stay on one line and the entire row highlights when a preview opens", async () => {
  const tags = [
    [],
    ["dns"],
    ["home", "monitoring"],
    ["a".repeat(100), "tag", "core", "backend"],
    Array.from({ length: 126 }, (_, index) => "tag-" + index),
  ];
  const server = await startTestServer((path) =>
    path.endsWith("/workspaces") ? workspaceList(tags.map((names) => ({ status: "applied", tags: names }))) : undefined,
  );
  const page = await createBrowser({ width: 1440, height: 900 });
  try {
    await page.goto(`${server.baseUrl}${TEST_PATHS.orgWorkspaces}`);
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
