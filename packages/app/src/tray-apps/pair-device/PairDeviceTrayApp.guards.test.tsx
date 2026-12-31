import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createIdentitySeedPhraseFromEntropy } from "@tearleads/crypto";
import { ScreensaverProvider, useScreensaver } from "@tearleads/windowing";
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { type ReactNode, useEffect, useState } from "react";
import { createFakeIndexedDb } from "../../../test/helpers/fakeIndexedDb";
import {
  cleanupIdentityManagerTestEnvironment,
  TestWebSocket,
} from "../../../test/helpers/identity/identityManagerTestRuntime";
import "../../../test/helpers/msw/server";
import * as enginePairingAndDevices from "@tearleads/client-sdk/engine-workflows";
import {
  openPairDeviceDialog,
  renderPairDeviceInRuntime,
} from "../../../test/helpers/identity/pairDeviceTestKit";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../test/helpers/msw/server";
import {
  AUTO_PROVISIONING_IDLE,
  AutoProvisioningStatusContext,
} from "../../identity/autoProvisioningStatus";
import { ACCOUNT_NAMING_IDLE } from "../../identity/onboarding/accountNamingMachine";
import { setAccountDeletionLocked } from "../../providers/identity/accountDeletionLock";
import { useIdentity } from "../../providers/identity/IdentityProvider";
import { useLocalKeyringLock } from "../../providers/local-keyring/LocalKeyringLockProvider";
import { PairDeviceTrayApp } from "./PairDeviceTrayApp";

const originalWebSocket = globalThis.WebSocket;
beforeEach(() => Reflect.set(globalThis, "WebSocket", TestWebSocket));
afterEach(async () => {
  await cleanupIdentityManagerTestEnvironment();
  Reflect.set(globalThis, "WebSocket", originalWebSocket);
}, MOCK_SERVER_RESET_TIMEOUT_MS);

function BlankScreensaver() {
  return <div>Screensaver</div>;
}

function ScreensaverProbe({
  onReady,
}: {
  readonly onReady: (controls: ReturnType<typeof useScreensaver>) => void;
}) {
  const controls = useScreensaver();
  useEffect(() => {
    onReady(controls);
  }, [controls, onReady]);
  return null;
}

function IdentityProbe({
  onReady,
}: {
  readonly onReady: (identity: ReturnType<typeof useIdentity>) => void;
}) {
  const identity = useIdentity();
  useEffect(() => {
    onReady(identity);
  }, [identity, onReady]);
  return null;
}

function LockProbe({
  onReady,
}: {
  readonly onReady: (lock: ReturnType<typeof useLocalKeyringLock>) => void;
}) {
  const lock = useLocalKeyringLock();
  useEffect(() => {
    onReady(lock);
  }, [lock, onReady]);
  return null;
}

test("switching identities or signing out closes an open pairing dialog", async () => {
  const { tearleads, view } = await renderPairDeviceInRuntime(
    PairDeviceTrayApp,
    0x33,
  );
  const keyPackage = await tearleads.identity.exportKeyPackage();

  openPairDeviceDialog(view);
  expect(view.getByRole("dialog", { name: "Pair Device" })).toBeTruthy();

  const otherSeed = createIdentitySeedPhraseFromEntropy(
    new Uint8Array(32).fill(0x34),
  );
  await act(async () => {
    await tearleads.identity.importSeedPhrase(otherSeed);
  });
  expect(view.queryByRole("dialog")).toBeNull();

  // Switching back to the original identity does not silently reopen the dialog.
  await act(async () => {
    await tearleads.identity.importKeyPackage(keyPackage);
  });
  expect(view.queryByRole("dialog")).toBeNull();

  // Signing out closes an open approve dialog while leaving Pair Device available
  // to pair this device with another account.
  openPairDeviceDialog(view);
  expect(view.getByRole("dialog", { name: "Pair Device" })).toBeTruthy();
  await act(async () => {
    tearleads.session.logout();
  });
  expect(view.queryByRole("dialog")).toBeNull();
  expect(view.getByRole("button", { name: "Pair Device" })).toBeTruthy();
});

