import { afterEach, expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/react";
import { FailingInitMockWorker } from "../../../test/helpers/mockWorker";
import {
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../test/helpers/msw/server";
import {
  cleanupPaneTestEnvironment,
  clickPaneAppMenuItem,
  createSharedMemoryLocalKeyringFactory,
  createTestHostConfig,
  generateIdentityAndWaitForDb,
  getPaneStatusText,
  PANE_ASYNC_TEST_TIMEOUT_MS,
  renderPane,
  waitForPersistedPaneLocalIdentity,
} from "../../../test/helpers/paneTestUtils";
import { showExplorerSidebar } from "../../../test/helpers/showExplorerSidebar";
import type { AppDiagnostics } from "../../host/AppDiagnostics";

const OFFLINE_NAMESPACE = "explorer-offline-boot";

afterEach(async () => {
  await cleanupPaneTestEnvironment();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

async function openExplorerWindow(
  view: ReturnType<typeof renderPane>,
): Promise<HTMLElement> {
  fireEvent.contextMenu(view.getByRole("application"), {
    clientX: 120,
    clientY: 120,
  });
  clickPaneAppMenuItem(view, "Explorer");

  let explorerWindow: HTMLElement | null = null;
  await waitFor(() => {
    const windows = view.container.querySelectorAll<HTMLElement>(".window");
    explorerWindow = windows[windows.length - 1] ?? null;
    expect(explorerWindow).toBeTruthy();
  });

  if (!explorerWindow) {
    throw new Error("explorer window not found");
  }

  return explorerWindow;
}

// The boot failure must leave the device as a real Error: `LogProvider` hands
// it to the host diagnostics, which is the only path to Sentry.
function createBootFailureDiagnostics() {
  const captured: Parameters<AppDiagnostics["captureError"]>[] = [];
  const diagnostics: AppDiagnostics = {
    addBreadcrumb: () => {},
    captureError: (error, context) => {
      captured.push([error, context]);
    },
  };
  return {
    diagnostics,
    expectBootFailureReported: () => {
      const bootFailures = captured.filter(
        ([error, context]) =>
          error instanceof Error &&
          error.message.includes("simulated offline boot failure") &&
          context.source === "log",
      );
      expect(bootFailures.length).toBeGreaterThan(0);
    },
  };
}

// Verifies the offline boot-failure UX. On a reload with no network, the local
// identity restores from storage (which needs no network), but the SQLite worker
// cannot boot because the separately-fetched `sqlite3.wasm` asset is unavailable
// and there is no service worker to serve it from cache. Explorer must surface
// this as an explicit error with a Retry — not an indistinguishable, never-ending
// "Loading...". (`ready` stays false on a hard failure just like during boot, so
// without the explicit error branch the failure looks identical to still
// loading; see SystemBootstrapGate.)
test(
  "explorer surfaces a database error with retry (not an endless spinner) when the worker fails to boot offline",
  async () => {
    const bootFailureDiagnostics = createBootFailureDiagnostics();
    useTestApiAppHandlers();
    // One shared keyring instance so the persisted identity from phase 1 can be
    // decrypted when it is restored in phase 2.
    const createLocalKeyring = createSharedMemoryLocalKeyringFactory();

    // Phase 1 — a healthy online session that persists a local identity.
    const online = renderPane({
      hostConfig: createTestHostConfig({
        createLocalKeyring,
        localIdentityNamespace: OFFLINE_NAMESPACE,
      }),
    });
    await generateIdentityAndWaitForDb(online);
    await waitForPersistedPaneLocalIdentity(OFFLINE_NAMESPACE);
    online.unmount();

    // Phase 2 — simulate an offline reload: same identity storage + keyring, but
    // the SQLite worker cannot boot.
    const offline = renderPane({
      hostConfig: createTestHostConfig({
        createLocalKeyring,
        diagnostics: bootFailureDiagnostics.diagnostics,
        localIdentityNamespace: OFFLINE_NAMESPACE,
        workerConstructor: FailingInitMockWorker,
      }).withOverrides({
        createEngineClient: async () => {
          throw new Error("simulated offline boot failure");
        },
      }),
    });

    // The identity restores from storage with no network, but the DB boot fails.
    await waitFor(
      () => {
        const status = getPaneStatusText(offline);
        expect(status).toMatch(/publicKey:\s*[0-9a-f]/);
        expect(status).toMatch(/sqlite worker:\s*error/);
      },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );

    const explorerWindow = await openExplorerWindow(offline);
    await showExplorerSidebar(explorerWindow);

    // The boot error is surfaced with a Retry (in both the detail panel and the
    // sidebar tree) instead of an indistinguishable, never-ending "Loading...".
    await waitFor(() => {
      expect(explorerWindow.textContent).toContain(
        "Couldn't open the local database.",
      );
    });
    expect(
      within(explorerWindow).getAllByRole("button", { name: "Retry" }),
    ).toHaveLength(2);
    expect(explorerWindow.textContent).not.toContain("Loading...");
    // And it never falsely reaches the ready-but-empty "No folders on this device" state.
    expect(explorerWindow.textContent).not.toContain(
      "No folders on this device",
    );

    // Retrying re-attempts the boot; with a permanently-failing worker it returns
    // to the same surfaced error and never silently hangs.
    const [retryButton] = within(explorerWindow).getAllByRole("button", {
      name: "Retry",
    });
    if (!retryButton) {
      throw new Error("expected a Retry button");
    }
    fireEvent.click(retryButton);
    await waitFor(() => {
      expect(getPaneStatusText(offline)).toMatch(/sqlite worker:\s*error/);
      expect(explorerWindow.textContent).toContain(
        "Couldn't open the local database.",
      );
    });

    bootFailureDiagnostics.expectBootFailureReported();
    offline.unmount();
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);

// Control: the same offline reload, but with a SQLite worker that boots. The only
// difference from the test above is whether the database reaches "ready", and
// here Explorer renders normally (its "Items in /" tree appears). This isolates
// the offline hang to the database boot — not the lack of network, not identity
// restore, and not the device-first read/sync path.
test(
  "explorer renders offline (not stuck) when the identity restores and the SQLite worker boots",
  async () => {
    useTestApiAppHandlers();
    const createLocalKeyring = createSharedMemoryLocalKeyringFactory();

    const online = renderPane({
      hostConfig: createTestHostConfig({
        createLocalKeyring,
        localIdentityNamespace: OFFLINE_NAMESPACE,
      }),
    });
    await generateIdentityAndWaitForDb(online);
    await waitForPersistedPaneLocalIdentity(OFFLINE_NAMESPACE);
    online.unmount();

    // Same restore path, but the worker boots (no network is required to reach a
    // ready local database).
    const offline = renderPane({
      hostConfig: createTestHostConfig({
        createLocalKeyring,
        localIdentityNamespace: OFFLINE_NAMESPACE,
      }),
    });
    await waitFor(
      () => {
        const status = getPaneStatusText(offline);
        expect(status).toMatch(/publicKey:\s*[0-9a-f]/);
        expect(status).toMatch(/sqlite worker:\s*ready/);
      },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );

    const explorerWindow = await openExplorerWindow(offline);
    expect(
      await within(explorerWindow).findByRole(
        "table",
        { name: "Items in /" },
        { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
      ),
    ).toBeTruthy();

    offline.unmount();
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);
