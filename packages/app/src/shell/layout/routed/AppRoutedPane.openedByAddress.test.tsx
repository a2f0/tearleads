import { afterEach, expect, test } from "bun:test";
import { waitFor } from "@testing-library/react";
import {
  getExplorerWindowRoot,
  waitForSinglePaneProvisioning,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import {
  createChildContainer,
  openExplorer,
  writeNoteInContainer,
} from "../../../../test/helpers/dual-pane/dualPaneExplorerKit";
import {
  createTinySvgImageFile,
  uploadExplorerFile,
} from "../../../../test/helpers/explorer/explorerUpload";
import {
  listProxiedApiRequests,
  listProxiedStorageRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import { requestPath } from "../../../../test/helpers/pane/dualPaneRequestSummary";
import {
  listLifecyclePendingWritesCount,
  renderLifecyclePane,
  unmountLifecyclePane,
  waitForLifecycleQuiet,
  waitForLifecycleSettled,
} from "../../../../test/helpers/pane/paneLifecycleTestUtils";
import {
  cleanupPaneTestEnvironment,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
} from "../../../../test/helpers/pane/paneTestUtils";
import { renderNativePersistedLifecyclePane } from "../../../../test/helpers/pane/persistedLifecyclePane";
import {
  forceTabletRoutedTier,
  renderRoutedPane,
} from "../../../../test/helpers/pane/routedPaneTestUtils";
import { SYNC_MODE_STORAGE_KEY } from "../../../providers/sync-mode/syncModePreference";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

type PersistedPane = Awaited<
  ReturnType<typeof renderNativePersistedLifecyclePane>
>;
type Install = PersistedPane["install"];

const NOTICE = "This organization requires two-factor authentication";

/**
 * Each address, every state its part of the page may show, in order, and the
 * read for which it signs the engine in.
 */
const PAGES = [
  {
    address: "identity-manager/two-factor",
    part: ".identity-manager-main",
    read: "/auth/two-factor",
    startsWith: "Two-Factor",
    states: ["Loading...", "Set up"],
  },
  {
    address: "identity-manager/devices",
    part: ".identity-manager-main",
    read: "/auth/device-states/",
    startsWith: "Devices",
    states: ["Loading devices...", "This device"],
  },
  {
    address: "org-manager",
    part: ".org-manager-two-factor-notice",
    read: "/auth/two-factor",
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
  await waitForLifecycleSettled();
}

/** Starts the closed install again at each address in turn. */
async function openEachPage(
  { hostConfig, storage }: Pick<PersistedPane, "hostConfig" | "storage">,
  visit: (
    page: (typeof PAGES)[number],
    view: ReturnType<typeof renderRoutedPane>,
  ) => Promise<void>,
) {
  const restoreMatchMedia = forceTabletRoutedTier();
  try {
    for (const page of PAGES) {
      await waitFor(() =>
        expect(storage.closedEngineClients.size).toBe(
          storage.engineClients.length,
        ),
      );
      const view = renderRoutedPane(hostConfig, `/app/${page.address}`);
      await visit(page, view);
      view.unmount();
    }
  } finally {
    restoreMatchMedia();
    window.history.replaceState(null, "", "/");
  }
}

// The page has its session back before the engine has opened, and the engine is
// open before it has signed in. It refuses to read for the page until then.
test(
  "a page opened by its address waits until the engine can answer",
  async () => {
    useTestApiAppHandlers();
    const { hostConfig, install, storage } =
      await renderNativePersistedLifecyclePane("opened-by-address");
    await requireTwoFactor(install);
    await unmountLifecyclePane(install);

    await openEachPage({ hostConfig, storage }, async (page, view) => {
      const states = recordStates(view.container, page);
      await waitFor(
        () => expect(states.at(-1)).toContain(page.states.at(-1) ?? ""),
        { timeout: 20_000 },
      );
      await waitForLifecycleQuiet();

      expect(states).toEqual(
        page.states.map((state) => expect.stringContaining(state)),
      );
    });
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 2,
);

/** What the API and its file storage got since `start`, reads and sign-in aside. */
function listSent(start: { readonly api: number; readonly files: number }) {
  return [
    ...listProxiedApiRequests()
      .slice(start.api)
      .filter(
        ({ method, url }) =>
          method !== "GET" && !requestPath(url).startsWith("/auth/"),
      ),
    ...listProxiedStorageRequests().slice(start.files),
  ].map(({ method, url }) => `${method} ${requestPath(url)}`);
}

// A page signs the engine in to read, which must not start sync as well: only
// sync gives the engine the keys to send the user's content.
test(
  "a page opened by its address sends no content while sync is off",
  async () => {
    useTestApiAppHandlers();
    const { hostConfig, install, storage } =
      await renderNativePersistedLifecyclePane("sync-off-by-address");
    await waitForLifecycleSettled();
    await unmountLifecyclePane(install);
    const pendingWrites = () =>
      listLifecyclePendingWritesCount(
        install.sdk(),
        () => storage.engineClients.at(-1) ?? null,
      );

    globalThis.localStorage.setItem(SYNC_MODE_STORAGE_KEY, "local-only");
    try {
      const start = {
        api: listProxiedApiRequests().length,
        files: listProxiedStorageRequests().length,
      };
      const writer = renderLifecyclePane(hostConfig);
      await waitForSinglePaneProvisioning(writer.pane);
      await openExplorer(writer.pane);
      await createChildContainer(writer.pane, "Private");
      await writeNoteInContainer(writer.pane, "Private", "Private note");
      uploadExplorerFile(
        writer.view,
        getExplorerWindowRoot(writer.pane),
        "Private",
        createTinySvgImageFile(),
      );
      await waitFor(
        async () => expect(await pendingWrites()).toBeGreaterThanOrEqual(3),
        { timeout: 20_000 },
      );
      await waitForLifecycleQuiet();
      const written = await pendingWrites();
      expect(written).toBeGreaterThanOrEqual(3);
      await unmountLifecyclePane(writer);

      await openEachPage({ hostConfig, storage }, async (page) => {
        const opened = listProxiedApiRequests().length;
        await waitFor(
          () =>
            expect(
              listProxiedApiRequests()
                .slice(opened)
                .some(({ url }) => requestPath(url).startsWith(page.read)),
            ).toBe(true),
          { timeout: 20_000 },
        );
        await waitForLifecycleQuiet();
        expect(await pendingWrites()).toBe(written);
      });
      expect(listSent(start)).toEqual([]);
    } finally {
      globalThis.localStorage.removeItem(SYNC_MODE_STORAGE_KEY);
    }

    // With sync on again the same content is sent, so nothing else held it.
    const syncing = renderLifecyclePane(hostConfig);
    await waitFor(async () => expect(await pendingWrites()).toBe(0), {
      timeout: 20_000,
    });
    await unmountLifecyclePane(syncing);
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 2,
);