test("locking the local keyring hides the tray app and closes open dialogs in either direction", async () => {
  const originalIndexedDB = globalThis.indexedDB;
  const hadIndexedDB = "indexedDB" in globalThis;
  const lockRef: { current: ReturnType<typeof useLocalKeyringLock> | null } = {
    current: null,
  };

  try {
    Reflect.set(globalThis, "indexedDB", createFakeIndexedDb());
    const { view } = await renderPairDeviceInRuntime(PairDeviceTrayApp, 0x36, {
      browserManagedKeyring: true,
      extra: (
        <LockProbe
          onReady={(lock) => {
            lockRef.current = lock;
          }}
        />
      ),
    });
    const startPairing = spyOn(
      enginePairingAndDevices,
      "startEngineDevicePairing",
    ).mockResolvedValue({
      pairing: {
        expiresAt: "2026-12-04T12:00:00.000Z",
        pairingId: "pairing-lock-1",
        sasCode: "LOCK-TEST",
        token: "tearleads-pair:v1:lock",
      },
      status: "started",
    });
    const cancelPairing = spyOn(
      enginePairingAndDevices,
      "cancelEngineDevicePairing",
    ).mockResolvedValue(undefined);
    try {
      await waitFor(() => expect(lockRef.current?.canManagePinCode).toBe(true));
      const keyring = lockRef.current?.createLocalKeyring?.();
      if (!keyring) {
        throw new Error("Expected browser local keyring.");
      }
      const session = await keyring.getOrCreateSession({
        namespace: "tearleads.blob-store",
      });
      session.dispose();
      await act(async () => {
        await expect(lockRef.current?.setPinCode("824913")).resolves.toBe(true);
      });

      openPairDeviceDialog(view);
      const dialog = view.getByRole("dialog", { name: "Pair Device" });
      fireEvent.click(
        within(dialog).getByRole("tab", { name: "Pair this device" }),
      );
      await waitFor(() => {
        expect(within(dialog).getByText("LOCK-TEST")).toBeTruthy();
      });

      act(() => {
        expect(lockRef.current?.lock()).toBe(true);
      });
      await waitFor(() => expect(lockRef.current?.isLocked).toBe(true));
      expect(view.queryByRole("dialog")).toBeNull();
      expect(view.queryByRole("button", { name: "Pair Device" })).toBeNull();
      expect(cancelPairing).toHaveBeenCalledWith(
        expect.anything(),
        "pairing-lock-1",
      );

      await act(async () => {
        await expect(lockRef.current?.unlock("824913")).resolves.toBe(true);
      });
      expect(
        await view.findByRole("button", { name: "Pair Device" }),
      ).toBeTruthy();
      expect(view.queryByRole("dialog")).toBeNull();
    } finally {
      startPairing.mockRestore();
      cancelPairing.mockRestore();
    }
  } finally {
    if (hadIndexedDB) {
      Reflect.set(globalThis, "indexedDB", originalIndexedDB);
    } else {
      Reflect.deleteProperty(globalThis, "indexedDB");
    }
  }
});

test("starting the screensaver hides the tray app and closes an open dialog", async () => {
  const screensaverRef: {
    current: ReturnType<typeof useScreensaver> | null;
  } = { current: null };

  const { view } = await renderPairDeviceInRuntime(PairDeviceTrayApp, 0x37, {
    wrapTray: (node) => (
      <ScreensaverProvider gracePeriodMs={0} screensaver={BlankScreensaver}>
        <ScreensaverProbe
          onReady={(controls) => {
            screensaverRef.current = controls;
          }}
        />
        {node}
      </ScreensaverProvider>
    ),
  });

  await view.findByRole("button", { name: "Pair Device" });
  openPairDeviceDialog(view);
  expect(view.getByRole("dialog", { name: "Pair Device" })).toBeTruthy();

  act(() => {
    screensaverRef.current?.start();
  });
  expect(view.queryByRole("dialog", { name: "Pair Device" })).toBeNull();
  expect(view.queryByRole("button", { name: "Pair Device" })).toBeNull();

  act(() => {
    screensaverRef.current?.stop();
  });
  expect(await view.findByRole("button", { name: "Pair Device" })).toBeTruthy();
  expect(view.queryByRole("dialog", { name: "Pair Device" })).toBeNull();
});

