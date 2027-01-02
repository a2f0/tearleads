import { beforeEach } from "bun:test";
import { createTestAppHostConfig } from "./appTestHostConfig";
import { undoAfterEach } from "./undoAfterEach";

/** A WebSocket that never connects, so a whole App stays off the network. */
class SilentWebSocket extends EventTarget {
  constructor(_url: string | URL) {
    super();
  }

  close() {}
}

/**
 * Runs each test of a file on a silent WebSocket. Afterwards it unmounts the
 * App, clears the storage, and puts back the window's size and media queries.
 */
export function isolateAppShell(): void {
  const { innerWidth, matchMedia } = window;
  const { WebSocket } = globalThis;
  const restores = undoAfterEach();
  beforeEach(() => {
    restores.push(() => {
      globalThis.localStorage.clear();
      Reflect.set(globalThis, "WebSocket", WebSocket);
      Reflect.set(window, "innerWidth", innerWidth);
      window.matchMedia = matchMedia;
    });
    Reflect.set(globalThis, "WebSocket", SilentWebSocket);
  });
}

/** Answers every media query with `matches`, until `isolateAppShell` ends it. */
export function answerMediaQueries(matches: (query: string) => boolean): void {
  window.matchMedia = ((query: string) => ({
    addEventListener: () => {},
    addListener: () => {},
    dispatchEvent: () => false,
    matches: matches(query),
    media: query,
    onchange: null,
    removeEventListener: () => {},
    removeListener: () => {},
  })) as unknown as typeof window.matchMedia;
}

/** The titles of a pane's windows, in the order they were opened. */
export function windowTitles(pane: Element | null): Array<string | null> {
  return [...(pane?.querySelectorAll(".window") ?? [])].map(
    (windowElement) =>
      windowElement.querySelector(".window-titlebar-title")?.textContent ??
      null,
  );
}

/** A test host that counts the engine clients it creates. */
export function createEngineCountingHostConfig(
  overrides?: Parameters<typeof createTestAppHostConfig>[0],
) {
  const hostConfig = createTestAppHostConfig(overrides);
  const { createEngineClient } = hostConfig;
  if (!createEngineClient) {
    throw new Error("Expected default test createEngineClient.");
  }
  let created = 0;
  return {
    createdEngines: () => created,
    hostConfig: hostConfig.withOverrides({
      createEngineClient: (options) => {
        created += 1;
        return createEngineClient(options);
      },
    }),
  };
}
