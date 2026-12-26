import { afterEach, describe, expect, test } from "bun:test";
import {
  createMemoryLocalKeyringManifestStore,
  createMemoryWrappingKeyKeystore,
} from "@tearleads/client-sdk";
import { MiniAppRouteSegmentsProvider } from "@tearleads/windowing";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { createStubBackgroundSyncController } from "../../../test/helpers/backgroundSyncControllerStub";
import { createHostConfigForTest } from "../../../test/helpers/testHostConfig";
import { BACKGROUND_SYNC_STORAGE_KEY } from "../../host/BackgroundSyncController";
import { AppCapabilitiesProvider } from "../../providers/host/AppCapabilitiesProvider";
import { AppHostConfigProvider } from "../../providers/host/AppHostConfigProvider";
import {
  LocalKeyringLockProvider,
  useLocalKeyringLock,
} from "../../providers/local-keyring/LocalKeyringLockProvider";
import { LOCAL_SQLITE_SCOPE_NAMESPACE } from "../../providers/local-keyring/localKeyringScopes";
import { LogProvider } from "../../providers/logging/LogProvider";
import { TearleadsProvider } from "../../providers/sdk/TearleadsProvider";
import { NetworkSettings } from "./NetworkSettings";

afterEach(() => {
  cleanup();
  globalThis.localStorage.clear();
});

function LockHelper({
  onLock,
}: {
  readonly onLock: (lock: ReturnType<typeof useLocalKeyringLock>) => void;
}) {
  onLock(useLocalKeyringLock());
  return null;
}

function renderNetworkSettings(
  hostConfig: ReturnType<typeof createHostConfigForTest>,
  onLock?: (lock: ReturnType<typeof useLocalKeyringLock>) => void,
) {
  const content = (
    <MiniAppRouteSegmentsProvider
      appId="display-properties"
      canGoBack={false}
      goBack={() => {}}
      pathSegments={[]}
      setPathSegments={() => {}}
      windowId="settings"
    >
      <NetworkSettings />
    </MiniAppRouteSegmentsProvider>
  );
  return render(
    <AppHostConfigProvider value={hostConfig}>
      <LogProvider>
        <AppCapabilitiesProvider>
          <LocalKeyringLockProvider>
            <TearleadsProvider>
              {onLock && <LockHelper onLock={onLock} />}
              {content}
            </TearleadsProvider>
          </LocalKeyringLockProvider>
        </AppCapabilitiesProvider>
      </LogProvider>
    </AppHostConfigProvider>,
  );
}