test("hides while an external identity transition is in flight and closes an open dialog", async () => {
  const identityRef: { current: ReturnType<typeof useIdentity> | null } = {
    current: null,
  };
  const { seedPhrase, tearleads, view } = await renderPairDeviceInRuntime(
    PairDeviceTrayApp,
    0x3a,
    {
      extra: (
        <IdentityProbe
          onReady={(identity) => {
            identityRef.current = identity;
          }}
        />
      ),
    },
  );
  if (!seedPhrase) {
    throw new Error("Expected a test seed phrase.");
  }
  const deferredExport = Promise.withResolvers<never>();
  const exportStarted = Promise.withResolvers<void>();
  const originalExport = tearleads.identity.exportKeyPackage.bind(
    tearleads.identity,
  );
  tearleads.identity.exportKeyPackage = () => {
    exportStarted.resolve();
    return deferredExport.promise;
  };

  try {
    openPairDeviceDialog(view);
    expect(view.getByRole("dialog", { name: "Pair Device" })).toBeTruthy();

    let transitionPromise: Promise<void> | undefined;
    act(() => {
      transitionPromise = identityRef.current?.restoreSeedPhrase(seedPhrase);
    });
    await exportStarted.promise;

    await waitFor(() =>
      expect(identityRef.current?.identityTransitionInFlight).toBe(true),
    );
    expect(view.queryByRole("dialog")).toBeNull();
    expect(view.queryByRole("button", { name: "Pair Device" })).toBeNull();

    deferredExport.reject(new Error("Hold transition for test"));
    await act(async () => {
      await transitionPromise?.catch(() => undefined);
    });
    await waitFor(() =>
      expect(identityRef.current?.identityTransitionInFlight).toBe(false),
    );
    expect(
      await view.findByRole("button", { name: "Pair Device" }),
    ).toBeTruthy();
    expect(view.queryByRole("dialog")).toBeNull();
  } finally {
    tearleads.identity.exportKeyPackage = originalExport;
  }
});

test("hides while onboarding backup confirmation is pending and shows once confirmed", async () => {
  function OnboardingToggle({ children }: { readonly children: ReactNode }) {
    const [pending, setPending] = useState(true);
    return (
      <AutoProvisioningStatusContext.Provider
        value={{
          accountNaming: ACCOUNT_NAMING_IDLE,
          accountNamingSettled: true,
          enabled: false,
          generation: AUTO_PROVISIONING_IDLE,
          legalTerms: "not-required",
          onboarding: pending
            ? {
                agreeToTerms: () => {},
                completePairing: () => {},
                confirmBackup: () => setPending(false),
                navigate: () => {},
                state: { status: "confirming-backup" },
                submit: () => {},
              }
            : null,
          registration: AUTO_PROVISIONING_IDLE,
          submitAccountName: () => {},
        }}
      >
        <button onClick={() => setPending(false)} type="button">
          Finish Onboarding Backup
        </button>
        {children}
      </AutoProvisioningStatusContext.Provider>
    );
  }

  const { view } = await renderPairDeviceInRuntime(PairDeviceTrayApp, 0x38, {
    wrapTray: (node) => <OnboardingToggle>{node}</OnboardingToggle>,
  });

  expect(view.queryByRole("button", { name: "Pair Device" })).toBeNull();
  fireEvent.click(
    view.getByRole("button", { name: "Finish Onboarding Backup" }),
  );
  expect(view.getByRole("button", { name: "Pair Device" })).toBeTruthy();
});

