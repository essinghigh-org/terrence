import { startWebView, WEBVIEW_STARTUP_TITLE, WEBVIEW_STARTUP_URL, withWebViewDeadline } from "./webview-lifecycle";
import { chromeBackend } from "./chrome-backend";

export type BrowserOptions = {
  width?: number;
  height?: number;
  backend?: "chrome" | "webkit";
};

export type WaitForSelectorOptions = {
  timeout?: number;
  state?: "visible" | "hidden";
};

const describeConsoleArg = (arg: unknown): string => {
  if (typeof arg === "string") return arg;
  if (typeof arg === "number" || typeof arg === "boolean" || typeof arg === "bigint") return arg.toString();
  if (typeof arg === "undefined") return "undefined";
  if (typeof arg === "symbol") return arg.description ?? "Symbol";
  if (typeof arg === "function") return arg.name || "[function]";
  if (arg === null) return "null";
  if (typeof arg !== "object") return "[unknown]";
  if ("description" in arg && typeof arg.description === "string") return arg.description;
  try {
    return JSON.stringify(arg) ?? "[object]";
  } catch {
    return "[unserializable object]";
  }
};

const INJECT_MONITOR_SCRIPT = `
(() => {
  if (window.__terrence_monitor_installed) return;
  window.__terrence_monitor_installed = true;
  window.__terrence_page_errors = window.__terrence_page_errors || [];
  window.__terrence_console_errors = window.__terrence_console_errors || [];


  window.addEventListener("error", (event) => {
    const message = event.error?.stack || event.message || String(event.error || event);
    window.__terrence_page_errors.push(message);
  });

  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    const message = reason instanceof Error ? (reason.stack || reason.message) : String(reason);
    window.__terrence_page_errors.push("Unhandled rejection: " + message);
  });

  const originalConsoleError = console.error;
  console.error = (...args) => {
    const text = args
      .map((arg) => (typeof arg === "object" ? JSON.stringify(arg) : String(arg)))
      .join(" ");
    window.__terrence_console_errors.push(text);
    originalConsoleError.apply(console, args);
  };

})()
`;

export class BrowserPage {
  readonly webview: InstanceType<typeof Bun.WebView>;
  readonly consoleErrors: string[] = [];
  readonly pageErrors: string[] = [];
  private readonly backend: "chrome" | "webkit";
  private runtimeCaptureEnabled = false;
  private readonly startupStartedAt = performance.now();
  startupStage = "constructing browser";

  constructor(options: BrowserOptions = {}) {
    this.backend = options.backend ?? (process.platform === "darwin" ? "webkit" : "chrome");
    this.traceStartup("constructing browser");
    const backend = this.backend === "chrome" ? chromeBackend() : this.backend;
    this.webview = new Bun.WebView({
      backend,
      width: options.width ?? 1440,
      height: options.height ?? 1000,
      console: (type: string, ...args: unknown[]): void => {
        if (type !== "error") return;
        this.consoleErrors.push(args.map(describeConsoleArg).join(" "));
      },
    });
    this.traceStartup("native view constructed");
  }

  private traceStartup(stage: string): void {
    this.startupStage = stage;
    if (process.env["CI"] === "true")
      console.info(`[browser] +${Math.round(performance.now() - this.startupStartedAt)}ms ${stage}`);
  }

  /** Verify the native transport before loading any application or test state. */
  async initialize(): Promise<void> {
    // Bun 1.4.4 creates an about:blank target before the first Page.navigate,
    // then waits for Page.loadEventFired. Load a distinct document rather than
    // depending on another load event for that target's existing blank page.
    this.traceStartup("navigate startup document");
    await this.webview.navigate(WEBVIEW_STARTUP_URL);
    if (this.backend === "chrome" && process.env["CI"] === "true") {
      this.traceStartup("query browser version");
      console.info("[browser] native version", await this.webview.cdp("Browser.getVersion"));
    }
    this.traceStartup("enable Runtime capture");
    await this.enableRuntimeCapture();
    this.traceStartup("evaluate handshake");
    const result = await this.webview.evaluate("document.title");
    if (result !== WEBVIEW_STARTUP_TITLE) throw new Error("WebView startup did not load the handshake document");
    this.traceStartup("startup ready");
  }

  private async evaluateBounded(script: string): Promise<unknown> {
    return withWebViewDeadline(
      () => this.webview.evaluate(script),
      `evaluate at ${this.url}: ${script.trim().slice(0, 120)}`,
      10_000,
      () => {
        this.close();
      },
    );
  }

  get url(): string {
    return this.webview.url;
  }

