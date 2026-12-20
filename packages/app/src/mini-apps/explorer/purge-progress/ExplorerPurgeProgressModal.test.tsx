import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ExplorerPurgeProgressModal } from "./ExplorerPurgeProgressModal";
import type { ExplorerPurgeRunState } from "./useExplorerPurgeRun";

afterEach(() => cleanup());

function renderRun(run: Partial<ExplorerPurgeRunState>) {
  render(
    <ExplorerPurgeProgressModal
      onCancel={() => {}}
      onClose={() => {}}
      run={{
        error: null,
        kind: "container",
        moveSettlement: null,
        progress: null,
        status: "running",
        title: "Deleting",
        ...run,
      }}
    />,
  );
}

test("a purge waiting on a queued move says it is finishing the move", () => {
  renderRun({ moveSettlement: "waiting" });
  expect(screen.getByText("Finishing move to Trash…")).toBeTruthy();
});

for (const [name, progress, text] of [
  [
    "that nothing is known of may have deleted items",
    null,
    "Stopped. Some items may have been deleted.",
  ],
  [
    "that has only kept items so far may have deleted some",
    { completedCount: 0, failedCount: 1, totalCount: 2 },
    "Stopped. Some items may have been deleted.",
  ],
  [
    "that has deleted items says how many",
    { completedCount: 9, failedCount: 1, totalCount: 30 },
    "Stopped. At least 9 of 30 items were deleted.",
  ],
] as const) {
  test(`a stopped purge ${name}`, () => {
    renderRun({ progress, status: "cancelled" });
    expect(screen.getByText(text)).toBeTruthy();
  });
}

test("a purge that nobody waits for any longer may still delete items", () => {
  renderRun({ status: "unanswered" });
  expect(
    screen.getByText(
      "This is taking too long. Some items may still be deleted in the background. Look again in a minute.",
    ),
  ).toBeTruthy();
  expect(screen.getByRole("button", { name: "Close" })).toBeTruthy();
});

test("escape ignores a running purge, closes once settled, and restores focus", () => {
  const opener = document.createElement("button");
  document.body.append(opener);
  opener.focus();

  try {
    let closeCount = 0;
    const baseRun: ExplorerPurgeRunState = {
      error: null,
      kind: "container",
      moveSettlement: null,
      progress: null,
      status: "running",
      title: "Deleting",
    };
    const view = render(
      <ExplorerPurgeProgressModal
        onCancel={() => undefined}
        onClose={() => {
          closeCount += 1;
        }}
        run={baseRun}
      />,
    );

    expect(document.activeElement).toBe(
      view.getByRole("button", { name: "Stop" }),
    );
    fireEvent.keyDown(document, { key: "Escape" });
    expect(closeCount).toBe(0);

    view.rerender(
      <ExplorerPurgeProgressModal
        onCancel={() => undefined}
        onClose={() => {
          closeCount += 1;
        }}
        run={{ ...baseRun, status: "done" }}
      />,
    );
    fireEvent.keyDown(document, { key: "Escape" });
    expect(closeCount).toBe(1);

    view.rerender(
      <ExplorerPurgeProgressModal
        onCancel={() => undefined}
        onClose={() => undefined}
        run={null}
      />,
    );
    expect(document.activeElement).toBe(opener);
  } finally {
    opener.remove();
  }
});
