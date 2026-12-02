import { expect, test } from "bun:test";
import type { SystemTrayDefinition } from "../tray/systemTrayDefinition";
import {
  applyTrayDefaults,
  resolveWindowPlacement,
} from "./windowingAppConfig";

const Clock = () => null;
const TRAY: SystemTrayDefinition<"clock" | "layout" | "volume"> = {
  apps: {
    clock: { component: Clock, title: "Clock" },
    layout: { component: Clock, title: "Layout" },
    volume: { component: Clock, defaultEnabled: false, title: "Volume" },
  },
  order: ["layout", "clock", "volume"],
};

test("a tray without host defaults keeps its definition", () => {
  expect(applyTrayDefaults({ definition: TRAY, storageKey: "tray" })).toBe(
    TRAY,
  );
});

test("host defaults override each named app's own default", () => {
  const {
    apps: { clock, layout, volume },
    order,
  } = applyTrayDefaults({
    defaults: { layout: false, volume: true },
    definition: TRAY,
    storageKey: "tray",
  });
  expect(layout?.defaultEnabled).toBe(false);
  expect(volume?.defaultEnabled).toBe(true);
  expect(clock).toBe(TRAY.apps.clock);
  expect(order).toEqual(TRAY.order);
});

test("a tray app named like an Object member keeps its own default", () => {
  const { apps } = applyTrayDefaults({
    defaults: {},
    definition: {
      apps: { constructor: { component: Clock, title: "Constructor" } },
      order: ["constructor"],
    },
    storageKey: "tray",
  });
  const app = new Map(Object.entries(apps)).get("constructor");
  expect(app?.title).toBe("Constructor");
  expect(app?.defaultEnabled).toBeUndefined();
});

test("windows open where the launcher puts them without window settings", () => {
  expect(resolveWindowPlacement(undefined)).toBeUndefined();
  expect(resolveWindowPlacement({})).toBeUndefined();
  const placeWindow = () => ({ fitToContent: true });
  expect(resolveWindowPlacement({ placeWindow })).toBe(placeWindow);
});

test("maximized opens every window maximized unless the host's placement says otherwise", () => {
  const maximized = resolveWindowPlacement({ maximized: true });
  expect(maximized?.({ appId: "notes" })).toEqual({ maximized: true });

  const placed = resolveWindowPlacement({
    maximized: true,
    placeWindow: ({ appId }) =>
      appId === "clock"
        ? { maximized: false, size: { height: 100, width: 100 } }
        : { fitToContent: true },
  });
  expect(placed?.({ appId: "notes" })).toEqual({
    fitToContent: true,
    maximized: true,
  });
  expect(placed?.({ appId: "clock" })).toEqual({
    maximized: false,
    size: { height: 100, width: 100 },
  });
});
