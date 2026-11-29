import { afterEach, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { WindowStatusBar } from "./WindowStatusBar";
import {
  useWindowStatusBar,
  WindowStatusBarProvider,
} from "./WindowStatusBarContext";

afterEach(cleanup);

function Claimant({ content }: { content: ReactNode }) {
  useWindowStatusBar(content);
  return null;
}

function ClaimedStatusBar({
  claimed = true,
  content = null,
  text,
  visible,
}: {
  claimed?: boolean;
  content?: ReactNode;
  text?: string;
  visible?: boolean;
}) {
  return (
    <WindowStatusBarProvider>
      {claimed ? <Claimant content={content} /> : null}
      <WindowStatusBar
        {...(text === undefined ? {} : { text })}
        {...(visible === undefined ? {} : { visible })}
      />
    </WindowStatusBarProvider>
  );
}

function getBar(container: HTMLElement): Element {
  const bar = container.querySelector(".window-statusbar");
  if (!bar) {
    throw new Error("Expected the status bar to be mounted.");
  }
  return bar;
}

test("collapses the bar without a status message or a claim", () => {
  const view = render(<WindowStatusBar />);

  expect(view.container.querySelector(".window-statusbar--shown")).toBeNull();
  expect(getBar(view.container).classList).toContain(
    "window-statusbar--collapsed",
  );
});

test("shows the bar while a status message is showing", () => {
  const view = render(<WindowStatusBar text="Saved." />);

  const bar = view.container.querySelector(".window-statusbar--shown");
  expect(bar).toBeTruthy();
  expect(bar?.textContent).toBe("Saved.");
});

test("keeps the live region mounted so messages are announced", () => {
  // A live region only announces when text changes on an already-mounted
  // element, so the region must outlive any individual message.
  const view = render(<WindowStatusBar />);
  const region = view.getByRole("status");

  view.rerender(<WindowStatusBar text="Saved." />);

  expect(view.getByRole("status")).toBe(region);
  expect(region.textContent).toBe("Saved.");
});

test("a claimed bar stays shown with no content and no message", () => {
  const view = render(<ClaimedStatusBar />);

  expect(getBar(view.container).classList).toContain("window-statusbar--shown");
});

test("claimed content shows outside the live region, beside the message", () => {
  const view = render(
    <ClaimedStatusBar content={<span>Indexing 3 of 9</span>} text="Copied." />,
  );

  const bar = getBar(view.container);
  const region = view.getByRole("status");
  expect(bar.textContent).toBe("Indexing 3 of 9Copied.");
  // Ticking progress must not be announced on every tick.
  expect(region.textContent).toBe("Copied.");
  expect(bar.querySelector(".window-statusbar-content")?.textContent).toBe(
    "Indexing 3 of 9",
  );
});

test("the bar stays shown while claimed content changes, then releases", () => {
  const view = render(<ClaimedStatusBar content={<span>3 of 9</span>} />);
  const bar = getBar(view.container);

  view.rerender(<ClaimedStatusBar content={null} />);
  expect(getBar(view.container)).toBe(bar);
  expect(bar.classList).toContain("window-statusbar--shown");
  expect(bar.querySelector(".window-statusbar-content")?.textContent).toBe("");

  view.rerender(<ClaimedStatusBar claimed={false} />);
  expect(bar.classList).toContain("window-statusbar--collapsed");
  expect(bar.querySelector(".window-statusbar-content")).toBeNull();
});

test("hiding a claimed bar keeps its message for assistive technology", () => {
  const view = render(
    <ClaimedStatusBar
      content={<span>3 of 9</span>}
      text="Moving window."
      visible={false}
    />,
  );

  const bar = getBar(view.container);
  expect(bar.classList).toContain("window-statusbar--hidden");
  expect(view.getByRole("status").textContent).toBe("Moving window.");
});
