import { afterEach, expect, jest, mock, test } from "bun:test";
import {
  SystemTray,
  type SystemTrayDefinition,
  SystemTrayProvider,
} from "@tearleads/windowing";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { ComponentProps } from "react";
import { SyncStatusPopover } from "./SyncStatusPopover";
import {
  SyncStatusIndicatorView,
  SyncStatusTrayControl,
} from "./SyncStatusTrayApp";

afterEach(() => {
  cleanup();
  jest.useRealTimers();
});

/** The collapsed tray button, and a lookup in what it draws. */
function renderIndicator(
  status: ComponentProps<typeof SyncStatusIndicatorView>["status"],
  title: string,
) {
  const { container, getByRole } = render(
    <SyncStatusIndicatorView
      expanded={false}
      onToggle={() => {}}
      status={status}
      title={title}
    />,
  );
  return {
    button: getByRole("button"),
    drawn: (selector: string) => container.querySelector(selector),
  };
}

test("renders a green synced dot with the status as the button label", () => {
  const { button, drawn } = renderIndicator("synced", "All changes synced");

  expect(button.getAttribute("aria-label")).toBe("All changes synced");
  expect(button.getAttribute("aria-expanded")).toBe("false");
  expect(drawn(".sync-glyph--dot.sync-glyph--synced")).not.toBeNull();
  expect(drawn("svg")).toBeNull();
});

test("renders a syncing ring, not an alarm, while content is still arriving", () => {
  const { drawn } = renderIndicator("syncing", "Syncing updates…");

  expect(drawn(".sync-glyph--dot.sync-glyph--syncing")).not.toBeNull();
  expect(drawn("svg")).toBeNull();
});

test("renders a muted ring, not the checking dot, when nothing can sync yet", () => {
  const { button, drawn } = renderIndicator(
    "inactive",
    "Not syncing — this device has no identity yet",
  );

  expect(button.getAttribute("aria-label")).toBe(
    "Not syncing — this device has no identity yet",
  );
  expect(drawn(".sync-glyph--dot.sync-glyph--inactive")).not.toBeNull();
  expect(drawn(".sync-glyph--loading")).toBeNull();
});

test("renders a calm pending dot for unflushed data", () => {
  const { drawn } = renderIndicator("pending", "3 changes not yet synced");

  expect(drawn(".sync-glyph--dot.sync-glyph--pending")).not.toBeNull();
  expect(drawn("svg")).toBeNull();
});

test("renders offline and reconnecting states calmly without danger styling", () => {
  const cases = [
    {
      selector: "svg.sync-glyph--offline",
      status: "offline" as const,
      title: "Offline — all changes synced",
      withoutSelector: ".sync-glyph--dot",
    },
    {
      selector: ".sync-glyph--dot.sync-glyph--reconnecting",
      status: "reconnecting" as const,
      title: "Trouble syncing — retrying automatically",
      withoutSelector: "svg",
    },
  ];
  for (const entry of cases) {
    const { button, drawn } = renderIndicator(entry.status, entry.title);
    expect(button.getAttribute("aria-label")).toBe(entry.title);
    expect(drawn(entry.selector)).not.toBeNull();
    expect(drawn(entry.withoutSelector)).toBeNull();
    cleanup();
  }
});

test("renders a warning glyph (not a dot) when billing blocks sync", () => {
  const { button, drawn } = renderIndicator(
    "billing",
    "Free trial ended — sync paused. Update billing to resume.",
  );

  expect(button.getAttribute("aria-label")).toContain("Free trial ended");
  expect(drawn("svg.sync-glyph--billing")).not.toBeNull();
  expect(drawn(".sync-glyph--dot")).toBeNull();
});

test("renders a danger warning glyph for terminal write failures", () => {
  const { button, drawn } = renderIndicator(
    "error",
    "1 change failed to sync — Write access denied by the server (403)",
  );

  expect(button.getAttribute("aria-label")).toContain("failed to sync");
  expect(drawn("svg.sync-glyph--error")).not.toBeNull();
  expect(drawn(".sync-glyph--dot")).toBeNull();
});

test("reflects the expanded state and calls onToggle when clicked", () => {
  const onToggle = mock(() => {});
  const { getByRole } = render(
    <SyncStatusIndicatorView
      expanded={true}
      onToggle={onToggle}
      status="pending"
      title="1 change not yet synced"
    />,
  );

  const button = getByRole("button");
  expect(button.getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(button);
  expect(onToggle).toHaveBeenCalledTimes(1);
});

function SyncedTrayControl() {
  return (
    <SyncStatusTrayControl
      renderPopover={() => (
        <SyncStatusPopover
          actions={[]}
          details={[]}
          title="All changes synced"
        />
      )}
      status="synced"
      title="All changes synced"
    />
  );
}

const SYNC_ONLY_TRAY: SystemTrayDefinition<"sync-status"> = {
  apps: {
    "sync-status": { component: SyncedTrayControl, title: "Sync Status" },
  },
  order: ["sync-status"],
};

// LONG_PRESS_DELAY_MS in windowing's useLongPress is 450ms; wait past it.
const PAST_LONG_PRESS_MS = 550;

for (const gesture of ["right-click", "long press"] as const) {
  test(`a ${gesture} on the open popover's trigger shows only the tray's menu`, async () => {
    if (gesture === "long press") {
      jest.useFakeTimers();
    }
    const { baseElement, getByRole } = render(
      <SystemTrayProvider
        definition={SYNC_ONLY_TRAY}
        storageKey="test.sync.tray"
      >
        <SystemTray />
      </SystemTrayProvider>,
    );
    const trigger = getByRole("button", { name: "All changes synced" });
    const menuLabels = () =>
      Array.from(baseElement.querySelectorAll(".menu"), (menu) =>
        menu.textContent?.trim(),
      );

    fireEvent.click(trigger);
    expect(menuLabels()).toEqual(["All changes synced"]);

    if (gesture === "right-click") {
      fireEvent.contextMenu(trigger, { clientX: 10, clientY: 10 });
    } else {
      fireEvent.pointerDown(trigger, {
        clientX: 10,
        clientY: 10,
        pointerType: "touch",
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(PAST_LONG_PRESS_MS);
      });
    }
    expect(menuLabels()).toEqual(["Disable Sync Status"]);
  });
}

test("popover shows the status and its details, and no action when none applies", () => {
  const { getByText, queryByRole } = render(
    <SyncStatusPopover
      actions={[]}
      details={["Changes to upload: none", "Downloads: none waiting"]}
      title="All changes synced"
    />,
  );

  expect(getByText("All changes synced")).not.toBeNull();
  expect(getByText("Changes to upload: none")).not.toBeNull();
  expect(getByText("Downloads: none waiting")).not.toBeNull();
  expect(queryByRole("button")).toBeNull();
});

test("popover lists its actions in order and runs the one chosen", () => {
  const syncNow = mock(() => {});
  const openDownloads = mock(() => {});
  const { getAllByRole } = render(
    <SyncStatusPopover
      actions={[
        { id: "sync-now", label: "Sync now", onSelect: syncNow },
        { id: "downloads", label: "View downloads", onSelect: openDownloads },
      ]}
      details={["Downloads: 42 waiting"]}
      title="Downloading updates…"
    />,
  );

  const [syncAction, downloadsAction] = getAllByRole("button");
  expect(syncAction?.textContent).toBe("Sync now");
  expect(downloadsAction?.textContent).toBe("View downloads");
  fireEvent.click(downloadsAction as HTMLElement);
  expect(openDownloads).toHaveBeenCalledTimes(1);
  expect(syncNow).not.toHaveBeenCalled();
});
