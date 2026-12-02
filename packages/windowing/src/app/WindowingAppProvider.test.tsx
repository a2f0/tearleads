import { afterEach, expect, test } from "bun:test";
import { act, cleanup, render, renderHook } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { useOptionalKeyboardShortcuts } from "../keyboard/KeyboardShortcutsProvider";
import type { LauncherDefinition } from "../launcher/launcherDefinition";
import { useOptionalStartMenuPreferences } from "../menu/StartMenuPreferencesProvider";
import { useOptionalTheme } from "../theme/ThemeProvider";
import { useOptionalSystemTray } from "../tray/SystemTrayProvider";
import { useOptionalWallpaper } from "../wallpaper/WallpaperProvider";
import { useWindowStateData } from "../window/WindowStateProvider";
import { WindowingAppLauncher } from "./WindowingAppLauncher";
import { useWindowingApp, WindowingAppProvider } from "./WindowingAppProvider";
import type { WindowingAppConfig } from "./windowingAppConfig";

const EmptyApp = () => null;
const LAUNCHER: LauncherDefinition<"hidden" | "notes"> = {
  apps: {
    hidden: {
      createComponent: () => EmptyApp,
      startMenuVisibility: "hidden",
      title: "Hidden",
    },
    notes: { createComponent: () => EmptyApp, title: "Notes" },
  },
};
const KEYBOARD_SHORTCUTS = { sections: [] };
const FULL_CONFIG: WindowingAppConfig<
  "hidden" | "notes",
  "dark" | "light",
  "layout" | "theme",
  "plain"
> = {
  keyboardShortcuts: KEYBOARD_SHORTCUTS,
  launcher: LAUNCHER,
  navigation: { preferredMode: "windowed", storageKey: "test.app.mode" },
  startMenu: { storageKey: "test.app.start" },
  theme: {
    defaultTheme: "light",
    storageKey: "test.app.theme",
    themes: [
      { id: "light", label: "Light", scheme: "light" },
      { id: "dark", label: "Dark", scheme: "dark" },
    ],
  },
  tray: {
    defaults: { layout: false },
    definition: {
      apps: {
        layout: { component: EmptyApp, title: "Layout" },
        theme: { component: EmptyApp, title: "Theme" },
      },
      order: ["layout", "theme"],
    },
    storageKey: "test.app.tray",
  },
  wallpaper: {
    storageKey: "test.app.wallpaper",
    wallpapers: [{ id: "plain", label: "Plain" }],
  },
};

const browser = window as typeof window & {
  happyDOM: { setViewport: (size: { height: number; width: number }) => void };
};

afterEach(() => {
  cleanup();
  localStorage.clear();
  browser.happyDOM.setViewport({ height: 768, width: 1024 });
});

function renderApp(config: WindowingAppConfig) {
  return renderHook(
    () => ({
      app: useWindowingApp(),
      keyboard: useOptionalKeyboardShortcuts(),
      startMenu: useOptionalStartMenuPreferences(),
      theme: useOptionalTheme(),
      tray: useOptionalSystemTray(),
      wallpaper: useOptionalWallpaper(),
    }),
    {
      wrapper: ({ children }: PropsWithChildren) => (
        <WindowingAppProvider config={config}>{children}</WindowingAppProvider>
      ),
    },
  );
}

test("one config mounts the app's preferences and picks its layout", () => {
  const { result } = renderApp(FULL_CONFIG);
  const { app, keyboard, startMenu, theme, tray, wallpaper } = result.current;

  expect(app).toEqual({ config: FULL_CONFIG, mode: "windowed" });
  expect(document.documentElement.getAttribute("data-navigation-mode")).toBe(
    "windowed",
  );
  expect(theme?.activeTheme.id).toBe("light");
  expect(wallpaper?.activeWallpaper.id).toBe("plain");
  expect(keyboard?.definition).toBe(KEYBOARD_SHORTCUTS);
  expect(startMenu?.isVisible("hidden")).toBe(false);
  expect(startMenu?.isVisible("notes")).toBe(true);
  expect(tray?.isEnabled("layout")).toBe(false);
  expect(tray?.isEnabled("theme")).toBe(true);
});

test("a section the config leaves out mounts no provider", () => {
  const { result } = renderApp({
    launcher: LAUNCHER,
    navigation: { storageKey: "test.app.mode" },
  });
  const { app, keyboard, startMenu, theme, tray, wallpaper } = result.current;

  expect(app.mode).toBe("routed");
  expect([keyboard, startMenu, theme, tray, wallpaper]).toEqual([
    null,
    null,
    null,
    null,
    null,
  ]);
});

test("the user's saved layout wins over the host's", () => {
  localStorage.setItem("test.app.mode", "routed");
  expect(renderApp(FULL_CONFIG).result.current.app.mode).toBe("routed");
  cleanup();

  localStorage.setItem("test.app.mode", "windowed");
  const forced = renderApp({
    ...FULL_CONFIG,
    navigation: { forcedMode: "routed", storageKey: "test.app.mode" },
  });
  expect(forced.result.current.app.mode).toBe("windowed");
});

test("the layout follows a resize unless followScreen is false", () => {
  const following = renderApp(FULL_CONFIG);
  const fixed = renderApp({
    ...FULL_CONFIG,
    navigation: { ...FULL_CONFIG.navigation, followScreen: false },
  });

  act(() => browser.happyDOM.setViewport({ height: 768, width: 500 }));

  expect(following.result.current.app.mode).toBe("routed");
  expect(fixed.result.current.app.mode).toBe("windowed");
});

test("useWindowingApp needs a provider", () => {
  expect(() => renderHook(() => useWindowingApp())).toThrow(
    "useWindowingApp must be used within a WindowingAppProvider",
  );
});

function WindowsProbe({ label }: { label: string }) {
  const { windows } = useWindowStateData();
  return (
    <output aria-label={label}>
      {JSON.stringify(
        windows.map(({ appId, maximized }) => ({ appId, maximized })),
      )}
    </output>
  );
}

test("each launcher opens its apps' windows as the config's windows say", () => {
  const clockLauncher: LauncherDefinition = {
    apps: { clock: { createComponent: () => EmptyApp, title: "Clock" } },
    defaultWindowAppIds: ["clock"],
  };
  const view = render(
    <WindowingAppProvider
      config={{
        ...FULL_CONFIG,
        launcher: { ...LAUNCHER, defaultWindowAppIds: ["notes"] },
        windows: { maximized: true },
      }}
    >
      <WindowingAppLauncher>
        <WindowsProbe label="app launcher" />
      </WindowingAppLauncher>
      <WindowingAppLauncher definition={clockLauncher}>
        <WindowsProbe label="clock launcher" />
      </WindowingAppLauncher>
    </WindowingAppProvider>,
  );

  expect(
    JSON.parse(view.getByRole("status", { name: "app launcher" }).textContent),
  ).toEqual([{ appId: "notes", maximized: true }]);
  expect(
    JSON.parse(
      view.getByRole("status", { name: "clock launcher" }).textContent,
    ),
  ).toEqual([{ appId: "clock", maximized: true }]);
});
