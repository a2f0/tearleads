import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Tearleads } from "@tearleads/client-sdk";
import { createIdentitySeedPhraseFromEntropy } from "@tearleads/crypto";
import {
  DisplayProperties,
  ScreensaverProvider,
  SystemTray,
  type SystemTrayDefinition,
  SystemTrayProvider,
  useScreensaver,
} from "@tearleads/windowing";
import {
  act,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import encodeQR from "qr";
import { type ReactNode, useEffect } from "react";
import { createFakeIndexedDb } from "../../../test/helpers/fakeIndexedDb";
import {
  cleanupIdentityManagerTestEnvironment,
  createIdentityManagerHostConfig,
  IdentityManagerTestRuntime,
  TestWebSocket,
} from "../../../test/helpers/identityManagerTestRuntime";
import { ACKNOWLEDGEMENT_LABEL } from "../../../test/helpers/recoveryKeyTestKit";
import "../../../test/helpers/msw/server";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../test/helpers/msw/server";
import { RECOVERY_KEY_ACKNOWLEDGEMENT_PHRASE } from "../../components/identity/recovery-key/recoveryKeyDisclosure";
import { ACCOUNT_NAMING_IDLE } from "../../identity/accountNamingMachine";
import {
  AUTO_PROVISIONING_IDLE,
  AutoProvisioningStatusContext,
} from "../../identity/autoProvisioningStatus";
import { useLocalKeyringLock } from "../../providers/local-keyring/LocalKeyringLockProvider";
import { useLogEntries } from "../../providers/logging/LogProvider";
import { TRAY_APPS } from "../registry";
import { PairDeviceTrayApp } from "./PairDeviceTrayApp";

const originalWebSocket = globalThis.WebSocket;
beforeEach(() => Reflect.set(globalThis, "WebSocket", TestWebSocket));
afterEach(async () => {
  await cleanupIdentityManagerTestEnvironment();
  Reflect.set(globalThis, "WebSocket", originalWebSocket);
}, MOCK_SERVER_RESET_TIMEOUT_MS);

const PAIR_ONLY_TRAY: SystemTrayDefinition<"pair-device"> = {
  apps: {
    "pair-device": { component: PairDeviceTrayApp, title: "Pair Device" },
  },
  order: ["pair-device"],
};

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

function LogProbe({
  onChange,
}: {
  readonly onChange: (messages: readonly string[]) => void;
}) {
  const entries = useLogEntries();
  useEffect(() => {
    onChange(entries.map((entry) => entry.message));
  }, [entries, onChange]);
  return null;
}

async function renderPairDeviceInRuntime(
  entropyByte?: number,
  options: {
    readonly browserManagedKeyring?: boolean;
    readonly extra?: ReactNode;
    readonly wrapTray?: (node: ReactNode) => ReactNode;
  } = {},
) {
  const sdkRef: { current: Tearleads | null } = { current: null };
  const logsRef: { current: readonly string[] } = { current: [] };
  const trayNode = options.wrapTray ? (
    options.wrapTray(<SystemTray />)
  ) : (
    <SystemTray />
  );
  const view = render(
    <SystemTrayProvider definition={PAIR_ONLY_TRAY} storageKey="test.pair.tray">
      <IdentityManagerTestRuntime
        hostConfig={createIdentityManagerHostConfig({
          browserManagedKeyring: options.browserManagedKeyring ?? false,
        })}
        onTearleadsReady={(sdk) => {
          sdkRef.current = sdk;
        }}
      >
        <LogProbe
          onChange={(messages) => {
            logsRef.current = messages;
          }}
        />
        {options.extra}
        {trayNode}
      </IdentityManagerTestRuntime>
    </SystemTrayProvider>,
  );

  await waitFor(() => expect(sdkRef.current).not.toBeNull());
  const tearleads = sdkRef.current;
  if (!tearleads) {
    throw new Error("Expected Tearleads SDK to be available after render.");
  }

  let seedPhrase: string | null = null;
  if (entropyByte !== undefined) {
    seedPhrase = createIdentitySeedPhraseFromEntropy(
      new Uint8Array(32).fill(entropyByte),
    );
    await act(async () => {
      await tearleads.identity.importSeedPhrase(seedPhrase as string);
    });
    if (!options.wrapTray) {
      await view.findByRole("button", { name: "Pair Device" });
    }
  }

  return {
    getLogs: () => logsRef.current,
    seedPhrase,
    tearleads,
    view,
  };
}

function openAcknowledgement(view: ReturnType<typeof render>) {
  fireEvent.click(view.getByRole("button", { name: "Pair Device" }));
}

function revealPairDeviceQr(view: ReturnType<typeof render>) {
  openAcknowledgement(view);
  fireEvent.change(view.getByLabelText(ACKNOWLEDGEMENT_LABEL), {
    target: { value: RECOVERY_KEY_ACKNOWLEDGEMENT_PHRASE },
  });
  fireEvent.click(view.getByRole("button", { name: "Show QR Code" }));
}

test("hides when no identity or recovery seed phrase is loaded", async () => {
  const { tearleads, view } = await renderPairDeviceInRuntime();
  expect(view.queryByRole("button", { name: "Pair Device" })).toBeNull();

  const seedPhrase = createIdentitySeedPhraseFromEntropy(
    new Uint8Array(32).fill(0x31),
  );
  await act(async () => {
    await tearleads.identity.importSeedPhrase(seedPhrase);
  });
  expect(view.getByRole("button", { name: "Pair Device" })).toBeTruthy();

  const keyPackage = await tearleads.identity.exportKeyPackage();
  await act(async () => {
    await tearleads.identity.importKeyPackage({
      ...keyPackage,
      seedPhrase: undefined,
    });
  });
  expect(view.queryByRole("button", { name: "Pair Device" })).toBeNull();
});

test("gates the QR code behind acknowledgement, displays the exact SVG, logs disclosure, and restores focus", async () => {
  const { getLogs, seedPhrase, view } = await renderPairDeviceInRuntime(0x32);
  const trigger = view.getByRole("button", { name: "Pair Device" });
  trigger.focus();

  // Cancel without typing the phrase shows no QR and returns focus to trigger.
  openAcknowledgement(view);
  expect(
    (view.getByRole("button", { name: "Show QR Code" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  expect(view.queryByAltText("Recovery key QR code")).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Cancel" }));
  expect(view.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(trigger);

  // Confirming displays the exact recovery key QR code in a viewport modal.
  revealPairDeviceQr(view);
  expect(getLogs()).toContain("Recovery QR code revealed");
  const dialog = view.getByRole("dialog", { name: "Pair Device" });
  expect(dialog.closest(".mini-app-modal-backdrop--viewport")).not.toBeNull();
  const image = within(dialog).getByAltText("Recovery key QR code");
  const source = image.getAttribute("src") ?? "";
  expect(decodeURIComponent(source.slice("data:image/svg+xml,".length))).toBe(
    encodeQR((seedPhrase as string).toUpperCase(), "svg", {
      border: 4,
      ecc: "medium",
    }),
  );

  // Right-clicking inside the portaled dialog never opens the tray menu.
  fireEvent.contextMenu(dialog);
  expect(
    view.queryByRole("button", { name: "Disable Pair Device" }),
  ).toBeNull();

  // Close button hides the QR dialog and restores focus.
  fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
  expect(view.queryByAltText("Recovery key QR code")).toBeNull();
  expect(document.activeElement).toBe(trigger);

  // Reopening requires a fresh acknowledgement; Escape closes the QR modal too.
  revealPairDeviceQr(view);
  expect(view.getByAltText("Recovery key QR code")).toBeTruthy();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(view.queryByAltText("Recovery key QR code")).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

test("switching identities or losing the seed revokes both revealed QR and pending confirmation", async () => {
  const { tearleads, view } = await renderPairDeviceInRuntime(0x33);
  const keyPackage = await tearleads.identity.exportKeyPackage();

  revealPairDeviceQr(view);
  expect(view.getByAltText("Recovery key QR code")).toBeTruthy();

  // Switching to a different identity revokes immediately.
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
    const { view } = await renderPairDeviceInRuntime(0x35);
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
    const { view } = await renderPairDeviceInRuntime(0x36, {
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

  const { view } = await renderPairDeviceInRuntime(0x37, {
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

test("hides while onboarding backup confirmation is pending", async () => {
  const { view } = await renderPairDeviceInRuntime(0x38, {
    wrapTray: (node) => (
      <AutoProvisioningStatusContext.Provider
        value={{
          accountNaming: ACCOUNT_NAMING_IDLE,
          accountNamingSettled: true,
          enabled: false,
          generation: AUTO_PROVISIONING_IDLE,
          legalTerms: "not-required",
          onboarding: {
            agreeToTerms: () => {},
            confirmBackup: () => {},
            navigate: () => {},
            state: { status: "confirming-backup" },
            submit: () => {},
          },
          registration: AUTO_PROVISIONING_IDLE,
          submitAccountName: () => {},
        }}
      >
        {node}
      </AutoProvisioningStatusContext.Provider>
    ),
  });

  expect(view.queryByRole("button", { name: "Pair Device" })).toBeNull();
});

test("Pair Device can be disabled from its tray context menu", async () => {
  const { view } = await renderPairDeviceInRuntime(0x39);
  fireEvent.contextMenu(view.getByRole("button", { name: "Pair Device" }));
  fireEvent.click(view.getByRole("button", { name: "Disable Pair Device" }));
  expect(view.queryByRole("button", { name: "Pair Device" })).toBeNull();
});

test("Pair Device starts enabled in TRAY_APPS and remembers its Settings switch", () => {
  const renderSettings = () =>
    render(
      <SystemTrayProvider
        definition={TRAY_APPS}
        storageKey="test.tray.disabled"
      >
        <DisplayProperties />
      </SystemTrayProvider>,
    );

  const view = renderSettings();
  const toggle = view.getByRole("switch", { name: "Pair Device" });
  expect(toggle).toHaveProperty("checked", true);
  fireEvent.click(toggle);
  expect(toggle).toHaveProperty("checked", false);

  view.unmount();
  const remounted = renderSettings();
  expect(remounted.getByRole("switch", { name: "Pair Device" })).toHaveProperty(
    "checked",
    false,
  );
});
