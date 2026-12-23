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

type Install = Awaited<
  ReturnType<typeof renderPersistedLifecyclePane>
>["install"];

const NOTICE = "This organization requires two-factor authentication";

/** Each address, and every state its part of the page may show, in order. */
const PAGES = [
  {
    address: "identity-manager/two-factor",
    part: ".identity-manager-main",
    startsWith: "Two-Factor",
    states: ["Loading...", "Set up"],
  },
  {
    address: "identity-manager/devices",
    part: ".identity-manager-main",
    startsWith: "Devices",
    states: ["Loading devices...", "This device"],
  },
  {
    address: "org-manager",
    part: ".org-manager-two-factor-notice",
    startsWith: NOTICE,
    states: [NOTICE],
  },
];

/** Every state of the part since the page opened. It is "" while gone again. */
function recordStates(
  container: HTMLElement,
  { part, startsWith }: (typeof PAGES)[number],
): string[] {
  const states: string[] = [];
  new MutationObserver(() => {
    const text = container.querySelector(part)?.textContent ?? "";
    const state = text.startsWith(startsWith) ? text : "";
    if (state !== (states.at(-1) ?? "")) states.push(state);
  }).observe(container, {
    characterData: true,
    childList: true,
    subtree: true,
  });
  return states;
}

/**
 * Has the user's own organization require two-factor of the user. The API ends
 * the session, and the install signs in again to one that has the requirement.
 */
async function requireTwoFactor(install: Install) {
  const { session } = install.sdk();
  const { authToken, organizationId, userId } = session;
  const response = await fetch(
    `http://localhost:3001/organizations/${organizationId}/roster/${userId}/two-factor`,
    {
      body: JSON.stringify({ required: true }),
      headers: {
        Authorization: `Bearer ${authToken}`,
        "Content-Type": "application/json",
      },
      method: "PUT",
    },
  );
  expect(response.status).toBe(200);
  await install.engineClient()?.dispatch({ method: "syncNow" });
  await waitFor(() => expect(session.authToken).not.toBe(authToken), {
    timeout: 20_000,
  });
  expect(session.isAuthenticated).toBe(true);
  await waitForLifecycleQuiet();
}

// The page has its session back before the engine has opened, and the engine is
// open before it has signed in. It refuses to read for the page until then.
test(
  "a page opened by its address waits until the engine can answer",
  async () => {
    useTestApiAppHandlers();
    const { hostConfig, install, storage } =
      await renderPersistedLifecyclePane("opened-by-address");
    await requireTwoFactor(install);
    await unmountLifecyclePane(install);

    const restoreMatchMedia = forceTabletRoutedTier();
    try {
      for (const [index, page] of PAGES.entries()) {
        await waitFor(() =>
          expect(storage.closedEngineClients.size).toBe(index + 1),
        );
        const view = renderRoutedPane(hostConfig, `/app/${page.address}`);
        const states = recordStates(view.container, page);
        await waitFor(
          () => expect(states.at(-1)).toContain(page.states.at(-1) ?? ""),
          { timeout: 20_000 },
        );
        await waitForLifecycleQuiet();

        expect(states).toEqual(
          page.states.map((state) => expect.stringContaining(state)),
        );
        view.unmount();
      }
    } finally {
      restoreMatchMedia();
      window.history.replaceState(null, "", "/");
    }
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 2,
);
