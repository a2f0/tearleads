import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { useEffect, useMemo } from "react";
import { Window } from "./Window";
import {
  useWindowActions,
  useWindowStateData,
  WindowStateProvider,
} from "./WindowStateProvider";
import { useWindowStatusBar } from "./WindowStatusBarContext";

afterEach(cleanup);

function StatusBarContent() {
  const content = useMemo(() => <span>Indexing 3 of 9</span>, []);
  useWindowStatusBar(content);
  return <div>Main Content</div>;
}

function StatusBarDefaultHarness({
  initialShowStatusBar,
}: {
  initialShowStatusBar?: boolean;
}) {
  const { create } = useWindowActions();
  const { windows } = useWindowStateData();

  useEffect(() => {
    create(
      "Status Bar Defaults",
      0,
      0,
      StatusBarContent,
      initialShowStatusBar === undefined ? {} : { initialShowStatusBar },
    );
  }, [create, initialShowStatusBar]);

  return windows.map((window) => (
    <Window key={window.id} windowId={window.id} />
  ));
}

function renderHarness(initialShowStatusBar?: boolean) {
  return render(
    <WindowStateProvider>
      <StatusBarDefaultHarness
        {...(initialShowStatusBar === undefined
          ? {}
          : { initialShowStatusBar })}
      />
    </WindowStateProvider>,
  );
}

function statusBarState(container: HTMLElement): string | undefined {
  const bar = container.querySelector(".window-statusbar");
  return [...(bar?.classList ?? [])].find((name) =>
    name.startsWith("window-statusbar--"),
  );
}

test("a window shows its claimed status bar by default", async () => {
  const view = renderHarness();

  await waitFor(() => {
    expect(view.getByText("Main Content")).toBeTruthy();
  });
  expect(statusBarState(view.container)).toBe("window-statusbar--shown");
  expect(view.getByText("Indexing 3 of 9")).toBeTruthy();

  fireEvent.click(view.getByText("View"));
  await waitFor(() => {
    expect(view.getByText("Hide Status Bar")).toBeTruthy();
  });
});

test("a window can start with its status bar hidden and show it from View", async () => {
  const view = renderHarness(false);

  await waitFor(() => {
    expect(view.getByText("Main Content")).toBeTruthy();
  });
  expect(statusBarState(view.container)).toBe("window-statusbar--hidden");
  expect(view.queryByText("Indexing 3 of 9")).toBeNull();

  fireEvent.click(view.getByText("View"));
  await waitFor(() => {
    expect(view.getByText("Show Status Bar")).toBeTruthy();
  });
  fireEvent.click(view.getByText("Show Status Bar"));

  await waitFor(() => {
    expect(statusBarState(view.container)).toBe("window-statusbar--shown");
  });
  expect(view.getByText("Indexing 3 of 9")).toBeTruthy();
});
