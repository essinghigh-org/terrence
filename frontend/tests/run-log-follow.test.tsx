import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { MAX_LOG_DISPLAY_CHARS } from "../src/lib/log-display";
import { RunLogOutput } from "../src/components/RunLogOutput";

afterEach(cleanup);

test("live logs follow smoothly, pause on upward scrolling, and respect reduced motion", () => {
  const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");
  let reduced = false;
  Object.defineProperty(window, "matchMedia", { configurable: true, value: () => ({ matches: reduced }) });
  try {
    const view = render(
      <RunLogOutput active={false} className="">
        first
      </RunLogOutput>,
    );
    const pane = view.getByText("first");
    const calls: ScrollToOptions[] = [];
    Object.defineProperties(pane, {
      clientHeight: { value: 100 },
      scrollHeight: { value: 1000, configurable: true },
      scrollTo: {
        value: (options: ScrollToOptions) => {
          calls.push(options);
        },
      },
    });
    view.rerender(
      <RunLogOutput active className="">
        first
      </RunLogOutput>,
    );
    expect(calls.at(-1)).toEqual({ top: 1000, behavior: "instant" });
    pane.scrollTop = 900;
    fireEvent.scroll(pane);
    Object.defineProperty(pane, "scrollHeight", { value: 1100 });
    view.rerender(
      <RunLogOutput active className="">
        second
      </RunLogOutput>,
    );
    expect(calls.at(-1)).toEqual({ top: 1100, behavior: "smooth" });
    // Intermediate events from a smooth downward scroll must not disable following.
    pane.scrollTop = 940;
    fireEvent.scroll(pane);
    view.rerender(
      <RunLogOutput active className="">
        third
      </RunLogOutput>,
    );
    expect(calls).toHaveLength(3);
    pane.scrollTop = 500;
    fireEvent.scroll(pane);
    view.rerender(
      <RunLogOutput active className="">
        fourth
      </RunLogOutput>,
    );
    expect(calls).toHaveLength(3);
    pane.scrollTop = 1000;
    fireEvent.scroll(pane);
    reduced = true;
    view.rerender(
      <RunLogOutput active={false} className="">
        finished
      </RunLogOutput>,
    );
    expect(calls.at(-1)).toEqual({ top: 1100, behavior: "instant" });
    expect(calls).toHaveLength(4);
  } finally {
    if (originalMatchMedia) Object.defineProperty(window, "matchMedia", originalMatchMedia);
    else Reflect.deleteProperty(window, "matchMedia");
  }
});

test("operational log controls expose phase navigation, search counts, safe download, and pause state", () => {
  const phaseChange = mock((_phase: "plan" | "apply"): void => undefined);
  const toggleWrap = mock((): void => undefined);
  const view = render(
    <RunLogOutput
      active
      className=""
      phase="plan"
      logUrl="https://terrence.test/api/v2/runs/run-1/plan/log/token"
      onPhaseChange={phaseChange}
      onToggleWrap={toggleWrap}
    >
      {"INFO ready\nERROR failed\n"}
    </RunLogOutput>,
  );

  expect(view.getByRole("toolbar", { name: "Plan log controls" })).toBeTruthy();
  fireEvent.change(view.getByRole("combobox", { name: "Log phase" }), { target: { value: "apply" } });
  expect(phaseChange).toHaveBeenCalledWith("apply");
  fireEvent.input(view.getByRole("searchbox", { name: "Search loaded log output" }), { target: { value: "error" } });
  expect(view.getByText("1 match")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Pause following log" }));
  expect(view.getByRole("button", { name: "Follow log output" })).toBeTruthy();
  expect(view.getByRole("link", { name: "Download raw log" }).getAttribute("href")).toContain("https://terrence.test");
  expect(view.getByRole("link", { name: "Download raw log" }).getAttribute("title")).toContain("may contain secrets");
  expect(view.getByText("May contain secrets")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: /Wrap/ }));
  expect(toggleWrap).toHaveBeenCalledTimes(1);
});

// Regression: 2f2b55a 742b959
test("pausing a long log counts a partial line once and retains the latest failure", () => {
  const output = (log: string): React.JSX.Element => (
    <RunLogOutput active phase="apply" className="">
      {log}
    </RunLogOutput>
  );
  const progress = "aws_instance.web: Still creating... [10s elapsed]\r\n";
  const log = "Initializing…\r\n" + progress.repeat(Math.ceil(MAX_LOG_DISPLAY_CHARS / progress.length));
  const view = render(output(log));
  const pane = view.getByRole("region");
  expect(pane.textContent).not.toContain("Initializing…");
  expect(pane.textContent).toContain("truncated");
  fireEvent.click(view.getByRole("button", { name: "Pause following log" }));
  view.rerender(output(log + "Error: Instance creation failed\r\n  on main."));
  expect(view.getByText(/2 new lines/)).toBeTruthy();
  view.rerender(output(log + "Error: Instance creation failed\r\n  on main.tf line 8\r\n"));
  expect(view.getByText(/2 new lines/)).toBeTruthy();
  expect(pane.textContent).toContain("Error: Instance creation failed");
  fireEvent.click(view.getByRole("button", { name: "Follow log output" }));
  expect(view.queryByText(/new lines/)).toBeNull();
});

test("search moves through literal matches without changing the log or following the stream", () => {
  const text = "İnfo: [a.1]*\nERROR: [A.1]*\n[aX1]";
  const view = render(
    <RunLogOutput active phase="apply" className="">
      {text}
    </RunLogOutput>,
  );
  const input = view.getByRole("searchbox");
  const pane = view.getByRole("region");
  input.focus();
  fireEvent.input(input, { target: { value: "[a.1]*" } });
  expect(view.getByText("2 matches")).toBeTruthy();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(pane.querySelector("mark")?.textContent).toBe("[a.1]*");
  expect(view.getByText("1 of 2")).toBeTruthy();
  expect(view.getByRole("button", { name: "Follow log output" })).toBeTruthy();
  fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
  expect(pane.querySelector("mark")?.textContent).toBe("[A.1]*");
  expect(view.getByText("2 of 2")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Next match" }));
  expect(view.getByText("1 of 2")).toBeTruthy();
  expect(pane.textContent).toBe(text);
  fireEvent.keyDown(input, { key: "Escape" });
  expect(pane.querySelector("mark")).toBeNull();
  expect(pane.textContent).toBe(text);
});
