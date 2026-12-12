import { expect, test } from "bun:test";
import { render } from "@testing-library/react";
import {
  ExplorerFolderStatus,
  resolveExplorerFolderState,
} from "./ExplorerFolderStatus";

test("an empty local tree progresses from loading to syncing to a settled folder panel", () => {
  const local = {
    ready: true,
    count: 0,
    knownCount: 0,
    online: true,
    refreshing: false,
    startupPending: false,
    syncActive: false,
  };
  const state = (changes: Partial<typeof local>) =>
    resolveExplorerFolderState({ ...local, ...changes });
  const view = render(<ExplorerFolderStatus state={state({ ready: false })} />);
  expect(view.getByRole("status").textContent).toContain(
    "Loading your workspace",
  );
  view.rerender(<ExplorerFolderStatus state={state({ refreshing: true })} />);
  expect(view.getByRole("status").textContent).toContain("Syncing folders");
  view.rerender(<ExplorerFolderStatus state={state({})} />);
  expect(view.queryByRole("status")).toBeNull();
  expect(
    view.getByRole("heading", { name: "No folders on this device" }),
  ).toBeTruthy();
  expect(state({ startupPending: true })).toBe("loading");
  expect(state({ knownCount: 1 })).toBe("unavailable");
  expect(state({ count: 1, refreshing: true, startupPending: true })).toBe(
    "available",
  );
  view.unmount();
});

test("known folders still being pulled by sync read as syncing, not unavailable", () => {
  // A restored identity lists its folders before their names arrive;
  // structural sync pulls those after the listing settles.
  const listed = {
    ready: true,
    count: 0,
    knownCount: 3,
    online: true,
    refreshing: false,
    startupPending: false,
    syncActive: true,
  };
  expect(resolveExplorerFolderState(listed)).toBe("syncing");
  expect(resolveExplorerFolderState({ ...listed, syncActive: false })).toBe(
    "unavailable",
  );
  // Offline, nothing arrives until the reconnect's catch-up, which starts by
  // itself, so the panel says so instead of asking for a refresh.
  expect(resolveExplorerFolderState({ ...listed, online: false })).toBe(
    "offline",
  );
  expect(
    resolveExplorerFolderState({ ...listed, knownCount: 0, online: false }),
  ).toBe("offline");
  expect(
    resolveExplorerFolderState({ ...listed, online: false, refreshing: true }),
  ).toBe("offline");
});

test("each settled panel says what the user can do", () => {
  const view = render(<ExplorerFolderStatus state="offline" />);
  expect(view.getByRole("heading", { name: "You’re offline" })).toBeTruthy();
  expect(view.container.textContent).toContain(
    "load automatically when this device is back online",
  );
  expect(view.container.textContent).not.toContain("Refresh");
  view.rerender(<ExplorerFolderStatus state="unavailable" />);
  expect(view.container.textContent).toContain(
    "Refresh Explorer to try loading folder names again.",
  );
  view.rerender(<ExplorerFolderStatus state="empty" />);
  expect(view.container.textContent).toContain(
    "Refresh Explorer to check for folders you can access.",
  );
  view.unmount();
});