  async collectErrors(): Promise<{ pageErrors: string[]; consoleErrors: string[] }> {
    try {
      const result = await this.evaluate<{ pageErrors: string[]; consoleErrors: string[] }>(`
        (() => {
          const pe = window.__terrence_page_errors ? [...window.__terrence_page_errors] : [];
          const ce = window.__terrence_console_errors ? [...window.__terrence_console_errors] : [];
          if (window.__terrence_page_errors) window.__terrence_page_errors.length = 0;
          if (window.__terrence_console_errors) window.__terrence_console_errors.length = 0;
          return { pageErrors: pe, consoleErrors: ce };
        })()
      `);
      if (result && Array.isArray(result.pageErrors)) {
        this.pageErrors.push(...result.pageErrors);
      }
      if (result && Array.isArray(result.consoleErrors)) {
        this.consoleErrors.push(...result.consoleErrors);
      }
    } catch {
      // WebView might be closed or navigating
    }
    return { pageErrors: this.pageErrors, consoleErrors: this.consoleErrors };
  }

  private async enableRuntimeCapture(): Promise<void> {
    if (this.backend !== "chrome" || this.runtimeCaptureEnabled) return;
    await this.webview.cdp("Runtime.enable");
    this.webview.addEventListener("Runtime.exceptionThrown", (event: Event): void => {
      const details = (
        event as MessageEvent<{
          exceptionDetails?: { text?: string; exception?: { description?: string } };
        }>
      ).data.exceptionDetails;
      this.pageErrors.push(details?.exception?.description ?? details?.text ?? "Unknown page exception");
    });
    this.webview.addEventListener("Runtime.consoleAPICalled", (event: Event): void => {
      const data = (
        event as MessageEvent<{
          type?: string;
          args?: { description?: string; value?: unknown }[];
        }>
      ).data;
      if (data.type !== "error") return;
      this.consoleErrors.push(
        (data.args ?? []).map((arg): string => arg.description ?? describeConsoleArg(arg.value)).join(" "),
      );
    });
    this.runtimeCaptureEnabled = true;
  }

  /**
   * Navigate, tolerating a still-committing initial navigation. Fresh WebView
   * instances occasionally report ERR_INVALID_STATE ("a navigation is already
   * pending") on the first navigate call under xvfb; settle briefly and retry
   * instead of failing the test.
   */
  private async navigateSettled(url: string): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await withWebViewDeadline(
          () => this.webview.navigate(url),
          `navigate to ${url}`,
          10_000,
          () => {
            this.close();
          },
        );
        return;
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        const message = error instanceof Error ? error.message : String(error);
        const pendingNavigation = code === "ERR_INVALID_STATE" || message.includes("navigation is already pending");
        if (!pendingNavigation || attempt >= 19) throw error;
        await Bun.sleep(100);
      }
    }
  }

  async goto(url: string): Promise<void> {
    await this.navigateSettled(url);
    // waitForSelector at each call site observes the actual application state.
    await this.evaluateBounded(INJECT_MONITOR_SCRIPT);
  }

  async evaluate<T = unknown>(fnOrScript: string | ((...args: unknown[]) => unknown), ...args: unknown[]): Promise<T> {
    let script: string;
    if (typeof fnOrScript === "function") {
      script = `(${fnOrScript.toString()})(${args.map((a) => JSON.stringify(a)).join(",")})`;
    } else {
      script = fnOrScript;
    }
    const result = (await this.evaluateBounded(script)) as T;
    return result;
  }

  async waitForSelector(selector: string, options: WaitForSelectorOptions = {}): Promise<boolean> {
    const timeout = options.timeout ?? 10000;
    const state = options.state ?? "visible";
    const start = Date.now();

    while (Date.now() - start < timeout) {
      const isMatch = await this.evaluate<boolean>(`
        (() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) return ${state === "hidden"};
          const rect = el.getBoundingClientRect();
          const style = window.getComputedStyle(el);
          const visible = rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
          return ${state === "visible"} ? visible : !visible;
        })()
      `).catch(() => false);

      if (isMatch) return true;
      await Bun.sleep(50);
    }
    throw new Error(`Timeout waiting for selector "${selector}" with state "${state}"`);
  }

  async waitForURL(path: string, options: { timeout?: number } = {}): Promise<void> {
    const timeout = options.timeout ?? 10000;
    const start = Date.now();
    while (Date.now() - start < timeout) {
      // WebView.url can lag same-document history traversal; read the actual page.
      if ((await this.evaluate<string>("window.location.pathname")) === path) return;
      await Bun.sleep(50);
    }
    throw new Error(`Timeout waiting for URL matching ${path}, current URL is "${this.webview.url}"`);
  }

  async click(selector: string): Promise<void> {
    const found = await this.evaluate<boolean>(`
      (() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        el.scrollIntoView({ block: "center", inline: "center" });
        el.click();
        return true;
      })()
    `);
    if (!found) {
      throw new Error(`Element not found for click: ${selector}`);
    }
  }

  async fill(selector: string, value: string): Promise<void> {
    const found = await this.evaluate<boolean>(`
      (() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        el.focus();
        const prototype = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(prototype, "value").set.call(el, ${JSON.stringify(value)});
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      })()
    `);
    if (!found) {
      throw new Error(`Element not found for fill: ${selector}`);
    }
  }

  close(): void {
    try {
      this.webview.close();
    } catch {}
  }
}

export async function createBrowser(options: BrowserOptions = {}): Promise<BrowserPage> {
  return startWebView(
    () => new BrowserPage(options),
    (page) => page.initialize(),
  );
}
