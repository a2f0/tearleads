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
import {
  APP_HOST_PROFILES,
  type AppHostProfile,
} from "../../host/AppHostConfig";
import { TRAY_APPS } from "../../tray-apps/registry";
import { createAppWindowingConfig } from "./appWindowingConfig";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

function renderTray(profile: AppHostProfile) {
  const config = createAppWindowingConfig(createTestAppHostConfig({ profile }));
  return renderHook(() => useOptionalSystemTray(), {
    wrapper: ({ children }: PropsWithChildren) => (
      <WindowingAppProvider config={config}>{children}</WindowingAppProvider>
    ),
  }).result.current;
}

// The windows a pane opens on an empty desktop, in the windowed layout.
function renderDefaultWindows(profile: AppHostProfile) {
  const config = createAppWindowingConfig(
    createTestAppHostConfig({
      navigationMode: "windowed",
      profile,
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
  const profiles: ReadonlyArray<AppHostProfile> =
    Object.values(APP_HOST_PROFILES);
  for (const profile of profiles) {
    for (const id of Object.keys(profile.trayDefaults ?? {})) {
      expect(Object.keys(TRAY_APPS.apps)).toContain(id);
    }
  }
});

test("both the demo and app start with the layout switch on in the tray", () => {
  expect(renderTray(APP_HOST_PROFILES.demo)?.isEnabled("navigation-mode")).toBe(
    true,
  );
  cleanup();
  expect(renderTray(APP_HOST_PROFILES.app)?.isEnabled("navigation-mode")).toBe(
    true,
  );
});

test("both the demo and app start with the theme switch and keyboard shortcuts off", () => {
  for (const profile of [APP_HOST_PROFILES.demo, APP_HOST_PROFILES.app]) {
    const tray = renderTray(profile);
    expect(tray?.isEnabled("theme")).toBe(false);
    expect(tray?.isEnabled("keyboard-shortcuts")).toBe(false);
    cleanup();
  }
});

test("a profile's trayDefaults can disable a tray app while honoring a stored user override", () => {
  const profileWithSwitchOff: AppHostProfile = {
    ...APP_HOST_PROFILES.demo,
    trayDefaults: { "navigation-mode": false },
  };
  expect(renderTray(profileWithSwitchOff)?.isEnabled("navigation-mode")).toBe(
    false,
  );
  cleanup();
  localStorage.setItem(
    "tearleads.tray.disabled",
    JSON.stringify([{ enabled: "navigation-mode" }]),
  );
  expect(renderTray(profileWithSwitchOff)?.isEnabled("navigation-mode")).toBe(
    true,
  );
});

test("the demo opens its windows maximized, and the app at their own size", () => {
  const demo = renderDefaultWindows(APP_HOST_PROFILES.demo);
  expect(demo.length).toBeGreaterThan(0);
  expect(demo.every(({ maximized }) => maximized)).toBe(true);
  cleanup();
  const app = renderDefaultWindows(APP_HOST_PROFILES.app);
  expect(app.length).toBeGreaterThan(0);
  expect(app.some(({ maximized }) => maximized)).toBe(false);
});
