import { afterEach, beforeEach, expect, test } from "bun:test";
import { createIdentitySeedPhraseFromEntropy } from "@tearleads/crypto";
import { ScreensaverProvider, useScreensaver } from "@tearleads/windowing";
import { act, fireEvent, waitFor } from "@testing-library/react";
import { type ReactNode, useEffect, useState } from "react";
import { createFakeIndexedDb } from "../../../test/helpers/fakeIndexedDb";
import {
  cleanupIdentityManagerTestEnvironment,
  TestWebSocket,
} from "../../../test/helpers/identityManagerTestRuntime";
import { ACKNOWLEDGEMENT_LABEL } from "../../../test/helpers/recoveryKeyTestKit";
import "../../../test/helpers/msw/server";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../test/helpers/msw/server";
import {
  openAcknowledgement,
  renderPairDeviceInRuntime,
  revealPairDeviceQr,
} from "../../../test/helpers/pairDeviceTestKit";
import { RECOVERY_KEY_ACKNOWLEDGEMENT_PHRASE } from "../../components/identity/recovery-key/recoveryKeyDisclosure";
import { ACCOUNT_NAMING_IDLE } from "../../identity/accountNamingMachine";
import {
  AUTO_PROVISIONING_IDLE,
  AutoProvisioningStatusContext,
} from "../../identity/autoProvisioningStatus";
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

test("switching identities or losing the seed revokes both revealed QR and pending confirmation", async () => {
  const { tearleads, view } = await renderPairDeviceInRuntime(
    PairDeviceTrayApp,
    0x33,
  );
  const keyPackage = await tearleads.identity.exportKeyPackage();

  revealPairDeviceQr(view);
  expect(view.getByAltText("Recovery key QR code")).toBeTruthy();

  const otherSeed = createIdentitySeedPhraseFromEntropy(
    new Uint8Array(32).fill(0x34),
  );
  await act(async () => {
    await tearleads.identity.importSeedPhrase(otherSeed);
  });
  expect(view.queryByAltText("Recovery key QR code")).toBeNull();
  expect(view.queryByRole("dialog")).toBeNull();

  // Switching back to the original identity does not silently restore reveal.
  await act(async () => {
    await tearleads.identity.importKeyPackage(keyPackage);
  });
  expect(view.queryByAltText("Recovery key QR code")).toBeNull();

  // Losing the seed while confirming revokes the pending acknowledgement too.
  openAcknowledgement(view);
  fireEvent.change(view.getByLabelText(ACKNOWLEDGEMENT_LABEL), {
    target: { value: RECOVERY_KEY_ACKNOWLEDGEMENT_PHRASE },
  });
  await act(async () => {
    await tearleads.identity.importKeyPackage({
      ...keyPackage,
      seedPhrase: undefined,
    });
  });
  expect(view.queryByRole("dialog")).toBeNull();
  expect(view.queryByRole("button", { name: "Pair Device" })).toBeNull();

  await act(async () => {
    await tearleads.identity.importKeyPackage(keyPackage);
  });
  openAcknowledgement(view);
  expect(
    (view.getByRole("button", { name: "Show QR Code" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
});

test.each(["visibilitychange", "pagehide"] as const)(
  "%s hides a revealed QR and requires a fresh acknowledgement",
  async (eventName) => {
    const { view } = await renderPairDeviceInRuntime(PairDeviceTrayApp, 0x35);
    revealPairDeviceQr(view);
    expect(view.getByAltText("Recovery key QR code")).toBeTruthy();

    const visibility = Object.getOwnPropertyDescriptor(
      document,
      "visibilityState",
    );
    try {
      if (eventName === "visibilitychange") {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          value: "hidden",
        });
        fireEvent(document, new Event("visibilitychange"));
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          value: "visible",
        });
        fireEvent(document, new Event("visibilitychange"));
      } else {
        fireEvent(window, new Event("pagehide"));
        fireEvent(window, new Event("pageshow"));
      }

      expect(view.queryByAltText("Recovery key QR code")).toBeNull();
      expect(view.queryByRole("dialog")).toBeNull();

      openAcknowledgement(view);
      expect(
        (
          view.getByRole("button", {
            name: "Show QR Code",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(true);
    } finally {
      if (visibility) {
        Object.defineProperty(document, "visibilityState", visibility);
      } else {
        Reflect.deleteProperty(document, "visibilityState");
      }
    }
  },
);

test("locking the local keyring hides the tray app and revokes a revealed QR", async () => {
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

    revealPairDeviceQr(view);
    expect(view.getByAltText("Recovery key QR code")).toBeTruthy();

    act(() => {
      expect(lockRef.current?.lock()).toBe(true);
    });
    await waitFor(() => expect(lockRef.current?.isLocked).toBe(true));
    expect(view.queryByAltText("Recovery key QR code")).toBeNull();
    expect(view.queryByRole("button", { name: "Pair Device" })).toBeNull();

    await act(async () => {
      await expect(lockRef.current?.unlock("824913")).resolves.toBe(true);
    });
    expect(
      await view.findByRole("button", { name: "Pair Device" }),
    ).toBeTruthy();
    expect(view.queryByAltText("Recovery key QR code")).toBeNull();
  } finally {
    if (hadIndexedDB) {
      Reflect.set(globalThis, "indexedDB", originalIndexedDB);
    } else {
      Reflect.deleteProperty(globalThis, "indexedDB");
    }
  }
});

test("starting the screensaver hides the tray app and revokes a revealed QR", async () => {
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
  revealPairDeviceQr(view);
  expect(view.getByAltText("Recovery key QR code")).toBeTruthy();

  act(() => {
    screensaverRef.current?.start();
  });
  expect(view.queryByAltText("Recovery key QR code")).toBeNull();
  expect(view.queryByRole("button", { name: "Pair Device" })).toBeNull();

  act(() => {
    screensaverRef.current?.stop();
  });
  expect(await view.findByRole("button", { name: "Pair Device" })).toBeTruthy();
  expect(view.queryByAltText("Recovery key QR code")).toBeNull();
});

test("hides while an identity transition is in flight and revokes a revealed QR", async () => {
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
  const originalFingerprint = tearleads.identity.signingFingerprint;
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
    revealPairDeviceQr(view);
    expect(view.getByAltText("Recovery key QR code")).toBeTruthy();

    let transitionPromise: Promise<void> | undefined;
    act(() => {
      transitionPromise = identityRef.current?.restoreSeedPhrase(seedPhrase);
    });
    await exportStarted.promise;

    await waitFor(() =>
      expect(identityRef.current?.identityTransitionInFlight).toBe(true),
    );
    expect(identityRef.current?.signingFingerprint).toBe(originalFingerprint);
    expect(identityRef.current?.seedPhrase).toBe(seedPhrase);
    expect(view.queryByAltText("Recovery key QR code")).toBeNull();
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
    expect(view.queryByAltText("Recovery key QR code")).toBeNull();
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