describe("NetworkSettings background sync switch", () => {
  test("hides the background sync section when the host provides no controller", () => {
    const view = renderNetworkSettings(
      createHostConfigForTest({
        apiBaseUrl: "http://localhost:3001",
        wsUrl: "ws://localhost:3001/events",
      }),
    );

    expect(
      view.queryByRole("switch", { name: "Sync in background" }),
    ).toBeNull();
  });

  test("starts disabled by default, toggles preference, and disables + clears when PIN lock is set", async () => {
    const controller = createStubBackgroundSyncController();
    const manifestStore = createMemoryLocalKeyringManifestStore();
    const keystore = createMemoryWrappingKeyKeystore();
    const lockRef: { current: ReturnType<typeof useLocalKeyringLock> | null } =
      { current: null };

    const view = renderNetworkSettings(
      createHostConfigForTest({
        apiBaseUrl: "http://localhost:3001",
        backgroundSyncController: controller,
        createLocalKeyringManifestStore: () => manifestStore,
        createWrappingKeyKeystore: () => keystore,
        wsUrl: "ws://localhost:3001/events",
      }),
      (lock) => {
        lockRef.current = lock;
      },
    );

    await waitFor(() => {
      expect(lockRef.current?.status).toBe("unlocked");
    });

    const toggle = () =>
      view.getByRole("switch", {
        name: "Sync in background",
      }) as HTMLInputElement;

    // Disabled by default.
    expect(toggle().checked).toBe(false);
    expect(toggle().disabled).toBe(false);
    expect(view.container.textContent).toContain("Off by default.");

    // User opts in.
    fireEvent.click(toggle());
    await waitFor(() => {
      expect(toggle().checked).toBe(true);
    });
    expect(controller.isEnabled()).toBe(true);
    expect(globalThis.localStorage.getItem(BACKGROUND_SYNC_STORAGE_KEY)).toBe(
      "enabled",
    );

    // Seed a manifest so setPinCode activates PIN lock.
    const keyring = lockRef.current?.createLocalKeyring?.();
    const session = await keyring?.getOrCreateSession({
      namespace: LOCAL_SQLITE_SCOPE_NAMESPACE,
    });
    session?.dispose();

    const clearsBeforePin = controller.clearCalls;
    await act(async () => {
      await expect(lockRef.current?.setPinCode("824913")).resolves.toBe(true);
    });

    // While blocked-by-pin, credentials are cleared immediately, the note warns
    // sync is paused, and the user can still turn the switch off to withdraw opt-in.
    await waitFor(() => {
      expect(toggle().disabled).toBe(false);
      expect(toggle().checked).toBe(true);
    });
    expect(controller.clearCalls).toBeGreaterThan(clearsBeforePin);
    expect(view.container.textContent).toContain(
      "Paused while PIN lock is enabled.",
    );

    // Withdrawing opt-in while PIN is set disables turning it back on and keeps
    // it off even after removing the PIN.
    fireEvent.click(toggle());
    await waitFor(() => {
      expect(toggle().checked).toBe(false);
      expect(toggle().disabled).toBe(true);
    });
    expect(controller.isEnabled()).toBe(false);

    // Clearing the PIN unlocks the switch without silently re-enabling it.
    await act(async () => {
      await expect(lockRef.current?.clearPinCode("824913")).resolves.toBe(true);
    });
    await waitFor(() => {
      expect(toggle().disabled).toBe(false);
      expect(toggle().checked).toBe(false);
    });
    expect(controller.isEnabled()).toBe(false);
  });

  test("surfaces an alert when updating the background sync preference fails", async () => {
    const controller = createStubBackgroundSyncController();
    const failingController = {
      ...controller,
      async setEnabled() {
        throw new Error("OS scheduler rejected request");
      },
    };
    const view = renderNetworkSettings(
      createHostConfigForTest({
        apiBaseUrl: "http://localhost:3001",
        backgroundSyncController: failingController,
        wsUrl: "ws://localhost:3001/events",
      }),
    );

    const toggle = view.getByRole("switch", { name: "Sync in background" });
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(view.getByRole("alert").textContent).toContain(
        "OS scheduler rejected request",
      );
    });
  });

  test("ignores a stale rejection from an earlier overlapping toggle", async () => {
    const controller = createStubBackgroundSyncController();
    let rejectFirst!: (error: Error) => void;
    let callCount = 0;
    const overlappingController = {
      ...controller,
      async setEnabled(enabled: boolean) {
        callCount += 1;
        if (callCount === 1) {
          await new Promise<void>((_, reject) => {
            rejectFirst = reject;
          });
          return;
        }
        await controller.setEnabled(enabled);
      },
    };
    const view = renderNetworkSettings(
      createHostConfigForTest({
        apiBaseUrl: "http://localhost:3001",
        backgroundSyncController: overlappingController,
        wsUrl: "ws://localhost:3001/events",
      }),
    );

    const toggle = view.getByRole("switch", { name: "Sync in background" });
    // First toggle hangs, second toggle completes cleanly.
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(callCount).toBe(2);
    });

    // Late rejection from the superseded first toggle MUST NOT surface an alert.
    await act(async () => {
      rejectFirst(new Error("stale failure"));
      await Promise.resolve();
    });
    expect(view.queryByRole("alert")).toBeNull();
  });
});
