import { afterEach, expect, test } from "bun:test";
import type { SystemMonitorTabId } from "./routes";
import {
  DEFAULT_SYSTEM_MONITOR_MODE,
  loadSystemMonitorMode,
  saveSystemMonitorMode,
  systemMonitorModeStorageKey,
} from "./systemMonitorMode";
import {
  initialSystemMonitorPlacement,
  type SystemMonitorPlacement,
  type SystemMonitorPlacementEvent,
  systemMonitorPlacementMode,
  transitionSystemMonitorPlacement,
} from "./systemMonitorPlacementMachine";

const KEY = systemMonitorModeStorageKey("left");

afterEach(() => {
  globalThis.localStorage.clear();
});

test("defaults to windowed when nothing is stored", () => {
  expect(DEFAULT_SYSTEM_MONITOR_MODE).toBe("windowed");
  expect(loadSystemMonitorMode(KEY)).toBe("windowed");
});

test("round-trips a saved mode (load reads what save wrote)", () => {
  saveSystemMonitorMode(KEY, "pinned");
  expect(loadSystemMonitorMode(KEY)).toBe("pinned");

  saveSystemMonitorMode(KEY, "windowed");
  expect(loadSystemMonitorMode(KEY)).toBe("windowed");
});

test("falls back to the default for an unrecognized stored value", () => {
  globalThis.localStorage.setItem(KEY, "bogus");
  expect(loadSystemMonitorMode(KEY)).toBe("windowed");
});

test("keys are distinct per pane side", () => {
  expect(systemMonitorModeStorageKey("left")).not.toBe(
    systemMonitorModeStorageKey("right"),
  );
});

type Status = SystemMonitorPlacement["status"];

const PINNED_TABS: ReadonlyArray<SystemMonitorTabId> = ["logs", "status"];
const WINDOW_ONLY_TABS: ReadonlyArray<SystemMonitorTabId> = [
  "environment",
  "feature-flags",
  "requests",
  "security",
  "seed",
];

function next(status: Status, event: SystemMonitorPlacementEvent): Status {
  return transitionSystemMonitorPlacement({ status }, event).status;
}

const TRANSITIONS: ReadonlyArray<{
  event: SystemMonitorPlacementEvent;
  to: Readonly<Record<Status, Status>>;
}> = [
  {
    event: { type: "pin-chosen" },
    to: {
      pinned: "pinned",
      "pinned-closing": "pinned-closing",
      windowed: "pinned-closing",
    },
  },
  {
    event: { type: "window-chosen" },
    to: {
      pinned: "windowed",
      "pinned-closing": "windowed",
      windowed: "windowed",
    },
  },
  {
    event: { type: "window-closed" },
    to: {
      pinned: "pinned",
      "pinned-closing": "pinned",
      windowed: "windowed",
    },
  },
  ...PINNED_TABS.map((tab) => ({
    event: { tab, type: "window-opened" } as const,
    to: {
      pinned: "pinned-closing",
      "pinned-closing": "pinned-closing",
      windowed: "windowed",
    } as const,
  })),
  ...WINDOW_ONLY_TABS.map((tab) => ({
    event: { tab, type: "window-opened" } as const,
    to: {
      pinned: "windowed",
      "pinned-closing": "windowed",
      windowed: "windowed",
    } as const,
  })),
];

for (const { event, to } of TRANSITIONS) {
  const name = event.type === "window-opened" ? ` at ${event.tab}` : "";
  test(`${event.type}${name} moves every placement as the table says`, () => {
    expect({
      pinned: next("pinned", event),
      "pinned-closing": next("pinned-closing", event),
      windowed: next("windowed", event),
    }).toEqual(to);
  });
}

test("an event that changes nothing keeps the same state", () => {
  const windowed = initialSystemMonitorPlacement("windowed");
  const opened = { tab: "security", type: "window-opened" } as const;
  expect(transitionSystemMonitorPlacement(windowed, opened)).toBe(windowed);
  const pinned = initialSystemMonitorPlacement("pinned");
  expect(
    transitionSystemMonitorPlacement(pinned, { type: "window-closed" }),
  ).toBe(pinned);
});

test("a stored choice round-trips, and a closing window counts as pinned", () => {
  for (const mode of ["pinned", "windowed"] as const) {
    expect(
      systemMonitorPlacementMode(initialSystemMonitorPlacement(mode)),
    ).toBe(mode);
  }
  expect(systemMonitorPlacementMode({ status: "pinned-closing" })).toBe(
    "pinned",
  );
});
