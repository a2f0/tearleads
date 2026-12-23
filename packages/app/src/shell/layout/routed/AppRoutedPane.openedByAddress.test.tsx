import { afterEach, expect, test } from "bun:test";
import { waitFor } from "@testing-library/react";
import {
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import {
  unmountLifecyclePane,
  waitForLifecycleQuiet,
} from "../../../../test/helpers/paneLifecycleTestUtils";
import {
  cleanupPaneTestEnvironment,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
} from "../../../../test/helpers/paneTestUtils";
import { renderPersistedLifecyclePane } from "../../../../test/helpers/persistedLifecyclePane";
import {
  forceTabletRoutedTier,
  renderRoutedPane,
} from "../../../../test/helpers/routedPaneTestUtils";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

const SECTIONS = [
  {
    address: "two-factor",
    heading: "Two-Factor",
    loaded: "Set up",
    loading: "Loading...",
  },
  {
    address: "devices",
    heading: "Devices",
    loaded: "This device",
    loading: "Loading devices...",
  },
];

/** Every state in which the page showed the section, in order. */
function recordStates(container: HTMLElement, heading: string): string[] {
  const states: string[] = [];
  new MutationObserver(() => {
    const text =
      container.querySelector(".identity-manager-main")?.textContent ?? "";
    if (text.startsWith(heading) && text !== states.at(-1)) states.push(text);
  }).observe(container, {
    characterData: true,
    childList: true,
    subtree: true,
  });
  return states;
}

// The page has its session back before the engine has opened, and the engine is
// open before it has signed in. It refuses to read for the section until then.
test(
  "a section opened by its address loads until the engine can answer",
  async () => {
    useTestApiAppHandlers();
    const { hostConfig, install, storage } =
      await renderPersistedLifecyclePane("opened-by-address");
    await unmountLifecyclePane(install);

    const restoreMatchMedia = forceTabletRoutedTier();
    try {
      for (const [index, section] of SECTIONS.entries()) {
        await waitFor(() =>
          expect(storage.closedEngineClients.size).toBe(index + 1),
        );
        const view = renderRoutedPane(
          hostConfig,
          `/app/identity-manager/${section.address}`,
        );
        const states = recordStates(view.container, section.heading);
        await waitFor(() => expect(states.at(-1)).toContain(section.loaded), {
          timeout: 20_000,
        });
        await waitForLifecycleQuiet();

        expect(states).toEqual([
          expect.stringContaining(section.loading),
          expect.stringContaining(section.loaded),
        ]);
        view.unmount();
      }
    } finally {
      restoreMatchMedia();
      window.history.replaceState(null, "", "/");
    }
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 2,
);
