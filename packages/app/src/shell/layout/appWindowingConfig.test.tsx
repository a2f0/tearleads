import { afterEach, expect, test } from "bun:test";
import {
  useOptionalSystemTray,
  useWindowStateData,
  WindowingAppLauncher,
  WindowingAppProvider,
} from "@tearleads/windowing";
import { cleanup, renderHook } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { createTestAppHostConfig } from "../../../test/helpers/appTestHostConfig";
import { APP_HOST_PROFILES } from "../../host/AppHostConfig";
import { TRAY_APPS } from "../../tray-apps/registry";
import { createAppWindowingConfig } from "./appWindowingConfig";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

type ProfileId = keyof typeof APP_HOST_PROFILES;

function renderTray(profile: ProfileId) {
  const config = createAppWindowingConfig(
    createTestAppHostConfig({ profile: APP_HOST_PROFILES[profile] }),
  );
  return renderHook(() => useOptionalSystemTray(), {
    wrapper: ({ children }: PropsWithChildren) => (
      <WindowingAppProvider config={config}>{children}</WindowingAppProvider>
    ),
  }).result.current;
}

// The windows a pane opens on an empty desktop, in the windowed layout.
function renderDefaultWindows(profile: ProfileId) {
  const config = createAppWindowingConfig(
    createTestAppHostConfig({
      navigationMode: "windowed",
      profile: APP_HOST_PROFILES[profile],
    }),
  );
  return renderHook(() => useWindowStateData().windows, {
    wrapper: ({ children }: PropsWithChildren) => (
      <WindowingAppProvider config={config}>
        <WindowingAppLauncher>{children}</WindowingAppLauncher>
      </WindowingAppProvider>
    ),
  }).result.current.map(({ appId, maximized }) => ({ appId, maximized }));
}

test("every profile's tray defaults name a tray app", () => {
  for (const profile of Object.values(APP_HOST_PROFILES)) {
    const trayDefaults: Readonly<Record<string, boolean>> =
      "trayDefaults" in profile ? profile.trayDefaults : {};
    for (const id of Object.keys(trayDefaults)) {
      expect(Object.keys(TRAY_APPS.apps)).toContain(id);
    }
  }
});

test("the demo starts with the layout switch off, and the app with it on", () => {
  expect(renderTray("demo")?.isEnabled("navigation-mode")).toBe(false);
  cleanup();
  expect(renderTray("app")?.isEnabled("navigation-mode")).toBe(true);
});

test("a visitor who turned the layout switch on keeps it in the demo", () => {
  localStorage.setItem(
    "tearleads.tray.disabled",
    JSON.stringify([{ enabled: "navigation-mode" }]),
  );
  expect(renderTray("demo")?.isEnabled("navigation-mode")).toBe(true);
});

test("the demo opens its windows maximized, and the app at their own size", () => {
  const demo = renderDefaultWindows("demo");
  expect(demo.length).toBeGreaterThan(0);
  expect(demo.every(({ maximized }) => maximized)).toBe(true);
  cleanup();
  const app = renderDefaultWindows("app");
  expect(app.length).toBeGreaterThan(0);
  expect(app.some(({ maximized }) => maximized)).toBe(false);
});
