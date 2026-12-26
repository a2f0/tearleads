import { type RenderResult, render } from "@testing-library/react";
import type { ReactNode } from "react";
import type { MiniAppDefinition } from "./launcherDefinition";
import {
  NavigationModeOverrideProvider,
  useNavigationModeOverride,
} from "./NavigationModeOverrideProvider";

const initialBrowserUrl = window.location.href;

function setHappyDomUrl(url: string): void {
  const happyDom: unknown = Reflect.get(window, "happyDOM");
  if (typeof happyDom !== "object" || happyDom === null) {
    throw new Error("Expected Happy DOM window.happyDOM.");
  }
  const setUrl: unknown = Reflect.get(happyDom, "setURL");
  if (typeof setUrl !== "function") {
    throw new Error("Expected Happy DOM window.happyDOM.setURL.");
  }
  Reflect.apply(setUrl, happyDom, [url]);
}

/** Points Happy DOM's location at a pathname, as a page load or popstate would. */
export function setBrowserPath(path: string): void {
  setHappyDomUrl(`http://localhost${path}`);
}

/** Restores Happy DOM's initial URL and resets browser history state to `/`. */
export function resetBrowserLocation(): void {
  setHappyDomUrl(initialBrowserUrl);
  window.history.replaceState(null, "", "/");
}

function EmptyMiniApp(): null {
  return null;
}

const DEFAULT_MINI_APP_ENTRIES: ReadonlyArray<readonly [string, string]> = [
  ["backup-restore", "Backup / Restore"],
  ["contacts", "Contacts"],
  ["explorer", "Explorer"],
  ["identity-manager", "Identity Manager"],
  ["notes", "Notes"],
  ["org-manager", "Org Manager"],
  ["root", "Root"],
  ["system-monitor", "System Monitor"],
];

export function createLauncherMiniApps(
  overrides: Readonly<Record<string, Partial<MiniAppDefinition>>> = {},
): Readonly<Record<string, MiniAppDefinition>> {
  const knownAppIds = new Set(DEFAULT_MINI_APP_ENTRIES.map(([appId]) => appId));
  for (const appId of Object.keys(overrides)) {
    if (!knownAppIds.has(appId)) {
      throw new Error(`Unknown launcher mini-app id in test fixture: ${appId}`);
    }
  }
  return Object.fromEntries(
    DEFAULT_MINI_APP_ENTRIES.map(([appId, title]) => [
      appId,
      {
        createComponent: () => EmptyMiniApp,
        title,
        ...overrides[appId],
      },
    ]),
  );
}

export interface RecordedHistoryWrite {
  readonly data: unknown;
  readonly url: string | URL | null | undefined;
}

export interface CapturedHistoryMutations {
  readonly pushed: RecordedHistoryWrite[];
  readonly replaced: RecordedHistoryWrite[];
  readonly restore: () => void;
}

export function captureHistoryMutations(): CapturedHistoryMutations {
  const pushed: RecordedHistoryWrite[] = [];
  const replaced: RecordedHistoryWrite[] = [];
  const originalPushState = window.history.pushState;
  const originalReplaceState = window.history.replaceState;

  window.history.pushState = function pushStateSpy(
    data: unknown,
    unused: string,
    url?: string | URL | null,
  ) {
    pushed.push({ data, url });
    return originalPushState.call(window.history, data, unused, url);
  };
  window.history.replaceState = function replaceStateSpy(
    data: unknown,
    unused: string,
    url?: string | URL | null,
  ) {
    replaced.push({ data, url });
    return originalReplaceState.call(window.history, data, unused, url);
  };

  return {
    pushed,
    replaced,
    restore: () => {
      window.history.replaceState = originalReplaceState;
      window.history.pushState = originalPushState;
    },
  };
}

export function OverrideReadout() {
  const { override } = useNavigationModeOverride();
  return <output>{override ?? "auto"}</output>;
}

export function renderWithNavigationModeOverride(
  ui: ReactNode,
  storageKey: string,
): RenderResult {
  return render(
    <NavigationModeOverrideProvider storageKey={storageKey}>
      {ui}
    </NavigationModeOverrideProvider>,
  );
}

export function withWindowInnerWidth<T>(width: number, run: () => T): T {
  const originalWidth = Object.getOwnPropertyDescriptor(window, "innerWidth");
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: width,
  });
  try {
    return run();
  } finally {
    if (originalWidth) {
      Object.defineProperty(window, "innerWidth", originalWidth);
    } else {
      Reflect.deleteProperty(window, "innerWidth");
    }
  }
}