test("hides while onboarding creation or auto-generation is in flight and closes open dialogs", async () => {
  type Phase = "idle" | "creating-identity" | "confirming-backup" | "auto";
  const request = Symbol("creating");

  function ProvisioningHarness({ children }: { readonly children: ReactNode }) {
    const [phase, setPhase] = useState<Phase>("idle");
    const onboarding =
      phase === "creating-identity"
        ? {
            agreeToTerms: () => {},
            completePairing: () => {},
            confirmBackup: () => {},
            navigate: () => {},
            state: { request, status: "creating-identity" as const },
            submit: () => {},
          }
        : phase === "confirming-backup"
          ? {
              agreeToTerms: () => {},
              completePairing: () => {},
              confirmBackup: () => {},
              navigate: () => {},
              state: { status: "confirming-backup" as const },
              submit: () => {},
            }
          : null;
    const generation =
      phase === "auto"
        ? ({ status: "running" } as const)
        : AUTO_PROVISIONING_IDLE;

    return (
      <AutoProvisioningStatusContext.Provider
        value={{
          accountNaming: ACCOUNT_NAMING_IDLE,
          accountNamingSettled: true,
          enabled: false,
          generation,
          legalTerms: "not-required",
          onboarding,
          registration: AUTO_PROVISIONING_IDLE,
          submitAccountName: () => {},
        }}
      >
        <button onClick={() => setPhase("creating-identity")} type="button">
          Start Onboarding Creation
        </button>
        <button onClick={() => setPhase("confirming-backup")} type="button">
          Enter Backup Confirmation
        </button>
        <button onClick={() => setPhase("auto")} type="button">
          Start Auto Generation
        </button>
        <button onClick={() => setPhase("idle")} type="button">
          Finish Provisioning
        </button>
        {children}
      </AutoProvisioningStatusContext.Provider>
    );
  }

  const { view } = await renderPairDeviceInRuntime(PairDeviceTrayApp, 0x39, {
    wrapTray: (node) => <ProvisioningHarness>{node}</ProvisioningHarness>,
  });

  openPairDeviceDialog(view);
  expect(view.getByRole("dialog", { name: "Pair Device" })).toBeTruthy();

  fireEvent.click(
    view.getByRole("button", { name: "Start Onboarding Creation" }),
  );
  expect(view.queryByRole("dialog")).toBeNull();
  expect(view.queryByRole("button", { name: "Pair Device" })).toBeNull();

  fireEvent.click(
    view.getByRole("button", { name: "Enter Backup Confirmation" }),
  );
  expect(view.queryByRole("button", { name: "Pair Device" })).toBeNull();

  fireEvent.click(view.getByRole("button", { name: "Finish Provisioning" }));
  expect(view.getByRole("button", { name: "Pair Device" })).toBeTruthy();
  expect(view.queryByRole("dialog")).toBeNull();

  openPairDeviceDialog(view);
  expect(view.getByRole("dialog", { name: "Pair Device" })).toBeTruthy();

  fireEvent.click(view.getByRole("button", { name: "Start Auto Generation" }));
  expect(view.queryByRole("dialog")).toBeNull();
  expect(view.queryByRole("button", { name: "Pair Device" })).toBeNull();

  fireEvent.click(view.getByRole("button", { name: "Finish Provisioning" }));
  expect(view.getByRole("button", { name: "Pair Device" })).toBeTruthy();
  expect(view.queryByRole("dialog")).toBeNull();
});

test("hides and closes an open dialog while account deletion lock is active", async () => {
  const { tearleads, view } = await renderPairDeviceInRuntime(
    PairDeviceTrayApp,
    0x3b,
  );

  openPairDeviceDialog(view);
  expect(view.getByRole("dialog", { name: "Pair Device" })).toBeTruthy();

  act(() => {
    setAccountDeletionLocked(tearleads, true);
  });
  expect(view.queryByRole("dialog")).toBeNull();
  expect(view.queryByRole("button", { name: "Pair Device" })).toBeNull();

  act(() => {
    setAccountDeletionLocked(tearleads, false);
  });
  expect(await view.findByRole("button", { name: "Pair Device" })).toBeTruthy();
  expect(view.queryByRole("dialog")).toBeNull();
});
